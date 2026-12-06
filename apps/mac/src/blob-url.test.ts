import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveObjectURL } from 'node:buffer';
import { displayBlob } from './blob-url.ts';

test('views sharing cached bytes can release their image URLs independently', async () => {
  const blob = Promise.resolve(new Blob(['image']));
  let first = '', second = '';
  const closeFirst = displayBlob(blob, (url) => { first = url; });
  const closeSecond = displayBlob(blob, (url) => { second = url; });
  await blob;
  closeFirst();
  assert.equal(resolveObjectURL(first), undefined);
  assert.equal(await resolveObjectURL(second)?.text(), 'image');
  closeSecond();
  assert.equal(resolveObjectURL(second), undefined);
});

test('closing a view during a fetch skips creating its image URL', async () => {
  const blob = Promise.resolve(new Blob());
  let displayed = false;
  const close = displayBlob(blob, () => { displayed = true; });
  close();
  await blob;
  assert.equal(displayed, false);
});
