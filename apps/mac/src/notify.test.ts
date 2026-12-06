import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CrewEvent, InboxItem, Thread } from '@crew/protocol';
import {
  computeBadgeCount,
  isLookingAtThreadChat,
  isThreadUnread,
  NotificationTracker,
  type NotifySnapshot,
  type NotifyTag,
} from './notify-logic.ts';

function thread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    title: 'New LP traffic and tracking',
    status: 'idle',
    rootSessionId: 's_root',
    createdAt: 1_000,
    updatedAt: 2_000,
    archived: false,
    roles: ['gm'],
    statusText: 'Done',
    benched: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: null },
    createdBy: 'paul@paul.studio',
    people: ['paul@paul.studio'],
    left: [],
    ...overrides,
  };
}

function snap(overrides: Partial<NotifySnapshot> = {}): NotifySnapshot {
  return {
    connection: 'online',
    inbox: {},
    threads: {},
    done: {},
    details: {},
    dms: {},
    dmSeen: {},
    threadSeen: { owner: 'Wakey|paul@paul.studio', since: 1_500, at: {} },
    inboxRead: {},
    closing: {},
    notify: true,
    me: 'paul@paul.studio',
    roleLabels: { gm: 'GM', 'paid-media': 'Paid Media' },
    personName: (email) => email.split('@')[0] ?? email,
    dmName: (dm) => dm.people.join(', '),
    waiting: [],
    waitingLine: (item, roles) => `${roles[item.role] ?? item.role}: ${item.title}`,
    lookingAt: () => false,
    ...overrides,
  };
}

test('notifies once when a running thread finishes a reply', () => {
  const tracker = new NotificationTracker();
  const tRunning = thread({ id: 't_cpc', status: 'running', updatedAt: 2_000, statusText: 'Working' });

  // Initial snapshot primes without notifying.
  assert.deepEqual(tracker.check(snap({ threads: { t_cpc: tRunning }, threadSeen: { since: 1_500, at: { t_cpc: 2_000 } } })), []);

  // Agent finishes turn and thread becomes idle.
  const doneEvent: CrewEvent = {
    id: 10,
    threadId: 't_cpc',
    sessionId: 's_root',
    turnId: 'turn_1',
    ts: 3_000,
    type: 'turn_done',
    status: 'done',
    durationMs: 1_000,
  };
  tracker.onEvent(doneEvent, 'paul@paul.studio');

  const tDone = thread({ id: 't_cpc', status: 'idle', updatedAt: 3_005, statusText: 'Done' });
  const notes = tracker.check(snap({ threads: { t_cpc: tDone }, threadSeen: { since: 1_500, at: { t_cpc: 2_000 } } }));
  assert.deepEqual(notes, [{ title: 'New LP traffic and tracking', body: 'GM replied', tag: 'thread:t_cpc' }]);

  // Subsequent state refreshes do not re-notify for the same reply.
  assert.deepEqual(tracker.check(snap({ threads: { t_cpc: tDone }, threadSeen: { since: 1_500, at: { t_cpc: 2_000 } } })), []);
});

test('notifies when a running thread finishes even without a root turn_done event', () => {
  const tracker = new NotificationTracker();
  const tRunning = thread({ id: 't_spec', status: 'running', updatedAt: 2_000, statusText: 'Working' });
  assert.deepEqual(tracker.check(snap({ threads: { t_spec: tRunning }, threadSeen: { since: 1_500, at: { t_spec: 2_000 } } })), []);

  const tDone = thread({ id: 't_spec', status: 'idle', updatedAt: 3_000, statusText: 'Done' });
  const notes = tracker.check(snap({ threads: { t_spec: tDone }, threadSeen: { since: 1_500, at: { t_spec: 2_000 } } }));
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.tag, 'thread:t_spec');
});

test('notifies on reconnect when a thread replied while offline (running -> idle or idle -> newer idle)', () => {
  const tracker = new NotificationTracker();
  const t1 = thread({ id: 't_1', status: 'running', updatedAt: 2_000 });
  const t2 = thread({ id: 't_2', title: 'Ads check', status: 'idle', updatedAt: 2_000 });
  const seen = { since: 1_500, at: { t_1: 2_000, t_2: 2_000 } };

  assert.deepEqual(tracker.check(snap({ threads: { t_1: t1, t_2: t2 }, threadSeen: seen })), []);
  // Drop offline
  assert.deepEqual(tracker.check(snap({ connection: 'offline', threads: { t_1: t1, t_2: t2 }, threadSeen: seen })), []);

  // Back online: t_1 finished, t_2 had a full turn while offline
  const t1Done = thread({ id: 't_1', status: 'idle', updatedAt: 4_000 });
  const t2Done = thread({ id: 't_2', title: 'Ads check', status: 'idle', updatedAt: 5_000 });
  const notes = tracker.check(snap({ connection: 'online', threads: { t_1: t1Done, t_2: t2Done }, threadSeen: seen }));
  assert.equal(notes.length, 2);
  assert.deepEqual(
    notes.map((n) => n.tag).sort(),
    ['thread:t_1', 'thread:t_2'],
  );
});

