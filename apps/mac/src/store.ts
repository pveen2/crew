// Client-side state. Everything comes from the conductor: an initial fetch,
// then live updates over the WebSocket. The app never runs agent logic.

import { blobDataUrl } from './blob-url';
import { useSyncExternalStore } from 'react';
import { toast } from '@crew/ui';
import { applyTouchIcon, isTouchIcon, type TouchIcon } from './touchIcon';
import { onMediaMessage, reloadMedia, type MediaFilter } from './media';
import { onModelRefMessage, reloadReferences } from './references';
import { onDesignMessage, reloadDesigns } from './designs';
import type {
  SearchHit,
  AgentActivity,
  AttachmentUpload,
  Board,
  BoardDetailResponse,
  DocResponse,
  DocSummary,
  ConnectionStatus,
  CrewEvent,
  Dm,
  DmMessage,
  InboxItem,
  RoleSummary,
  ServerMessage,
  SpendResponse,
  Session,
  StateResponse,
  Thread,
  ThreadDetailResponse,
  ThreadShare,
  DocShare,
  ClientMessage,
  Person,
  Pin,
  PinRequest,
  PinResponse,
  PinSource,
  Turn,
  ServerLogin,
} from '@crew/protocol';
import { namePeople } from '@crew/protocol';

/** An update the sidebar offers. */
export interface UpdateInfo {
  /** Short text on the button: a commit count or a version. */
  badge: string;
  /** What clicking does. */
  title: string;
  /** True when applying restarts the conductor too, which stops running agents. */
  stopsAgents: boolean;
}

/** Settings → Updates: a fresh check. */
export interface UpdateCheck {
  /** The running version (with the commit, from a checkout). */
  version: string;
  update: UpdateInfo | null;
  /** Why no update can be offered (a checkout off main, GitHub unreachable), or null. */
  note: string | null;
}

/** Fired on window after Settings checks, so the sidebar button follows its result right away. */
export const UPDATE_FOUND_EVENT = 'crew:update-found';

/** Where the team comes from (installed app only). */
export type TeamSource =
  | { kind: 'example' }
  | { kind: 'github'; repo: string; path: string; branch: string }
  | { kind: 'folder'; dir: string };

/** Where Crew runs: this Mac's own conductor, or a server (behind Cloudflare Access). */
export type WhereInfo = {
  mode: 'local' | 'server';
  url: string | null;
  /** The server chosen before (or now), to fill in the address. */
  lastServer?: string | null;
  /** Set outside the app (a checkout, or CREW_CONDUCTOR_URL). */
  fixed: boolean;
};

export type TeamInfo = TeamSource & {
  /** False when this app does not run its own conductor (running from a checkout, or a server). */
  supported: boolean;
  teamDir: string;
  /** The folder has agent/agent.ts. */
  ready: boolean;
  /** Short commit and subject of Crew's clone (GitHub teams). */
  revision?: string;
};

declare global {
  interface Window {
    crewHost?: {
      platform: string;
      startConductor?: () => Promise<void>;
      conductorInfo: () => Promise<{ url: string; token: string } | null>;
      onConductorReady?: (cb: () => void) => () => void;
      /** Draws a design frame's self-contained page offscreen at a scale of 1: its PNG bytes (design-export.ts). */
      renderDesignFrame?: (html: string, width: number, height: number) => Promise<Uint8Array>;
      /**
       * The server turned the Access login away (it ran out): forget it and sign in
       * again in the browser. The conductor's address and token, or null when that failed.
       */
      reauth?: () => Promise<{ url: string; token: string; email: string | null } | null>;
      /**
       * A waiting update, or null: new commits on main (running from a checkout)
       * or a new release on GitHub (installed from the DMG).
       */
      updateCheck: () => Promise<UpdateInfo | null>;
      /** Asks GitHub now (Settings → Updates). */
      updateCheckNow?: () => Promise<UpdateCheck>;
      /** Installs it (restart, or the download page); resolves with an error message if that failed. */
      updateApply: () => Promise<string | null>;
      whereInfo?: () => Promise<WhereInfo>;
      /** Signs out of the server (Cloudflare Access); the window then reloads into a new sign-in. */
      signOut?: () => Promise<void>;
      /** Switches between this Mac and a server; resolves with an error message, or null (the window then reloads). */
      whereSet?: (next: { mode: 'local' | 'server'; url?: string }) => Promise<string | null>;
      teamInfo?: () => Promise<TeamInfo>;
      /** Switches the team and restarts the conductor; resolves with an error message, or null. */
      teamSet?: (next: TeamSource) => Promise<string | null>;
      teamChooseFolder?: () => Promise<string | null>;
      openExternal?: (url: string) => Promise<void>;
      /** Catches a server sign-in's return to 127.0.0.1:<port> on this Mac and passes it to the server. */
      loginRelay?: (port: number, loginId: string) => Promise<string | null>;
      onOpenUrl?: (cb: (url: string) => void) => () => void;
      /** A web link clicked in a thread: ask where it opens (no choice saved yet). */
      onAskUrl?: (cb: (url: string) => void) => () => void;
      /** Saves where thread links open from now on; null asks again. */
      setLinkTarget?: (target: 'crew' | 'browser' | null) => Promise<void>;
      onNewTab?: (cb: () => void) => () => void;
      /** ⌘W (File → Close Tab); returns an unsubscribe. */
      onCloseTab?: (cb: () => void) => () => void;
      closeWindow?: () => Promise<void>;
      /** Comments on a page in a browser tab: start, stop, pins, rect, reveal, capture. */
      pageNotes?: (id: number, cmd: string, arg?: unknown) => Promise<unknown>;
      onPageNotes?: (cb: (id: number, events: PageNoteEvent[]) => void) => () => void;
      /** Image/video pinning on a page in a browser tab: start, stop, lock, fetch. */
      pagePins?: (id: number, cmd: string, arg?: unknown) => Promise<unknown>;
      onPagePins?: (cb: (id: number, events: PagePinEvent[]) => void) => () => void;
      /** The lead's default model for new threads, from ~/.crew/app.json; '' for the team's agent.ts. */
      defaultModel?: () => Promise<string>;
      setDefaultModel?: (ref: string) => Promise<void>;
      /**
       * An image (or short video) from the web, fetched by the Mac app itself: a doc's images come from
       * sites that do not let a page read them. Resolves with its bytes (base64) and type, or throws.
       */
      fetchMedia?: (url: string) => Promise<{ mime: string; data: string; name: string }>;
      /** A macOS notification; clicking it brings the window forward and calls onNotificationClick with `tag`. */
      notify?: (n: { title: string; body: string; tag: string }) => Promise<void>;
      onNotificationClick?: (cb: (tag: string) => void) => () => void;
      /** The number on the Dock icon; 0 clears it. */
      setBadge?: (count: number) => Promise<void>;
    };
  }
}

/** What the commenting layer in a browser tab reports (electron/page-notes.cjs). */
export type PageNoteEvent =
  | {
      type: 'pick';
      id: string;
      /** The page's document: a crop is only taken from the same one. */
      doc: string;
      /** The page's address when picked. */
      url: string;
      area: boolean;
      /** The element's box (or the dragged area), in the page's viewport. */
      rect: { x: number; y: number; width: number; height: number };
      point?: { x: number; y: number };
      kind: string;
      name: string;
      /** "Image “The Reset”" */
      label: string;
      /** The frame or section it is in, like "F3 · Line-up · desktop". */
      context: string;
      selector: string;
      text: string;
    }
  | { type: 'open'; id: string }
  | { type: 'exit' | 'toggle' | 'send' | 'delete' }
  | { type: 'step'; dir: 1 | -1 };

/** What the image-pinning layer in a browser tab reports (electron/page-pins.cjs). */
export type PagePinEvent =
  | {
      type: 'hover';
      id: string;
      kind: 'img' | 'video' | 'bg';
      src: string;
      alt: string;
      rect: { x: number; y: number; width: number; height: number };
      pageUrl: string;
      pageTitle: string;
    }
  | {
      type: 'rect';
      id: string;
      rect: { x: number; y: number; width: number; height: number } | null;
    }
  | { type: 'leave' }
  | {
      type: 'context';
      id: string;
      kind: 'img' | 'video';
      src: string;
      alt: string;
      pageUrl: string;
      pageTitle: string;
      point: { x: number; y: number } | null;
      windowPoint: { x: number; y: number };
    };

export interface ThreadData {
  /** The thread as of the last load (also for closed threads, which are not in the active list). */
  thread: Thread;
  sessions: Record<string, Session>;
  turns: Record<string, Turn>;
  events: CrewEvent[];
}

type EventOf<T extends CrewEvent['type']> = Extract<CrewEvent, { type: T }>;

/** Lookups into one thread's events, for the rows of its chat. */
export interface ThreadIndex {
  /** A tool call's result, by call id. */
  results: Map<string, EventOf<'tool_result'>>;
  /** How a specialist's turn ended, by that turn's id. */
  subagentDone: Map<string, EventOf<'subagent_done'>>;
  /** The end of a turn, by turn id. */
  turnDone: Map<string, EventOf<'turn_done'>>;
  /** A turn's events, in order. */
  byTurn: Map<string, CrewEvent[]>;
  deliveries: Map<number, EventOf<'message_delivery'>[]>;
  deliveryTurns: Map<string, CrewEvent[]>;
  /** Each session's latest turn_started. */
  lastTurnStarted: Map<string, EventOf<'turn_started'>>;
}

const threadIndexes = new WeakMap<CrewEvent[], ThreadIndex>();
function addEventToIndex(index: ThreadIndex, e: CrewEvent): void {
  if (e.turnId) {
    const turn = index.byTurn.get(e.turnId);
    if (turn) turn.push(e);
    else index.byTurn.set(e.turnId, [e]);
  }
  if (e.type === 'message_delivery') {
    const updates = index.deliveries.get(e.messageId);
    if (updates) updates.push(e);
    else index.deliveries.set(e.messageId, [e]);
  } else if (e.turnId && (e.type === 'turn_done' || e.type === 'turn_started' || e.type === 'status')) {
    const updates = index.deliveryTurns.get(e.turnId);
    if (updates) updates.push(e);
    else index.deliveryTurns.set(e.turnId, [e]);
  }
  if (e.type === 'tool_result') index.results.set(e.callId, e);
  else if (e.type === 'turn_started') index.lastTurnStarted.set(e.sessionId, e);
  // Of these the first one counts, as when the events were searched from the start.
  else if (e.type === 'subagent_done') {
    if (!index.subagentDone.has(e.childTurnId)) index.subagentDone.set(e.childTurnId, e);
  } else if (e.type === 'turn_done') {
    if (e.turnId && !index.turnDone.has(e.turnId)) index.turnDone.set(e.turnId, e);
  }
}
/**
 * The lookups for a thread's events, maintained incrementally on live event appends so a long
 * thread stays O(1) per event instead of rescanning every event on every update.
 */
export function threadIndex(events: CrewEvent[]): ThreadIndex {
  let index = threadIndexes.get(events);
  if (index) return index;
  index = { deliveries: new Map(), deliveryTurns: new Map(), results: new Map(), subagentDone: new Map(), turnDone: new Map(), byTurn: new Map(), lastTurnStarted: new Map() };
  for (const e of events) addEventToIndex(index, e);
  threadIndexes.set(events, index);
  return index;
}

/** O(1) index handoff when appending one live event to a thread's events list. */
function appendEventWithIndex(prev: CrewEvent[], e: CrewEvent): CrewEvent[] {
  const next = [...prev, e];
  const prevIdx = threadIndexes.get(prev);
  if (prevIdx) {
    threadIndexes.delete(prev);
    addEventToIndex(prevIdx, e);
    threadIndexes.set(next, prevIdx);
  }
  return next;
}

export type CreateTab = MediaFilter | 'products' | 'models';

export type View =
  | { name: 'new'; role?: string }
  | { name: 'done' }
  /** Docs: every doc agents made, newest first, one per thread. */
  | { name: 'docs' }
  /** Boards: every open board, newest first (or the closed ones). */
  | { name: 'boards' }
  /** One board: its pins, with one of its threads (or a new one) beside them. */
  | { name: 'board'; boardId: string }
  /** Designs: every open design, newest first. */
  | { name: 'designs' }
  /** One design's artboard, with its thread's chat beside it when asked. */
  | { name: 'design'; designId: string }
  /** Create: images and videos made here (or References: Products / Models). */
  | { name: 'create'; filter?: CreateTab; item?: string }
  /** Every thread on the server, the team's too, open and done. */
  | { name: 'all' }
  | { name: 'team' }
  | { name: 'settings' }
  | { name: 'thread'; threadId: string; sessionId?: string }
  /** A new thread on its way to the conductor: shown at once, the thread itself opens when it exists. */
  | { name: 'starting' }
  /** A direct message: a plain chat with colleagues. */
  | { name: 'dm'; dmId: string }
  /** New message: pick who it goes to, then write. `to`: someone picked already (from search). */
  | { name: 'message'; to?: string };

export interface PreviewDoc {
  id: string;
  title: string;
  /** 'web' is a browser tab: `content` is its current URL. */
  format: 'markdown' | 'html' | 'web';
  content: string;
  /** The doc behind it, when there is one. */
  artifactId?: string;
  from: string;
  ts: number;
  /** A browser tab's favicon, once the page has one. */
  icon?: string;
}

export interface AppState {
  connection: 'connecting' | 'online' | 'offline';
  conductorStarting: boolean;
  conductorStartError: string | null;
  /** Engine CLIs and services the team uses, and whether each is signed in. */
  connections: ConnectionStatus[];
  /** Sign-ins opened from the app and still waited on, by connection id. */
  signingIn: Record<string, true>;
  /** A sign-in running on the server (the app shows its link and code). */
  serverLogin: ServerLogin | null;
  /** A web link clicked in a thread, waiting for "Open in Browser" or "Open in Crew" (LinkPrompt). */
  askUrl: { url: string; threadId: string } | null;
  serverLoginError: string | null;
  threads: Record<string, Thread>;
  /** Closed threads, shown under Done. */
  done: Record<string, Thread>;
  inbox: Record<string, InboxItem>;
  roles: RoleSummary[];
  teamName: string;
  activity: AgentActivity[];
  /** Threads can get a read-only share link (a team server). */
  sharing: boolean;
  /** Each loaded thread's share link; null when it is not shared. */
  shares: Record<string, ThreadShare | null>;
  /** The thread whose share dialog is open (from its Share button or ⌘K). */
  shareDialog: string | null;
  /** Team server: who is signed in (null on a Mac: one person, no Mine/All). */
  me: string | null;
  /** The web app after Sign out: the signed-out page instead of Crew ('leaving' until the logout went through). */
  signedOut: false | 'leaving' | 'done';
  /** Team server: everyone who has signed in. */
  people: Person[];
  /** Team server: my direct messages, by id. */
  dms: Record<string, Dm>;
  /** Messages of the DMs opened so far, oldest first. */
  dmMessages: Record<string, DmMessage[]>;
  /** DMs with older messages than the ones loaded. */
  dmHasMore: Record<string, boolean>;
  /** DMs: when each was last looked at on this device. */
  dmSeen: Record<string, number>;
  /** Threads: up to which change (its updatedAt) each was looked at on this device. See threadUnread. */
  threadSeen: ThreadSeen;
  /** Team server: who has Crew open right now. */
  online: string[];
  /** Team server: who has each thread open right now, and who is typing in it. */
  presence: Record<string, { viewing: string[]; typing: string[] }>;
  /** The agent message being written right now, by session: the text so far, and a key for it on screen. Gone once the message is in. */
  drafts: Record<string, { key: string; text: string }>;
  /** Finished messages that were streamed: event id → the draft's key, so the message takes the draft's place on screen. */
  streamKeys: Record<number, string>;
  details: Record<string, ThreadData>;
  view: View;
  /** Preview selected per thread. */
  preview: Record<string, string | undefined>;
  previewOpen: boolean;
  /** Non-null while reading a doc opened via Docs (keeps Docs active in the sidebar and restores it on return). */
  activeDoc: { id: string; threadId: string } | null;
  /** The chat slid out beside the open doc (⌘J). */
  chatBeside: boolean;
  /** Extra preview docs not produced by show_preview (subagent results opened from a card). */
  extraPreviews: Record<string, PreviewDoc[]>;
  /** Preview tabs the owner closed, per thread. Opening the document again brings it back. */
  closedPreviews: Record<string, Record<string, true>>;
  /** Sidebar folded down to the icon rail. Remembered across launches. */
  sidebarCollapsed: boolean;
  /** On a phone: the sidebar is open over the page. */
  navOpen: boolean;
  /** Show what threads and agents spent (Settings). On unless switched off; kept on this Mac. */
  showSpend: boolean;
  /** Notifications and the Dock badge (Settings). On unless switched off; kept on this device. */
  notify: boolean;
  /**
   * The lead's model for new threads (Settings → Default model), `<engine>/<model>[@effort]`;
   * '' for the team's agent.ts. In ~/.crew/app.json in the Mac app, else kept on this device.
   */
  defaultModel: string;
  /** Light, dark, or the Mac's setting (Settings → Appearance). Kept on this device. */
  theme: Theme;
  /** Which icon an iPhone gets when the web app is added to the home screen (Settings). Kept on this device. */
  touchIcon: TouchIcon;
  /** Width of the preview pane in px, set by dragging; null = the default split. Kept on this Mac. */
  previewWidth: number | null;
  /** Docs the owner was shown, by id. Null until loaded. */
  docs: Record<string, DocSummary> | null;
  /** Which docs this Mac has opened (see isNewDoc). Kept on this Mac only. */
  docsSeen: DocsSeen;
  /** Docs page: only docs from your threads, or the whole team's (team server). Kept on this Mac. */
  docsScope: DocsScope;
  /** Boards page: every board, yours, or others' shared with you (team server), or the closed ones. Kept on this device. */
  boardsScope: BoardsScope;
  /** Open boards, by id. */
  boards: Record<string, Board>;
  /** Every closed board as the server listed it (Boards › Closed); null until asked for. */
  closedBoards: Record<string, Board> | null;
  /** Per board opened (or told about): all its pins, newest first. */
  boardPins: Record<string, Pin[]>;
  /** Per board opened: every thread on it as the server listed it (done ones past the Done list too). */
  boardThreads: Record<string, Thread[]>;
  /** Boards closed in the app whose close is not sent yet: Undo can still take it back. */
  closingBoards: Record<string, true>;
  /** Things waiting on the owner that they have looked at. Kept on this Mac only; the conductor has no read state. */
  inboxRead: Record<string, true>;
  /** Threads that could not be loaded (missing or failed), with the reason. */
  loadErrors: Record<string, string>;
  /** Threads closed in the app whose close is not sent yet: Undo can still take it back. */
  closing: Record<string, true>;
  /** The new thread being sent, shown on its page until the thread itself can open. */
  starting: NewThreadDraft | null;
  /** New threads that could not be sent, with their errors, oldest first, for New thread to put back. */
  startFailed: NewThreadDraft[];
  /** Pins picked on each board (files), to go along with the next message or a new thread. */
  pinPicks: Record<string, string[]>;
}

