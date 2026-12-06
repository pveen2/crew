// Create: images and videos the conductor makes with the providers in @crew/kit/media. A request
// is a job with one or more items; the items are made in the background, saved under
// ~/.crew/media, and told to the app as they change. On a team server they are the whole team's.
// The API keys stay in the conductor's environment: agents never get them.

import { execFile } from 'node:child_process';
import { rm, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import {
  ASPECT_RATIOS,
  IMAGE_SIZES,
  MediaError,
  UPSCALE_PROMPT,
  VARIATIONS_PROMPT,
  VIDEO_RATIOS,
  VIDEO_RESOLUTIONS,
  VIDEO_SECONDS,
  generateVideo,
  imageModel,
  imageModels,
  imageProvider,
  videoAvailable,
  type AspectRatio,
  type ImageRef,
  type ImageSize,
  type MediaEnv,
  type ProductPromptCard,
  type VideoResolution,
} from '@crew/kit/media';
import type { DeriveMediaRequest, GenerateImagesRequest, MediaCounts, MediaItem, MediaModels, MediaRef, MediaTask, ServerMessage } from '@crew/protocol';
import { paths } from './config.ts';
import type { ResolvedGenerationReferences } from './references.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS media_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  task TEXT NOT NULL,
  prompt TEXT NOT NULL,
  model TEXT NOT NULL,
  aspect_ratio TEXT NOT NULL,
  image_size TEXT,
  duration_seconds INTEGER,
  sound INTEGER,
  resolution TEXT,
  source_id TEXT,
  refs INTEGER NOT NULL DEFAULT 0,
  model_names TEXT,
  product_names TEXT,
  board_id TEXT,
  thread_id TEXT,
  session_id TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_jobs_created ON media_jobs(created_at);
CREATE INDEX IF NOT EXISTS media_jobs_board ON media_jobs(board_id, created_at);
CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES media_jobs(id),
  idx INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  file TEXT,
  mime TEXT,
  size INTEGER,
  saved INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  interaction_id TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS media_job ON media(job_id);
`;

/** Images that can go to a provider (no GIFs: OpenAI refuses them, Google may). */
const REF_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const OUT_TYPES: Record<string, string> = { ...REF_TYPES, 'video/mp4': 'mp4' };
const MAX_REFS = 10;
const MAX_REF_BYTES = 10 * 1024 * 1024;
/** Google takes requests up to 20 MB, images inline. */
const MAX_REFS_TOTAL = 18 * 1024 * 1024;
const MAX_PROMPT = 4000;
const MAX_COUNT = 4;
/** One image may take this long (4K, a busy provider); a video gets its own polling limit. */
const IMAGE_TIMEOUT_MS = 4 * 60_000;
const VIDEO_TIMEOUT_MS = 12 * 60_000;
/** Jobs made at once; the rest wait their turn. */
const CONCURRENT_JOBS = 2;
/**
 * Requests waiting for a slot. Each holds its images in memory (up to 18 MB), so the queue is
 * kept short: past this, a request is refused until some finish.
 */
const MAX_WAITING = 6;
const PAGE_JOBS = 30;

const newId = (prefix: string) => `${prefix}_${randomBytes(6).toString('base64url')}`;

type Row = Record<string, SQLInputValue>;

interface Job {
  id: string;
  kind: 'image' | 'video';
  task: MediaTask;
  prompt: string;
  model: string;
  aspectRatio: AspectRatio;
  imageSize?: ImageSize;
  durationSeconds?: number;
  sound?: boolean;
  resolution?: VideoResolution;
  sourceId?: string;
  boardId?: string;
  threadId?: string;
  /** The agent's session that asked for it (its chat shows the result). */
  sessionId?: string;
  by: string | null;
  /** In memory only, while it runs: the images to work from. */
  source?: ImageRef;
  references: ImageRef[];
  models?: ImageRef[];
  products?: ImageRef[];
  productCards?: ProductPromptCard[];
  modelNames?: string[];
  productNames?: string[];
  /** A video change or upscale continues this interaction. */
  interactionId?: string;
}

/** For a request an agent makes: its turn's stop, and its session (whose chat shows the result). */
export interface StartOptions {
  signal?: AbortSignal;
  sessionId?: string;
}

export interface MediaDeps {
  broadcast(msg: ServerMessage): void;
  /** A pin's bytes on a board (undefined: no such board or pin). */
  boardFile(boardId: string, file: string): { mime: string; data: Buffer } | undefined;
  /** Whether results can be generated for this board: it exists and is open. */
  boardOpen(boardId: string): boolean;
  /** An attachment's bytes on a thread (undefined: no such thread or file). */
  threadFile?: (threadId: string, file: string) => { mime: string; data: Buffer } | undefined;
  /** Whether results can be generated for this thread: it exists and is open. */
  threadOpen?: (threadId: string) => boolean;
  /** Resolves selected model IDs and Shopify product GIDs into role-specific images and facts. */
  resolveReferences?: (
    modelIds: readonly string[],
    productIds: readonly string[],
    reservedRefs: number,
    maxRefs: number,
  ) => Promise<ResolvedGenerationReferences>;
  env?: MediaEnv;
  fetcher?: typeof fetch;
  dir?: string;
}

const fail = (message: string): never => {
  throw new MediaError(message);
};

const resizeImage = promisify(execFile);
type MediaFile = { mime: string; path: string; size: number; name: string };

export class Media {
  private readonly db: DatabaseSync;
  private readonly deps: MediaDeps;
  private readonly dir: string;
  private readonly thumbnails = new Map<string, Promise<MediaFile | undefined>>();
  private readonly queue: Job[] = [];
  private running = 0;
  /** Items being made right now: Cancel stops the provider call and frees the slot. */
  private readonly aborts = new Map<string, AbortController>();
  /** Callers waiting for all items in a job to finish (agent tool calls). */
  private readonly jobWaiters = new Map<string, Set<() => void>>();

  constructor(db: DatabaseSync, deps: MediaDeps) {
    this.db = db;
    this.deps = deps;
    this.dir = deps.dir ?? paths.media;
    this.db.exec(SCHEMA);
    const cols = new Set((this.db.prepare('PRAGMA table_info(media_jobs)').all() as Row[]).map((c) => String(c.name)));
    if (!cols.has('model_names')) this.db.exec('ALTER TABLE media_jobs ADD COLUMN model_names TEXT');
    if (!cols.has('product_names')) this.db.exec('ALTER TABLE media_jobs ADD COLUMN product_names TEXT');
    if (!cols.has('thread_id')) this.db.exec('ALTER TABLE media_jobs ADD COLUMN thread_id TEXT');
    if (!cols.has('session_id')) this.db.exec('ALTER TABLE media_jobs ADD COLUMN session_id TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS media_jobs_thread ON media_jobs(thread_id, created_at)');
  }

  private get env(): MediaEnv {
    return this.deps.env ?? (process.env as MediaEnv);
  }

  /** After a restart: what was being made is gone (nothing is spent again without asking). */
  recover(): number {
    const res = this.db
      .prepare("UPDATE media SET status = 'failed', error = 'Crew restarted before this was made. Try again.', ended_at = ? WHERE status = 'pending'")
      .run(Date.now());
    return Number(res.changes);
  }

  models(): MediaModels {
    const image = imageModels(this.env).map((m) => ({ id: m.id, label: m.label, provider: m.provider }));
    return { image, defaultImage: image[0]?.id ?? null, video: videoAvailable(this.env) };
  }

  // -------------------------------------------------------------------------
  // Reading

  /** Newest first, a page of requests at a time. `before`: the `cursor` of the last page. */
  list(opts: { filter?: 'all' | 'saved' | 'videos'; before?: string; board?: string; thread?: string } = {}): { items: MediaItem[]; more: boolean; cursor: string | null } {
    const match = opts.filter === 'saved' ? 'AND m.saved = 1' : opts.filter === 'videos' ? "AND j.kind = 'video'" : '';
    const [at, id] = (opts.before ?? '').split('|');
    const scopeCond = opts.board ? 'AND j.board_id = ?' : opts.thread ? 'AND (j.thread_id = ? OR j.board_id = ?)' : '';
    const cursor = at && id ? 'AND (j.created_at < ? OR (j.created_at = ? AND j.id < ?))' : '';
    const params: SQLInputValue[] = [
      ...(opts.board ? [opts.board] : opts.thread ? [opts.thread, opts.thread] : []),
      ...(at && id ? [Number(at), Number(at), id] : []),
    ];
    const jobs = this.all(
      `SELECT j.id, j.created_at FROM media_jobs j WHERE EXISTS (SELECT 1 FROM media m WHERE m.job_id = j.id AND m.deleted = 0 ${match}) ${scopeCond} ${cursor}
       ORDER BY j.created_at DESC, j.id DESC LIMIT ?`,
      ...params,
      PAGE_JOBS + 1,
    );
    const more = jobs.length > PAGE_JOBS;
    const page = jobs.slice(0, PAGE_JOBS);
    if (!page.length) return { items: [], more: false, cursor: null };
    const items = this.all(
      `SELECT m.*, j.kind, j.task, j.prompt, j.model, j.aspect_ratio, j.image_size, j.duration_seconds, j.sound, j.resolution, j.source_id, j.refs, j.model_names, j.product_names, j.board_id, j.thread_id, j.session_id, j.created_by
       FROM media m JOIN media_jobs j ON j.id = m.job_id WHERE m.deleted = 0 ${match} AND m.job_id IN (${page.map(() => '?').join(',')})
       ORDER BY j.created_at DESC, j.id DESC, m.idx`,
      ...page.map((j) => j.id as string),
    ).map((r) => withPoster(this.db, toItem(r)));
    const last = page[page.length - 1]!;
    return { items, more, cursor: more ? `${last.created_at}|${last.id}` : null };
  }

  counts(): MediaCounts {
    const r = this.one(
      "SELECT COUNT(*) AS n, COALESCE(SUM(m.saved), 0) AS saved, COALESCE(SUM(j.kind = 'video'), 0) AS videos FROM media m JOIN media_jobs j ON j.id = m.job_id WHERE m.deleted = 0",
    );
    return { all: Number(r?.n ?? 0), saved: Number(r?.saved ?? 0), videos: Number(r?.videos ?? 0) };
  }

  item(id: string): MediaItem | undefined {
    const r = this.one(
      `SELECT m.*, j.kind, j.task, j.prompt, j.model, j.aspect_ratio, j.image_size, j.duration_seconds, j.sound, j.resolution, j.source_id, j.refs, j.model_names, j.product_names, j.board_id, j.thread_id, j.session_id, j.created_by
       FROM media m JOIN media_jobs j ON j.id = m.job_id WHERE m.id = ? AND m.deleted = 0`,
      id,
    );
    return r ? withPoster(this.db, toItem(r)) : undefined;
  }

  /** A finished item's path on disk (for streaming HTTP responses without buffering into RAM). */
  filePath(id: string): MediaFile | undefined {
    const r = this.one("SELECT file, mime FROM media WHERE id = ? AND deleted = 0 AND status = 'ready'", id);
    if (!r?.file) return undefined;
    const p = join(this.dir, r.file as string);
    try {
      const st = statSync(p);
      if (!st.isFile()) return undefined;
      return { mime: r.mime as string, path: p, size: st.size, name: r.file as string };
    } catch {
      return undefined;
    }
  }

  /** Generated files are immutable. Publish a complete thumbnail beside the source. */
  async thumbnail(id: string): Promise<MediaFile | undefined> {
    const source = this.filePath(id);
    if (!source || !['image/jpeg', 'image/png', 'image/webp'].includes(source.mime) || source.size < 64 * 1024) return source;
    const dest = source.path + '.preview.png';
    const cached = await stat(dest).catch(() => undefined);
    const preview = (size: number) => size < source.size ? { path: dest, size, mime: 'image/png', name: source.name + '.preview.png' } : source;
    if (cached) return preview(cached.size);
    const existing = this.thumbnails.get(id);
    if (existing) return existing;
    if (this.thumbnails.size >= 4) return source;
    const work = (async () => {
      const temp = dest + '.' + randomBytes(8).toString('hex') + '.png';
      try {
        if (process.platform === 'darwin') {
          await resizeImage('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '720', source.path, '--out', temp], { timeout: 10000 });
        } else {
          const decoder = source.mime === 'image/png' ? 'png_pipe' : source.mime === 'image/webp' ? 'webp_pipe' : 'jpeg_pipe';
          await resizeImage('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', decoder, '-i', source.path,
            '-vf', 'scale=720:720:force_original_aspect_ratio=decrease', '-frames:v', '1', temp], { timeout: 10000 });
        }
        const { size } = await stat(temp);
        if (!size) return source;
        // Keep publication synchronous with remove(), which also removes this derivative.
        if (!this.filePath(id)) return undefined;
        renameSync(temp, dest);
        return preview(size);
      } catch {
        return this.filePath(id);
      } finally {
        await rm(temp, { force: true });
        this.thumbnails.delete(id);
      }
    })();
    this.thumbnails.set(id, work);
    return work;
  }

  /** A finished item's bytes. */
  file(id: string): { mime: string; data: Buffer; name: string } | undefined {
    const info = this.filePath(id);
    if (!info) return undefined;
    return { mime: info.mime, data: readFileSync(info.path), name: info.name };
  }

  // -------------------------------------------------------------------------
  // Making

  /**
   * Starts `count` images from a prompt; they come back pending and are told about as they finish.
   * `signal`: the caller gave up (a stopped agent turn): nothing is sent to the provider after it.
   */
  async generate(req: GenerateImagesRequest, by: string | null, opts: StartOptions = {}): Promise<MediaItem[]> {
    const prompt = String(req.prompt ?? '').trim().slice(0, MAX_PROMPT);
    if (!prompt) fail('Describe the image you want.');
    const model = this.checkModel(req.model);
    const aspectRatio = checkRatio(req.aspectRatio);
    const imageSize = req.imageSize === undefined || req.imageSize === '1K' ? undefined : IMAGE_SIZES.includes(req.imageSize) ? req.imageSize : fail('Pick 1K, 2K or 4K.');
    const count = Math.trunc(Number(req.count ?? 1));
    if (!(count >= 1 && count <= MAX_COUNT)) fail(`Make 1 to ${MAX_COUNT} images at a time.`);
    const refs = Array.isArray(req.references) ? req.references : [];
    const modelIds = Array.isArray(req.modelIds) ? req.modelIds.map(String).filter(Boolean) : [];
    const productIds = Array.isArray(req.productIds) ? req.productIds.map(String).filter(Boolean) : [];
    const reserved = refs.length + (req.source ? 1 : 0);
    if (reserved > MAX_REFS) fail(`Use at most ${MAX_REFS} images to work from.`);
    const source = req.source ? this.ref(req.source) : undefined;
    const references = refs.map((r) => this.ref(r));
    const resolved =
      modelIds.length || productIds.length
        ? this.deps.resolveReferences
          ? await this.deps.resolveReferences(modelIds, productIds, reserved, MAX_REFS)
          : fail('Model and product references are not set up on this server.')
        : undefined;
    const models = resolved?.modelImages ?? [];
    const products = resolved?.productImages ?? [];
    if (reserved + models.length + products.length > MAX_REFS) fail(`Use at most ${MAX_REFS} images to work from.`);
    checkTotal([...(source ? [source] : []), ...models, ...products, ...references]);
    const sourceId = req.source && 'media' in req.source ? String(req.source.media) : undefined;
    const boardId = this.checkBoard(req.board);
    const threadId = this.checkThread(req.thread) ?? boardId;
    // Stopped while the references were looked up: nothing is started, nothing is spent.
    checkSignal(opts.signal);
    return this.start(
      {
        kind: 'image',
        task: 'generate',
        prompt,
        model,
        aspectRatio,
        imageSize,
        sourceId,
        boardId,
        threadId,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        by,
        source,
        references,
        ...(models.length ? { models } : {}),
        ...(products.length ? { products } : {}),
        ...(resolved?.productCards.length ? { productCards: resolved.productCards } : {}),
        ...(resolved?.modelNames.length ? { modelNames: resolved.modelNames } : {}),
        ...(resolved?.productNames.length ? { productNames: resolved.productNames } : {}),
      },
      count,
    );
  }

  /** Variations, an upscale or a video from an image; a change or upscale of a video. */
  derive(id: string, req: DeriveMediaRequest, by: string | null, opts: StartOptions = {}): MediaItem[] {
    checkSignal(opts.signal);
    const from = this.item(id);
    if (!from || from.status !== 'ready') fail('That image is not ready (or no longer there).');
    const src = from!;
    const boardId = this.checkBoard(req.board);
    const threadId = this.checkThread(req.thread) ?? boardId;
    const sessionId = opts.sessionId || undefined;
    const prompt = String(req.prompt ?? '').trim().slice(0, MAX_PROMPT);
    const bytes = () => {
      const f = this.file(src.id);
      if (!f) fail('That image is no longer there.');
      if (f!.data.length > MAX_REFS_TOTAL) fail('This image is too large to work from (over 18 MB).');
      return { bytes: new Uint8Array(f!.data), mime: f!.mime };
    };
    switch (req.task) {
      case 'variations':
      case 'upscale': {
        if (src.kind !== 'image') fail('Pick an image.');
        const wanted = req.model ?? (imageModels(this.env).some((m) => m.id === src.model) ? src.model : this.models().defaultImage ?? '');
        const upscale = req.task === 'upscale';
        return this.start(
          {
            kind: 'image',
            task: req.task,
            prompt: prompt || src.prompt,
            model: this.checkModel(wanted),
            aspectRatio: src.aspectRatio,
            imageSize: upscale ? '4K' : src.imageSize,
            sourceId: src.id,
            boardId,
            threadId,
            sessionId,
            by,
            source: bytes(),
            references: [],
          },
          upscale ? 1 : MAX_COUNT,
        );
      }
      case 'video': {
        if (src.kind !== 'image') fail('A video is made from an image.');
        if (!videoAvailable(this.env)) fail('Video needs GEMINI_API_KEY on the server.');
        const aspectRatio = req.aspectRatio ?? (src.aspectRatio === '16:9' ? '16:9' : '9:16');
        if (!VIDEO_RATIOS.includes(aspectRatio)) fail('A video is 9:16 or 16:9.');
        const durationSeconds = Number(req.durationSeconds ?? 6);
        if (!(VIDEO_SECONDS as readonly number[]).includes(durationSeconds)) fail('A video is 4, 6, 8 or 10 seconds.');
        return this.start({ kind: 'video', task: 'video', prompt, model: 'gemini-omni', aspectRatio, durationSeconds, sound: req.sound === true, resolution: '720p', sourceId: src.id, boardId, threadId, sessionId, by, source: bytes(), references: [] }, 1);
      }
      case 'video-change':
      case 'video-upscale': {
        if (src.kind !== 'video') fail('Pick a video.');
        const interactionId = this.one('SELECT interaction_id FROM media WHERE id = ?', src.id)?.interaction_id as string | null;
        if (!interactionId) fail('This video cannot be changed: Google no longer has what made it.');
        if (req.task === 'video-change' && !prompt) fail('Say what should change.');
        const resolution = req.task === 'video-upscale' ? (req.resolution ?? '1080p') : (src.resolution ?? '720p');
        if (!VIDEO_RESOLUTIONS.includes(resolution) || (req.task === 'video-upscale' && resolution === '720p')) fail('Upscale to 1080p or 4K.');
        return this.start(
          {
            kind: 'video',
            task: req.task,
            prompt: req.task === 'video-change' ? prompt : src.prompt,
            model: 'gemini-omni',
            aspectRatio: src.aspectRatio,
            durationSeconds: src.durationSeconds,
            sound: src.sound,
            resolution,
            sourceId: src.id,
            boardId,
            threadId,
            sessionId,
            by,
            references: [],
            interactionId: interactionId!,
          },
          1,
        );
      }
      default:
        return fail('Unknown task.');
    }
  }

  setSaved(id: string, saved: boolean): MediaItem {
    if (!this.item(id)) fail('No such image.');
    this.db.prepare('UPDATE media SET saved = ? WHERE id = ?').run(saved ? 1 : 0, id);
    const item = this.item(id)!;
    this.deps.broadcast({ kind: 'media', item });
    return item;
  }

  /** Deletes an item (a pending one is dropped when it comes in). Pins keep their own copy. */
  remove(id: string): void {
    const item = this.item(id);
    if (!item) fail('No such image.');
    const r = this.one('SELECT file FROM media WHERE id = ?', id);
    this.db.prepare('UPDATE media SET deleted = 1, file = NULL WHERE id = ?').run(id);
    if (r?.file) {
      const file = join(this.dir, r.file as string);
      rmSync(file, { force: true });
      rmSync(file + '.preview.png', { force: true });
    }
    this.aborts.get(id)?.abort(new MediaError('Cancelled.'));
    // A waiting request with nothing left to make gives its place (and its images) back.
    const at = this.queue.findIndex((j) => j.id === item!.jobId);
    if (at >= 0 && !this.one('SELECT 1 AS x FROM media WHERE job_id = ? AND deleted = 0', item!.jobId)) this.queue.splice(at, 1);
    this.deps.broadcast({ kind: 'media', item: item!, deleted: true });
    this.notifyJobWaiters(item!.jobId);
  }

  /** Wait until every non-deleted item in a job finishes (ready or failed), or `signal` aborts. */
  waitForJob(jobId: string, signal?: AbortSignal): Promise<MediaItem[]> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new MediaError('Cancelled.'));
    if (!this.hasPending(jobId)) return Promise.resolve(this.itemsOf(jobId));
    return new Promise((resolve, reject) => {
      const check = () => {
        if (this.hasPending(jobId)) return;
        cleanup();
        resolve(this.itemsOf(jobId));
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason ?? new MediaError('Cancelled.'));
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
        const set = this.jobWaiters.get(jobId);
        set?.delete(check);
        if (set && set.size === 0) this.jobWaiters.delete(jobId);
      };
      let set = this.jobWaiters.get(jobId);
      if (!set) {
        set = new Set();
        this.jobWaiters.set(jobId, set);
      }
      set.add(check);
      signal?.addEventListener('abort', onAbort, { once: true });
      // Re-check in case the last item settled before listeners attached.
      check();
    });
  }

  /** Abort any still-pending items in a job (e.g. when the owner stops an agent turn). */
  cancelPending(jobId: string): void {
    const pending = this.all("SELECT id FROM media WHERE job_id = ? AND deleted = 0 AND status = 'pending'", jobId);
    if (!pending.length) return;
    const queuedAt = this.queue.findIndex((j) => j.id === jobId);
    if (queuedAt >= 0) this.queue.splice(queuedAt, 1);
    for (const row of pending) {
      const id = row.id as string;
      const stop = this.aborts.get(id);
      if (stop) stop.abort(new MediaError('Cancelled.'));
      else this.failed(id, new MediaError('Cancelled.'));
    }
    this.notifyJobWaiters(jobId);
  }

  private hasPending(jobId: string): boolean {
    return Boolean(this.one("SELECT 1 AS x FROM media WHERE job_id = ? AND deleted = 0 AND status = 'pending'", jobId));
  }

  private notifyJobWaiters(jobId: string): void {
    const set = this.jobWaiters.get(jobId);
    if (!set || this.hasPending(jobId)) return;
    for (const fn of [...set]) fn();
  }

  // -------------------------------------------------------------------------
  // Running

  private start(job: Omit<Job, 'id'>, count: number): MediaItem[] {
    if (this.queue.length >= MAX_WAITING) fail('A lot is being made right now. Try again when some of it is done.');
    const id = newId('mj');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO media_jobs (id, kind, task, prompt, model, aspect_ratio, image_size, duration_seconds, sound, resolution, source_id, refs, model_names, product_names, board_id, thread_id, session_id, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        job.kind,
        job.task,
        job.prompt,
        job.model,
        job.aspectRatio,
        job.imageSize ?? null,
        job.durationSeconds ?? null,
        job.sound === undefined ? null : job.sound ? 1 : 0,
        job.resolution ?? null,
        job.sourceId ?? null,
        job.references.length + (job.models?.length ?? 0) + (job.products?.length ?? 0),
        job.modelNames?.length ? JSON.stringify(job.modelNames) : null,
        job.productNames?.length ? JSON.stringify(job.productNames) : null,
        job.boardId ?? null,
        job.threadId ?? null,
        job.sessionId ?? null,
        job.by?.toLowerCase() ?? null,
        now,
      );
    const insert = this.db.prepare("INSERT INTO media (id, job_id, idx, status, created_at) VALUES (?, ?, ?, 'pending', ?)");
    for (let i = 0; i < count; i += 1) insert.run(newId('m'), id, i, now);
    const items = this.itemsOf(id);
    for (const item of items) this.deps.broadcast({ kind: 'media', item });
    this.queue.push({ ...job, id });
    this.pump();
    return items;
  }

  private pump(): void {
    while (this.running < CONCURRENT_JOBS && this.queue.length) {
      const job = this.queue.shift()!;
      this.running += 1;
      void this.run(job)
        .catch((err) => console.warn(`[media] job ${job.id} failed`, err))
        .finally(() => {
          this.running -= 1;
          this.pump();
        });
    }
  }

  private async run(job: Job): Promise<void> {
    // Deleted while it waited (Cancel): nothing is asked of the provider, nothing is spent.
    const items = this.all('SELECT id, idx FROM media WHERE job_id = ? AND deleted = 0 ORDER BY idx', job.id);
    const total = Number(this.one('SELECT COUNT(*) AS n FROM media WHERE job_id = ?', job.id)?.n ?? items.length);
    if (!items.length) return;
    // The board or thread closed while this waited: nothing is made (or spent) for it.
    if (job.boardId && !this.deps.boardOpen(job.boardId)) {
      for (const row of items) this.failed(row.id as string, new MediaError('The board was closed before this started.'));
      return;
    }
    if (!job.boardId && job.threadId && this.deps.threadOpen && !this.deps.threadOpen(job.threadId)) {
      for (const row of items) this.failed(row.id as string, new MediaError('The thread was closed before this started.'));
      return;
    }
    if (job.kind === 'video') return this.runVideo(job, items[0]!.id as string);
    const provider = imageProvider(this.env, job.model, this.deps.fetcher);
    const prompt = job.task === 'upscale' ? UPSCALE_PROMPT : job.task === 'variations' ? VARIATIONS_PROMPT : job.prompt;
    await Promise.all(
      items.map(async (row) => {
        const id = row.id as string;
        try {
          if (this.one('SELECT deleted FROM media WHERE id = ?', id)?.deleted) return;
          const stop = new AbortController();
          this.aborts.set(id, stop);
          const out = await provider.generate({
            prompt,
            aspectRatio: job.aspectRatio,
            imageSize: job.imageSize,
            source: job.source,
            references: job.references,
            ...(job.models?.length ? { models: job.models } : {}),
            ...(job.products?.length ? { products: job.products } : {}),
            ...(job.productCards?.length ? { productCards: job.productCards } : {}),
            variantIndex: Number(row.idx) + 1,
            variantCount: total,
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)]),
          });
          await this.finish(job, id, out.bytes, out.mime);
        } catch (err) {
          this.failed(id, err);
        } finally {
          this.aborts.delete(id);
        }
      }),
    );
  }

  private async runVideo(job: Job, id: string): Promise<void> {
    const stop = new AbortController();
    this.aborts.set(id, stop);
    try {
      if (this.env.CREW_MEDIA_FAKE === '1') throw new MediaError('Fake mode (CREW_MEDIA_FAKE) makes no videos.');
      const out = await generateVideo({
        apiKey: this.env.GEMINI_API_KEY ?? '',
        fetcher: this.deps.fetcher,
        source: job.interactionId ? { type: 'video', task: job.task === 'video-upscale' ? 'upscale' : 'change', interactionId: job.interactionId } : { type: 'image', image: job.source! },
        request: { prompt: job.prompt, aspectRatio: job.aspectRatio === '16:9' ? '16:9' : '9:16', durationSeconds: job.durationSeconds ?? 6, sound: job.sound === true },
        resolution: job.resolution ?? '720p',
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(VIDEO_TIMEOUT_MS)]),
      });
      if (out.interactionId) this.db.prepare('UPDATE media SET interaction_id = ? WHERE id = ?').run(out.interactionId, id);
      await this.finish(job, id, out.bytes, 'video/mp4');
    } catch (err) {
      this.failed(id, err);
    } finally {
      this.aborts.delete(id);
    }
  }

  private async finish(job: Job, id: string, bytes: Uint8Array, mime: string): Promise<void> {
    const ext = OUT_TYPES[mime.split(';')[0]!.trim()];
    if (!ext) throw new MediaError(`The provider sent back a ${mime} file, which Crew cannot show.`);
    // Deleted, or cancelled (failed) while the provider was still at it: what came back is not kept.
    const row = this.one('SELECT deleted, status FROM media WHERE id = ?', id);
    if (!row || row.deleted || row.status !== 'pending') return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = `${id}.${ext}`;
    writeFileSync(join(this.dir, file), bytes, { mode: 0o600 });
    this.db.prepare("UPDATE media SET status = 'ready', file = ?, mime = ?, size = ?, ended_at = ? WHERE id = ?").run(file, mime.split(';')[0]!.trim(), bytes.byteLength, Date.now(), id);
    const item = this.item(id);
    if (item) this.deps.broadcast({ kind: 'media', item });
    this.notifyJobWaiters(job.id);
  }

  private failed(id: string, err: unknown): void {
    const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
    const message = timedOut ? 'This took too long. Try again.' : err instanceof MediaError ? err.message : `Something went wrong: ${(err as Error)?.message ?? err}`;
    if (!(err instanceof MediaError)) console.warn(`[media] ${id} failed`, err);
    this.db.prepare("UPDATE media SET status = 'failed', error = ?, ended_at = ? WHERE id = ? AND status = 'pending'").run(message, Date.now(), id);
    const item = this.item(id);
    if (item) {
      this.deps.broadcast({ kind: 'media', item });
      this.notifyJobWaiters(item.jobId);
    }
  }

  // -------------------------------------------------------------------------
  // Checks

  private checkModel(id: unknown): string {
    const model = imageModel(String(id ?? ''));
    if (!model) fail('Pick one of the image models.');
    if (!imageModels(this.env).some((m) => m.id === model!.id)) fail(`${model!.label} is not set up on this server.`);
    return model!.id;
  }

  private checkBoard(board: unknown): string | undefined {
    if (board === undefined || board === null || board === '') return undefined;
    const id = String(board);
    if (!/^[\w-]+$/.test(id) || !this.deps.boardOpen(id)) fail('That board is closed or no longer there.');
    return id;
  }

  private checkThread(thread: unknown): string | undefined {
    if (thread === undefined || thread === null || thread === '') return undefined;
    const id = String(thread);
    if (!/^[\w-]+$/.test(id) || (this.deps.threadOpen && !this.deps.threadOpen(id))) fail('That thread is closed or no longer there.');
    return id;
  }

  /** The bytes of an image to work from. */
  private ref(r: MediaRef): ImageRef {
    let mime: string;
    let data: Buffer;
    if ('upload' in r && r.upload) {
      mime = String(r.upload.mime);
      data = Buffer.from(String(r.upload.data ?? ''), 'base64');
    } else if ('board' in r && r.board) {
      const found = this.deps.boardFile(String(r.board), String(r.file));
      if (!found) fail('One of those pins is no longer on the board.');
      ({ mime, data } = found!);
    } else if ('thread' in r && r.thread) {
      const found = this.deps.threadFile?.(String(r.thread), String(r.file));
      if (!found) fail('One of those attached images is no longer in the thread.');
      ({ mime, data } = found!);
    } else if ('media' in r && r.media) {
      const found = this.file(String(r.media));
      if (!found) fail('One of those images is no longer there.');
      ({ mime, data } = found!);
    } else {
      return fail('Unknown image.');
    }
    if (!REF_TYPES[mime]) fail(mime.startsWith('video/') ? 'Videos cannot be used to make images.' : 'Only PNG, JPEG and WebP images can be used here.');
    if (!data.length) fail('One of the images is empty.');
    if (data.length > MAX_REF_BYTES) fail('Each image to work from must be under 10 MB.');
    return { bytes: new Uint8Array(data), mime };
  }

  private itemsOf(jobId: string): MediaItem[] {
    return this.all(
      `SELECT m.*, j.kind, j.task, j.prompt, j.model, j.aspect_ratio, j.image_size, j.duration_seconds, j.sound, j.resolution, j.source_id, j.refs, j.model_names, j.product_names, j.board_id, j.thread_id, j.session_id, j.created_by
       FROM media m JOIN media_jobs j ON j.id = m.job_id WHERE m.job_id = ? AND m.deleted = 0 ORDER BY m.idx`,
      jobId,
    ).map((r) => withPoster(this.db, toItem(r)));
  }

  private readonly statements = new Map<string, StatementSync>();
  private statement(sql: string): StatementSync {
    let st = this.statements.get(sql);
    if (!st) {
      if (this.statements.size >= 200) this.statements.clear();
      st = this.db.prepare(sql);
      this.statements.set(sql, st);
    }
    return st;
  }
  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.statement(sql).all(...params) as Row[];
  }
  private one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.statement(sql).get(...params) as Row | undefined;
  }
}

/** A caller that gave up before anything started: it is told so, and nothing is started. */
function checkSignal(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new MediaError('Cancelled.');
}

function checkRatio(r: unknown): AspectRatio {
  return ASPECT_RATIOS.includes(r as AspectRatio) ? (r as AspectRatio) : fail('Pick 4:5, 1:1, 2:3, 9:16 or 16:9.');
}

function checkTotal(refs: ImageRef[]): void {
  if (refs.reduce((n, r) => n + r.bytes.byteLength, 0) > MAX_REFS_TOTAL) fail('Those images are too large together. Use fewer or smaller ones.');
}

/** For a video: the image it was first made from (changed or upscaled videos come from a video). */
function withPoster(db: DatabaseSync, item: MediaItem): MediaItem {
  if (item.kind !== 'video') return item;
  let source = item.sourceId;
  for (let i = 0; source && i < 20; i += 1) {
    const r = db.prepare('SELECT j.kind, j.source_id, m.deleted, m.status FROM media m JOIN media_jobs j ON j.id = m.job_id WHERE m.id = ?').get(source) as Row | undefined;
    if (!r) return item;
    if (r.kind === 'image') return r.deleted || r.status !== 'ready' ? item : { ...item, posterId: source };
    source = (r.source_id as string | null) ?? undefined;
  }
  return item;
}

function parseStringList(v: SQLInputValue | undefined): string[] | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  try {
    const parsed = JSON.parse(v);
    if (Array.isArray(parsed) && parsed.length) return parsed.map(String);
  } catch {
    /* ignore malformed legacy values */
  }
  return undefined;
}

function toItem(r: Row): MediaItem {
  const opt = <T>(v: SQLInputValue | undefined, f: (x: SQLInputValue) => T) => (v === null || v === undefined ? undefined : f(v));
  const models = parseStringList(r.model_names);
  const products = parseStringList(r.product_names);
  return {
    id: r.id as string,
    jobId: r.job_id as string,
    kind: r.kind as MediaItem['kind'],
    task: r.task as MediaTask,
    status: r.status as MediaItem['status'],
    ...(r.error ? { error: r.error as string } : {}),
    ...(r.mime ? { mime: r.mime as string } : {}),
    ...(r.size != null ? { size: Number(r.size) } : {}),
    prompt: r.prompt as string,
    model: r.model as string,
    aspectRatio: r.aspect_ratio as MediaItem['aspectRatio'],
    ...(r.image_size ? { imageSize: r.image_size as MediaItem['imageSize'] } : {}),
    ...(r.duration_seconds != null ? { durationSeconds: Number(r.duration_seconds) } : {}),
    ...(r.sound != null ? { sound: Boolean(r.sound) } : {}),
    ...(r.resolution ? { resolution: r.resolution as MediaItem['resolution'] } : {}),
    ...(r.source_id ? { sourceId: r.source_id as string } : {}),
    references: Number(r.refs ?? 0),
    ...(models ? { models } : {}),
    ...(products ? { products } : {}),
    ...(r.board_id ? { boardId: r.board_id as string } : {}),
    ...(r.thread_id || r.board_id ? { threadId: (r.thread_id ?? r.board_id) as string } : {}),
    ...(r.session_id ? { sessionId: r.session_id as string } : {}),
    saved: Boolean(r.saved),
    ...(r.created_by ? { by: r.created_by as string } : {}),
    createdAt: Number(r.created_at),
    ...(opt(r.ended_at, Number) ? { endedAt: Number(r.ended_at) } : {}),
  };
}
