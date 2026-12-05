// Notifications and the badge: what waits on you, or finished, reaches you when you are not looking at it.
//
// A notification for: an approval, a question, a tag, a failed agent (the sidebar's "Needs you"),
// a DM from someone, and a thread of yours whose lead finished a turn. Not for the thread or DM you
// are looking at (Crew in front, it on screen): you see it happen. Anything else notifies, also with
// Crew in front, as you may be busy in another thread. The badge (Dock, or the tab title and the
// home-screen icon on the web) counts the "Needs you" threads, finished threads you have not looked
// at since, and unread DMs.

import type { CrewEvent, InboxItem } from '@crew/protocol';
import { dmName, dmUnread, forMe, getState, isMine, navigate, onLiveEvent, personName, shownPreviewDm, subscribe, threadUnread, waitingByThread, waitingLine, type AppState } from './store';

/** What a notification opens: `thread:<id>` or `dm:<id>`. */
type Tag = `thread:${string}` | `dm:${string}`;

/** Kinds worth interrupting someone for. Drafts and pull requests show in the thread. */
const NOTIFY_KINDS = new Set<InboxItem['kind']>(['approval', 'needs_you', 'mention', 'error']);

/** More than this at once (back online after a while): one notification that sums them up. */
const AT_ONCE = 3;

let primed = false;
const seenItems = new Set<string>();
const dmLast = new Map<string, number>();
let lastBadge = -1;
let lastTitle = '';

/** Crew is in front: the window is shown and focused. */
function inFront(): boolean {
  return !document.hidden && document.hasFocus();
}

/** What a notification is about is on screen, with Crew in front: no need to interrupt. */
function lookingAt(tag: Tag, s: AppState = getState()): boolean {
  if (!inFront()) return false;
  const v = s.view;
  if (tag.startsWith('thread:')) return v.name === 'thread' && v.threadId === tag.slice(7);
  // New message with people picked shows your conversation with them.
  if (v.name === 'message') return shownPreviewDm() === tag.slice(3);
  return v.name === 'dm' && v.dmId === tag.slice(3);
}

function labels(s: AppState): Record<string, string> {
  return Object.fromEntries(s.roles.map((r) => [r.name, r.label]));
}

function open(tag: string): void {
  if (tag.startsWith('thread:')) navigate({ name: 'thread', threadId: tag.slice(7) });
  else if (tag.startsWith('dm:')) navigate({ name: 'dm', dmId: tag.slice(3) });
}

function show(title: string, body: string, tag: Tag): void {
  const host = window.crewHost;
  if (host?.notify) {
    void host.notify({ title, body, tag }).catch(() => undefined);
    return;
  }
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(title, { body, tag });
    n.onclick = () => {
      window.focus();
      open(tag);
      n.close();
    };
  } catch {
    /* some browsers (Android Chrome) only notify from a service worker */
  }
}

/** The count on the badge: threads that wait on me, finished threads I have not looked at, and DMs I have not read. */
export function badgeCount(s: AppState = getState()): number {
  const waiting = waitingByThread(s).waiting;
  const waitingIds = new Set(waiting.map((w) => w.threadId));
  // The thread on screen is read only while Crew is in front.
  const finished = Object.values(s.threads).filter((t) => !waitingIds.has(t.id) && !s.closing[t.id] && threadUnread(t, s.threadSeen, s.me) && !lookingAt(`thread:${t.id}`, s)).length;
  // The DM on screen is read only while Crew is in front.
  const onScreen = (id: string) => inFront() && s.view.name === 'dm' && s.view.dmId === id;
  const dms = Object.values(s.dms).filter((d) => dmUnread(d, s.dmSeen, s.me) && !onScreen(d.id)).length;
  return waiting.length + finished + dms;
}

function updateBadge(s: AppState): void {
  const count = s.notify ? badgeCount(s) : 0;
  const title = `${count ? `(${count}) ` : ''}${s.teamName || 'Crew'}`;
  if (title !== lastTitle) document.title = lastTitle = title;
  if (count === lastBadge) return;
  lastBadge = count;
  if (window.crewHost?.setBadge) void window.crewHost.setBadge(count).catch(() => undefined);
  else if ('setAppBadge' in navigator) {
    const nav = navigator as Navigator & { setAppBadge: (n?: number) => Promise<void>; clearAppBadge: () => Promise<void> };
    void (count ? nav.setAppBadge(count) : nav.clearAppBadge()).catch(() => undefined);
  }
}

/** Remembers what is there now, so only what comes after it notifies. */
function remember(s: AppState): void {
  for (const id of Object.keys(s.inbox)) seenItems.add(id);
  for (const d of Object.values(s.dms)) if (d.last) dmLast.set(d.id, d.last.ts);
}

/** The parts of the state this reads: the rest (streamed text, presence) changes often and is skipped. */
let lastSeen: unknown[] = [];

/**
 * My threads whose lead was working when the connection dropped. Their turn_done may come while
 * offline, and the server does not replay it: back online, one that is idle now finished.
 */
let workingWhenOffline: Set<string> | null = null;
let wasOnline = false;
/**
 * A turn_done replayed on reconnect and the back-online check above can both see the same finish.
 * The check skips a thread whose turn_done came since the drop; a turn_done skips a finish the check
 * already told (the thread as it was then: a later turn changes it).
 */
const finishedSinceDrop = new Set<string>();
const toldOnReturn = new Map<string, number>();
/**
 * My threads whose turn_done came but whose idle state has not yet: a drop right then must not count
 * them as working, or back online their same finish is told again.
 */
const doneNotIdle = new Set<string>();