function viewFromHash(): View {
  const decode = (x: string) => {
    try {
      return decodeURIComponent(x);
    } catch {
      return x; // a malformed link should not break the app
    }
  };
  const [name, a, b] = location.hash.replace(/^#\/?/, '').split('/').map((x) => (x ? decode(x) : x));
  if (name === 'thread' && a) return { name: 'thread', threadId: a, sessionId: b || undefined };
  if (name === 'dm' && a) return { name: 'dm', dmId: a };
  if (name === 'message') return { name };
  if (name === 'done' || name === 'all' || name === 'team' || name === 'settings') return { name };
  if ((name === 'docs' || name === 'boards' || name === 'designs') && !a) return { name };
  if (name === 'design' && a) return { name, designId: a };
  if (name === 'board' && a) return { name, boardId: a };
  if (name === 'create') {
    const filter = a === 'saved' || a === 'videos' || a === 'products' || a === 'models' ? a : undefined;
    return { name, ...(filter ? { filter } : {}), ...(b && filter !== 'products' && filter !== 'models' ? { item: b } : {}) };
  }
  // Screens that are gone (Threads, Inbox, Agents) land on New thread; an old link to a doc
  // opens it in its thread once the app is connected (openLinkedDoc).
  return { name: 'new', role: (name === 'new' && a) || undefined };
}

function hashOf(view: View): string {
  switch (view.name) {
    case 'thread':
      return `#thread/${view.threadId}${view.sessionId ? `/${view.sessionId}` : ''}`;
    case 'dm':
      return `#dm/${encodeURIComponent(view.dmId)}`;
    case 'design':
      return `#design/${encodeURIComponent(view.designId)}`;
    case 'board':
      return `#board/${encodeURIComponent(view.boardId)}`;
    case 'new':
      return view.role ? `#new/${encodeURIComponent(view.role)}` : '#new';
    case 'create':
      return view.item ? `#create/${view.filter ?? 'all'}/${encodeURIComponent(view.item)}` : view.filter ? `#create/${view.filter}` : '#create';
    default:
      return `#${view.name}`;
  }
}

/** The hash the app was opened with, when it is an old link to a doc. Used once, after connecting. */
let linkedDocHash = location.hash.startsWith('#docs/') ? location.hash : '';
/** Where the app started (set once the state exists), to tell whether the owner moved before the link opened. */
let linkedDocSince = '';

/**
 * Docs this Mac has opened. A doc is new (a dot on it and on the Docs button) when it was shown
 * after `since` (the first time this Mac kept track, so older docs don't all start out new) and
 * has not been opened here since.
 */
export interface DocsSeen {
  since: number;
  ids: Record<string, true>;
}
const DOCS_SEEN_KEY = 'crew.docs.seen';
function loadDocsSeen(): DocsSeen {
  try {
    const v = JSON.parse(localStorage.getItem(DOCS_SEEN_KEY) ?? 'null') as DocsSeen | null;
    if (v && typeof v.since === 'number' && v.ids && typeof v.ids === 'object') return v;
  } catch {
    /* unreadable: start over */
  }
  const fresh: DocsSeen = { since: Date.now(), ids: {} };
  try {
    localStorage.setItem(DOCS_SEEN_KEY, JSON.stringify(fresh));
  } catch {
    /* storage unavailable: kept for this session */
  }
  return fresh;
}

export function isNewDoc(doc: Pick<DocSummary, 'id' | 'shownAt'>, seen: DocsSeen): boolean {
  return doc.shownAt > seen.since && !seen.ids[doc.id];
}

/** A doc was opened: it is no longer new. */
export function markDocSeen(id: string): void {
  markDocsSeen([id]);
}

/** Several docs were opened at once: a thread's versions, when its card is opened. */
export function markDocsSeen(ids: string[]): void {
  const fresh = ids.filter((id) => !state.docsSeen.ids[id]);
  if (!fresh.length) return;
  const docsSeen = { ...state.docsSeen, ids: { ...state.docsSeen.ids, ...Object.fromEntries(fresh.map((id) => [id, true as const])) } };
  // Docs shown before `since` never count as new, so they need no entry: the list stays small.
  if (state.docs) for (const k of Object.keys(docsSeen.ids)) if (state.docs[k] && state.docs[k].shownAt <= docsSeen.since) delete docsSeen.ids[k];
  set({ docsSeen });
  try {
    localStorage.setItem(DOCS_SEEN_KEY, JSON.stringify(docsSeen));
  } catch {
    /* not kept: the dot comes back after a restart */
  }
}

export type DocsScope = 'mine' | 'team';
const DOCS_SCOPE_KEY = 'crew.docs.scope';
function loadDocsScope(): DocsScope {
  try {
    return localStorage.getItem(DOCS_SCOPE_KEY) === 'team' ? 'team' : 'mine';
  } catch {
    return 'mine';
  }
}
export function setDocsScope(docsScope: DocsScope): void {
  set({ docsScope });
  try {
    localStorage.setItem(DOCS_SCOPE_KEY, docsScope);
  } catch {
    /* kept for this session */
  }
}

/** Whose open boards the Boards page lists, or the closed ones. */
export type BoardsScope = 'all' | 'mine' | 'shared' | 'closed';
const BOARDS_SCOPE_KEY = 'crew.boards.scope';
function loadBoardsScope(): BoardsScope {
  try {
    const kept = localStorage.getItem(BOARDS_SCOPE_KEY);
    return kept === 'mine' || kept === 'shared' || kept === 'closed' ? kept : 'all';
  } catch {
    return 'all';
  }
}
export function setBoardsScope(boardsScope: BoardsScope): void {
  set({ boardsScope });
  try {
    localStorage.setItem(BOARDS_SCOPE_KEY, boardsScope);
  } catch {
    /* kept for this session */
  }
}

/** Case-insensitive email equality (the server lowercases, but older data or headers may differ). */
export function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

function hasEmail(list: readonly string[] | undefined, email: string): boolean {
  const low = email.toLowerCase();
  return Boolean(list?.some((e) => e.toLowerCase() === low));
}

/**
 * Is a doc from one of your threads? Like isMine: everything is yours without a team server, and
 * so is a doc whose thread an older conductor did not describe.
 */
export function isMyDoc(doc: DocSummary, me: string | null): boolean {
  if (!me || doc.threadCreatedBy === undefined) return true;
  if (hasEmail(doc.threadLeft, me)) return false;
  return sameEmail(doc.threadCreatedBy, me) || hasEmail(doc.threadPeople, me);
}

const READ_KEY = 'crew.inbox.read';
function loadRead(): Record<string, true> {
  try {
    return JSON.parse(localStorage.getItem(READ_KEY) ?? '{}') as Record<string, true>;
  } catch {
    return {};
  }
}

const DM_SEEN_KEY = 'crew.dm.seen';
function loadDmSeen(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(DM_SEEN_KEY) ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
}

/**
 * Threads looked at on this device: for each, the thread's updatedAt (server time) when it was last
 * on screen. `since` is when this device started counting (server time too: the newest thread of the
 * first snapshot), so what changed before then is not news; -1 until that first snapshot.
 */
export interface ThreadSeen {
  /** Whose and which team's: another team or sign-in starts over. Unset until the first snapshot. */
  owner?: string;
  since: number;
  at: Record<string, number>;
}
const THREAD_SEEN_KEY = 'crew.threads.seen';
function loadThreadSeen(): ThreadSeen {
  try {
    const v = JSON.parse(localStorage.getItem(THREAD_SEEN_KEY) ?? 'null') as ThreadSeen | null;
    if (v && typeof v.since === 'number' && v.since >= 0 && v.at && typeof v.at === 'object') return v;
  } catch {
    /* unreadable: start over */
  }
  return { since: -1, at: {} };
}

/** Both say the same: one wins per thread (the later look); the earlier start counts. */
function mergeThreadSeen(a: ThreadSeen, b: ThreadSeen | null): ThreadSeen {
  if (!b || b.owner !== a.owner || typeof b.since !== 'number' || b.since < 0 || !b.at || typeof b.at !== 'object') return a;
  const at = { ...b.at };
  for (const [id, ts] of Object.entries(a.at)) at[id] = Math.max(at[id] ?? 0, ts);
  return { owner: a.owner, since: Math.min(a.since, b.since), at };
}

/** Kept, merged with what another window of Crew kept meanwhile (the later look wins). */
function saveThreadSeen(seen: ThreadSeen): ThreadSeen {
  let merged = seen;
  try {
    merged = mergeThreadSeen(seen, JSON.parse(localStorage.getItem(THREAD_SEEN_KEY) ?? 'null') as ThreadSeen | null);
    localStorage.setItem(THREAD_SEEN_KEY, JSON.stringify(merged));
  } catch {
    /* storage unavailable: unread lasts for this session */
  }
  return merged;
}

/** Read in another window (a second tab): read here too. */
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== THREAD_SEEN_KEY || state.threadSeen.since < 0) return;
    try {
      const merged = mergeThreadSeen(state.threadSeen, JSON.parse(e.newValue ?? 'null') as ThreadSeen | null);
      if (merged !== state.threadSeen) set({ threadSeen: merged });
    } catch {
      /* unreadable: keep ours */
    }
  });
}

/** Threads reopened from Done, until the server's word on them arrives: that touch (a new updatedAt) is not news. */
const readOnReopen = new Map<string, number>();
const REOPEN_WAIT_MS = 10_000;

/** A reopened thread's server copy arrived: mark it read. */
function readReopened(seen: ThreadSeen, t: Thread): ThreadSeen {
  const until = readOnReopen.get(t.id);
  if (until === undefined || t.archived) return seen;
  readOnReopen.delete(t.id);
  if (Date.now() > until || seen.since < 0 || (seen.at[t.id] ?? 0) >= t.updatedAt) return seen;
  return saveThreadSeen({ ...seen, at: { ...seen.at, [t.id]: t.updatedAt } });
}

/** Mine: I started it, wrote in it or was tagged, and did not leave it. Without people (a Mac) everything is mine. */
/** The row selected (focused) in All threads or Done, for ⌘K to act on, like the open thread. Null when none. */
let selectedListRow: string | null = null;
export function setSelectedListRow(threadId: string | null): void {
  selectedListRow = threadId;
}
export function getSelectedListRow(): string | null {
  return selectedListRow;
}

export function isMine(thread: Thread | undefined, me: string | null): boolean {
  if (!me || !thread) return true;
  // Left: not yours any more, even if you started it.
  if (hasEmail(thread.left, me)) return false;
  return sameEmail(thread.createdBy, me) || hasEmail(thread.people, me);
}

/** "juliette@…" → "Juliette" ("Paul Veen" when there are two Pauls), as the conductor names people. */
export function personName(email: string, people: Person[] = state.people): string {
  const known = people.find((p) => sameEmail(p.email, email));
  if (known) return known.name;
  return namePeople([...people.map((p) => p.email), email]).get(email.toLowerCase()) ?? email;
}

const SIDEBAR_KEY = 'crew.sidebar.collapsed';
const SHOW_SPEND_KEY = 'crew.settings.showSpend';
const NOTIFY_KEY = 'crew.settings.notify';
const DEFAULT_MODEL_KEY = 'crew.settings.defaultModel';
const TOUCH_ICON_KEY = 'crew.settings.touchIcon';
const PREVIEW_WIDTH_KEY = 'crew.preview.width';
const DOC_PLACES_KEY = 'crew.thread.docPlaces';

/**
 * A thread reopens the way it was left: the doc that was open, with or without the chat beside it.
 * By thread; a thread left in its chat has no entry. Kept on this Mac.
 */
type DocPlace = { doc: string; chat: boolean };
const docPlaces: Record<string, DocPlace> = loadDocPlaces();
function loadDocPlaces(): Record<string, DocPlace> {
  return readDocPlaces() ?? {};
}
/** What is stored now (another window may have changed it); null when storage cannot be read. */
function readDocPlaces(): Record<string, DocPlace> | null {
  try {
    const v = JSON.parse(localStorage.getItem(DOC_PLACES_KEY) ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, DocPlace>) : {};
  } catch {
    return null;
  }
}
/** The route whose place was last restored: a route reached another way is restored before it is saved. */
let placedRoute = '';
/** The thread's lead chat (with or without the lead's session id in the route): the view a doc place belongs to. */
function leadThreadOf(view: View): string | null {
  if (view.name !== 'thread') return null;
  if (!view.sessionId) return view.threadId;
  const thread = state.threads[view.threadId] ?? state.done[view.threadId] ?? state.details[view.threadId]?.thread;
  return thread && view.sessionId === thread.rootSessionId ? view.threadId : null;
}
/** Saves one thread's place, over what is stored now: another window of the app may have saved its own. */
function saveDocPlace(threadId: string, place: DocPlace | undefined): void {
  if (place) docPlaces[threadId] = place;
  else delete docPlaces[threadId];
  try {
    const stored = loadDocPlaces();
    if (place) stored[threadId] = place;
    else delete stored[threadId];
    localStorage.setItem(DOC_PLACES_KEY, JSON.stringify(stored));
  } catch {
    /* storage unavailable: the place lasts for this session */
  }
}
/** What a view opens with: the doc it was left on, or its chat. */
function placeFor(view: View, preview: Record<string, string | undefined>): Pick<AppState, 'previewOpen' | 'chatBeside' | 'preview'> {
  placedRoute = hashOf(view);
  const lead = leadThreadOf(view);
  const p = lead ? (readDocPlaces() ?? docPlaces)[lead] : undefined;
  return {
    previewOpen: Boolean(p),
    chatBeside: p?.chat ?? false,
    preview: p?.doc && view.name === 'thread' ? { ...preview, [view.threadId]: p.doc } : preview,
  };
}
function loadWidth(key: string): number | null {
  try {
    const n = Number(localStorage.getItem(key));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}
function loadTouchIcon(): TouchIcon {
  try {
    const v = localStorage.getItem(TOUCH_ICON_KEY);
    return isTouchIcon(v) ? v : 'orange';
  } catch {
    return 'orange';
  }
}
function loadFlag(key: string, fallback = false): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}

/** Settings → Appearance: follow the Mac, or always light or dark. Kept on this device. */
export type Theme = 'system' | 'light' | 'dark';
const THEME_KEY = 'crew.settings.theme';
function loadTheme(): Theme {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}
/** Sets <html data-theme> (tokens.css swaps the colours) and the phone's status bar colour. */
function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') return;
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  const dark = theme === 'dark' || (theme === 'system' && typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0f0f10' : '#f4f4f4');
}
applyTheme(loadTheme());
if (typeof matchMedia === 'function') matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(state.theme));

/** The app in a phone-sized window (the web app on an iPhone): one pane at a time. */
const PHONE_QUERY = '(max-width: 760px)';
export function isPhone(): boolean {
  return typeof matchMedia === 'function' && matchMedia(PHONE_QUERY).matches;
}
/** Reactive phone-width hook for layouts that toggle drawer/inert state on resize. */
export function useIsPhone(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof matchMedia !== 'function') return () => {};
      const q = matchMedia(PHONE_QUERY);
      q.addEventListener('change', onChange);
      return () => q.removeEventListener('change', onChange);
    },
    isPhone,
  );
}
if (typeof matchMedia === 'function') {
  matchMedia(PHONE_QUERY).addEventListener('change', (e) => {
    if (!e.matches && state.navOpen) set({ navOpen: false });
  });
}

