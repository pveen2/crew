// node --test: a board is an object of its own. Boards from before (threads with board = 1, pins as
// events) move over once, keeping their ids, pins and closed state; their thread becomes the board's
// first thread. Marking a board's thread done finishes only that thread; only Close board closes the
// board, on a team server only by whoever made it. A thread started on a board sees all its pins.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import type { Pin } from '@crew/protocol';

const home = mkdtempSync(join(tmpdir(), 'crew-boards-'));
process.env.CREW_HOME = home;
process.env.CREW_TEAM_DIR = resolve(import.meta.dirname, '../../../crew');

const { Store } = await import('./db.ts');
const { Runtime, Refused } = await import('./runtime.ts');
const { startServer } = await import('./server.ts');
const { paths } = await import('./config.ts');

after(() => rmSync(home, { recursive: true, force: true }));

const store = new Store(join(home, 'crew.db'));
const runtime = new Runtime(store);
after(() => store.db.close());

// No agent runs in these tests: turns and titles are only recorded.
const turns: Array<{ sessionId: string; prompt: string; images: string[] }> = [];
Object.assign(runtime as object, {
  enqueueTurn: (sessionId: string, prompt: string, opts: { images?: string[] } = {}) => {
    turns.push({ sessionId, prompt, images: opts.images ?? [] });
    return Promise.resolve({});
  },
  autoTitle: async () => undefined,
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const ann = 'ann@example.com';
const bob = 'bob@example.com';

function refusedWith(status: number) {
  return (err: unknown) => err instanceof Refused && err.status === status;
}

/** A board as builds before this one made it: a thread with board = 1, its pins as events in its root session. */
function legacyBoard(db: InstanceType<typeof Store>, id: string, opts: { title: string; archived?: boolean; pins: string[]; unpin?: string[] }): void {
  const now = Date.now();
  const sessionId = `s_${id}`;
  db.db
    .prepare('INSERT INTO threads (id, title, status, root_session_id, created_at, updated_at, archived, benched, created_by, board) VALUES (?,?,?,?,?,?,?,?,?,1)')
    .run(id, opts.title, 'idle', sessionId, now, now + 5, opts.archived ? 1 : 0, '[]', ann);
  db.insertSession({
    id: sessionId, threadId: id, role: 'gm', engine: 'claude', model: 'test', reasoning: null, status: 'idle',
    engineSessionId: null, engineSessionStarted: false, parentSessionId: null, depth: 0, workdir: join(home, 'sessions', sessionId), createdAt: now, updatedAt: now,
  } as never);
  mkdirSync(join(paths.attachments, id), { recursive: true });
  for (const file of opts.pins) {
    writeFileSync(join(paths.attachments, id, file), PNG);
    const pin: Pin = { file, name: file, mime: 'image/png', size: PNG.length, by: ann, source: { url: `https://example.com/${file}` } };
    db.insertEvent({ type: 'pin', pin, threadId: id, sessionId, turnId: null, ts: now } as never);
  }
  for (const file of opts.unpin ?? []) db.insertEvent({ type: 'unpin', file, threadId: id, sessionId, turnId: null, ts: now } as never);
}

describe('boards from before move to their own table', () => {
  const file = join(home, 'legacy.db');
  // An older database: built here, then its boards migration marked as not run yet.
  const old = new Store(file);
  legacyBoard(old, 't_open', { title: 'Spring', pins: ['aa0001-one.png', 'aa0002-two.png', 'aa0003-three.png'], unpin: ['aa0002-two.png'] });
  legacyBoard(old, 't_closed', { title: 'Old ideas', archived: true, pins: ['bb0001-one.png'] });
  old.insertThread({ id: 't_plain', title: 'Just a thread', status: 'idle', rootSessionId: 'none', createdAt: 1, updatedAt: 1, archived: false, benched: [] });
  old.db.prepare("DELETE FROM migrations WHERE name = 'boards-out-of-threads'").run();
  old.db.close();

  const migrated = new Store(file);
  after(() => migrated.db.close());

  it('keeps each board’s id, title, maker and closed state', () => {
    const open = migrated.board('t_open');
    assert.equal(open?.title, 'Spring');
    assert.equal(open?.createdBy, ann);
    assert.equal(open?.closedAt, null);
    const closed = migrated.board('t_closed');
    assert.ok(closed && closed.closedAt !== null);
    assert.deepEqual(migrated.boards().map((b) => b.id), ['t_open']);
    assert.deepEqual(migrated.boards({ closed: true }).map((b) => b.id), ['t_closed']);
    assert.equal(migrated.board('t_plain'), undefined);
  });

  it('backfills the pins as they stood, oldest first, with where they came from', () => {
    const pins = migrated.pinsOf('t_open');
    assert.deepEqual(pins.map((p) => p.file), ['aa0001-one.png', 'aa0003-three.png']);
    assert.equal(pins[0]!.source?.url, 'https://example.com/aa0001-one.png');
    assert.equal(pins[0]!.by, ann);
    assert.deepEqual(migrated.pinsOf('t_closed').map((p) => p.file), ['bb0001-one.png']);
  });

  it('makes the old thread the board’s first thread, as it was', () => {
    const t = migrated.thread('t_open');
    assert.equal(t?.boardId, 't_open');
    assert.equal(t?.archived, false);
    assert.equal(migrated.thread('t_closed')?.archived, true);
    assert.equal(migrated.thread('t_plain')?.boardId, undefined);
    assert.equal(Number(migrated.db.prepare('SELECT COUNT(*) AS n FROM threads WHERE board = 1').get()!.n), 0);
    assert.deepEqual(migrated.threadsOfBoard('t_open').map((x) => x.id), ['t_open']);
  });

  it('runs once, and changes nothing when run again', () => {
    assert.equal(migrated.moveBoardThreads(), 0);
    // Even with the old flag back on a row (a crash between steps): pins are not doubled.
    migrated.db.prepare("UPDATE threads SET board = 1 WHERE id = 't_open'").run();
    assert.equal(migrated.moveBoardThreads(), 1);
    assert.deepEqual(migrated.pinsOf('t_open').map((p) => p.file), ['aa0001-one.png', 'aa0003-three.png']);
    // Started again: still two boards, pins not doubled.
    const again = new Store(file);
    assert.equal(Number(again.db.prepare('SELECT COUNT(*) AS n FROM boards').get()!.n), 2);
    assert.equal(again.pinsOf('t_open').length, 2);
    again.db.close();
  });

  it('keeps pinned files readable where they were', () => {
    // The runtime's store is a different database, but files are by board id in the same folder.
    assert.ok(runtime.attachmentPath('t_open', 'aa0001-one.png'));
  });
});

describe('a board and its threads', () => {
  it('starts a thread on a board with picked pins, and its agent sees every pin', async () => {
    const board = runtime.createBoard('Shoes', ann);
    const one = await runtime.pin({ board: board.id, raw: { data: PNG, mime: 'image/png', name: 'red.png' } }, ann);
    const two = await runtime.pin({ board: board.id, raw: { data: PNG, mime: 'image/png', name: 'blue.png' } }, bob);
    assert.equal(runtime.boardDetail(board.id)?.board.pins.count, 2);

    turns.length = 0;
    const t = await runtime.createBoardThread(board.id, { text: 'What do these have in common?', pins: [one.pin.file] }, ann);
    assert.equal(t.boardId, board.id);
    assert.equal(turns.length, 1);
    // Every pin is listed for the agent; the picked one goes along as an image, from the thread's own folder.
    assert.match(turns[0]!.prompt, /started from the board "Shoes"/);
    assert.ok(turns[0]!.prompt.includes(`attachments/${one.pin.file}`) && turns[0]!.prompt.includes(`attachments/${two.pin.file}`));
    assert.deepEqual(turns[0]!.images, [one.pin.file]);
    assert.ok(existsSync(join(paths.attachments, t.id, one.pin.file)));
    const message = store.eventsOfThread(t.id).find((e) => e.type === 'message');
    assert.equal(message?.type === 'message' && message.attachments?.[0]?.file, one.pin.file);

    // The agent's folder gets the board's pins as well as the thread's own files.
    const workdir = join(home, 'sessions', 'w_check');
    mkdirSync(workdir, { recursive: true });
    (runtime as unknown as { syncFiles: (t: string, w: string) => void }).syncFiles(t.id, workdir);
    assert.deepEqual(readdirSync(join(workdir, 'attachments')).sort(), [one.pin.file, two.pin.file].sort());

    // A second thread is just a new thread (a clean start), on the same board.
    const t2 = await runtime.createBoardThread(board.id, { title: 'Hero shot' }, ann);
    assert.equal(t2.title, 'Hero shot');
    assert.deepEqual(runtime.boardDetail(board.id)?.threads.map((x) => x.id).sort(), [t.id, t2.id].sort());
  });

  it('marks a board’s thread done without closing the board', async () => {
    const board = runtime.createBoard('Packaging', ann);
    const t = await runtime.createBoardThread(board.id, { title: 'Ideas' }, ann);
    runtime.archiveThread(t.id);
    assert.equal(store.thread(t.id)?.archived, true);
    assert.equal(store.board(board.id)?.closedAt, null);
    assert.ok(runtime.boards().some((b) => b.id === board.id));
  });

  it('closes a board only with Close board, by its maker, and reopens it', async () => {
    const board = runtime.createBoard('Campaign', ann);
    assert.equal(runtime.mayCloseBoard(board.id, bob), false);
    assert.throws(() => runtime.closeBoard(board.id, bob), refusedWith(403));
    assert.equal(store.board(board.id)?.closedAt, null);

    const token = 'x'.repeat(40);
    const server = await startServer(runtime, { port: 0, token });
    try {
      const { port } = server.address() as AddressInfo;
      const call = (method: string, path: string, body?: unknown) =>
        fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      // No people on a Mac: anyone may close it.
      assert.equal((await call('POST', `/api/boards/${board.id}/close`)).status, 200);
      assert.ok(store.board(board.id)?.closedAt);
      const closed = (await (await call('GET', '/api/boards?closed=1')).json()) as { boards: Array<{ id: string; closedAt: number | null }> };
      assert.ok(closed.boards.some((b) => b.id === board.id && b.closedAt));
      // Closed: no pins, no new threads.
      await assert.rejects(runtime.pin({ board: board.id, raw: { data: PNG, mime: 'image/png', name: 'a.png' } }, ann), /closed/);
      assert.equal((await call('POST', `/api/boards/${board.id}/threads`, { title: 'Late' })).status, 409);
      assert.equal((await call('POST', `/api/boards/${board.id}/reopen`)).status, 200);
      assert.equal(store.board(board.id)?.closedAt, null);
      const detail = (await (await call('GET', `/api/boards/${board.id}`)).json()) as { board: { title: string }; pins: unknown[]; threads: unknown[] };
      assert.equal(detail.board.title, 'Campaign');
      const renamed = (await (await call('POST', `/api/boards/${board.id}/title`, { title: '  Spring   campaign ' })).json()) as { title: string };
      assert.equal(renamed.title, 'Spring campaign');
    } finally {
      server.close();
    }
  });

  it('lists every closed board, however many done threads there are', () => {
    const board = runtime.createBoard('Long ago', ann);
    runtime.closeBoard(board.id, ann);
    store.db.prepare('UPDATE boards SET updated_at = 1 WHERE id = ?').run(board.id);
    const now = Date.now();
    for (let i = 0; i < 205; i++) {
      store.insertThread({ id: `t_done${i}`, title: `Done ${i}`, status: 'idle', rootSessionId: 'none', createdAt: now, updatedAt: now + i, archived: true, benched: [] });
    }
    assert.ok(runtime.closedBoards().some((b) => b.id === board.id));
  });
});
