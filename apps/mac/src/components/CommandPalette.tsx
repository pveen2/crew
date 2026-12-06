import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Command, CommandEmpty, CommandGroup, CommandGroupLabel, CommandInput, CommandItem, CommandList } from '@ui-sdk/react/command';
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog';
import { matchRanges, matchSegments } from '@ui-sdk/react/text-match';
import type { DocSummary, SearchHit } from '@crew/protocol';
import { Icon, toast, type IconName } from '@crew/ui';
import { askNotificationPermission, notificationPermission } from '../notify';
import { dmName, getSelectedListRow, isMine, loadDocs, loadedThreads, mayCloseBoard, boardOf, openBoardThread, navigate, openDoc, openShareDialog, personName, searchMessages, setNotify, setShowSpend, setTheme, useApp, type Theme } from '../store';
import { RoleFace, age, closeBoardWithUndo, closeWithUndo, leave, reopen, reopenBoardNow, roleLabel, useRoleLabels } from './common';
import { pinCount } from './Boards';
import { designList, frameCount, loadDesigns, useDesigns } from '../designs';
import { designsBeforeThreads } from '../design-canvas';

/** With nothing typed: the most recent few of each kind, so the list stays short. */
const RECENT = { threads: 6, boards: 4, designs: 4, docs: 4, done: 0 };

interface Entry {
  value: string;
  label: string;
  /** A second line: the words around a match in a message. */
  snippet?: string;
  /** More words the search matches (the thread a doc came from, an agent's description). */
  keywords?: string[];
  icon: ReactNode;
  meta?: string;
  /** A key shown on the right, like the menu of a Mac app (⌘N). */
  keys?: string;
  run: () => void;
  /** Keeps the palette open (it shows another page). */
  stay?: boolean;
}

/** Every keyboard shortcut in the app, for the Keyboard shortcuts page in ⌘K. */
const SHORTCUTS: { keys: string; label: string; where?: string; teamOnly?: boolean }[] = [
  { keys: '⌘K', label: 'Search and quick actions' },
  { keys: '⌘N', label: 'New thread' },
  { keys: '⌘⇧N', label: 'New message', where: 'On a team server', teamOnly: true },
  { keys: '⌘⇧D', label: 'Mark thread done, or reopen it', where: 'In a thread, or on a row in All threads or Done' },
  { keys: '↑ ↓', label: 'Move between threads', where: 'In All threads or Done (J and K too)' },
  { keys: '⌘J', label: 'Show or hide the chat beside a doc, board or design', where: 'With a doc, board or design open' },
  { keys: '⌘Z / ⇧⌘Z', label: 'Undo or redo a move or edit', where: 'In a design' },
  { keys: '⇧1 / ⇧2', label: 'Zoom to fit, zoom to the selection', where: 'In a design' },
  { keys: '⌘D', label: 'Duplicate the selected frames', where: 'In a design' },
  { keys: 'Space + drag', label: 'Pan the artboard', where: 'In a design' },
  { keys: '⌘⇧C', label: 'Add a note on selected text or page', where: 'In a doc or browser tab' },
  { keys: '[ ]', label: 'Previous or next note', where: 'With notes in a doc or browser tab' },
  { keys: '⌘T', label: 'New browser tab', where: 'With a doc open (Mac app)' },
  { keys: '⌘W', label: 'Close the current tab', where: 'With a doc open' },
  { keys: '⌘⌫', label: 'Remove a doc from Docs', where: 'On the Docs page' },
  { keys: '⌘B', label: 'Show or hide the sidebar' },
  { keys: '⌘,', label: 'Open Settings' },
  { keys: '↵', label: 'Send', where: 'In the composer' },
  { keys: '⇧↵', label: 'New line', where: 'In the composer' },
  { keys: 'Esc', label: 'Close search, a menu, or a doc' },
];