/** Served by a conductor behind Cloudflare Access (no Electron, no ?token= for development). */
export const webApp = !window.crewHost && !new URLSearchParams(location.search).has('token');

/** Opens a link outside the app: the system browser on the Mac, a new tab on the web. */
export function openExternal(url: string): void {
  if (window.crewHost) void window.crewHost.openExternal?.(url);
  else window.open(url, '_blank', 'noopener,noreferrer');
}

let state: AppState = {
  connection: 'connecting',
  conductorStarting: false,
  conductorStartError: null,
  connections: [],
  signingIn: {},
  serverLogin: null,
  askUrl: null,
  serverLoginError: null,
  threads: {},
  done: {},
  inbox: {},
  roles: [],
  teamName: '',
  activity: [],
  sharing: false,
  shares: {},
  shareDialog: null,
  me: null,
  signedOut: false,
  people: [],
  dms: {},
  dmMessages: {},
  dmHasMore: {},
  dmSeen: loadDmSeen(),
  threadSeen: loadThreadSeen(),
  online: [],
  presence: {},
  drafts: {},
  streamKeys: {},
  details: {},
  view: viewFromHash(),
  preview: {},
  // On a phone the preview covers the thread, so it opens only when asked.
  previewOpen: false,
  activeDoc: null,
  chatBeside: false,
  extraPreviews: {},
  closedPreviews: {},
  sidebarCollapsed: loadFlag(SIDEBAR_KEY),
  navOpen: false,
  showSpend: loadFlag(SHOW_SPEND_KEY, true),
  notify: loadFlag(NOTIFY_KEY, true),
  defaultModel: '',
  theme: loadTheme(),
  touchIcon: loadTouchIcon(),
  previewWidth: loadWidth(PREVIEW_WIDTH_KEY),
  docs: null,
  docsSeen: loadDocsSeen(),
  docsScope: loadDocsScope(),
  boardsScope: loadBoardsScope(),
  boards: {},
  closedBoards: null,
  boardPins: {},
  boardThreads: {},
  closingBoards: {},
  inboxRead: loadRead(),
  loadErrors: {},
  closing: {},
  starting: null,
  startFailed: [],
  pinPicks: {},
};
// The thread the app opens on, the way it was left.
state = { ...state, ...placeFor(state.view, state.preview) };
if (linkedDocHash) linkedDocSince = place();

const listeners = new Set<() => void>();
const subscribeStore = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
function set(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  for (const l of listeners) l();
}

export function useApp<T>(select: (s: AppState) => T): T {
  return useSyncExternalStore(subscribeStore, () => select(state));
}

/**
 * Isolated channel for live streamed draft text (20Hz): updating a draft only notifies the
 * single streaming AgentMessage and draft-key hook instead of every `useApp` selector in the app.
 */
const draftListeners = new Set<() => void>();
const subscribeDrafts = (l: () => void) => {
  draftListeners.add(l);
  return () => {
    draftListeners.delete(l);
  };
};
function notifyDrafts(): void {
  for (const l of draftListeners) l();
}
function updateDraft(sessionId: string, next: { key: string; text: string } | undefined): void {
  const had = state.drafts[sessionId];
  if (had?.key === next?.key && had?.text === next?.text) return;
  const drafts = { ...state.drafts };
  if (next) drafts[sessionId] = next;
  else delete drafts[sessionId];
  state = { ...state, drafts };
  notifyDrafts();
}
export function useDraftText(sessionId: string | undefined): string | undefined {
  return useSyncExternalStore(subscribeDrafts, () => (sessionId ? state.drafts[sessionId]?.text : undefined));
}
export function useDraftKey(sessionId: string | undefined): string | undefined {
  return useSyncExternalStore(subscribeDrafts, () => (sessionId ? state.drafts[sessionId]?.key : undefined));
}

export const getState = () => state;

let loaded: Record<string, Pick<ThreadData, 'thread'>> = {};
/**
 * The threads whose details are loaded, without their events: the same object until one of the
 * threads itself changes. For lists that only want a title (the sidebar, search): read from
 * `details`, they rendered again for every event of every loaded thread.
 */
export function loadedThreads(s: AppState): Record<string, Pick<ThreadData, 'thread'>> {
  const ids = Object.keys(s.details);
  if (ids.length === Object.keys(loaded).length && ids.every((id) => loaded[id]?.thread === s.details[id]!.thread)) return loaded;
  return (loaded = Object.fromEntries(ids.map((id) => [id, { thread: s.details[id]!.thread }])));
}

const eventListeners = new Set<(e: CrewEvent) => void>();
/** Runs for every event that comes in live (of any thread, loaded or not); returns an unsubscribe. */
export function onLiveEvent(listener: (e: CrewEvent) => void): () => void {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}

/** Runs on every change to the state, outside React; returns an unsubscribe. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// ---------------------------------------------------------------------------
// Connection

let conn: { url: string; token: string } | null = null;

async function resolveConductor(): Promise<{ url: string; token: string } | null> {
  if (window.crewHost) return window.crewHost.conductorInfo();
  // The web app: the conductor that served this page, signed in through Cloudflare
  // Access (its cookie goes along with every request); no app token.
  if (webApp) return { url: location.origin, token: '' };
  // Plain browser (development): ?conductor=http://127.0.0.1:4317&token=...
  const q = new URLSearchParams(location.search);
  const token = q.get('token');
  if (!token) return null;
  return { url: q.get('conductor') ?? 'http://127.0.0.1:4317', token };
}

const SIGNED_OUT = webApp
  ? 'Your sign-in to the server ran out. Reload the page to sign in again.'
  : 'Your sign-in to the server ran out. Sign in again in the browser, then try again.';

/** One sign-in at a time, however many calls ran into the expired login. */
let reauthing: Promise<{ url: string; token: string } | null> | null = null;
function reauth(): Promise<{ url: string; token: string } | null> {
  const host = window.crewHost;
  if (!host?.reauth) return Promise.resolve(null);
  reauthing ??= (async () => {
    const next = await host.reauth!().catch(() => null);
    if (!next) return null;
    // Signed in as someone else: what is on screen is the other person's. Start over
    // instead of sending anything on their behalf.
    if (state.me && next.email !== state.me.toLowerCase()) {
      location.reload();
      return null;
    }
    if (conn?.url === next.url) conn = { url: next.url, token: next.token };
    return { url: next.url, token: next.token };
  })().finally(() => (reauthing = null));
  return reauthing;
}

async function api<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
  if (!conn) throw new Error('Not connected to the conductor');
  const target = conn;
  const res = await fetch(target.url + path, {
    method,
    headers: { ...(target.token && { authorization: `Bearer ${target.token}` }), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    // Behind Cloudflare Access (https) an expired login is answered with a redirect
    // to its sign-in page: stop there instead of reading that page as data.
    redirect: target.url.startsWith('https:') ? 'manual' : 'follow',
  });
  if (res.type === 'opaqueredirect' || (res.status === 403 && !isJson(res))) {
    // The Mac app signs in again in the browser and sends the request once more,
    // to the same server only. (The web app does not reload by itself: that would
    // lose what was being typed.)
    const next = retried ? null : await reauth();
    if (next && next.url === target.url && conn?.url === target.url) return api<T>(method, path, body, true);
    throw new Error(SIGNED_OUT);
  }
  if (!isJson(res)) throw new Error(`The server did not answer (HTTP ${res.status}). Try again in a moment.`);
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok || (json && typeof json === 'object' && 'error' in json && json.error)) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

const isJson = (res: Response) => /\bjson\b/i.test(res.headers.get('content-type') ?? '');

/** A call to the conductor's API, signed in (for modules outside the store, like Create). */
export function apiCall<T>(method: string, path: string, body?: unknown): Promise<T> {
  return api<T>(method, path, body);
}

/**
 * A call that answers with its status instead of throwing on an error, for the callers that act on
 * one (a 409 with the frame as it stands). `body` may be raw bytes (a Blob), sent as they are.
 */
export async function apiRaw<T>(method: string, path: string, body?: unknown, retried = false): Promise<{ status: number; json: T & { error?: string } }> {
  if (!conn) throw new Error('Not connected to the conductor');
  const target = conn;
  const raw = body instanceof Blob;
  const res = await fetch(target.url + path, {
    method,
    headers: {
      ...(target.token && { authorization: `Bearer ${target.token}` }),
      'content-type': raw ? (body as Blob).type || 'application/octet-stream' : 'application/json',
    },
    body: body === undefined ? undefined : raw ? (body as Blob) : JSON.stringify(body),
    redirect: target.url.startsWith('https:') ? 'manual' : 'follow',
  });
  if (res.type === 'opaqueredirect' || (res.status === 403 && !isJson(res))) {
    const next = retried ? null : await reauth();
    if (next && next.url === target.url && conn?.url === target.url) return apiRaw<T>(method, path, body, true);
    throw new Error(SIGNED_OUT);
  }
  if (!isJson(res)) throw new Error(`The server did not answer (HTTP ${res.status}). Try again in a moment.`);
  return { status: res.status, json: (await res.json()) as T & { error?: string } };
}

/** Bytes from the conductor (an image or video), signed in, as attachmentBlob fetches them. Not cached. */
export async function fetchBlob(path: string, retried = false): Promise<Blob> {
  if (!conn) throw new Error('Not connected to Crew');
  const target = conn;
  const res = await fetch(target.url + path, {
    headers: target.token ? { authorization: `Bearer ${target.token}` } : undefined,
    redirect: target.url.startsWith('https:') ? 'manual' : 'follow',
  });
  if (res.type === 'opaqueredirect' || (res.status === 403 && !/^(image|video)\//.test(res.headers.get('content-type') ?? ''))) {
    const next = retried ? null : await reauth();
    if (next && next.url === target.url && conn?.url === target.url) return fetchBlob(path, true);
    throw new Error(SIGNED_OUT);
  }
  if (!res.ok) {
    // The conductor's own reason, when it gives one, after the status (callers look for "HTTP 404").
    const why = /json/.test(res.headers.get('content-type') ?? '') ? ((await res.json().catch(() => null)) as { error?: string } | null)?.error : undefined;
    throw new Error(`HTTP ${res.status}${why ? `: ${why}` : ''}`);
  }
  return res.blob();
}

/** The conductor this app talks to (to keep cached previews apart per server). */
export function conductorUrl(): string {
  return conn?.url ?? '';
}

let refreshTimer: number | undefined;
/** True once the conductor pushes live `activity` updates over WS (no need to hammer /api/state). */
let serverPushesActivity = false;
function scheduleStateRefresh(): void {
  if (serverPushesActivity) return;
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => void refreshState().catch(() => undefined), 2000);
}

async function refreshState(): Promise<void> {
  const s = await api<StateResponse>('GET', '/api/state');
  // A thread closed in the app but not on the server yet stays with the done ones.
  const closing = (t: Thread) => Boolean(state.closing[t.id]) && !t.archived;
  set((st) => {
    const dms: Record<string, Dm> = {};
    for (const d of s.dms ?? []) dms[d.id] = newerDm(st.dms[d.id], d);
    // The first snapshot on this device (or for another team or sign-in): what is there now is not
    // news. In the server's time, as updatedAt is.
    const owner = `${s.team.name}|${(s.me ?? '').toLowerCase()}`;
    let threadSeen =
      st.threadSeen.since < 0 || st.threadSeen.owner !== owner
        ? saveThreadSeen({ owner, since: Math.max(0, ...s.threads.map((t) => t.updatedAt), ...s.done.map((t) => t.updatedAt)), at: {} })
        : st.threadSeen;
    for (const t of s.threads) threadSeen = readReopened(threadSeen, t);
    return {
      threadSeen,
      threads: Object.fromEntries(s.threads.filter((t) => !closing(t)).map((t) => [t.id, t])),
      done: Object.fromEntries([...s.done, ...s.threads.filter(closing).map((t) => ({ ...t, archived: true }))].map((t) => [t.id, t])),
      inbox: Object.fromEntries(s.inbox.map((i) => [i.id, i])),
      roles: s.roles,
      teamName: s.team.name,
      activity: s.activity,
      sharing: Boolean(s.sharing),
      me: s.me ?? null,
      people: s.people ?? [],
      dms,
      // A board closed in the app but not on the server yet stays closed here.
      boards: Object.fromEntries((s.boards ?? []).filter((b) => !st.closingBoards[b.id]).map((b) => [b.id, b])),
    };
  });
}

function onMessage(msg: ServerMessage): void {
  // Until the first snapshot is in, hold socket messages and replay them after it.
  if (pending) {
    pending.push(msg);
    return;
  }
  switch (msg.kind) {
    case 'board':
      applyBoard(msg.board, msg.pins);
      break;
    case 'thread':
      // Reopened from Done: the server's touch is not news.
      if (readOnReopen.has(msg.thread.id)) {
        const threadSeen = readReopened(state.threadSeen, msg.thread);
        if (threadSeen !== state.threadSeen) set({ threadSeen });
      }
      set((s) => {
        const threads = { ...s.threads };
        const done = { ...s.done };
        // Closed in the app, not on the server yet: it stays with the done ones until Undo or the close.
        if (msg.thread.archived || s.closing[msg.thread.id]) {
          delete threads[msg.thread.id];
          done[msg.thread.id] = msg.thread;
        } else {
          threads[msg.thread.id] = msg.thread;
          delete done[msg.thread.id];
        }
        // An older done thread lives only in its details: keep who is in it current there too.
        const d = s.details[msg.thread.id];
        const details = d ? { ...s.details, [msg.thread.id]: { ...d, thread: msg.thread } } : s.details;
        // Docs' Mine reads who is in a doc's thread from the doc: someone joined or left.
        let docs = s.docs;
        if (docs && Object.values(docs).some((doc) => doc.threadId === msg.thread.id)) {
          docs = { ...docs };
          for (const doc of Object.values(docs)) {
            if (doc.threadId !== msg.thread.id || doc.threadCreatedBy === undefined) continue;
            docs[doc.id] = { ...doc, threadCreatedBy: msg.thread.createdBy ?? null, threadPeople: msg.thread.people ?? [], threadLeft: msg.thread.left ?? [] };
          }
        }
        return { threads, done, details, docs };
      });
      scheduleStateRefresh();
      break;
    case 'inbox':
      set((s) => {
        const inbox = { ...s.inbox };
        if (msg.item.status === 'open') inbox[msg.item.id] = msg.item;
        else delete inbox[msg.item.id];
        return { inbox };
      });
      break;
    case 'session':
      set((s) => {
        const d = s.details[msg.session.threadId];
        if (!d) return {};
        return { details: { ...s.details, [msg.session.threadId]: { ...d, sessions: { ...d.sessions, [msg.session.id]: msg.session } } } };
      });
      scheduleStateRefresh();
      break;
    case 'turn':
      break;
    case 'draft':
      if (msg.text) {
        const key = state.drafts[msg.sessionId]?.key ?? `draft:${msg.sessionId}:${++draftCount}`;
        updateDraft(msg.sessionId, { key, text: msg.text });
      } else {
        updateDraft(msg.sessionId, undefined);
      }
      break;
    case 'draft_delta': {
      const prev = state.drafts[msg.sessionId];
      const text = msg.reset ? msg.delta : (prev?.text ?? '') + msg.delta;
      if (text) {
        const key = prev?.key ?? `draft:${msg.sessionId}:${++draftCount}`;
        updateDraft(msg.sessionId, { key, text });
      } else {
        updateDraft(msg.sessionId, undefined);
      }
      break;
    }
    case 'activity':
      serverPushesActivity = true;
      window.clearTimeout(refreshTimer);
      set({ activity: msg.activity });
      break;
    case 'presence':
      set((s) => ({ presence: { ...s.presence, [msg.threadId]: { viewing: msg.viewing, typing: msg.typing } } }));
      break;
    case 'dm':
      set((s) => ({ dms: { ...s.dms, [msg.dm.id]: newerDm(s.dms[msg.dm.id], msg.dm) } }));
      break;
    case 'online':
      set({ online: msg.people });
      break;
    case 'media':
      onMediaMessage(msg.item, msg.deleted === true);
      break;
    case 'design':
      onDesignMessage(msg.design, msg.deleted === true, msg.frames ?? []);
      break;
    case 'model_ref':
      onModelRefMessage(msg.model, msg.deleted === true);
      break;
    case 'dm_message': {
      const m = msg.message;
      const list = state.dmMessages[m.dmId];
      // Not loaded yet (or loading): kept for when it is, so a message never falls in between.
      if (!list) dmEarly.set(m.dmId, mergeMessages(dmEarly.get(m.dmId) ?? [], [m]).slice(-200));
      else set((s) => ({ dmMessages: { ...s.dmMessages, [m.dmId]: mergeMessages(s.dmMessages[m.dmId] ?? [], [m]) } }));
      break;
    }
    case 'doc':
      // While a Docs snapshot is loading, keep updates to replay on top of it.
      docUpdatesDuringLoad?.push(msg.doc);
      set((s) => (s.docs ? { docs: { ...s.docs, [msg.doc.id]: msg.doc } } : {}));
      break;
    case 'event': {
      const e = msg.event;
      for (const l of eventListeners) l(e);
      const hadDraft = Boolean(state.drafts[e.sessionId]);
      let clearedDraft = false;
      set((s) => {
        const d = s.details[e.threadId];
        const patch: Partial<AppState> = {};
        // The finished message (or the end of the turn) replaces the draft, in the same render.
        const draft = s.drafts[e.sessionId];
        if (draft && ((e.type === 'message' && e.role === 'assistant') || e.type === 'turn_done')) {
          const drafts = { ...s.drafts };
          delete drafts[e.sessionId];
          patch.drafts = drafts;
          clearedDraft = true;
          if (e.type === 'message') {
            const nextKeys: Record<number, string> = { ...s.streamKeys, [e.id]: draft.key };
            const ids = Object.keys(nextKeys);
            if (ids.length > 200) {
              for (const k of ids.slice(0, ids.length - 200)) delete nextKeys[Number(k)];
            }
            patch.streamKeys = nextKeys;
          }
        }
        if (!d || (d.events.length > 0 && d.events[d.events.length - 1]!.id >= e.id && d.events.some((x) => x.id === e.id))) return patch;
        patch.details = { ...s.details, [e.threadId]: { ...d, events: appendEventWithIndex(d.events, e) } };
        // A new doc becomes the selected one, but does not open by itself: the owner stays
        // in the chat and opens it from its card.
        // While the owner reads a doc in this thread, the page stays on it.
        const reading = s.previewOpen && s.view.name === 'thread' && s.view.threadId === e.threadId;
        if (e.type === 'preview' && !reading) patch.preview = { ...s.preview, [e.threadId]: e.previewId };
        return patch;
      });
      if (hadDraft && clearedDraft) notifyDrafts();
      // A session we have not seen yet (a new specialist): load it.
      if (state.details[e.threadId] && !state.details[e.threadId]!.sessions[e.sessionId]) void loadThread(e.threadId);
      if (e.type === 'subagent_started' && state.details[e.threadId] && !state.details[e.threadId]!.sessions[e.childSessionId]) {
        void loadThread(e.threadId);
      }
      if (e.type === 'tool_call' || e.type === 'subagent_started' || e.type === 'turn_done') scheduleStateRefresh();
      break;
    }
  }
}

