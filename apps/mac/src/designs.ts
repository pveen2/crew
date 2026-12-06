// Designs in the app: the list (kept current over the socket), the designs open on screen with
// their frames and kit, the owner's changes to frames (shown at once, saved in order, undoable),
// and the files frames name (`assets/…`, `kit/…`), fetched signed in and handed to the frames as
// blob: URLs. Frames draw in iframes sandboxed with allow-same-origin and no scripts, so the
// app's blob: URLs load in them and the canvas can edit their text.

import { useSyncExternalStore } from 'react';
import { toast } from '@crew/ui';
import type { CreateDesignRequest, DesignAssetResponse, DesignFrame, DesignKit, DesignListResponse, DesignResponse, DesignSummary, UpdateDesignRequest } from '@crew/protocol';
import { designOutsideImages, designRefs } from '@crew/protocol';
import { apiCall, apiRaw, conductorUrl, fetchBlob, getState, loadThread } from './store';
import { DesignFileCache, designFileRefs } from './design-canvas';
import { DesignSync, type DesignHistory, type HistoryStep } from './design-sync';

export type { FrameChange } from './design-sync';

interface DesignsState {
  /** Open designs this person can see, by id. Null until loaded. */
  list: Record<string, DesignSummary> | null;
  /** Designs opened on screen: every frame with its html, and the kit. */
  open: Record<string, DesignResponse>;
  loading: Record<string, boolean>;
  /** Designs that could not be opened, with the reason. */
  errors: Record<string, string>;
  /** Owner changes on their way to the conductor. */
  saving: number;
  /** Designs page: every design, yours, or others' shared with you (team server). Kept on this device. */
  scope: DesignsScope;
  /** The conductor has no designs (an older server): the Designs pages say so instead of failing. */
  unsupported: boolean;
  /** Covers: only the few frames a cover shows, by design, and which versions of them (coverSig). */
  covers: Record<string, DesignCoverFrames>;
}

export interface DesignCoverFrames {
  sig: string;
  frames: DesignFrame[];
  kit: DesignKit;
}

export type DesignsScope = 'all' | 'mine' | 'shared';
const SCOPE_KEY = 'crew.designs.scope';
function loadScope(): DesignsScope {
  try {
    const kept = localStorage.getItem(SCOPE_KEY);
    return kept === 'mine' || kept === 'shared' ? kept : 'all';
  } catch {
    return 'all';
  }
}

let state: DesignsState = { list: null, open: {}, loading: {}, errors: {}, saving: 0, scope: loadScope(), covers: {}, unsupported: false };
/** Bumped on a fresh start (reconnect): answers to older requests are dropped. */
let epoch = 0;

const listeners = new Set<() => void>();
const subscribeDesigns = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
function set(patch: Partial<DesignsState> | ((s: DesignsState) => Partial<DesignsState>)): void {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  for (const l of listeners) l();
}

export function useDesigns<T>(select: (s: DesignsState) => T): T {
  return useSyncExternalStore(subscribeDesigns, () => select(state));
}

export const designsState = () => state;

export function setDesignsScope(scope: DesignsScope): void {
  set({ scope });
  try {
    localStorage.setItem(SCOPE_KEY, scope);
  } catch {
    /* kept for this session */
  }
}