test('does not notify when a running turn is stopped (cancelled)', () => {
  const tracker = new NotificationTracker();
  const tRunning = thread({ id: 't_stop', status: 'running', updatedAt: 2_000 });
  assert.deepEqual(tracker.check(snap({ threads: { t_stop: tRunning }, threadSeen: { since: 1_500, at: { t_stop: 2_000 } } })), []);

  tracker.onEvent(
    {
      id: 11,
      threadId: 't_stop',
      sessionId: 's_root',
      turnId: 'turn_1',
      ts: 3_000,
      type: 'turn_done',
      status: 'cancelled',
      durationMs: 1_000,
    },
    'paul@paul.studio',
  );

  const tIdle = thread({ id: 't_stop', status: 'idle', updatedAt: 3_010 });
  assert.deepEqual(tracker.check(snap({ threads: { t_stop: tIdle }, threadSeen: { since: 1_500, at: { t_stop: 2_000 } } })), []);
});

test('does not notify twice when a thread asks a question or fails', () => {
  const tracker = new NotificationTracker();
  const tRunning = thread({ id: 't_q', status: 'running', updatedAt: 2_000 });
  assert.deepEqual(tracker.check(snap({ threads: { t_q: tRunning }, threadSeen: { since: 1_500, at: { t_q: 2_000 } } })), []);

  const item: InboxItem = {
    id: 'i_1',
    threadId: 't_q',
    sessionId: 's_root',
    kind: 'needs_you',
    role: 'gm',
    title: 'Which market?',
    body: 'Which market?',
    status: 'open',
    createdAt: 3_000,
  };
  const tWait = thread({ id: 't_q', status: 'needs_you', updatedAt: 3_005 });
  const notes = tracker.check(
    snap({
      threads: { t_q: tWait },
      inbox: { i_1: item },
      waiting: [{ threadId: 't_q', items: [item] }],
      threadSeen: { since: 1_500, at: { t_q: 2_000 } },
    }),
  );
  assert.deepEqual(notes, [{ title: 'New LP traffic and tracking', body: 'GM: Which market?', tag: 'thread:t_q' }]);
});

test('reopening a closed thread from Done does not fire a reply notification', () => {
  const tracker = new NotificationTracker();
  const closed = thread({ id: 't_done', archived: true, updatedAt: 2_500 });
  assert.deepEqual(tracker.check(snap({ done: { t_done: closed }, threadSeen: { since: 1_500, at: {} } })), []);

  const reopened = thread({ id: 't_done', archived: false, updatedAt: 2_500 });
  assert.deepEqual(tracker.check(snap({ threads: { t_done: reopened }, done: {}, threadSeen: { since: 1_500, at: {} } })), []);
});

test('notifies when a colleague posts a reply in an idle thread', () => {
  const tracker = new NotificationTracker();
  const tIdle = thread({ id: 't_team', status: 'idle', updatedAt: 2_000, people: ['paul@paul.studio', 'juliette@wakey.care'] });
  const seen = { since: 1_500, at: { t_team: 2_000 } };
  assert.deepEqual(tracker.check(snap({ threads: { t_team: tIdle }, threadSeen: seen })), []);

  tracker.onEvent(
    {
      id: 20,
      threadId: 't_team',
      sessionId: 's_root',
      turnId: null,
      ts: 3_000,
      type: 'message',
      role: 'user',
      by: 'juliette@wakey.care',
      text: 'Looks good!',
    },
    'paul@paul.studio',
  );

  const tUpdated = thread({ id: 't_team', status: 'idle', updatedAt: 3_005, people: ['paul@paul.studio', 'juliette@wakey.care'] });
  const notes = tracker.check(snap({ threads: { t_team: tUpdated }, threadSeen: seen }));
  assert.deepEqual(notes, [{ title: 'New LP traffic and tracking', body: 'juliette replied', tag: 'thread:t_team' }]);
});

test('lookingAt suppresses notification only when thread chat is visible and Crew is in front', () => {
  // Chat visible & in front -> looking at it
  assert.equal(isLookingAtThreadChat('t_1', { name: 'thread', threadId: 't_1' }, false, undefined, false, true), true);
  // Crew not focused -> NOT looking at it
  assert.equal(isLookingAtThreadChat('t_1', { name: 'thread', threadId: 't_1' }, false, undefined, false, false), false);
  // Full-screen doc open with chat closed -> NOT looking at chat
  assert.equal(isLookingAtThreadChat('t_1', { name: 'thread', threadId: 't_1' }, true, 'doc_1', false, true), false);
  // Doc open WITH chat slid out beside it -> looking at chat
  assert.equal(isLookingAtThreadChat('t_1', { name: 'thread', threadId: 't_1' }, true, 'doc_1', true, true), true);
  // Another thread open -> NOT looking at it
  assert.equal(isLookingAtThreadChat('t_1', { name: 'thread', threadId: 't_2' }, false, undefined, false, true), false);
});

test('badgeCount includes both waiting (failed/question) threads and unread finished replies', () => {
  const tFailed = thread({ id: 't_err', status: 'error', updatedAt: 2_500 });
  const tCpc = thread({ id: 't_cpc', status: 'idle', updatedAt: 3_000 });
  const errItem: InboxItem = {
    id: 'i_err',
    threadId: 't_err',
    sessionId: 's_err',
    kind: 'error',
    role: 'gm',
    title: 'A turn failed',
    body: 'Limit hit',
    status: 'open',
    createdAt: 2_500,
  };
  const s = snap({
    threads: { t_err: tFailed, t_cpc: tCpc },
    inbox: { i_err: errItem },
    waiting: [{ threadId: 't_err', items: [errItem] }],
    threadSeen: { since: 1_500, at: { t_cpc: 2_000 } },
    lookingAt: (tag: NotifyTag) => tag === 'thread:t_other',
  });

  assert.equal(isThreadUnread(tCpc, s.threadSeen, s.me), true);
  assert.equal(computeBadgeCount(s), 2);
});