let ws: WebSocket | null = null;
/** Numbers draft keys: each streamed message gets its own. */
let draftCount = 0;
/** Socket messages that arrived before the snapshot they must be applied on top of. */
let pending: ServerMessage[] | null = null;

let startTimeout: number | undefined;

export async function startConductor(): Promise<void> {
  const launch = window.crewHost?.startConductor;
  if (!launch || state.connection !== 'offline' || state.conductorStarting) return;
  set({ conductorStarting: true, conductorStartError: null });
  try {
    await launch();
    if (!state.conductorStarting) return;
    startTimeout = window.setTimeout(() => set({
      conductorStarting: false,
      conductorStartError: 'Still offline. Check conductor.log in your Crew logs folder, then try again.',
    }), 15_000);
  } catch (err) {
    set({ conductorStarting: false, conductorStartError: (err as Error).message });
  }
}

/**
 * The web app: when the Cloudflare Access login has run out, Access answers with a
 * redirect to its sign-in page, which a fetch or WebSocket cannot follow. Reload
 * the page so the browser goes through the sign-in. At most once a minute, so a
 * conductor that is simply down does not reload the page in a loop.
 */
async function accessExpired(): Promise<void> {
  try {
    const res = await fetch('/api/state', { redirect: 'manual', cache: 'no-store' });
    if (res.type !== 'opaqueredirect' && res.status !== 401 && res.status !== 403) return;
  } catch {
    return; // offline: keep retrying quietly
  }
  // A later try got through meanwhile, or signed out: nothing to sign in to.
  if (ws?.readyState === WebSocket.OPEN || state.signedOut) return;
  const KEY = 'crew.access.reloadedAt';
  try {
    if (Date.now() - Number(sessionStorage.getItem(KEY) ?? 0) < 60_000) return;
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {}
  location.reload();
}

/**
 * The web app's Sign out. Cloudflare Access's logout ends the session in every
 * app and clears its cookie here; fetched rather than opened, so its bare page
 * is not where you land. Crew stops reconnecting and shows the signed-out page:
 * going straight back to the login would sign you in again at once while Google
 * remembers you.
 */
export async function signOutOfWeb(): Promise<void> {
  if (state.signedOut) return;
  leave();
  // Crew's other tabs in this browser stop too, and offer Sign in again only once the logout went through.
  signOutChannel?.postMessage('leaving');
  let ok = false;
  try {
    ok = (await fetch('/cdn-cgi/access/logout', { cache: 'no-store', credentials: 'same-origin' })).ok;
  } catch {}
  signOutChannel?.postMessage('done');
  // Not through: Cloudflare's own logout page does the same, and says so.
  if (!ok) return void location.assign('/cdn-cgi/access/logout');
  set({ signedOut: 'done' });
}

/** Stops connecting and shows the signed-out page. */
function leave(): void {
  attempt++;
  window.clearTimeout(retryTimer);
  window.clearTimeout(offlineTimer);
  const old = ws;
  ws = null;
  pending = null;
  old?.close();
  // A tool sign-in under way stops asking the server.
  window.clearInterval(loginPoll);
  set({ signedOut: 'leaving', serverLogin: null, serverLoginError: null });
}

const signOutChannel = webApp && 'BroadcastChannel' in window ? new BroadcastChannel('crew-sign-out') : null;
signOutChannel?.addEventListener('message', (e: MessageEvent) => {
  if (state.signedOut === 'done') return;
  if (!state.signedOut) leave();
  // 'done' also when the logout failed there: that tab opens Cloudflare's logout page, which ends it.
  if (e.data === 'done') set({ signedOut: 'done' });
});

/** Failed tries since the app was last online: the wait before the next one grows. */
let attempts = 0;
let retryTimer: number | undefined;
let offlineTimer: number | undefined;
/** Online at least once: a drop after that is retried quietly before it counts as offline. */
let wasOnline = false;
/** Who the app was signed in as when last online (team server). */
let knownMe: string | null = null;
/** How long a dropped connection may take to come back before the app says it is offline. */
const OFFLINE_AFTER_MS = 8000;

/** A short drop (a proxy, the network, a restart): reconnecting, without an alarm unless it lasts. */
function dropped(): void {
  if (!wasOnline) return set({ connection: 'offline' });
  if (state.connection !== 'online') return;
  set({ connection: 'connecting' });
  window.clearTimeout(offlineTimer);
  offlineTimer = window.setTimeout(() => {
    if (state.connection !== 'online') set({ connection: 'offline' });
  }, OFFLINE_AFTER_MS);
}

function retry(): void {
  attempts++;
  dropped();
  window.clearTimeout(retryTimer);
  retryTimer = window.setTimeout(() => void connect(), Math.min(250 * 2 ** (attempts - 1), 5000));
}

/**
 * Back from sleep, or the network is back: a socket that looks open may be dead
 * (the server dropped it meanwhile). Start over now instead of waiting for it to time out.
 */
let hiddenAt = 0;
function wake(): void {
  if (!wasOnline) return;
  attempts = 0;
  void connect();
}
window.addEventListener('online', wake);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') hiddenAt = Date.now();
  // Away a minute or more (the Mac may have slept): check the connection is still there.
  else if (hiddenAt && Date.now() - hiddenAt > 60_000) wake();
});

/** Numbers connect attempts: a newer one replaces an older one still in flight. */
let attempt = 0;

/** A socket that opened but whose snapshot does not come within this long is given up on. */
const SNAPSHOT_DEADLINE_MS = 15_000;

/**
 * Subscribe first, then fetch: anything that happens while the snapshot is in
 * flight is buffered and replayed on top of it, so nothing is lost.
 */
export async function connect(): Promise<void> {
  if (state.signedOut) return;
  const mine = ++attempt;
  window.clearTimeout(retryTimer);
  // One socket at a time: the one this replaces must not retry or deliver messages.
  const old = ws;
  ws = null;
  pending = null;
  if (old) {
    old.close();
    dropped();
  }

  const found = await resolveConductor();
  if (mine !== attempt) return;
  serverPushesActivity = false;
  conn = found;
  if (!conn) return retry();

  const socket = new WebSocket(conn.url.replace(/^http/, 'ws') + `/ws?token=${encodeURIComponent(conn.token)}&deltas=1`);
  ws = socket;
  pending = [];
  socket.onmessage = (m) => {
    if (ws !== socket) return;
    try {
      onMessage(JSON.parse(String(m.data)) as ServerMessage);
    } catch {
      // Malformed frame: ignore rather than breaking the message listener.
    }
  };
  socket.onclose = () => {
    window.clearTimeout(deadline);
    if (ws === socket) retry();
  };
  // Not through the handshake and the snapshot within this long: give up on this socket and retry.
  let committed = false;
  const deadline = window.setTimeout(() => {
    if (!committed && mine === attempt && ws === socket) socket.close(); // its close handler retries
  }, SNAPSHOT_DEADLINE_MS);
  const opened = await new Promise<boolean>((resolve) => {
    socket.onopen = () => resolve(true);
    socket.onerror = () => resolve(false);
  });
  if (!opened) {
    window.clearTimeout(deadline);
    if (webApp && mine === attempt) void accessExpired();
    return;
  }
  // Still here, and still the socket in use: anything else means a newer attempt took over or it closed.
  const current = () => mine === attempt && ws === socket && socket.readyState === WebSocket.OPEN;

  try {
    // Keep only the thread or DM on screen; everything else reloads when it is opened again.
    const currentThread = state.view.name === 'thread' ? state.view.threadId : undefined;
    const currentDm = state.view.name === 'dm' ? state.view.dmId : undefined;
    // Drafts reset: a turn may have ended while offline. One still being written comes back with its next piece.
    set((s) => ({
      details: currentThread && s.details[currentThread] ? { [currentThread]: s.details[currentThread]! } : {},
      dmMessages: currentDm && s.dmMessages[currentDm] ? { [currentDm]: s.dmMessages[currentDm]! } : {},
      dmHasMore: currentDm && s.dmHasMore[currentDm] !== undefined ? { [currentDm]: s.dmHasMore[currentDm]! } : {},
      drafts: {},
    }));
    notifyDrafts();
    await refreshState();
    // Signed in again as someone else meanwhile: what is on screen is the other person's. Start over.
    // (Also from an attempt that was replaced: its snapshot is in the store already.)
    if (knownMe && state.me && knownMe !== state.me.toLowerCase() && !state.signedOut) return void location.reload();
    if (!current()) return;
    // Docs: search (⌘K) and the Team page list them.
    void loadDocs().catch(() => undefined);
    // Create, if it was open: what finished while offline.
    void reloadMedia().catch(() => undefined);
    // Designs: the list, and the open one (agents may have pushed frames while offline).
    void reloadDesigns().catch(() => undefined);
    void reloadReferences().catch(() => undefined);
    if (currentThread) await loadThread(currentThread);
    if (currentDm) await loadDm(currentDm);
  } catch {
    window.clearTimeout(deadline);
    if (mine === attempt && ws === socket) {
      pending = null;
      socket.close();
    }
    return;
  }
  window.clearTimeout(deadline);
  if (!current() || !pending) return;
  committed = true;
  knownMe = state.me?.toLowerCase() ?? null;
  const buffered = pending;
  pending = null;
  window.clearTimeout(startTimeout);
  window.clearTimeout(offlineTimer);
  attempts = 0;
  wasOnline = true;
  // Go online before replaying buffered socket messages so notifications prime on the initial
  // snapshot first and any reply that landed while connecting still notifies.
  set({ connection: 'online', conductorStarting: false, conductorStartError: null });
  for (const msg of buffered) onMessage(msg);
  // The app was opened with an old link to a doc: open it now that docs can be loaded.
  if (linkedDocHash) {
    void openLinkedDoc(linkedDocHash, linkedDocSince);
    linkedDocHash = '';
  }
  navigate(state.view);
  void loadConnections();
}

// ---------------------------------------------------------------------------
// Actions

const MAX_CACHED_THREADS = 8;

export async function loadThread(threadId: string): Promise<void> {
  let d: ThreadDetailResponse;
  try {
    d = await api<ThreadDetailResponse>('GET', `/api/threads/${threadId}`);
  } catch (err) {
    set((s) => ({ loadErrors: { ...s.loadErrors, [threadId]: (err as Error).message } }));
    return;
  }
  set((s) => {
    const lastPreview = [...d.events].reverse().find((e) => e.type === 'preview');
    // Events the socket delivered after this snapshot was taken stay.
    const lastId = d.events.at(-1)?.id ?? 0;
    const newer = (s.details[threadId]?.events ?? []).filter((e) => e.id > lastId);
    // Bound the cache: keep the most recently loaded threads only.
    // The thread on screen always stays, also when background loads (titles for the sidebar) come in.
    const open = s.view.name === 'thread' ? s.view.threadId : null;
    const others = Object.keys(s.details).filter((id) => id !== threadId && id !== open);
    const kept = [...others.slice(-(MAX_CACHED_THREADS - (open && open !== threadId ? 2 : 1))), ...(open && open !== threadId && s.details[open] ? [open] : [])];
    const details = Object.fromEntries(kept.map((id) => [id, s.details[id]!]));
    const { [threadId]: _gone, ...loadErrors } = s.loadErrors;
    return {
      loadErrors,
      ...(d.share !== undefined ? { shares: { ...s.shares, [threadId]: d.share } } : {}),
      details: {
        ...details,
        [threadId]: {
          thread: d.thread,
          sessions: Object.fromEntries(d.sessions.map((x) => [x.id, x])),
          turns: Object.fromEntries(d.turns.map((x) => [x.id, x])),
          events: [...d.events, ...newer],
        },
      },
      // A closed (archived) thread can be viewed by link, but never rejoins the active list; nor
      // does one whose close waits for its Undo moment.
      threads: d.thread.archived || s.closing[threadId] ? s.threads : { ...s.threads, [threadId]: d.thread },
      preview: s.preview[threadId] || !lastPreview || lastPreview.type !== 'preview' ? s.preview : { ...s.preview, [threadId]: lastPreview.previewId },
    };
  });
}

window.addEventListener('hashchange', () => {
  if (location.hash.startsWith('#docs/')) return void openLinkedDoc();
  const v = viewFromHash();
  if (hashOf(v) !== hashOf(state.view)) navigate(v);
});

export function navigate(view: View): void {
  // Another thread (or page) starts in its chat, not in the doc the last one had open.
  // Stepping in (another session of the same thread) shows that agent's chat too.
  const sameThread =
    view.name === 'thread' && state.view.name === 'thread' && state.view.threadId === view.threadId && state.view.sessionId === view.sessionId;
  // The share dialog stays open in its own thread (a reconnect navigates to the same view), not elsewhere.
  const keepShare = view.name === 'thread' && view.threadId === state.shareDialog;
  // Another thread (or agent) opens the way it was left: its doc, or its chat.
  set({
    view,
    navOpen: false,
    ...(keepShare ? {} : { shareDialog: null }),
    ...(sameThread ? {} : { ...placeFor(view, state.preview), activeDoc: null }),
  });
  sendPresence();
  if (location.hash !== hashOf(view)) history.replaceState(null, '', hashOf(view));
  if (view.name === 'thread') {
    if (!state.details[view.threadId]) void loadThread(view.threadId);
    // Looking at a thread counts as reading what waits on you in it.
    markRead(Object.values(state.inbox).filter((i) => i.threadId === view.threadId).map((i) => i.id));
  }
  if (view.name === 'dm' && !state.dmMessages[view.dmId]) void loadDm(view.dmId);
}

/** On a phone: opens or closes the sidebar over the page. */
export function toggleNav(open = !state.navOpen): void {
  set({ navOpen: open });
}

export function toggleSidebar(collapsed = !state.sidebarCollapsed): void {
  set({ sidebarCollapsed: collapsed });
  try {
    localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0');
  } catch {
    /* storage unavailable: the choice lasts for this session */
  }
}

export function markRead(ids: string[]): void {
  const fresh = ids.filter((id) => !state.inboxRead[id]);
  if (!fresh.length) return;
  set((s) => {
    const inboxRead = { ...s.inboxRead };
    for (const id of fresh) inboxRead[id] = true;
    try {
      localStorage.setItem(READ_KEY, JSON.stringify(inboxRead));
    } catch {
      /* storage full or unavailable: read state stays in memory */
    }
    return { inboxRead };
  });
}

export function setTouchIcon(touchIcon: TouchIcon): void {
  set({ touchIcon });
  applyTouchIcon(touchIcon);
  try {
    localStorage.setItem(TOUCH_ICON_KEY, touchIcon);
  } catch {
    /* storage unavailable: the choice lasts for this session */
  }
}

