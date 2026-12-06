// node --test: a thread's newest message for its sidebar row, as plain one-line text.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { messagePreview } from '@crew/protocol';

const home = mkdtempSync(join(tmpdir(), 'crew-last-message-'));
process.env.CREW_HOME = home;

const { Store } = await import('./db.ts');

after(() => rmSync(home, { recursive: true, force: true }));

const store = new Store(join(home, 'crew.db'));
after(() => store.db.close());

function thread(id: string) {
  const now = Date.now();
  const rootSessionId = `s_${id}`;
  store.insertThread({ id, title: id, status: 'idle', rootSessionId, createdAt: now, updatedAt: now, archived: false, benched: [] } as never);
  return { id, rootSessionId };
}

const at = (t: { id: string }, sessionId: string) => ({ threadId: t.id, sessionId, turnId: null, ts: Date.now() });

describe('lastMessages', () => {
  it("takes the newest message of the thread's own chat, not a specialist's", () => {
    const t = thread('t_lead');
    store.insertEvent({ type: 'message', role: 'user', text: 'Make four ads', from: 'owner', by: 'jo@example.com', ...at(t, t.rootSessionId) } as never);
    store.insertEvent({ type: 'message', role: 'assistant', text: 'Here are **four** versions.', from: 'gm', ...at(t, t.rootSessionId) } as never);
    store.insertEvent({ type: 'message', role: 'assistant', text: 'Research notes', from: 'web-researcher', ...at(t, 's_child') } as never);
    store.insertEvent({ type: 'tool_call', callId: 'c1', name: 'Read', input: {}, ...at(t, t.rootSessionId) } as never);
    const last = store.lastMessages([t]).get(t.id);
    assert.equal(last?.from, 'gm');
    assert.equal(last?.text, 'Here are four versions.');
    assert.equal(last?.by, undefined);
  });

  it("names who sent a person's message, and skips one taken back; an edit reads as edited", () => {
    const t = thread('t_owner');
    store.insertEvent({ type: 'message', role: 'assistant', text: 'Done', from: 'gm', ...at(t, t.rootSessionId) } as never);
    const kept = store.insertEvent({ type: 'message', role: 'user', text: 'first', from: 'owner', by: 'jo@example.com', delivery: 'queue', ...at(t, t.rootSessionId) } as never);
    const removed = store.insertEvent({ type: 'message', role: 'user', text: 'oops', from: 'owner', delivery: 'queue', ...at(t, t.rootSessionId) } as never);
    store.insertEvent({ type: 'message_delivery', messageId: removed.id, state: 'removed', ...at(t, t.rootSessionId) } as never);
    store.insertEvent({ type: 'message_delivery', messageId: kept.id, state: 'edited', text: 'first, *edited*', ...at(t, t.rootSessionId) } as never);
    assert.deepEqual(
      (({ from, by, text }) => ({ from, by, text }))(store.lastMessages([t]).get(t.id)!),
      { from: 'owner', by: 'jo@example.com', text: 'first, edited' },
    );
  });

  it('has nothing for a thread without messages, and does several threads at once', () => {
    const empty = thread('t_empty');
    const a = thread('t_a');
    store.insertEvent({ type: 'message', role: 'user', text: '', from: 'owner', attachments: [{ file: 'a.png', name: 'a.png', mime: 'image/png', size: 1 }], ...at(a, a.rootSessionId) } as never);
    const got = store.lastMessages([empty, a, { id: 't_lead', rootSessionId: 's_t_lead' }]);
    assert.equal(got.has('t_empty'), false);
    assert.equal(got.get('t_a')?.text, 'Sent an image');
    assert.equal(got.get('t_lead')?.from, 'gm');
  });
});

describe('messagePreview', () => {
  it('drops Markdown marks, link addresses and table rules, on one line', () => {
    assert.equal(
      messagePreview('## Plan\n\n- **Hero**: see [the page](https://x.test)\n- `snake_case` stays\n\n| a | b |\n|---|---|\n| 1 | 2 |'),
      'Plan Hero: see the page snake_case stays a b 1 2',
    );
    assert.equal(messagePreview('```ts\nconst a = 1;\n```'), 'const a = 1;');
    assert.equal(messagePreview('', [{ file: 'a.pdf', name: 'a.pdf', mime: 'application/pdf', size: 1 }, { file: 'b.png', name: 'b.png', mime: 'image/png', size: 1 }]), 'Sent 2 files');
    assert.equal(messagePreview('x'.repeat(250)).length, 201);
    assert.equal(messagePreview('Use `List<T>` and `a_b_c`, <b>bold</b>'), 'Use List<T> and a_b_c, bold');
    assert.equal(messagePreview('<https://example.com>'), 'https://example.com');
    assert.equal(messagePreview('See [the brief][1] and *this*.\n\n[1]: https://x.test/brief'), 'See the brief and this.');
    assert.equal(messagePreview('Run [`git status`](https://x.test/git), then `a | b`'), 'Run git status, then a | b');
    assert.equal(messagePreview('[Status]: In review'), '[Status]: In review');
    assert.equal(messagePreview('<https://x.test/a__b>'), 'https://x.test/a__b');
  });
});
