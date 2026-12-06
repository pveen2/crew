// References in the app: live Shopify products and saved model sheets (identities).
// Used both in Create (picker popovers + @tagging + Products/Models management views)
// and in thread chat (@handle / @slug tagging alongside @agents and @people).

import { useSyncExternalStore } from 'react';
import type { CreateModelReferenceRequest, ModelReference, ProductReference, ProductsResponse } from '@crew/protocol';
import { apiCall, conductorUrl, fetchBlob } from './store';

const PRODUCTS_TTL_MS = 5 * 60_000;

interface ReferencesState {
  products: ProductReference[];
  productsStore: string | null;
  productsLoaded: boolean;
  productsFetchedAt: number;
  productsLoading: boolean;
  productsError: string | null;
  models: ModelReference[];
  modelsLoaded: boolean;
  modelsLoading: boolean;
  modelsError: string | null;
  /** Asked from the Products or Models page ("Use in Create"): picked into the Create composer once. */
  pendingPick: { kind: 'product' | 'model'; id: string } | null;
}

let state: ReferencesState = {
  products: [],
  productsStore: null,
  productsLoaded: false,
  productsFetchedAt: 0,
  productsLoading: false,
  productsError: null,
  models: [],
  modelsLoaded: false,
  modelsLoading: false,
  modelsError: null,
  pendingPick: null,
};

let epoch = 0;
const goneModels = new Set<string>();
const listeners = new Set<() => void>();
const subscribeReferences = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

function set(patch: Partial<ReferencesState> | ((s: ReferencesState) => Partial<ReferencesState>)): void {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  for (const l of listeners) l();
}

export function useReferences<T>(select: (s: ReferencesState) => T): T {
  return useSyncExternalStore(subscribeReferences, () => select(state));
}

export const referencesState = () => state;

export async function loadProducts(opts: { refresh?: boolean } = {}): Promise<void> {
  if (state.productsLoading) return;
  const fresh = state.productsFetchedAt > 0 && Date.now() - state.productsFetchedAt < PRODUCTS_TTL_MS;
  if (fresh && !opts.refresh) return;
  set({ productsLoading: true, productsError: null });
  const mine = epoch;
  try {
    const q = opts.refresh ? '?refresh=1' : '';
    const r = await apiCall<ProductsResponse>('GET', `/api/products${q}`);
    if (mine !== epoch) return;
    // Only stamp productsFetchedAt when the lookup succeeded cleanly without error,
    // so failed refreshes (even with stale fallback data) automatically retry on next open.
    const ok = !r.error;
    set({
      products: r.products,
      productsStore: r.store,
      productsLoaded: true,
      productsFetchedAt: ok ? Date.now() : 0,
      productsLoading: false,
      productsError: r.error ?? null,
    });
  } catch (err) {
    if (mine !== epoch) return;
    set({ productsLoading: false, productsLoaded: true, productsFetchedAt: 0, productsError: (err as Error).message });
  }
}

export async function loadModels(opts: { fresh?: boolean } = {}): Promise<void> {
  if (state.modelsLoading) return;
  if (state.modelsLoaded && !opts.fresh) return;
  set({ modelsLoading: true, modelsError: null });
  const mine = epoch;
  try {
    const r = await apiCall<{ models: ModelReference[] }>('GET', '/api/models');
    if (mine !== epoch) return;
    set({
      models: r.models.filter((m) => !goneModels.has(m.id)),
      modelsLoaded: true,
      modelsLoading: false,
      modelsError: null,
    });
  } catch (err) {
    if (mine !== epoch) return;
    set({ modelsLoading: false, modelsLoaded: true, modelsError: (err as Error).message });
  }
}

export async function ensureReferences(): Promise<void> {
  await Promise.all([loadModels(), loadProducts()]);
}

export async function reloadReferences(): Promise<void> {
  const hadModels = state.modelsLoaded || state.modelsLoading;
  const hadProducts = state.productsLoaded || state.productsLoading;
  epoch += 1;
  goneModels.clear();
  set({ modelsLoaded: false, modelsLoading: false, productsLoaded: false, productsFetchedAt: 0, productsLoading: false });
  if (hadModels) void loadModels({ fresh: true });
  if (hadProducts) void loadProducts({ refresh: false });
}

export function onModelRefMessage(model: ModelReference, deleted: boolean): void {
  set((s) => {
    if (deleted) {
      goneModels.add(model.id);
      return { models: s.models.filter((m) => m.id !== model.id) };
    }
    if (goneModels.has(model.id)) return {};
    const exists = s.models.some((m) => m.id === model.id);
    const next = exists ? s.models.map((m) => (m.id === model.id ? model : m)) : [model, ...s.models];
    return { models: next };
  });
}

export async function createModelReference(req: CreateModelReferenceRequest): Promise<ModelReference> {
  const r = await apiCall<{ model: ModelReference }>('POST', '/api/models', req);
  onModelRefMessage(r.model, false);
  return r.model;
}

export async function deleteModelReference(id: string): Promise<void> {
  const found = state.models.find((m) => m.id === id);
  await apiCall('POST', `/api/models/${encodeURIComponent(id)}/delete`);
  if (found) onModelRefMessage(found, true);
}

export function pickReferenceForCreate(pick: { kind: 'product' | 'model'; id: string } | null): void {
  set({ pendingPick: pick });
}

