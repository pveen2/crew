import { test } from 'node:test';
import assert from 'node:assert/strict';
import { designFrameDocument, designGridAt, designRefs, type DesignFrame, type DesignKitChoice, type DesignKitGrid } from '@crew/protocol';
import {
  DesignFileCache,
  DesignViews,
  DesignHistory,
  FRAME_GAP,
  ROW_GAP,
  CANVAS_FRAME_CSP,
  boundsOf,
  canvasFrameDocument,
  clampCoord,
  isArtboardKeyTarget,
  colorChoice,
  customFontLabel,
  fontChoiceAt,
  fontStyles,
  gridBackground,
  gridOverlay,
  gridShown,
  rememberGrid,
  designFilePath,
  designsBeforeThreads,
  leftOutNote,
  toolbarBelow,
  designZipName,
  fitView,
  frameAt,
  frameHtml,
  framesChangedElsewhere,
  isNearView,
  marqueeHits,
  nearestChoice,
  snapMove,
  tidyLayout,
  toWorld,
  unresolveRefs,
  zoomAt,
  designFileRefs,
  OUTSIDE_MISS_MS,
  OUTSIDE_QUIET_MS,
  OUTSIDE_RETRY_MS,
} from './design-canvas.ts';

const frame = (key: string, row: string, x: number, y: number, width = 100, height = 200): DesignFrame => ({
  key,
  row,
  title: key,
  x,
  y,
  width,
  height,
  html: '',
  updatedBy: 'agent',
  updatedAt: 1,
});

test('tidy lays rows out in the order of their first frame, left to right inside a row', () => {
  const frames = [frame('b', 'story', 500, 40), frame('a', 'story', 10, 900, 100, 300), frame('c', 'feed', 0, 0, 80, 80)];
  const at = tidyLayout(frames);
  // Starts at the frames' top-left corner (0, 0): the view does not jump.
  assert.deepEqual(at.get('a'), { x: 0, y: 0 });
  assert.deepEqual(at.get('b'), { x: 100 + FRAME_GAP, y: 0 });
  // The next row sits below the tallest frame of the first.
  assert.deepEqual(at.get('c'), { x: 0, y: 300 + ROW_GAP });
});

test('tidy starts where the frames are', () => {
  const at = tidyLayout([frame('a', 'r', 1000, 2000), frame('b', 'r', 3000, 2500)]);
  assert.deepEqual(at.get('a'), { x: 1000, y: 2000 });
  assert.deepEqual(at.get('b'), { x: 1000 + 100 + FRAME_GAP, y: 2000 });
});

test('bounds, fit and zoom around a point', () => {
  assert.deepEqual(boundsOf([frame('a', 'r', -10, 5), frame('b', 'r', 200, 100)]), { x: -10, y: 5, width: 310, height: 295 });
  const v = fitView({ x: 0, y: 0, width: 1000, height: 1000 }, { width: 628, height: 620 });
  assert.equal(v.zoom, 0.5);
  // Never past 100%.
  assert.equal(fitView({ x: 0, y: 0, width: 10, height: 10 }, { width: 1000, height: 1000 }).zoom, 1);
  const z = zoomAt({ x: 0, y: 0, zoom: 1 }, 2, { x: 100, y: 50 });
  assert.deepEqual(toWorld(z, { x: 100, y: 50 }), { x: 100, y: 50 });
  assert.equal(zoomAt({ x: 0, y: 0, zoom: 1 }, 100, { x: 0, y: 0 }).zoom, 4);
});

test('only frames near the viewport count as near', () => {
  const view = { x: 0, y: 0, zoom: 1 };
  assert.equal(isNearView({ x: 100, y: 100, width: 10, height: 10 }, view, { width: 800, height: 600 }), true);
  assert.equal(isNearView({ x: 5000, y: 100, width: 10, height: 10 }, view, { width: 800, height: 600 }), false);
  assert.equal(isNearView({ x: 1000, y: 100, width: 10, height: 10 }, view, { width: 800, height: 600 }, 400), true);
});

test('a marquee catches every frame it touches, dragged either way', () => {
  const frames = [frame('a', 'r', 0, 0), frame('b', 'r', 300, 0), frame('c', 'r', 0, 500)];
  assert.deepEqual(marqueeHits({ x: 50, y: 50, width: 300, height: 10 }, frames), ['a', 'b']);
  assert.deepEqual(marqueeHits({ x: 350, y: 60, width: -300, height: -10 }, frames), ['a', 'b']);
  assert.deepEqual(marqueeHits({ x: 150, y: 250, width: 10, height: 10 }, frames), []);
});

test('the topmost frame under a point wins', () => {
  const frames = [frame('a', 'r', 0, 0), frame('b', 'r', 50, 50)];
  assert.equal(frameAt({ x: 60, y: 60 }, frames), 'b');
  assert.equal(frameAt({ x: 10, y: 10 }, frames), 'a');
  assert.equal(frameAt({ x: 500, y: 500 }, frames), null);
});

test('a drag snaps to edges and centres within the threshold, with a guide', () => {
  const moving = { x: 0, y: 0, width: 100, height: 100 };
  const other = { x: 300, y: 0, width: 100, height: 400 };
  // Left edge 3px from the other's left edge: snaps onto it.
  const s = snapMove(moving, 297, 1000, [other], 6);
  assert.equal(s.dx, 300);
  assert.ok(s.guides.some((g) => g.axis === 'x' && g.at === 300));
  // Too far: unchanged.
  const far = snapMove(moving, 280, 1000, [other], 6);
  assert.equal(far.dx, 280);
  assert.equal(far.guides.length, 0);
  // Centres line up (y: 150 + 50 = 200 = the other's centre).
  const c = snapMove(moving, 600, 148, [other], 6);
  assert.equal(c.dy, 150);
});