export function setTheme(theme: Theme): void {
  set({ theme });
  applyTheme(theme);
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* storage unavailable: the choice lasts for this session */
  }
}

export function setShowSpend(showSpend: boolean): void {
  set({ showSpend });
  try {
    localStorage.setItem(SHOW_SPEND_KEY, showSpend ? '1' : '0');
  } catch {
    /* storage unavailable: the choice lasts for this session */
  }
}

export function setNotify(notify: boolean): void {
  set({ notify });
  try {
    localStorage.setItem(NOTIFY_KEY, notify ? '1' : '0');
  } catch {
    /* storage unavailable: the choice lasts for this session */
  }
}

async function loadDefaultModel(): Promise<void> {
  try {
    const ref = window.crewHost?.defaultModel ? await window.crewHost.defaultModel() : (localStorage.getItem(DEFAULT_MODEL_KEY) ?? '');
    set({ defaultModel: ref });
  } catch {
    /* none: the team's agent.ts */
  }
}
void loadDefaultModel();

/** `ref`: '' for the team's agent.ts. */
export function setDefaultModel(ref: string): void {
  set({ defaultModel: ref });
  try {
    if (window.crewHost?.setDefaultModel) void window.crewHost.setDefaultModel(ref);
    else if (ref) localStorage.setItem(DEFAULT_MODEL_KEY, ref);
    else localStorage.removeItem(DEFAULT_MODEL_KEY);
  } catch {
    /* storage unavailable: the choice lasts for this session */
  }
}

/** Doc updates that arrived while a snapshot was loading: newer than it, so applied after. */
let docUpdatesDuringLoad: DocSummary[] | null = null;
let docLoads = 0;

export async function loadDocs(): Promise<void> {
  docUpdatesDuringLoad ??= [];
  docLoads++;
  try {
    const docs = await api<DocSummary[]>('GET', '/api/docs');
    const byId: Record<string, DocSummary> = Object.fromEntries(docs.map((d) => [d.id, d]));
    for (const d of docUpdatesDuringLoad ?? []) byId[d.id] = d;
    set({ docs: byId });
  } finally {
    if (--docLoads === 0) docUpdatesDuringLoad = null;
  }
}

/** Spend and work per day for the last `days` days, in this Mac's time zone. */
export function loadSpend(days = 30): Promise<SpendResponse> {
  return api<SpendResponse>('GET', `/api/spend?days=${days}&tz=${new Date().getTimezoneOffset()}`);
}

/** One doc's summary by id, for a doc that is not in the list yet. */
export async function ensureDoc(id: string): Promise<void> {
  const d = await loadDoc(id);
  const { content: _content, ...summary } = d;
  set((s) => (s.docs && !s.docs[id] ? { docs: { ...s.docs, [id]: summary } } : {}));
}

const docContents = new Map<string, Promise<DocResponse>>();
const DOC_CONTENTS_MAX = 60;
/** A doc with its content (LRU-cached: a doc's content never changes, only its status). */
export function loadDoc(id: string): Promise<DocResponse> {
  let p = docContents.get(id);
  if (p) {
    docContents.delete(id);
    docContents.set(id, p);
    return p;
  }
  p = api<DocResponse>('GET', `/api/docs/${encodeURIComponent(id)}`);
  p.catch(() => docContents.delete(id));
  docContents.set(id, p);
  while (docContents.size > DOC_CONTENTS_MAX) {
    const oldest = docContents.keys().next().value;
    if (oldest === undefined) break;
    docContents.delete(oldest);
  }
  return p;
}


/** With `thread`, archiving takes every version in the doc's thread (the conductor picks them). */
let saveWidthTimer: number | undefined;
function saveWidth(key: string, width: number | null): void {
  window.clearTimeout(saveWidthTimer);
  saveWidthTimer = window.setTimeout(() => {
    try {
      if (width == null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(Math.round(width)));
    } catch {
      // Not persisted; the width still applies until the app restarts.
    }
  }, 200);
}

export function setPreviewWidth(previewWidth: number | null): void {
  set({ previewWidth });
  saveWidth(PREVIEW_WIDTH_KEY, previewWidth);
}

/** Load thread details in the background (e.g. the title of a closed thread that still waits on you). */
export function ensureThreads(ids: string[]): void {
  for (const id of new Set(ids)) if (!state.details[id]) void loadThread(id).catch(() => undefined);
}

