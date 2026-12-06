// Pure notification tracking and badge-counting logic, shared by notify.ts and unit tested in Node.

import type { CrewEvent, Dm, InboxItem, Thread } from '@crew/protocol';

/** What a notification opens: `thread:<id>` or `dm:<id>`. */
export type NotifyTag = `thread:${string}` | `dm:${string}`;

export interface NotificationItem {
  title: string;
  body: string;
  tag: NotifyTag;
}

/** Kinds worth interrupting someone for. Drafts and pull requests show in the thread. */
export const NOTIFY_KINDS = new Set<InboxItem['kind']>(['approval', 'needs_you', 'mention', 'error']);

/** More than this at once (back online after a while): one notification that sums them up. */
export const AT_ONCE = 3;

export interface ThreadSeenState {
  owner?: string;
  since: number;
  at: Record<string, number>;
}

export interface NotifySnapshot {
  connection: 'connecting' | 'online' | 'offline';
  inbox: Record<string, InboxItem>;
  threads: Record<string, Thread>;
  done: Record<string, Thread>;
  details: Record<string, { thread: Thread }>;
  dms: Record<string, Dm>;
  dmSeen: Record<string, number>;
  threadSeen: ThreadSeenState;
  inboxRead: Record<string, true>;
  closing: Record<string, true>;
  notify: boolean;
  me: string | null;
  roleLabels: Record<string, string>;
  personName: (email: string) => string;
  dmName: (dm: Dm) => string;
  waiting: Array<{ threadId: string; items: InboxItem[] }>;
  waitingLine: (item: InboxItem, roles: Record<string, string>, by: string) => string;
  lookingAt: (tag: NotifyTag) => boolean;
}

function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

function hasEmail(list: readonly string[] | undefined, email: string): boolean {
  const low = email.toLowerCase();
  return Boolean(list?.some((e) => e.toLowerCase() === low));
}

export function isMyThread(thread: Thread | undefined, me: string | null): boolean {
  if (!me || !thread) return true;
  if (hasEmail(thread.left, me)) return false;
  return sameEmail(thread.createdBy, me) || hasEmail(thread.people, me);
}

export function isThreadUnread(t: Thread, seen: ThreadSeenState, me: string | null): boolean {
  if (seen.since < 0 || t.boardId || t.archived || t.status !== 'idle' || !isMyThread(t, me)) return false;
  return t.updatedAt > Math.max(seen.since, seen.at[t.id] ?? 0);
}

export function isDmUnread(d: Dm, dmSeen: Record<string, number>, me: string | null): boolean {
  if (!d.last || sameEmail(d.last.by, me)) return false;
  return d.last.ts > (dmSeen[d.id] ?? 0);
}

function isInboxForMe(item: InboxItem, me: string | null): boolean {
  return item.kind !== 'mention' || !me || sameEmail(item.for, me);
}

/** Whether the user is currently looking at this thread's chat (not a full-screen doc with chat closed). */
export function isLookingAtThreadChat(
  threadId: string,
  view: { name: string; threadId?: string },
  previewOpen: boolean,
  previewForThread: string | undefined,
  chatBeside: boolean,
  inFront: boolean,
): boolean {
  if (!inFront) return false;
  if (view.name !== 'thread' || view.threadId !== threadId) return false;
  // Reading a full-screen doc with the chat closed: the reply is not on screen.
  if (previewOpen && previewForThread && !chatBeside) return false;
  return true;
}

/** Counts threads that wait on me, unread finished threads, and unread DMs not currently on screen. */
export function computeBadgeCount(s: NotifySnapshot): number {
  const waitingIds = new Set(s.waiting.map((w) => w.threadId));
  const finished = Object.values(s.threads).filter(
    (t) => !waitingIds.has(t.id) && !s.closing[t.id] && isThreadUnread(t, s.threadSeen, s.me) && !s.lookingAt(`thread:${t.id}`),
  ).length;
  const dms = Object.values(s.dms).filter((d) => isDmUnread(d, s.dmSeen, s.me) && !s.lookingAt(`dm:${d.id}`)).length;
  return s.waiting.length + finished + dms;
}

/**
 * Stateful tracker that turns state snapshots and live events into notifications.
 *
 * Unlike ephemeral turn_done-only tracking, this tracks each thread's last known (status, updatedAt)
 * across live updates, reconnects, and buffered connect replays, so a finished chat reply notifies
 * reliably whenever the user is not looking at that thread's chat.
 */
export class NotificationTracker {
  private primed = false;
  private wasOnline = false;
  private readonly seenItems = new Set<string>();
  private readonly dmLast = new Map<string, number>();
  private readonly threadWas = new Map<string, { status: Thread['status']; updatedAt: number }>();
  private readonly doneIds = new Set<string>();
  private readonly lastNotifiedAt = new Map<string, number>();
  /** Recent turn_done(done) or colleague reply event per thread, to distinguish a reply from an inbox dismissal. */
  private readonly replySignal = new Map<string, { ts: number; by?: string }>();
  /** Recent turn_done(cancelled) per thread, so stopping a turn never notifies as a reply. */
  private readonly cancelledAt = new Map<string, number>();

  /** Records live events that refine why a thread became idle (finished reply vs cancelled stop vs colleague reply). */
  onEvent(e: CrewEvent, me: string | null): void {
    if (!this.primed) return;
    if (e.type === 'turn_done') {
      if (e.status === 'done') {
        this.cancelledAt.delete(e.threadId);
        this.replySignal.set(e.threadId, { ts: e.ts });
      } else if (e.status === 'cancelled') {
        this.replySignal.delete(e.threadId);
        this.cancelledAt.set(e.threadId, e.ts);
      }
    } else if (e.type === 'message' && e.role === 'user' && e.by && (!me || !sameEmail(e.by, me))) {
      this.cancelledAt.delete(e.threadId);
      this.replySignal.set(e.threadId, { ts: e.ts, by: e.by });
    }
  }

