// Create in the app: the images and videos the conductor made, kept up to date over the socket,
// the choices in the composer, and previews (small copies kept on this device, so a grid of 4K
// images does not load them in full every time).

import { useSyncExternalStore } from 'react';
import type { DeriveMediaRequest, GenerateImagesRequest, MediaCounts, MediaItem, MediaListResponse, MediaModels, MediaRatio, MediaImageSize } from '@crew/protocol';
import { apiCall, conductorUrl, fetchBlob } from './store';

export type MediaFilter = 'all' | 'saved' | 'videos';

export interface MediaBatch {
  jobId: string;
  createdAt: number;
  items: MediaItem[];
}

interface MediaState {
  /** Every item loaded so far, by id (all filters together). */
  items: Record<string, MediaItem>;
  models: MediaModels | null;
  counts: MediaCounts;
  /** Per filter: loaded once, older ones to load, where to go on from. */
  pages: Partial<Record<MediaFilter, { more: boolean; cursor: string | null }>>;
  /** Per filter: a page is on its way. */
  loading: Partial<Record<MediaFilter, boolean>>;
  /** Per board or chat thread: its generation history has been loaded once. */
  boardLoaded: Record<string, boolean>;
  /** Per board or chat thread: its generation history is on its way. */
  boardLoading: Record<string, boolean>;
  error: string | null;
  /** On each board: its chat's composer writes messages, or makes images. */
  boardMode: Record<string, 'chat' | 'generate'>;
  /** Asked from elsewhere (Change… in the detail view): the image the Create composer should edit. */
  editing: MediaItem | null;
  /** Asked from a board's chat output: the image that board's Generate composer should edit. */
  boardEditing: Record<string, MediaItem | null>;
}

let state: MediaState = {
  items: {},
  models: null,
  counts: { all: 0, saved: 0, videos: 0 },
  pages: {},
  loading: {},
  boardLoaded: {},
  boardLoading: {},
  error: null,
  boardMode: {},
  editing: null,
  boardEditing: {},
};
/** Bumped on a fresh start (reconnect): answers to older requests are dropped. */
let epoch = 0;
/** Deleted here or by a teammate: a page that answers late must not bring these back. */
const gone = new Set<string>();

const listeners = new Set<() => void>();
const subscribeMedia = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
function set(patch: Partial<MediaState> | ((s: MediaState) => Partial<MediaState>)): void {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  for (const l of listeners) l();
}

export function useMedia<T>(select: (s: MediaState) => T): T {
  return useSyncExternalStore(subscribeMedia, () => select(state));
}

export const mediaState = () => state;

/** What a filter shows: newest request first, its images in order. */
export function mediaOf(items: Record<string, MediaItem>, filter: MediaFilter): MediaItem[] {
  return Object.values(items)
    .filter((i) => (filter === 'saved' ? i.saved : filter === 'videos' ? i.kind === 'video' : true))
    .sort((a, b) => b.createdAt - a.createdAt || (a.jobId < b.jobId ? 1 : a.jobId > b.jobId ? -1 : 0) || a.id.localeCompare(b.id));
}

/**
 * Generations belonging to a thread, grouped by request in chronological order (oldest first):
 * on a board, the ones made for it (from its Generate composer or by its agent); in a chat, the
 * ones its agents made. With `sessionId`: only the ones that agent's session made (a specialist's chat).
 */
export function threadMediaBatches(items: Record<string, MediaItem>, threadId: string, sessionId?: string): MediaBatch[] {
  const byJob = new Map<string, MediaItem[]>();
  for (const item of Object.values(items)) {
    if ((item.boardId ?? item.threadId) !== threadId) continue;
    if (sessionId && item.sessionId !== sessionId) continue;
    const list = byJob.get(item.jobId);
    if (list) list.push(item);
    else byJob.set(item.jobId, [item]);
  }
  const batches: MediaBatch[] = [];
  for (const [jobId, list] of byJob) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    batches.push({ jobId, createdAt: list[0]!.createdAt, items: list });
  }
  batches.sort((a, b) => a.createdAt - b.createdAt || a.jobId.localeCompare(b.jobId));
  return batches;
}

/** Per thread loaded below: asked for as a board or as a chat (reloaded the same way). */
const scopes = new Map<string, 'board' | 'thread'>();

/** A thread's history is read a page at a time; past this many pages the oldest stay unloaded. */
const THREAD_PAGES = 40;