test('history: undo, redo, a new step clears redo, and an agent write drops html steps', () => {
  const h = new DesignHistory();
  h.push({ label: 'Move', before: [{ key: 'a', x: 0, y: 0 }], after: [{ key: 'a', x: 10, y: 0 }] });
  h.push({ label: 'Edit text', before: [{ key: 'a', html: 'old' }], after: [{ key: 'a', html: 'new' }] });
  assert.equal(h.undo()?.label, 'Edit text');
  assert.equal(h.redo()?.label, 'Edit text');
  assert.equal(h.undo()?.label, 'Edit text');
  h.push({ label: 'Rename', before: [{ key: 'b', title: 'x' }], after: [{ key: 'b', title: 'y' }] });
  assert.equal(h.canRedo, false);
  h.forgetHtml(['a']);
  assert.equal(h.undo()?.label, 'Rename');
  // The move of `a` stays: an agent writing its html does not move it.
  assert.equal(h.undo()?.label, 'Move');
  assert.equal(h.canUndo, false);
});

test('toolbar choices: the nearest size, and a colour by its hex', () => {
  const sizes = [
    { choice: 'small', px: 24 },
    { choice: 'large', px: 96 },
  ];
  assert.equal(nearestChoice(30, sizes), 'small');
  assert.equal(nearestChoice(80, sizes), 'large');
  assert.equal(nearestChoice(80, []), null);
  const colors = [
    { label: 'Ink', value: 'var(--ink)', hex: '#111111' },
    { label: 'Paper', value: 'var(--paper)', hex: '#FFF' },
  ];
  assert.equal(colorChoice('rgb(17, 17, 17)', colors)?.label, 'Ink');
  assert.equal(colorChoice('rgba(255, 255, 255, 1)', colors)?.label, 'Paper');
  assert.equal(colorChoice('rgb(1, 2, 3)', colors), null);
});

test('resolved addresses go back to the names frames store', () => {
  const urls = new Map([
    ['blob:http://localhost/1', 'assets/hero.jpg'],
    ['blob:http://localhost/2', 'kit/logo.svg'],
  ]);
  assert.equal(
    unresolveRefs('<img src="blob:http://localhost/1"><div style="background:url(blob:http://localhost/2)"></div>', urls),
    '<img src="assets/hero.jpg"><div style="background:url(kit/logo.svg)"></div>',
  );
});

test('file names map to their API paths, and nothing else does', () => {
  assert.equal(designFilePath('d_1', 'assets/hero.jpg'), '/api/designs/d_1/assets/hero.jpg');
  assert.equal(designFilePath('d_1', 'kit/fonts/a b.woff2'), '/api/designs/d_1/kit/fonts/a%20b.woff2');
  assert.equal(designFilePath('d_1', 'kit/../secret'), null);
  assert.equal(designFilePath('d_1', 'other/x.png'), null);
  // A web image goes through the conductor's checked route; a plain http or local address nowhere.
  assert.equal(designFilePath('d_1', 'https://cdn.example.com/a.jpg?w=1&h=2'), '/api/designs/d_1/image?url=https%3A%2F%2Fcdn.example.com%2Fa.jpg%3Fw%3D1%26h%3D2');
  assert.equal(designFilePath('d_1', 'http://cdn.example.com/a.jpg'), null);
  assert.equal(designFilePath('d_1', 'file:///etc/hosts'), null);
  assert.equal(designZipName('Spring ads: v2!'), 'spring-ads-v2.zip');
  assert.equal(designZipName('***'), 'design.zip');
});

test('a frame drawn in the app loads no nested frames, plugins or local files', () => {
  const doc = canvasFrameDocument({ width: 100, height: 100, html: '<img src="assets/a.png"><iframe src="file:///etc/hosts"></iframe>' }, { css: '' }, (r) => `blob:x/${r}`);
  // The policy is the first thing in the page, before any of the frame's own markup.
  assert.ok(doc.startsWith(`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CANVAS_FRAME_CSP}">`));
  for (const rule of ["default-src 'none'", "frame-src 'none'", "object-src 'none'", "script-src 'none'", 'img-src blob: data:;', 'media-src blob: data:;']) assert.ok(CANVAS_FRAME_CSP.includes(rule), rule);
  // Nothing straight from the web either: web images come through the conductor as blob: URLs.
  assert.doesNotMatch(CANVAS_FRAME_CSP, /file:|'self'|https?:/);
  assert.match(doc, /src="blob:x\/assets\/a\.png"/);
});