  /** Evaluates a state snapshot and returns notifications to show (already collapsed if > AT_ONCE). */
  check(s: NotifySnapshot): NotificationItem[] {
    if (s.connection !== 'online') {
      this.wasOnline = false;
      return [];
    }
    const backOnline = !this.wasOnline;
    this.wasOnline = true;

    if (!this.primed) {
      this.primed = true;
      this.remember(s);
      return [];
    }

    const notes: NotificationItem[] = [];
    const titleOf = (threadId: string) => (s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread)?.title ?? 'Crew';

    // 1. Something new waits on me (question, approval, mention, error).
    for (const { threadId, items } of s.waiting) {
      for (const item of items) {
        if (this.seenItems.has(item.id)) continue;
        this.seenItems.add(item.id);
        if (!NOTIFY_KINDS.has(item.kind) || s.inboxRead[item.id]) continue;
        notes.push({
          title: titleOf(threadId),
          body: s.waitingLine(item, s.roleLabels, item.by ? s.personName(item.by) : ''),
          tag: `thread:${threadId}`,
        });
      }
    }

    // 2. A DM from someone else.
    for (const d of Object.values(s.dms)) {
      const last = d.last;
      if (!last) continue;
      const before = this.dmLast.get(d.id) ?? 0;
      if (last.ts <= before) continue;
      this.dmLast.set(d.id, last.ts);
      if (sameEmail(last.by, s.me) || !isDmUnread(d, s.dmSeen, s.me)) continue;
      const name = s.dmName(d);
      const group = d.people.filter((p) => !sameEmail(p, s.me)).length > 1;
      const text = last.text || 'Sent an image';
      notes.push({ title: name, body: group ? `${s.personName(last.by)}: ${text}` : text, tag: `dm:${d.id}` });
    }

    // 3. A thread of mine finished a reply (live, buffered during connect, or while offline).
    const activeIds = new Set<string>();
    for (const t of Object.values(s.threads)) {
      activeIds.add(t.id);
      const prev = this.threadWas.get(t.id);
      this.threadWas.set(t.id, { status: t.status, updatedAt: t.updatedAt });

      if (t.boardId || t.archived || !isMyThread(t, s.me) || s.closing[t.id]) continue;
      if (t.status !== 'idle') continue;
      if (this.waitsOnMe(s, t.id)) continue;
      if ((this.lastNotifiedAt.get(t.id) ?? 0) >= t.updatedAt) continue;
      if (!isThreadUnread(t, s.threadSeen, s.me)) continue;

      const signal = this.replySignal.get(t.id);
      const cancelled = this.cancelledAt.get(t.id);
      const recentlyCancelled =
        cancelled !== undefined &&
        t.updatedAt >= cancelled - 2_000 &&
        t.updatedAt <= cancelled + 10_000 &&
        (!signal || signal.ts < cancelled);
      if (recentlyCancelled) {
        this.cancelledAt.delete(t.id);
        continue;
      }

      const transitionedToIdle = prev?.status === 'running';
      const brandNewIdle = prev === undefined && !this.doneIds.has(t.id);
      const updatedWithReply = prev !== undefined && t.updatedAt > prev.updatedAt && (Boolean(signal) || backOnline);

      if (!transitionedToIdle && !brandNewIdle && !updatedWithReply) continue;

      this.lastNotifiedAt.set(t.id, t.updatedAt);
      this.replySignal.delete(t.id);
      const actor = signal?.by ? s.personName(signal.by) : leadOf(s.roleLabels, t);
      notes.push({ title: t.title, body: `${actor} replied`, tag: `thread:${t.id}` });
    }

    this.doneIds.clear();
    for (const id of Object.keys(s.done)) this.doneIds.add(id);

    // Forget threads that left the active list so reopening or pruning stays clean.
    for (const id of this.threadWas.keys()) {
      if (!activeIds.has(id)) {
        this.threadWas.delete(id);
        this.replySignal.delete(id);
        this.cancelledAt.delete(id);
      }
    }

    const fresh = notes.filter((n) => !s.lookingAt(n.tag));
    if (!fresh.length || !s.notify) return [];
    if (fresh.length > AT_ONCE) {
      const first = fresh[0]!;
      return [{ title: 'Crew', body: `${fresh.length} things for you, starting with “${first.title}”`, tag: first.tag }];
    }
    return fresh;
  }

  private remember(s: NotifySnapshot): void {
    for (const id of Object.keys(s.inbox)) this.seenItems.add(id);
    for (const d of Object.values(s.dms)) if (d.last) this.dmLast.set(d.id, d.last.ts);
    for (const t of Object.values(s.threads)) this.threadWas.set(t.id, { status: t.status, updatedAt: t.updatedAt });
    this.doneIds.clear();
    for (const id of Object.keys(s.done)) this.doneIds.add(id);
  }

  private waitsOnMe(s: NotifySnapshot, threadId: string): boolean {
    return Object.values(s.inbox).some((i) => i.threadId === threadId && NOTIFY_KINDS.has(i.kind) && isInboxForMe(i, s.me));
  }
}

function leadOf(roleLabels: Record<string, string>, t: { roles: string[] }): string {
  return roleLabels[t.roles[0] ?? ''] ?? 'The team';
}
