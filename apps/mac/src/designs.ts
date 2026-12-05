// Designs in the app: the list (kept current over the socket), the designs open on screen with
// their frames and kit, the owner's changes to frames (shown at once, saved in order, undoable),
// and the files frames name (`assets/…`, `kit/…`), fetched signed in and handed to the frames as
// blob: URLs. Frames draw in iframes sandboxed with allow-same-origin and no scripts, so the
// app's blob: URLs load in them and the canvas can edit their text.

import { useSyncExternalStore } from 'react';
import { toast } from '@crew/ui';
import type {
  CreateDesignRequest,
  DesignAssetResponse,
  DesignFrame,
  DesignKit,
  DesignListResponse,
  DesignResponse,
  DesignSummary,
  DuplicateDesignFrameResponse,
  UpdateDesignFramesRequest,
  UpdateDesignRequest,
} from '@crew/protocol';
import { designRefs } from '@crew/protocol';
import { apiCall, apiRaw, conductorUrl, fetchBlob, getState, loadThread } from './store';
import { DesignFileCache, DesignHistory, framesChangedElsewhere } from './design-canvas';

export type FrameChange = UpdateDesignFramesRequest['frames'][number];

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
function set(patch: Partial<DesignsState> | ((s: DesignsState) => Partial<DesignsState>)): void {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  for (const l of listeners) l();
}

export function useDesigns<T>(select: (s: DesignsState) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => select(state),
  );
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

/** One design with its frames and kit (again, with `fresh`). */
export async function loadDesign(id: string, opts: { fresh?: boolean } = {}): Promise<void> {
  if (state.loading[id] || (state.open[id] && !opts.fresh)) return;
  set((s) => ({ loading: { ...s.loading, [id]: true } }));
  const mine = epoch;
  try {
    const d = await apiCall<DesignResponse>('GET', `/api/designs/${encodeURIComponent(id)}`);
    if (mine !== epoch) return;
    keepDesign(d);
    set((s) => {
      const errors = { ...s.errors };
      delete errors[id];
      return { errors, loading: { ...s.loading, [id]: false } };
    });
  } catch (err) {
    if (mine !== epoch) return;
    set((s) => ({ loading: { ...s.loading, [id]: false }, errors: { ...s.errors, [id]: (err as Error).message } }));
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
    set((s) => ({ covers: { ...s.covers, [design.id]: { sig, frames, kit: d.kit } } }));
    pruneDesignFiles(design.id);
  } catch (err) {
    console.warn('[designs] cover:', (err as Error).message);
  } finally {
    coversLoading.delete(key);
  }
}

/**
 * A design as the server has it, with the owner's changes still on their way kept on top. A frame
 * whose html someone else changed meanwhile (a teammate's edit arrives only as a reload, without
 * `frames`) leaves this instance's undo history, so an undo never writes over their work.
 * `ours`: keys this instance just changed itself.
 */
function keepDesign(d: DesignResponse, ours: Iterable<string> = []): void {
  const stamps = new Map(d.frames.map((f) => [f.key, f.updatedAt]));
  const elsewhere = framesChangedElsewhere(serverStamps.get(d.id), d.frames, (key, at) => ownStamps.has(`${d.id}|${key}|${at}`), new Set(ours));
  if (elsewhere.length) historyOf(d.id).forgetHtml(elsewhere);
  serverStamps.set(d.id, stamps);
  set((s) => {
    const here = s.open[d.id];
    const waiting = pendingKeys.get(d.id);
    let frames = d.frames;
    if (here && waiting?.size) {
      const mineNow = new Map(here.frames.map((f) => [f.key, f]));
      frames = d.frames.filter((f) => !waiting.has(f.key) || mineNow.has(f.key)).map((f) => (waiting.has(f.key) ? mineNow.get(f.key)! : f));
      // A frame restored here and not on the server yet stays too.
      for (const f of here.frames) if (waiting.has(f.key) && !frames.some((x) => x.key === f.key)) frames.push(f);
    }
    const summary: DesignSummary = { ...d, frameCount: frames.length };
    delete (summary as Partial<DesignResponse>).frames;
    delete (summary as Partial<DesignResponse>).kit;
    return {
      open: { ...s.open, [d.id]: { ...d, frames } },
      list: s.list && !d.archivedAt ? { ...s.list, [d.id]: summary } : s.list,
    };
  });
  pruneDesignFiles(d.id);
}