test('a style the toolbar changed keeps naming its image: Chromium\'s writing, saved, then drawn again', () => {
  // What Chromium (the app's Electron) gives as body.innerHTML after the toolbar set a colour on elements
  // whose background was url('<blob>') and url("<blob>"): it writes the quotes as &quot;.
  const blob = 'blob:null/d6064848-2a32-47b8-b563-78f6cad8d300';
  const serialised =
    `<div style="background-image: url(&quot;${blob}&quot;); color: rgb(47, 91, 234);" contenteditable="true">Hi</div>` +
    `<p style="background: url(&quot;${blob}&quot;) no-repeat; color: rgb(47, 91, 234);">B</p>`;
  // A stand-in for the frame's document: frameHtml clones the body, drops contenteditable, reads innerHTML.
  const editable = [{ removeAttribute: (name: string) => assert.equal(name, 'contenteditable') }];
  const doc = { body: { cloneNode: () => ({ querySelectorAll: () => editable, hasAttribute: () => false, innerHTML: serialised.replace(' contenteditable="true"', '') }) } } as unknown as Document;
  const saved = frameHtml(doc, new Map([[blob, 'assets/x-0123456789ab.png']]));
  assert.equal(saved, serialised.replace(' contenteditable="true"', '').split(blob).join('assets/x-0123456789ab.png'));
  assert.deepEqual(designRefs(saved), ['assets/x-0123456789ab.png']);
  // Drawn again on another device: the name resolves to that device's address, quotes intact.
  const page = designFrameDocument({ width: 10, height: 10, html: saved }, { css: '' }, (r) => (r === 'assets/x-0123456789ab.png' ? 'blob:null/new' : undefined));
  assert.equal((page.match(/url\(&quot;blob:null\/new&quot;\)/g) ?? []).length, 2);
});

test('file URLs: fetched once, let go when no view holds the design, or no frame names them, and 404s are remembered', async () => {
  const fetched: string[] = [];
  const revoked: string[] = [];
  const timers: Array<() => void> = [];
  let n = 0;
  const cache = new DesignFileCache({
    fetch: async (path) => {
      fetched.push(path);
      if (path.includes('missing')) throw new Error('HTTP 404');
      if (path.includes('flaky')) throw new Error('Failed to fetch');
      return new Blob([path]);
    },
    createUrl: () => `blob:u${++n}`,
    revokeUrl: (url) => revoked.push(url),
    later: (fn) => timers.push(fn),
  });
  const a = await cache.get('s', 'g_1', 'assets/a.png', 'k1');
  assert.equal((await cache.get('s', 'g_1', 'assets/a.png', 'k1'))?.url, a?.url);
  assert.equal(fetched.length, 1);

  // A missing kit file is asked for once per kit version, however often frames redraw.
  assert.equal(await cache.get('s', 'g_1', 'kit/missing.woff2', 'k1'), undefined);
  assert.equal(await cache.get('s', 'g_1', 'kit/missing.woff2', 'k1'), undefined);
  assert.equal(fetched.filter((p) => p.includes('missing')).length, 1);
  await cache.get('s', 'g_1', 'kit/missing.woff2', 'k2');
  assert.equal(fetched.filter((p) => p.includes('missing')).length, 2);
  // A network failure is not a miss: asked again next time.
  await cache.get('s', 'g_1', 'assets/flaky.png', 'k1');
  await cache.get('s', 'g_1', 'assets/flaky.png', 'k1');
  assert.equal(fetched.filter((p) => p.includes('flaky')).length, 2);

  // Replace photo: the new image is named, the old one no longer; Undo names the old one again.
  const b = await cache.get('s', 'g_1', 'assets/b.png', 'k1');
  const font = await cache.get('s', 'g_1', 'kit/f.woff2', 'k1');
  cache.prune('g_1', new Set(['assets/b.png', 'kit/f.woff2']), 'k1');
  assert.deepEqual(revoked, [a!.url]);
  assert.equal(cache.names.get(a!.url), 'assets/a.png', 'a revoked URL still reads back as its name');
  const again = await cache.get('s', 'g_1', 'assets/a.png', 'k1');
  assert.notEqual(again?.url, a!.url);
  // A new kit version lets go of the old version's files.
  cache.prune('g_1', new Set(['assets/a.png', 'assets/b.png', 'kit/f.woff2']), 'k2');
  assert.deepEqual(revoked.slice(1), [font!.url]);

  // Two views hold the design; when the last lets go (and none comes back in the grace time), all its URLs go.
  const other = await cache.get('s', 'g_2', 'assets/c.png', 'k1');
  const canvas = cache.hold('g_1');
  const cover = cache.hold('g_1');
  canvas();
  assert.equal(timers.length, 0);
  cover();
  cache.hold('g_1')(); // a remount meanwhile: only its own, later release counts
  timers[0]!();
  assert.ok(!revoked.includes(again!.url));
  timers[1]!();
  assert.ok(revoked.includes(again!.url) && revoked.includes(b!.url));
  assert.ok(!revoked.includes(other!.url));
  assert.equal(cache.size, 1);
});