/** One doc per thread and title, its newest version (by when it was made), most recently shown first. */
function newestPerTitle(docs: DocSummary[]): DocSummary[] {
  const best = new Map<string, DocSummary>();
  for (const d of docs) {
    const key = `${d.threadId}\n${d.title}`;
    const had = best.get(key);
    if (!had || d.createdAt > had.createdAt || (d.createdAt === had.createdAt && d.shownAt > had.shownAt)) best.set(key, d);
  }
  return [...best.values()].sort((a, b) => b.shownAt - a.shownAt);
}

/** Lowercase, without accents: "Café" finds "cafe". */
const fold = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * Every word typed is in the label or a keyword: "fix banner" finds "Fix the checkout banner".
 * Not fuzzy: scattered letters ("linen" in "Newsletter … autumn") no longer count. Messages from
 * the server's search are already a match.
 */
function wordsFilter(item: { value: string; label: string; keywords?: string[] }, query: string): number {
  if (item.value.startsWith('msg:')) return 1;
  const words = fold(query).split(/\s+/).filter(Boolean);
  const label = fold(item.label);
  const text = [label, ...(item.keywords ?? []).map(fold)].join(' ');
  if (!words.every((w) => text.includes(w))) return 0;
  // A title with every word first (starting with the first word before one that only has them), then a
  // title that starts with the first word, then a match through keywords (a doc's thread title).
  const all = words.every((w) => label.includes(w));
  const starts = label.startsWith(words[0]!);
  return all ? (starts ? 4 : 3) : starts ? 2 : 1;
}

/**
 * Whether an entry matches, for Command (which keeps the rows in the order shown). How well it matches
 * orders the rows inside their group (rankWithin).
 */
function matches(item: { value: string; label: string; keywords?: string[] }, query: string): number {
  return wordsFilter(item, query) > 0 ? 1 : 0;
}

