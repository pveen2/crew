import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { asResponse, authScopes, isMutation, isReadOnlyQuery, missingAuthScopes, readScopes, rootFields, writeScopes } from './cli.ts';

describe('Shopify scopes', () => {
  it('requests read_reports and read_pixels in readScopes and authScopes', () => {
    for (const scope of ['read_reports', 'read_pixels']) {
      assert.ok(readScopes.split(',').includes(scope));
      assert.ok(authScopes.split(',').includes(scope));
    }
  });

  it('reports read_reports and read_pixels as missing on a pre-analytics sign-in that only has writeScopes', () => {
    const granted = writeScopes.split(',');
    assert.deepEqual(missingAuthScopes(granted), ['read_reports', 'read_pixels']);
  });

  it('considers all scopes satisfied when writeScopes + read_reports + read_pixels are granted (even without explicit read_* duplicates)', () => {
    const granted = [...writeScopes.split(','), 'read_reports', 'read_pixels'];
    assert.deepEqual(missingAuthScopes(granted), []);
  });

  it('treats write_reports and write_pixels as satisfying read_reports and read_pixels', () => {
    const granted = [...writeScopes.split(','), 'write_reports', 'write_pixels'];
    assert.deepEqual(missingAuthScopes(granted), []);
  });

  it('does not double-report read_products when write_products is missing', () => {
    const granted = [...writeScopes.split(',').filter((s) => s !== 'write_products'), 'read_reports', 'read_pixels'];
    assert.deepEqual(missingAuthScopes(granted), ['write_products']);
  });
});

describe('Shopify GraphQL helpers', () => {
  it('distinguishes queries from mutations and lists root fields', () => {
    const q = 'query { shopifyqlQuery(query: "FROM sessions SHOW sessions") { __typename } }';
    assert.equal(isReadOnlyQuery(q), true);
    assert.equal(isMutation(q), false);
    assert.deepEqual(rootFields(q), ['shopifyqlQuery']);

    const m = 'mutation { productUpdate(input: { id: "gid://shopify/Product/1" }) { userErrors { message } } }';
    assert.equal(isReadOnlyQuery(m), false);
    assert.equal(isMutation(m), true);
    assert.deepEqual(rootFields(m), ['productUpdate']);
  });

  it('does not double-wrap CLI 5 response envelopes', () => {
    assert.deepEqual(asResponse({ data: { shop: { name: 'Wakey' } } }), { data: { shop: { name: 'Wakey' } } });
    assert.deepEqual(asResponse({ shop: { name: 'Wakey' } }), { data: { shop: { name: 'Wakey' } } });
  });
});