test("a teammate's edit of a frame drops my html undo for it, keeps my moves, and my own saves do not count", () => {
  const h = new DesignHistory();
  h.push({ label: 'Move', before: [{ key: 'a', x: 0, y: 0 }], after: [{ key: 'a', x: 10, y: 0 }] });
  h.push({ label: 'Edit text', before: [{ key: 'a', html: '<p>old</p>' }], after: [{ key: 'a', html: '<p>mine</p>' }] });
  h.push({ label: 'Edit text', before: [{ key: 'b', html: '<p>b0</p>' }], after: [{ key: 'b', html: '<p>b1</p>' }] });
  h.push({ label: 'Delete', before: [{ key: 'c', frame: frame('c', 'r', 0, 0) }], after: [{ key: 'c', frame: null }] });
  const own = new Set(['b|20']);
  const isOwn = (key: string, at: number) => own.has(`${key}|${at}`);
  const before = new Map([['a', 10], ['b', 10], ['d', 10]]);
  // a: a teammate's edit (a stamp this app did not make). b: my own save. c: my delete (ours). d: taken off elsewhere. e: put on elsewhere.
  const after = [{ key: 'a', updatedAt: 30 }, { key: 'b', updatedAt: 20 }, { key: 'e', updatedAt: 5 }];
  const elsewhere = framesChangedElsewhere(before, after, isOwn, new Set(['c']));
  assert.deepEqual(elsewhere.sort(), ['a', 'd', 'e']);
  h.forgetHtml(elsewhere);
  // Undo: my delete, my b edit, then where a's text edit was (it would overwrite the teammate) only a
  // marker, which says so and is used up, then a's move.
  const steps = [h.undo(), h.undo(), h.undo(), h.undo()].map((s) => `${s?.label}${s?.dropped ? ' (dropped)' : ''}`);
  assert.deepEqual([...steps, h.canUndo], ['Delete', 'Edit text', 'Edit text (dropped)', 'Move', false]);
  // Redo brings back what was undone, never the marker.
  assert.deepEqual([h.redo()?.label, h.redo()?.label, h.redo()?.label, h.canRedo], ['Move', 'Edit text', 'Delete', false]);
  // Several steps dropped in a row leave one marker; an owner already told (a refused undo) leaves none.
  const g = new DesignHistory();
  for (const html of ['1', '2', '3']) g.push({ label: 'Edit text', before: [{ key: 'a', html: '0' }], after: [{ key: 'a', html }] });
  g.forgetHtml(['a']);
  assert.deepEqual([g.undo()?.dropped, g.canUndo], [true, false]);
  g.push({ label: 'Edit text', before: [{ key: 'a', html: '0' }], after: [{ key: 'a', html: '1' }] });
  g.forgetHtml(['a'], false);
  assert.equal(g.canUndo, false);
  // The first load has nothing to compare with; an unchanged state changes nothing.
  assert.deepEqual(framesChangedElsewhere(undefined, after, isOwn), []);
  assert.deepEqual(framesChangedElsewhere(new Map([['a', 30]]), [{ key: 'a', updatedAt: 30 }], isOwn), []);
});

test('⌘K: a design and its own thread under one title list the design first', () => {
  const designs = [{ threadId: 't_1', title: 'Spring ads' }, { threadId: 't_9', title: 'Other' }];
  const has = (q: string) => (title: string) => (title.toLowerCase().includes(q) ? 1 : 0);
  assert.equal(designsBeforeThreads(designs, [{ id: 't_1', title: 'Spring Ads' }], has('spring')), true);
  // A thread of another name, or the design's thread not among the matches: the usual order.
  assert.equal(designsBeforeThreads(designs, [{ id: 't_1', title: 'Spring ads: chat' }], has('spring')), false);
  assert.equal(designsBeforeThreads(designs, [{ id: 't_2', title: 'Spring ads' }], has('spring')), false);
  assert.equal(designsBeforeThreads(designs, [{ id: 't_1', title: 'Spring ads' }], has('other')), true);
});

test("⌘K: a design whose title matches better than any thread's comes first", () => {
  // As ⌘K scores a title: every word in it and starting with the first (4), every word (3), starting (2).
  const score = (q: string) => (title: string) => {
    const t = title.toLowerCase();
    return t.includes(q) ? (t.startsWith(q) ? 4 : 3) : 0;
  };
  const designs = [{ threadId: 't_1', title: 'Spring ads' }];
  // The design's name typed; a thread that only has the word inside its title comes after.
  assert.equal(designsBeforeThreads(designs, [{ id: 't_2', title: 'Notes on spring' }], score('spring')), true);
  assert.equal(designsBeforeThreads(designs, [{ id: 't_2', title: 'Weekly sync' }], score('spring')), true);
  // A thread that matches as well or better keeps the usual order; a design that does not match too.
  assert.equal(designsBeforeThreads(designs, [{ id: 't_2', title: 'Spring planning' }], score('spring')), false);
  assert.equal(designsBeforeThreads(designs, [{ id: 't_2', title: 'Ads review' }], score('ads')), false);
  assert.equal(designsBeforeThreads(designs, [], score('weekly')), false);
});

test('a design reopens where it was left, after a restart too, saved over what another window stored', () => {
  const data = new Map<string, string>();
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  const a = new DesignViews(storage, 'v', 2);
  a.set('g_1', { x: 10, y: 20, zoom: 0.5 });
  a.flush();
  // Another window saved its own meanwhile; ours is written over it, not instead of it.
  const b = new DesignViews(storage, 'v', 2);
  b.set('g_2', { x: 1, y: 2, zoom: 2 });
  b.flush();
  a.set('g_3', { x: 3, y: 3, zoom: 1 });
  a.flush();
  const after = new DesignViews(storage, 'v', 2);
  // Only the two most recent are kept.
  assert.equal(after.has('g_1'), false);
  assert.deepEqual(after.get('g_2'), { x: 1, y: 2, zoom: 2 });
  assert.deepEqual(after.get('g_3'), { x: 3, y: 3, zoom: 1 });
  // Broken storage reads as nothing kept.
  data.set('v', '{"g_9":{"x":"no"}}');
  assert.equal(new DesignViews(storage, 'v').has('g_9'), false);
  data.set('v', 'not json');
  assert.equal(new DesignViews(storage, 'v').has('g_1'), false);
});