/** Loads the generation history of one board, or one chat thread (all of it), so its chat feed shows past runs. */
export async function loadThreadMedia(threadId: string, opts: { fresh?: boolean; board?: boolean } = {}): Promise<void> {
  if (!threadId || state.boardLoading[threadId] || (state.boardLoaded[threadId] && !opts.fresh)) return;
  const scope = opts.board ? 'board' : 'thread';
  scopes.set(threadId, scope);
  set((s) => ({ boardLoading: { ...s.boardLoading, [threadId]: true } }));
  const mine = epoch;
  try {
    let before: string | null = null;
    for (let page = 0; page < THREAD_PAGES; page += 1) {
      const q: URLSearchParams = new URLSearchParams({ [scope]: threadId, ...(before ? { before } : {}) });
      const r: MediaListResponse = await apiCall<MediaListResponse>('GET', `/api/media?${q}`);
      if (mine !== epoch) return;
      set((s) => ({ items: mergePage(s.items, r.items), models: r.models, counts: r.counts }));
      before = r.more ? r.cursor : null;
      if (!before) break;
      if (page === THREAD_PAGES - 1) console.warn(`[media] ${threadId}: only the newest ${THREAD_PAGES} pages of its Create history are shown.`);
    }
    set((s) => ({
      boardLoaded: { ...s.boardLoaded, [threadId]: true },
      boardLoading: { ...s.boardLoading, [threadId]: false },
    }));
  } catch {
    if (mine !== epoch) return;
    set((s) => ({ boardLoading: { ...s.boardLoading, [threadId]: false } }));
  }
}
/** The first page of a filter (again, with `fresh`), or the next one. */
export async function loadMedia(filter: MediaFilter, opts: { more?: boolean; fresh?: boolean } = {}): Promise<void> {
  const page = state.pages[filter];
  if (state.loading[filter] || (page && !opts.more && !opts.fresh) || (opts.more && !page?.more)) return;
  set((s) => ({ loading: { ...s.loading, [filter]: true }, error: null }));
  const mine = epoch;
  try {
    const q = new URLSearchParams({ filter });
    if (opts.more && page?.cursor) q.set('before', page.cursor);
    const r = await apiCall<MediaListResponse>('GET', `/api/media?${q}`);
    if (mine !== epoch) return;
    set((s) => ({
      items: mergePage(s.items, r.items),
      models: r.models,
      counts: r.counts,
      pages: { ...s.pages, [filter]: { more: r.more, cursor: r.cursor } },
      loading: { ...s.loading, [filter]: false },
    }));
  } catch (err) {
    if (mine !== epoch) return;
    set((s) => ({ loading: { ...s.loading, [filter]: false }, error: (err as Error).message }));
  }
}

/**
 * A page into what is here: deleted ones stay out; one here already wins (the socket told about
 * it since), unless it is still being made here and the page has it finished.
 */
function mergePage(items: Record<string, MediaItem>, page: MediaItem[]): Record<string, MediaItem> {
  const out = { ...items };
  for (const i of page) {
    if (gone.has(i.id)) continue;
    const here = out[i.id];
    if (!here || (here.status === 'pending' && i.status !== 'pending')) out[i.id] = i;
  }
  return out;
}

/** After a reconnect: the filters and boards opened before, from the top again (things finished meanwhile). */
export async function reloadMedia(): Promise<void> {
  const opened = [...new Set([...Object.keys(state.pages), ...Object.keys(state.loading).filter((f) => state.loading[f as MediaFilter])])] as MediaFilter[];
  const boards = [...new Set([...Object.keys(state.boardLoaded), ...Object.keys(state.boardLoading).filter((b) => state.boardLoading[b])])];
  // Answers to anything asked before this are dropped, whether or not a page was open.
  epoch += 1;
  if (!opened.length && !boards.length) return;
  // From scratch: something a teammate deleted meanwhile must not stay on screen.
  set({ pages: {}, items: {}, loading: {}, boardLoaded: {}, boardLoading: {} });
  for (const f of opened) await loadMedia(f, { fresh: true });
  for (const b of boards) await loadThreadMedia(b, { fresh: true, board: scopes.get(b) === 'board' });
}