/** Read picked or pasted files for upload (large images were scaled down when attached). */
async function toUploads(files: File[] = []): Promise<AttachmentUpload[]> {
  return Promise.all(
    files.map(async (f) => {
      const mime = normalizeMediaMime(f.type, f.name);
      const bytes = new Uint8Array(await f.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { name: f.name || (mime.startsWith('video/') ? 'video' : 'image'), mime, data: btoa(bin) };
    }),
  );
}

const attachmentBlobs = new Map<string, Promise<Blob>>();
const ATTACHMENT_BLOBS_MAX = 80;
/** An attached image's bytes, fetched from the conductor with the app token (LRU-cached). */
export function attachmentBlob(threadId: string, file: string, retried = false): Promise<Blob> {
  const key = `${threadId}/${file}`;
  let p = retried ? undefined : attachmentBlobs.get(key);
  if (p) {
    attachmentBlobs.delete(key);
    attachmentBlobs.set(key, p);
    return p;
  }
  p = (async () => {
    if (!conn) throw new Error('Not connected to Crew');
    const target = conn;
    const res = await fetch(`${target.url}/api/attachments/${encodeURIComponent(threadId)}/${encodeURIComponent(file)}`, {
      headers: target.token ? { authorization: `Bearer ${target.token}` } : undefined,
      redirect: target.url.startsWith('https:') ? 'manual' : 'follow',
    });
    if (res.type === 'opaqueredirect' || (res.status === 403 && !/^(image|video)\//.test(res.headers.get('content-type') ?? ''))) {
      const next = retried ? null : await reauth();
      if (next && next.url === target.url && conn?.url === target.url) return attachmentBlob(threadId, file, true);
      throw new Error(SIGNED_OUT);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.blob();
  })();
  p.catch(() => attachmentBlobs.delete(key));
  attachmentBlobs.set(key, p);
  while (attachmentBlobs.size > ATTACHMENT_BLOBS_MAX) {
    const oldest = attachmentBlobs.keys().next().value;
    if (oldest === undefined) break;
    attachmentBlobs.delete(oldest);
  }
  return p;
}

const attachmentDataUrls = new Map<string, Promise<string>>();
const ATTACHMENT_DATA_URLS_MAX = 40;
/**
 * A thread image as a data: URL, for HTML documents. They render in a sandboxed frame with
 * no origin of its own, which cannot load the app's blob: URLs.
 */
export function attachmentDataUrl(threadId: string, file: string): Promise<string> {
  const key = `${threadId}/${file}`;
  let p = attachmentDataUrls.get(key);
  if (p) {
    attachmentDataUrls.delete(key);
    attachmentDataUrls.set(key, p);
    return p;
  }
  // Straight from the bytes: the app's CSP has no blob: in connect-src, so fetch() on a blob: URL fails.
  p = attachmentBlob(threadId, file).then(blobDataUrl);
  p.catch(() => attachmentDataUrls.delete(key));
  attachmentDataUrls.set(key, p);
  while (attachmentDataUrls.size > ATTACHMENT_DATA_URLS_MAX) {
    const oldest = attachmentDataUrls.keys().next().value;
    if (oldest === undefined) break;
    attachmentDataUrls.delete(oldest);
  }
  return p;
}

/** A new thread as written in New thread, before the conductor has it. */
export interface NewThreadDraft {
  text: string;
  files: File[];
  /** The agent that owns it. */
  role: string;
  /** New thread's own route role (from search), to go back to the same screen. */
  viewRole?: string;
  /** Specialists switched off for this thread; the lead cannot call them. */
  benched: string[];
  /** The model picked in New thread, if any (`<engine>/<model>[@effort]`). */
  pickedModel: string | null;
  /** The model the thread starts on; none for its agent.ts. */
  model?: string;
  /** Tagged Shopify product GIDs (from @handle in the message). */
  products?: string[];
  /** Tagged saved model reference IDs (from @slug in the message). */
  models?: string[];
  /** Why sending failed. */
  error?: string;
}

/**
 * Starts a thread. The page for it shows at once with the message (uploading images takes a while);
 * the thread opens in its place when the conductor has made it. If sending fails, New thread comes
 * back with the message, its images and the error.
 */
export async function createThread(draft: NewThreadDraft): Promise<void> {
  set({ starting: draft });
  navigate({ name: 'starting' });
  // Still on this thread's page: not moved on, started another, or opened a link meanwhile.
  const onPage = () => state.starting === draft && state.view.name === 'starting' && location.hash === '#starting';
  try {
    const t = await api<Thread>('POST', '/api/threads', {
      text: draft.text,
      role: draft.role,
      attachments: await toUploads(draft.files),
      benched: draft.benched,
      ...(draft.model ? { model: draft.model } : {}),
      ...(draft.products?.length ? { products: draft.products } : {}),
      ...(draft.models?.length ? { models: draft.models } : {}),
    });
    set((s) => ({ threads: { ...s.threads, [t.id]: t } }));
    // The message stays on screen until the thread can show it (a few tries: a hiccup shows no error).
    for (let i = 0; i < 4 && onPage() && !state.details[t.id]; i++) {
      if (i) await new Promise((r) => setTimeout(r, 1000 * i));
      await loadThread(t.id).catch(() => undefined);
    }
    if (onPage()) navigate({ name: 'thread', threadId: t.id });
    if (state.starting === draft) set({ starting: null });
  } catch (err) {
    const back = onPage();
    set((s) => ({ startFailed: [...s.startFailed, { ...draft, error: (err as Error).message }], ...(s.starting === draft ? { starting: null } : {}) }));
    if (back) navigate({ name: 'new', role: draft.viewRole });
  }
}

/** New thread has put a thread that failed to send back on screen. */
export function clearFailedStart(draft: NewThreadDraft): void {
  set((s) => ({ startFailed: s.startFailed.filter((d) => d !== draft) }));
}

/** `replyTo`: the question this answers; only that question is resolved. `pins`: a board's picked pins. */
export async function sendMessage(
  threadId: string,
  text: string,
  sessionId?: string,
  replyTo?: string,
  files?: File[],
  people: { mentions?: string[]; toAgent?: boolean; notAnAnswer?: boolean; pins?: string[]; products?: string[]; models?: string[] } = {},
): Promise<void> {
  await api('POST', `/api/threads/${threadId}/messages`, { text, sessionId, replyTo, attachments: await toUploads(files), ...people });
}

// ---------------------------------------------------------------------------
// Boards: moodboards of pinned images, objects of their own. Threads are started from a board.

/** The board pinned to last, kept on this device: Pin goes there in one click. */
const LAST_BOARD_KEY = 'crew.boards.last';
export function lastBoardId(): string | null {
  try {
    return localStorage.getItem(LAST_BOARD_KEY);
  } catch {
    return null;
  }
}
function rememberBoard(id: string): void {
  try {
    localStorage.setItem(LAST_BOARD_KEY, id);
  } catch {
    /* storage unavailable: Pin asks which board each time */
  }
}

/** Open boards, the one used last first, then the most recently changed. */
export function boardList(boards: Record<string, Board>): Board[] {
  const last = lastBoardId();
  return Object.values(boards).sort((a, b) => Number(b.id === last) - Number(a.id === last) || b.updatedAt - a.updatedAt);
}

/** A board by id, open or closed, as far as this app knows it. */
export function boardOf(s: Pick<AppState, 'boards' | 'closedBoards'>, id: string | undefined): Board | undefined {
  return id ? (s.boards[id] ?? s.closedBoards?.[id]) : undefined;
}

const NO_PINS: Pin[] = [];
/** A board's pins, newest first (empty until the board was opened or changed). */
export function boardPinsOf(s: Pick<AppState, 'boardPins'>, boardId: string | undefined): Pin[] {
  return (boardId && s.boardPins[boardId]) || NO_PINS;
}

/**
 * A board as the server sent it (with all its pins, when it sent them): with the open ones, or with
 * the closed ones. One being closed in the app stays closed until its Undo moment is over.
 */
function applyBoard(b: Board, pins?: Pin[]): void {
  set((s) => {
    const boards = { ...s.boards };
    const closedBoards = s.closedBoards ? { ...s.closedBoards } : null;
    if (b.closedAt !== null || s.closingBoards[b.id]) {
      delete boards[b.id];
      if (closedBoards) closedBoards[b.id] = b.closedAt !== null ? b : { ...b, closedAt: Date.now() };
    } else {
      boards[b.id] = b;
      if (closedBoards) delete closedBoards[b.id];
    }
    return { boards, closedBoards, ...(pins ? { boardPins: { ...s.boardPins, [b.id]: [...pins].reverse() } } : {}) };
  });
}

/** A board's pins and every thread on it, from the server (opening the board). */
export async function loadBoard(boardId: string): Promise<BoardDetailResponse> {
  const d = await api<BoardDetailResponse>('GET', `/api/boards/${encodeURIComponent(boardId)}`);
  applyBoard(d.board, d.pins);
  set((s) => ({ boardThreads: { ...s.boardThreads, [boardId]: d.threads } }));
  return d;
}

/** Every closed board (Boards › Closed), from the server. */
export async function loadClosedBoards(): Promise<void> {
  const r = await api<{ boards: Board[] }>('GET', '/api/boards?closed=1');
  set((s) => ({ closedBoards: Object.fromEntries(r.boards.filter((b) => !s.boards[b.id] || s.closingBoards[b.id]).map((b) => [b.id, b])) }));
}

/** Closed boards, most recently closed first (one closing with Undo still showing is not closed yet). */
export function closedBoardList(s: Pick<AppState, 'closedBoards' | 'closingBoards'>): Board[] {
  return Object.values(s.closedBoards ?? {})
    .filter((b) => !s.closingBoards[b.id])
    .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt));
}

/** On a team server only whoever made a board closes it (the server says the same). */
export function mayCloseBoard(board: Board, me: string | null): boolean {
  return !me || !board.createdBy || sameEmail(board.createdBy, me);
}

/**
 * The threads on a board, newest first: open ones as the app has them, done ones too (from the
 * board's own list, so none is lost past the Done list).
 */
export function threadsOfBoard(s: Pick<AppState, 'threads' | 'done' | 'boardThreads' | 'closing'>, boardId: string): Thread[] {
  const byId = new Map<string, Thread>();
  for (const t of s.boardThreads[boardId] ?? []) byId.set(t.id, t);
  for (const t of [...Object.values(s.done), ...Object.values(s.threads)]) {
    if (t.boardId !== boardId) continue;
    const had = byId.get(t.id);
    // The app's own copy wins (it hears of closes and reopens); else the newer one.
    if (!had || s.threads[t.id] === t || s.done[t.id] === t || t.updatedAt >= had.updatedAt) byId.set(t.id, t);
  }
  return [...byId.values()]
    .map((t) => (s.closing[t.id] ? { ...t, archived: true } : t))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Which of its threads a board shows beside it, per board, on this device ('new': the empty composer). */
const BOARD_THREAD_KEY = 'crew.boards.thread';
function boardThreadChoices(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(BOARD_THREAD_KEY) ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}
export function boardThreadChoice(boardId: string): string | undefined {
  return boardThreadChoices()[boardId];
}
export function chooseBoardThread(boardId: string, threadId: string | 'new'): void {
  try {
    localStorage.setItem(BOARD_THREAD_KEY, JSON.stringify({ ...boardThreadChoices(), [boardId]: threadId }));
  } catch {
    /* remembered for this session only */
  }
  window.dispatchEvent(new CustomEvent(BOARD_THREAD_EVENT, { detail: { boardId, threadId } }));
}
/** Opens a board with this thread of it beside the pins. */
export function openBoardThread(boardId: string, threadId: string): void {
  chooseBoardThread(boardId, threadId);
  navigate({ name: 'board', boardId });
}
/** Told when a board's side chat should show another thread (or the empty composer). */
export const BOARD_THREAD_EVENT = 'crew:board-thread';

/** The thread each board on screen shows beside it (set by the board's page), for ⌘⇧D and Mark done. */
const shownOnBoard = new Map<string, string>();
export function setShownBoardThread(boardId: string, threadId: string | undefined): void {
  if (threadId) shownOnBoard.set(boardId, threadId);
  else shownOnBoard.delete(boardId);
}
export function shownBoardThread(boardId: string): string | undefined {
  return shownOnBoard.get(boardId);
}

export async function createBoard(title: string): Promise<Board> {
  const b = await api<Board>('POST', '/api/boards', { title });
  applyBoard(b, []);
  rememberBoard(b.id);
  return b;
}

export async function renameBoard(boardId: string, title: string): Promise<void> {
  applyBoard(await api<Board>('POST', `/api/boards/${encodeURIComponent(boardId)}/title`, { title }));
}

/**
 * A new thread on a board: with a first message (and the pins picked on the board), or empty, named
 * `title`, for Generate to make images into. It is in the app's threads before this returns.
 */
export async function startBoardThread(
  boardId: string,
  req: { text?: string; files?: File[]; pins?: string[]; title?: string; products?: string[]; models?: string[] },
): Promise<Thread> {
  const model = state.defaultModel || undefined;
  const t = await api<Thread>('POST', `/api/boards/${encodeURIComponent(boardId)}/threads`, {
    text: req.text,
    attachments: await toUploads(req.files),
    pins: req.pins,
    title: req.title,
    products: req.products,
    models: req.models,
    ...(model ? { model } : {}),
  });
  set((s) => (s.threads[t.id] ? {} : { threads: { ...s.threads, [t.id]: t } }));
  return t;
}

/** Normalize media MIME types (including .mov/.m4v and extension fallback when File.type is empty). */
export function normalizeMediaMime(mime: string, name?: string): string {
  const clean = (mime || '').split(';')[0]!.trim().toLowerCase();
  if (clean === 'video/x-m4v' || clean === 'video/m4v') return 'video/mp4';
  if (clean === 'image/jpg') return 'image/jpeg';
  if (clean && clean !== 'application/octet-stream') return clean;
  const dot = (name ?? '').lastIndexOf('.');
  const ext = dot >= 0 ? (name ?? '').slice(dot + 1).toLowerCase() : '';
  return (
    ({
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      pdf: 'application/pdf',
      mp4: 'video/mp4',
      m4v: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
    } as Record<string, string>)[ext] ?? clean
  );
}

/** Pins an image or video to a board (or to a new one: `newBoard`), and remembers that board for next time. */
export async function pinImage(req: PinRequest): Promise<PinResponse> {
  const r = await api<PinResponse>('POST', '/api/pins', req);
  applyBoard(r.board);
  rememberBoard(r.board.id);
  return r;
}

/** Pins raw image or video bytes directly (without base64 JSON inflation), so large videos up to 100 MB upload smoothly. */
export async function pinBlob(
  req: { board?: string; newBoard?: string; blob: Blob; name: string; mime: string; source?: PinSource },
  retried = false,
): Promise<PinResponse> {
  if (!conn) throw new Error('Not connected to the conductor');
  const target = conn;
  const mime = normalizeMediaMime(req.mime, req.name);
  const q = new URLSearchParams();
  if (req.board) q.set('board', req.board);
  if (req.newBoard) q.set('newBoard', req.newBoard);
  if (req.name) q.set('name', req.name);
  if (req.source) q.set('source', JSON.stringify(req.source));
  const res = await fetch(`${target.url}/api/pins?${q}`, {
    method: 'POST',
    headers: {
      ...(target.token && { authorization: `Bearer ${target.token}` }),
      'content-type': mime || 'application/octet-stream',
    },
    body: req.blob,
    redirect: target.url.startsWith('https:') ? 'manual' : 'follow',
  });
  if (res.type === 'opaqueredirect' || (res.status === 403 && !isJson(res))) {
    const next = retried ? null : await reauth();
    if (next && next.url === target.url && conn?.url === target.url) return pinBlob(req, true);
    throw new Error(SIGNED_OUT);
  }
  if (!isJson(res)) throw new Error(`The server did not answer (HTTP ${res.status}). Try again in a moment.`);
  const json = (await res.json()) as PinResponse & { error?: string };
  if (!res.ok || (json && typeof json === 'object' && 'error' in json && json.error)) throw new Error(json.error ?? `HTTP ${res.status}`);
  applyBoard(json.board);
  rememberBoard(json.board.id);
  return json;
}

export async function unpin(boardId: string, file: string): Promise<void> {
  const r = await api<{ board: Board }>('POST', `/api/boards/${encodeURIComponent(boardId)}/unpin`, { file });
  applyBoard(r.board);
  set((s) => ({
    boardPins: s.boardPins[boardId] ? { ...s.boardPins, [boardId]: s.boardPins[boardId].filter((p) => p.file !== file) } : s.boardPins,
    pinPicks: { ...s.pinPicks, [boardId]: (s.pinPicks[boardId] ?? []).filter((f) => f !== file) },
  }));
}

/** Picks or unpicks a pin on a board (at most 8: what one message can carry). */
export function togglePinPick(boardId: string, file: string): void {
  set((s) => {
    // Only picks still on the board count (a teammate may have taken one off meanwhile).
    const on = new Set(boardPinsOf(s, boardId).map((p) => p.file));
    const now = (s.pinPicks[boardId] ?? []).filter((f) => on.has(f));
    const next = now.includes(file) ? now.filter((f) => f !== file) : now.length >= 8 ? now : [...now, file];
    return { pinPicks: { ...s.pinPicks, [boardId]: next } };
  });
}

export function clearPinPicks(boardId: string, files?: string[]): void {
  set((s) => ({ pinPicks: { ...s.pinPicks, [boardId]: files ? (s.pinPicks[boardId] ?? []).filter((f) => !files.includes(f)) : [] } }));
}

/** A pin's bytes as a File, to attach it somewhere else. */
export async function pinFile(boardId: string, pin: Pin): Promise<File> {
  const blob = await attachmentBlob(boardId, pin.file);
  return new File([blob], pin.name || pin.file, { type: pin.mime });
}

/**
 * Close board, with a moment to take it back: it leaves Boards at once, and the close is sent when
 * the moment is over. Closed from its page: back to Boards; Undo brings you back to it.
 */
export function closeBoardLater(boardId: string, opts: { onError?: (err: Error) => void; onSent?: () => void } = {}): { undo: () => void; commit: () => Promise<void> } {
  const board = state.boards[boardId];
  const key = `board:${boardId}`;
  const path = `/api/boards/${encodeURIComponent(boardId)}/close`;
  const earlier = pendingCloses.get(key);
  if (earlier) {
    pendingCloses.delete(key);
    window.clearTimeout(earlier.timer);
    earlier.onSent?.();
  }
  set((s) => ({
    boards: omit(s.boards, boardId),
    closedBoards: s.closedBoards && board ? { ...s.closedBoards, [boardId]: { ...board, closedAt: Date.now() } } : s.closedBoards,
    closingBoards: { ...s.closingBoards, [boardId]: true },
  }));
  const leftView = state.view.name === 'board' && state.view.boardId === boardId ? state.view : null;
  if (leftView) navigate({ name: 'boards' });
  const landed = leftView ? state.view : null;
  const mine: PendingClose = { timer: 0, onSent: opts.onSent, path };
  const take = () => {
    if (pendingCloses.get(key) !== mine) return false;
    window.clearTimeout(mine.timer);
    pendingCloses.delete(key);
    set((s) => ({ closingBoards: omit(s.closingBoards, boardId) }));
    return true;
  };
  const putBack = () => {
    if (board) set((s) => ({ boards: { ...s.boards, [boardId]: s.boards[boardId] ?? board }, closedBoards: s.closedBoards ? omit(s.closedBoards, boardId) : null }));
  };
  const commit = async () => {
    if (!take()) return;
    mine.onSent?.();
    try {
      await api('POST', path);
    } catch (err) {
      putBack();
      throw err;
    }
  };
  const undo = () => {
    if (!take()) return;
    putBack();
    if (leftView && sameView(state.view, landed)) navigate(leftView);
  };
  mine.timer = window.setTimeout(() => void commit().catch((err: Error) => opts.onError?.(err)), CLOSE_FALLBACK_MS);
  pendingCloses.set(key, mine);
  return { undo, commit };
}

/** Reopen board: back in Boards at once, and back with the closed ones if the server says no. */
export async function reopenBoard(boardId: string): Promise<void> {
  const board = state.closedBoards?.[boardId];
  if (state.closingBoards[boardId]) return;
  const open = board ? { ...board, closedAt: null } : undefined;
  if (open) set((s) => ({ boards: { ...s.boards, [boardId]: open }, closedBoards: s.closedBoards ? omit(s.closedBoards, boardId) : null }));
  try {
    await api('POST', `/api/boards/${encodeURIComponent(boardId)}/reopen`);
  } catch (err) {
    if (board && state.boards[boardId] === open) set((s) => ({ boards: omit(s.boards, boardId), closedBoards: { ...(s.closedBoards ?? {}), [boardId]: board } }));
    throw err;
  }
}

/** Decode a base64 string into a Blob without blowing the call stack on large videos. */
export function base64Blob(base64: string, mime: string): Blob {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/**
 * An image or video from the web as a Blob: through the Mac app (sites rarely let a page read
 * their media), else a plain fetch, which works for sites that allow it.
 */
export async function fetchWebMediaBlob(url: string): Promise<{ blob: Blob; name: string; mime: string }> {
  if (window.crewHost?.fetchMedia) {
    const got = await window.crewHost.fetchMedia(url);
    const mime = normalizeMediaMime(got.mime, got.name);
    return { blob: base64Blob(got.data, mime), name: got.name, mime };
  }
  const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  const rawName = new URL(url).pathname.split('/').pop() || 'media';
  let name = rawName;
  try {
    name = decodeURIComponent(rawName);
  } catch {}
  const mime = normalizeMediaMime(blob.type, name);
  return { blob, name, mime };
}

/**
 * An image or video from the web as an upload: through the Mac app (sites rarely let a page read
 * their media), else a plain fetch, which works for sites that allow it.
 */
export async function fetchWebMedia(url: string): Promise<AttachmentUpload> {
  if (window.crewHost?.fetchMedia) return window.crewHost.fetchMedia(url);
  const { blob, name, mime } = await fetchWebMediaBlob(url);
  return { name, mime, data: await blobBase64(blob) };
}

/** A blob's bytes as base64 (no data: prefix). */
export async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ---------------------------------------------------------------------------
// Direct messages (team server): plain chats between people. No agent is in them.

const DM_PAGE = 200;
/** Socket messages for DMs whose history was not loaded yet. */
const dmEarly = new Map<string, DmMessage[]>();

/** Two lists of a DM's messages as one, each message once, in the order they were sent. */
function mergeMessages(a: DmMessage[], b: DmMessage[]): DmMessage[] {
  const byId = new Map<number, DmMessage>();
  for (const m of [...a, ...b]) byId.set(m.id, m);
  return [...byId.values()].sort((x, y) => x.id - y.id);
}

/** Of two copies of a DM, the more recent one (a late answer never undoes a newer message). */
function newerDm(a: Dm | undefined, b: Dm): Dm {
  return a && a.updatedAt > b.updatedAt ? a : b;
}

export async function loadDm(dmId: string): Promise<void> {
  try {
    const list = await api<DmMessage[]>('GET', `/api/dms/${encodeURIComponent(dmId)}/messages`);
    const early = dmEarly.get(dmId) ?? [];
    dmEarly.delete(dmId);
    set((s) => {
      const { [dmId]: _gone, ...loadErrors } = s.loadErrors;
      return {
        loadErrors,
        // What the socket delivered before or while this loaded stays.
        dmMessages: { ...s.dmMessages, [dmId]: mergeMessages(mergeMessages(s.dmMessages[dmId] ?? [], early), list) },
        dmHasMore: { ...s.dmHasMore, [dmId]: list.length >= DM_PAGE },
      };
    });
  } catch (err) {
    set((s) => ({ loadErrors: { ...s.loadErrors, [dmId]: (err as Error).message } }));
  }
}

/** The page of messages before the oldest one loaded. */
export async function loadOlderDm(dmId: string): Promise<void> {
  const first = state.dmMessages[dmId]?.[0];
  if (!first) return;
  const older = await api<DmMessage[]>('GET', `/api/dms/${encodeURIComponent(dmId)}/messages?before=${first.id}`);
  set((s) => ({
    dmMessages: { ...s.dmMessages, [dmId]: mergeMessages(older, s.dmMessages[dmId] ?? []) },
    dmHasMore: { ...s.dmHasMore, [dmId]: older.length >= DM_PAGE },
  }));
}

/** Puts a sent message in place right away; the socket's copy of it is then skipped. */
function gotDm(r: { dm: Dm; message: DmMessage }): void {
  set((s) => {
    const list = s.dmMessages[r.dm.id];
    return {
      dms: { ...s.dms, [r.dm.id]: newerDm(s.dms[r.dm.id], r.dm) },
      dmMessages: list ? { ...s.dmMessages, [r.dm.id]: mergeMessages(list, [r.message]) } : s.dmMessages,
    };
  });
}

/** `clientId`: one per message written; sending it again (after a lost answer) posts it once. */
export async function sendDm(dmId: string, text: string, files: File[] | undefined, clientId: string): Promise<void> {
  gotDm(await api('POST', `/api/dms/${encodeURIComponent(dmId)}/messages`, { text, attachments: await toUploads(files), clientId }));
}

/** New message: sends to these people, in their DM (made on the first message), and opens it. */
export async function sendDmTo(emails: string[], text: string, files: File[] | undefined, clientId: string): Promise<void> {
  const r = await api<{ dm: Dm; message: DmMessage }>('POST', '/api/dms', { with: emails, text, attachments: await toUploads(files), clientId });
  if (!state.dmMessages[r.dm.id]) await loadDm(r.dm.id);
  gotDm(r);
  if (state.view.name === 'message') navigate({ name: 'dm', dmId: r.dm.id });
}

/** The DM I already have with exactly these people (me added), if any. */
export function dmWith(emails: string[], dms: Record<string, Dm> = state.dms, me: string | null = state.me): Dm | undefined {
  const key = [...new Set([...emails, ...(me ? [me] : [])].map((e) => e.toLowerCase()))].sort().join(',');
  return Object.values(dms).find((d) => [...d.people].map((e) => e.toLowerCase()).sort().join(',') === key);
}

/** A DM's name for whoever looks at it: the other people in it. */
export function dmName(dm: Dm, me: string | null = state.me, people: Person[] = state.people): string {
  const others = dm.people.filter((p) => !sameEmail(p, me));
  return others.length ? others.map((e) => personName(e, people)).join(', ') : personName(me ?? '', people);
}

/** Unread: the last message is someone else's and came after I last looked. */
export function dmUnread(dm: Dm, seen: Record<string, number> = state.dmSeen, me: string | null = state.me): boolean {
  return Boolean(dm.last && !sameEmail(dm.last.by, me) && dm.last.ts > (seen[dm.id] ?? 0));
}

/** A DM was looked at: its unread dot goes. Counted in the server's time, as the messages are. */
export function markDmSeen(dmId: string): void {
  const at = state.dms[dmId]?.updatedAt ?? 0;
  if ((state.dmSeen[dmId] ?? 0) >= at) return;
  const dmSeen = { ...state.dmSeen, [dmId]: at };
  set({ dmSeen });
  try {
    localStorage.setItem(DM_SEEN_KEY, JSON.stringify(dmSeen));
  } catch {
    /* storage unavailable: unread lasts for this session */
  }
}

/**
 * Unread: a thread of mine whose agents finished (idle again) after I last looked at it, or where
 * something else happened since (someone wrote in it). Bold with a dot in the sidebar, on the badge.
 * Not while it is running (the spinner says so) or waits on me (Needs you says so).
 */
export function threadUnread(t: Thread, seen: ThreadSeen = state.threadSeen, me: string | null = state.me): boolean {
  if (seen.since < 0 || t.boardId || t.archived || t.status !== 'idle' || !isMine(t, me)) return false;
  return t.updatedAt > Math.max(seen.since, seen.at[t.id] ?? 0);
}

/** A thread was looked at: its unread dot goes. Counted in the server's time, as updatedAt is. */
export function markThreadSeen(threadId: string): void {
  const t = state.threads[threadId] ?? state.done[threadId] ?? state.details[threadId]?.thread;
  if (!t || state.threadSeen.since < 0) return;
  const seen = state.threadSeen;
  if ((seen.at[threadId] ?? 0) >= t.updatedAt) return;
  const at = { ...seen.at, [threadId]: t.updatedAt };
  // Kept short: past a few hundred, the threads not open any more go (a done thread does not show as unread).
  const ids = Object.keys(at);
  if (ids.length > 300) for (const id of ids) if (id !== threadId && !state.threads[id]) delete at[id];
  set({ threadSeen: saveThreadSeen({ ...seen, at }) });
}

/** Tells the conductor which thread or DM I have open (none while the app is in the background). Team server only. */
function sendPresence(typing = false): void {
  if (!state.me || !ws || ws.readyState !== WebSocket.OPEN) return;
  const v = state.view;
  const open = v.name === 'thread' ? v.threadId : v.name === 'dm' ? v.dmId : v.name === 'message' ? previewDm : null;
  const threadId = document.visibilityState === 'visible' ? open : null;
  ws.send(JSON.stringify({ kind: 'presence', threadId, ...(typing ? { typing: true } : {}) } satisfies ClientMessage));
}
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => sendPresence());

let previewDm: string | null = null;
/** New message shows a DM I already have with the people picked: typing there counts in it. */
export function setPreviewDm(dmId: string | null): void {
  if (previewDm === dmId) return;
  previewDm = dmId;
  sendPresence();
}
/** The DM New message shows now (the people picked there), if any. */
export function shownPreviewDm(): string | null {
  return state.view.name === 'message' ? previewDm : null;
}

let lastTyping = 0;
/** I am typing in the open thread: said at most every 2 seconds; it stops on its own. */
export function sendTyping(): void {
  if (Date.now() - lastTyping < 2000) return;
  lastTyping = Date.now();
  sendPresence(true);
}

/** Follow a thread: it shows in your threads. */
export async function followThread(threadId: string): Promise<void> {
  const { thread } = await api<{ thread: Thread }>('POST', `/api/threads/${threadId}/follow`);
  // Also from the answer: the socket update may have come before a state refresh that undid it.
  onMessage({ kind: 'thread', thread });
}

/** Leave a thread: it goes out of your threads (even one you started) until you write in it or join again. */
export async function leaveThread(threadId: string): Promise<void> {
  const { thread } = await api<{ thread: Thread }>('POST', `/api/threads/${threadId}/leave`);
  onMessage({ kind: 'thread', thread });
}

/** Go ahead: the agent stops waiting for the people it held off for. */
export async function releaseThread(threadId: string): Promise<void> {
  await api('POST', `/api/threads/${threadId}/release`);
}

/**
 * The people (by email) a message tags: "@Juliette" for each colleague, not yourself.
 * Longest names first, and each "@…" counts once: "@Paul Veen" is Paul Veen, never
 * also a "Paul". A name that two people share tags nobody.
 */
export function mentionedPeople(text: string, people: Person[] = state.people, me: string | null = state.me): string[] {
  const out: string[] = [];
  const byName = new Map<string, Person[]>();
  for (const p of people) {
    if (sameEmail(p.email, me)) continue;
    const key = p.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), p]);
  }
  let rest = text;
  for (const name of [...byName.keys()].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(^|[^\\w@])@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'gi');
    if (!re.test(rest)) continue;
    const who = byName.get(name)!;
    if (who.length === 1) out.push(who[0]!.email);
    // Used up, so a shorter name cannot match inside it.
    rest = rest.replace(re, '$1');
  }
  return out;
}

