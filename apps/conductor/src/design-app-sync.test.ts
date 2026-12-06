// node --test: the app's save queue and undo for designs (apps/mac/src/design-sync.ts) against the
// conductor's own designs store, with a teammate writing the same design in between and the
// answers held back and let go in the order a slow network would: undo never writes over a
// teammate's html nor takes off a copy they changed, notices that come during a save are not lost,
// an older answer never replaces a newer one, and a refused save lets go of its hold once.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { DesignResponse, DesignSummary, ServerMessage } from '@crew/protocol';
import { defaultKit } from '@crew/sdk/design-kit';
import { DesignSync, type SyncAnswer } from '../../mac/src/design-sync.ts';
import { Store } from './db.ts';
import { DesignConflictError, DesignInputError, DesignNotFoundError, Designs } from './designs.ts';

/** A request the test holds back: done on the server at once, answered when let go. */
interface Held {
  method: string;
  path: string;
  let: () => void;
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'crew-design-sync-'));
  const store = new Store(':memory:');
  const notices: ServerMessage[] = [];
  const designs = new Designs(store.db, {
    broadcast: (m) => notices.push(m),
    thread: (id) => ({ title: `Thread ${id}`, createdBy: null, people: [], left: [] }),
    kit: () => defaultKit().kit,
    dir: join(root, 'designs'),
  });
  /** The conductor's routes for these calls, as server.ts answers them. */
  const serve = (method: string, path: string, body: unknown): { status: number; json: unknown } => {
    const [, , , id, rest0, rest1, rest2] = path.split('?')[0]!.split('/').map(decodeURIComponent);
    try {
      if (method === 'GET' && !rest0) return { status: 200, json: designs.get(id!) as DesignResponse };
      if (method === 'PATCH' && rest0 === 'frames') return { status: 200, json: designs.ownerEdit(id!, body) };
      if (method === 'POST' && rest0 === 'frames' && rest2 === 'duplicate') {
        const { design, key } = designs.duplicateFrame(id!, rest1);
        return { status: 200, json: { ...design, key } };
      }
      return { status: 404, json: { error: 'Not found' } };
    } catch (err) {
      if (err instanceof DesignConflictError) return { status: 409, json: { error: err.message, frame: err.frame } };
      if (err instanceof DesignNotFoundError) return { status: 404, json: { error: err.message } };
      if (err instanceof DesignInputError) return { status: 400, json: { error: err.message } };
      throw err;
    }
  };
  const held: Held[] = [];
  let holding = false;
  const shown = new Map<string, DesignResponse>();
  const told: string[] = [];
  const sync = new DesignSync({
    request: async <T,>(method: 'GET' | 'PATCH' | 'POST', path: string, body?: unknown) => {
      // Done on the server now (JSON, as over the wire); the answer comes when the test lets it go.
      const answer = JSON.parse(JSON.stringify(serve(method, path, body === undefined ? undefined : JSON.parse(JSON.stringify(body))))) as SyncAnswer<T>;
      if (!holding) return answer;
      return new Promise<SyncAnswer<T>>((resolve) => held.push({ method, path, let: () => resolve(answer) }));
    },
    shown: (id) => shown.get(id),
    show: (id, d) => shown.set(id, d),
    saving: () => undefined,
    loading: () => undefined,
    tell: (note) => told.push(note.title),
    later: (fn, ms) => void setTimeout(fn, ms),
  });
  /** Lets the event loop run until nothing more happens (timers of the queue included). */
  const idle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 140));
  };
  /** The held request that matches, let go. */
  const release = async (method: string, path?: RegExp) => {
    for (let i = 0; i < 50 && !held.some((h) => h.method === method && (!path || path.test(h.path))); i++) await new Promise((r) => setTimeout(r, 5));
    const at = held.findIndex((h) => h.method === method && (!path || path.test(h.path)));
    assert.ok(at >= 0, `no held ${method}`);
    held.splice(at, 1)[0]!.let();
    await new Promise((r) => setTimeout(r, 5));
  };
  /** Notices the app would get over the socket since the last call. */
  const deliver = () => {
    for (const m of notices.splice(0)) if (m.kind === 'design' && !m.deleted) sync.heard(m.design as DesignSummary, m.frames ?? []);
  };
  return {
    designs,
    sync,
    shown,
    told,
    held,
    idle,
    release,
    deliver,
    hold: (on: boolean) => (holding = on),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const frame = (key: string, html = `<p>${key}</p>`) => ({ key, row: 'r', title: key, width: 200, height: 200, html });

describe("The app's undo never writes over a teammate", () => {
  it("does not take back my text edit over a teammate's html that came with my own move's answer", async () => {
    const s = setup();
    try {
      const d = s.designs.create('D', 't_1');
      s.designs.putFrames(d.id, [frame('a', '<p>agent</p>')]);
      await s.sync.load(d.id);
      // My text edit.
      assert.equal(await s.sync.commit(d.id, { label: 'Edit text', before: [{ key: 'a', html: '<p>agent</p>' }], after: [{ key: 'a', html: '<p>mine</p>' }] }), true);
      // A teammate rewrites the frame; their notice has not reached me when I move it.
      const theirs = s.designs.frame(d.id, 'a')!;
      s.designs.ownerEdit(d.id, { frames: [{ key: 'a', html: '<p>teammate</p>', baseUpdatedAt: theirs.updatedAt }] });
      assert.equal(await s.sync.commit(d.id, { label: 'Move', before: [{ key: 'a', x: 0, y: 0 }], after: [{ key: 'a', x: 300, y: 0 }] }), true);
      // My move's answer carries their html: shown, and my text edit is no longer mine to take back.
      assert.equal(s.shown.get(d.id)!.frames[0]!.html, '<p>teammate</p>');
      await s.sync.replay(d.id, true); // the move
      assert.equal(s.designs.frame(d.id, 'a')!.x, 0);
      await s.sync.replay(d.id, true); // the text edit: refused
      await s.idle();
      assert.equal(s.designs.frame(d.id, 'a')!.html, '<p>teammate</p>');
      assert.equal(s.sync.history(d.id).canUndo, false);
    } finally {
      s.cleanup();
    }
  });

  it("tells me when ⌘Z reaches a text edit a teammate's change took out of the history, and undoes my move after it", async () => {
    const s = setup();
    try {
      const d = s.designs.create('D', 't_1');
      s.designs.putFrames(d.id, [frame('a', '<p>agent</p>')]);
      await s.sync.load(d.id);
      await s.sync.commit(d.id, { label: 'Edit text', before: [{ key: 'a', html: '<p>agent</p>' }], after: [{ key: 'a', html: '<p>mine</p>' }] });
      await s.sync.commit(d.id, { label: 'Move', before: [{ key: 'a', x: 0, y: 0 }], after: [{ key: 'a', x: 300, y: 0 }] });
      // A teammate rewrites the frame, and I hear of it.
      const now = s.designs.frame(d.id, 'a')!;
      s.designs.ownerEdit(d.id, { frames: [{ key: 'a', html: '<p>teammate</p>', baseUpdatedAt: now.updatedAt }] });
      s.deliver();
      await s.idle();
      assert.deepEqual(s.told, []);
      // ⌘Z: my move goes back (it does not touch their html). ⌘Z again: told, and nothing of theirs changes.
      assert.equal(await s.sync.replay(d.id, true), true);
      assert.equal(s.designs.frame(d.id, 'a')!.x, 0);
      assert.equal(await s.sync.replay(d.id, true), false);
      assert.deepEqual(s.told, ['Cannot undo that']);
      assert.equal(s.designs.frame(d.id, 'a')!.html, '<p>teammate</p>');
      assert.equal(s.sync.history(d.id).canUndo, false);
      // Redo brings back the move only.
      assert.equal(await s.sync.replay(d.id, false), true);
      assert.equal(s.designs.frame(d.id, 'a')!.x, 300);
      assert.equal(s.sync.history(d.id).canRedo, false);
    } finally {
      s.cleanup();
    }
  });

  it("does not take off a copy a teammate changed, whether I have heard of their change or not", async () => {
    const s = setup();
    try {
      const d = s.designs.create('D', 't_1');
      s.designs.putFrames(d.id, [frame('a')]);
      await s.sync.load(d.id);
      // Heard of: the stamps say so before anything is sent.
      let copy = (await s.sync.duplicate(d.id, 'a'))!;
      s.sync.pushCopies(d.id, [copy]);
      s.designs.ownerEdit(d.id, { frames: [{ key: copy.key, html: '<p>their copy</p>' }] });
      s.deliver();
      await s.idle();
      assert.equal(await s.sync.replay(d.id, true), false);
      assert.equal(s.designs.frame(d.id, copy.key)!.html, '<p>their copy</p>');
      // Not heard of: the conductor checks the stamp the copy was made with (409), and keeps it.
      copy = (await s.sync.duplicate(d.id, 'a'))!;
      s.sync.pushCopies(d.id, [copy]);
      s.designs.ownerEdit(d.id, { frames: [{ key: copy.key, html: '<p>their second copy</p>' }] });
      assert.equal(await s.sync.replay(d.id, true), false);
      await s.idle();
      assert.equal(s.designs.frame(d.id, copy.key)!.html, '<p>their second copy</p>');
      assert.ok(s.shown.get(d.id)!.frames.some((f) => f.key === copy.key && f.html === '<p>their second copy</p>'));
      // Nobody touched it: Undo takes the copy off, Redo puts it back, Undo again takes it off.
      const mine = (await s.sync.duplicate(d.id, 'a'))!;
      s.sync.pushCopies(d.id, [mine]);
      assert.equal(await s.sync.replay(d.id, true), true);
      assert.equal(s.designs.frame(d.id, mine.key), undefined);
      assert.equal(await s.sync.replay(d.id, false), true);
      assert.ok(s.designs.frame(d.id, mine.key));
      assert.equal(await s.sync.replay(d.id, true), true);
      assert.equal(s.designs.frame(d.id, mine.key), undefined);
    } finally {
      s.cleanup();
    }
  });

  it('takes back and redoes my own text edits, several in a row', async () => {
    const s = setup();
    try {
      const d = s.designs.create('D', 't_1');
      s.designs.putFrames(d.id, [frame('a', '<p>0</p>')]);
      await s.sync.load(d.id);
      s.hold(true);
      // Two quick toolbar changes: the second is based on the first's own answer.
      const one = s.sync.commit(d.id, { label: 'Style text', before: [{ key: 'a', html: '<p>0</p>' }], after: [{ key: 'a', html: '<p>1</p>' }] });
      const two = s.sync.commit(d.id, { label: 'Style text', before: [{ key: 'a', html: '<p>1</p>' }], after: [{ key: 'a', html: '<p>2</p>' }] });
      await s.release('PATCH');
      await s.release('PATCH');
      assert.deepEqual([await one, await two], [true, true]);
      s.hold(false);
      assert.equal(await s.sync.replay(d.id, true), true);
      assert.equal(await s.sync.replay(d.id, true), true);
      assert.equal(s.designs.frame(d.id, 'a')!.html, '<p>0</p>');
      assert.equal(await s.sync.replay(d.id, false), true);
      assert.equal(s.designs.frame(d.id, 'a')!.html, '<p>1</p>');
    } finally {
      s.cleanup();
    }
  });
});

describe("The app's saves and answers in order", () => {
  it("fetches a teammate's change whose notice came while my save was on its way, though my save's answer is older", async () => {
    const s = setup();
    try {
      const d = s.designs.create('D', 't_1');
      s.designs.putFrames(d.id, [frame('a'), frame('b')]);
      await s.sync.load(d.id);
      s.hold(true);
      const move = s.sync.commit(d.id, { label: 'Move', before: [{ key: 'a', x: 0, y: 0 }], after: [{ key: 'a', x: 50, y: 0 }] });
      await new Promise((r) => setTimeout(r, 10));
      // My move is done on the server; then a teammate edits b, and both notices arrive before my answer.
      s.designs.ownerEdit(d.id, { frames: [{ key: 'b', html: '<p>b by teammate</p>' }] });
      s.deliver();
      await s.release('PATCH');
      assert.equal(await move, true);
      s.hold(false);
      await s.idle();
      const shown = s.shown.get(d.id)!;
      assert.equal(shown.frames.find((f) => f.key === 'b')!.html, '<p>b by teammate</p>');
      assert.equal(shown.frames.find((f) => f.key === 'a')!.x, 50);
    } finally {
      s.cleanup();
    }
  });

  it('never lets an older answer replace a newer one: a slow GET after my acknowledged move', async () => {
    const s = setup();
    try {
      const d = s.designs.create('D', 't_1');
      s.designs.putFrames(d.id, [frame('a')]);
      await s.sync.load(d.id);
      s.hold(true);
      const slow = s.sync.load(d.id, { fresh: true });
      await new Promise((r) => setTimeout(r, 10));
      const move = s.sync.commit(d.id, { label: 'Move', before: [{ key: 'a', x: 0, y: 0 }], after: [{ key: 'a', x: 70, y: 0 }] });
      await new Promise((r) => setTimeout(r, 10));
      await s.release('PATCH');
      assert.equal(await move, true);
      await s.release('GET');
      await slow;
      assert.equal(s.shown.get(d.id)!.frames[0]!.x, 70);
    } finally {
      s.cleanup();
    }
  });

  it("lets go of a refused save's hold once, so the next save's change stays on screen", async () => {
    const s = setup();
    try {
      const d = s.designs.create('D', 't_1');
      s.designs.putFrames(d.id, [frame('a')]);
      await s.sync.load(d.id);
      s.hold(true);
      // The first is refused (a title too long); the second, of the same frame, waits behind it.
      const bad = s.sync.commit(d.id, { label: 'Rename', before: [{ key: 'a', title: 'a' }], after: [{ key: 'a', title: 'x'.repeat(200) }] });
      const move = s.sync.commit(d.id, { label: 'Move', before: [{ key: 'a', x: 0, y: 0 }], after: [{ key: 'a', x: 90, y: 0 }] });
      await s.release('PATCH');
      // The refused one reloads the design; the move is still on its way, so it stays shown.
      await s.release('GET');
      assert.equal(await bad, false);
      assert.equal(s.shown.get(d.id)!.frames[0]!.x, 90);
      await s.release('PATCH');
      assert.equal(await move, true);
      assert.equal(s.shown.get(d.id)!.frames[0]!.x, 90);
      assert.equal(s.designs.frame(d.id, 'a')!.x, 90);
    } finally {
      s.cleanup();
    }
  });

  it("shows a teammate's html that a GET crossing my text edit brought, though my edit's answer comes later and is older", async () => {
    const s = setup();
    try {
      const d = s.designs.create('D', 't_1');
      s.designs.putFrames(d.id, [frame('a', '<p>agent</p>')]);
      await s.sync.load(d.id);
      s.hold(true);
      const edit = s.sync.commit(d.id, { label: 'Edit text', before: [{ key: 'a', html: '<p>agent</p>' }], after: [{ key: 'a', html: '<p>mine</p>' }] });
      await new Promise((r) => setTimeout(r, 10));
      // My edit reached the server; a teammate rewrites the frame after it.
      const cur = s.designs.frame(d.id, 'a')!;
      s.designs.ownerEdit(d.id, { frames: [{ key: 'a', html: '<p>teammate</p>', baseUpdatedAt: cur.updatedAt }] });
      // A GET sent meanwhile reaches the server after their write and is answered before my edit.
      const get = s.sync.load(d.id, { fresh: true });
      await new Promise((r) => setTimeout(r, 10));
      await s.release('GET');
      await get;
      // My edit is still on its way: it stays on screen.
      assert.equal(s.shown.get(d.id)!.frames[0]!.html, '<p>mine</p>');
      await s.release('PATCH');
      await edit;
      s.hold(false);
      // My edit's answer is older and not applied, but the screen shows what the server holds.
      assert.equal(s.shown.get(d.id)!.frames[0]!.html, '<p>teammate</p>');
      s.deliver();
      await s.idle();
      assert.equal(s.shown.get(d.id)!.frames[0]!.html, s.designs.frame(d.id, 'a')!.html);
    } finally {
      s.cleanup();
    }
  });

  it('shows a copy whose answer is older than a GET that crossed it', async () => {
    const s = setup();
    try {
      const d = s.designs.create('D', 't_1');
      s.designs.putFrames(d.id, [frame('a')]);
      await s.sync.load(d.id);
      s.hold(true);
      const dup = s.sync.duplicate(d.id, 'a');
      await new Promise((r) => setTimeout(r, 10));
      const get = s.sync.load(d.id, { fresh: true });
      await new Promise((r) => setTimeout(r, 10));
      await s.release('GET');
      await get;
      await s.release('POST');
      const copy = await dup;
      s.hold(false);
      assert.ok(copy);
      assert.deepEqual(s.shown.get(d.id)!.frames.map((f) => f.key).sort(), ['a', copy.key].sort());
    } finally {
      s.cleanup();
    }
  });
});
