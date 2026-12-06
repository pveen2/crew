// Crew's built-in Create, as tools for agents: an agent asked for images (or a video) makes them
// here, with the same engine as the Create page, instead of sending the owner to another studio.
// Results are tied to the thread (the app shows them in its chat as they finish), copied into the
// thread's attachments/ folder (so every agent in the thread can use them), and returned inline so
// the agent can look at them before it answers.

import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import type { DeriveMediaRequest, GenerateImagesRequest, MediaImageSize, MediaItem, MediaRatio, MediaRef, MediaVideoResolution, ProductsResponse, ModelReference } from '@crew/protocol';
import type { Media } from './media.ts';

export interface ToolImage {
  data: string;
  mimeType: string;
}

/** What a Crew tool answers: plain text, or text with images the agent sees inline. */
export type ToolResult = string | { text: string; images?: ToolImage[] };

/** The Crew tools that make or show Create media. */
export const CREATE_TOOLS = new Set(['list_create_options', 'generate_image', 'derive_media', 'inspect_media']);

/** The agent's own tools (tools/<name>.ts) named like a Create tool: then the team's wins and Create is off for that agent. */
export function createToolClashes(toolNames: readonly string[]): string[] {
  return toolNames.filter((n) => CREATE_TOOLS.has(n));
}

/** Images bigger than this are not sent inline (model APIs cap an image at about 5 MB of base64). */
export const MAX_INLINE_IMAGE_BYTES = 3.5 * 1024 * 1024;
/** At most this many images, and bytes, inline in one answer. */
export const MAX_INLINE_IMAGES = 4;
export const MAX_INLINE_TOTAL_BYTES = 10 * 1024 * 1024;
/** One image an agent works from (as Create allows). */
const MAX_REF_BYTES = 10 * 1024 * 1024;
/** All the images of one request together (as Create allows: Google takes up to 20 MB). */
const MAX_REFS_TOTAL = 18 * 1024 * 1024;

const OUT_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};

export interface CreateToolDeps {
  media: Pick<Media, 'models' | 'list' | 'item' | 'file' | 'generate' | 'derive' | 'waitForJob' | 'cancelPending'>;
  references: {
    listModels(): ModelReference[];
    listProducts(): Promise<ProductsResponse>;
  };
  /** The size of a file in the thread's attachments folder (not read), or undefined. */
  attachmentSize(threadId: string, file: string): number | undefined;
  /** Where the thread's attachments live (one folder per thread). */
  attachmentsRoot: string;
  /** After new files went into the thread's attachments: copy them into the agent's folder. */
  syncAttachments(threadId: string, workdir: string): void;
  /** A pin's size on a board (undefined: not on it). Board threads' agents can use the board's pins. */
  boardPinSize?(boardId: string, file: string): number | undefined;
  /**
   * Asked before anything runs: the agent's approval policy, and for a call that spends money
   * (`spends`), the owner's OK unless they allowed it for this thread.
   */
  approve(input: Record<string, unknown>, spends: { title: string } | undefined): Promise<void>;
}

export interface CreateToolContext {
  threadId: string;
  workdir: string;
  /** The board the thread was started from: results also belong to it (ready to pin), and its pins can be used. */
  boardId?: string;
  /** The agent may read its drafts/ folder. */
  canReadDrafts: boolean;
  /** Who the results are made for (the thread's owner). */
  by: string | null;
  /** The agent's session: its chat shows what it made. */
  sessionId?: string;
}