test('a file let go while it was on its way is never handed out revoked: fetched again for a view that holds the design', async () => {
  const revoked = new Set<string>();
  const waiting: Array<() => void> = [];
  let n = 0;
  const cache = new DesignFileCache({
    // Each fetch answers when the test says so.
    fetch: (path) => new Promise((resolve) => waiting.push(() => resolve(new Blob([path])))),
    createUrl: () => `blob:u${++n}`,
    revokeUrl: (url) => revoked.add(url),
    later: () => undefined,
  });
  const release = cache.hold('g_1');
  const asked = cache.get('s', 'g_1', 'assets/new.png', 'k1');
  // Pruned while on its way (no frame names the new photo yet), then the answer comes.
  cache.prune('g_1', new Set(), 'k1');
  waiting.shift()!();
  await new Promise((r) => setTimeout(r, 0));
  // A second fetch for the view that still holds the design.
  assert.equal(waiting.length, 1);
  waiting.shift()!();
  const got = await asked;
  assert.ok(got && !revoked.has(got.url), 'a revoked URL was handed out');
  // No view holds it: nothing is handed out rather than a revoked URL.
  release();
  const lone = cache.get('s', 'g_2', 'assets/x.png', 'k1');
  cache.prune('g_2', new Set(), 'k1');
  waiting.shift()!();
  assert.equal(await lone, undefined);
});

test('the file cache remembers names and misses only up to a bound', async () => {
  let n = 0;
  const cache = new DesignFileCache({
    fetch: async (path) => {
      if (path.includes('missing')) throw new Error('HTTP 404');
      return new Blob([path]);
    },
    createUrl: () => `blob:u${++n}`,
    revokeUrl: () => undefined,
    later: () => undefined,
  });
  for (let i = 0; i < 2100; i++) {
    await cache.get('s', 'g_1', `assets/a${i}.png`, 'k1');
    cache.prune('g_1', new Set(), 'k1');
  }
  for (let i = 0; i < 600; i++) await cache.get('s', 'g_1', `assets/missing${i}.png`, 'k1');
  assert.ok(cache.remembered.names <= 2000, `${cache.remembered.names} names`);
  assert.ok(cache.remembered.misses <= 500, `${cache.remembered.misses} misses`);
});

test('places on the artboard stay in the range the conductor takes', () => {
  assert.equal(clampCoord(1e9), 2_000_000);
  assert.equal(clampCoord(-1e9), -2_000_000);
  assert.equal(clampCoord(12.6), 13);
});

test('artboard shortcuts act only with the focus in the design (or nowhere), never from the sidebar, a menu or the chat', () => {
  const doc = { body: { tag: 'body' }, documentElement: { tag: 'html' } } as unknown as Document;
  const el = (...inside: string[]) => ({ closest: (sel: string) => (sel.split(',').some((s) => inside.includes(s.trim())) ? {} : null) }) as unknown as Element;
  assert.equal(isArtboardKeyTarget(doc.body, doc), true);
  assert.equal(isArtboardKeyTarget(null, doc), true);
  assert.equal(isArtboardKeyTarget(el('.pane-design'), doc), true);
  assert.equal(isArtboardKeyTarget(el(), doc), false, 'a sidebar row');
  assert.equal(isArtboardKeyTarget(el('.pane-design', '.pane-chat-beside'), doc), false, 'the chat beside the design');
  // Focus on the page itself: the artboard's only when the last press was on the design (or a toast's Undo, or a button gone since).
  const pressed = (...inside: string[]) => ({ ...el(...inside), isConnected: true }) as unknown as Element;
  assert.equal(isArtboardKeyTarget(doc.body, doc, pressed('.pane-design')), true);
  assert.equal(isArtboardKeyTarget(doc.body, doc, pressed('.cr-toast')), true);
  assert.equal(isArtboardKeyTarget(doc.body, doc, pressed('.pane-chat-beside')), false, "a click on the chat's messages");
  assert.equal(isArtboardKeyTarget(doc.body, doc, pressed()), false, "the sidebar's empty space");
  assert.equal(isArtboardKeyTarget(doc.body, doc, { ...el('.pane-chat-beside'), isConnected: false } as unknown as Element), true, 'the chat closed by its own button');
});

test('the artboard draws no nested page of any kind', () => {
  const doc = canvasFrameDocument(
    { width: 100, height: 100, html: '<p>a</p><iframe srcdoc="<p>x</p>"></iframe><object data="x"><p>fb</p></object><embed src="y"><frame src="z">' },
    { css: '' },
    () => undefined,
  );
  assert.doesNotMatch(doc, /<iframe|<object|<embed|<frame/);
  assert.match(doc, /<p>a<\/p><p>fb<\/p>/);
  assert.match(doc, /child-src 'none'/);
});