/** An item changed on the conductor (made, failed, saved, deleted). Counts follow along. */
export function onMediaMessage(item: MediaItem, deleted: boolean): void {
  set((s) => {
    const was = s.items[item.id];
    const items = { ...s.items };
    const counts = { ...s.counts };
    const tally = (i: MediaItem, by: number) => {
      counts.all += by;
      if (i.saved) counts.saved += by;
      if (i.kind === 'video') counts.videos += by;
    };
    // An item not loaded here counts only when it is new (pending) or goes; an older one that
    // changed was already counted, as it was.
    // A finished one never goes back to being made, and a deleted one never comes back (a late
    // answer to the request that started it).
    if (!deleted && (gone.has(item.id) || (was && was.status !== 'pending' && item.status === 'pending'))) return {};
    if (deleted) {
      gone.add(item.id);
      const oldThumb = thumbs.get(item.id);
      if (oldThumb) {
        thumbs.delete(item.id);
        void oldThumb.then((u) => URL.revokeObjectURL(u)).catch(() => undefined);
      }
    }
    if (was) tally(was, -1);
    if (deleted) {
      if (!was) tally(item, -1);
      delete items[item.id];
      // Videos showed this image on their tile: not any more.
      for (const v of Object.values(items)) if (v.posterId === item.id) items[v.id] = { ...v, posterId: undefined };
    } else {
      items[item.id] = item;
      if (was || item.status === 'pending') tally(item, 1);
    }
    return { items, counts };
  });
}

export async function generateImages(req: GenerateImagesRequest): Promise<MediaItem[]> {
  const r = await apiCall<{ items: MediaItem[] }>('POST', '/api/media', req);
  for (const i of r.items) onMediaMessage(i, false);
  return r.items;
}

export async function deriveMedia(id: string, req: DeriveMediaRequest): Promise<MediaItem[]> {
  const r = await apiCall<{ items: MediaItem[] }>('POST', `/api/media/${encodeURIComponent(id)}/derive`, req);
  for (const i of r.items) onMediaMessage(i, false);
  return r.items;
}

export async function saveMedia(id: string, saved: boolean): Promise<void> {
  const r = await apiCall<{ item: MediaItem }>('POST', `/api/media/${encodeURIComponent(id)}/save`, { saved });
  onMediaMessage(r.item, false);
}

export async function deleteMedia(id: string): Promise<void> {
  const item = state.items[id];
  await apiCall('POST', `/api/media/${encodeURIComponent(id)}/delete`);
  if (item && state.items[id]) onMediaMessage(item, true);
}

export function setBoardMode(board: string, mode: 'chat' | 'generate'): void {
  set((s) => ({ boardMode: { ...s.boardMode, [board]: mode } }));
}

export function editInComposer(item: MediaItem | null): void {
  set({ editing: item });
}

export function editInBoardComposer(board: string, item: MediaItem | null): void {
  set((s) => ({ boardEditing: { ...s.boardEditing, [board]: item } }));
}

// ---------------------------------------------------------------------------
// The composer's choices, kept on this device

export interface ComposerChoices {
  model: string;
  aspectRatio: MediaRatio;
  count: number;
  imageSize: MediaImageSize;
}
const CHOICES_KEY = 'crew.create.choices';

export function loadChoices(models: MediaModels | null): ComposerChoices {
  let kept: Partial<ComposerChoices> = {};
  try {
    kept = JSON.parse(localStorage.getItem(CHOICES_KEY) ?? '{}') as Partial<ComposerChoices>;
  } catch {
    /* none kept */
  }
  const model = models?.image.some((m) => m.id === kept.model) ? kept.model! : (models?.defaultImage ?? '');
  return {
    model,
    aspectRatio: kept.aspectRatio ?? '4:5',
    count: kept.count && kept.count >= 1 && kept.count <= 4 ? kept.count : 4,
    imageSize: kept.imageSize === '2K' || kept.imageSize === '4K' ? kept.imageSize : '1K',
  };
}

export function saveChoices(c: ComposerChoices): void {
  try {
    localStorage.setItem(CHOICES_KEY, JSON.stringify(c));
  } catch {
    /* kept for this session */
  }
}

// ---------------------------------------------------------------------------
// Previews and files

const THUMB_WIDTH = 720;
const THUMB_CACHE = 'crew-media-previews-v1';
const THUMBS_MAX = 200;
const thumbs = new Map<string, Promise<string>>();
let thumbCachePromise: Promise<Cache | null> | null = null;
function openThumbCache(): Promise<Cache | null> {
  if (thumbCachePromise) return thumbCachePromise;
  thumbCachePromise = (async () => {
    try {
      return await caches.open(THUMB_CACHE);
    } catch {
      return null;
    }
  })();
  return thumbCachePromise;
}

/** Limit concurrent 4K bitmap decodes + WebP encodes on the main thread. */
let activeThumbJobs = 0;
const MAX_THUMB_JOBS = 4;
const thumbQueue: Array<() => void> = [];
function runThumbSlot<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      activeThumbJobs++;
      fn().then(resolve, reject).finally(() => {
        activeThumbJobs--;
        thumbQueue.shift()?.();
      });
    };
    if (activeThumbJobs < MAX_THUMB_JOBS) start();
    else thumbQueue.push(start);
  });
}