export async function runCreateTool(
  deps: CreateToolDeps,
  ctx: CreateToolContext,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolResult> {
  switch (tool) {
    case 'list_create_options':
      await deps.approve(args, undefined);
      return listCreateOptions(deps, ctx, args);
    case 'generate_image':
      return generateImage(deps, ctx, args, signal);
    case 'derive_media':
      return deriveMedia(deps, ctx, args, signal);
    case 'inspect_media':
      await deps.approve(args, undefined);
      return inspectMedia(deps, ctx, args);
    default:
      throw new Error(`Unknown tool ${tool}`);
  }
}

// ---------------------------------------------------------------------------

function brief(item: MediaItem) {
  return {
    id: item.id,
    kind: item.kind,
    task: item.task,
    status: item.status,
    model: item.model,
    aspectRatio: item.aspectRatio,
    ...(item.imageSize ? { imageSize: item.imageSize } : {}),
    prompt: item.prompt.slice(0, 160),
    ...(item.error ? { error: item.error } : {}),
  };
}

async function listCreateOptions(deps: CreateToolDeps, ctx: CreateToolContext, args: Record<string, unknown>): Promise<string> {
  const models = deps.media.models();
  const savedModels = deps.references.listModels().map((m) => ({ id: m.id, slug: `@${m.slug}`, name: m.name, ...(m.notes ? { notes: m.notes } : {}) }));
  const query = typeof args.productQuery === 'string' ? args.productQuery.trim().toLowerCase() : '';
  const prodRes = await deps.references.listProducts();
  const products = prodRes.products
    .filter((p) => !query || p.title.toLowerCase().includes(query) || p.handle.toLowerCase().includes(query) || (p.subtitle?.toLowerCase().includes(query) ?? false))
    .slice(0, 50)
    .map((p) => ({
      id: p.id,
      handle: `@${p.handle}`,
      title: p.title,
      ...(p.size ? { size: p.size } : {}),
      ...(p.format ? { format: p.format } : {}),
      packshots: p.packshots.length,
    }));
  // This thread's own (not another thread's on the same board).
  const threadMedia = deps.media.list({ thread: ctx.threadId }).items.filter((i) => (i.threadId ?? i.boardId) === ctx.threadId).slice(0, 12).map(brief);
  const recentMedia = args.includeRecent === true ? deps.media.list({ filter: 'all' }).items.slice(0, 12).map(brief) : undefined;
  return JSON.stringify(
    {
      imageModels: models.image.map((m) => ({ id: m.id, label: m.label })),
      defaultImageModel: models.defaultImage,
      video: models.video,
      savedModels,
      products,
      totalProducts: prodRes.products.length,
      ...(prodRes.error ? { productsError: prodRes.error } : {}),
      threadMedia,
      ...(recentMedia ? { recentMedia } : {}),
    },
    null,
    2,
  );
}

/** PNG, JPEG or WebP by their first bytes (a drafts/ file has no trusted type). */
export function sniffImageMime(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return undefined;
}

/** An image the agent named, checked; its bytes are read only after the owner said yes. */
export interface CheckedImage {
  bytes: number;
  /** After the owner's OK: checked again and held open (its size now), not read yet. */
  open(): OpenedImage;
}

export interface OpenedImage {
  bytes: number;
  /** Read it (once), and let go of it. */
  load(): MediaRef;
  /** Let go of it without reading. */
  close(): void;
}

/**
 * An image the agent names: a Create id (m_...), a file in this thread's attachments/ (or, on a
 * board thread, one of the board's pins), or, for an agent that writes drafts, a file in its drafts/ folder. Nothing else:
 * no other thread's files, and nothing outside drafts/.
 */
export function checkImageRef(deps: CreateToolDeps, ctx: CreateToolContext, raw: string): CheckedImage {
  const value = raw.trim();
  if (!value) throw new Error('An image reference cannot be empty.');
  const tooBig = (bytes: number) => {
    if (bytes > MAX_REF_BYTES) throw new Error(`"${value}" is larger than ${MAX_REF_BYTES / 1048576} MB.`);
  };
  // Create items and attachments are sized here (not read) and read by Create itself, which checks
  // them again. After the owner's OK they are sized again: they may have changed meanwhile.
  const byCreate = (size: () => number, ref: MediaRef): CheckedImage => {
    const bytes = size();
    tooBig(bytes);
    return {
      bytes,
      open: () => {
        const now = size();
        tooBig(now);
        return { bytes: now, load: () => ref, close: () => undefined };
      },
    };
  };
  if (/^m_[\w-]+$/.test(value)) {
    return byCreate(() => {
      const item = deps.media.item(value);
      if (!item) throw new Error(`Create item "${value}" was not found.`);
      return item.size ?? 0;
    }, { media: value });
  }
  const att = /^(?:\.\/)?(?:attachments\/)?([\w][\w.-]*)$/.exec(value);
  if (att) {
    const file = att[1]!;
    // A pin of the thread's board (in the agent's attachments/ too) when the thread has no such file of its own.
    const onBoard = ctx.boardId && deps.attachmentSize(ctx.threadId, file) === undefined && deps.boardPinSize?.(ctx.boardId, file) !== undefined ? ctx.boardId : undefined;
    return byCreate(() => {
      const size = onBoard ? deps.boardPinSize?.(onBoard, file) : deps.attachmentSize(ctx.threadId, file);
      if (size === undefined) throw new Error(`"${value}" is not in this thread's attachments/.`);
      return size;
    }, onBoard ? { board: onBoard, file } : { thread: ctx.threadId, file });
  }
  const draft = /^(?:\.\/)?drafts\/(.+)$/.exec(value);
  if (draft) {
    if (!ctx.canReadDrafts) throw new Error('You have no drafts/ folder. Use an attachments/<file> path or a Create id (m_...).');
    const rel = draft[1]!;
    const first = openDraft(ctx, rel, value);
    try {
      tooBig(first.size);
      if (!sniffImageMime(readFrom(first.fd, Math.min(12, first.size)))) throw new Error(`"${value}" is not a PNG, JPEG or WebP image.`);
    } finally {
      closeSync(first.fd);
    }
    return {
      bytes: first.size,
      open: () => {
        // Opened again after the owner's OK (the file may have changed meanwhile) and read from
        // this same open file, so what is checked is what is read.
        const { fd, size, name } = openDraft(ctx, rel, value);
        let closed = false;
        const close = () => {
          if (!closed) closeSync(fd);
          closed = true;
        };
        try {
          tooBig(size);
        } catch (err) {
          close();
          throw err;
        }
        return {
          bytes: size,
          close,
          load: () => {
            try {
              const data = readFrom(fd, size);
              const mime = sniffImageMime(data);
              if (!mime) throw new Error(`"${value}" is not a PNG, JPEG or WebP image.`);
              return { upload: { name, mime, data: data.toString('base64') } };
            } finally {
              close();
            }
          },
        };
      },
    };
  }
  throw new Error(`Image "${value}" was not found. Use attachments/<file> from this thread, a Create id (m_...), or drafts/<path>.`);
}

/**
 * Opens a file inside the agent's drafts/ folder. The folder is found from the session's own folder
 * and must be a real folder there (not a link to somewhere else); the file, links followed, must
 * stay in it. The file is opened without following a link and without blocking (a FIFO swapped in
 * must not hang the conductor), must be a regular file, and must be the very file checked (same
 * device and inode). After the open, the path is resolved again and must still lead, inside drafts/,
 * to that same file: a folder on the way swapped for a link is caught. Node has no openat, so this
 * narrows the window between check and open rather than closing it.
 */
export function openDraft(ctx: Pick<CreateToolContext, 'workdir'>, rel: string, value: string): { fd: number; size: number; name: string } {
  let draftsDir: string;
  let target: string;
  let checked: ReturnType<typeof lstatSync>;
  try {
    draftsDir = join(realpathSync(ctx.workdir), 'drafts');
    const dir = lstatSync(draftsDir);
    if (dir.isSymbolicLink() || !dir.isDirectory() || realpathSync(draftsDir) !== draftsDir) throw new Error(`"${value}" must stay inside drafts/.`);
    target = realpathSync(join(draftsDir, rel));
    if (!target.startsWith(draftsDir + sep)) throw new Error(`"${value}" must stay inside drafts/.`);
    checked = lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code) throw new Error(`"${value}" was not found.`);
    throw err;
  }
  if (!checked.isFile()) throw new Error(`"${value}" is not a file.`);
  const changed = () => new Error(`"${value}" changed while it was read. Try again.`);
  let fd: number;
  try {
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw changed();
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== checked.dev || st.ino !== checked.ino) throw changed();
    let again: string;
    let now: ReturnType<typeof lstatSync>;
    try {
      again = realpathSync(join(draftsDir, rel));
      now = lstatSync(again);
    } catch {
      throw changed();
    }
    if (again !== target || !again.startsWith(draftsDir + sep) || now.dev !== st.dev || now.ino !== st.ino) throw changed();
    return { fd, size: st.size, name: basename(target) };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/** Up to `length` bytes from the start of an open file. */
export function readFrom(fd: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, got);
    if (n === 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}

/** Stopped while the owner was asked: nothing is sent. */
function checkStopped(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('The call was cancelled.');
}

async function resolveProductIds(deps: CreateToolDeps, raw: unknown): Promise<string[]> {
  const tokens = Array.isArray(raw) ? raw.map((v) => String(v ?? '').trim()).filter(Boolean) : [];
  if (!tokens.length) return [];
  const isGid = (t: string) => /^gid:\/\/shopify\/Product\/\d+$/.test(t);
  const prodRes = tokens.every(isGid) ? null : await deps.references.listProducts();
  const byHandle = new Map((prodRes?.products ?? []).map((p) => [p.handle.toLowerCase(), p.id]));
  const byTitle = new Map((prodRes?.products ?? []).map((p) => [p.title.toLowerCase(), p.id]));
  const ids: string[] = [];
  const missing: string[] = [];
  for (const token of tokens) {
    const clean = token.replace(/^@/, '').toLowerCase();
    const id = isGid(token) ? token : (byHandle.get(clean) ?? byTitle.get(clean));
    if (!id) missing.push(token);
    else if (!ids.includes(id)) ids.push(id);
  }
  if (missing.length) {
    const detail = prodRes?.error ? ` (Shopify: ${prodRes.error})` : '';
    throw new Error(`Unknown product${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.${detail} list_create_options lists the @handles.`);
  }
  return ids;
}

function resolveModelIds(deps: CreateToolDeps, raw: unknown): string[] {
  const tokens = Array.isArray(raw) ? raw.map((v) => String(v ?? '').trim()).filter(Boolean) : [];
  if (!tokens.length) return [];
  const saved = deps.references.listModels();
  const byId = new Map(saved.map((m) => [m.id, m.id]));
  const bySlug = new Map(saved.map((m) => [m.slug.toLowerCase(), m.id]));
  // A name two models share points at neither.
  const byName = new Map<string, string | null>();
  for (const m of saved) byName.set(m.name.toLowerCase(), byName.has(m.name.toLowerCase()) ? null : m.id);
  const ids: string[] = [];
  const missing: string[] = [];
  for (const token of tokens) {
    const clean = token.replace(/^@/, '').toLowerCase();
    const id = byId.get(token) ?? bySlug.get(clean) ?? byName.get(clean) ?? undefined;
    if (!id) missing.push(token);
    else if (!ids.includes(id)) ids.push(id);
  }
  if (missing.length) {
    const avail = saved.length ? ` Saved models: ${saved.map((m) => `@${m.slug}`).join(', ')}.` : ' There are no saved models yet.';
    throw new Error(`Unknown model${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.${avail}`);
  }
  return ids;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const snip = (s: string, max = 90) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

async function generateImage(deps: CreateToolDeps, ctx: CreateToolContext, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  const models = deps.media.models();
  if (!models.image.length || !models.defaultImage) throw new Error('Create is not set up on this server (no image model key).');
  const prompt = str(args.prompt);
  if (!prompt) throw new Error('Describe the image in `prompt`.');
  // Checked before the owner is asked (an approval for a call that then fails is wasted), but not
  // read yet: nothing big is held while the owner decides.
  const source = str(args.source) ? checkImageRef(deps, ctx, str(args.source)!) : undefined;
  const references = Array.isArray(args.references) ? args.references.map((r) => checkImageRef(deps, ctx, String(r ?? ''))) : [];
  if ([...(source ? [source] : []), ...references].reduce((n, r) => n + r.bytes, 0) > MAX_REFS_TOTAL) {
    throw new Error(`Those images are more than ${MAX_REFS_TOTAL / 1048576} MB together. Use fewer or smaller ones.`);
  }
  const productIds = await resolveProductIds(deps, args.products);
  const modelIds = resolveModelIds(deps, args.models);
  const model = str(args.model) ?? models.defaultImage;
  if (!models.image.some((m) => m.id === model)) throw new Error(`Unknown image model "${model}". list_create_options lists them.`);
  const count = typeof args.count === 'number' && Number.isFinite(args.count) ? Math.trunc(args.count) : 1;
  const aspectRatio = (str(args.aspectRatio) ?? '4:5') as MediaRatio;
  const imageSize = str(args.imageSize) as MediaImageSize | undefined;
  const label = models.image.find((m) => m.id === model)?.label ?? model;
  const what = `${count === 1 ? '1 image' : `${count} images`}, ${aspectRatio}${imageSize && imageSize !== '1K' ? `, ${imageSize}` : ''}, ${label}`;
  await deps.approve(args, { title: `Spends money: ${source ? 'edit' : 'generate'} ${what}: ${snip(prompt)}` });
  checkStopped(signal);
  // All opened and sized again before any is read: together they must still fit.
  const opened: OpenedImage[] = [];
  let sourceRef: MediaRef | undefined;
  let referenceRefs: MediaRef[];
  try {
    for (const r of [...(source ? [source] : []), ...references]) opened.push(r.open());
    if (opened.reduce((n, o) => n + o.bytes, 0) > MAX_REFS_TOTAL) {
      throw new Error(`Those images are more than ${MAX_REFS_TOTAL / 1048576} MB together. Use fewer or smaller ones.`);
    }
    const refs = opened.map((o) => o.load());
    sourceRef = source ? refs.shift() : undefined;
    referenceRefs = refs;
  } finally {
    for (const o of opened) o.close();
  }
  const req: GenerateImagesRequest = {
    prompt,
    model,
    aspectRatio,
    ...(imageSize ? { imageSize } : {}),
    count,
    ...(sourceRef ? { source: sourceRef } : {}),
    ...(referenceRefs.length ? { references: referenceRefs } : {}),
    ...(productIds.length ? { productIds } : {}),
    ...(modelIds.length ? { modelIds } : {}),
    thread: ctx.threadId,
    ...(ctx.boardId ? { board: ctx.boardId } : {}),
  };
  // The signal goes along: stopped while products are looked up, nothing reaches the provider.
  return waitAndAnswer(deps, ctx, await deps.media.generate(req, ctx.by, { signal, ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}) }), signal);
}