// ---------------------------------------------------------------------------
// Previews (cached blob URLs for saved models, sized CDN URLs for Shopify products)

const MODEL_THUMB_CACHE = 'crew-model-previews-v1';
const MODEL_THUMBS_MAX = 120;
const modelThumbs = new Map<string, Promise<string>>();
let modelCachePromise: Promise<Cache | null> | null = null;
function openModelCache(): Promise<Cache | null> {
  if (modelCachePromise) return modelCachePromise;
  modelCachePromise = (async () => {
    try {
      return await caches.open(MODEL_THUMB_CACHE);
    } catch {
      return null;
    }
  })();
  return modelCachePromise;
}

export function modelThumb(id: string): Promise<string> {
  let p = modelThumbs.get(id);
  if (p) {
    modelThumbs.delete(id);
    modelThumbs.set(id, p);
    return p;
  }
  p = (async () => {
    const key = `https://model-previews.crew.invalid/${encodeURIComponent(conductorUrl())}/${id}`;
    const cache = await openModelCache();
    if (cache) {
      try {
        const hit = await cache.match(key);
        if (hit) return URL.createObjectURL(await hit.blob());
      } catch {
        /* fall through */
      }
    }
    const full = await fetchBlob(`/api/models/${encodeURIComponent(id)}/file`);
    let small: Blob = full;
    try {
      const bmp = await createImageBitmap(full);
      if (bmp.width > 720) {
        const h = Math.round((bmp.height * 720) / bmp.width);
        const canvas = new OffscreenCanvas(720, h);
        canvas.getContext('2d')!.drawImage(bmp, 0, 0, 720, h);
        small = await canvas.convertToBlob({ type: 'image/webp', quality: 0.86 });
      }
      bmp.close();
    } catch {
      /* use original blob */
    }
    await cache?.put(key, new Response(small, { headers: { 'content-type': small.type } })).catch(() => undefined);
    return URL.createObjectURL(small);
  })();
  p.catch(() => modelThumbs.delete(id));
  modelThumbs.set(id, p);
  while (modelThumbs.size > MODEL_THUMBS_MAX) {
    const oldest = modelThumbs.entries().next().value;
    if (!oldest) break;
    modelThumbs.delete(oldest[0]);
    void oldest[1].then((u) => URL.revokeObjectURL(u)).catch(() => undefined);
  }
  return p;
}

export function productThumbUrl(url: string | undefined, width = 240): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    u.searchParams.set('width', String(width));
    return u.href;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------------------
// @mention parsing helpers shared across Chat and Create

/** Matches `@token` tokens in text (skipping leading quoted reply blocks and email addresses). */
function extractAtTokens(text: string): string[] {
  const body = text.replace(/^(?:[ \t]*>.*(?:\n|$)|[ \t]*\n)+/, '');
  const out: string[] = [];
  for (const m of body.matchAll(/(?:^|[^\w@])@([\w-]+)(?=$|[^\w-])/g)) {
    const tok = m[1]?.toLowerCase();
    if (tok && !out.includes(tok)) out.push(tok);
  }
  return out;
}

/**
 * Finds all products (by @handle) and models (by @slug) mentioned in `text`.
 * Matches the @ menu's deduplication priority: tokens in `excludeTokens` (agents/people) are skipped,
 * and Products take precedence over Models when both share the same handle/slug.
 */
export function mentionedReferences(
  text: string,
  products: readonly ProductReference[],
  models: readonly ModelReference[],
  excludeTokens?: ReadonlySet<string>,
): { productIds: string[]; modelIds: string[] } {
  const tokens = extractAtTokens(text);
  if (!tokens.length) return { productIds: [], modelIds: [] };
  const productByHandle = new Map(products.map((p) => [p.handle.toLowerCase(), p.id]));
  const modelBySlug = new Map(models.map((m) => [m.slug.toLowerCase(), m.id]));
  const productIds: string[] = [];
  const modelIds: string[] = [];
  for (const tok of tokens) {
    if (excludeTokens?.has(tok)) continue;
    const pid = productByHandle.get(tok);
    if (pid) {
      if (!productIds.includes(pid)) productIds.push(pid);
      continue;
    }
    const mid = modelBySlug.get(tok);
    if (mid && !modelIds.includes(mid)) modelIds.push(mid);
  }
  return { productIds, modelIds };
}

/** True when `text` starts with `@<product-handle>` or `@<model-slug>` (so ThreadView does not treat it as an unknown agent). */
export function startsWithReference(
  text: string,
  products: readonly ProductReference[],
  models: readonly ModelReference[],
): boolean {
  const m = /^@([\w-]+)(?=$|[^\w-])/.exec(text.trim());
  if (!m) return false;
  const tok = m[1]!.toLowerCase();
  return products.some((p) => p.handle.toLowerCase() === tok) || models.some((mod) => mod.slug.toLowerCase() === tok);
}

/** Removes all occurrences of `@<token>` from prompt text when the user dismisses a tagged chip. */
export function stripReferenceMention(text: string, token: string): string {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(`(^|[^\\w@])@${esc}(?=$|[^\\w-])`, 'gi'), (_, lead: string) => (lead && !/\s/.test(lead) ? lead : lead ? ' ' : ''))
    .replace(/\s{2,}/g, ' ')
    .trim();
}