test('web images: drawn from blob: URLs the conductor fetched, saved as their own https address again', () => {
  const web = 'https://cdn.example.com/a.jpg?w=1200&h=600';
  const css = 'https://cdn.example.com/bg "1".png';
  const html = `<style>.hero{background:url("${css.replace(/"/g, '\\"')}")}</style><img src="${web.replace(/&/g, '&amp;')}" srcset="${web.replace(/&/g, '&amp;')} 1x"><a href="https://example.com/page">link</a><img src="assets/hero.jpg">`;
  // Images only: a link is not fetched.
  assert.deepEqual(designFileRefs(html).sort(), ['assets/hero.jpg', css, web].sort());
  const files = new Map([
    [web, 'blob:app/1'],
    [css, 'blob:app/2'],
    ['assets/hero.jpg', 'blob:app/3'],
  ]);
  const doc = canvasFrameDocument({ width: 100, height: 100, html }, { css: `body{background:url(${'https://cdn.example.com/kit.png'})}` }, (r) => files.get(r));
  assert.match(doc, /<img src="blob:app\/1" srcset="blob:app\/1 1x">/);
  assert.match(doc, /url\("blob:app\/2"\)/);
  // One that could not be had keeps its address, which the frame's policy does not load: a broken image, no request.
  assert.match(doc, /url\(https:\/\/cdn\.example\.com\/kit\.png\)/);
  assert.doesNotMatch(CANVAS_FRAME_CSP, /https:/);
  // The owner edits the frame: the page's body, as Chromium writes it, goes back to what is stored.
  const names = new Map([...files].map(([ref, url]) => [url, ref]));
  const body = doc.slice(doc.indexOf('<body>') + 6, doc.indexOf('</body>')).replace(/&(?!amp;)/g, '&amp;');
  const saved = unresolveRefs(body, names);
  assert.doesNotMatch(saved, /blob:/);
  assert.equal(saved, html);
  // Edited again, the save stays the same: no address drifts.
  assert.equal(unresolveRefs(resolveAgain(saved, files), names), html);
});

/** A saved frame drawn again, as the canvas would (its body only). */
function resolveAgain(html: string, files: Map<string, string>): string {
  const doc = canvasFrameDocument({ width: 1, height: 1, html }, { css: '' }, (r) => files.get(r));
  return doc.slice(doc.indexOf('<body>') + 6, doc.indexOf('</body>'));
}

test('a web image that cannot be had is not fetched again on every redraw, but is tried again after a while', async () => {
  let now = 1000;
  const fetched: string[] = [];
  const cache = new DesignFileCache({
    fetch: async (path) => {
      fetched.push(path);
      if (path.includes('dead')) throw new Error('HTTP 422: Could not get it: Not an image (404 text/html).');
      return new Blob([path]);
    },
    createUrl: (b) => `blob:${fetched.length}`,
    revokeUrl: () => undefined,
    later: () => undefined,
    now: () => now,
  });
  const dead = 'https://cdn.example.com/dead.jpg';
  for (let i = 0; i < 20; i++) assert.equal(await cache.get('s', 'g_1', dead, 'k1'), undefined);
  assert.equal(fetched.length, 1);
  now += OUTSIDE_MISS_MS + 1;
  assert.equal(await cache.get('s', 'g_1', dead, 'k1'), undefined);
  assert.equal(fetched.length, 2);
  // A good one is fetched once, through the conductor, and reads back as its address.
  const good = await cache.get('s', 'g_1', 'https://cdn.example.com/ok.jpg', 'k1');
  assert.equal(fetched.at(-1), '/api/designs/g_1/image?url=https%3A%2F%2Fcdn.example.com%2Fok.jpg');
  assert.equal(cache.names.get(good!.url), 'https://cdn.example.com/ok.jpg');
  // A stored file's own failure (not a 404) is still tried again at once, as before.
  assert.equal(await cache.get('s', 'g_1', 'assets/dead.png', 'k1'), undefined);
  assert.equal(await cache.get('s', 'g_1', 'assets/dead.png', 'k1'), undefined);
  assert.equal(fetched.filter((p) => p.includes('assets/dead')).length, 2);
});

test('a frame made from a page with a body class and style draws them on <body>, and an edit saves the wrapper again', () => {
  const stored =
    '<style>body{padding:120px}body.theme-dark h1{color:#f2c14e}</style>\n<div data-crew-body class="theme-dark" style="background:url(&quot;assets/bg.png&quot;);color:#f4efe6">\n<h1>Grown slowly</h1>\n<p>Hi</p>\n</div>';
  const doc = canvasFrameDocument({ width: 1440, height: 2400, html: stored }, { css: '' }, (r) => (r === 'assets/bg.png' ? 'blob:app/9' : undefined));
  // The page's own body rules apply: the class and the style are the body's.
  assert.match(doc, /<body data-crew-body class="theme-dark" style="background:url\(&quot;blob:app\/9&quot;\);color:#f4efe6"><style>body\{padding:120px\}/);
  assert.doesNotMatch(doc, /<div data-crew-body/);
  // The editor's save: the body as Chromium hands it over, wrapped again, with the stored names.
  const inner = doc.slice(doc.indexOf('>', doc.indexOf('<body')) + 1, doc.indexOf('</body>'));
  const attrs = [
    { name: 'data-crew-body', value: '' },
    { name: 'class', value: 'theme-dark' },
    { name: 'style', value: 'background:url("blob:app/9");color:#f4efe6' },
  ];
  const body = { querySelectorAll: () => [], hasAttribute: (n: string) => n === 'data-crew-body', attributes: attrs, innerHTML: inner };
  const saved = frameHtml({ body: { cloneNode: () => body } } as unknown as Document, new Map([['blob:app/9', 'assets/bg.png']]));
  assert.equal(saved, stored);
  // A frame that is not one wrapper (text after it, or another attribute) is drawn as it is.
  for (const html of [`${stored}<p>after</p>`, '<div data-crew-body onclick="x()" class="a">x</div>']) {
    assert.match(canvasFrameDocument({ width: 10, height: 10, html }, { css: '' }, () => undefined), /<body>(<style>[^]*?<\/style>\n)?<div data-crew-body/);
  }
});