async function deriveMedia(deps: CreateToolDeps, ctx: CreateToolContext, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  const mediaId = str(args.mediaId);
  if (!mediaId) throw new Error('Pass mediaId (m_...).');
  const from = deps.media.item(mediaId);
  if (!from) throw new Error(`Create item "${mediaId}" was not found.`);
  const task = String(args.task ?? '') as DeriveMediaRequest['task'];
  const req: DeriveMediaRequest = {
    task,
    ...(str(args.prompt) ? { prompt: str(args.prompt) } : {}),
    ...(str(args.model) ? { model: str(args.model) } : {}),
    ...(str(args.aspectRatio) ? { aspectRatio: str(args.aspectRatio) as '9:16' | '16:9' } : {}),
    ...(typeof args.durationSeconds === 'number' && Number.isFinite(args.durationSeconds) ? { durationSeconds: Math.trunc(args.durationSeconds) } : {}),
    ...(typeof args.sound === 'boolean' ? { sound: args.sound } : {}),
    ...(str(args.resolution) ? { resolution: str(args.resolution) as MediaVideoResolution } : {}),
    thread: ctx.threadId,
    ...(ctx.boardId ? { board: ctx.boardId } : {}),
  };
  const what =
    task === 'variations'
      ? '4 variations'
      : task === 'upscale'
        ? 'a 4K upscale'
        : task === 'video'
          ? `a ${req.durationSeconds ?? 6}s video`
          : task === 'video-change'
            ? 'a changed video'
            : task === 'video-upscale'
              ? `a ${req.resolution ?? '1080p'} video upscale`
              : task;
  await deps.approve(args, { title: `Spends money: ${what} of ${snip(from.prompt || mediaId, 70)}` });
  checkStopped(signal);
  return waitAndAnswer(deps, ctx, deps.media.derive(mediaId, req, ctx.by, { signal, ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}) }), signal);
}

