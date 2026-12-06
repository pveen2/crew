// node --test: images from the web as the conductor fetches them for designs (design-images.ts): a
// few at once conductor-wide, busy past the queue's cap, the bytes of running fetches bounded and
// given back, a short-lived cache bounded by bytes, one fetch for askers of the same image, and which
// images a design draws read once per state of the design.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OutsideImageNames, WebImageBusyError, WebImages } from './design-images.ts';
import { WebImageError, type ByteBudget, type FetchedImage } from './design-render.ts';

/** A stand-in for the web: each fetch waits until the test lets it go. */
function fakeWeb() {
  const calls: Array<{ url: string; signal: AbortSignal; budget: ByteBudget; let: (bytes?: number) => void; fail: (err: Error) => void }> = [];
  const fetch = (url: string, signal: AbortSignal, budget: ByteBudget) =>
    new Promise<FetchedImage>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      calls.push({
        url,
        signal,
        budget,
        let: (bytes = 10) => {
          budget.left -= bytes;
          resolve({ mime: 'image/png', data: Buffer.alloc(bytes) });
        },
        fail: reject,
      });
    });
  return { calls, fetch };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('Images from the web, conductor-wide', () => {
  it('runs a few at once, lets the rest wait in turn, and answers busy past the cap (renders wait regardless)', async () => {
    const web = fakeWeb();
    const images = new WebImages({ fetch: web.fetch, atOnce: 2, waitingMax: 2 });
    const asked = ['a', 'b', 'c', 'd'].map((u) => images.get(`https://x.test/${u}.png`));
    await tick();
    assert.deepEqual(images.load, { running: 2, waiting: 2 });
    assert.equal(web.calls.length, 2);
    await assert.rejects(images.get('https://x.test/e.png'), WebImageBusyError);
    // A render waits anyway.
    const render = images.get('https://x.test/f.png', { wait: true });
    await tick();
    assert.equal(images.load.waiting, 3);
    web.calls[0]!.let();
    await tick();
    assert.equal(web.calls.length, 3);
    assert.equal(web.calls[2]!.url, 'https://x.test/c.png');
    for (let i = 1; i < 5; i++) {
      for (const c of web.calls) c.let();
      await tick();
    }
    await Promise.all([...asked, render]);
    assert.deepEqual(images.load, { running: 0, waiting: 0 });
  });

  it('fetches an image once for several askers, stops it when the last goes, and keeps it a short while', async () => {
    const web = fakeWeb();
    let now = 1000;
    const images = new WebImages({ fetch: web.fetch, cacheMs: 60_000, now: () => now });
    const one = images.get('https://x.test/a.png');
    const two = images.get('https://x.test/a.png');
    await tick();
    assert.equal(web.calls.length, 1);
    web.calls[0]!.let(100);
    assert.equal((await one).data.length, 100);
    assert.equal((await two).data.length, 100);
    // An export a moment later: no fetch.
    await images.get('https://x.test/a.png');
    assert.equal(web.calls.length, 1);
    // Once the while is over, fetched again.
    now += 60_001;
    const later = images.get('https://x.test/a.png');
    await tick();
    assert.equal(web.calls.length, 2);
    web.calls[1]!.let();
    await later;
    // Both askers gone: the fetch is stopped and its turn given back.
    const a = new AbortController();
    const b = new AbortController();
    const gone = [images.get('https://x.test/b.png', { signal: a.signal }), images.get('https://x.test/b.png', { signal: b.signal })];
    const settled = Promise.allSettled(gone);
    await tick();
    a.abort();
    await tick();
    assert.equal(web.calls[2]!.signal.aborted, false);
    b.abort();
    await tick();
    assert.equal(web.calls[2]!.signal.aborted, true);
    assert.ok((await settled).every((r) => r.status === 'rejected'));
    assert.deepEqual(images.load, { running: 0, waiting: 0 });
  });

  it('starts a fetch of its own for whoever asks just after the last asker left', async () => {
    const web = fakeWeb();
    const images = new WebImages({ fetch: web.fetch });
    const a = new AbortController();
    const first = images.get('https://x.test/c.png', { signal: a.signal });
    first.catch(() => undefined);
    await tick();
    a.abort();
    // Asked in the same breath, before the stopped fetch has settled.
    const next = images.get('https://x.test/c.png');
    await tick();
    assert.equal(web.calls.length, 2);
    web.calls[1]!.let(7);
    assert.equal((await next).data.length, 7);
  });

  it('keeps no more bytes than its cap, the oldest going first, and never one image larger than all of it', async () => {
    const web = fakeWeb();
    const images = new WebImages({ fetch: web.fetch, cacheBytes: 250 });
    for (const [i, u] of ['a', 'b', 'c'].entries()) {
      const got = images.get(`https://x.test/${u}.png`);
      await tick();
      web.calls[i]!.let(100);
      await got;
    }
    assert.equal(images.cachedBytes, 200);
    // a went: fetched again; c is still kept.
    void images.get('https://x.test/c.png');
    const again = images.get('https://x.test/a.png');
    await tick();
    assert.equal(web.calls.length, 4);
    assert.equal(web.calls[3]!.url, 'https://x.test/a.png');
    web.calls[3]!.let(100);
    await again;
    const huge = images.get('https://x.test/huge.png');
    await tick();
    web.calls[4]!.let(300);
    await huge;
    assert.ok(images.cachedBytes <= 250);
  });

  it('bounds the bytes all running fetches hold, gives them back after, and says which failures are for good', async () => {
    const web = fakeWeb();
    const images = new WebImages({ fetch: web.fetch, bytesInFlight: 1000, cacheBytes: 0 });
    const a = images.get('https://x.test/a.png');
    const b = images.get('https://x.test/b.png');
    await tick();
    web.calls[0]!.budget.left -= 700;
    // The other fetch sees what is left of the shared bytes.
    assert.equal(web.calls[1]!.budget.left, 300);
    web.calls[0]!.fail(new WebImageError('Not an image (404 text/html).', true));
    await assert.rejects(a, (err: WebImageError) => err.permanent);
    assert.equal(web.calls[1]!.budget.left, 1000);
    // A dropped connection may work next time.
    web.calls[1]!.fail(new Error('socket hang up'));
    await assert.rejects(b, (err: WebImageError) => err instanceof WebImageError && !err.permanent);
    // A render's own budget counts the image against it.
    const budget = { left: 50 };
    const c = images.get('https://x.test/c.png', { budget });
    await tick();
    web.calls[2]!.let(80);
    await assert.rejects(c, /too large together/);
  });
});

describe('Which images a design draws', () => {
  it('reads them once per state of the design and kit, again after any change', () => {
    const names = new OutsideImageNames(2);
    let reads = 0;
    const read = (list: string[]) => () => {
      reads += 1;
      return list;
    };
    assert.equal(names.has('d1', '100|k1', 'https://x.test/a.png', read(['https://x.test/a.png'])), true);
    assert.equal(names.has('d1', '100|k1', 'https://x.test/b.png', read(['https://x.test/a.png'])), false);
    assert.equal(reads, 1);
    // A frame changed (a new updatedAt), or the kit did: read again.
    assert.equal(names.has('d1', '101|k1', 'https://x.test/b.png', read(['https://x.test/b.png'])), true);
    assert.equal(names.has('d1', '101|k2', 'https://x.test/b.png', read([])), false);
    assert.equal(reads, 3);
    // Only a few designs are kept.
    names.has('d2', '1|k', 'x', read([]));
    names.has('d3', '1|k', 'x', read([]));
    names.has('d1', '101|k2', 'x', read([]));
    assert.equal(reads, 6);
  });
});