/**
 * A small copy of an image as a blob: URL. Made once from the full image and kept in this
 * device's cache, so the grid loads the full file only the first time.
 */
export function mediaThumb(id: string): Promise<string> {
  let p = thumbs.get(id);
  if (p) {
    thumbs.delete(id);
    thumbs.set(id, p);
    return p;
  }
  p = (async () => {
    const key = `https://previews.crew.invalid/${encodeURIComponent(conductorUrl())}/${id}`;
    const cache = await openThumbCache();
    if (cache) {
      try {
        const hit = await cache.match(key);
        if (hit) return URL.createObjectURL(await hit.blob());
      } catch {
        /* fall through */
      }
    }
    return runThumbSlot(async () => {
      const full = await fetchBlob(`/api/media/${encodeURIComponent(id)}/file?preview=1`);
      if (!full.type.startsWith('image/')) throw new Error('Not an image');
      let small: Blob = full;
      try {
        const bmp = await createImageBitmap(full);
        if (bmp.width > THUMB_WIDTH) {
          const h = Math.round((bmp.height * THUMB_WIDTH) / bmp.width);
          const canvas = new OffscreenCanvas(THUMB_WIDTH, h);
          canvas.getContext('2d')!.drawImage(bmp, 0, 0, THUMB_WIDTH, h);
          small = await canvas.convertToBlob({ type: 'image/webp', quality: 0.86 });
        }
        bmp.close();
      } catch {
        /* not decodable here: the full file is the preview */
      }
      await cache?.put(key, new Response(small, { headers: { 'content-type': small.type } })).catch(() => undefined);
      return URL.createObjectURL(small);
    });
  })();
  p.catch(() => thumbs.delete(id));
  thumbs.set(id, p);
  while (thumbs.size > THUMBS_MAX) {
    const oldest = thumbs.entries().next().value;
    if (!oldest) break;
    thumbs.delete(oldest[0]);
    void oldest[1].then((u) => URL.revokeObjectURL(u)).catch(() => undefined);
  }
  return p;
}

/** The full file as a blob: URL. Only the last few are kept (they can be large). */
const fulls = new Map<string, Promise<string>>();
const FULLS_KEPT = 6;
export function mediaFull(id: string): Promise<string> {
  let p = fulls.get(id);
  if (p) {
    fulls.delete(id);
    fulls.set(id, p);
    return p;
  }
  p = fetchBlob(`/api/media/${encodeURIComponent(id)}/file`).then((b) => URL.createObjectURL(b));
  p.catch(() => fulls.delete(id));
  fulls.set(id, p);
  while (fulls.size > FULLS_KEPT) {
    const [oldest, url] = fulls.entries().next().value!;
    fulls.delete(oldest);
    void url.then((u) => URL.revokeObjectURL(u)).catch(() => undefined);
  }
  return p;
}

/**
 * The image a tile shows: the item itself, or for a video the image it was first made from (a
 * changed or upscaled video was made from another video).
 */
export function posterOf(item: MediaItem, items: Record<string, MediaItem>): string | undefined {
  if (item.kind === 'video' && item.posterId) return item.posterId;
  let at: MediaItem | undefined = item;
  for (let i = 0; at && at.kind === 'video' && i < 20; i += 1) at = at.sourceId ? items[at.sourceId] : undefined;
  return at?.kind === 'image' ? at.id : undefined;
}

/** The full file's bytes (download, copy, use as a reference). */
export function mediaBlob(id: string): Promise<Blob> {
  return fetchBlob(`/api/media/${encodeURIComponent(id)}/file`);
}

/** A generated image or video's bytes as a File, to attach it to a thread or composer. */
export async function mediaFile(item: MediaItem): Promise<File> {
  const blob = await mediaBlob(item.id);
  const mime = (blob.type || item.mime || (item.kind === 'video' ? 'video/mp4' : 'image/png')).split(';')[0]!.trim().toLowerCase();
  const ext =
    mime === 'image/jpeg'
      ? 'jpg'
      : mime === 'image/webp'
        ? 'webp'
        : mime === 'video/mp4'
          ? 'mp4'
          : mime === 'video/webm'
            ? 'webm'
            : mime === 'video/quicktime'
              ? 'mov'
              : 'png';
  const slug = item.prompt
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 48)
    .replace(/[^\w -]+/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .toLowerCase();
  const prefix = item.kind === 'video' ? 'video' : 'generated';
  const name = slug ? `${slug}-${item.id.slice(0, 6)}.${ext}` : `${prefix}-${item.id}.${ext}`;
  return new File([blob], name, { type: mime });
}
