// Notifications and the badge: what waits on you, or replied, reaches you when you are not looking at it.
//
// A notification for: an approval, a question, a tag, a failed agent (the sidebar's "Needs you"),
// a DM from someone, and a thread of yours that finished a reply. Not for the thread chat or DM you
// are looking at (Crew in front, its chat on screen): you see it happen. Anything else notifies, also
// with Crew in front, as you may be busy in another thread or reading a full-screen doc. The badge
// (Dock, or the tab title and the home-screen icon on the web) counts the "Needs you" threads,
// unread finished threads, and unread DMs.

import type { CrewEvent } from '@crew/protocol';
import {
  dmName,
  getState,
  navigate,
  onLiveEvent,
  personName,
  shownPreviewDm,
  subscribe,
  waitingByThread,
  waitingLine,
  type AppState,
} from './store';
import { computeBadgeCount, isLookingAtThreadChat, NotificationTracker, type NotifySnapshot, type NotifyTag } from './notify-logic';

const tracker = new NotificationTracker();
let lastBadge = -1;
let lastTitle = '';

/** Crew is in front: the window is shown and focused. */
function inFront(): boolean {
  return !document.hidden && document.hasFocus();
}

/** What a notification is about is on screen, with Crew in front: no need to interrupt. */
function lookingAt(tag: NotifyTag, s: AppState = getState()): boolean {
  if (tag.startsWith('thread:')) {
    const id = tag.slice(7);
    return isLookingAtThreadChat(id, s.view, s.previewOpen, s.preview[id], s.chatBeside, inFront());
  }
  if (!inFront()) return false;
  // New message with people picked shows your conversation with them.
  if (s.view.name === 'message') return shownPreviewDm() === tag.slice(3);
  return s.view.name === 'dm' && s.view.dmId === tag.slice(3);
}

function labels(s: AppState): Record<string, string> {
  return Object.fromEntries(s.roles.map((r) => [r.name, r.label]));
}

function snapshotOf(s: AppState): NotifySnapshot {
  return {
    connection: s.connection,
    inbox: s.inbox,
    threads: s.threads,
    done: s.done,
    details: s.details,
    dms: s.dms,
    dmSeen: s.dmSeen,
    threadSeen: s.threadSeen,
    inboxRead: s.inboxRead,
    closing: s.closing,
    notify: s.notify,
    me: s.me,
    roleLabels: labels(s),
    personName: (email) => personName(email, s.people),
    dmName: (d) => dmName(d, s.me, s.people),
    waiting: waitingByThread(s).waiting,
    waitingLine,
    lookingAt: (tag) => lookingAt(tag, s),
  };
}

function open(tag: string): void {
  if (tag.startsWith('thread:')) navigate({ name: 'thread', threadId: tag.slice(7) });
  else if (tag.startsWith('dm:')) navigate({ name: 'dm', dmId: tag.slice(3) });
}

function show(title: string, body: string, tag: NotifyTag): void {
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
  return computeBadgeCount(snapshotOf(s));
}

function updateBadge(s: AppState, snap: NotifySnapshot): void {
  const count = s.notify ? computeBadgeCount(snap) : 0;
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

/** The parts of the state this reads: the rest (streamed text, presence) changes often and is skipped. */
let lastSeen: unknown[] = [];

function check(): void {
  const s = getState();
  const watched = [
    s.connection,
    s.inbox,
    s.threads,
    s.done,
    s.details,
    s.dms,
    s.dmSeen,
    s.threadSeen,
    s.inboxRead,
    s.closing,
    s.view,
    s.previewOpen,
    s.preview,
    s.chatBeside,
    s.notify,
    s.teamName,
    s.me,
  ];
  if (watched.length === lastSeen.length && watched.every((v, i) => v === lastSeen[i])) return;
  lastSeen = watched;
  const snap = snapshotOf(s);
  updateBadge(s, snap);
  for (const n of tracker.check(snap)) show(n.title, n.body, n.tag);
}

function onEvent(e: CrewEvent): void {
  tracker.onEvent(e, getState().me);
}

/** Starts watching the store; once, at start-up. */
export function startNotifications(): void {
  window.crewHost?.onNotificationClick?.(open);
  subscribe(check);
  onLiveEvent(onEvent);
  // Focus or visibility change can flip whether the open thread counts as read without a store change.
  const recheck = () => {
    lastSeen = [];
    check();
  };
  window.addEventListener('focus', recheck);
  window.addEventListener('blur', recheck);
  document.addEventListener('visibilitychange', recheck);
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