function inspectMedia(deps: CreateToolDeps, ctx: CreateToolContext, args: Record<string, unknown>): ToolResult {
  const mediaId = str(args.mediaId);
  if (!mediaId) throw new Error('Pass mediaId (m_...).');
  const item = deps.media.item(mediaId);
  if (!item) throw new Error(`Create item "${mediaId}" was not found.`);
  if (item.status !== 'ready') throw new Error(`Create item "${mediaId}" is ${item.status}${item.error ? `: ${item.error}` : ''}.`);
  return answer(deps, ctx, [item], false);
}

/** Wait for a job's items (the owner sees them come in meanwhile); a stopped turn cancels what is left. */
async function waitAndAnswer(deps: CreateToolDeps, ctx: CreateToolContext, started: MediaItem[], signal: AbortSignal): Promise<ToolResult> {
  const jobId = started[0]?.jobId;
  if (!jobId) throw new Error('Nothing was started.');
  try {
    return answer(deps, ctx, await deps.media.waitForJob(jobId, signal), true);
  } catch (err) {
    if (signal.aborted) deps.media.cancelPending(jobId);
    throw err;
  }
}

/** The finished item's file in the thread's attachments/, written once. */
function copyToAttachments(deps: CreateToolDeps, threadId: string, item: MediaItem): { path: string; mime: string; data: Buffer } | undefined {
  const found = deps.media.file(item.id);
  if (!found) return undefined;
  const ext = OUT_EXT[found.mime];
  if (!ext || !/^[\w-]+$/.test(threadId) || !/^[\w-]+$/.test(item.id)) return undefined;
  const dir = join(deps.attachmentsRoot, threadId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `create-${item.id}.${ext}`;
  const dest = join(dir, name);
  if (!existsSync(dest)) writeFileSync(dest, found.data, { mode: 0o600 });
  return { path: `attachments/${name}`, mime: found.mime, data: found.data };
}

function answer(deps: CreateToolDeps, ctx: CreateToolContext, items: MediaItem[], made: boolean): ToolResult {
  const images: ToolImage[] = [];
  let inlineBytes = 0;
  let copied = false;
  const out = items.map((item) => {
    let file: string | undefined;
    let inline = false;
    if (item.status === 'ready') {
      const c = copyToAttachments(deps, ctx.threadId, item);
      if (c) {
        copied = true;
        file = c.path;
        if (
          c.mime.startsWith('image/') &&
          c.data.length <= MAX_INLINE_IMAGE_BYTES &&
          images.length < MAX_INLINE_IMAGES &&
          inlineBytes + c.data.length <= MAX_INLINE_TOTAL_BYTES
        ) {
          images.push({ data: c.data.toString('base64'), mimeType: c.mime });
          inlineBytes += c.data.length;
          inline = true;
        }
      }
    }
    return {
      ...brief(item),
      ...(item.durationSeconds ? { durationSeconds: item.durationSeconds } : {}),
      ...(item.resolution ? { resolution: item.resolution } : {}),
      ...(file ? { file } : {}),
      ...(file && !inline ? { shownInline: false } : {}),
    };
  });
  if (copied && ctx.workdir) deps.syncAttachments(ctx.threadId, ctx.workdir);
  const ready = out.filter((o) => o.status === 'ready').length;
  const failed = out.filter((o) => o.status === 'failed').length;
  const note = !made
    ? 'The image is shown above.'
    : ready
      ? 'The owner already sees these in this thread (and in Create), where they can open, pin or save them: do not paste links or tell them to look elsewhere. ' +
        'Look at each image above before you reply (one not shown inline: open its file). To change one, pass its id (m_...) as `source`. ' +
        `Embed one in an artifact or doc as <img src="${out.find((o) => o.file)?.file ?? 'attachments/<file>'}">.` +
        (failed ? ' Some failed: say so, with the error.' : '')
      : failed
        ? 'It failed: tell the owner, with the error. Retry only if the error says it is worth trying again.'
        : 'Nothing was made (it was cancelled).';
  return { text: JSON.stringify({ items: out, note }, null, 2), ...(images.length ? { images } : {}) };
}
