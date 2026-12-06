import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authScopes } from '@crew/kit/shopify';
import { shopifyAccessStatus } from './connections.ts';

test('a Shopify sign-in that predates analytics access still works for its granted scopes', () => {
  const handles = authScopes.split(',').filter((s) => s !== 'read_reports' && s !== 'read_pixels');
  const data = { currentAppInstallation: { accessScopes: handles.map((handle) => ({ handle })) } };
  for (const response of [data, { data }]) {
    const result = shopifyAccessStatus(JSON.stringify(response), 'store');
    assert.equal(result.status, 'limited');
    assert.match(result.detail!, /read_reports, read_pixels/);
  }
});

test('Shopify reports full access only when the permissions can be verified', () => {
  const data = { currentAppInstallation: { accessScopes: authScopes.split(',').map((handle) => ({ handle })) } };
  assert.equal(shopifyAccessStatus(JSON.stringify({ data }), 'store').status, 'connected');
  for (const stdout of ['', '{"errors":[{"message":"Unavailable"}]}', '{"data":{"currentAppInstallation":null}}']) {
    assert.equal(shopifyAccessStatus(stdout, 'store').status, 'unknown');
  }
});
