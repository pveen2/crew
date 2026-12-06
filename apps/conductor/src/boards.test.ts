// node --test: a board only goes away with Close board. Mark done (from any app) is refused for one,
// on a team server only whoever made a board closes it, and Boards › Closed lists every closed
// board, not just those among the newest done threads.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'crew-boards-'));
process.env.CREW_HOME = home;
process.env.CREW_TEAM_DIR = resolve(import.meta.dirname, '../../../crew');

const { Store } = await import('./db.ts');
const { Runtime, Refused } = await import('./runtime.ts');
const { startServer } = await import('./server.ts');

after(() => rmSync(home, { recursive: true, force: true }));

const store = new Store(join(home, 'crew.db'));
const runtime = new Runtime(store);
after(() => store.db.close());

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const ann = 'ann@example.com';
const bob = 'bob@example.com';

function refusedWith(status: number) {
  return (err: unknown) => err instanceof Refused && err.status === status;
}

describe('closing a board', () => {
  it('refuses Mark done for a board, from any client', async () => {
    const board = await runtime.createBoard('Shoes', ann);
    assert.throws(() => runtime.archiveThread(board.id), refusedWith(409));
    assert.equal(store.thread(board.id)?.archived, false);

    const token = 'x'.repeat(40);
    const server = await startServer(runtime, { port: 0, token });
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/threads/${board.id}/archive`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /Close board/);
      assert.equal(store.thread(board.id)?.archived, false);

      // Close board is the way, and Reopen board brings it back (no people on a Mac: anyone may).
      const close = await fetch(`http://127.0.0.1:${port}/api/boards/${board.id}/close`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      assert.equal(close.status, 200);
      assert.equal(store.thread(board.id)?.archived, true);
      const closed = (await (await fetch(`http://127.0.0.1:${port}/api/boards?closed=1`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
        boards: Array<{ id: string }>;
      };
      assert.ok(closed.boards.some((b) => b.id === board.id));
      const reopen = await fetch(`http://127.0.0.1:${port}/api/boards/${board.id}/reopen`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      assert.equal(reopen.status, 200);
      assert.equal(store.thread(board.id)?.archived, false);
    } finally {
      server.close();
    }
  });

  it('lets only whoever made a board close it on a team server', async () => {
    const board = await runtime.createBoard('Packaging', ann);
    assert.equal(runtime.mayCloseBoard(board.id, bob), false);
    assert.throws(() => runtime.closeBoard(board.id, bob), refusedWith(403));
    assert.equal(store.thread(board.id)?.archived, false);
    runtime.closeBoard(board.id, 'Ann@Example.com');
    assert.equal(store.thread(board.id)?.archived, true);
    // Anyone may reopen it.
    runtime.reopenBoard(board.id);
    assert.equal(store.thread(board.id)?.archived, false);
    // A thread is not a board: Close board does not close it.
    const t = store.activeThreads().find((x) => !x.board);
    if (t) assert.throws(() => runtime.closeBoard(t.id, ann), refusedWith(404));
  });

  it('refuses pins on a closed board', async () => {
    const board = await runtime.createBoard('Closed one', ann);
    runtime.closeBoard(board.id, ann);
    await assert.rejects(runtime.pin({ board: board.id, raw: { data: PNG, mime: 'image/png', name: 'a.png' } }, ann), /closed/);
  });

  it('lists every closed board, also past the newest 200 done threads', async () => {
    const board = await runtime.createBoard('Old inspiration', ann);
    runtime.closeBoard(board.id, ann);
    store.db.prepare('UPDATE threads SET updated_at = 1 WHERE id = ?').run(board.id);
    const now = Date.now();
    for (let i = 0; i < 205; i++) {
      store.insertThread({ id: `t_done${i}`, title: `Done ${i}`, status: 'idle', rootSessionId: 'none', createdAt: now, updatedAt: now + i, archived: true, benched: [] });
    }
    assert.ok(!store.recentDoneThreads(200).some((t) => t.id === board.id));
    assert.ok(runtime.closedBoards().some((b) => b.id === board.id && b.archived && b.board));
  });
});