/** The colleague a message starts with ("@Paul Veen, …"), if any. */
export function leadingPerson(text: string, people: Person[] = state.people, me: string | null = state.me): Person | undefined {
  const lower = text.toLowerCase();
  return people
    .filter((p) => !sameEmail(p.email, me))
    .sort((a, b) => b.name.length - a.name.length)
    .find((p) => lower.startsWith('@' + p.name.toLowerCase()) && !/[\w-]/.test(lower.charAt(p.name.length + 1)));
}

/** Whether a waiting item is for whoever is signed in: tags are only for the person tagged. */
export function forMe(item: InboxItem, me: string | null = state.me): boolean {
  return item.kind !== 'mention' || !me || sameEmail(item.for, me);
}

/**
 * What waits on me, newest first, by thread: the sidebar's "Needs you", the Dock badge and the
 * notifications. A closed thread still counts. On a team server a thread we know nothing about yet
 * waits until it is loaded (it may be someone else's); a tag is always for me.
 */
export function waitingByThread(
  s: Pick<AppState, 'inbox' | 'threads' | 'done' | 'me'> & { details: Record<string, Pick<ThreadData, 'thread'>>; closing?: AppState['closing'] },
): { waiting: Array<{ threadId: string; items: InboxItem[] }>; unknown: string[] } {
  const byThread = new Map<string, InboxItem[]>();
  const unknown = new Set<string>();
  for (const i of Object.values(s.inbox)) {
    if (!forMe(i, s.me) || s.closing?.[i.threadId]) continue;
    const t = s.threads[i.threadId] ?? s.done[i.threadId] ?? s.details[i.threadId]?.thread;
    if (!t) unknown.add(i.threadId);
    if (t ? !isMine(t, s.me) : s.me && i.kind !== 'mention') continue;
    byThread.set(i.threadId, [...(byThread.get(i.threadId) ?? []), i]);
  }
  const waiting = [...byThread.entries()]
    .map(([threadId, items]) => ({ threadId, items: items.sort((a, b) => b.createdAt - a.createdAt) }))
    .sort((a, b) => b.items[0]!.createdAt - a.items[0]!.createdAt);
  return { waiting, unknown: [...unknown] };
}

/** One line for something that waits on me: "Developer: Open a pull request", "Juliette tagged you". */
export function waitingLine(item: InboxItem, roles: Record<string, string>, by: string): string {
  const who = roles[item.role] ?? (item.role ? item.role.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : '');
  switch (item.kind) {
    case 'approval':
      return who ? `${who}: ${item.title}` : item.title;
    case 'pull_request':
      return `Pull request to review: ${item.title}`;
    case 'mention':
      return by ? `${by} tagged you` : 'You were tagged';
    case 'interrupted':
      return who ? `${who} was interrupted` : 'Interrupted';
    case 'error':
      return who ? `${who} failed` : 'Failed';
    default:
      return who ? `${who} asks: ${item.title}` : item.title;
  }
}

/** Change a queued message before the agent has it. */
export async function editQueuedMessage(messageId: number, text: string): Promise<void> {
  await api('POST', `/api/messages/${messageId}/edit`, { text });
}

/** Take back a queued message before the agent has it. */
export async function removeQueuedMessage(messageId: number): Promise<void> {
  await api('POST', `/api/messages/${messageId}/remove`);
}

export async function resumeThread(threadId: string): Promise<void> {
  await api('POST', `/api/threads/${threadId}/resume`);
}

export async function resumeSession(sessionId: string): Promise<void> {
  await api('POST', `/api/sessions/${sessionId}/resume`);
}

export async function stopSession(sessionId: string): Promise<void> {
  await api('POST', `/api/sessions/${sessionId}/stop`);
}

/** Shares the thread read-only, or updates the link's snapshot to the thread as it is now. */
export async function shareThread(threadId: string): Promise<ThreadShare> {
  const { share } = await api<{ share: ThreadShare }>('POST', `/api/threads/${threadId}/share`);
  set((s) => ({ shares: { ...s.shares, [threadId]: share } }));
  return share;
}

/** A doc's share link (every version of the doc shares one), or null when it is not shared. Not cached. */
export async function loadDocShare(docId: string): Promise<DocShare | null> {
  return (await api<{ share: DocShare | null }>('GET', `/api/docs/${encodeURIComponent(docId)}/share`)).share;
}

/** Shares this version of a doc read-only, or points the doc's link at it. */
export async function shareDoc(docId: string): Promise<DocShare> {
  return (await api<{ share: DocShare }>('POST', `/api/docs/${encodeURIComponent(docId)}/share`)).share;
}

/** Stops sharing the doc: its link stops working. */
export async function unshareDoc(docId: string): Promise<void> {
  await api('POST', `/api/docs/${encodeURIComponent(docId)}/unshare`);
}

/** Stops sharing: the link stops working. */
export async function unshareThread(threadId: string): Promise<void> {
  await api('POST', `/api/threads/${threadId}/unshare`);
  set((s) => ({ shares: { ...s.shares, [threadId]: null } }));
}

/** Rename a thread; the new title arrives with the thread update. */
export async function renameThread(threadId: string, title: string): Promise<void> {
  await api('POST', `/api/threads/${threadId}/title`, { title });
}

/** Messages that contain `q`, in threads and in my DMs (⌘K). Empty on a conductor without search. */
export async function searchMessages(q: string): Promise<SearchHit[]> {
  try {
    return (await api<{ hits: SearchHit[] }>('GET', `/api/search?q=${encodeURIComponent(q)}`)).hits ?? [];
  } catch {
    return [];
  }
}

export async function archiveThread(threadId: string): Promise<void> {
  await api('POST', `/api/threads/${threadId}/archive`);
  if (state.view.name === 'thread' && state.view.threadId === threadId) navigate({ name: 'new' });
}

/** How long Undo is offered after closing a thread, before the close goes to the server. */
export const CLOSE_UNDO_MS = 6000;
/** The close goes anyway after this, should nothing send it sooner (the toast pauses while hovered). */
const CLOSE_FALLBACK_MS = 60_000;
/** A close waiting for its Undo moment, one per thread. */
interface PendingClose {
  timer: number;
  /** Runs once the close is sent (any way), so the Undo offer can go. */
  onSent?: () => void;
  /** Where the close goes: Mark done for a thread, Close board for a board. */
  path: string;
}
const pendingCloses = new Map<string, PendingClose>();

/**
 * Close a thread, with a moment to take it back: it leaves the list at once, and the close (which
 * stops its agents and clears what waits) is sent when the moment is over. `undo` brings it back
 * until then; once the close is sent, `onSent` runs and `undo` does nothing.
 */
export function closeThread(
  threadId: string,
  opts: { onError?: (err: Error) => void; onSent?: () => void } = {},
): { undo: () => void; commit: () => Promise<void> } {
  const thread = state.threads[threadId];
  const path = `/api/threads/${threadId}/archive`;
  // A close of this thread still waiting (closed, reopened, closed again): this one replaces it.
  const earlier = pendingCloses.get(threadId);
  if (earlier) {
    // Out of the queue first: dismissing its toast then cannot send it.
    pendingCloses.delete(threadId);
    window.clearTimeout(earlier.timer);
    earlier.onSent?.();
  }
  // Where Mark done from inside it lands: the thread under it in the sidebar as you see it (Needs you
  // first, held order and all), else the one above; your top thread when it was not in your list.
  // A board's thread: its board shows the empty composer instead; anywhere else, on to the next thread.
  const next = thread?.boardId ? undefined : nextThreadAfter(threadId);
  set((s) => {
    const threads = { ...s.threads };
    const done = { ...s.done };
    if (thread) {
      delete threads[threadId];
      done[threadId] = { ...thread, archived: true };
    }
    return { threads, done, closing: { ...s.closing, [threadId]: true } };
  });
  // Marked done from inside it: on to the next thread in your list, as in a mail inbox; New thread when
  // it was the last one. Undo brings you back, if you are still there.
  const leftView = state.view.name === 'thread' && state.view.threadId === threadId ? state.view : null;
  if (leftView) {
    // One that waits on you opens on its chat, where the question is (as its Needs you row does).
    const waits = next && Object.values(state.inbox).some((i) => i.threadId === next && forMe(i, state.me));
    // A board's thread marked done in full view: back to its board.
    navigate(thread?.boardId ? { name: 'board', boardId: thread.boardId } : next ? { name: 'thread', threadId: next } : { name: 'new' });
    if (waits) togglePreview(false);
  }
  const landed = leftView ? state.view : null;

  const mine: PendingClose = { timer: 0, onSent: opts.onSent, path };
  /** This close is still the one waiting: takes it out of the queue. False when it is not. */
  const take = () => {
    if (pendingCloses.get(threadId) !== mine) return false;
    window.clearTimeout(mine.timer);
    pendingCloses.delete(threadId);
    set((s) => ({ closing: omit(s.closing, threadId) }));
    return true;
  };
  const commit = async () => {
    if (!take()) return;
    mine.onSent?.();
    const sending = api('POST', path);
    sendingCloses.set(threadId, sending);
    try {
      await sending;
    } catch (err) {
      // Not closed after all: back in the list.
      if (thread) set((s) => ({ threads: { ...s.threads, [threadId]: thread }, done: omit(s.done, threadId) }));
      throw err;
    } finally {
      if (sendingCloses.get(threadId) === sending) sendingCloses.delete(threadId);
    }
  };
  const undo = () => {
    if (!take()) return;
    const now = state.done[threadId] ?? thread;
    if (now) set((s) => ({ threads: { ...s.threads, [threadId]: { ...now, archived: false } }, done: omit(s.done, threadId) }));
    // Still where it landed (clicking that same row again counts): back to the closed thread.
    if (leftView && sameView(state.view, landed)) navigate(leftView);
  };
  mine.timer = window.setTimeout(() => void commit().catch((err: Error) => opts.onError?.(err)), CLOSE_FALLBACK_MS);
  pendingCloses.set(threadId, mine);
  return { undo, commit };
}

function sameView(a: View | null, b: View | null): boolean {
  return !!a && !!b && hashOf(a) === hashOf(b);
}

/** The open thread after `threadId` in the sidebar's list as shown, else the one before; the top one when it is not listed. */
function nextThreadAfter(threadId: string): string | undefined {
  const usable = (id: string) => id !== threadId && Boolean(state.threads[id]) && !state.closing[id];
  // The rows as shown, then your open threads not shown (a folded group, the sidebar not rendered), newest first.
  const shown = [...document.querySelectorAll<HTMLElement>('.sidebar-panel [data-thread-id]')].map((el) => el.dataset.threadId!);
  const rest = Object.values(state.threads)
    .filter((t) => isMine(t, state.me))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((t) => t.id);
  const order = [...new Set([...shown, ...rest])];
  const at = order.indexOf(threadId);
  if (at < 0) return order.find(usable);
  return order.slice(at + 1).find(usable) ?? order.slice(0, at).reverse().find(usable);
}

/** Closes sent and not answered yet: a Reopen waits for its thread's, so the close cannot land after it. */
const sendingCloses = new Map<string, Promise<unknown>>();

/** Take a done thread back: it rejoins the list at once, and goes back to Done if the server says no. */
export async function reopenThread(threadId: string): Promise<void> {
  const thread = state.done[threadId] ?? Object.values(state.boardThreads).flat().find((t) => t.id === threadId) ?? state.details[threadId]?.thread;
  if (!thread || state.closing[threadId]) return;
  const open = { ...thread, archived: false };
  // Reopening is a look at it: what it says now is read (a done thread shows nothing unread).
  readOnReopen.set(threadId, Date.now() + REOPEN_WAIT_MS);
  // Its loaded details too: the header falls back to them for a thread past the Done list.
  const withDetails = (s: AppState, t: Thread) => (s.details[threadId] ? { details: { ...s.details, [threadId]: { ...s.details[threadId], thread: t } } } : {});
  set((s) => ({ threads: { ...s.threads, [threadId]: open }, done: omit(s.done, threadId), ...withDetails(s, open) }));
  try {
    await sendingCloses.get(threadId)?.catch(() => undefined);
    await api('POST', `/api/threads/${threadId}/reopen`);
  } catch (err) {
    readOnReopen.delete(threadId);
    // Back to Done, unless the server has since said it is open (or anything newer).
    if (state.threads[threadId] === open) set((s) => ({ threads: omit(s.threads, threadId), done: { ...s.done, [threadId]: thread }, ...withDetails(s, thread) }));
    throw err;
  }
}

/**
 * Closes still waiting are sent when the page goes (keepalive outlives it). They count as sent:
 * a page restored from the back/forward cache must not offer Undo for a close the server has.
 */
window.addEventListener('pagehide', () => {
  if (!conn || !pendingCloses.size) return;
  // Out of the queue first: dismissing a toast then cannot send the same close a second time.
  const closes = [...pendingCloses];
  pendingCloses.clear();
  for (const [, close] of closes) {
    window.clearTimeout(close.timer);
    close.onSent?.();
    void fetch(`${conn.url}${close.path}`, {
      method: 'POST',
      keepalive: true,
      headers: { ...(conn.token && { authorization: `Bearer ${conn.token}` }), 'content-type': 'application/json' },
    }).catch(() => undefined);
  }
  set({ closing: {}, closingBoards: {} });
});

function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

export async function resolveInbox(id: string): Promise<void> {
  await api('POST', `/api/inbox/${id}/resolve`);
}

/** Merge a Developer's pull request on GitHub; the thread then no longer waits on you for it. */
export async function mergePullRequest(id: string): Promise<void> {
  await api('POST', `/api/inbox/${id}/merge`);
}

/** `always`: also allow this agent's tool ('tool') or every tool ('all') for the rest of the thread. */
export async function decideApproval(id: string, approved: boolean, always?: 'tool' | 'all'): Promise<void> {
  const action = !approved ? 'deny' : always === 'tool' ? 'allow' : always === 'all' ? 'allow-all' : 'approve';
  await api('POST', `/api/inbox/${id}/${action}`);
}

export function selectPreview(threadId: string, previewId: string): void {
  set((s) => {
    const closed = { ...(s.closedPreviews[threadId] ?? {}) };
    delete closed[previewId];
    return { preview: { ...s.preview, [threadId]: previewId }, previewOpen: true, closedPreviews: { ...s.closedPreviews, [threadId]: closed } };
  });
}

/** Removes and Undos run one after another, so an Undo still sending can't override a newer Remove. */
let archiveQueue: Promise<unknown> = Promise.resolve();
function queued<T>(job: () => Promise<T>): Promise<T> {
  const run = archiveQueue.then(job, job);
  archiveQueue = run.catch(() => undefined);
  return run;
}

/** A doc's own archive state, as the server last told us (state.docs follows its updates). */
const archivedNow = (id: string) => Boolean(state.docs?.[id]?.archivedAt);

/**
 * Takes a thread's docs off the Docs page: the conductor archives every version still on it in one
 * transaction. Returns what Undo needs. Only the page changes: the docs stay in their thread, in
 * search, and readable by agents. Shown at once. If the reply is lost, the list is loaded again: when
 * the archive landed all the same, that is a success; otherwise the card comes back.
 */