/** Open designs, newest change first; with a team server, yours (your thread) or the ones others started. */
export function designList(list: Record<string, DesignSummary> | null, me: string | null = null, scope: DesignsScope = 'all'): DesignSummary[] {
  const low = me?.toLowerCase();
  return Object.values(list ?? {})
    .filter((d) => !d.archivedAt && (!low || scope === 'all' || (scope === 'mine') === (d.threadCreatedBy?.toLowerCase() === low)))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export const frameCount = (n: number) => (n === 1 ? '1 frame' : `${n} frames`);

/** What the Designs pages say on a conductor from before designs. */
export const DESIGNS_NEED_UPDATE = 'Designs need a newer Crew server. Once it is updated, the designs you and the agents make show up here.';

// ---------------------------------------------------------------------------
// Loading

let listLoading: Promise<void> | null = null;
export function loadDesigns(): Promise<void> {
  listLoading ??= (async () => {
    const mine = epoch;
    try {
      const r = await apiRaw<DesignListResponse>('GET', '/api/designs');
      if (mine !== epoch) return;
      // Only a conductor from before designs has no such route.
      if (r.status === 404) return set({ list: {}, unsupported: true });
      if (r.status >= 400 || r.json.error) throw new Error(r.json.error ?? `HTTP ${r.status}`);
      set({ list: Object.fromEntries(r.json.designs.filter((d) => !d.archivedAt).map((d) => [d.id, d])), unsupported: false });
    } catch (err) {
      // An older conductor without designs: an empty list, not an error on every page.
      if (mine === epoch && state.list === null) set({ list: {} });
      console.warn('[designs] list:', (err as Error).message);
    }
  })().finally(() => (listLoading = null));
  return listLoading;
}

/** Designs kept open (their frames and kit) besides the one on screen: the least recently opened go first. */
const OPEN_MAX = 8;
/** Covers kept (a few frames each). */
const COVERS_MAX = 200;
/** Designs opened, oldest first. */
const opened: string[] = [];

/** One design with its frames and kit (again, with `fresh`). */
export function loadDesign(id: string, opts: { fresh?: boolean } = {}): Promise<void> {
  touchOpen(id);
  return sync.load(id, opts);
}

/** Opening a design: kept, and the least recently opened ones beyond OPEN_MAX let go (never the one on screen). */
function touchOpen(id: string): void {
  const at = opened.indexOf(id);
  if (at >= 0) opened.splice(at, 1);
  opened.push(id);
  const view = getState().view;
  const onScreen = view.name === 'design' ? view.designId : null;
  for (let i = 0; opened.length > OPEN_MAX && i < opened.length; ) {
    const old = opened[i]!;
    if (old === id || old === onScreen) {
      i += 1;
      continue;
    }
    opened.splice(i, 1);
    sync.drop(old);
    set((s) => ({ open: omit(s.open, old), loading: omit(s.loading, old), errors: omit(s.errors, old) }));
  }
}

/** Frames fetched for a cover: the most any cover shows, so every size shares one copy. */
const COVER_FRAMES = 3;

/** Which versions of which frames a cover shows: a cover is fetched again only when this changes. */
export function coverSig(design: Pick<DesignSummary, 'cover'>): string {
  return design.cover
    .slice(0, COVER_FRAMES)
    .map((c) => `${c.key}:${c.updatedAt}`)
    .join(',');
}

const coversLoading = new Set<string>();
/**
 * The frames a cover shows, without the rest of the design: a library of long designs would
 * otherwise load every page of every design, and reload a whole design whenever it changes.
 */
export async function loadCover(design: Pick<DesignSummary, 'id' | 'cover'>): Promise<void> {
  const sig = coverSig(design);
  const key = `${design.id}|${sig}`;
  if (!sig || state.open[design.id] || state.covers[design.id]?.sig === sig || coversLoading.has(key)) return;
  coversLoading.add(key);
  const mine = epoch;
  try {
    const keys = design.cover.slice(0, COVER_FRAMES).map((c) => c.key);
    const d = await apiCall<DesignResponse>('GET', `/api/designs/${encodeURIComponent(design.id)}?frames=${keys.map(encodeURIComponent).join(',')}`);
    if (mine !== epoch) return;
    // An older conductor sends every frame: only the cover's are kept.
    const frames = d.frames.filter((f) => keys.includes(f.key));
    set((s) => {
      const covers = { ...omit(s.covers, design.id), [design.id]: { sig, frames, kit: d.kit } };
      // The oldest covers go past the cap (a cover on screen asks again).
      for (const old of Object.keys(covers).slice(0, Math.max(0, Object.keys(covers).length - COVERS_MAX))) delete covers[old];
      return { covers };
    });
    pruneDesignFiles(design.id);
  } catch (err) {
    console.warn('[designs] cover:', (err as Error).message);
  } finally {
    coversLoading.delete(key);
  }
}

/** A design as shown now (its frames with the owner's changes on their way), and its summary in the list. */
function showDesign(id: string, d: DesignResponse): void {
  const summary: DesignSummary = { ...d };
  delete (summary as Partial<DesignResponse>).frames;
  delete (summary as Partial<DesignResponse>).kit;
  set((s) => ({
    open: { ...s.open, [id]: d },
    list: s.list && !d.archivedAt ? { ...s.list, [id]: summary } : s.list,
  }));
  pruneDesignFiles(id);
}

/** Saves, answers and undo for the designs on screen (design-sync.ts). */
const sync = new DesignSync({
  request: (method, path, body) => apiRaw(method, path, body),
  shown: (id) => state.open[id],
  show: showDesign,
  saving: (delta) => set((s) => ({ saving: s.saving + delta })),
  loading: (id, on, error) =>
    set((s) => {
      const errors = { ...s.errors };
      if (error) errors[id] = error;
      else if (!on) delete errors[id];
      return { loading: { ...s.loading, [id]: on }, errors };
    }),
  tell: (note) => (note.error ? toast.error({ title: note.title, description: note.description }) : toast({ title: note.title, description: note.description })),
  later: (fn, ms) => void window.setTimeout(fn, ms),
});

/** After a reconnect: the list, the designs on screen, and the thread beside the open one. */
export async function reloadDesigns(): Promise<void> {
  epoch += 1;
  sync.restart();
  listLoading = null;
  await loadDesigns();
  set({ loading: {} });
  for (const id of Object.keys(state.open)) await loadDesign(id, { fresh: true });
  const view = getState().view;
  if (view.name === 'design') {
    const threadId = state.open[view.designId]?.threadId ?? state.list?.[view.designId]?.threadId;
    if (threadId) await loadThread(threadId);
  }
}

/** A design changed on the conductor (made, renamed, frames put, moved, edited, closed or deleted). */
export function onDesignMessage(design: DesignSummary, deleted: boolean, frames: string[]): void {
  set((s) => {
    if (!s.list) return {};
    const list = { ...s.list };
    if (deleted || design.archivedAt) delete list[design.id];
    else list[design.id] = design;
    return { list };
  });
  const here = state.open[design.id];
  if (!here) return;
  if (deleted) {
    set((s) => ({ errors: { ...s.errors, [design.id]: 'This design was deleted.' } }));
    return;
  }
  // The title and whether it is closed, at once; the frames come with the fetch the notice leads to
  // (none when what is shown is as new already: this instance's own saves come back as notices too).
  if (design.updatedAt >= here.updatedAt) set((s) => (s.open[design.id] ? { open: { ...s.open, [design.id]: { ...s.open[design.id]!, title: design.title, archivedAt: design.archivedAt } } } : {}));
  sync.heard(design, frames);
}

// ---------------------------------------------------------------------------
// The design itself

export async function createDesign(title: string, threadId?: string): Promise<DesignSummary> {
  const d = await apiCall<DesignSummary>('POST', '/api/designs', { title, ...(threadId ? { threadId } : {}) } satisfies CreateDesignRequest);
  set((s) => ({ list: { ...(s.list ?? {}), [d.id]: d } }));
  return d;
}

async function updateDesign(id: string, req: UpdateDesignRequest): Promise<DesignSummary> {
  const d = await apiCall<DesignSummary>('PATCH', `/api/designs/${encodeURIComponent(id)}`, req);
  set((s) => ({
    list: s.list ? (d.archivedAt ? omit(s.list, id) : { ...s.list, [id]: d }) : s.list,
    open: s.open[id] ? { ...s.open, [id]: { ...s.open[id]!, title: d.title, archivedAt: d.archivedAt } } : s.open,
  }));
  return d;
}

export function renameDesign(id: string, title: string): Promise<DesignSummary> {
  return updateDesign(id, { title });
}

/** Close a design (out of the list), with Undo in a toast. */
export function closeDesign(id: string): void {
  const before = state.list?.[id];
  set((s) => ({ list: s.list ? omit(s.list, id) : s.list }));
  const failed = (err: Error) => {
    if (before) set((s) => ({ list: s.list ? { ...s.list, [id]: before } : s.list }));
    toast.error({ title: 'Could not close the design', description: err.message });
  };
  updateDesign(id, { archived: true }).then(
    () =>
      toast({
        title: 'Design closed',
        description: 'Its thread still has it',
        action: { label: 'Undo', onAction: () => void reopenDesign(id) },
      }),
    failed,
  );
}

export async function reopenDesign(id: string): Promise<void> {
  try {
    await updateDesign(id, { archived: false });
  } catch (err) {
    toast.error({ title: 'Could not reopen the design', description: (err as Error).message });
  }
}

function omit<T>(rec: Record<string, T>, key: string): Record<string, T> {
  const out = { ...rec };
  delete out[key];
  return out;
}

// ---------------------------------------------------------------------------
// The owner's changes to frames

/** One history per design for this session: it outlives the page, so the chat opening or closing keeps it. */
export function historyOf(id: string): DesignHistory {
  return sync.history(id);
}

/** The owner changed frames: kept for ⌘Z, shown at once, then saved (design-sync.ts). Resolves false when it did not go through. */
export function commitStep(id: string, step: HistoryStep): Promise<boolean> {
  return sync.commit(id, step);
}

/** ⌘Z (back) or ⇧⌘Z, unless someone wrote the frames since: then the step leaves the history and the owner is told. */
export function replayStep(id: string, back: boolean): Promise<boolean> {
  return sync.replay(id, back);
}

/** Copies of frames beside them, one after another; Undo takes them off again (while no one changed them). Resolves the copies' keys. */
export async function duplicateFrames(id: string, keys: readonly string[]): Promise<string[]> {
  const copies: DesignFrame[] = [];
  for (const key of keys) {
    const copy = await sync.duplicate(id, key);
    if (copy) copies.push(copy);
  }
  sync.pushCopies(id, copies);
  return copies.map((c) => c.key);
}

/** Stores an image with the design; resolves how frames name it (`assets/<file>`). */
export async function uploadDesignAsset(id: string, blob: Blob, name: string): Promise<string> {
  const q = new URLSearchParams({ name: name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'image' });
  const r = await apiRaw<DesignAssetResponse>('POST', `/api/designs/${encodeURIComponent(id)}/assets?${q}`, blob);
  if (r.status >= 400 || r.json.error) throw new Error(r.json.error ?? `HTTP ${r.status}`);
  return r.json.ref;
}

// ---------------------------------------------------------------------------
// Files frames name

const fileCache = new DesignFileCache({
  // A web image is fetched by the conductor only while a frame it stores names it: one an undo just
  // brought back is asked for once that save is through.
  fetch: async (path) => {
    const web = /^\/api\/designs\/([^/?]+)\/image\?/.exec(path);
    if (web) await sync.idle(decodeURIComponent(web[1]!));
    return fetchBlob(path);
  },
  createUrl: (blob) => URL.createObjectURL(blob),
  revokeUrl: (url) => URL.revokeObjectURL(url),
  later: (fn, ms) => void window.setTimeout(fn, ms),
});

/** Every blob: URL handed out, back to the name (or web address) it stands for, to save frames with their names. */
export const fileUrls: ReadonlyMap<string, string> = fileCache.names;

/** A frame's file, fetched signed in once, with its blob: URL. */
function designFile(designId: string, ref: string, kitVersion: string, opts: { fresh?: boolean } = {}): Promise<{ blob: Blob; url: string } | undefined> {
  return fileCache.get(conductorUrl(), designId, ref, kitVersion, opts);
}

/** A view (the canvas, a cover) shows a design's files until the answer is called. */
export function holdDesignFiles(designId: string): () => void {
  return fileCache.hold(designId);
}

const pruneTimers = new Map<string, number>();
/**
 * After a design changed: files no frame on screen or in a cover names any more (a replaced photo,
 * a frame taken off) are let go. A few seconds later, so a page being rebuilt has its new files.
 * Undo of Replace photo names the old image again and simply fetches it again.
 */
function pruneDesignFiles(designId: string): void {
  window.clearTimeout(pruneTimers.get(designId));
  pruneTimers.set(
    designId,
    window.setTimeout(() => {
      pruneTimers.delete(designId);
      const open = state.open[designId];
      const cover = state.covers[designId];
      const kit = open?.kit ?? cover?.kit;
      if (!kit) return;
      const texts = [...(open?.frames ?? []).map((f) => f.html), ...(cover?.frames ?? []).map((f) => f.html)];
      fileCache.prune(designId, new Set([...designFileRefs(kit.css, 'css'), ...texts.flatMap((t) => designFileRefs(t))]), kit.version);
    }, 5000),
  );
}

/** A frame's file as a blob: URL (cached), or undefined when it cannot be had. */
export async function designFileUrl(designId: string, ref: string, kitVersion: string): Promise<string | undefined> {
  return (await designFile(designId, ref, kitVersion))?.url;
}

/**
 * The addresses for every file the given frames' html and the kit name; ones that fail are left out.
 * `stored`: only the design's and the kit's own files, not the web images (which can take the
 * conductor seconds to fetch, and need not hold up the rest of the artboard).
 */
export async function resolveDesignFiles(designId: string, html: string[], kit: Pick<DesignKit, 'css' | 'version'>, which: 'stored' | 'all' = 'all'): Promise<Map<string, string>> {
  const names = (text: string, kind?: 'css') => (which === 'stored' ? designRefs(text, kind) : designFileRefs(text, kind));
  const refs = [...new Set([...names(kit.css, 'css'), ...html.flatMap((t) => names(t))])];
  const urls = await Promise.all(refs.map((r) => designFileUrl(designId, r, kit.version)));
  return new Map(refs.flatMap((r, i) => (urls[i] ? [[r, urls[i]!] as const] : [])));
}

/** Whether frames or the kit draw any image from the web. */
export function drawsWebImages(html: string[], kit: Pick<DesignKit, 'css'>): boolean {
  return designOutsideImages(kit.css, 'css').length > 0 || html.some((t) => designOutsideImages(t).length > 0);
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * A file as a data: URL, for a page that has to carry everything with it (an export): web images
 * too, the same bytes the artboard shows (the export window never reaches the network). `fresh`: a
 * web image that could not be had before is asked for once more.
 */
export async function designFileDataUrl(designId: string, ref: string, kitVersion: string, opts: { fresh?: boolean } = {}): Promise<string | undefined> {
  const blob = (await designFile(designId, ref, kitVersion, opts))?.blob;
  return blob ? dataUrl(blob) : undefined;
}
