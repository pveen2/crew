import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { asResponse, authScopes, isMutation, isReadOnlyQuery, missingAuthScopes, readScopes, rootFields, writeScopes } from './cli.ts';

describe('Shopify scopes', () => {
  it('requests read_reports in readScopes and authScopes', () => {
    assert.ok(readScopes.split(',').includes('read_reports'));
    assert.ok(authScopes.split(',').includes('read_reports'));
  });

  it('reports read_reports as missing on a pre-analytics sign-in that only has writeScopes', () => {
    const granted = writeScopes.split(',');
    assert.deepEqual(missingAuthScopes(granted), ['read_reports']);
  });

  it('considers all scopes satisfied when writeScopes + read_reports are granted (even without explicit read_* duplicates)', () => {
    const granted = [...writeScopes.split(','), 'read_reports'];
    assert.deepEqual(missingAuthScopes(granted), []);
  });

  it('treats write_reports as satisfying read_reports', () => {
    const granted = [...writeScopes.split(','), 'write_reports'];
    assert.deepEqual(missingAuthScopes(granted), []);
  });

  it('does not double-report read_products when write_products is missing', () => {
    const granted = [...writeScopes.split(',').filter((s) => s !== 'write_products'), 'read_reports'];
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
