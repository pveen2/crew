// node --test: an owner message that waited when Crew stopped, and went to the agent inside the
// resume prompt, no longer shows as waiting (with Edit and Remove that can only fail).

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-replayed-'));
process.env.CREW_HOME = home;

const { Store } = await import('./db.ts');
const { Runtime } = await import('./runtime.ts');

after(() => rmSync(home, { recursive: true, force: true }));

const store = new Store(join(home, 'crew.db'));
const runtime = new Runtime(store);
after(() => store.db.close());

function thread(id: string) {
  const now = Date.now();
  const sessionId = `s_${id}`;
  const workdir = join(home, 'sessions', sessionId);
  mkdirSync(workdir, { recursive: true });
  store.insertThread({ id, title: 'Reviews', status: 'idle', rootSessionId: sessionId, createdAt: now, updatedAt: now, archived: false, benched: [] } as never);
  store.insertSession({
    id: sessionId, threadId: id, role: 'lead', engine: 'claude', model: 'test', reasoning: null, status: 'idle',
    engineSessionId: null, engineSessionStarted: false, parentSessionId: null, depth: 0, workdir, createdAt: now, updatedAt: now,
  } as never);
  return { threadId: id, sessionId };
}

const base = (t: { threadId: string; sessionId: string }, turnId: string | null) => ({ threadId: t.threadId, sessionId: t.sessionId, turnId, ts: Date.now() });

/** As in production: steered into a turn, requeued when Crew shut down, saved, then replayed on resume. */
function steeredThenReplayed(t: { threadId: string; sessionId: string }, text: string) {
  const msg = store.insertEvent({ type: 'message', role: 'user', text, from: 'owner', delivery: 'steer', ...base(t, 'u_steer') } as never);
  store.insertEvent({ type: 'message_delivery', messageId: msg.id, state: 'requeued', nextTurnId: `u_next_${t.threadId}`, ...base(t, 'u_steer') } as never);
  const now = Date.now();
  store.insertTurn({ id: `u_next_${t.threadId}`, sessionId: t.sessionId, threadId: t.threadId, prompt: text, status: 'interrupted', callerSessionId: null, result: null, error: 'Not started: Crew stopped first', startedAt: now, endedAt: now, usage: null } as never);
  return msg.id;
}

describe('replayed messages', () => {
  it('finds the messages a queued turn was to deliver, sent with it or requeued into it', () => {
    const t = thread('t_find');
    const steered = steeredThenReplayed(t, 'laat eerst de preview link zien');
    const queued = store.insertEvent({ type: 'message', role: 'user', text: 'en dan', from: 'owner', delivery: 'queue', ...base(t, 'u_next_t_find') } as never);
    assert.deepEqual(store.messagesOfQueuedTurn(t.sessionId, 'u_next_t_find').sort(), [steered, queued.id].sort());
    store.insertEvent({ type: 'message_delivery', messageId: queued.id, state: 'read', ...base(t, null) } as never);
    assert.deepEqual(store.messagesOfQueuedTurn(t.sessionId, 'u_next_t_find'), [steered]);
  });

  it('repairs a message an earlier resume replayed without marking it read', () => {
    const t = thread('t_repair');
    const id = steeredThenReplayed(t, 'first');
    store.insertEvent({ type: 'message_delivery', messageId: id, state: 'edited', text: 'laat eerst de preview link zien', ...base(t, 'u_steer') } as never);
    store.finishTurn('u_next_t_repair', 'cancelled', null, 'Replayed on resume');
    runtime.recover();
    const e = store.event(id) as { delivery?: string; text: string };
    assert.equal(e.delivery, undefined);
    assert.equal(e.text, 'laat eerst de preview link zien');
    // Idempotent: a second start changes nothing.
    runtime.recover();
    assert.equal((store.event(id) as { text: string }).text, 'laat eerst de preview link zien');
  });
});