/** After a reconnect: the list, the designs on screen, and the thread beside the open one. */
export async function reloadDesigns(): Promise<void> {
  epoch += 1;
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

const refetchTimers = new Map<string, number>();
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
  // An agent wrote frames: undoing an older text edit of those would overwrite its work.
  if (frames.length) historyOf(design.id).forgetHtml(frames);
  // Our own saves come back as messages too: those need no reload, the answer had them.
  const ours = !frames.length && (pendingKeys.get(design.id)?.size || design.updatedAt <= here.updatedAt);
  if (ours) {
    set((s) => (s.open[design.id] ? { open: { ...s.open, [design.id]: { ...s.open[design.id]!, title: design.title, archivedAt: design.archivedAt } } } : {}));
    return;
  }
  // Several pushes in a row: one reload.
  window.clearTimeout(refetchTimers.get(design.id));
  refetchTimers.set(
    design.id,
    window.setTimeout(() => {
      refetchTimers.delete(design.id);
      void loadDesign(design.id, { fresh: true });
    }, 120),
  );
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

const histories = new Map<string, DesignHistory>();
/** One history per design for this session: it outlives the page, so the chat opening or closing keeps it. */
export function historyOf(id: string): DesignHistory {
  let h = histories.get(id);
  if (!h) histories.set(id, (h = new DesignHistory()));
  return h;
}

/** Per design: frames with a change on its way, and how many (their local copy wins over a reload). */
const pendingKeys = new Map<string, Map<string, number>>();
function hold(id: string, keys: string[], by: 1 | -1): void {
  const m = pendingKeys.get(id) ?? new Map<string, number>();
  for (const k of keys) {
    const n = (m.get(k) ?? 0) + by;
    if (n > 0) m.set(k, n);
    else m.delete(k);
  }
  pendingKeys.set(id, m);
}

/**
 * Per design: each frame's updatedAt as the server last said, and the ones our own saves made. A
 * text edit started from an older stamp still goes through when only our own saves came after it
 * (two quick toolbar changes); one an agent made is refused (409).
 */
const serverStamps = new Map<string, Map<string, number>>();
const ownStamps = new Set<string>();
function baseFor(id: string, key: string, base: number | undefined): number | undefined {
  const now = serverStamps.get(id)?.get(key);
  if (now === undefined || base === undefined) return base;
  return now === base || ownStamps.has(`${id}|${key}|${now}`) ? now : base;
}

/** Saves go one after another, so a slow one never lands after a newer one. */
const queues = new Map<string, Promise<void>>();

/** A frame as it is after a change (deleted: undefined). */
function applied(frame: DesignFrame | undefined, c: FrameChange): DesignFrame | undefined {
  if (c.deleted) return undefined;
  if (c.restore) return frame ?? { ...c.restore, updatedBy: 'owner', updatedAt: Date.now() };
  if (!frame) return undefined;
  const next: DesignFrame = { ...frame };
  if (c.x !== undefined) next.x = c.x;
  if (c.y !== undefined) next.y = c.y;
  if (c.title !== undefined) next.title = c.title;
  if (c.width !== undefined) next.width = c.width;
  if (c.height !== undefined) next.height = c.height;
  if (c.html !== undefined) {
    next.html = c.html;
    next.updatedBy = 'owner';
  }
  return next;
}

/**
 * The owner changed frames: shown at once, then saved. A text edit carries the frame's updatedAt it
 * started from; when an agent rewrote the frame meanwhile (409) the agent's version is kept and the
 * owner is told quietly. Resolves false when the change did not go through.
 */
export function changeFrames(id: string, changes: FrameChange[]): Promise<boolean> {
  const here = state.open[id];
  if (!here || !changes.length) return Promise.resolve(true);
  const byKey = new Map(here.frames.map((f) => [f.key, f]));
  const sent = changes.map((c) => (c.html !== undefined && c.baseUpdatedAt === undefined ? { ...c, baseUpdatedAt: byKey.get(c.key)?.updatedAt } : c));
  let frames = [...here.frames];
  for (const c of sent) {
    const at = frames.findIndex((f) => f.key === c.key);
    const next = applied(at >= 0 ? frames[at] : undefined, c);
    if (at >= 0 && next) frames[at] = next;
    else if (at >= 0) frames.splice(at, 1);
    else if (next) frames = [...frames, next];
  }
  set((s) => ({ open: { ...s.open, [id]: { ...s.open[id]!, frames } }, saving: s.saving + 1 }));
  pruneDesignFiles(id);
  const keys = sent.map((c) => c.key);
  hold(id, keys, 1);
  const run = async (): Promise<boolean> => {
    try {
      const body = sent.map((c) => (c.baseUpdatedAt !== undefined ? { ...c, baseUpdatedAt: baseFor(id, c.key, c.baseUpdatedAt) } : c));
      const r = await apiRaw<DesignResponse & { frame?: DesignFrame }>('PATCH', `/api/designs/${encodeURIComponent(id)}/frames`, { frames: body } satisfies UpdateDesignFramesRequest);
      hold(id, keys, -1);
      if (r.status === 409) {
        const theirs = r.json.frame;
        historyOf(id).forgetHtml(theirs ? [theirs.key] : keys);
        if (theirs) set((s) => (s.open[id] ? { open: { ...s.open, [id]: { ...s.open[id]!, frames: s.open[id]!.frames.map((f) => (f.key === theirs.key ? theirs : f)) } } } : {}));
        toast({ title: 'This frame changed meanwhile', description: theirs ? `${theirs.title} shows the newer version now.` : 'The newer version is shown now.' });
        await loadDesign(id, { fresh: true });
        return false;
      }
      if (r.status >= 400 || r.json.error) throw new Error(r.json.error ?? `HTTP ${r.status}`);
      for (const c of sent) {
        const f = c.html !== undefined || c.restore ? r.json.frames.find((x) => x.key === c.key) : undefined;
        if (f) ownStamps.add(`${id}|${f.key}|${f.updatedAt}`);
      }
      keepDesign(r.json, keys);
      return true;
    } catch (err) {
      hold(id, keys, -1);
      toast.error({ title: 'Could not save the change', description: (err as Error).message });
      await loadDesign(id, { fresh: true });
      return false;
    } finally {
      set((s) => ({ saving: s.saving - 1 }));
    }
  };
  const p = (queues.get(id) ?? Promise.resolve()).then(run);
  queues.set(
    id,
    p.then(() => undefined),
  );
  return p;
}

/** A copy of a frame beside it; resolves the copy's key. */
export async function duplicateFrame(id: string, key: string): Promise<string | null> {
  try {
    await queues.get(id);
    const r = await apiCall<DuplicateDesignFrameResponse>('POST', `/api/designs/${encodeURIComponent(id)}/frames/${encodeURIComponent(key)}/duplicate`);
    keepDesign(r, [r.key]);
    return r.key;
  } catch (err) {
    toast.error({ title: 'Could not duplicate the frame', description: (err as Error).message });
    return null;
  }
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
  fetch: fetchBlob,
  createUrl: (blob) => URL.createObjectURL(blob),
  revokeUrl: (url) => URL.revokeObjectURL(url),
  later: (fn, ms) => void window.setTimeout(fn, ms),
});