export function removeDocThread(doc: DocSummary): Promise<{ threadId: string; at: number; ids: string[] }> {
  return queued(async () => {
    const ids = Object.values(state.docs ?? {})
      .filter((d) => d.threadId === doc.threadId && !d.archivedAt)
      .map((d) => d.id);
    const before = state.docs;
    const at = Date.now();
    patchArchived(ids, at);
    try {
      const saved = await api<DocSummary>('POST', `/api/docs/${encodeURIComponent(doc.id)}/archive`, { archived: true, thread: true });
      set((s) => (s.docs ? { docs: { ...s.docs, [saved.id]: saved } } : {}));
      return { threadId: doc.threadId, at: saved.archivedAt ?? at, ids };
    } catch (err) {
      const reloaded = await loadDocs().then(
        () => true,
        () => false,
      );
      if (reloaded && archivedNow(doc.id)) return { threadId: doc.threadId, at: state.docs![doc.id]!.archivedAt!, ids };
      if (!reloaded && before) patchFrom(before, ids);
      throw err;
    }
  });
}

/**
 * Undo for removeDocThread: the versions it took are back, including any the server archived that
 * this Mac had not heard of yet (they carry the same archive time). Each version is its own call; one
 * that fails doesn't stop the rest, and only the ones that failed go back to archived.
 */
export function restoreDocs(removed: { threadId: string; at: number; ids: string[] }): Promise<void> {
  return queued(async () => {
    const ids = new Set(removed.ids);
    for (const d of Object.values(state.docs ?? {})) if (d.threadId === removed.threadId && d.archivedAt === removed.at) ids.add(d.id);
    const before = state.docs;
    patchArchived([...ids], null);
    const failed: string[] = [];
    let error: Error | null = null;
    for (const id of ids) {
      try {
        const saved = await api<DocSummary>('POST', `/api/docs/${encodeURIComponent(id)}/archive`, { archived: false });
        set((s) => (s.docs ? { docs: { ...s.docs, [saved.id]: saved } } : {}));
      } catch (err) {
        failed.push(id);
        error = err as Error;
      }
    }
    if (!error) return;
    const reloaded = await loadDocs().then(
      () => true,
      () => false,
    );
    if (!reloaded && before) patchFrom(before, failed);
    if (!reloaded || failed.some(archivedNow)) throw error;
  });
}

function patchArchived(ids: string[], at: number | null): void {
  set((s) => (s.docs ? { docs: { ...s.docs, ...Object.fromEntries(ids.filter((k) => s.docs![k]).map((k) => [k, { ...s.docs![k]!, archivedAt: at }])) } } : {}));
}
function patchFrom(before: Record<string, DocSummary>, ids: string[]): void {
  set((s) => (s.docs ? { docs: { ...s.docs, ...Object.fromEntries(ids.filter((k) => before[k]).map((k) => [k, before[k]!])) } } : {}));
}

/** Opens a doc as a page in the thread it came from (from search, or the Team page). */
export async function openDoc(doc: Pick<DocSummary, 'id' | 'threadId'>, alsoSeen: string[] = []): Promise<void> {
  navigate({ name: 'thread', threadId: doc.threadId });
  // This doc, not the one the thread was left on: nothing of that one shows (or carries over) meanwhile.
  set({ previewOpen: false, chatBeside: false, activeDoc: { id: doc.id, threadId: doc.threadId } });
  if (!state.details[doc.threadId]) await loadThread(doc.threadId);
  // Read once its thread is here and still on screen; a thread that could not be loaded, or one left
  // while it loaded, leaves the doc new.
  if (state.details[doc.threadId] && state.view.name === 'thread' && state.view.threadId === doc.threadId) markDocsSeen([doc.id, ...alsoSeen]);
  const shown = state.details[doc.threadId]?.events.find((e) => e.type === 'preview' && e.artifactId === doc.id);
  // Still on that thread: someone who moved on meanwhile keeps what they opened.
  if (shown?.type === 'preview' && state.view.name === 'thread' && state.view.threadId === doc.threadId) selectPreview(doc.threadId, shown.previewId);
}

/** Where the owner is: the route, and which doc (if any) is open in it. */
function place(): string {
  return JSON.stringify([state.view, state.previewOpen, state.view.name === 'thread' ? state.preview[state.view.threadId] : null]);
}

/**
 * An old link to the Docs screen (#docs/<id>): the doc now opens in its thread. `since`: where the
 * owner was when the link came in; if they went anywhere else before it loaded, they stay there.
 */
export async function openLinkedDoc(hash = location.hash, since = place()): Promise<void> {
  const [name, id] = hash.replace(/^#\/?/, '').split('/');
  if (name !== 'docs' || !id) return;
  try {
    const doc = await loadDoc(decodeURIComponent(id));
    if (place() !== since) return;
    await openDoc(doc);
  } catch {
    /* the doc is gone, or the link is malformed: stay on New thread */
  }
}

export function openAsPreview(threadId: string, doc: PreviewDoc): void {
  set((s) => {
    const list = (s.extraPreviews[threadId] ?? []).filter((d) => d.id !== doc.id);
    // Opened again after its tab was closed: it is back.
    const closed = { ...(s.closedPreviews[threadId] ?? {}) };
    delete closed[doc.id];
    return {
      extraPreviews: { ...s.extraPreviews, [threadId]: [...list, doc] },
      closedPreviews: { ...s.closedPreviews, [threadId]: closed },
      preview: { ...s.preview, [threadId]: doc.id },
      previewOpen: true,
    };
  });
}

let tabCount = 0;
/** A browser tab's id: unique also for two tabs opened in the same millisecond. */
function newTabId(): string {
  return `web-${Date.now()}-${++tabCount}`;
}

/** Opens a web link in a browser tab of the open thread's preview panel, or in the system browser. */
export function openUrl(url: string): void {
  const view = state.view;
  // The browser tab in the preview is Electron's <webview>; the web app opens a real tab.
  if (view.name !== 'thread' || !window.crewHost) {
    openExternal(url);
    return;
  }
  let title = url;
  try {
    title = new URL(url).hostname.replace(/^www\./, '');
  } catch {}
  openAsPreview(view.threadId, { id: newTabId(), title, format: 'web', content: url, from: '', ts: Date.now() });
}

/** A web link clicked in a thread: asks where it opens. Outside a thread there is no browser tab. */
export function askOpenUrl(url: string): void {
  if (state.view.name !== 'thread') openExternal(url);
  else set({ askUrl: { url, threadId: state.view.threadId } });
}

/** The answer to the link prompt (null: not opened). LinkPrompt saves "Always" itself. */
export function answerAskUrl(target: 'crew' | 'browser' | null): void {
  const ask = state.askUrl;
  set({ askUrl: null });
  if (!ask || !target) return;
  if (target === 'browser') openExternal(ask.url);
  else openUrl(ask.url);
}

/** A browser tab moved to another page or got its title; keeps its place in the tab order. */
export function updateWebPreview(threadId: string, id: string, patch: { title?: string; content?: string; icon?: string }): void {
  set((s) => ({
    extraPreviews: {
      ...s.extraPreviews,
      [threadId]: (s.extraPreviews[threadId] ?? []).map((d) => (d.id === id ? { ...d, ...patch } : d)),
    },
  }));
}

/** An empty browser tab, its address field waiting for a URL or a search. */
export function openBlankTab(threadId: string): void {
  openAsPreview(threadId, { id: newTabId(), title: 'New tab', format: 'web', content: '', from: '', ts: Date.now() });
}

/** ⌘T: a new browser tab in the thread on screen (the Mac app only: the web app has no browser tab). */
export function newTabHere(): void {
  if (!window.crewHost) return;
  if (state.view.name === 'thread') openBlankTab(state.view.threadId);
}

/**
 * Closes a tab of the doc page. A browser tab is gone for good; a doc from the thread comes back
 * when it is opened again from the chat. `shown`: it was on screen, and `next` is shown instead;
 * with no tab left the chat comes back.
 */
export function closePreview(threadId: string, id: string, shown: boolean, next?: string): void {
  // The lead's chat may have been left on this tab (closed now from a specialist's): it reopens on the neighbour.
  const kept = docPlaces[threadId];
  if (kept?.doc === id) saveDocPlace(threadId, next ? { ...kept, doc: next } : undefined);
  set((s) => {
    const web = (s.extraPreviews[threadId] ?? []).some((d) => d.id === id && d.format === 'web');
    return {
      ...(web
        ? { extraPreviews: { ...s.extraPreviews, [threadId]: (s.extraPreviews[threadId] ?? []).filter((d) => d.id !== id) } }
        : { closedPreviews: { ...s.closedPreviews, [threadId]: { ...(s.closedPreviews[threadId] ?? {}), [id]: true as const } } }),
      ...(shown ? { preview: { ...s.preview, [threadId]: next } } : {}),
      ...(shown && !next ? { previewOpen: false, chatBeside: false, activeDoc: null } : {}),
    };
  });
}

/**
 * ⌘W: closes the doc or browser tab open in the thread on screen, as a browser closes a tab. The
 * next tab shows, or the chat when it was the last. False when none is open (the window closes).
 */
export function closeOpenTab(): boolean {
  const view = state.view;
  if (view.name !== 'thread' || !state.previewOpen) return false;
  const threadId = view.threadId;
  // The same tabs, in the same order, as usePreviewDocs(threadId, true).
  const closed = state.closedPreviews[threadId] ?? {};
  const fromEvents = (state.details[threadId]?.events ?? []).flatMap((e) => (e.type === 'preview' ? [{ id: e.previewId, ts: e.ts }] : []));
  const open = [...fromEvents, ...(state.extraPreviews[threadId] ?? [])].filter((d) => !closed[d.id]).sort((a, b) => a.ts - b.ts).map((d) => d.id);
  if (open.length === 0) return false;
  const selected = state.preview[threadId];
  const id = selected && open.includes(selected) ? selected : open[open.length - 1];
  const at = open.indexOf(id);
  const rest = open.filter((x) => x !== id);
  const next = rest[Math.min(at, rest.length - 1)];
  closePreview(threadId, id, true, next);
  return true;
}

/** Opens the share dialog of a thread, or closes it (null). */
export function openShareDialog(threadId: string | null): void {
  set({ shareDialog: threadId });
}

/** The selected doc is gone: back to the chat, and the next open takes the newest doc. */
export function forgetPreview(threadId: string): void {
  set((s) => ({ previewOpen: false, chatBeside: false, activeDoc: null, preview: { ...s.preview, [threadId]: undefined } }));
}

export function togglePreview(open?: boolean): void {
  set((s) => {
    const previewOpen = open ?? !s.previewOpen;
    return { previewOpen, ...(previewOpen ? {} : { chatBeside: false, activeDoc: null }) };
  });
}

export function setChatBeside(chatBeside: boolean): void {
  set({ chatBeside });
}

// Keeps the thread on screen's place: which doc is open in it, if any, and the chat beside it.
let lastPlaceState: { view: View; previewOpen: boolean; chatBeside: boolean; preview: Record<string, string | undefined> } | null = null;
subscribe(() => {
  if (
    lastPlaceState &&
    lastPlaceState.view === state.view &&
    lastPlaceState.previewOpen === state.previewOpen &&
    lastPlaceState.chatBeside === state.chatBeside &&
    lastPlaceState.preview === state.preview
  ) {
    return;
  }
  lastPlaceState = { view: state.view, previewOpen: state.previewOpen, chatBeside: state.chatBeside, preview: state.preview };
  const id = leadThreadOf(state.view);
  if (!id) return;
  // The lead's chat by its session id, known only once the thread is: restore it now, then save from there.
  if (placedRoute !== hashOf(state.view)) return set(placeFor(state.view, state.preview));
  const doc = state.preview[id];
  const want: DocPlace | undefined = state.previewOpen && doc ? { doc, chat: state.chatBeside } : undefined;
  const had = docPlaces[id];
  if (had?.doc === want?.doc && had?.chat === want?.chat) return;
  saveDocPlace(id, want);
});

export function roleOf(name: string): RoleSummary | undefined {
  return state.roles.find((r) => r.name === name);
}

// ---------------------------------------------------------------------------
// Connections (engine sign-ins, Shopify, browser)

export async function loadConnections(refresh = false): Promise<void> {
  try {
    const connections = await api<ConnectionStatus[]>('GET', `/api/connections${refresh ? '?refresh=1' : ''}`);
    set((s) => {
      // A sign-in is done once its connection reports connected.
      const signingIn = { ...s.signingIn };
      for (const c of connections) if (c.status === 'connected') delete signingIn[c.id];
      return { connections, signingIn };
    });
  } catch {
    // Offline: keep what we had; the next connect loads it again.
  }
}

let signInPoll: number | undefined;
const SIGN_IN_WAIT_MS = 5 * 60_000;
/** When each open sign-in stops being waited on. */
const signInDeadline = new Map<string, number>();

function stopWaiting(ids: string[]): void {
  for (const id of ids) signInDeadline.delete(id);
  set((s) => {
    const signingIn = { ...s.signingIn };
    for (const id of ids) delete signingIn[id];
    return { signingIn };
  });
}

/** Open the sign-in (or install) in Terminal, then check back until it is connected. */
export async function signInConnection(id: string): Promise<void> {
  set((s) => ({ signingIn: { ...s.signingIn, [id]: true } }));
  signInDeadline.set(id, Date.now() + SIGN_IN_WAIT_MS);
  try {
    const r = await api<ServerLogin | { ok: true }>('POST', `/api/connections/${encodeURIComponent(id)}/sign-in`);
    // On a server the sign-in runs there; follow it in the app.
    if ('id' in r) {
      stopWaiting([id]);
      followServerLogin(r);
      return;
    }
  } catch (err) {
    stopWaiting([id]);
    toast.error({ title: 'Could not start sign-in', description: (err as Error).message });
    return;
  }
  // One poll for all open sign-ins; each has its own deadline.
  if (signInPoll === undefined) {
    signInPoll = window.setInterval(() => {
      const now = Date.now();
      stopWaiting([...signInDeadline].filter(([x, until]) => now > until || !state.signingIn[x]).map(([x]) => x));
      if (!signInDeadline.size) {
        window.clearInterval(signInPoll);
        signInPoll = undefined;
        return;
      }
      void loadConnections(true);
    }, 4000);
  }
}

// ---------------------------------------------------------------------------
// A sign-in running on the server

let loginPoll: number | undefined;
const opened = new Set<string>();
const relayed = new Set<string>();

function followServerLogin(login: ServerLogin): void {
  set({ serverLogin: login, serverLoginError: null });
  window.clearInterval(loginPoll);
  const step = async () => {
    const cur = state.serverLogin;
    if (!cur) return window.clearInterval(loginPoll);
    let next: ServerLogin;
    try {
      next = await api<ServerLogin>('GET', `/api/logins/${encodeURIComponent(cur.id)}`);
    } catch (err) {
      if (state.serverLogin?.id === cur.id) set({ serverLoginError: (err as Error).message });
      return;
    }
    if (state.serverLogin?.id !== cur.id) return;
    // A browser sign-in that returns to 127.0.0.1: catch it here, pass it on.
    if (next.callbackPort && !relayed.has(next.id)) {
      relayed.add(next.id);
      const err = await window.crewHost?.loginRelay?.(next.callbackPort, next.id);
      if (state.serverLogin?.id !== cur.id) return;
      if (err) set({ serverLoginError: err });
    }
    if (next.url && !opened.has(next.id)) {
      opened.add(next.id);
      openExternal(next.url);
    }
    if (state.serverLogin?.id !== cur.id) return;
    set({ serverLogin: next });
    if (next.done) {
      window.clearInterval(loginPoll);
      void loadConnections(true);
    }
  };
  void step();
  loginPoll = window.setInterval(() => void step(), 1500);
}

export async function sendLoginCode(text: string): Promise<void> {
  const cur = state.serverLogin;
  if (!cur) return;
  try {
    await api('POST', `/api/logins/${encodeURIComponent(cur.id)}/input`, { text });
    set({ serverLoginError: null });
  } catch (err) {
    set({ serverLoginError: (err as Error).message });
  }
}

export function closeServerLogin(): void {
  const cur = state.serverLogin;
  window.clearInterval(loginPoll);
  if (cur && !cur.done) void api('POST', `/api/logins/${encodeURIComponent(cur.id)}/cancel`).catch(() => undefined);
  set({ serverLogin: null, serverLoginError: null });
  void loadConnections(true);
}

// Connect immediately when the local conductor finishes booting (no waiting for exponential backoff).
if (typeof window !== 'undefined') {
  window.crewHost?.onConductorReady?.(() => {
    if (state.connection !== 'online' && !state.signedOut) {
      attempts = 0;
      void connect();
    }
  });
}

// Coming back from Terminal or the browser: only re-check connections when on Settings, signing in,
// or a team-used connection is currently broken (and at most once per 15s), instead of spawning 6+ CLIs on every Cmd-Tab.
let lastFocusCheck = 0;
window.addEventListener('focus', () => {
  if (state.connection !== 'online' || state.signedOut) return;
  const needsRefresh =
    state.view.name === 'settings' ||
    Object.keys(state.signingIn).length > 0 ||
    state.connections.some((c) => c.usedBy.length > 0 && c.status !== 'connected');
  if (!needsRefresh) return;
  const now = Date.now();
  if (now - lastFocusCheck < 15_000) return;
  lastFocusCheck = now;
  void loadConnections();
});
