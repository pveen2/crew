import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Thread } from '@crew/protocol';
import { Button, Dot, HoverPeek, IconButton, Icon, ListItem, Spinner, Text, Tip, cx, toast } from '@crew/ui';
import { createBoard, dmName, dmUnread, ensureThreads, isMine, isPhone, navigate, personName, setBoardsScope, startConductor, togglePreview, toggleSidebar, useApp, useIsPhone, waitingByThread, waitingLine, type UpdateInfo } from '../store';
import { offerMacApp } from '../macApp';
import { OnlineFace, PersonFace, RoleFace, age, otherPeople, usageLabel, usageTitle, useHeldOrder, useNow, useRoleLabels, useUpdateWaiting, threadStatus } from './common';
import { BoardNamePopover, BoardPeekRow, NewBoardButton } from './Boards';
import { BoardsSidebar } from './BoardsView';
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

/** Which card of the folded rail is open: one at a time. */
type Peek = 'threads' | 'people' | 'boards' | null;

/** What the panel beside the rail lists, kept on this device. */
const TAB_KEY = 'crew.sidebar.tab';
type Tab = 'threads' | 'people' | 'boards' | 'docs';
function loadTab(): Tab {
  try {
    const kept = localStorage.getItem(TAB_KEY);
    return kept === 'people' || kept === 'boards' || kept === 'docs' ? kept : 'threads';
  } catch {
    return 'threads';
  }
}

/** Threads in the folded rail's peek; the rest are a click away in the panel. */
const PEEK_ROWS = 8;
/** Faces on a thread row, people first; the rest are counted ("+2"). */
const ROW_FACES = 2;

/** Threads the sidebar loaded once to learn their title and owner (see Sidebar). */
const askedForThread = new Set<string>();

/**
 * The nav, as in VS Code or Slack: an icon rail that always stays, and beside it a panel with the
 * list its selected icon stands for (your threads, or your conversations). ⌘B folds only the panel,
 * so the icons never move; folded, hovering an icon shows its list in a card.
 * Boards and Docs are pages too: their icon opens the page, and the panel beside it shows whose boards or
 * docs it lists, then the newest. Closed threads and the agents are found with search, ⌘K.
 */