/** Every blob: URL handed out, back to the name it stands for (to save frames with their names). */
export const fileUrls: ReadonlyMap<string, string> = fileCache.names;

/** A frame's file, fetched signed in once, with its blob: URL. */
function designFile(designId: string, ref: string, kitVersion: string): Promise<{ blob: Blob; url: string } | undefined> {
  return fileCache.get(conductorUrl(), designId, ref, kitVersion);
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
      const texts = [kit.css, ...(open?.frames ?? []).map((f) => f.html), ...(cover?.frames ?? []).map((f) => f.html)];
      fileCache.prune(designId, new Set(texts.flatMap((t) => designRefs(t))), kit.version);
    }, 5000),
  );
}

/** A frame's file as a blob: URL (cached), or undefined when it cannot be had. */
export async function designFileUrl(designId: string, ref: string, kitVersion: string): Promise<string | undefined> {
  return (await designFile(designId, ref, kitVersion))?.url;
}

/** The addresses for every file the given html and css name; ones that fail are left out. */
export async function resolveDesignFiles(designId: string, texts: string[], kitVersion: string): Promise<Map<string, string>> {
  const refs = [...new Set(texts.flatMap((t) => designRefs(t)))];
  const urls = await Promise.all(refs.map((r) => designFileUrl(designId, r, kitVersion)));
  return new Map(refs.flatMap((r, i) => (urls[i] ? [[r, urls[i]!] as const] : [])));
}

/** A file as a data: URL, for a page that has to carry everything with it (an export). */
export async function designFileDataUrl(designId: string, ref: string, kitVersion: string): Promise<string | undefined> {
  const blob = (await designFile(designId, ref, kitVersion))?.blob;
  if (!blob) return undefined;
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