function check(): void {
  const s = getState();
  const watched = [s.connection, s.inbox, s.threads, s.done, s.details, s.dms, s.dmSeen, s.threadSeen, s.inboxRead, s.view, s.notify, s.teamName, s.me];
  if (watched.length === lastSeen.length && watched.every((v, i) => v === lastSeen[i])) return;
  lastSeen = watched;
  updateBadge(s);
  for (const id of doneNotIdle) if (s.threads[id]?.status !== 'running') doneNotIdle.delete(id);
  if (s.connection !== 'online') {
    if (wasOnline && primed) {
      workingWhenOffline = new Set(Object.values(s.threads).filter((t) => t.status === 'running' && isMine(t, s.me) && !doneNotIdle.has(t.id)).map((t) => t.id));
      finishedSinceDrop.clear();
      toldOnReturn.clear();
    }
    wasOnline = false;
    return;
  }
  const backOnline = !wasOnline;
  wasOnline = true;
  if (!primed) {
    // The first snapshot: what was already waiting is not news.
    primed = true;
    remember(s);
    return;
  }

  const notes: Array<{ title: string; body: string; tag: Tag }> = [];
  const roleLabels = labels(s);
  const titleOf = (threadId: string) => (s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread)?.title ?? 'Crew';

  // Something new waits on me.
  const waiting = waitingByThread(s).waiting;
  for (const { threadId, items } of waiting) {
    for (const item of items) {
      if (seenItems.has(item.id)) continue;
      seenItems.add(item.id);
      if (!NOTIFY_KINDS.has(item.kind) || s.inboxRead[item.id]) continue;
      notes.push({ title: titleOf(threadId), body: waitingLine(item, roleLabels, item.by ? personName(item.by, s.people) : ''), tag: `thread:${threadId}` });
    }
  }
  // A DM from someone else.
  for (const d of Object.values(s.dms)) {
    const last = d.last;
    if (!last) continue;
    const before = dmLast.get(d.id) ?? 0;
    if (last.ts <= before) continue;
    dmLast.set(d.id, last.ts);
    if (last.by === s.me || !dmUnread(d, s.dmSeen, s.me)) continue;
    const name = dmName(d, s.me, s.people);
    const group = d.people.filter((p) => p !== s.me).length > 1;
    const text = last.text || 'Sent an image';
    notes.push({ title: name, body: group ? `${personName(last.by, s.people)}: ${text}` : text, tag: `dm:${d.id}` });
  }

  // Back online: a thread of mine that was working and is idle now finished while I was offline.
  if (backOnline && workingWhenOffline) {
    for (const id of workingWhenOffline) {
      const t = s.threads[id];
      if (t?.status === 'idle' && isMine(t, s.me) && !s.closing[id] && !waitsOnMe(s, id) && !finishedSinceDrop.has(id)) {
        toldOnReturn.set(id, t.updatedAt);
        notes.push({ title: t.title, body: `${leadOf(s, t)} finished`, tag: `thread:${id}` });
      }
    }
    workingWhenOffline = null;
  }

  const fresh = notes.filter((n) => !lookingAt(n.tag, s));
  if (!fresh.length || !s.notify) return;
  if (fresh.length > AT_ONCE) {
    const first = fresh[0]!;
    show('Crew', `${fresh.length} things for you, starting with “${first.title}”`, first.tag);
    return;
  }
  for (const n of fresh) show(n.title, n.body, n.tag);
}

/**
 * The lead of a thread of mine finished a turn: its turn_done, status done, once per event. Not a
 * stop (cancelled) or a failure, and not again when a snapshot later says the same thing.
 */
function onEvent(e: CrewEvent): void {
  if (e.type !== 'turn_done' || e.status !== 'done' || !primed) return;
  const s = getState();
  const t = s.threads[e.threadId];
  if (!t || t.rootSessionId !== e.sessionId || !isMine(t, s.me) || s.closing[t.id]) return;
  finishedSinceDrop.add(t.id);
  if (t.status === 'running') doneNotIdle.add(t.id);
  // The back-online check told this finish already (the thread is as it was then).
  const told = toldOnReturn.get(t.id);
  toldOnReturn.delete(t.id);
  if (told !== undefined && told === t.updatedAt) return;
  // Something new there notifies me on its own (a question, an approval): no second one.
  if (waitsOnMe(s, t.id, e.ts - 5000)) return;
  if (!s.notify || lookingAt(`thread:${t.id}`, s)) return;
  show(t.title, `${leadOf(s, t)} finished`, `thread:${t.id}`);
}

/** An item in this thread that notifies me itself (since `since`): for me, and of a kind that notifies. */
function waitsOnMe(s: AppState, threadId: string, since = 0): boolean {
  return Object.values(s.inbox).some((i) => i.threadId === threadId && i.createdAt >= since && NOTIFY_KINDS.has(i.kind) && forMe(i, s.me));
}

function leadOf(s: AppState, t: { roles: string[] }): string {
  return labels(s)[t.roles[0] ?? ''] ?? 'The team';
}

/** Starts watching the store; once, at start-up. */
export function startNotifications(): void {
  window.crewHost?.onNotificationClick?.(open);
  subscribe(check);
  onLiveEvent(onEvent);
  // Back in front: count again (reading can happen without a store change).
  window.addEventListener('focus', () => {
    lastSeen = [];
    check();
  });
  check();
}

/** On the web: ask the browser once, from a click (Settings). True when allowed. */
export async function askNotificationPermission(): Promise<boolean> {
  if (window.crewHost) return true;
  if (typeof Notification === 'undefined') return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;
  return (await Notification.requestPermission()) === 'granted';
}

/** On the web: what the browser allows. In the Mac app macOS decides, and Crew asks there. */
export function notificationPermission(): NotificationPermission | 'unsupported' | 'app' {
  if (window.crewHost) return 'app';
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}
