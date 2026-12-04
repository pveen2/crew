// node --test: tests saved model references and live Shopify product lookup/resolution without network or CLI calls.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { References } from './references.ts';
import type { ServerMessage } from '@crew/protocol';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const PNG_B64 = PNG_BYTES.toString('base64');

function setup(opts: { store?: string; graphql?: Parameters<typeof References.prototype.listProducts> extends never ? never : NonNullable<ConstructorParameters<typeof References>[1]['graphql']>; fetcher?: typeof fetch } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-refs-test-'));
  const db = new DatabaseSync(':memory:');
  const messages: ServerMessage[] = [];
  const refs = new References(db, {
    broadcast: (m) => messages.push(m),
    shopifyStore: async () => opts.store ?? 'demo.myshopify.com',
    graphql: opts.graphql,
    fetcher: opts.fetcher,
    dir,
  });
  return {
    refs,
    messages,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('References models', () => {
  it('creates, deduplicates slugs, serves files, and deletes saved models', () => {
    const { refs, messages, cleanup } = setup();
    try {
      const m1 = refs.createModel(
        { name: 'Emma', notes: '6-view turnaround sheet', photo: { name: 'emma.png', mime: 'image/png', data: PNG_B64 } },
        'alice@example.com',
      );
      assert.equal(m1.slug, 'emma');
      assert.equal(m1.notes, '6-view turnaround sheet');
      assert.equal(refs.listModels().length, 1);
      assert.deepEqual(refs.modelFile(m1.id)?.data, PNG_BYTES);

      const m2 = refs.createModel(
        { name: 'Emma', photo: { name: 'emma-2.png', mime: 'image/png', data: PNG_B64 } },
        null,
      );
      assert.equal(m2.slug, 'emma-2');

      refs.deleteModel(m1.id);
      assert.equal(refs.listModels().length, 1);
      assert.equal(refs.modelFile(m1.id), undefined);
      assert.equal(messages.filter((m) => m.kind === 'model_ref').length, 3);
      const last = messages.at(-1);
      assert.equal(last?.kind === 'model_ref' && last.deleted, true);

      assert.throws(
        () =>
          refs.createModel(
            { name: 'Spoofed', photo: { name: 'fake.png', mime: 'image/png', data: Buffer.from('not a png').toString('base64') } },
            null,
          ),
        /valid PNG, JPEG or WebP/,
      );
    } finally {
      cleanup();
    }
  });
});

describe('References Shopify products', () => {
  it('parses studio packshots, metafields, and featured-image fallback, and resolves for generation', async () => {
    let gqlCalls = 0;
    const mockGraphql = (async () => {
      gqlCalls += 1;
      return {
        data: {
          shop: { primaryDomain: { url: 'https://wakey.care' } },
          products: {
            nodes: [
              {
                id: 'gid://shopify/Product/101',
                title: 'Natural Deodorant',
                handle: 'natural-deodorant',
                status: 'ACTIVE',
                publishedAt: '2026-01-01T00:00:00Z',
                onlineStoreUrl: 'https://wakey.care/products/natural-deodorant',
                featuredMedia: { preview: { image: { url: 'https://cdn.shopify.com/s/files/1/featured.png', altText: 'featured' } } },
                priceRangeV2: { minVariantPrice: { amount: '16.00', currencyCode: 'EUR' } },
                subtitle: { value: 'Fresh citrus' },
                netContents: { value: '50 ml' },
                packFormat: { value: 'matte tube' },
                packDimensions: { jsonValue: { containerHeightMm: 112, containerDiameterMm: 38, sourceUrl: 'https://drive.google.com/spec' } },
                labelText: { value: 'WAKEY DEO' },
                generationImages: {
                  references: {
                    nodes: [
                      { image: { url: 'https://cdn.shopify.com/s/files/1/pack1.png', altText: 'front' } },
                      { image: { url: 'https://cdn.shopify.com/s/files/1/pack2.png', altText: 'angle' } },
                    ],
                  },
                },
              },
              {
                id: 'gid://shopify/Product/202',
                title: 'Plain Soap',
                handle: 'plain-soap',
                status: 'ACTIVE',
                publishedAt: '2026-01-01T00:00:00Z',
                onlineStoreUrl: null,
                featuredMedia: { preview: { image: { url: 'https://cdn.shopify.com/s/files/1/soap.png', altText: 'soap' } } },
                priceRangeV2: { minVariantPrice: { amount: '9.50', currencyCode: 'EUR' } },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    }) as NonNullable<ConstructorParameters<typeof References>[1]['graphql']>;

    const fetchedUrls: string[] = [];
    const mockFetch = (async (url: string) => {
      fetchedUrls.push(String(url));
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
    }) as typeof fetch;

    const { refs, cleanup } = setup({ graphql: mockGraphql, fetcher: mockFetch });
    try {
      const res1 = await refs.listProducts();
      assert.equal(res1.store, 'demo.myshopify.com');
      assert.equal(res1.products.length, 2);
      assert.equal(res1.products[0]!.hasStudioPackshots, true);
      assert.equal(res1.products[0]!.packshots.length, 2);
      assert.equal(res1.products[0]!.packDimensions?.containerHeightMm, 112);
      assert.equal(res1.products[1]!.hasStudioPackshots, false);
      assert.equal(res1.products[1]!.packshots.length, 1);
      assert.equal(res1.products[1]!.url, 'https://wakey.care/products/plain-soap');

      // Second call uses cache.
      await refs.listProducts();
      assert.equal(gqlCalls, 1);
      await refs.listProducts({ refresh: true });
      assert.equal(gqlCalls, 2);

      // Generation resolution combines saved models + Shopify product packshots + per-image labels.
      const model = refs.createModel({ name: 'Emma', photo: { name: 'emma.png', mime: 'image/png', data: PNG_B64 } }, null);
      const model2 = refs.createModel({ name: 'Mia', photo: { name: 'mia.png', mime: 'image/png', data: PNG_B64 } }, null);
      const gen = await refs.resolveForGeneration([model.id, model2.id], ['gid://shopify/Product/101'], 0, 10);
      assert.deepEqual(gen.modelNames, ['Emma', 'Mia']);
      assert.deepEqual(gen.productNames, ['Natural Deodorant']);
      assert.equal(gen.modelImages.length, 2);
      assert.match(gen.modelImages[0]!.label ?? '', /Model Emma \(@emma\)/);
      assert.match(gen.modelImages[1]!.label ?? '', /Model Mia \(@mia\)/);
      assert.equal(gen.productImages.length, 2);
      assert.match(gen.productImages[0]!.label ?? '', /Natural Deodorant.*packshot 1 of 2/);
      assert.match(gen.productImages[1]!.label ?? '', /Natural Deodorant.*packshot 2 of 2/);
      assert.equal(gen.productCards[0]!.handle, 'natural-deodorant');
      assert.equal(gen.productCards[0]!.labelText, 'WAKEY DEO');
      assert.equal(fetchedUrls.length, 2);
      assert.match(fetchedUrls[0]!, /width=2048/);

      // Chat resolution returns product + downloaded packshots (with content-versioned names) and model + image.
      const chat = await refs.resolveForChat([model.id], ['gid://shopify/Product/101']);
      assert.equal(chat.models.length, 1);
      assert.match(chat.models[0]!.image.name, /^model-emma-[a-zA-Z0-9]+\.png$/);
      assert.equal(chat.products.length, 1);
      assert.equal(chat.products[0]!.images.length, 2);
      assert.match(chat.products[0]!.images[0]!.name, /^product-natural-deodorant-1-[a-f0-9]{6}\.png$/);

      // Strict chat resolution rejects > 4 tagged models instead of silently dropping the 5th.
      const m3 = refs.createModel({ name: 'Nora', photo: { name: 'n.png', mime: 'image/png', data: PNG_B64 } }, null);
      const m4 = refs.createModel({ name: 'Lina', photo: { name: 'l.png', mime: 'image/png', data: PNG_B64 } }, null);
      const m5 = refs.createModel({ name: 'Zoe', photo: { name: 'z.png', mime: 'image/png', data: PNG_B64 } }, null);
      await assert.rejects(
        () => refs.resolveForChat([model.id, model2.id, m3.id, m4.id, m5.id], []),
        /Tag at most 4 products and 4 models/,
      );

      // Held team message text resolution picks up @natural-deodorant and @emma, and Products beat Models on a shared handle.
      refs.createModel({ name: 'Natural Deodorant', photo: { name: 'dup.png', mime: 'image/png', data: PNG_B64 } }, null);
      const fromText = await refs.resolveFromText('@Juliette should @emma hold (@natural-deodorant)?', new Set(['juliette']));
      assert.equal(fromText.models.length, 1);
      assert.equal(fromText.models[0]!.model.slug, 'emma');
      assert.equal(fromText.products.length, 1);
      assert.equal(fromText.products[0]!.product.handle, 'natural-deodorant');
      // Leading quoted reply lines are ignored when resolving free-text @ tags.
      const quoted = await refs.resolveFromText('> Earlier message mentioning @mia\n\nPlease use @emma here.');
      assert.deepEqual(
        quoted.models.map((m) => m.model.slug),
        ['emma'],
      );
    } finally {
      cleanup();
    }
  });

  it('surfaces Shopify lookup failure warnings even when a model tag also exists', async () => {
    const failingGraphql = (async () => {
      throw new Error('Shopify offline');
    }) as NonNullable<ConstructorParameters<typeof References>[1]['graphql']>;
    const { refs, cleanup } = setup({ graphql: failingGraphql });
    try {
      refs.createModel({ name: 'Emma', photo: { name: 'emma.png', mime: 'image/png', data: PNG_B64 } }, null);
      const res = await refs.resolveFromText('Use @toner with @emma');
      assert.ok(res.warnings?.some((w) => /Shopify offline/.test(w)));
    } finally {
      cleanup();
    }
  });
});