test('Export anyway after a partial zip exports the whole selection again, as one zip', () => {
  const note = leftOutNote([{ key: 'b', title: 'Story B', missing: ['https://example.com/gone.png'] }], ['a', 'b', 'c']);
  assert.equal(note.title, 'Exported 2 of 3 frames');
  assert.match(note.description, /Left out Story B: the image https:\/\/example\.com\/gone\.png could not be had/);
  assert.deepEqual(note.again, ['a', 'b', 'c']);
});

test('the text toolbar goes under text at the very top of a frame, so the label stays readable', () => {
  // 46 screen pixels above the text are the toolbar and its gap.
  assert.equal(toolbarBelow(0, 1), true);
  assert.equal(toolbarBelow(40, 1), true);
  assert.equal(toolbarBelow(60, 1), false);
  // Zoomed out, the same text is closer to the label on screen.
  assert.equal(toolbarBelow(60, 0.5), true);
  assert.equal(toolbarBelow(200, 0.5), false);
});

test('a web image that failed for a moment (busy, 502, a blip, signed out) is tried again soon, and once more by an export', async () => {
  let now = 1000;
  const waits: number[] = [];
  let answers: Array<string | null> = [];
  const fetched: string[] = [];
  const cache = new DesignFileCache({
    fetch: async (path) => {
      fetched.push(path);
      const a = answers.shift();
      if (a) throw new Error(a);
      return new Blob([path]);
    },
    createUrl: () => `blob:${fetched.length}`,
    revokeUrl: () => undefined,
    later: (fn, ms) => {
      waits.push(ms);
      fn();
    },
    now: () => now,
  });
  // Busy, then a 502, then it comes: one get, after two short waits.
  answers = ['HTTP 503: Busy fetching other images', 'HTTP 502: Could not get it: socket hang up', null];
  assert.ok(await cache.get('s', 'g_1', 'https://cdn.example.com/a.jpg', 'k1'));
  assert.deepEqual(waits, OUTSIDE_RETRY_MS);
  // Failing every time: given up after the waits, and left alone only a short while.
  answers = ['Failed to fetch', 'HTTP 401', 'HTTP 502'];
  assert.equal(await cache.get('s', 'g_1', 'https://cdn.example.com/b.jpg', 'k1'), undefined);
  assert.equal(fetched.filter((p) => p.includes('b.jpg')).length, 3);
  assert.equal(await cache.get('s', 'g_1', 'https://cdn.example.com/b.jpg', 'k1'), undefined);
  assert.equal(fetched.filter((p) => p.includes('b.jpg')).length, 3);
  now += OUTSIDE_QUIET_MS + 1;
  answers = [];
  assert.ok(await cache.get('s', 'g_1', 'https://cdn.example.com/b.jpg', 'k1'));
  // A dead link (422) is not tried again on a redraw, but an export asks once more.
  answers = ['HTTP 422: Could not get it'];
  assert.equal(await cache.get('s', 'g_1', 'https://cdn.example.com/c.jpg', 'k1'), undefined);
  assert.equal(await cache.get('s', 'g_1', 'https://cdn.example.com/c.jpg', 'k1'), undefined);
  assert.equal(fetched.filter((p) => p.includes('c.jpg')).length, 1);
  assert.ok(await cache.get('s', 'g_1', 'https://cdn.example.com/c.jpg', 'k1', { fresh: true }));
  assert.equal(fetched.filter((p) => p.includes('c.jpg')).length, 2);
});

test('web images are fetched a few at a time, stored files are not held up by them', async () => {
  let running = 0;
  let most = 0;
  const waiting: Array<() => void> = [];
  const cache = new DesignFileCache({
    fetch: async (path) => {
      if (path.includes('/image?')) {
        running += 1;
        most = Math.max(most, running);
        await new Promise<void>((r) => waiting.push(r));
        running -= 1;
      }
      return new Blob([path]);
    },
    createUrl: (b) => `blob:${Math.random()}`,
    revokeUrl: () => undefined,
    later: () => undefined,
  });
  const web = Array.from({ length: 12 }, (_, i) => cache.get('s', 'g_1', `https://cdn.example.com/${i}.jpg`, 'k1'));
  assert.ok(await cache.get('s', 'g_1', 'assets/abc.png', 'k1'));
  for (let i = 0; i < 40 && (waiting.length || running); i++) {
    await new Promise((r) => setTimeout(r, 0));
    waiting.shift()?.();
  }
  assert.equal((await Promise.all(web)).filter(Boolean).length, 12);
  assert.equal(most, 4);
});

