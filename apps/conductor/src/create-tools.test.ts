// node --test: the Create tools agents use (create-tools.ts) against the real media engine, with a
// fake image provider: results tied to the thread and copied into its attachments, approvals before
// spending, what an agent may point at, and a stopped turn cancelling what it started.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { ModelReference, ProductsResponse } from '@crew/protocol';
import { runCreateTool, type CreateToolContext, type CreateToolDeps } from './create-tools.ts';
import { Media } from './media.ts';
import type { Runtime } from './runtime.ts';
import { startServer } from './server.ts';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const PNG_B64 = PNG_BYTES.toString('base64');

const okFetch = (async () =>
  new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

/** Never answers until the call is aborted. */
const hangingFetch = ((_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
  })) as unknown as typeof fetch;

const THREAD = 't_chat1';
const OTHER = 't_other';

function setup(opts: { fetcher?: typeof fetch; board?: boolean; canReadDrafts?: boolean; deny?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'crew-create-tools-'));
  const attachments = join(root, 'attachments');
  const workdir = join(root, 'work');
  mkdirSync(join(attachments, THREAD), { recursive: true });
  mkdirSync(join(attachments, OTHER), { recursive: true });
  mkdirSync(join(workdir, 'drafts'), { recursive: true });
  writeFileSync(join(attachments, THREAD, 'photo.png'), PNG_BYTES);
  writeFileSync(join(attachments, OTHER, 'secret.png'), PNG_BYTES);
  const attachmentFile = (threadId: string, file: string) => {
    if (!/^[\w-]+$/.test(threadId) || !/^[\w.-]+$/.test(file) || file.startsWith('.')) return undefined;
    const p = join(attachments, threadId, file);
    return existsSync(p) ? { mime: 'image/png', data: readFileSync(p) } : undefined;
  };
  const db = new DatabaseSync(':memory:');
  const media = new Media(db, {
    broadcast: () => undefined,
    boardFile: () => undefined,
    boardOpen: (id) => id === THREAD && Boolean(opts.board),
    threadFile: attachmentFile,
    threadOpen: (id) => id === THREAD,
    env: { OPENAI_API_KEY: 'test-key' },
    fetcher: opts.fetcher ?? okFetch,
    dir: join(root, 'media'),
  });
  const approvals: Array<{ input: Record<string, unknown>; spends?: { title: string } }> = [];
  const synced: string[] = [];
  const models: ModelReference[] = [{ id: 'mod_1', slug: 'ava', name: 'Ava' } as ModelReference];
  const deps: CreateToolDeps = {
    media,
    references: {
      listModels: () => models,
      listProducts: async () => ({ products: [] }) as unknown as ProductsResponse,
    },
    attachmentFile,
    attachmentsRoot: attachments,
    syncAttachments: (threadId) => synced.push(threadId),
    approve: async (input, spends) => {
      approvals.push({ input, ...(spends ? { spends } : {}) });
      if (opts.deny && spends) throw new Error('The owner denied generate_image.');
    },
  };
  const ctx: CreateToolContext = { threadId: THREAD, workdir, board: Boolean(opts.board), canReadDrafts: Boolean(opts.canReadDrafts), by: 'owner@example.com' };
  return {
    media,
    deps,
    ctx,
    root,
    attachments,
    workdir,
    approvals,
    synced,
    cleanup: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const parse = (r: unknown) => {
  assert.equal(typeof r, 'object');
  const res = r as { text: string; images?: Array<{ data: string; mimeType: string }> };
  return { ...res, json: JSON.parse(res.text) as { items: Array<{ id: string; status: string; file?: string; error?: string }>; note: string } };
};

describe('Create tools for agents', () => {
  it('generate_image asks before spending, makes the images in this thread, copies them into attachments and returns them inline', async () => {
    const t = setup();
    try {
      const signal = new AbortController().signal;
      const r = parse(await runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'A bottle on sand', count: 2, aspectRatio: '1:1', source: 'attachments/photo.png' }, signal));
      assert.equal(t.approvals.length, 1);
      assert.match(t.approvals[0]!.spends!.title, /^Spends money: edit 2 images, 1:1/);
      assert.equal(r.json.items.length, 2);
      assert.ok(r.json.items.every((i) => i.status === 'ready'));
      assert.equal(r.images?.length, 2);
      assert.equal(r.images?.[0]?.mimeType, 'image/png');
      assert.equal(r.images?.[0]?.data, PNG_B64);
      for (const item of r.json.items) {
        assert.equal(item.file, `attachments/create-${item.id}.png`);
        assert.deepEqual(readFileSync(join(t.attachments, THREAD, `create-${item.id}.png`)), PNG_BYTES);
        // Tied to the chat (the app shows it there), not to a board.
        const saved = t.media.item(item.id)!;
        assert.equal(saved.threadId, THREAD);
        assert.equal(saved.boardId, undefined);
      }
      assert.deepEqual(t.synced, [THREAD]);
      assert.equal(t.media.list({ thread: THREAD }).items.length, 2);
      assert.equal(t.media.list({ thread: OTHER }).items.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('on a board, results belong to the board as well', async () => {
    const t = setup({ board: true });
    try {
      const r = parse(await runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'Moodboard shot' }, new AbortController().signal));
      const item = t.media.item(r.json.items[0]!.id)!;
      assert.equal(item.boardId, THREAD);
      assert.equal(item.threadId, THREAD);
      assert.equal(t.media.list({ board: THREAD }).items.length, 1);
    } finally {
      t.cleanup();
    }
  });

  it('makes nothing when the owner denies it', async () => {
    const t = setup({ deny: true });
    try {
      await assert.rejects(runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'Denied' }, new AbortController().signal), /denied/);
      assert.equal(t.media.list({ filter: 'all' }).items.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('checks what the agent points at before asking the owner', async () => {
    const t = setup();
    try {
      const run = (args: Record<string, unknown>) => runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'x', ...args }, new AbortController().signal);
      await assert.rejects(run({ source: 'attachments/../t_other/secret.png' }), /not found/);
      await assert.rejects(run({ source: '../t_other/secret.png' }), /not found/);
      await assert.rejects(run({ source: 'secret.png' }), /not in this thread/);
      await assert.rejects(run({ source: '/etc/passwd' }), /not found/);
      await assert.rejects(run({ source: 'drafts/a.png' }), /no drafts\/ folder/);
      await assert.rejects(run({ source: 'm_missing' }), /not found/);
      await assert.rejects(run({ models: ['@nobody'] }), /Unknown model: @nobody\. Saved models: @ava/);
      await assert.rejects(run({ model: 'not-a-model' }), /Unknown image model/);
      assert.equal(t.approvals.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('reads a drafts/ image only from inside drafts/, and only a real image', async () => {
    const t = setup({ canReadDrafts: true });
    try {
      const run = (source: string) => runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'x', source }, new AbortController().signal);
      writeFileSync(join(t.workdir, 'drafts', 'note.png'), 'not an image');
      symlinkSync(join(t.attachments, OTHER, 'secret.png'), join(t.workdir, 'drafts', 'link.png'));
      writeFileSync(join(t.workdir, 'drafts', 'mock.png'), PNG_BYTES);
      await assert.rejects(run('drafts/note.png'), /not a PNG, JPEG or WebP/);
      await assert.rejects(run('drafts/link.png'), /inside drafts/);
      await assert.rejects(run('drafts/../../attachments/t_other/secret.png'), /inside drafts/);
      const r = parse(await run('drafts/mock.png'));
      assert.equal(r.json.items[0]?.status, 'ready');
    } finally {
      t.cleanup();
    }
  });

  it('a stopped turn cancels what it started, without leaving it running', async () => {
    const t = setup({ fetcher: hangingFetch });
    try {
      const stop = new AbortController();
      const call = runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'Slow one' }, stop.signal);
      // Started and waiting on the provider.
      const deadline = Date.now() + 2000;
      while (!t.media.list({ thread: THREAD }).items.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      const [item] = t.media.list({ thread: THREAD }).items;
      assert.equal(item?.status, 'pending');
      stop.abort(new Error('stopped'));
      await assert.rejects(call, /stopped/);
      const until = Date.now() + 2000;
      while (t.media.item(item!.id)?.status === 'pending' && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
      assert.equal(t.media.item(item!.id)?.status, 'failed');
    } finally {
      t.cleanup();
    }
  });

  it('inspect_media shows an existing image without asking to spend; derive_media asks', async () => {
    const t = setup();
    try {
      const made = parse(await runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'Base' }, new AbortController().signal));
      const id = made.json.items[0]!.id;
      t.approvals.length = 0;
      const seen = parse(await runCreateTool(t.deps, t.ctx, 'inspect_media', { mediaId: id }, new AbortController().signal));
      assert.equal(seen.images?.length, 1);
      assert.equal(t.approvals.length, 1);
      assert.equal(t.approvals[0]!.spends, undefined);
      const up = parse(await runCreateTool(t.deps, t.ctx, 'derive_media', { mediaId: id, task: 'upscale' }, new AbortController().signal));
      assert.match(t.approvals[1]!.spends!.title, /^Spends money: a 4K upscale of Base/);
      assert.equal(up.json.items[0]?.status, 'ready');
      assert.equal(t.media.item(up.json.items[0]!.id)?.threadId, THREAD);
      const opts = JSON.parse((await runCreateTool(t.deps, t.ctx, 'list_create_options', {}, new AbortController().signal)) as string) as {
        defaultImageModel: string;
        threadMedia: unknown[];
      };
      assert.ok(opts.defaultImageModel);
      assert.equal(opts.threadMedia.length, 2);
    } finally {
      t.cleanup();
    }
  });
});

describe('Create over HTTP', () => {
  it('hands a tool answer with images to the bridge, and lists a thread\'s media only for those who can see it', async () => {
    const listed: Array<Record<string, unknown>> = [];
    const stubRuntime = {
      subscribe: () => () => {},
      checkBridgeToken: (sessionId: string, token: string) => sessionId === 's_1' && token === 'bridge',
      handleTool: async () => ({ text: '{"items":[]}', images: [{ data: PNG_B64, mimeType: 'image/png' }] }),
      canSee: (id: string) => id === THREAD,
      isDm: () => false,
      media: {
        list: (opts: Record<string, unknown>) => {
          listed.push(opts);
          return { items: [], more: false, cursor: null };
        },
        models: () => ({ image: [], defaultImage: null, video: false }),
        counts: () => ({ all: 0, saved: 0, videos: 0 }),
      },
    } as unknown as Runtime;
    const token = 'test-token-for-create-tools-123456789';
    const server = await startServer(stubRuntime, { port: 0, token });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const tool = await fetch(`${base}/internal/tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-crew-bridge': 'bridge' },
        body: JSON.stringify({ sessionId: 's_1', tool: 'generate_image', args: { prompt: 'x' } }),
      });
      assert.equal(tool.status, 200);
      assert.deepEqual(await tool.json(), { text: '{"items":[]}', images: [{ data: PNG_B64, mimeType: 'image/png' }] });

      const auth = { authorization: `Bearer ${token}` };
      const hidden = await fetch(`${base}/api/media?thread=${OTHER}`, { headers: auth });
      assert.equal(hidden.status, 404);
      const mine = await fetch(`${base}/api/media?thread=${THREAD}`, { headers: auth });
      assert.equal(mine.status, 200);
      assert.equal(listed.at(-1)?.thread, THREAD);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