export function Sidebar({ onSearch }: { onSearch: () => void }) {
  const view = useApp((s) => s.view);
  const teamName = useApp((s) => s.teamName) || 'Crew';
  const threads = useApp((s) => s.threads);
  const details = useApp((s) => s.details);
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
  const panelInert = drawerShut || collapsed;
  const unreadDms = useApp((s) => Object.values(s.dms).filter((d) => dmUnread(d, s.dmSeen, s.me) && !(s.view.name === 'dm' && s.view.dmId === d.id)).length);
  const labels = useRoleLabels();
  const update = useUpdateWaiting(window.crewHost?.updateCheck);
  const [folded, toggleFolded] = useFolded();
  const [chosenTab, setChosenTab] = useState<Tab>(loadTab);
  // Without a team server there are no people: the panel lists threads (or boards).
  const tab: Tab = me || chosenTab !== 'people' ? chosenTab : 'threads';
  const setTab = (next: Tab) => {
    setChosenTab(next);
    try {
      localStorage.setItem(TAB_KEY, next);
    } catch {
      /* storage unavailable: the choice lasts for this session */
    }
  };

  // Sync the sidebar panel with the active view: opening a DM shows People; a board or Boards, Boards;
  // Docs, Docs; a thread, Threads.
  const openBoard = useApp((s) => (s.view.name === 'thread' ? Boolean((s.threads[s.view.threadId] ?? s.done[s.view.threadId] ?? s.details[s.view.threadId]?.thread)?.board) : false));
  useEffect(() => {
    if (me && (view.name === 'dm' || view.name === 'message')) setTab('people');
    else if (view.name === 'boards' || view.name === 'docs') setTab(view.name);
    else if (view.name === 'thread') setTab(openBoard ? 'boards' : 'threads');
  }, [view.name, me, openBoard]);
  // Docs and Boards again (⌘K, or the rail while another list shows): their list comes back too.
  useEffect(() => {
    if (view.name === 'boards' || view.name === 'docs') setTab(view.name);
  }, [view]);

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
  const selected = (threadId: string) => view.name === 'thread' && view.threadId === threadId;
  const [openPeek, setOpenPeek] = useState<Peek>(null);
  // A card only while the panel is folded: unfolding it (⌘B) closes the card.
  const peekOf = (which: Exclude<Peek, null>) => ({
    open: collapsed && openPeek === which,
    onOpenChange: (next: boolean) =>
      setOpenPeek((cur) => {
        if (!next) return cur === which ? null : cur;
        // Hovering while the panel is open: no card, and none waiting to show when it folds.
        if (!collapsed) return null;
        // Hovering the other icon doesn't take over a card you are working in with the keyboard.
        // (Pressing the other icon moves focus to it first, so that still switches.)
        if (cur && cur !== which && document.activeElement?.closest('.cr-peek')) return cur;
        return which;
      }),
  });
  useEffect(() => {
    if (!collapsed) setOpenPeek(null);
  }, [collapsed]);
  const threadsPeek = peekOf('threads');
  const setPeek = threadsPeek.onOpenChange;
  const peek = threadsPeek.open;
  /**
   * A list icon on the rail switches the panel's list. It never folds or opens the panel: that is
   * ⌘B (or the title bar's button), so going from Threads to People to Boards doesn't shift the page.
   * Folded, a press pins the icon's card instead (HoverPeek), as hovering shows it.
   */
  const pickTab = (next: Tab) => {
    if (!collapsed) setOpenPeek(null);
    setTab(next);
  };
  /** Boards and Docs: the icon opens the page, with its list in the panel (open or folded, as it was). */
  const pickPlace = (next: 'boards' | 'docs') => {
    setOpenPeek(null);
    setTab(next);
    if (view.name !== next) navigate({ name: next });
  };
  /** "N more": the panel, on that list, with that group unfolded. */
  const showAll = (section: SectionId | 'boards') => {
    setOpenPeek(null);
    // The card counts every board: its "N more" shows them all, whatever the panel was filtered to.
    if (section === 'boards') setBoardsScope('all');
    setTab(section === 'people' ? 'people' : section === 'boards' ? 'boards' : 'threads');
    if (section !== 'boards' && folded[section]) toggleFolded(section);
    toggleSidebar(false);
    // Bring the group into view, its first row focused, once the panel has rendered it.
    requestAnimationFrame(() => {
      // Scroll the list itself: scrollIntoView would also scroll the nav sideways while it widens.
      const group = document.querySelector<HTMLElement>(`.sidebar-panel [data-section="${section}"]`);
      const list = group?.closest<HTMLElement>('.sidebar-threads');
      if (group && list) list.scrollTop += group.getBoundingClientRect().top - list.getBoundingClientRect().top;
      group?.querySelector<HTMLElement>('.cr-list-item, .board-row')?.focus({ preventScroll: true });
    });
  };
  // A row in the panel (dark surface) or in the folded rail's peek (light); a click in the peek closes it.
  const waitingRow = ({ threadId, items }: (typeof waiting)[number], surface: 'light' | 'dark') => {
    const first = items[0]!;
    const thread = threads[threadId] ?? done[threadId] ?? details[threadId]?.thread;
    const line = waitingLine(first, labels, first.by ? personName(first.by, people) : '');
    return (
      <ThreadRow
        key={threadId}
        surface={surface}
        title={thread?.title ?? first.title}
        thread={thread}
        status={items.length > 1 ? `${line} · +${items.length - 1} more` : line}
        strong
        unread={items.some((i) => !inboxRead[i.id])}
        since={runningSince.get(threadId)}
        now={now}
        me={me}
        showSpend={showSpend}
        selected={selected(threadId)}
        onClick={() => {
          setPeek(false);
          openThread(threadId, true);
        }}
      />
    );
  };
  const threadRow = (t: Thread, surface: 'light' | 'dark') => (
    <ThreadRow
      key={t.id}
      surface={surface}
      title={t.title}
      thread={t}
      status={threadStatus(t, labels)}
      since={runningSince.get(t.id)}
      now={now}
      me={me}
      showSpend={showSpend}
      selected={selected(t.id)}
      onClick={() => {
        setPeek(false);
        openThread(t.id);
      }}
    />
  );
  /** The open threads fold only under their heading, which shows only when something needs you. */
  const threadsFolded = waiting.length > 0 && Boolean(folded.threads);
  const settingsLabel = me ? `Settings (${personName(me, people)})` : 'Settings';
  /** The rail icon of the list the open panel shows. */
  const shown = (t: Tab) => !collapsed && tab === t;

  return (
    <nav className={cx('sidebar', collapsed && 'sidebar--collapsed')} aria-label="Main">
      {/* The rail: always there, the same icons in the same place whether the panel is open or not. */}
      <div className="sidebar-rail" inert={drawerShut}>
        <Tip content={`${teamName} · Team`}>
          <button type="button" className="sidebar-rail-brand cr-focusable" aria-label={`${teamName}: your agents and team settings`} onClick={() => navigate({ name: 'team' })}>
            <span className="brand-tile" aria-hidden>
              {teamName.slice(0, 1).toUpperCase()}
            </span>
          </button>
        </Tip>
        <IconButton tone="dark" size="md" icon="plus" label="New thread" shortcut="mod+n" pressed={view.name === 'new'} onClick={() => navigate({ name: 'new' })} />
        <IconButton tone="dark" size="md" icon="search" label="Search" shortcut="mod+k" onClick={onSearch} />
        <span className="sidebar-rail-sep" aria-hidden />
        {/* Threads: picks the panel's list; folded, hover shows the same rows in a card beside the rail. */}
        <HoverPeek
          open={peek}
          onOpenChange={setPeek}
          label="Threads"
          trigger={
            <button
              type="button"
              aria-label={waiting.length ? `Threads, ${waiting.length} waiting on you` : 'Threads'}
              // Open panel: whether it shows this list. Folded: whether the card is open (HoverPeek).
              aria-expanded={collapsed ? undefined : shown('threads')}
              className={cx('cr-icon-button cr-icon-button--md cr-icon-button--dark sidebar-rail-tab', shown('threads') && 'sidebar-rail-tab--shown', peek && 'cr-icon-button--pressed')}
              onClick={(e) => {
                // Folded: the press pins the card (HoverPeek); open: it only switches the list.
                if (!collapsed) e.preventDefault();
                pickTab('threads');
              }}
            >
              <Icon name="threads" size={15} />
              {waiting.length ? <span className="sidebar-rail-count numeric" aria-hidden>{waiting.length > 9 ? '9+' : waiting.length}</span> : null}
            </button>
          }
        >
          {waiting.length > 0 && (
            <section aria-label="Needs you">
              <div className="sidebar-peek__heading">
                Needs you <span className="numeric">{waiting.length}</span>
              </div>
              {waiting.map((w) => waitingRow(w, 'light'))}
            </section>
          )}
          <section aria-label="Threads">
            {/* A heading only to set them apart from Needs you: the list is your open threads, done ones leave it. */}
            {waiting.length > 0 && <div className="sidebar-peek__heading sidebar-peek__heading--divided">Other threads</div>}
            {rest.length === 0 && (
              <Text variant="caption" tone="secondary" className="sidebar-peek__empty">
                {waiting.length ? 'Nothing else is open.' : doneCount ? 'All done. Search (⌘K) finds them.' : 'No threads yet. Start one with +.'}
              </Text>
            )}
            {rest.slice(0, PEEK_ROWS).map((t) => threadRow(t, 'light'))}
          </section>
          {rest.length > PEEK_ROWS ? (
            <div className="sidebar-peek__footer">
              <button type="button" className="sidebar-peek__more cr-focusable" onClick={() => showAll('threads')}>
                {rest.length - PEEK_ROWS} more
              </button>
            </div>
          ) : null}
        </HoverPeek>
        {me ? <RailPeople unread={unreadDms} folded={collapsed} shown={shown('people')} onPick={() => pickTab('people')} {...peekOf('people')} onMore={() => showAll('people')} /> : null}
        {/* Boards: moodboards of pinned images. A place, like Docs: after the conversations, before Docs. */}
        <RailBoards folded={collapsed} shown={shown('boards')} active={openBoard || view.name === 'boards'} onPick={() => pickPlace('boards')} {...peekOf('boards')} onMore={() => showAll('boards')} />
        {/* A place, like Threads and Chats, so below the line; last, as you look at it when you want to. The button has no unread dot (the cards do). */}
        <IconButton
          tone="dark"
          size="md"
          icon="gallery"
          label="Docs"
          className={cx('sidebar-rail-tab', shown('docs') && 'sidebar-rail-tab--shown')}
          pressed={!shown('docs') && view.name === 'docs'}
          aria-current={view.name === 'docs' ? 'page' : undefined}
          onClick={() => pickPlace('docs')}
        />
        <span className="cr-spacer" />
        {update ? <UpdateButton info={update} /> : null}
        {canStart ? (
          <IconButton tone="dark" size="md" icon={starting ? 'clock' : 'play'} label={starting ? 'Starting Crew…' : 'Start Crew'} disabled={starting} onClick={() => void startConductor()} />
        ) : connection !== 'online' && (
          // Only shown when something is off; being connected is the normal state.
          <Tip content={connection === 'connecting' ? 'Reconnecting…' : 'Offline'}>
            <span className={`sidebar-conn--${connection} sidebar-rail-conn`} role="status" aria-label={connection === 'connecting' ? 'Reconnecting' : 'Offline'}>
              <Icon name={connection === 'offline' ? 'wifiOff' : 'clock'} size={14} />
            </span>
          </Tip>
        )}
        <Tip content={settingsLabel} shortcut="mod+,">
          <button
            type="button"
            className={cx('cr-icon-button cr-icon-button--md cr-icon-button--dark sidebar-rail-me', view.name === 'settings' && 'cr-icon-button--pressed')}
            aria-label={settingsLabel}
            aria-current={view.name === 'settings' ? 'page' : undefined}
            onClick={() => navigate({ name: 'settings' })}
          >
            {me ? <PersonFace email={me} size={20} decorative /> : <Icon name="settings" size={15} />}
          </button>
        </Tip>
      </div>

      {/* The panel: the list the rail's selected icon stands for. ⌘B folds it. */}
      <div className="sidebar-panel" inert={panelInert}>
        <div className="sidebar-panel__head">
          <Text as="h2" variant="bodyLg" weight="semibold" tone="sidebar" truncate>
            {tab === 'people' ? 'People' : tab === 'boards' ? 'Boards' : tab === 'docs' ? 'Docs' : 'Threads'}
          </Text>
          {tab === 'boards' ? (
            <>
              <span className="cr-spacer" />
              <NewBoardButton />
            </>
          ) : null}
        </div>

        <div className="sidebar-threads" {...holdProps}>
          {tab === 'people' ? (
            <People />
          ) : tab === 'boards' ? (
            <BoardsSidebar />
          ) : tab === 'docs' ? (
            <DocsSidebar />
          ) : (
            <>
              {waiting.length > 0 && (
                <section className="sidebar-group" aria-label="Needs you">
                  <SectionHeader label="Needs you" count={waiting.length} first folded={Boolean(folded.waiting)} onToggle={() => toggleFolded('waiting')} />
                  {!folded.waiting && waiting.map((w) => waitingRow(w, 'dark'))}
                </section>
              )}

              <section className="sidebar-group" aria-label="Threads" data-section="threads">
                {/* The panel is called Threads and Mark done takes a thread out of it: no "Open" heading. One is
                    only there to set them apart from Needs you, and only then can the group fold. */}
                {waiting.length > 0 && (
                  <SectionHeader label="Other threads" folded={Boolean(folded.threads)} onToggle={() => toggleFolded('threads')} />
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
                            : 'No threads yet. Start one with +.'}
                  </Text>
                )}
                {!threadsFolded && rest.map((t) => threadRow(t, 'dark'))}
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

/** Direct messages (team server), the panel's People list: one row per conversation, laid out like a thread, bold while unread. */
function People() {
  const view = useApp((s) => s.view);
  const now = useNow(30_000);
  const list = useDmList();
  return (
    <section className="sidebar-group" aria-label="People" data-section="people">
      {list.map((d) => (
        <DmRow key={d.id} dm={d} surface="dark" now={now} />
      ))}
      {/* No button on the heading: New message is ⇧⌘N and ⌘K. With no conversations yet, a quiet row starts one. */}
      {list.length === 0 && (
        <button type="button" className="sidebar-more cr-focusable" aria-current={view.name === 'message' ? 'page' : undefined} onClick={() => navigate({ name: 'message' })}>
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
 * faces on the right; bold while unread. In the sidebar (dark surface) or the rail's peek (light).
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

/** Conversations in the folded rail's peek; the rest are in the panel. */
const PEEK_DMS = 8;

/** The rail's People icon: picks the panel's list; folded, hover shows your conversations, like the threads icon does. */
function RailPeople({
  unread,
  open: peek,
  onOpenChange: setPeek,
  onMore,
  shown,
  onPick,
  folded,
}: {
  unread: number;
  /** The panel is folded: the card says whether it is open. */
  folded: boolean;
  /** The panel is open on People. */
  shown: boolean;
  /** Pressed: the panel on People, or its card while folded (see pickTab). */
  onPick: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMore: () => void;
}) {
  const view = useApp((s) => s.view);
  const list = useDmList();
  const now = useNow(30_000);
  const close = () => setPeek(false);
  return (
    <HoverPeek
      open={peek}
      onOpenChange={setPeek}
      label="People"
      trigger={
        <button
          type="button"
          aria-label={unread ? `People, ${unread} unread` : 'People'}
          // Open panel: whether it shows this list. Folded: whether the card is open (HoverPeek).
          aria-expanded={folded ? undefined : shown}
          className={cx(
            'cr-icon-button cr-icon-button--md cr-icon-button--dark sidebar-rail-tab',
            shown && 'sidebar-rail-tab--shown',
            (peek || (!shown && (view.name === 'message' || view.name === 'dm'))) && 'cr-icon-button--pressed',
          )}
          onClick={(e) => {
            // Folded: the press pins the card (HoverPeek); open: it only switches the list.
            if (!folded) e.preventDefault();
            onPick();
          }}
        >
          <Icon name="chats" size={15} />
          {unread ? <span className="cr-dot cr-dot--notification" aria-hidden /> : null}
        </button>
      }
    >
      <div className="sidebar-peek__heading">People</div>
      {list.length === 0 && (
        <button
          type="button"
          className="sidebar-peek__more cr-focusable"
          onClick={() => {
            close();
            navigate({ name: 'message' });
          }}
        >
          Message someone
        </button>
      )}
      {list.slice(0, PEEK_DMS).map((d) => (
        <DmRow key={d.id} dm={d} surface="light" now={now} onOpen={close} />
      ))}
      {list.length > PEEK_DMS ? (
        <div className="sidebar-peek__footer">
          <button
            type="button"
            className="sidebar-peek__more cr-focusable"
            onClick={onMore}
          >
            {list.length - PEEK_DMS} more
          </button>
        </div>
      ) : null}
    </HoverPeek>
  );
}

/** Boards in the folded rail's peek; the rest are in the panel. */
const PEEK_BOARDS = 8;

/** The rail's Boards icon: picks the panel's list; folded, hover shows your boards, like Threads and People. */
function RailBoards({
  open: peek,
  onOpenChange: setPeek,
  onMore,
  shown,
  active,
  onPick,
  folded,
}: {
  folded: boolean;
  shown: boolean;
  /** Currently viewing a board. */
  active: boolean;
  onPick: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMore: () => void;
}) {
  const view = useApp((s) => s.view);
  const threads = useApp((s) => s.threads);
  const [creating, setCreating] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const list = useMemo(
    () =>
      Object.values(threads)
        .filter((t) => t.board)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [threads],
  );
  const selectedId = view.name === 'thread' ? view.threadId : undefined;
  const close = () => setPeek(false);
  return (
    <>
      <HoverPeek
        open={peek}
        onOpenChange={setPeek}
        label="Boards"
        trigger={
          <button
            ref={triggerRef}
            type="button"
            aria-label="Boards"
            aria-expanded={folded ? undefined : shown}
            className={cx(
              'cr-icon-button cr-icon-button--md cr-icon-button--dark sidebar-rail-tab',
              shown && 'sidebar-rail-tab--shown',
              (peek || (!shown && active)) && 'cr-icon-button--pressed',
            )}
            onClick={(e) => {
              e.preventDefault();
              onPick();
            }}
          >
            <Icon name="pin" size={15} />
          </button>
        }
      >
        <div className="sidebar-peek__heading">Boards</div>
        {list.length === 0 ? (
          <button
            type="button"
            className="sidebar-peek__more cr-focusable"
            onClick={() => {
              close();
              setCreating(true);
            }}
          >
            New board
          </button>
        ) : (
          list.slice(0, PEEK_BOARDS).map((b) => (
            <BoardPeekRow
              key={b.id}
              board={b}
              selected={b.id === selectedId}
              onOpen={() => {
                close();
                navigate({ name: 'thread', threadId: b.id });
              }}
            />
          ))
        )}
        {list.length > PEEK_BOARDS ? (
          <div className="sidebar-peek__footer">
            <button type="button" className="sidebar-peek__more cr-focusable" onClick={onMore}>
              {list.length - PEEK_BOARDS} more
            </button>
          </div>
        ) : null}
      </HoverPeek>
      <BoardNamePopover
        open={creating}
        onClose={() => setCreating(false)}
        anchor={triggerRef}
        onDone={async (name) => {
          const b = await createBoard(name);
          navigate({ name: 'thread', threadId: b.id });
        }}
      />
    </>
  );
}
