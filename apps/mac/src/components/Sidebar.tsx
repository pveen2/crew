import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Thread } from '@crew/protocol';
import { Button, Dot, IconButton, Icon, ListItem, Spinner, Text, Tip, cx, toast } from '@crew/ui';
import {
  dmName,
  dmUnread,
  ensureThreads,
  loadedThreads,
  isMine,
  isPhone,
  navigate,
  openDoc,
  personName,
  startConductor,
  threadUnread,
  togglePreview,
  useApp,
  useIsPhone,
  waitingByThread,
  waitingLine,
  type UpdateInfo,
} from '../store';
import { offerMacApp } from '../macApp';
import { OnlineFace, PersonFace, RoleFace, age, otherPeople, usageLabel, usageTitle, useHeldOrder, useNow, useRoleLabels, useUpdateWaiting, threadStatus } from './common';
import { NewBoardButton } from './Boards';
import { BoardsSidebar } from './BoardsView';
import { DesignsSidebar, NewDesignButton } from './Designs';
import { CreateSidebar } from './Create';
import { DocsSidebar } from './DocsView';

/** Folded sidebar sections, kept on this device. */
const FOLDED_KEY = 'crew.sidebar.folded';
type SectionId = 'waiting' | 'threads' | 'people';
type Folded = Partial<Record<SectionId, true>>;
function loadFolded(): Folded {
  try {
    return JSON.parse(localStorage.getItem(FOLDED_KEY) ?? '{}') as Folded;
  } catch {
    return {};
  }
}
function useFolded(): [Folded, (id: SectionId) => void] {
  const [folded, setFolded] = useState(loadFolded);
  const toggle = (id: SectionId) =>
    setFolded((f) => {
      const next = { ...f };
      if (next[id]) delete next[id];
      else next[id] = true;
      try {
        localStorage.setItem(FOLDED_KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable: the choice lasts for this session */
      }
      return next;
    });
  return [folded, toggle];
}

/**
 * A group's heading, as in Linear: it stays at the top while its rows scroll under it, and a
 * click folds the group (the chevron shows on hover, and stays while folded).
 */
function SectionHeader({
  label,
  count,
  folded,
  first,
  onToggle,
  unread,
}: {
  label: string;
  count?: number;
  /** Something new in the folded group: a dot after its name. */
  unread?: boolean;
  folded: boolean;
  first?: boolean;
  onToggle: () => void;
}) {
  return (
    <div className={cx('sidebar-section', first && 'sidebar-section--first', folded && 'sidebar-section--folded')}>
      <button type="button" className="sidebar-section__toggle cr-focusable" aria-expanded={!folded} onClick={onToggle}>
        <span>{label}</span>
        {count ? <span className="numeric">{count}</span> : null}
        {unread ? <Dot tone="unreadOnDark" label="Unread" /> : null}
        <span className="sidebar-section__chevron" aria-hidden>
          <Icon name={folded ? 'chevronRight' : 'chevronDown'} size={12} />
        </span>
      </button>
    </div>
  );
}

/** A phone-sized window (see isPhone): the sidebar is a drawer there, always the full one. */
const useNarrow = useIsPhone;

/** What the panel beside the rail lists, kept on this device. */
const TAB_KEY = 'crew.sidebar.tab';
type Tab = 'threads' | 'people' | 'boards' | 'designs' | 'create' | 'docs';
function loadTab(): Tab {
  try {
    const kept = localStorage.getItem(TAB_KEY);
    return kept === 'people' || kept === 'boards' || kept === 'designs' || kept === 'create' || kept === 'docs' ? kept : 'threads';
  } catch {
    return 'threads';
  }
}

/** Last opened stage per rail section, kept on this device so clicking any section restores where you left off. */
const LAST_STAGE_KEY = 'crew.sidebar.lastStage';
type LastStage = {
  threads?: { name: 'thread'; threadId: string; sessionId?: string } | { name: 'all' } | { name: 'done' };
  people?: { name: 'dm'; dmId: string } | { name: 'message'; to?: string };
  boards?: { name: 'boards' } | { name: 'thread'; threadId: string };
  designs?: { name: 'designs' } | { name: 'design'; designId: string };
  create?: { name: 'create'; filter?: 'saved' | 'videos' | 'products' | 'models' };
  docs?: { name: 'docs' } | { name: 'doc'; id: string; threadId: string };
};
function loadLastStage(): LastStage {
  try {
    const raw = JSON.parse(localStorage.getItem(LAST_STAGE_KEY) ?? '{}');
    return raw && typeof raw === 'object' ? (raw as LastStage) : {};
  } catch {
    return {};
  }
}
function saveLastStage(stage: LastStage): void {
  try {
    localStorage.setItem(LAST_STAGE_KEY, JSON.stringify(stage));
  } catch {
    /* storage unavailable: remembered for this session only */
  }
}

/** Hover-intent delays for gliding out the folded panel. */
const PEEK_OPEN_MS = 110;
const PEEK_CLOSE_MS = 200;

/** Faces on a thread row, people first; the rest are counted ("+2"). */
const ROW_FACES = 2;

/** Threads the sidebar loaded once to learn their title and owner (see Sidebar). */
const askedForThread = new Set<string>();

/**
 * The nav, as in the ChatGPT macOS app: a sticky icon rail that always stays, and beside it a
 * foldable panel with the list its selected icon stands for (Threads, Chats, Boards, Docs).
 *
 * Every button under Search behaves identically:
 * - Click restores that section's last opened stage (and on Boards/Docs, a second click while
 *   inside a board or doc pops back to its gallery).
 * - Folded (⌘B), hovering any section icon glides out the real panel beside the rail as an
 *   overlay, without reflowing the workspace.
 */
export function Sidebar({ onSearch }: { onSearch: () => void }) {
  const view = useApp((s) => s.view);
  const teamName = useApp((s) => s.teamName) || 'Crew';
  const threads = useApp((s) => s.threads);
  // Only the loaded threads themselves (for a title): not their events, which change all the time.
  const details = useApp(loadedThreads);
  const docs = useApp((s) => s.docs);
  const activeDoc = useApp((s) => s.activeDoc);
  const dms = useApp((s) => s.dms);
  const me = useApp((s) => s.me);
  const people = useApp((s) => s.people);
  const showSpend = useApp((s) => s.showSpend);
  const done = useApp((s) => s.done);
  const doneCount = Object.keys(done).length;
  const inbox = useApp((s) => s.inbox);
  const inboxRead = useApp((s) => s.inboxRead);
  const closing = useApp((s) => s.closing);
  const activity = useApp((s) => s.activity);
  const connection = useApp((s) => s.connection);
  const starting = useApp((s) => s.conductorStarting);
  const canStart = connection === 'offline' && Boolean(window.crewHost?.startConductor);
  const narrow = useNarrow();
  const navOpen = useApp((s) => s.navOpen);
  // In a narrow window the sidebar is a drawer, always with its panel open (whatever was chosen on
  // a wide window), and only reachable while it is open.
  const collapsed = useApp((s) => s.sidebarCollapsed) && !narrow;
  const drawerShut = narrow && !navOpen;
  const unreadDms = useApp((s) => Object.values(s.dms).filter((d) => dmUnread(d, s.dmSeen, s.me) && !(s.view.name === 'dm' && s.view.dmId === d.id)).length);
  const labels = useRoleLabels();
  const update = useUpdateWaiting(window.crewHost?.updateCheck);
  const [folded, toggleFolded] = useFolded();
  const [chosenTab, setChosenTab] = useState<Tab>(loadTab);
  // Without a team server there are no people: the panel lists threads (or boards/docs).
  const tab: Tab = me || chosenTab !== 'people' ? chosenTab : 'threads';
  const setTab = (next: Tab) => {
    setChosenTab(next);
    try {
      localStorage.setItem(TAB_KEY, next);
    } catch {
      /* storage unavailable: the choice lasts for this session */
    }
  };

  // Folded rail hover overlay: glides out the real sidebar panel for whichever section icon is hovered.
  const [peekTab, setPeekTab] = useState<Tab | null>(null);
  const peekTabRef = useRef<Tab | null>(null);
  peekTabRef.current = peekTab;
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const clearPeekTimers = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };
  const closePeekNow = () => {
    clearPeekTimers();
    setPeekTab(null);
  };
  const startPeek = (next: Tab) => {
    if (!collapsed) return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (peekTabRef.current !== null) {
      if (openTimerRef.current !== null) {
        window.clearTimeout(openTimerRef.current);
        openTimerRef.current = null;
      }
      setPeekTab(next);
      return;
    }
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      setPeekTab(next);
    }, PEEK_OPEN_MS);
  };
  const cancelClosePeek = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };
  const scheduleClosePeek = () => {
    if (!collapsed) return;
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      // Keep the overlay open while a popover (like + New board) is active inside it.
      if (document.querySelector('.cr-pop')) return;
      setPeekTab(null);
    }, PEEK_CLOSE_MS);
  };
  useEffect(() => () => clearPeekTimers(), []);
  useEffect(() => {
    if (!collapsed) closePeekNow();
  }, [collapsed]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!peekTab) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePeekNow();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [peekTab]); // eslint-disable-line react-hooks/exhaustive-deps

  const peeking = collapsed && peekTab !== null;
  const panelInert = drawerShut || (collapsed && !peeking);
  const displayedTab: Tab = peeking ? peekTab : tab;

  // Which section currently owns the active view.
  const openBoard = useApp((s) => (s.view.name === 'thread' ? Boolean((s.threads[s.view.threadId] ?? s.done[s.view.threadId] ?? s.details[s.view.threadId]?.thread)?.board) : false));
  const viewingDoc = view.name === 'thread' && Boolean(activeDoc && activeDoc.threadId === view.threadId);
  const activePlace: Tab | null =
    me && (view.name === 'dm' || view.name === 'message')
      ? 'people'
      : view.name === 'boards' || openBoard
        ? 'boards'
        : view.name === 'designs' || view.name === 'design'
        ? 'designs'
        : view.name === 'create'
          ? 'create'
          : view.name === 'docs' || viewingDoc
          ? 'docs'
          : view.name === 'thread' || view.name === 'all' || view.name === 'done'
            ? 'threads'
            : null;

  // Remember the last opened stage per section so clicking a rail button always restores it.
  const lastStageRef = useRef<LastStage>(loadLastStage());
  useEffect(() => {
    const updateStage = <K extends keyof LastStage>(key: K, value: LastStage[K]) => {
      const next = { ...lastStageRef.current, [key]: value };
      lastStageRef.current = next;
      saveLastStage(next);
    };
    if (me && view.name === 'dm') updateStage('people', { name: 'dm', dmId: view.dmId });
    else if (me && view.name === 'message') updateStage('people', { name: 'message', ...(view.to ? { to: view.to } : {}) });
    else if (view.name === 'boards') updateStage('boards', { name: 'boards' });
    else if (view.name === 'designs' || view.name === 'design') updateStage('designs', view);
    else if (view.name === 'create') updateStage('create', { name: 'create', ...(view.filter && view.filter !== 'all' ? { filter: view.filter } : {}) });
    else if (view.name === 'docs') updateStage('docs', { name: 'docs' });
    else if (view.name === 'all' || view.name === 'done') updateStage('threads', view);
    else if (view.name === 'thread') {
      if (openBoard) updateStage('boards', { name: 'thread', threadId: view.threadId });
      else if (viewingDoc && activeDoc) updateStage('docs', { name: 'doc', id: activeDoc.id, threadId: activeDoc.threadId });
      else updateStage('threads', { name: 'thread', threadId: view.threadId, ...(view.sessionId ? { sessionId: view.sessionId } : {}) });
    }
  }, [view, me, openBoard, viewingDoc, activeDoc]);

  // Sync the sidebar panel with the active view.
  useEffect(() => {
    if (activePlace) setTab(activePlace);
  }, [activePlace, view]);

  const { waiting, unknown } = useMemo(() => waitingByThread({ inbox, threads, done, details, me, closing }), [inbox, threads, done, details, me, closing]);
  const waitingIds = useMemo(() => new Set(waiting.map((w) => w.threadId)), [waiting]);
  // A thread we know nothing about (closed, older than the Done list) is loaded once, for its
  // title and whose it is. Once only: the thread cache is small, so asking again whenever it was
  // dropped would load the same histories over and over.
  useEffect(() => {
    const ids = unknown.filter((id) => !askedForThread.has(id));
    for (const id of ids) askedForThread.add(id);
    if (ids.length) ensureThreads(ids);
  }, [unknown.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  const sorted = useMemo(
    () =>
      Object.values(threads)
        // Boards list under Boards, not with the threads.
        .filter((t) => !t.board && isMine(t, me) && !waitingIds.has(t.id))
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [threads, me, waitingIds],
  );
  // Not re-sorted under the pointer: a status change elsewhere would move another thread into the row you click.
  const { list: rest, holdProps } = useHeldOrder(sorted);
  // Finished since I last looked: bold with a dot. The one on screen is marked read as it changes, while Crew is in front.
  const threadSeen = useApp((s) => s.threadSeen);
  const unreadIds = useMemo(() => new Set(sorted.filter((t) => threadUnread(t, threadSeen, me)).map((t) => t.id)), [sorted, threadSeen, me]);
  const dmList = useDmList();

  /** Earliest start of running work per thread, for the "↻ 40s" meta. */
  const runningSince = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of activity) if (a.status === 'running') m.set(a.threadId, Math.min(m.get(a.threadId) ?? Infinity, a.since));
    return m;
  }, [activity]);
  // Only tick every second while at least one thread is actively working.
  const now = useNow(1000, runningSince.size > 0);

  // Another thread opens the way it was left (its doc, or its chat). The thread you are in, or one that
  // waits on you (its question is in the chat): its chat.
  const openThread = (threadId: string, toChat = false) => {
    const here = view.name === 'thread' && view.threadId === threadId;
    navigate({ name: 'thread', threadId });
    if (here || toChat) togglePreview(false);
  };
  const selected = (threadId: string) => view.name === 'thread' && view.threadId === threadId && !viewingDoc;

  /**
   * Unified handler for all 4 rail buttons under Search (Threads, Chats, Boards, Docs):
   * - Switching from another section restores its last opened stage (with a smart fallback if none).
   * - Clicking again while inside a board/doc (or New message / All / Done) jumps back to that section's primary stage.
   */
  const pickPlace = (next: Tab) => {
    closePeekNow();
    setTab(next);
    const saved = lastStageRef.current;

    if (next === 'threads') {
      if (activePlace === 'threads') {
        if (view.name === 'thread') {
          togglePreview(false);
          return;
        }
        const fallbackId = waiting[0]?.threadId ?? rest[0]?.id;
        if (fallbackId) openThread(fallbackId, Boolean(waiting[0]));
        return;
      }
      const target = saved.threads;
      if (target?.name === 'thread') {
        const t = threads[target.threadId] ?? done[target.threadId] ?? details[target.threadId]?.thread;
        if (t && !t.board && !closing[target.threadId]) {
          navigate(target);
          return;
        }
      } else if (target?.name === 'all' || target?.name === 'done') {
        navigate(target);
        return;
      }
      const fallbackId = waiting[0]?.threadId ?? rest[0]?.id;
      if (fallbackId) openThread(fallbackId, Boolean(waiting[0]));
      else navigate({ name: 'new' });
      return;
    }

    if (next === 'people') {
      if (activePlace === 'people') {
        if (view.name === 'message' && dmList[0]) navigate({ name: 'dm', dmId: dmList[0].id });
        return;
      }
      const target = saved.people;
      if (target?.name === 'dm' && dms[target.dmId]) {
        navigate(target);
        return;
      }
      if (target?.name === 'message') {
        navigate(target);
        return;
      }
      if (dmList[0]) navigate({ name: 'dm', dmId: dmList[0].id });
      else navigate({ name: 'message' });
      return;
    }

    if (next === 'boards') {
      if (activePlace === 'boards') {
        if (openBoard) navigate({ name: 'boards' });
        return;
      }
      const target = saved.boards;
      if (target?.name === 'thread') {
        const board = threads[target.threadId];
        if (board?.board && !board.archived && !closing[target.threadId]) {
          navigate(target);
          return;
        }
      }
      navigate({ name: 'boards' });
      return;
    }

    if (next === 'designs') {
      // Again while a design is open: back to the page of all designs.
      if (activePlace === 'designs') {
        if (view.name === 'design') navigate({ name: 'designs' });
        return;
      }
      navigate(saved.designs ?? { name: 'designs' });
      return;
    }

    if (next === 'create') {
      // Again while an image is open: back to the grid.
      if (activePlace === 'create') {
        if (view.name === 'create' && view.item) navigate({ name: 'create', ...(view.filter ? { filter: view.filter } : {}) });
        return;
      }
      navigate(saved.create ?? { name: 'create' });
      return;
    }

    // next === 'docs'
    if (activePlace === 'docs') {
      if (viewingDoc) navigate({ name: 'docs' });
      return;
    }
    const target = saved.docs;
    if (target?.name === 'doc') {
      const summary = docs?.[target.id];
      const valid = docs === null || (Boolean(summary) && !summary?.archivedAt);
      if (valid) {
        void openDoc({ id: target.id, threadId: target.threadId });
        return;
      }
    }
    navigate({ name: 'docs' });
  };

  const waitingRow = ({ threadId, items }: (typeof waiting)[number]) => {
    const first = items[0]!;
    const thread = threads[threadId] ?? done[threadId] ?? details[threadId]?.thread;
    const line = waitingLine(first, labels, first.by ? personName(first.by, people) : '');
    return (
      <ThreadRow
        key={threadId}
        surface="dark"
        title={thread?.title ?? first.title}
        thread={thread}
        status={items.length > 1 ? `${line} · +${items.length - 1} more` : line}
        strong
        unread={items.some((i) => !inboxRead[i.id]) || (thread ? threadUnread(thread, threadSeen, me) : false)}
        since={runningSince.get(threadId)}
        now={now}
        me={me}
        showSpend={showSpend}
        selected={selected(threadId)}
        onClick={() => {
          closePeekNow();
          openThread(threadId, true);
        }}
      />
    );
  };
  const threadRow = (t: Thread) => (
    <ThreadRow
      key={t.id}
      surface="dark"
      title={t.title}
      thread={t}
      status={threadStatus(t, labels)}
      unread={unreadIds.has(t.id)}
      since={runningSince.get(t.id)}
      now={now}
      me={me}
      showSpend={showSpend}
      selected={selected(t.id)}
      onClick={() => {
        closePeekNow();
        openThread(t.id);
      }}
    />
  );

  /** The open threads fold only under their heading, which shows only when something needs you. */
  const threadsFolded = waiting.length > 0 && Boolean(folded.threads);
  const settingsLabel = me ? `Settings (${personName(me, people)})` : 'Settings';

  const railTabProps = (t: Tab) => ({
    onPointerEnter: (e: React.PointerEvent) => {
      if (e.pointerType !== 'touch') startPeek(t);
    },
    onPointerLeave: () => scheduleClosePeek(),
    onClick: () => pickPlace(t),
  });
  const railTabClass = (t: Tab) =>
    cx(
      'cr-icon-button cr-icon-button--md cr-icon-button--dark sidebar-rail-tab',
      !collapsed && tab === t && 'sidebar-rail-tab--shown',
      collapsed && activePlace === t && 'sidebar-rail-tab--active',
      collapsed && peekTab === t && activePlace !== t && 'sidebar-rail-tab--peeking',
    );

  return (
    <nav className={cx('sidebar', collapsed && 'sidebar--collapsed', peeking && 'sidebar--peeking')} aria-label="Main">
      {/* The sticky rail: always there, the same icons in the same place whether the panel is open or folded. */}
      <div className="sidebar-rail" inert={drawerShut}>
        <Tip content={`${teamName} · Team`} side="right">
          <button
            type="button"
            className="sidebar-rail-brand cr-focusable"
            aria-label={`${teamName}: your agents and team settings`}
            onClick={() => {
              closePeekNow();
              navigate({ name: 'team' });
            }}
          >
            <span className="brand-tile" aria-hidden>
              {teamName.slice(0, 1).toUpperCase()}
            </span>
          </button>
        </Tip>
        <IconButton
          tone="dark"
          size="md"
          icon="compose"
          label="New thread"
          shortcut="mod+n"
          pressed={view.name === 'new'}
          onClick={() => {
            closePeekNow();
            navigate({ name: 'new' });
          }}
        />
        <IconButton
          tone="dark"
          size="md"
          icon="search"
          label="Search"
          shortcut="mod+k"
          onClick={() => {
            closePeekNow();
            onSearch();
          }}
        />
        <span className="sidebar-rail-sep" aria-hidden />

        {/* Equal section destinations under Search: each restores its last opened stage on click and glides out its full panel on hover when folded. */}
        <Tip content="Threads" side="right" disabled={collapsed}>
          <button
            type="button"
            aria-label={['Threads', waiting.length ? `${waiting.length} waiting on you` : '', unreadIds.size ? `${unreadIds.size} unread` : ''].filter(Boolean).join(', ')}
            aria-current={activePlace === 'threads' ? 'page' : undefined}
            className={railTabClass('threads')}
            {...railTabProps('threads')}
          >
            <Icon name="threads" size={15} />
            {waiting.length ? (
              <span className="sidebar-rail-count numeric" aria-hidden>
                {waiting.length > 9 ? '9+' : waiting.length}
              </span>
            ) : unreadIds.size ? (
              <span className="cr-dot cr-dot--notification" aria-hidden />
            ) : null}
          </button>
        </Tip>

        {me ? (
          <Tip content="Chats" side="right" disabled={collapsed}>
            <button
              type="button"
              aria-label={unreadDms ? `Chats, ${unreadDms} unread` : 'Chats'}
              aria-current={activePlace === 'people' ? 'page' : undefined}
              className={railTabClass('people')}
              {...railTabProps('people')}
            >
              <Icon name="chats" size={15} />
              {unreadDms ? <span className="cr-dot cr-dot--notification" aria-hidden /> : null}
            </button>
          </Tip>
        ) : null}

        <Tip content="Boards" side="right" disabled={collapsed}>
          <button
            type="button"
            aria-label="Boards"
            aria-current={activePlace === 'boards' ? 'page' : undefined}
            className={railTabClass('boards')}
            {...railTabProps('boards')}
          >
            <Icon name="pin" size={15} />
          </button>
        </Tip>

        <Tip content="Designs" side="right" disabled={collapsed}>
          <button
            type="button"
            aria-label="Designs"
            aria-current={activePlace === 'designs' ? 'page' : undefined}
            className={railTabClass('designs')}
            {...railTabProps('designs')}
          >
            <Icon name="frame" size={15} />
          </button>
        </Tip>

        <Tip content="Create" side="right" disabled={collapsed}>
          <button
            type="button"
            aria-label="Create"
            aria-current={activePlace === 'create' ? 'page' : undefined}
            className={railTabClass('create')}
            {...railTabProps('create')}
          >
            <Icon name="sparkle" size={15} />
          </button>
        </Tip>

        <Tip content="Docs" side="right" disabled={collapsed}>
          <button
            type="button"
            aria-label="Docs"
            aria-current={activePlace === 'docs' ? 'page' : undefined}
            className={railTabClass('docs')}
            {...railTabProps('docs')}
          >
            <Icon name="gallery" size={15} />
          </button>
        </Tip>

        <span className="cr-spacer" />
        {update ? <UpdateButton info={update} /> : null}
        {canStart ? (
          <IconButton tone="dark" size="md" icon={starting ? 'clock' : 'play'} label={starting ? 'Starting Crew…' : 'Start Crew'} disabled={starting} onClick={() => void startConductor()} />
        ) : (
          connection !== 'online' && (
            // Only shown when something is off; being connected is the normal state.
            <Tip content={connection === 'connecting' ? 'Reconnecting…' : 'Offline'} side="right">
              <span className={`sidebar-conn--${connection} sidebar-rail-conn`} role="status" aria-label={connection === 'connecting' ? 'Reconnecting' : 'Offline'}>
                <Icon name={connection === 'offline' ? 'wifiOff' : 'clock'} size={14} />
              </span>
            </Tip>
          )
        )}
        <Tip content={settingsLabel} shortcut="mod+," side="right">
          <button
            type="button"
            className={cx('cr-icon-button cr-icon-button--md cr-icon-button--dark sidebar-rail-me', view.name === 'settings' && 'cr-icon-button--pressed')}
            aria-label={settingsLabel}
            aria-current={view.name === 'settings' ? 'page' : undefined}
            onClick={() => {
              closePeekNow();
              navigate({ name: 'settings' });
            }}
          >
            {me ? <PersonFace email={me} size={20} decorative /> : <Icon name="settings" size={15} />}
          </button>
        </Tip>
      </div>

      {/* The foldable panel: pinned beside the rail when open (⌘B), or glided out as a floating overlay on rail hover when folded. */}
      <div
        className="sidebar-panel"
        inert={panelInert}
        onPointerEnter={cancelClosePeek}
        onPointerLeave={scheduleClosePeek}
      >
        <div className="sidebar-panel__head">
          <Text as="h2" variant="bodyLg" weight="semibold" tone="sidebar" truncate>
            {displayedTab === 'people' ? 'Chats' : displayedTab === 'boards' ? 'Boards' : displayedTab === 'designs' ? 'Designs' : displayedTab === 'create' ? 'Create' : displayedTab === 'docs' ? 'Docs' : 'Threads'}
          </Text>
          {displayedTab === 'boards' ? (
            <>
              <span className="cr-spacer" />
              <NewBoardButton />
            </>
          ) : displayedTab === 'designs' ? (
            <>
              <span className="cr-spacer" />
              <NewDesignButton />
            </>
          ) : displayedTab === 'create' ? (
            <>
              <span className="cr-spacer" />
              <IconButton
                tone="dark"
                icon="plus"
                iconSize={14}
                label="New image"
                onClick={() => {
                  closePeekNow();
                  if (view.name !== 'create' || view.item) navigate({ name: 'create' });
                  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.create-dock textarea')?.focus());
                }}
              />
            </>
          ) : displayedTab === 'people' ? (
            <>
              <span className="cr-spacer" />
              <IconButton
                tone="dark"
                icon="plus"
                iconSize={14}
                label="New message"
                shortcut="mod+shift+n"
                pressed={view.name === 'message'}
                onClick={() => {
                  closePeekNow();
                  navigate({ name: 'message' });
                }}
              />
            </>
          ) : null}
        </div>

        <div className="sidebar-threads" {...holdProps}>
          {displayedTab === 'people' ? (
            <People onSelect={closePeekNow} />
          ) : displayedTab === 'boards' ? (
            <BoardsSidebar onSelect={closePeekNow} />
          ) : displayedTab === 'designs' ? (
            <DesignsSidebar onSelect={closePeekNow} />
          ) : displayedTab === 'create' ? (
            <CreateSidebar onSelect={closePeekNow} />
          ) : displayedTab === 'docs' ? (
            <DocsSidebar onSelect={closePeekNow} />
          ) : (
            <>
              {waiting.length > 0 && (
                <section className="sidebar-group" aria-label="Needs you">
                  <SectionHeader label="Needs you" count={waiting.length} first folded={Boolean(folded.waiting)} onToggle={() => toggleFolded('waiting')} />
                  {!folded.waiting && waiting.map((w) => waitingRow(w))}
                </section>
              )}

              <section className="sidebar-group" aria-label="Threads" data-section="threads">
                {/* The panel is called Threads and Mark done takes a thread out of it: no "Open" heading. One is
                    only there to set them apart from Needs you, and only then can the group fold. */}
                {waiting.length > 0 && (
                  <SectionHeader label="Other threads" folded={Boolean(folded.threads)} unread={threadsFolded && unreadIds.size > 0} onToggle={() => toggleFolded('threads')} />
                )}
                {!threadsFolded && rest.length === 0 && (
                  <Text variant="caption" tone="sidebarSecondary" className="sidebar-empty">
                    {waiting.length
                      ? 'Nothing else is open.'
                      : me && Object.keys(threads).length
                        ? isPhone()
                          ? 'No open threads of yours. Use Search to find team threads.'
                          : 'No open threads of yours. Press ⌘K to find team threads.'
                        : doneCount
                          ? isPhone()
                            ? 'All caught up. Use Search to find done threads.'
                            : 'All caught up. Press ⌘K to find done threads.'
                          : view.name === 'new'
                            ? 'No threads yet.'
                            : 'No threads yet. Start one with New thread.'}
                  </Text>
                )}
                {!threadsFolded && rest.map((t) => threadRow(t))}
              </section>
            </>
          )}
        </div>

        {offerMacApp && <MacAppNote />}

        {/* Only shown when something is off; being connected is the normal state. */}
        {connection !== 'online' && (
          <div className="sidebar-footer">
            <div className={`sidebar-conn sidebar-conn--${connection}`}>
              <Icon name={connection === 'offline' ? 'wifiOff' : 'clock'} size={14} />
              <span role="status">{connection === 'connecting' ? 'Reconnecting…' : 'Offline'}</span>
              {canStart && (
                <Button size="slim" icon="play" disabled={starting} aria-label="Start Crew" onClick={() => void startConductor()}>
                  {starting ? 'Starting…' : 'Start'}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </nav>
  );
}

/** Closed "get the Mac app" note, kept on this device. */
const MAC_NOTE_KEY = 'crew.sidebar.macNoteClosed';

/** In a browser on a Mac: a small note that the app exists. Opens Settings, where the install is. */
function MacAppNote() {
  const [closed, setClosed] = useState(() => {
    try {
      return localStorage.getItem(MAC_NOTE_KEY) === '1';
    } catch {
      return false;
    }
  });
  if (closed) return null;
  const close = () => {
    // The Hide button goes away with the note: keep keyboard focus in the sidebar, on Settings.
    document.querySelector<HTMLElement>('.sidebar-rail-me')?.focus();
    setClosed(true);
    try {
      localStorage.setItem(MAC_NOTE_KEY, '1');
    } catch {
      // Not kept: it shows again next time.
    }
  };
  return (
    <div className="sidebar-mac-note">
      <button type="button" className="sidebar-mac-note__open cr-focusable" onClick={() => navigate({ name: 'settings' })}>
        <Icon name="download" size={14} />
        <span>
          <strong>On a Mac?</strong> Get the app
        </span>
      </button>
      <IconButton tone="dark" icon="close" iconSize={12} label="Hide" onClick={close} />
    </div>
  );
}

/** One install at a time. */
let installing = false;
const installListeners = new Set<() => void>();
const setInstalling = (on: boolean) => {
  installing = on;
  for (const l of installListeners) l();
};
const useInstalling = () =>
  useSyncExternalStore(
    (l) => (installListeners.add(l), () => installListeners.delete(l)),
    () => installing,
  );

/**
 * Shows on the rail while a new Crew is waiting (new commits on main, or a new release of the
 * installed app), with a red dot to say it is new. Clicking installs it and Crew restarts.
 * Settings → Updates does the same, with the version.
 */
function UpdateButton({ info }: { info: UpdateInfo }) {
  const working = useApp((s) => s.activity.filter((a) => a.status === 'running').length);
  const busy = useInstalling();
  const title = info.badge ? `${info.title} (${info.badge})` : info.title;
  const install = async () => {
    if (installing) return;
    if (info.stopsAgents && working && !window.confirm(`${working} agent${working === 1 ? ' is' : 's are'} working. Updating restarts the conductor and stops them. Update now?`)) return;
    setInstalling(true);
    let error: string | null;
    try {
      error = await window.crewHost!.updateApply();
    } catch (err) {
      error = String(err);
    }
    // On success Crew quits and opens the new version: stay busy until it does.
    if (!error) return;
    setInstalling(false);
    toast.error({ title: 'Could not update Crew', description: error });
  };
  return (
    <span className="sidebar-rail-item">
      <IconButton tone="dark" size="md" icon={busy ? 'clock' : 'arrowUp'} label={busy ? 'Updating Crew…' : title} disabled={busy} onClick={() => void install()} />
      {busy ? null : <span className="cr-dot cr-dot--notification" aria-hidden />}
    </span>
  );
}

/**
 * A thread in the list: its title and when; under it what is happening (or what it asks of you)
 * and what it spent; on the right the agents in it, and who started it when that is someone else.
 */
function ThreadRow({
  surface,
  title,
  thread,
  status,
  strong,
  unread,
  since,
  now,
  me,
  showSpend,
  selected,
  onClick,
}: {
  surface: 'light' | 'dark';
  title: string;
  thread?: Thread;
  status: string;
  /** What waits on you: the status line in full ink. */
  strong?: boolean;
  unread?: boolean;
  since?: number;
  now: number;
  me: string | null;
  showSpend: boolean;
  selected: boolean;
  onClick: () => void;
}) {
  const others = thread ? otherPeople(thread, me) : [];
  const spent = showSpend && thread ? usageLabel(thread.usage) : '';
  // The pile beside the title: the other people in it, then the agents, overlapping; two at most and a
  // count of the rest, so the title keeps its room.
  const everyone = [...others.map((p) => ({ person: p })), ...(thread?.roles ?? []).map((r) => ({ role: r }))];
  // A "+1" would take the room of the face it hides: show that face instead.
  const shown = everyone.slice(0, everyone.length === ROW_FACES + 1 ? ROW_FACES + 1 : ROW_FACES);
  const hidden = everyone.length - shown.length;
  const faces = shown.length ? (
    <span className="list-trailing face-pile row-faces">
      {shown.map((f) =>
        'person' in f ? <PersonFace key={`p:${f.person}`} email={f.person} size={18} /> : <RoleFace key={`r:${f.role}`} role={f.role} size="xs" />,
      )}
      {hidden > 0 ? (
        <span className="row-faces__more numeric" role="img" aria-label={`and ${hidden} more`}>
          +{hidden}
        </span>
      ) : null}
    </span>
  ) : null;
  return (
    <ListItem
      surface={surface}
      // The title wraps to a second line, so a long name reads in full (the faces stay on its first line).
      className={strong ? 'thread-list-item sidebar-waiting' : 'thread-list-item'}
      data-thread-id={thread?.id}
      title={title}
      tooltip={title}
      unread={unread}
      selected={selected}
      onClick={onClick}
      // The faces beside the title's first line, no date (the list is newest first); a status line only when
      // there is something to say (it asks you, it is working, what it spent).
      meta={
        since !== undefined || faces ? (
          <>
            {since !== undefined ? <Spinner size={11} label={`Working ${age(since, now)}`} /> : null}
            {faces}
          </>
        ) : undefined
      }
      subtitle={
        status || spent ? (
          <>
            <span className={strong ? 'sidebar-status-strong' : undefined}>{status}</span>
            {spent ? (
              <span className="sidebar-cost numeric" title={usageTitle(thread!.usage)}>
                {status ? ' · ' : ''}
                {spent}
              </span>
            ) : null}
          </>
        ) : undefined
      }
    />
  );
}

/** Direct messages (team server), the panel's Chats list: one row per conversation, laid out like a thread, bold while unread. */
function People({ onSelect }: { onSelect?: () => void }) {
  const view = useApp((s) => s.view);
  const now = useNow(30_000);
  const list = useDmList();
  return (
    <section className="sidebar-group" aria-label="Chats" data-section="people">
      {list.map((d) => (
        <DmRow key={d.id} dm={d} surface="dark" now={now} onOpen={onSelect} />
      ))}
      {list.length === 0 && (
        <button
          type="button"
          className="sidebar-more cr-focusable"
          aria-current={view.name === 'message' ? 'page' : undefined}
          onClick={() => {
            onSelect?.();
            navigate({ name: 'message' });
          }}
        >
          Message someone
        </button>
      )}
    </section>
  );
}

/** Your conversations, newest first. */
function useDmList() {
  const dms = useApp((s) => s.dms);
  return useMemo(() => Object.values(dms).sort((a, b) => b.updatedAt - a.updatedAt), [dms]);
}

type Dm = ReturnType<typeof useDmList>[number];

/**
 * A conversation, laid out like a thread: the name and when, the last message under it, the
 * faces on the right; bold while unread.
 */
function DmRow({ dm, surface, now, onOpen }: { dm: Dm; surface: 'light' | 'dark'; now: number; onOpen?: () => void }) {
  const view = useApp((s) => s.view);
  const me = useApp((s) => s.me);
  const people = useApp((s) => s.people);
  const seen = useApp((s) => s.dmSeen);
  const open = view.name === 'dm' && view.dmId === dm.id;
  // "You: …" for mine; a name only in a group, where it is not obvious who wrote.
  const others = dm.people.filter((p) => p !== me);
  const who = dm.last?.by === me ? 'You: ' : others.length > 1 && dm.last ? `${personName(dm.last.by, people)}: ` : '';
  const name = dmName(dm, me, people);
  return (
    <ListItem
      surface={surface}
      title={name}
      tooltip={name}
      unread={!open && dmUnread(dm, seen, me)}
      selected={open}
      onClick={() => {
        onOpen?.();
        navigate({ name: 'dm', dmId: dm.id });
      }}
      meta={age(dm.updatedAt, now)}
      subtitle={dm.last ? `${who}${dm.last.text || 'Image'}` : 'No messages yet'}
      trailing={
        <span className="list-trailing face-pile">
          {others.slice(0, 3).map((p) => (
            <OnlineFace key={p} email={p} size={18} />
          ))}
        </span>
      }
    />
  );
}