/** A group's entries, best match first; equal ones keep their order. */
function rankWithin<T extends { value: string; label: string; keywords?: string[] }>(entries: T[], query: string): T[] {
  return entries
    .map((e, i) => ({ e, i, score: wordsFilter(e, query) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.e);
}

/** `text` with the typed words in bold (UI SDK text-match). */
function Highlight({ text, query }: { text: string; query: string }) {
  const words = query.trim().split(/\s+/).filter(Boolean);
  const ranges = words.flatMap((w) => matchRanges(text, w, 'contains'));
  if (!ranges.length) return <>{text}</>;
  ranges.sort((a, b) => a.start - b.start);
  return (
    <>
      {matchSegments(text, ranges).map((seg, i) => (seg.match ? <mark key={i}>{seg.text}</mark> : <span key={i}>{seg.text}</span>))}
    </>
  );
}

/**
 * What was said that matches `query`, from the server, a moment after typing stops. Only hits for
 * what is typed now: while the next answer is on its way, Enter cannot open a match for old words.
 */
function useMessageHits(query: string, open: boolean): { hits: SearchHit[]; loading: boolean } {
  const [found, setFound] = useState<{ q: string; hits: SearchHit[] }>({ q: '', hits: [] });
  const q = query.trim();
  // Closed: forget them, so the same words typed again later wait for a fresh answer.
  useEffect(() => {
    if (!open) setFound({ q: '', hits: [] });
  }, [open]);
  useEffect(() => {
    if (!open || q.length < 2) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void searchMessages(q)
        .then((hits) => live && setFound({ q, hits }))
        .catch(() => live && setFound({ q, hits: [] }));
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [q, open]);
  const loading = open && q.length >= 2 && found.q !== q;
  return { hits: open && found.q === q ? found.hits : [], loading };
}

/**
 * Search (⌘K): every thread, open or done, every doc, the agents and the people. This is where the
 * Done and Agents screens went. A doc opens in the thread it came from; Go to → Docs opens the gallery.
 * Unmounts shortly after closing so none of its 17 store subscriptions run while closed.
 */
export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  useEffect(() => {
    if (open || !mounted) return;
    const t = window.setTimeout(() => setMounted(false), 220);
    return () => window.clearTimeout(t);
  }, [open, mounted]);
  if (!mounted) return null;
  return <CommandPaletteBody open={open} onClose={onClose} />;
}

function CommandPaletteBody({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<'search' | 'keys'>('search');
  const view = useApp((s) => s.view);
  const threads = useApp((s) => s.threads);
  const sharing = useApp((s) => s.sharing);
  const shares = useApp((s) => s.shares);
  const details = useApp(loadedThreads);
  const closing = useApp((s) => s.closing);
  const done = useApp((s) => s.done);
  const boards = useApp((s) => s.boards);
  const closedBoards = useApp((s) => s.closedBoards);
  const closingBoards = useApp((s) => s.closingBoards);
  const docs = useApp((s) => s.docs);
  const designs = useDesigns((s) => s.list);
  const roles = useApp((s) => s.roles);
  const dms = useApp((s) => s.dms);
  const me = useApp((s) => s.me);
  const people = useApp((s) => s.people);
  const showSpend = useApp((s) => s.showSpend);
  const theme = useApp((s) => s.theme);
  const notify = useApp((s) => s.notify);
  const labels = useRoleLabels();
  const { hits, loading: searchingMessages } = useMessageHits(query, open);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setPage('search');
    // Docs made since the app connected.
    void loadDocs().catch(() => undefined);
    void loadDesigns();
  }, [open]);

  // Back from the shortcuts page: typing goes to search again.
  useEffect(() => {
    if (!open || page !== 'search') return;
    const id = requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.palette__field input')?.focus());
    return () => cancelAnimationFrame(id);
  }, [page, open]);

  // Closed: the list as it was (it is still there while the dialog fades), not built again for every
  // change in every thread, which is most of what happens in the app.
  const built = useRef<Array<{ label: string; entries: Entry[] }>>([]);
  const groups = useMemo(() => {
    if (!open) return built.current;
    const now = Date.now();
    const icon = (name: IconName) => <Icon name={name} size={14} />;
    const typed = query.trim().length > 0;
    const cut = <T,>(list: T[], n: number) => (typed ? list : list.slice(0, n));
    const byRecent = <T extends { updatedAt: number }>(list: T[]) => [...list].sort((a, b) => b.updatedAt - a.updatedAt);

    // Each open thread opens (boards live in their own group below); once something is typed it can also be marked done from here,
    // as a done one can be reopened (not one already in its Undo moment).
    const openAll = Object.values(threads);
    // A board's thread says which board it is on, and opens there, beside the board.
    const boardTitle = (t: { boardId?: string }) => (t.boardId ? boardOf({ boards, closedBoards }, t.boardId)?.title : undefined);
    const openThread = (t: { id: string; boardId?: string }) => (t.boardId ? openBoardThread(t.boardId, t.id) : navigate({ name: 'thread', threadId: t.id }));
    const onBoard = (t: { boardId?: string }) => {
      const b = boardTitle(t);
      return b ? { snippet: `On ${b}`, keywords: [b, 'board'] } : {};
    };
    const threadEntries: Entry[] = cut(byRecent(openAll), RECENT.threads).flatMap((t) => [
      {
        value: `thread:${t.id}`,
        label: t.title,
        ...onBoard(t),
        icon: icon('threads'),
        meta: age(t.updatedAt, now),
        run: () => openThread(t),
      },
      ...(typed && !closing[t.id]
        ? [
            {
              value: `close:${t.id}`,
              label: `Mark done: ${t.title}`,
              keywords: ['done', 'close', 'archive', 'finish', 'complete'],
              icon: icon('check'),
              run: () => closeWithUndo(t.id),
            },
          ]
        : []),
    ]);
    const boardEntries: Entry[] = cut(byRecent(Object.values(boards)), RECENT.boards).flatMap((b) => [
      {
        value: `board:${b.id}`,
        label: b.title,
        keywords: ['board', 'moodboard', 'pins'],
        icon: icon('pin'),
        meta: pinCount(b.pins.count),
        run: () => navigate({ name: 'board', boardId: b.id }),
      },
      ...(typed && !closingBoards[b.id] && mayCloseBoard(b, me)
        ? [
            {
              value: `closeboard:${b.id}`,
              label: `Close board: ${b.title}`,
              keywords: ['close', 'archive', 'board'],
              icon: icon('check'),
              run: () => closeBoardWithUndo(b.id),
            },
          ]
        : []),
    ]);
    const designEntries: Entry[] = cut(designList(designs), RECENT.designs).map((d) => ({
      value: `design:${d.id}`,
      label: d.title,
      keywords: ['design', 'frames', 'ads', d.threadTitle],
      icon: icon('frame'),
      meta: frameCount(d.frameCount),
      run: () => navigate({ name: 'design', designId: d.id }),
    }));
    const docEntries: Entry[] = cut(
      // Archived ones too (removed from the Docs page): they still open in their thread. With nothing
      // typed, a thread's versions under one title are one row, the newest, as on the Docs page.
      // Typed: every version, so an older one with the same title can still be found.
      typed ? Object.values(docs ?? {}).sort((a, b) => b.shownAt - a.shownAt) : newestPerTitle(Object.values(docs ?? {})),
      RECENT.docs,
    ).map((d) => ({
      value: `doc:${d.id}`,
      label: d.title,
      keywords: [d.threadTitle],
      icon: icon('document'),
      meta: age(d.shownAt, now),
      run: () => void openDoc(d),
    }));
    // Each done thread opens; once something is typed it can also be reopened from here
    // (not one still in its Undo moment: Undo is the way back for that one).
    const doneEntries: Entry[] = cut(byRecent(Object.values(done)), RECENT.done).flatMap((t) => [
      {
        value: `done:${t.id}`,
        label: t.title,
        ...onBoard(t),
        icon: icon('checkCircle'),
        meta: `Done · ${age(t.updatedAt, now)}`,
        run: () => openThread(t),
      },
      ...(typed && !closing[t.id]
        ? [
            {
              value: `reopen:${t.id}`,
              label: `Reopen: ${t.title}`,
              keywords: ['reopen', 'undo', 'not done', 'unarchive', 'open again'],
              icon: icon('reload'),
              run: () => reopen(t.id),
            },
          ]
        : []),
    ]);
    const agentEntries: Entry[] = roles.map((r) => ({
      value: `agent:${r.name}`,
      label: `Ask the ${r.label}`,
      keywords: [r.description, 'agent'],
      icon: <RoleFace role={r.name} size="xs" decorative />,
      run: () => navigate({ name: 'new', role: r.name }),
    }));
    // Everyone you can message: an existing chat opens, anyone else starts a new message to them.
    const chats = byRecent(Object.values(dms));
    const solo = new Map(chats.filter((d) => d.people.filter((p) => p !== me).length === 1).map((d) => [d.people.find((p) => p !== me)!, d]));
    const peopleEntries: Entry[] = me
      ? [
          ...chats.map((d) => ({
            value: `dm:${d.id}`,
            label: dmName(d, me, people),
            keywords: ['message'],
            icon: icon('chats'),
            run: () => navigate({ name: 'dm', dmId: d.id }),
          })),
          ...people
            .filter((p) => p.email !== me && !solo.has(p.email))
            .map((p) => ({
              value: `person:${p.email}`,
              label: p.name,
              keywords: [p.email, 'message'],
              icon: icon('chats'),
              meta: 'New message',
              run: () => navigate({ name: 'message', to: p.email }),
            })),
        ]
      : [];
    // The open thread: what you can do with it, first, so ⌘K then Enter marks it done.
    // A done thread (opened from Done or search) can be reopened and shared, not marked done again.
    // An older done thread, not in the Done list, is known from its loaded details.
    // In All threads or Done: the selected row, as if it were open.
    const hereId = view.name === 'thread' ? view.threadId : view.name === 'all' || view.name === 'done' ? getSelectedListRow() : null;
    const here = hereId ? (threads[hereId] ?? done[hereId] ?? details[hereId]?.thread) : undefined;
    // Same as the Share button in the thread's header: the lead's chat, when the server can share.
    const canShare = Boolean(here && sharing && view.name === 'thread' && (!view.sessionId || view.sessionId === here.rootSessionId));
    // From a list the thread is not on screen: its title goes under the action.
    const inList = here && view.name !== 'thread' ? here.title : undefined;
    const hereBoard = view.name === 'board' ? boardOf({ boards, closedBoards }, view.boardId) : undefined;
    const boardHere: Entry[] = !hereBoard || closingBoards[hereBoard.id]
      ? []
      : hereBoard.closedAt !== null
        ? [{ value: `here:reopenboard:${hereBoard.id}`, label: 'Reopen board', keywords: ['reopen', 'open again', 'board'], icon: icon('reload'), run: () => reopenBoardNow(hereBoard.id) }]
        : mayCloseBoard(hereBoard, me)
          ? [{ value: `here:closeboard:${hereBoard.id}`, label: 'Close board', keywords: ['close', 'archive', 'remove', 'board'], icon: icon('check'), run: () => closeBoardWithUndo(hereBoard.id) }]
          : [];
    const hereEntries: Entry[] = hereBoard
      ? boardHere
      : here
      ? [
          // Not while it is being marked done (Undo still shows), even if an update says it is open.
          ...(closing[here.id]
            ? []
            : here.archived
              ? [
                  {
                    value: `here:reopen:${here.id}`,
                    label: 'Reopen',
                    snippet: inList,
                    keywords: ['reopen', 'undo', 'not done', 'unarchive', 'open again'],
                    icon: icon('reload'),
                    keys: '⌘⇧D',
                    run: () => reopen(here.id),
                  },
                ]
              : [
                    {
                      value: `here:done:${here.id}`,
                      label: 'Mark done',
                      snippet: inList,
                      keywords: ['close', 'archive', 'finish', 'complete', 'done'],
                      icon: icon('check'),
                      keys: '⌘⇧D',
                      run: () => closeWithUndo(here.id),
                    },
                  ]),
          // Team server, a thread you are in: leave it (out of your threads, even one you started).
          ...(me && !closing[here.id] && isMine(here, me)
            ? [{ value: `here:leave:${here.id}`, label: 'Leave thread', snippet: inList, keywords: ['leave', 'unfollow', 'mute', 'remove me', 'exit'], icon: icon('leave'), run: () => leave(here.id) }]
            : []),
          ...(canShare
            ? [{ value: `here:share:${here.id}`, label: shares[here.id] ? 'Manage share link…' : 'Share…', keywords: ['share', 'link', 'public', 'copy link', 'stop sharing'], icon: icon('link'), run: () => openShareDialog(here.id) }]
            : []),
        ]
      : [];
    const goEntries: Entry[] = [
      { value: 'go:new', label: 'New thread', icon: icon('plus'), keys: '⌘N', run: () => navigate({ name: 'new' }) },
      ...(me ? [{ value: 'go:message', label: 'New message', keywords: ['dm', 'direct message', 'chat', 'person'], icon: icon('edit'), keys: '⌘⇧N', run: () => navigate({ name: 'message' }) }] : []),
      { value: 'go:all', label: 'All threads', keywords: ['every', 'everyone', 'list', 'open', 'closed'], icon: icon('threads'), run: () => navigate({ name: 'all' }) },
      ...(Object.keys(done).length ? [{ value: 'go:done', label: 'Done threads', keywords: ['closed', 'archive'], icon: icon('checkCircle'), run: () => navigate({ name: 'done' }) }] : []),
      { value: 'go:boards', label: 'Boards', keywords: ['moodboards', 'pins', 'images'], icon: icon('pin'), run: () => navigate({ name: 'boards' }) },
      { value: 'go:create', label: 'Create', keywords: ['generate', 'images', 'video', 'make an image'], icon: icon('sparkle'), run: () => navigate({ name: 'create' }) },
      { value: 'go:designs', label: 'Designs', keywords: ['frames', 'ads', 'artboard', 'mockups'], icon: icon('frame'), run: () => navigate({ name: 'designs' }) },
      { value: 'go:docs', label: 'Docs', keywords: ['documents', 'pages', 'gallery', 'artifacts', 'reports'], icon: icon('gallery'), run: () => navigate({ name: 'docs' }) },
      { value: 'go:team', label: 'Team', keywords: ['agents', 'approved docs'], icon: icon('agents'), run: () => navigate({ name: 'team' }) },
      { value: 'go:settings', label: 'Settings', keywords: ['spend', 'update', 'connections'], icon: icon('settings'), keys: '⌘,', run: () => navigate({ name: 'settings' }) },
      { value: 'go:keys', label: 'Keyboard shortcuts', keywords: ['keys', 'hotkeys', 'help'], icon: icon('command'), stay: true, run: () => setPage('keys') },
    ];
    // The switches from Settings, flipped from here: each row says what it does now.
    const themes: { value: Theme; label: string; extra?: string[] }[] = [
      { value: 'light', label: 'Light appearance' },
      { value: 'dark', label: 'Dark appearance' },
      {
        value: 'system',
        label: window.crewHost ? 'Appearance like your Mac' : 'System appearance',
        extra: ['mac', 'device', 'auto'],
      },
    ];
    const settingEntries: Entry[] = [
      {
        value: 'set:spend',
        label: showSpend ? 'Hide spend' : 'Show spend',
        keywords: ['spend', 'cost', 'usage', 'price', 'money', 'toggle', 'setting'],
        icon: icon('settings'),
        run: () => {
          const next = !showSpend;
          setShowSpend(next);
          toast({ title: next ? 'Spend shown' : 'Spend hidden' });
        },
      },
      {
        value: 'set:notify',
        label: notify ? 'Turn off notifications' : 'Turn on notifications',
        keywords: ['notifications', 'alerts', 'badge', 'toggle', 'setting'],
        icon: icon('settings'),
        run: () => {
          const next = !notify;
          const perm = notificationPermission();
          if (next && perm === 'denied') {
            toast({ title: 'Notifications are blocked', description: 'Allow notifications for this site in your browser settings.' });
            return;
          }
          if (next && perm === 'unsupported') {
            toast({ title: 'Notifications unavailable', description: 'This browser does not support notifications.' });
            return;
          }
          setNotify(next);
          if (next && perm === 'default') void askNotificationPermission();
          toast({ title: next ? 'Notifications turned on' : 'Notifications turned off' });
        },
      },
      ...themes
        .filter((t) => t.value !== theme)
        .map((t) => ({
          value: `set:theme:${t.value}`,
          label: t.label,
          keywords: ['appearance', 'theme', 'mode', t.value, ...(t.extra ?? []), 'setting'],
          icon: icon('settings'),
          run: () => setTheme(t.value),
        })),
    ];
    // What was said: the newest match in each thread or DM, under its title.
    const messageEntries: Entry[] = hits.flatMap((h): Entry[] => {
      // A person by email (you, or a teammate), "you" on a Mac, else an agent's role.
      const who = h.by === 'you' || h.by === me ? 'You' : h.by.includes('@') ? personName(h.by, people) : roleLabel(labels, h.by);
      if (h.kind === 'dm') {
        const dm = dms[h.id];
        if (!dm) return [];
        return [{ value: `msg:dm:${h.id}`, label: dmName(dm, me, people), snippet: `${who}: ${h.snippet}`, icon: icon('chats'), meta: age(h.ts, now), run: () => navigate({ name: 'dm', dmId: h.id }) }];
      }
      // A closed thread older than the Done list: the server sends its title.
      const title = (threads[h.id] ?? done[h.id])?.title ?? h.title;
      if (!title) return [];
      const t = threads[h.id] ?? done[h.id];
      const board = h.board ?? (t ? boardTitle(t) : undefined);
      return [
        {
          value: `msg:thread:${h.id}`,
          label: title,
          snippet: `${board ? `On ${board} · ` : ''}${who}: ${h.snippet}`,
          icon: icon('threads'),
          meta: age(h.ts, now),
          run: () => (t ? openThread(t) : navigate({ name: 'thread', threadId: h.id })),
        },
      ];
    });
    // Typing the name of a screen ("all", "settings") puts Go to first, above the message matches.
    const goNamed = typed && goEntries.some((e) => wordsFilter(e, query) >= 2);
    const go = { label: 'Go to', entries: goEntries };
    // Whole words only for the switches: "on" in "turn on notifications" must not find "Turn off
    // notifications", and two letters ("sh") stay with Share… rather than "Show spend".
    const words = fold(query).split(/\s+/).filter(Boolean);
    const wordsOf = (e: Entry) => [e.label, ...(e.keywords ?? [])].flatMap((t) => fold(t).split(/\s+/));
    // No words (nothing typed, or only an accent): no switches. An empty list would match every one
    // and put them on top.
    const named = !words.length ? [] : settingEntries.filter((e) => words.every((w) => wordsOf(e).some((x) => x.startsWith(w))));
    const settings = { label: 'Settings', entries: named };
    // A setting named in its own words ("spend", "dark") comes first, so Enter flips it, not Go to → Settings.
    const settingNamed = named.some((e) => words.every((w) => w.length >= 3 && fold(e.label).split(/\s+/).some((x) => x.startsWith(w))));
    // A design named better than any thread (or a design and its own thread under one title): Enter opens the design.
    const designsFirst =
      typed &&
      designsBeforeThreads(
        designList(designs),
        openAll,
        (title) => wordsFilter({ value: title, label: title }, query),
      );
    return (built.current = [
      ...(settingNamed ? [settings] : []),
      // On a list, typing a screen's name ("done") goes there first, before the row's "Mark done". In a
      // thread its own actions stay first: "done" then Enter marks it done, as before.
      ...(goNamed && view.name !== 'thread' ? [go] : []),
      ...(hereEntries.length ? [{ label: hereBoard ? 'This board' : view.name === 'thread' ? 'This thread' : 'Selected thread', entries: hereEntries }] : []),
      ...(goNamed && view.name === 'thread' ? [go] : []),
      ...(designsFirst ? [{ label: 'Designs', entries: designEntries }] : []),
      { label: 'Threads', entries: threadEntries },
      { label: 'Boards', entries: boardEntries },
      ...(designsFirst ? [] : [{ label: 'Designs', entries: designEntries }]),
      { label: 'Docs', entries: docEntries },
      { label: 'Done', entries: doneEntries },
      { label: 'Agents', entries: agentEntries },
      { label: 'People', entries: peopleEntries },
      ...(goNamed ? [] : [go]),
      // Only once something is typed ("spend", "dark"): with nothing typed the list stays short.
      ...(typed && !settingNamed ? [settings] : []),
      // What was said, from the server a moment after typing: last, so arriving late it adds rows at
      // the end instead of pushing the highlighted one (and what Enter opens) down.
      { label: 'Messages', entries: messageEntries },
    ]
      // Best match first within a group (a title that starts with what you typed). Across groups the
      // order is as listed: Enter and the arrow keys follow what you see, top row first.
      .map((g) => (typed ? { ...g, entries: rankWithin(g.entries, query) } : g))
      .filter((g) => g.entries.length));
    // `open`: the row selected in a list is read when search opens.
  }, [open, query, threads, done, boards, closedBoards, closingBoards, docs, designs, roles, dms, me, people, hits, labels, view, sharing, shares, details, closing, showSpend, theme, notify]);

  const run = (value: string) => {
    const entry = groups.flatMap((g) => g.entries).find((e) => e.value === value);
    if (!entry?.stay) onClose();
    entry?.run();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogBackdrop className="palette-backdrop" />
      <DialogContent className="palette">
        <DialogTitle className="cr-visually-hidden">{page === 'keys' ? 'Keyboard shortcuts' : 'Search'}</DialogTitle>
        {page === 'keys' ? (
          <ShortcutsPage hasTeamServer={Boolean(me)} onBack={() => setPage('search')} onClose={onClose} />
        ) : (
          <Command query={query} onQueryChange={setQuery} onAction={run} filter={matches} loop>
            {/* Escape closes at once, also with something typed (Command would clear the text first). */}
            <div
              className="palette__field"
              onKeyDownCapture={(e) => {
                if (e.key !== 'Escape') return;
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }}
            >
              <Icon name="search" size={15} />
              <CommandInput aria-label="Search threads, boards, docs, agents and people" placeholder="Search threads, boards, docs, agents…" />
            </div>
            <CommandEmpty className="palette__empty">{searchingMessages ? 'Searching messages…' : 'No matching results.'}</CommandEmpty>
            <CommandList className="palette__list">
              {groups.map((g) => (
                <CommandGroup key={g.label} className="palette__group">
                  <CommandGroupLabel className="palette__label">{g.label}</CommandGroupLabel>
                  {g.entries.map((e) => (
                    <CommandItem key={e.value} value={e.value} label={e.label} keywords={e.keywords} className="palette__item">
                      <span className="palette__icon" aria-hidden="true">
                        {e.icon}
                      </span>
                      {e.snippet ? (
                        <span className="palette__text palette__text--two">
                          <span className="palette__title">
                            <Highlight text={e.label} query={query} />
                          </span>
                          <span className="palette__snippet">
                            <Highlight text={e.snippet} query={query} />
                          </span>
                        </span>
                      ) : (
                        <span className="palette__text">
                          <Highlight text={e.label} query={query} />
                        </span>
                      )}
                      {e.meta ? <span className="palette__meta">{e.meta}</span> : null}
                      {e.keys ? <kbd className="palette__keys">{e.keys}</kbd> : null}
                    </CommandItem>
                  ))}
                </CommandGroup>
              ))}
            </CommandList>
            {/* The way to the shortcuts, said once at the bottom. */}
            <div className="palette__footer">
              <span>
                <kbd>↵</kbd> open
              </span>
              <span>
                <kbd>↑</kbd>
                <kbd>↓</kbd> move
              </span>
              <span>
                <kbd>esc</kbd> close
              </span>
              <span className="cr-spacer" />
              <button type="button" className="palette__footer-link cr-focusable" onClick={() => setPage('keys')}>
                Keyboard shortcuts
              </button>
            </div>
          </Command>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Every shortcut in one list; Backspace or ← goes back to search, Escape closes. */
function ShortcutsPage({ hasTeamServer, onBack, onClose }: { hasTeamServer: boolean; onBack: () => void; onClose: () => void }) {
  const page = useRef<HTMLDivElement>(null);
  // Once, when it opens: the keys below work at once (later renders leave focus where it is).
  useEffect(() => page.current?.focus(), []);
  const shown = SHORTCUTS.filter((k) => !k.teamOnly || hasTeamServer);
  return (
    <div
      className="palette-keys"
      tabIndex={-1}
      ref={page}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        } else if (e.key === 'Backspace' || e.key === 'ArrowLeft') {
          e.preventDefault();
          onBack();
        }
      }}
    >
      <div className="palette__field">
        <button type="button" className="palette-keys__back cr-focusable" aria-label="Back to search" onClick={onBack}>
          <Icon name="chevronLeft" size={15} />
        </button>
        <span className="palette-keys__title">Keyboard shortcuts</span>
      </div>
      <ul className="palette-keys__list">
        {shown.map((k) => (
          <li key={k.keys} className="palette-keys__row">
            <span className="palette-keys__label">
              {k.label}
              {k.where ? <span className="palette-keys__where">{k.where}</span> : null}
            </span>
            <kbd className="palette__keys">{k.keys}</kbd>
          </li>
        ))}
      </ul>
    </div>
  );
}
