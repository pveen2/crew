// node --test: tests board-scoped generation history and non-auto-pinning behavior without network calls.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { ServerMessage } from '@crew/protocol';
import { Media } from './media.ts';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const PNG_B64 = PNG_BYTES.toString('base64');

function fakeOpenAiFetch(): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'crew-media-test-'));
  const db = new DatabaseSync(':memory:');
  const messages: ServerMessage[] = [];
  const openBoards = new Set(['board-a', 'board-b']);
  const media = new Media(db, {
    broadcast: (m) => messages.push(m),
    boardFile: () => undefined,
    boardOpen: (id) => openBoards.has(id),
    env: { OPENAI_API_KEY: 'test-key' },
    fetcher: fakeOpenAiFetch(),
    dir,
  });
  return {
    media,
    messages,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function waitForReady(media: Media, ids: string[]): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (ids.every((id) => media.item(id)?.status === 'ready')) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for media items to finish');
}

describe('Media board generations', () => {
  it('keeps boardId on finished generations without auto-pinning and filters list() by board', async () => {
    const { media, messages, cleanup } = setup();
    try {
      const model = media.models().defaultImage;
      assert.ok(model);
      const boardA = await media.generate(
        { prompt: 'Golden hour bottle', model, aspectRatio: '9:16', count: 2, board: 'board-a' },
        'alice@example.com',
      );
      const boardB = await media.generate(
        { prompt: 'Minimal studio shot', model, aspectRatio: '4:5', count: 1, board: 'board-b' },
        'alice@example.com',
      );
      const standalone = await media.generate(
        { prompt: 'Standalone Create image', model, aspectRatio: '1:1', count: 1 },
        null,
      );

      await waitForReady(media, [...boardA, ...boardB, ...standalone].map((i) => i.id));

      // Finished items keep their boardId and broadcast ready media updates (no auto-pin side effects).
      for (const item of boardA) {
        const saved = media.item(item.id);
        assert.equal(saved?.status, 'ready');
        assert.equal(saved?.boardId, 'board-a');
      }
      assert.equal(messages.some((m) => m.kind === 'event'), false);

      const listA = media.list({ board: 'board-a' });
      assert.equal(listA.items.length, 2);
      assert.ok(listA.items.every((i) => i.boardId === 'board-a'));

      const listB = media.list({ board: 'board-b' });
      assert.equal(listB.items.length, 1);
      assert.equal(listB.items[0]?.boardId, 'board-b');

      const listAll = media.list({ filter: 'all' });
      assert.equal(listAll.items.length, 4);
    } finally {
      cleanup();
    }
  });
});
