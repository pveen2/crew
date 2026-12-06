// node --test: the Create tools agents use (create-tools.ts) against the real media engine, with a
// fake image provider: results tied to the thread and copied into its attachments, approvals before
// spending, what an agent may point at, and a stopped turn cancelling what it started.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { ModelReference, ProductsResponse } from '@crew/protocol';
import { createToolClashes, runCreateTool, type CreateToolContext, type CreateToolDeps } from './create-tools.ts';
import { Media } from './media.ts';
import type { ResolvedGenerationReferences } from './references.ts';
import { grantCovers, grantReleases, grantsFor, type Runtime } from './runtime.ts';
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

function setup(
  opts: {
    fetcher?: typeof fetch;
    board?: boolean;
    canReadDrafts?: boolean;
    deny?: boolean;
    sessionId?: string;
    resolveReferences?: () => Promise<ResolvedGenerationReferences>;
    onApprove?: () => void;
  } = {},
) {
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
    ...(opts.resolveReferences ? { resolveReferences: opts.resolveReferences } : {}),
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
    attachmentSize: (threadId, file) => attachmentFile(threadId, file) && statSync(join(attachments, threadId, file)).size,
    attachmentsRoot: attachments,
    syncAttachments: (threadId) => synced.push(threadId),
    approve: async (input, spends) => {
      approvals.push({ input, ...(spends ? { spends } : {}) });
      if (opts.deny && spends) throw new Error('The owner denied generate_image.');
      if (spends) opts.onApprove?.();
    },
  };
  const ctx: CreateToolContext = {
    threadId: THREAD,
    workdir,
    ...(opts.board ? { boardId: THREAD } : {}),
    canReadDrafts: Boolean(opts.canReadDrafts),
    by: 'owner@example.com',
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  };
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
    const t = setup({ sessionId: 's_specialist' });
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
        // The agent's own chat shows it too (a specialist's, when a specialist made it).
        assert.equal(saved.sessionId, 's_specialist');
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

  it('refuses a drafts/ folder that is a link to somewhere else', async () => {
    const t = setup({ canReadDrafts: true });
    try {
      rmSync(join(t.workdir, 'drafts'), { recursive: true });
      // drafts/ itself points at another thread's attachments: its files must not pass as drafts.
      symlinkSync(join(t.attachments, OTHER), join(t.workdir, 'drafts'));
      await assert.rejects(runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'x', source: 'drafts/secret.png' }, new AbortController().signal), /inside drafts/);
      assert.equal(t.approvals.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('checks the size of drafts/ images before asking, and reads them only after the owner said yes', async () => {
    const big = (mb: number) => Buffer.concat([PNG_BYTES, Buffer.alloc(Math.round(mb * 1048576))]);
    let t = setup({ canReadDrafts: true });
    try {
      writeFileSync(join(t.workdir, 'drafts', 'a.png'), big(9.5));
      writeFileSync(join(t.workdir, 'drafts', 'b.png'), big(9.5));
      writeFileSync(join(t.workdir, 'drafts', 'huge.png'), big(10.5));
      const run = (args: Record<string, unknown>) => runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'x', ...args }, new AbortController().signal);
      await assert.rejects(run({ source: 'drafts/huge.png' }), /larger than 10 MB/);
      await assert.rejects(run({ source: 'drafts/a.png', references: ['drafts/b.png'] }), /more than 18 MB together/);
      assert.equal(t.approvals.length, 0);
    } finally {
      t.cleanup();
    }
    // Removed while the owner decided: it was not read before, so the call fails instead of using it.
    t = setup({ canReadDrafts: true, onApprove: () => rmSync(join(t.workdir, 'drafts', 'mock.png')) });
    try {
      writeFileSync(join(t.workdir, 'drafts', 'mock.png'), PNG_BYTES);
      await assert.rejects(runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'x', source: 'drafts/mock.png' }, new AbortController().signal), /not found/);
      assert.equal(t.approvals.length, 1);
      assert.equal(t.media.list({ filter: 'all' }).items.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('drafts that grew past the limit together while the owner decided are refused before any is sent', async () => {
    const big = (mb: number) => Buffer.concat([PNG_BYTES, Buffer.alloc(Math.round(mb * 1048576))]);
    const t = setup({
      canReadDrafts: true,
      onApprove: () => {
        writeFileSync(join(t.workdir, 'drafts', 'a.png'), big(9.5));
        writeFileSync(join(t.workdir, 'drafts', 'b.png'), big(9.5));
      },
    });
    try {
      writeFileSync(join(t.workdir, 'drafts', 'a.png'), PNG_BYTES);
      writeFileSync(join(t.workdir, 'drafts', 'b.png'), PNG_BYTES);
      await assert.rejects(
        runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'x', source: 'drafts/a.png', references: ['drafts/b.png'] }, new AbortController().signal),
        /more than 18 MB together/,
      );
      assert.equal(t.approvals.length, 1);
      assert.equal(t.media.list({ filter: 'all' }).items.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('attachments that grew past the limit together while the owner decided are refused before any is read', async () => {
    const big = (mb: number) => Buffer.concat([PNG_BYTES, Buffer.alloc(Math.round(mb * 1048576))]);
    const t = setup({
      onApprove: () => {
        writeFileSync(join(t.attachments, THREAD, 'a.png'), big(9.5));
        writeFileSync(join(t.attachments, THREAD, 'b.png'), big(9.5));
      },
    });
    try {
      writeFileSync(join(t.attachments, THREAD, 'a.png'), PNG_BYTES);
      writeFileSync(join(t.attachments, THREAD, 'b.png'), PNG_BYTES);
      await assert.rejects(
        runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'x', source: 'attachments/a.png', references: ['attachments/b.png'] }, new AbortController().signal),
        /more than 18 MB together/,
      );
      assert.equal(t.media.list({ filter: 'all' }).items.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('a draft swapped for a FIFO while the owner decided is refused without hanging', async () => {
    const t = setup({
      canReadDrafts: true,
      onApprove: () => {
        rmSync(join(t.workdir, 'drafts', 'mock.png'));
        execFileSync('mkfifo', [join(t.workdir, 'drafts', 'mock.png')]);
      },
    });
    try {
      writeFileSync(join(t.workdir, 'drafts', 'mock.png'), PNG_BYTES);
      await assert.rejects(runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'x', source: 'drafts/mock.png' }, new AbortController().signal), /not a file|changed/);
      assert.equal(t.media.list({ filter: 'all' }).items.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('a draft swapped for a link while the owner decided is refused', async () => {
    const t = setup({
      canReadDrafts: true,
      onApprove: () => {
        rmSync(join(t.workdir, 'drafts', 'mock.png'));
        symlinkSync(join(t.attachments, OTHER, 'secret.png'), join(t.workdir, 'drafts', 'mock.png'));
      },
    });
    try {
      writeFileSync(join(t.workdir, 'drafts', 'mock.png'), PNG_BYTES);
      await assert.rejects(runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'x', source: 'drafts/mock.png' }, new AbortController().signal), /inside drafts/);
      assert.equal(t.media.list({ filter: 'all' }).items.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('stopped while products are looked up (after the owner said yes): nothing reaches the provider', async () => {
    let fetches = 0;
    const counting = (async (...a: Parameters<typeof fetch>) => {
      fetches += 1;
      return okFetch(...a);
    }) as typeof fetch;
    const stop = new AbortController();
    const t = setup({
      fetcher: counting,
      resolveReferences: async () => {
        // The owner presses Stop while the packshots load.
        stop.abort(new Error('stopped'));
        return { modelImages: [], modelNames: [], productImages: [], productCards: [], productNames: [] };
      },
    });
    try {
      await assert.rejects(runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'Bottle', products: ['gid://shopify/Product/1'] }, stop.signal), /stopped/);
      assert.equal(t.approvals.length, 1);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(fetches, 0);
      assert.equal(t.media.list({ filter: 'all' }).items.length, 0);
    } finally {
      t.cleanup();
    }
  });

  it('stopped while the owner was asked: nothing is started', async () => {
    let fetches = 0;
    const counting = (async (...a: Parameters<typeof fetch>) => {
      fetches += 1;
      return okFetch(...a);
    }) as typeof fetch;
    const stop = new AbortController();
    const t = setup({ fetcher: counting, onApprove: () => stop.abort(new Error('stopped')) });
    try {
      await assert.rejects(runCreateTool(t.deps, t.ctx, 'generate_image', { prompt: 'Bottle' }, stop.signal), /stopped/);
      assert.equal(fetches, 0);
      assert.equal(t.media.list({ filter: 'all' }).items.length, 0);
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

describe('Create and the approvals of a thread', () => {
  const plain = { alwaysAsk: false, spends: false };
  const spends = { alwaysAsk: false, spends: true };
  const ask = { alwaysAsk: true, spends: false };

  it('an earlier "approve everything" does not cover a call that spends money', () => {
    assert.equal(grantCovers(['*'], 'lead:save_artifact', plain), true);
    assert.equal(grantCovers(['*'], 'lead:generate_image', spends), false);
    assert.equal(grantCovers(['*', 'paid:lead:generate_image'], 'lead:generate_image', spends), true);
    assert.equal(grantCovers(['paid:lead:generate_image'], 'designer:generate_image', spends), false);
    assert.equal(grantCovers(['*', 'lead:post'], 'lead:post', ask), false);
  });

  it("a grant for a team's own tool of the same name never covers Create's paid one", () => {
    // The owner allowed the team's tools/generate_image.ts in this thread; a team update removed it,
    // and Crew's Create took the name: its first call still asks.
    const allowed = grantsFor('tool', { key: 'lead:generate_image', ...plain });
    assert.deepEqual(allowed, ['lead:generate_image']);
    assert.equal(grantCovers(allowed, 'lead:generate_image', plain), true);
    assert.equal(grantCovers(allowed, 'lead:generate_image', spends), false);
    // And the other way round: allowing Create's paid call does not allow a plain tool of that name.
    assert.equal(grantCovers(grantsFor('tool', { key: 'lead:generate_image', ...spends }), 'lead:generate_image', plain), false);
  });

  it('approve everything on a spending prompt allows that tool by name, and releases only its own waiting calls', () => {
    assert.deepEqual(grantsFor('all', { key: 'lead:generate_image', ...spends }), ['*', 'paid:lead:generate_image']);
    assert.deepEqual(grantsFor('all', { key: 'lead:save_artifact', ...plain }), ['*']);
    assert.deepEqual(grantsFor('tool', { key: 'lead:generate_image', ...spends }), ['paid:lead:generate_image']);
    const image = { key: 'lead:generate_image', ...spends };
    const derive = { key: 'lead:derive_media', ...spends };
    const save = { key: 'lead:save_artifact', ...plain };
    assert.equal(grantReleases('all', save, image), false);
    assert.equal(grantReleases('all', save, save), true);
    assert.equal(grantReleases('all', image, derive), false);
    assert.equal(grantReleases('all', image, { ...image }), true);
    assert.equal(grantReleases('all', image, save), true);
    assert.equal(grantReleases('tool', image, { ...image }), true);
    assert.equal(grantReleases('tool', image, derive), false);
  });

  it("a team's own tool named like a Create tool turns Create off for that agent instead of clashing", () => {
    assert.deepEqual(createToolClashes(['current_time', 'generate_image']), ['generate_image']);
    assert.deepEqual(createToolClashes(['current_time']), []);
  });
});
