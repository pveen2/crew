// References: Shopify products (live Admin GraphQL lookup with short TTL cache) and
// saved model sheets / portraits stored on disk under ~/.crew/models. Used both by
// Create (image generation) and by chat (@handle / @slug tagging).

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { MediaError, type ImageRef, type ProductPromptCard } from '@crew/kit/media';
import { graphql as shopifyGraphql } from '@crew/kit/shopify';
import type {
  CreateModelReferenceRequest,
  ModelReference,
  ProductPackDimensions,
  ProductRefImage,
  ProductReference,
  ProductsResponse,
  ServerMessage,
} from '@crew/protocol';
import { paths } from './config.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS model_references (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  file TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  notes TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS model_references_active ON model_references(deleted, created_at);
`;

const IMAGE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const MAX_MODEL_BYTES = 10 * 1024 * 1024;
const MAX_PACKSHOTS_PER_PRODUCT = 4;
const MAX_CHAT_REFS = 4;
const PACKSHOT_WIDTH = 2048;
const PRODUCT_CACHE_TTL_MS = 5 * 60_000;
const PRODUCT_GID = /^gid:\/\/shopify\/Product\/\d+$/;

const newId = (prefix: string) => `${prefix}_${randomBytes(6).toString('base64url')}`;

type Row = Record<string, SQLInputValue>;

const PRODUCTS_QUERY = `query CrewProducts($cursor: String) {
  shop { primaryDomain { url } }
  products(first: 100, after: $cursor, query: "status:active", sortKey: TITLE) {
    nodes {
      id
      title
      handle
      status
      publishedAt
      onlineStoreUrl
      featuredMedia { preview { image { url altText } } }
      priceRangeV2 { minVariantPrice { amount currencyCode } }
      subtitle: metafield(namespace: "descriptors", key: "subtitle") { value }
      netContents: metafield(namespace: "wakey", key: "net_contents") { value }
      packFormat: metafield(namespace: "wakey", key: "pack_format") { value }
      packDimensions: metafield(namespace: "wakey", key: "pack_dimensions") { jsonValue }
      labelText: metafield(namespace: "wakey", key: "label_text") { value }
      generationImages: metafield(namespace: "wakey", key: "studio_packshots") {
        references(first: 4) {
          nodes {
            ... on MediaImage {
              image { url altText }
            }
          }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

export interface ResolvedGenerationReferences {
  modelImages: ImageRef[];
  modelNames: string[];
  productImages: ImageRef[];
  productCards: ProductPromptCard[];
  productNames: string[];
}

export interface ResolvedChatReferences {
  products: Array<{
    product: ProductReference;
    images: Array<{ name: string; mime: string; data: Buffer }>;
  }>;
  models: Array<{
    model: ModelReference;
    image: { name: string; mime: string; data: Buffer };
  }>;
  /** Non-fatal warnings (e.g. from best-effort held-message resolution) surfaced to the agent. */
  warnings?: string[];
}

export interface ReferencesDeps {
  broadcast(msg: ServerMessage): void;
  /** Returns the configured Shopify store domain (e.g. 'wakeycare.myshopify.com'), or ''. */
  shopifyStore(): Promise<string>;
  graphql?: typeof shopifyGraphql;
  fetcher?: typeof fetch;
  dir?: string;
}

export class References {
  private readonly db: DatabaseSync;
  private readonly deps: ReferencesDeps;
  private readonly dir: string;
  private productCache: { store: string; products: ProductReference[]; fetchedAt: number } | null = null;
  private inflightProducts: Promise<ProductsResponse> | null = null;
  private readonly imageCache = new Map<string, { mime: string; data: Buffer; cachedAt: number }>();

  constructor(db: DatabaseSync, deps: ReferencesDeps) {
    this.db = db;
    this.deps = deps;
    this.dir = deps.dir ?? paths.models;
    this.db.exec(SCHEMA);
  }

  // -------------------------------------------------------------------------
  // Saved model references (turnaround sheets / approved model photos)

  listModels(): ModelReference[] {
    return (this.db.prepare('SELECT * FROM model_references WHERE deleted = 0 ORDER BY created_at DESC').all() as Row[]).map(toModelRef);
  }

  getModel(id: string): ModelReference | undefined {
    const r = this.db.prepare('SELECT * FROM model_references WHERE id = ? AND deleted = 0').get(id) as Row | undefined;
    return r ? toModelRef(r) : undefined;
  }

  modelFilePath(id: string): { mime: string; path: string; size: number; name: string } | undefined {
    const r = this.db.prepare('SELECT file, mime FROM model_references WHERE id = ? AND deleted = 0').get(id) as Row | undefined;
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

  modelFile(id: string): { mime: string; data: Buffer; name: string } | undefined {
    const info = this.modelFilePath(id);
    if (!info) return undefined;
    return { mime: info.mime, data: readFileSync(info.path), name: info.name };
  }

  createModel(req: CreateModelReferenceRequest, by: string | null): ModelReference {
    const name = String(req.name ?? '').trim().slice(0, 80);
    if (!name) throw new MediaError('Give this model a name.');
    if (!req.photo || typeof req.photo !== 'object') throw new MediaError('Add a model photo or turnaround sheet.');
    const declaredMime = String(req.photo.mime ?? '').split(';')[0]!.trim().toLowerCase();
    if (!IMAGE_TYPES[declaredMime]) throw new MediaError('Only PNG, JPEG and WebP images can be used for models.');
    const data = Buffer.from(String(req.photo.data ?? ''), 'base64');
    if (!data.length) throw new MediaError('That image is empty.');
    if (data.length > MAX_MODEL_BYTES) throw new MediaError('Model photo must be under 10 MB.');
    const sniffed = sniffImageMime(data);
    if (!sniffed || !IMAGE_TYPES[sniffed]) throw new MediaError('That file does not look like a valid PNG, JPEG or WebP image.');
    const mime = sniffed;
    const ext = IMAGE_TYPES[mime]!;

    const baseSlug = slugify(req.slug?.trim() || name);
    if (!baseSlug) throw new MediaError('Model name must contain letters or numbers.');
    const slug = this.uniqueSlug(baseSlug);
    const notes = String(req.notes ?? '').trim().slice(0, 500) || null;
    const id = newId('mod');
    const file = `${id}.${ext}`;
    const now = Date.now();

    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, file), data, { mode: 0o600 });
    this.db
      .prepare(
        `INSERT INTO model_references (id, slug, name, file, mime, size, notes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, slug, name, file, mime, data.byteLength, notes, by?.toLowerCase() ?? null, now);

    const model = this.getModel(id)!;
    this.deps.broadcast({ kind: 'model_ref', model });
    return model;
  }

  deleteModel(id: string): void {
    const model = this.getModel(id);
    if (!model) throw new MediaError('No such model.');
    const r = this.db.prepare('SELECT file FROM model_references WHERE id = ?').get(id) as Row | undefined;
    this.db.prepare('UPDATE model_references SET deleted = 1 WHERE id = ?').run(id);
    if (r?.file) rmSync(join(this.dir, r.file as string), { force: true });
    this.deps.broadcast({ kind: 'model_ref', model, deleted: true });
  }

  private uniqueSlug(base: string): string {
    const taken = new Set(
      (this.db.prepare('SELECT slug FROM model_references WHERE deleted = 0').all() as Row[]).map((r) => String(r.slug).toLowerCase()),
    );
    if (!taken.has(base)) return base;
    for (let i = 2; i < 1000; i += 1) {
      const candidate = `${base}-${i}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base}-${randomBytes(2).toString('hex')}`;
  }

  // -------------------------------------------------------------------------
  // Shopify product live lookup (cached briefly in memory)

  async listProducts(opts: { refresh?: boolean } = {}): Promise<ProductsResponse> {
    const store = (await this.deps.shopifyStore()).trim();
    if (!store) return { store: null, products: [] };

    if (
      !opts.refresh &&
      this.productCache &&
      this.productCache.store === store &&
      Date.now() - this.productCache.fetchedAt < PRODUCT_CACHE_TTL_MS
    ) {
      return { store, products: this.productCache.products };
    }

    if (!opts.refresh && this.inflightProducts) return this.inflightProducts;

    const run = this.fetchShopifyProducts(store)
      .then((products): ProductsResponse => {
        this.productCache = { store, products, fetchedAt: Date.now() };
        return { store, products };
      })
      .catch((err: unknown): ProductsResponse => {
        const message = err instanceof Error ? err.message : String(err);
        // Keep stale products visible if we had them and a refresh failed.
        if (this.productCache && this.productCache.store === store) {
          return { store, products: this.productCache.products, error: message };
        }
        return { store, products: [], error: message };
      })
      .finally(() => {
        if (this.inflightProducts === run) this.inflightProducts = null;
      });

    this.inflightProducts = run;
    return run;
  }

  private async fetchShopifyProducts(store: string): Promise<ProductReference[]> {
    const gql = this.deps.graphql ?? shopifyGraphql;
    const products: ProductReference[] = [];
    let cursor: string | null = null;

    do {
      const rawRes = asRecord(await gql(store, PRODUCTS_QUERY, cursor ? { cursor } : {}));
      const errors = Array.isArray(rawRes?.errors) ? rawRes.errors : [];
      if (errors.length && !rawRes?.data) {
        const msg = errors.map((e) => cleanString(asRecord(e)?.message)).filter(Boolean).join('; ');
        throw new Error(msg || 'Shopify returned a GraphQL error.');
      }
      const data = asRecord(rawRes?.data) ?? rawRes ?? {};
      const origin = shopOrigin(data);
      const connection = asRecord(data.products);
      const nodes = Array.isArray(connection?.nodes) ? connection.nodes : [];
      for (const raw of nodes) {
        const parsed = parseProduct(raw, origin);
        if (parsed) products.push(parsed);
      }
      const pageInfo = asRecord(connection?.pageInfo);
      cursor = pageInfo?.hasNextPage === true && typeof pageInfo.endCursor === 'string' ? pageInfo.endCursor : null;
    } while (cursor);

    return products;
  }

  // -------------------------------------------------------------------------
  // Resolution for Create (image generation) and Chat (@tagging)

  async resolveForGeneration(
    modelIds: readonly string[],
    productIds: readonly string[],
    reservedRefs: number,
    maxRefs: number,
  ): Promise<ResolvedGenerationReferences> {
    const uniqueModelIds = [...new Set(modelIds.map(String).filter(Boolean))];
    const uniqueProductIds = [...new Set(productIds.map(String).filter(Boolean))];
    for (const pid of uniqueProductIds) {
      if (!PRODUCT_GID.test(pid)) throw new MediaError('Invalid product reference.');
    }

    const modelImages: ImageRef[] = [];
    const modelNames: string[] = [];
    for (const id of uniqueModelIds) {
      const model = this.getModel(id);
      const file = model ? this.modelFile(id) : undefined;
      if (!model || !file) throw new MediaError('One of the selected models is no longer there.');
      modelImages.push({
        bytes: new Uint8Array(file.data),
        mime: file.mime,
        label: `Model ${model.name} (@${model.slug})${model.notes ? ` — ${model.notes}` : ''}`,
      });
      modelNames.push(model.name);
    }

    let remaining = Math.max(0, maxRefs - reservedRefs - modelImages.length);
    if (uniqueProductIds.length > remaining) {
      throw new MediaError(`Too many reference images. Leave room for at least one packshot per selected product (max ${maxRefs} images total).`);
    }

    const productImages: ImageRef[] = [];
    const productCards: ProductPromptCard[] = [];
    const productNames: string[] = [];

    if (uniqueProductIds.length) {
      const { products, error } = await this.listProducts();
      if (error && !products.length) throw new MediaError(`Could not load Shopify products: ${error}`);
      const byId = new Map(products.map((p) => [p.id, p]));
      const chosen: ProductReference[] = [];
      for (const pid of uniqueProductIds) {
        const p = byId.get(pid);
        if (!p) throw new MediaError('One of the selected products could not be found in Shopify.');
        if (!p.packshots.length) throw new MediaError(`${p.title} has no product image in Shopify.`);
        chosen.push(p);
      }

      // Fairly distribute available reference slots across selected products (up to 4 packshots each).
      const capped = chosen.map((p, index) => {
        const available = remaining - (chosen.length - index - 1);
        const imgs = p.packshots.slice(0, MAX_PACKSHOTS_PER_PRODUCT).slice(0, Math.max(1, available));
        remaining -= imgs.length;
        return { product: p, imgs };
      });

      const downloaded = await Promise.all(
        capped.map(async ({ product, imgs }) => ({
          product,
          files: await Promise.all(imgs.map((img) => this.downloadProductImage(img.url))),
        })),
      );

      for (const { product, files } of downloaded) {
        productNames.push(product.title);
        productCards.push({
          name: product.title,
          handle: product.handle,
          ...(product.size ? { size: product.size } : {}),
          ...(product.format ? { format: product.format } : {}),
          ...(product.labelText ? { labelText: product.labelText } : {}),
          ...(product.packDimensions
            ? {
                packDimensions: {
                  containerHeightMm: product.packDimensions.containerHeightMm,
                  containerDiameterMm: product.packDimensions.containerDiameterMm,
                },
              }
            : {}),
        });
        files.forEach((f, idx) => {
          productImages.push({
            bytes: new Uint8Array(f.data),
            mime: f.mime,
            label: `Product ${product.title} (@${product.handle})${files.length > 1 ? ` — packshot ${idx + 1} of ${files.length}` : ''}`,
          });
        });
      }
    }

    return { modelImages, modelNames, productImages, productCards, productNames };
  }

  async resolveForChat(
    modelIds: readonly string[],
    productIds: readonly string[],
    opts: { strict?: boolean } = {},
  ): Promise<ResolvedChatReferences> {
    const strict = opts.strict !== false;
    const allModelIds = [...new Set(modelIds.map(String).filter(Boolean))];
    const rawProductIds = [...new Set(productIds.map(String).filter(Boolean))];
    const warnings: string[] = [];

    for (const pid of rawProductIds) {
      if (!PRODUCT_GID.test(pid)) {
        if (strict) throw new MediaError('One of the tagged product references is invalid.');
      }
    }
    const allProductIds = rawProductIds.filter((id) => PRODUCT_GID.test(id));

    if (strict && (allModelIds.length > MAX_CHAT_REFS || allProductIds.length > MAX_CHAT_REFS)) {
      throw new MediaError(`Tag at most ${MAX_CHAT_REFS} products and ${MAX_CHAT_REFS} models in one message.`);
    }
    if (!strict && allModelIds.length > MAX_CHAT_REFS) {
      warnings.push(`Only the first ${MAX_CHAT_REFS} tagged models were attached (${allModelIds.length - MAX_CHAT_REFS} omitted).`);
    }
    if (!strict && allProductIds.length > MAX_CHAT_REFS) {
      warnings.push(`Only the first ${MAX_CHAT_REFS} tagged products were attached (${allProductIds.length - MAX_CHAT_REFS} omitted).`);
    }

    const uniqueModelIds = allModelIds.slice(0, MAX_CHAT_REFS);
    const uniqueProductIds = allProductIds.slice(0, MAX_CHAT_REFS);

    const models: ResolvedChatReferences['models'] = [];
    for (const id of uniqueModelIds) {
      const model = this.getModel(id);
      const file = model ? this.modelFile(id) : undefined;
      if (!model || !file) {
        if (strict) throw new MediaError('One of the tagged models is no longer saved. Remove the tag and try again.');
        warnings.push(`A previously tagged model (${id}) is no longer available.`);
        continue;
      }
      const ext = IMAGE_TYPES[file.mime] ?? 'png';
      const safeSlug = slugify(model.slug) || 'model';
      const suffix = model.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'ref';
      models.push({ model, image: { name: `model-${safeSlug}-${suffix}.${ext}`, mime: file.mime, data: file.data } });
    }

    const products: ResolvedChatReferences['products'] = [];
    if (uniqueProductIds.length) {
      const { products: all, error } = await this.listProducts();
      if (error && !all.length) {
        if (strict) throw new MediaError(`Could not load tagged Shopify products: ${error}`);
        warnings.push(`Could not load tagged Shopify products (${error}).`);
      } else {
        const byId = new Map(all.map((p) => [p.id, p]));
        for (const pid of uniqueProductIds) {
          const product = byId.get(pid);
          if (!product) {
            if (strict) throw new MediaError('One of the tagged products could not be found in Shopify.');
            warnings.push(`Tagged Shopify product ${pid} could not be found.`);
            continue;
          }
          // Download up to 2 packshots per tagged product for chat context so turns stay fast and light.
          const imgs = product.packshots.slice(0, 2);
          const safeHandle = slugify(product.handle) || 'product';
          const downloaded = await Promise.all(
            imgs.map(async (img, idx) => {
              try {
                const f = await this.downloadProductImage(img.url);
                const ext = IMAGE_TYPES[f.mime] ?? 'png';
                const hash = createHash('sha256').update(f.data).digest('hex').slice(0, 6);
                return { name: `product-${safeHandle}-${idx + 1}-${hash}.${ext}`, mime: f.mime, data: f.data };
              } catch (err) {
                if (strict) {
                  throw new MediaError(
                    `Could not load packshot for ${product.title}: ${err instanceof Error ? err.message : 'download failed'}. Try again.`,
                  );
                }
                warnings.push(`Packshot image for @${product.handle} could not be downloaded.`);
                return null;
              }
            }),
          );
          products.push({ product, images: downloaded.filter((x): x is NonNullable<typeof x> => x !== null) });
        }
      }
    }

    return { products, models, ...(warnings.length ? { warnings } : {}) };
  }

  /**
   * Finds @handle / @slug tokens in free text (e.g. held team messages or edited queued messages)
   * and resolves matching products and models. Follows the @ menu priority: Products beat Models
   * on a shared handle, and tokens in `excludeTokens` (agents/people) are skipped.
   */
  async resolveFromText(text: string, excludeTokens?: ReadonlySet<string>): Promise<ResolvedChatReferences> {
    // Strip leading markdown blockquotes (quoted replies from earlier messages) so tags inside quotes are not activated.
    const body = text.replace(/^(?:[ \t]*>.*(?:\n|$)|[ \t]*\n)+/, '');
    const tokens: string[] = [];
    for (const m of body.matchAll(/(?:^|[^\w@])@([\w-]+)(?=$|[^\w-])/g)) {
      const tok = m[1]?.toLowerCase();
      if (tok && !excludeTokens?.has(tok) && !tokens.includes(tok)) tokens.push(tok);
    }
    if (!tokens.length) return { products: [], models: [] };

    const { products, error } = await this.listProducts().catch((err: unknown) => ({
      products: [] as ProductReference[],
      error: err instanceof Error ? err.message : String(err),
    }));
    const productByHandle = new Map(products.map((p) => [p.handle.toLowerCase(), p.id]));
    const modelBySlug = new Map(this.listModels().map((m) => [m.slug.toLowerCase(), m.id]));

    const productIds: string[] = [];
    const modelIds: string[] = [];
    const unresolved: string[] = [];
    for (const tok of tokens) {
      const pid = productByHandle.get(tok);
      if (pid) {
        if (!productIds.includes(pid)) productIds.push(pid);
        continue;
      }
      const mid = modelBySlug.get(tok);
      // If Shopify lookup failed with no cached products, do not attach a model that might be shadowing a product
      // without surfacing the lookup error; still resolve clearly non-colliding models if Shopify has no error.
      if (mid && !(error && !products.length)) {
        if (!modelIds.includes(mid)) modelIds.push(mid);
        continue;
      }
      unresolved.push(tok);
    }

    const extraWarnings: string[] = [];
    if (error && (unresolved.length || !products.length)) {
      extraWarnings.push(`Shopify product lookup failed while resolving @ tags (${error}).`);
    }

    if (!modelIds.length && !productIds.length) {
      return extraWarnings.length ? { products: [], models: [], warnings: extraWarnings } : { products: [], models: [] };
    }
    const resolved = await this.resolveForChat(modelIds, productIds, { strict: false });
    const warnings = [...(resolved.warnings ?? []), ...extraWarnings];
    return warnings.length ? { ...resolved, warnings } : resolved;
  }

  async downloadProductImage(url: string): Promise<{ mime: string; data: Buffer }> {
    const safeUrl = sizedShopifyImageUrl(url);
    const cached = this.imageCache.get(safeUrl);
    if (cached && Date.now() - cached.cachedAt < PRODUCT_CACHE_TTL_MS) {
      return { mime: cached.mime, data: cached.data };
    }
    const fetcher = this.deps.fetcher ?? fetch;
    let res: Response;
    try {
      res = await fetcher.call(globalThis, safeUrl, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new MediaError('Could not download product image from Shopify CDN.');
    }
    if (!res.ok) throw new MediaError(`Could not download product image from Shopify CDN (${res.status}).`);
    const contentLength = Number(res.headers.get('content-length') ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_MODEL_BYTES) {
      throw new MediaError('Product image is larger than 10 MB.');
    }
    const data = Buffer.from(await res.arrayBuffer());
    const rawMime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    const sniffed = sniffImageMime(data);
    const mime = sniffed ?? (IMAGE_TYPES[rawMime] ? rawMime : undefined);
    if (!mime || !IMAGE_TYPES[mime]) throw new MediaError('Product image is not a PNG, JPEG or WebP file.');
    if (!data.length || data.length > MAX_MODEL_BYTES) throw new MediaError('Product image must be non-empty and under 10 MB.');

    this.imageCache.set(safeUrl, { mime, data, cachedAt: Date.now() });
    if (this.imageCache.size > 40) {
      const oldest = this.imageCache.keys().next().value;
      if (oldest) this.imageCache.delete(oldest);
    }
    return { mime, data };
  }
}

// ---------------------------------------------------------------------------
// Parsing helpers

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

function toModelRef(r: Row): ModelReference {
  return {
    id: r.id as string,
    slug: r.slug as string,
    name: r.name as string,
    mime: r.mime as string,
    size: Number(r.size),
    ...(r.notes ? { notes: r.notes as string } : {}),
    ...(r.created_by ? { by: r.created_by as string } : {}),
    createdAt: Number(r.created_at),
  };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function cleanString(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s || undefined;
}

function safeHttps(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' || u.username || u.password) return undefined;
    return u.href;
  } catch {
    return undefined;
  }
}

function shopifyCdnImage(raw: unknown): ProductRefImage | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const url = safeHttps(rec.url);
  if (!url) return null;
  if (new URL(url).hostname !== 'cdn.shopify.com') return null;
  return { url, alt: typeof rec.altText === 'string' ? rec.altText : '' };
}

function sizedShopifyImageUrl(rawUrl: string): string {
  const url = safeHttps(rawUrl);
  if (!url || new URL(url).hostname !== 'cdn.shopify.com') {
    throw new MediaError('Only Shopify CDN product images can be downloaded.');
  }
  const sized = new URL(url);
  sized.searchParams.set('width', String(PACKSHOT_WIDTH));
  return sized.href;
}

function shopOrigin(data: Record<string, unknown>): string | undefined {
  const shop = asRecord(data.shop);
  const domain = asRecord(shop?.primaryDomain);
  const href = safeHttps(domain?.url);
  if (!href) return undefined;
  return new URL(href).origin;
}

function parsePackDimensions(v: unknown): ProductPackDimensions | undefined {
  const raw = asRecord(v);
  if (!raw) return undefined;
  if (
    typeof raw.containerHeightMm !== 'number' ||
    !Number.isFinite(raw.containerHeightMm) ||
    raw.containerHeightMm <= 0 ||
    typeof raw.containerDiameterMm !== 'number' ||
    !Number.isFinite(raw.containerDiameterMm) ||
    raw.containerDiameterMm <= 0
  ) {
    return undefined;
  }
  const sourceUrl = safeHttps(raw.sourceUrl);
  if (!sourceUrl) return undefined;
  return {
    containerHeightMm: raw.containerHeightMm,
    containerDiameterMm: raw.containerDiameterMm,
    sourceUrl,
  };
}

function parseProduct(rawValue: unknown, origin?: string): ProductReference | null {
  const raw = asRecord(rawValue);
  if (!raw) return null;
  if (raw.status !== 'ACTIVE') return null;
  const id = cleanString(raw.id);
  const title = cleanString(raw.title);
  const handle = cleanString(raw.handle);
  if (!id || !PRODUCT_GID.test(id) || !title || !handle) return null;

  const featured = shopifyCdnImage(asRecord(asRecord(raw.featuredMedia)?.preview)?.image);
  const genRefs = asRecord(asRecord(raw.generationImages)?.references);
  const studioPackshots: ProductRefImage[] = [];
  if (Array.isArray(genRefs?.nodes)) {
    for (const node of genRefs.nodes) {
      const img = shopifyCdnImage(asRecord(node)?.image);
      if (img) studioPackshots.push(img);
    }
  }
  const hasStudioPackshots = studioPackshots.length > 0;
  const packshots = hasStudioPackshots ? studioPackshots.slice(0, MAX_PACKSHOTS_PER_PRODUCT) : featured ? [featured] : [];
  const image = packshots[0] ?? featured ?? undefined;

  const subtitle = cleanString(asRecord(raw.subtitle)?.value);
  const size = cleanString(asRecord(raw.netContents)?.value);
  const format = cleanString(asRecord(raw.packFormat)?.value);
  const labelText = cleanString(asRecord(raw.labelText)?.value);
  const packDimensions = parsePackDimensions(asRecord(raw.packDimensions)?.jsonValue);

  const minPrice = asRecord(asRecord(raw.priceRangeV2)?.minVariantPrice);
  const amount = cleanString(minPrice?.amount);
  const currency = cleanString(minPrice?.currencyCode);
  const price = amount && currency && /^\d+(?:\.\d+)?$/.test(amount) && /^[A-Z]{3}$/.test(currency) ? { amount, currency } : undefined;

  const onlineUrl = safeHttps(raw.onlineStoreUrl);
  const url = onlineUrl ?? (origin && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(handle) ? new URL(`/products/${handle}`, origin).href : undefined);

  return {
    id,
    handle,
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(image ? { image } : {}),
    packshots,
    hasStudioPackshots,
    ...(size ? { size } : {}),
    ...(format ? { format } : {}),
    ...(labelText ? { labelText } : {}),
    ...(packDimensions ? { packDimensions } : {}),
    ...(price ? { price } : {}),
    ...(url ? { url } : {}),
  };
}

function sniffImageMime(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return undefined;
}
