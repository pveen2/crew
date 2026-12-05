import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DesignFrame } from '@crew/protocol';
import {
  DesignHistory,
  FRAME_GAP,
  ROW_GAP,
  boundsOf,
  colorChoice,
  designFilePath,
  designZipName,
  fitView,
  frameAt,
  isNearView,
  marqueeHits,
  nearestChoice,
  snapMove,
  tidyLayout,
  toWorld,
  unresolveRefs,
  zoomAt,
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
  assert.equal(designZipName('Spring ads: v2!'), 'spring-ads-v2.zip');
  assert.equal(designZipName('***'), 'design.zip');
});
