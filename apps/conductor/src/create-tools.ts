// Crew's built-in Create, as tools for agents: an agent asked for images (or a video) makes them
// here, with the same engine as the Create page, instead of sending the owner to another studio.
// Results are tied to the thread (the app shows them in its chat as they finish), copied into the
// thread's attachments/ folder (so every agent in the thread can use them), and returned inline so
// the agent can look at them before it answers.

import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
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

/** Images bigger than this are not sent inline (model APIs cap an image at about 5 MB of base64). */
const MAX_INLINE_IMAGE_BYTES = 3.5 * 1024 * 1024;
/** At most this many images, and bytes, inline in one answer. */
const MAX_INLINE_IMAGES = 4;
const MAX_INLINE_TOTAL_BYTES = 10 * 1024 * 1024;
/** A drafts/ image an agent works from. */
const MAX_DRAFT_BYTES = 10 * 1024 * 1024;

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
  /** A file in the thread's attachments folder, or undefined. */
  attachmentFile(threadId: string, file: string): { mime: string; data: Buffer } | undefined;
  /** Where the thread's attachments live (one folder per thread). */
  attachmentsRoot: string;
  /** After new files went into the thread's attachments: copy them into the agent's folder. */
  syncAttachments(threadId: string, workdir: string): void;
  /**
   * Asked before anything runs: the agent's approval policy, and for a call that spends money
   * (`spends`), the owner's OK unless they allowed it for this thread.
   */
  approve(input: Record<string, unknown>, spends: { title: string } | undefined): Promise<void>;
}

export interface CreateToolContext {
  threadId: string;
  workdir: string;
  /** The thread is a board: results also belong to it (ready to pin). */
  board: boolean;
  /** The agent may read its drafts/ folder. */
  canReadDrafts: boolean;
  /** Who the results are made for (the thread's owner). */
  by: string | null;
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
  const threadMedia = deps.media.list({ thread: ctx.threadId }).items.slice(0, 12).map(brief);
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

/**
 * An image the agent names: a Create id (m_...), a file in this thread's attachments/ (also a
 * board's pins), or, for an agent that writes drafts, a file in its drafts/ folder. Nothing else:
 * no other thread's files, and nothing outside drafts/.
 */
export function resolveImageRef(deps: CreateToolDeps, ctx: CreateToolContext, raw: string): MediaRef {
  const value = raw.trim();
  if (!value) throw new Error('An image reference cannot be empty.');
  if (/^m_[\w-]+$/.test(value)) {
    if (!deps.media.item(value)) throw new Error(`Create item "${value}" was not found.`);
    return { media: value };
  }
  const att = /^(?:\.\/)?(?:attachments\/)?([\w][\w.-]*)$/.exec(value);
  if (att) {
    const file = att[1]!;
    if (!deps.attachmentFile(ctx.threadId, file)) throw new Error(`"${value}" is not in this thread's attachments/.`);
    return { thread: ctx.threadId, file };
  }
  const draft = /^(?:\.\/)?drafts\/(.+)$/.exec(value);
  if (draft) {
    if (!ctx.canReadDrafts) throw new Error('You have no drafts/ folder. Use an attachments/<file> path or a Create id (m_...).');
    const draftsDir = join(ctx.workdir, 'drafts');
    let root: string;
    let target: string;
    try {
      root = realpathSync(draftsDir);
      target = realpathSync(join(draftsDir, draft[1]!));
    } catch {
      throw new Error(`"${value}" was not found.`);
    }
    if (!target.startsWith(root + sep)) throw new Error(`"${value}" must stay inside drafts/.`);
    const st = statSync(target);
    if (!st.isFile()) throw new Error(`"${value}" is not a file.`);
    if (st.size > MAX_DRAFT_BYTES) throw new Error(`"${value}" is larger than ${MAX_DRAFT_BYTES / 1048576} MB.`);
    const data = readFileSync(target);
    const mime = sniffImageMime(data);
    if (!mime) throw new Error(`"${value}" is not a PNG, JPEG or WebP image.`);
    return { upload: { name: basename(target), mime, data: data.toString('base64') } };
  }
  throw new Error(`Image "${value}" was not found. Use attachments/<file> from this thread, a Create id (m_...), or drafts/<file>.`);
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
  // Checked before the owner is asked: an approval for a call that then fails is wasted.
  const source = str(args.source) ? resolveImageRef(deps, ctx, str(args.source)!) : undefined;
  const references = Array.isArray(args.references) ? args.references.map((r) => resolveImageRef(deps, ctx, String(r ?? ''))) : [];
  const productIds = await resolveProductIds(deps, args.products);
  const modelIds = resolveModelIds(deps, args.models);
  const model = str(args.model) ?? models.defaultImage;
  if (!models.image.some((m) => m.id === model)) throw new Error(`Unknown image model "${model}". list_create_options lists them.`);
  const count = typeof args.count === 'number' && Number.isFinite(args.count) ? Math.trunc(args.count) : 1;
  const aspectRatio = (str(args.aspectRatio) ?? '4:5') as MediaRatio;
  const imageSize = str(args.imageSize) as MediaImageSize | undefined;
  const req: GenerateImagesRequest = {
    prompt,
    model,
    aspectRatio,
    ...(imageSize ? { imageSize } : {}),
    count,
    ...(source ? { source } : {}),
    ...(references.length ? { references } : {}),
    ...(productIds.length ? { productIds } : {}),
    ...(modelIds.length ? { modelIds } : {}),
    thread: ctx.threadId,
    ...(ctx.board ? { board: ctx.threadId } : {}),
  };
  const label = models.image.find((m) => m.id === model)?.label ?? model;
  const what = `${count === 1 ? '1 image' : `${count} images`}, ${aspectRatio}${imageSize && imageSize !== '1K' ? `, ${imageSize}` : ''}, ${label}`;
  await deps.approve(args, { title: `Spends money: ${source ? 'edit' : 'generate'} ${what}: ${snip(prompt)}` });
  return waitAndAnswer(deps, ctx, await deps.media.generate(req, ctx.by), signal);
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
    ...(ctx.board ? { board: ctx.threadId } : {}),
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
  return waitAndAnswer(deps, ctx, deps.media.derive(mediaId, req, ctx.by), signal);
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