test('the font menu knows a kit font by its family, style and weight, and sets all three together', () => {
  const fonts: DesignKitChoice[] = [
    { label: 'Acme Grotesk', value: 'var(--type-grotesk)', style: 'normal', weight: 400 },
    { label: 'Acme Serif italic', value: 'var(--type-serif)', style: 'italic', weight: 300 },
    { label: 'Acme Serif', value: 'var(--type-serif)' },
    { label: 'Plain', value: 'var(--type-plain)' },
  ];
  // What each choice's family measures as in the frame.
  const families = ['"Acme Grotesk", sans-serif', '"Acme Serif", serif', '"Acme Serif", serif', 'Georgia'];
  const face = (fontFamily: string, fontStyle: string, fontWeight: string) => ({ fontFamily, fontStyle, fontWeight });
  assert.equal(fontChoiceAt(face('"Acme Grotesk", sans-serif', 'normal', '400'), families, fonts), 0);
  // An <em> the kit sets in the serif italic: the italic choice, the one naming the most.
  assert.equal(fontChoiceAt(face('"Acme Serif", serif', 'italic', '300'), families, fonts), 1);
  // The grotesk family but slanted (an <em> given only the family): not the grotesk choice.
  assert.equal(fontChoiceAt(face('"Acme Grotesk", sans-serif', 'italic', '400'), families, fonts), -1);
  assert.equal(fontChoiceAt(face('"Acme Grotesk", sans-serif', 'normal', '700'), families, fonts), -1);
  // The serif upright: only the choice that names no face fits.
  assert.equal(fontChoiceAt(face('"Acme Serif", serif', 'normal', '400'), families, fonts), 2);
  assert.equal(fontChoiceAt(face('Georgia', 'oblique 14deg', '700'), families, fonts), 3);
  assert.equal(fontChoiceAt(face('Arial', 'normal', '400'), families, fonts), -1);

  assert.deepEqual(fontStyles(fonts[0]!), { fontFamily: 'var(--type-grotesk)', fontStyle: 'normal', fontWeight: '400' });
  assert.deepEqual(fontStyles(fonts[1]!), { fontFamily: 'var(--type-serif)', fontStyle: 'italic', fontWeight: '300' });
  // A font with no face of its own clears the one the last font set.
  assert.deepEqual(fontStyles(fonts[3]!), { fontFamily: 'var(--type-plain)', fontStyle: '', fontWeight: '' });
  // Switching an italic text to the grotesk and back: it is recognised each time.
  const el = face('"Acme Serif", serif', 'italic', '300');
  const set = (f: DesignKitChoice) => {
    const st = fontStyles(f);
    el.fontFamily = families[fonts.indexOf(f)]!;
    if (st.fontStyle) el.fontStyle = st.fontStyle;
    if (st.fontWeight) el.fontWeight = st.fontWeight;
  };
  set(fonts[0]!);
  assert.equal(fontChoiceAt(el, families, fonts), 0);
  set(fonts[1]!);
  assert.equal(fontChoiceAt(el, families, fonts), 1);

  assert.equal(customFontLabel(face('"Acme Grotesk", sans-serif', 'italic', '400')), 'Acme Grotesk italic');
  assert.equal(customFontLabel(face("'Other', serif", 'normal', '700')), 'Other 700');
  assert.equal(customFontLabel(face('Arial', 'normal', '400')), 'Arial');
});

test('the grid: columns by frame width, gutters and margins, and lines one element wide', () => {
  const grid: DesignKitGrid = { color: '#3d7bff', breakpoints: [{ minWidth: 0, columns: 18 }, { minWidth: 1024, columns: 36 }] };
  // The narrowest breakpoint below its width too; the last reached above.
  assert.equal(designGridAt(grid, 1080)!.columns, 36);
  assert.equal(designGridAt(grid, 1023)!.columns, 18);
  assert.equal(designGridAt(grid, 1024)!.column, 1024 / 36);
  assert.equal(designGridAt({ breakpoints: [{ minWidth: 500, columns: 4 }] }, 200)!.columns, 4);
  const story = designGridAt(grid, 1080)!;
  assert.equal(story.column, 30);
  assert.deepEqual(story.lefts.slice(0, 3), [0, 30, 60]);
  assert.equal(story.lefts.at(-1), 1050);
  const page = designGridAt({ breakpoints: [{ minWidth: 0, columns: 12, gutter: 24, margin: 80 }] }, 1440)!;
  assert.equal(page.column, (1440 - 160 - 11 * 24) / 12);
  assert.equal(page.lefts[0], 80);
  assert.ok(Math.abs(page.lefts[11]! + page.column - (1440 - 80)) < 1e-9);
  // No room for the columns, or no grid at all: nothing drawn.
  assert.equal(designGridAt({ breakpoints: [{ minWidth: 0, columns: 12, gutter: 50 }] }, 500), null);
  assert.equal(designGridAt(undefined, 1080), null);
  assert.equal(gridOverlay(undefined, 1080), null);

  const lines = gridOverlay(grid, 1080)!;
  assert.deepEqual(lines, { left: 0, width: 1080, period: 30, column: 30, gutter: 0, columns: 36, color: '#3d7bff' });
  assert.equal(
    gridBackground(lines, '1px'),
    'repeating-linear-gradient(to right, transparent 0 calc(30px - 1px), color-mix(in srgb, #3d7bff 55%, transparent) calc(30px - 1px) 30px)',
  );
  const bands = gridOverlay({ breakpoints: [{ minWidth: 0, columns: 12, gutter: 24, margin: 80 }] }, 1440)!;
  assert.equal(bands.left, 80);
  assert.equal(bands.width, 1280);
  assert.equal(bands.period, bands.column + 24);
  assert.match(gridBackground(bands), /^repeating-linear-gradient\(to right, color-mix\(in srgb, #ff4d8d 14%, transparent\) 0 84\.667px, transparent 84\.667px 108\.667px\)$/);
});

test('the Grid toggle is remembered on this device, and storage that fails leaves it off', () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  assert.equal(gridShown(storage), false);
  rememberGrid(storage, true);
  assert.equal(gridShown(storage), true);
  rememberGrid(storage, false);
  assert.equal(gridShown(storage), false);
  const broken = {
    getItem: () => {
      throw new Error('off');
    },
    setItem: () => {
      throw new Error('full');
    },
    removeItem: () => undefined,
  };
  assert.equal(gridShown(broken), false);
  rememberGrid(broken, true);
  assert.equal(gridShown(null), false);
});
