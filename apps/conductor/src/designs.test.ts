// node --test: the designs store (designs.ts): checking frames, where new frames go, the owner's
// edits and moves, the refusal to overwrite an owner's edit an agent has not read, images stored with
// a design, the kit loader (design/ folder) and the HTTP routes' scoping.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { DESIGN_LIMITS, designRefs, resolveDesignRefs, type DesignFrame, type ServerMessage } from '@crew/protocol';
import { defaultKit, deriveChoices, designKitGuide, loadDesignKit, parseKitJson, rewriteKitUrls, withFaces } from '@crew/sdk/design-kit';
import { Store } from './db.ts';
import { DesignConflictError, DesignInputError, Designs, FRAME_GAP, ROW_GAP, placeFrame } from './designs.ts';
import type { Runtime } from './runtime.ts';
import { startServer } from './server.ts';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function setupDesigns() {
  const root = mkdtempSync(join(tmpdir(), 'crew-designs-'));
  const store = new Store(':memory:');
  const messages: ServerMessage[] = [];
  const designs = new Designs(store.db, {
    broadcast: (m) => messages.push(m),
    thread: (id) => ({ title: `Thread ${id}`, createdBy: null, people: [], left: [] }),
    kit: () => defaultKit().kit,
    dir: join(root, 'designs'),
  });
  return { root, designs, messages, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const frame = (key: string, row = 'Story 1080×1920', extra: Partial<DesignFrame> = {}) => ({ key, row, title: key, width: 1080, height: 1920, html: `<p>${key}</p>`, ...extra });

describe('Frames: checks and places', () => {
  it('refuses whole documents, bad keys, sizes and duplicate keys', () => {
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('Ads', 't_1');
      assert.throws(() => designs.putFrames(d.id, [frame('a', 'r', { html: '<html><body>x</body></html>' })]), /body content only/);
      assert.throws(() => designs.putFrames(d.id, [frame('Bad Key')]), /lowercase/);
      assert.throws(() => designs.putFrames(d.id, [frame('a', 'r', { width: 10 })]), /width/);
      assert.throws(() => designs.putFrames(d.id, [frame('a', 'r', { height: 20_000 })]), /height/);
      assert.throws(() => designs.putFrames(d.id, [frame('a'), frame('a')]), /unique/);
      assert.throws(() => designs.putFrames(d.id, []), /at least one/);
      assert.throws(() => designs.create('  ', 't_1'), DesignInputError);
    } finally {
      cleanup();
    }
  });

  it('places a new frame after the right-most of its row, else on a new row under everything', () => {
    assert.deepEqual(placeFrame([], 'A'), { x: 0, y: 0 });
    const frames = [
      { row: 'A', x: 0, y: 0, width: 100, height: 200 },
      { row: 'A', x: 500, y: 40, width: 100, height: 200 },
      { row: 'B', x: 0, y: 900, width: 300, height: 300 },
    ];
    assert.deepEqual(placeFrame(frames, 'A'), { x: 600 + FRAME_GAP, y: 40 });
    assert.deepEqual(placeFrame(frames, 'C'), { x: 0, y: 1200 + ROW_GAP });
  });

  it('places a new frame clear of one the owner dragged into its row', () => {
    // The owner moved a B frame up beside A's only frame: a new A frame goes past it, not on top.
    const frames = [
      { row: 'A', x: 0, y: 0, width: 1080, height: 1920 },
      { row: 'B', x: 1326, y: 0, width: 1080, height: 1080 },
      { row: 'B', x: 0, y: 2520, width: 1080, height: 1350 },
    ];
    assert.deepEqual(placeFrame(frames, 'A', { width: 1080, height: 1920 }), { x: 1326 + 1080 + FRAME_GAP, y: 0 });
    // A frame lower down that the new one would reach is passed too; one far below is not in the way.
    const more = [...frames, { row: 'C', x: 2600, y: 1500, width: 400, height: 400 }];
    assert.deepEqual(placeFrame(more, 'A', { width: 1080, height: 1920 }), { x: 3000 + FRAME_GAP, y: 0 });
    assert.deepEqual(placeFrame(frames, 'A', { width: 100, height: 100 }), { x: 1326 + 1080 + FRAME_GAP, y: 0 });
  });

  it('lines frames up by row, keeps a replaced frame where the owner moved it, and only html edits count', () => {
    const { designs, messages, cleanup } = setupDesigns();
    try {
      const d = designs.create('Ads', 't_1');
      const first = designs.putFrames(d.id, [frame('a-story'), frame('b-story'), frame('a-feed', 'Feed', { height: 1350 })]).design;
      const at = Object.fromEntries(first.frames.map((f) => [f.key, [f.x, f.y]]));
      assert.deepEqual(at['a-story'], [0, 0]);
      assert.deepEqual(at['b-story'], [1080 + FRAME_GAP, 0]);
      assert.deepEqual(at['a-feed'], [0, 1920 + ROW_GAP]);
      const before = first.frames.find((f) => f.key === 'a-story')!;
      // The owner moves it: not an edit.
      const moved = designs.ownerEdit(d.id, { frames: [{ key: 'a-story', x: 5000, y: 7 }] }).frames.find((f) => f.key === 'a-story')!;
      assert.equal(moved.updatedBy, 'agent');
      assert.equal(moved.updatedAt, before.updatedAt);
      // The agent replaces it: it stays where the owner put it.
      const again = designs.putFrames(d.id, [frame('a-story', 'Story 1080×1920', { html: '<p>v2</p>' })]).design.frames.find((f) => f.key === 'a-story')!;
      assert.deepEqual([again.x, again.y, again.html], [5000, 7, '<p>v2</p>']);
      const last = messages.at(-1);
      assert.equal(last?.kind, 'design');
      assert.deepEqual(last?.kind === 'design' && last.frames, ['a-story']);
    } finally {
      cleanup();
    }
  });
});

describe("The owner's edits", () => {
  it('refuses a stale html edit with the frame as it stands, and applies all or nothing', () => {
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('Ads', 't_1');
      const f = designs.putFrames(d.id, [frame('a'), frame('b')]).design.frames[0]!;
      const ok = designs.ownerEdit(d.id, { frames: [{ key: 'a', html: '<p>mine</p>', baseUpdatedAt: f.updatedAt }] }).frames.find((x) => x.key === 'a')!;
      assert.equal(ok.updatedBy, 'owner');
      assert.ok(ok.updatedAt > f.updatedAt);
      assert.throws(
        () => designs.ownerEdit(d.id, { frames: [{ key: 'b', title: 'Renamed' }, { key: 'a', html: '<p>late</p>', baseUpdatedAt: f.updatedAt }] }),
        (err: unknown) => err instanceof DesignConflictError && err.frame.html === '<p>mine</p>',
      );
      // Nothing of the refused request landed.
      assert.equal(designs.get(d.id)!.frames.find((x) => x.key === 'b')!.title, 'b');
    } finally {
      cleanup();
    }
  });

  it('takes frames off and puts them back (Undo), only for a key the design does not have', () => {
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('Ads', 't_1');
      const a = designs.putFrames(d.id, [frame('a')]).design.frames[0]!;
      assert.equal(designs.ownerEdit(d.id, { frames: [{ key: 'a', deleted: true }] }).frameCount, 0);
      const { updatedBy: _b, updatedAt: _t, ...restore } = a;
      const back = designs.ownerEdit(d.id, { frames: [{ key: 'a', restore }] }).frames[0]!;
      assert.deepEqual([back.key, back.x, back.y, back.html, back.updatedBy], ['a', a.x, a.y, a.html, 'owner']);
      assert.throws(() => designs.ownerEdit(d.id, { frames: [{ key: 'a', restore }] }), /still on the design/);
    } finally {
      cleanup();
    }
  });

  it('duplicates a frame under a new key at the end of its row', () => {
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('Ads', 't_1');
      designs.putFrames(d.id, [frame('a')]);
      const one = designs.duplicateFrame(d.id, 'a');
      const two = designs.duplicateFrame(d.id, 'a');
      assert.equal(one.key, 'a-copy');
      assert.equal(two.key, 'a-copy-2');
      assert.equal(two.design.frames.find((f) => f.key === 'a-copy')!.x, 1080 + FRAME_GAP);
    } finally {
      cleanup();
    }
  });
});

describe("An agent and the owner's edits", () => {
  it('will not overwrite an owner edit its thread has not read; after reading it may', () => {
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('Ads', 't_1');
      designs.putFrames(d.id, [frame('a'), frame('b')], { threadId: 't_1' });
      const a = designs.get(d.id)!.frames[0]!;
      designs.ownerEdit(d.id, { frames: [{ key: 'a', html: '<p>owner</p>', baseUpdatedAt: a.updatedAt }] });
      assert.throws(() => designs.putFrames(d.id, [frame('a')], { threadId: 't_1' }), /owner edited a .*get_design/);
      assert.throws(() => designs.deleteFrames(d.id, ['a'], { threadId: 't_1' }), /owner edited a/);
      // Other frames are free to change.
      designs.putFrames(d.id, [frame('b', 'Story 1080×1920', { html: '<p>b2</p>' })], { threadId: 't_1' });
      // Another thread has not read it either.
      designs.markSeen(d.id, 't_1');
      assert.throws(() => designs.putFrames(d.id, [frame('a')], { threadId: 't_2' }), /owner edited/);
      designs.putFrames(d.id, [frame('a', 'Story 1080×1920', { html: '<p>built on it</p>' })], { threadId: 't_1' });
    } finally {
      cleanup();
    }
  });
});

describe('Images stored with a design', () => {
  it('sniffs the bytes, names them by content, and never leaves the design folder', () => {
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('Ads', 't_1');
      const a = designs.saveAsset(d.id, '../../Hero Shot.PNG', PNG);
      assert.match(a.file, /^hero-shot-[0-9a-f]{12}\.png$/);
      assert.equal(a.ref, `assets/${a.file}`);
      assert.equal(designs.saveAsset(d.id, 'hero shot.png', PNG).file, a.file);
      assert.throws(() => designs.saveAsset(d.id, 'x.png', Buffer.from('<svg/>')), /Only PNG/);
      assert.equal(designs.assetFile(d.id, a.file)?.mime, 'image/png');
      for (const bad of ['../crew.db', '.hidden', 'a/../../b.png', '']) assert.equal(designs.assetFile(d.id, bad), undefined);
      // A frame may only name images the design has.
      assert.throws(() => designs.putFrames(d.id, [frame('x', 'r', { html: '<img src="assets/nope.png">' })]), /not stored/);
      designs.putFrames(d.id, [frame('x', 'r', { html: `<img src="${a.ref}">` })]);
    } finally {
      cleanup();
    }
  });

  it('knows an image named in an inline style the browser wrote again (&quot;)', () => {
    // The app's toolbar changes an element's style; Chromium then writes url("…") with &quot;.
    const html = (ref: string) => `<div style="background-image: url(&quot;${ref}&quot;); text-align: center;">Hi</div>`;
    assert.deepEqual(designRefs(html('assets/a.png')), ['assets/a.png']);
    assert.equal(resolveDesignRefs(html('assets/a.png'), () => 'blob:x'), html('blob:x'));
    assert.deepEqual(designRefs(`<i style='background:url(&#39;kit/logo.svg&#39;)'></i>`), ['kit/logo.svg']);
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('Ads', 't_1');
      const a = designs.saveAsset(d.id, 'a.png', PNG);
      designs.putFrames(d.id, [frame('x', 'r', { html: html(a.ref) })]);
      assert.throws(() => designs.ownerEdit(d.id, { frames: [{ key: 'x', html: html('assets/gone.png') }] }), /not stored/);
    } finally {
      cleanup();
    }
  });
});

describe('Image names without quotes', () => {
  it('finds src=assets/… and poster=kit/…, but not assets/… inside a link or text', () => {
    assert.deepEqual(designRefs('<img src=assets/a.png alt=x><video poster = kit/logo.svg></video>'), ['assets/a.png', 'kit/logo.svg']);
    assert.equal(resolveDesignRefs('<img src=assets/a.png>', () => 'blob:x/1'), '<img src=blob:x/1>');
    for (const t of ['<a href="https://example.com/?next=assets/a.png">', '<img src="https://example.com/x?y=assets/a.png">', 'a=assets/a.png', 'ASSETS/a.png'])
      assert.deepEqual(designRefs(t), [], t);
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('Ads', 't_1');
      assert.throws(() => designs.putFrames(d.id, [frame('x', 'r', { html: '<img src=assets/gone.png>' })]), /assets\/gone\.png is not stored/);
    } finally {
      cleanup();
    }
  });
});

describe('The design kit', () => {
  it('rewrites relative urls to kit/ and drops those that leave design/', () => {
    const w: string[] = [];
    const css = rewriteKitUrls(`@font-face{src:url(fonts/a.woff2) format("woff2"),url('./b.woff')}.l{background:url("logo.svg")}.x{background:url(../secret.png)}.y{background:url(https://example.com/a.png)}.z{background:url(data:image/png;base64,AA)}`, w);
    assert.match(css, /url\("kit\/fonts\/a\.woff2"\)/);
    assert.match(css, /url\("kit\/b\.woff"\)/);
    assert.match(css, /url\("kit\/logo\.svg"\)/);
    assert.match(css, /url\(""\)/);
    assert.match(css, /url\(https:\/\/example\.com\/a\.png\)/);
    assert.match(css, /url\(data:image\/png;base64,AA\)/);
    assert.equal(w.length, 1);
  });

  it('uses the stylesheet list for imports and rewrites image-set assets', () => {
    const warnings: string[] = [];
    const css = rewriteKitUrls(
      '@import "./one.css"; @IMPORT url(./two.css); .a{background:image-set("one.png" 1x, URL(two.png) 2x);content:"url(example.png)"}',
      warnings,
    );
    assert.doesNotMatch(css, /one\.css|two\.css/);
    assert.deepEqual(designRefs(css, 'css'), ['kit/one.png', 'kit/two.png']);
    assert.match(css, /content:"url\(example\.png\)"/);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /ignore @import/);
  });

  it('derives the toolbar from custom properties, and kit.json wins where it says something', () => {
    const c = deriveChoices(':root{--font-display:"Acme Sans",sans-serif;--color-soft-orange:#F80;--color-bad:red;--type-48:48px;--type-12:12px;--type-hero:1px}');
    assert.deepEqual(c.fonts, [{ label: 'Acme Sans', value: 'var(--font-display)' }]);
    assert.deepEqual(c.colors, [{ label: 'Soft orange', value: 'var(--color-soft-orange)', hex: '#ff8800' }]);
    assert.deepEqual(c.sizes.map((s) => s.label), ['12', '48']);
    // Without --font-* properties, the families of the @font-face rules.
    assert.deepEqual(deriveChoices('@font-face{font-family:"Acme Serif";src:url(kit/a.woff2)}').fonts, [{ label: 'Acme Serif', value: '"Acme Serif", sans-serif' }]);
    assert.deepEqual(parseKitJson('{"colors":[{"label":"Ink","value":"var(--ink)","hex":"#000000"},{"label":"x","value":"a;b"}]}').colors, [
      { label: 'Ink', value: 'var(--ink)', hex: '#000000' },
    ]);
    assert.deepEqual(parseKitJson('not json'), {});
  });

  it("gives fonts their style and weight: from kit.json, else from a family's only @font-face", () => {
    const w: string[] = [];
    const given = parseKitJson(
      JSON.stringify({
        fonts: [
          { label: 'Acme Serif italic', value: 'var(--type-serif)', style: 'italic', weight: 300 },
          { label: 'Acme Grotesk', value: 'var(--type-grotesk)', style: 'normal', weight: 'normal' },
          { label: 'Bad', value: 'serif', style: 'slanted', weight: 2000 },
        ],
      }),
      w,
    );
    assert.deepEqual(given.fonts, [
      { label: 'Acme Serif italic', value: 'var(--type-serif)', style: 'italic', weight: 300 },
      { label: 'Acme Grotesk', value: 'var(--type-grotesk)', style: 'normal', weight: 400 },
      { label: 'Bad', value: 'serif' },
    ]);
    assert.equal(w.length, 2);
    const css =
      '@font-face{font-family:"Acme Serif";src:url(kit/s.woff2);font-weight:300;font-style:italic}' +
      "@font-face{font-family:'Acme Grotesk';src:url(kit/g.woff2)}" +
      '@font-face{font-family:Acme Mono;src:url(kit/m1.woff2);font-weight:400}@font-face{font-family:Acme Mono;src:url(kit/m2.woff2);font-weight:700}' +
      ':root{--type-serif:"Acme Serif",serif;--type-grotesk:var(--grotesk);--grotesk:"Acme Grotesk",sans-serif;--type-mono:"Acme Mono",monospace}';
    // The serif's only face is an italic at 300; the grotesk's a plain 400 (the defaults); the mono has two faces, so nothing is guessed.
    assert.deepEqual(
      withFaces(
        [
          { label: 'Serif', value: 'var(--type-serif)' },
          { label: 'Grotesk', value: 'var(--type-grotesk)' },
          { label: 'Mono', value: 'var(--type-mono)' },
          { label: 'Said', value: 'var(--type-serif)', weight: 400 },
        ],
        css,
      ),
      [
        { label: 'Serif', value: 'var(--type-serif)', style: 'italic', weight: 300 },
        { label: 'Grotesk', value: 'var(--type-grotesk)', style: 'normal', weight: 400 },
        { label: 'Mono', value: 'var(--type-mono)' },
        { label: 'Said', value: 'var(--type-serif)', weight: 400, style: 'italic' },
      ],
    );
    const guide = designKitGuide({ ...defaultKit().kit, fonts: [{ label: 'Acme Serif', value: 'var(--type-serif)', style: 'italic', weight: 300 }] });
    assert.match(guide, /Acme Serif \(font-family: var\(--type-serif\); font-style: italic; font-weight: 300\)/);
    assert.match(guide, /style and weight as listed/);
  });

  it('reads the grid from kit.json, refuses what makes no sense, and tells agents its columns per width', () => {
    const w: string[] = [];
    const { grid } = parseKitJson(
      JSON.stringify({
        grid: {
          color: '#ABC',
          breakpoints: [
            { minWidth: 1024, columns: 36 },
            { minWidth: 0, columns: 18 },
            { minWidth: 600, columns: 0 },
            { minWidth: 1024, columns: 12 },
            { minWidth: 1600, columns: 12, gutter: 24, margin: 80 },
          ],
        },
      }),
      w,
    );
    assert.deepEqual(grid, {
      color: '#aabbcc',
      breakpoints: [
        { minWidth: 0, columns: 18 },
        { minWidth: 1024, columns: 36 },
        { minWidth: 1600, columns: 12, gutter: 24, margin: 80 },
      ],
    });
    assert.equal(w.length, 2);
    assert.equal(parseKitJson('{"grid":{"columns":12}}', w).grid, undefined);
    const guide = designKitGuide({ ...defaultKit().kit, grid });
    assert.match(guide, /frames narrower than 1024px: 18 columns, no gutters, no side margins; frames 1024px to 1599px wide: 36 columns/);
    assert.match(guide, /frames 1600px wide and up: 12 columns, 24px gutters, 80px margins/);
    assert.match(guide, /1080px wide: 36 columns of 30px; 1200px wide: 36 columns of 33\.33px; 1440px wide: 36 columns of 40px; 390px wide: 18 columns of 21\.67px/);
    // The default kit has a plain 12-column grid; a kit without one says nothing of a grid.
    assert.deepEqual(defaultKit().kit.grid?.breakpoints, [{ minWidth: 0, columns: 12 }]);
    assert.match(designKitGuide(defaultKit().kit), /every frame: 12 columns/);
    assert.doesNotMatch(designKitGuide({ ...defaultKit().kit, grid: undefined }), /grid/);
  });

  it('loads a team design/ folder, serves only its files, and changes version with them', () => {
    const root = mkdtempSync(join(tmpdir(), 'crew-kit-'));
    try {
      assert.equal(loadDesignKit(root).dir, null);
      assert.ok(loadDesignKit(root).kit.sizes.length > 3);
      mkdirSync(join(root, 'design', 'fonts'), { recursive: true });
      writeFileSync(join(root, 'secret.txt'), 'no');
      writeFileSync(join(root, 'design', 'fonts', 'a.woff2'), 'font-1');
      writeFileSync(join(root, 'design', 'kit.css'), '@font-face{font-family:A;src:url(fonts/a.woff2)}:root{--color-ink:#111}');
      writeFileSync(join(root, 'design', 'kit.json'), '{"sizes":[{"label":"Big","value":"72px"}],"grid":{"breakpoints":[{"minWidth":0,"columns":6}]}}');
      symlinkSync(join(root, 'secret.txt'), join(root, 'design', 'leak.png'));
      const one = loadDesignKit(root);
      assert.match(one.kit.css, /kit\/fonts\/a\.woff2/);
      assert.deepEqual(one.kit.sizes, [{ label: 'Big', value: '72px' }]);
      // Its only face, said nowhere else: the defaults, a plain 400.
      assert.deepEqual(one.kit.fonts, [{ label: 'A', value: '"A", sans-serif', style: 'normal', weight: 400 }]);
      assert.deepEqual(one.kit.grid, { breakpoints: [{ minWidth: 0, columns: 6 }] });
      assert.equal(one.file('fonts/a.woff2')?.mime, 'font/woff2');
      for (const bad of ['leak.png', '../secret.txt', 'kit.json', 'fonts/../kit.css', 'nope.woff2']) assert.equal(one.file(bad), undefined, bad);
      writeFileSync(join(root, 'design', 'fonts', 'a.woff2'), 'font-two');
      assert.notEqual(loadDesignKit(root).kit.version, one.kit.version);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** A repository (a .git folder, or a worktree's .git file) with brand stylesheets and fonts outside the team folder. */
function brandRepo(gitFile = false) {
  const base = mkdtempSync(join(tmpdir(), 'crew-kit-repo-'));
  const repo = join(base, 'repo');
  const brand = join(repo, 'packages', 'brand');
  mkdirSync(join(brand, 'styles'), { recursive: true });
  mkdirSync(join(brand, 'fonts'), { recursive: true });
  mkdirSync(join(repo, 'packages', 'other', 'fonts'), { recursive: true });
  mkdirSync(join(repo, 'team', 'design'), { recursive: true });
  if (gitFile) writeFileSync(join(repo, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
  else mkdirSync(join(repo, '.git'));
  writeFileSync(join(brand, 'fonts', 'sans.woff2'), 'brand-font');
  writeFileSync(join(repo, 'packages', 'other', 'fonts', 'sans.woff2'), 'other-font');
  writeFileSync(join(brand, 'styles', 'fonts.css'), "@font-face{font-family:'Acme Sans';src:url('../fonts/sans.woff2') format('woff2')}");
  writeFileSync(join(brand, 'styles', 'colors.css'), ':root{--color-acme-ink:#101010}.o{background:url(../../other/fonts/sans.woff2)}');
  writeFileSync(join(repo, 'team', 'design', 'kit.css'), 'body{color:var(--color-acme-ink)}');
  const kitJson = (css: string[]) => writeFileSync(join(repo, 'team', 'design', 'kit.json'), JSON.stringify({ css }));
  return { base, repo, brand, team: join(repo, 'team'), kitJson, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

describe('Kit stylesheets from elsewhere in the repository', () => {
  for (const gitFile of [false, true]) {
    it(`reads them in order before kit.css and serves the files they name, apart by folder (${gitFile ? 'a worktree' : 'a clone'})`, () => {
      const r = brandRepo(gitFile);
      try {
        r.kitJson(['../../packages/brand/styles/fonts.css', '../../packages/brand/styles/colors.css']);
        const kit = loadDesignKit(r.team);
        assert.deepEqual(kit.warnings, []);
        const css = kit.kit.css;
        assert.ok(css.indexOf('@font-face') < css.indexOf('--color-acme-ink') && css.indexOf('--color-acme-ink') < css.indexOf('body{'), css);
        const names = designRefs(css, 'css').map((n) => n.slice('kit/'.length));
        assert.equal(names.length, 2);
        // Stable names that say nothing of the repository's folders but the file's own name.
        for (const n of names) assert.match(n, /^src-[0-9a-f]{10}\/sans\.woff2$/);
        assert.notEqual(names[0], names[1]);
        assert.doesNotMatch(css, /packages|brand|other/);
        assert.equal(kit.file(names[0]!)?.data.toString(), 'brand-font');
        assert.equal(kit.file(names[0]!)?.mime, 'font/woff2');
        assert.equal(kit.file(names[1]!)?.data.toString(), 'other-font');
        // The toolbar is read from the stylesheets too.
        assert.deepEqual(kit.kit.colors.map((c) => c.label), ['Acme ink']);
        assert.deepEqual(kit.kit.fonts.map((f) => f.label), ['Acme Sans']);
        // Only what the css names is served: no other file of the repository by a made-up name.
        assert.equal(kit.file('src-0123456789/sans.woff2'), undefined);
        assert.equal(kit.file(names[0]!.replace('sans', 'fonts')), undefined);
      } finally {
        r.cleanup();
      }
    });
  }

  it('may name kit.css itself, to put it between them', () => {
    const r = brandRepo();
    try {
      r.kitJson(['../../packages/brand/styles/fonts.css', 'kit.css', '../../packages/brand/styles/colors.css']);
      const css = loadDesignKit(r.team).kit.css;
      assert.ok(css.indexOf('body{') < css.indexOf('--color-acme-ink'));
      assert.equal(css.split('body{').length, 2);
    } finally {
      r.cleanup();
    }
  });

  it('refuses what leaves the repository, links out, hidden files and folders and files of other kinds, and loads the rest', () => {
    const r = brandRepo();
    try {
      writeFileSync(join(r.base, 'outside.css'), ':root{--color-secret:#123456}');
      writeFileSync(join(r.base, 'outside.woff2'), 'secret-font');
      symlinkSync(join(r.base, 'outside.css'), join(r.brand, 'styles', 'link.css'));
      symlinkSync(r.base, join(r.brand, 'linked-parent'), 'dir');
      writeFileSync(join(r.repo, '.git', 'config.css'), ':root{--color-git:#222222}');
      writeFileSync(join(r.repo, 'packages', '.hidden.css'), ':root{--color-hidden:#333333}');
      mkdirSync(join(r.repo, '.private'));
      writeFileSync(join(r.repo, '.private', 'logo.svg'), '<svg/>');
      writeFileSync(join(r.repo, '.env.css'), ':root{--color-env:#444444}');
      writeFileSync(
        join(r.brand, 'styles', 'urls.css'),
        '.a{background:url(../../../../outside.woff2)}.b{background:url(../../../.private/logo.svg)}.c{background:url(colors.css)}.d{background:url(missing.png)}',
      );
      r.kitJson([
        '../../../outside.css',
        '../../packages/brand/styles/link.css',
        '../../packages/brand/linked-parent/outside.css',
        '../../.git/config.css',
        '../../packages/.hidden.css',
        '../../.env.css',
        '../../packages/brand/fonts/sans.woff2',
        '/etc/hosts.css',
        '../../packages/brand/styles/urls.css',
        '../../packages/brand/styles/fonts.css',
      ]);
      const kit = loadDesignKit(r.team);
      assert.doesNotMatch(kit.kit.css, /secret|git|hidden|env/);
      assert.match(kit.kit.css, /Acme Sans/);
      assert.match(kit.kit.css, /body\{/);
      // One warning for each: eight stylesheets (the absolute path among them) and four urls.
      assert.equal(kit.warnings.length, 12, kit.warnings.join('\n'));
      assert.ok(kit.warnings.some((w) => /outside\.css" is outside the kit folder or repository/.test(w)));
      assert.ok(kit.warnings.some((w) => /link\.css" is missing or resolves outside/.test(w)));
      assert.ok(kit.warnings.some((w) => /linked-parent\/outside\.css" is missing or resolves outside/.test(w)));
      assert.ok(kit.warnings.some((w) => /config\.css" is hidden/.test(w)));
      assert.ok(kit.warnings.some((w) => /sans\.woff2" is not a kind of file/.test(w)));
      assert.ok(kit.warnings.some((w) => /url\(colors\.css\) is not a kind of file/.test(w)));
      assert.ok(kit.warnings.some((w) => /url\(missing\.png\) is missing or resolves outside/.test(w)));
      assert.equal(designRefs(kit.kit.css, 'css').length, 1);
    } finally {
      r.cleanup();
    }
  });

  it('keeps kit.css assets inside design/ even in a repository with shared stylesheets', () => {
    const r = brandRepo();
    try {
      writeFileSync(join(r.team, 'design', 'kit.css'), 'body{background:url(../../packages/brand/fonts/sans.woff2)}');
      assert.deepEqual(designRefs(loadDesignKit(r.team).kit.css, 'css'), []);
      r.kitJson(['kit.css', '../../packages/brand/styles/colors.css']);
      const kit = loadDesignKit(r.team);
      assert.deepEqual(designRefs(kit.kit.css, 'css').map((ref) => kit.file(ref.slice(4))?.data.toString()), ['other-font']);
      assert.match(kit.kit.css, /body\{background:url\(""\)\}/);
    } finally {
      r.cleanup();
    }
  });

  it('ignores a repository in the home directory when the team has no closer repository', () => {
    const r = brandRepo();
    const home = process.env.HOME;
    try {
      process.env.HOME = r.repo;
      r.kitJson(['../../packages/brand/styles/colors.css']);
      assert.doesNotMatch(loadDesignKit(r.team).kit.css, /--color-acme-ink:#/);
      assert.match(loadDesignKit(r.team, { root: r.repo }).kit.css, /--color-acme-ink:#/);
    } finally {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      r.cleanup();
    }
  });

  it('bounds total stylesheet bytes before and after rewriting, while keeping kit.css', () => {
    const r = brandRepo();
    try {
      const styles = join(r.brand, 'styles');
      const large = '.a{background:url(../fonts/sans.woff2)}'.repeat(12_000);
      writeFileSync(join(styles, 'large.css'), large);
      writeFileSync(join(styles, 'second.css'), `/*${'x'.repeat(50_000)}*/`);
      r.kitJson(['../../packages/brand/styles/large.css', '../../packages/brand/styles/second.css', '../../packages/brand/styles/colors.css']);
      const kit = loadDesignKit(r.team);
      assert.ok(Buffer.byteLength(kit.kit.css) <= 500_000);
      assert.doesNotMatch(kit.kit.css, /\.a\{|x{100}/);
      assert.match(kit.kit.css, /--color-acme-ink:#101010/);
      assert.match(kit.kit.css, /body\{/);
      assert.equal(designRefs(kit.kit.css, 'css').length, 1);
      assert.ok(kit.warnings.some((w) => w.includes('after rewriting')));
      assert.ok(kit.warnings.some((w) => w.includes('remaining kit stylesheet budget')));
    } finally {
      r.cleanup();
    }
  });

  it('limits distinct asset paths while retaining repeated references and refreshing the cache', () => {
    const r = brandRepo();
    try {
      const image = join(r.brand, 'fonts', 'sans.woff2');
      const repeated = '.a{background:url(../fonts/sans.woff2)}'.repeat(1000);
      const distinct = Array.from({ length: 70 }, (_, i) => `.n${i}{background:url(../fonts/icon-${i}.svg)}`).join('');
      writeFileSync(join(r.brand, 'styles', 'icons.css'), repeated + distinct);
      for (let i = 0; i < 70; i++) writeFileSync(join(r.brand, 'fonts', `icon-${i}.svg`), '<svg/>');
      r.kitJson(['../../packages/brand/styles/icons.css']);
      const kit = loadDesignKit(r.team);
      assert.equal(loadDesignKit(r.team), kit);
      assert.equal(kit.kit.css.match(/\/sans\.woff2/g)?.length, 1000);
      assert.equal(designRefs(kit.kit.css, 'css').length, 64);
      assert.equal(kit.warnings.filter((w) => w.includes('asset paths')).length, 1);
      writeFileSync(image, 'updated font');
      assert.notEqual(loadDesignKit(r.team).kit.version, kit.kit.version);
    } finally {
      r.cleanup();
    }
  });

  it('keeps to the team folder when it is in no repository, or to the snapshot it is given', () => {
    const base = mkdtempSync(join(tmpdir(), 'crew-kit-norepo-'));
    try {
      const snap = join(base, 'snapshots', 'abc123');
      const team = join(snap, 'team');
      mkdirSync(join(team, 'design'), { recursive: true });
      mkdirSync(join(team, 'brand'));
      mkdirSync(join(snap, 'packages'));
      writeFileSync(join(team, 'brand', 'inside.css'), ':root{--color-inside:#111111}');
      writeFileSync(join(snap, 'packages', 'shared.css'), ':root{--color-shared:#222222}');
      writeFileSync(join(team, 'design', 'kit.json'), JSON.stringify({ css: ['../brand/inside.css', '../../packages/shared.css'] }));
      const alone = loadDesignKit(team);
      assert.deepEqual(alone.kit.colors.map((c) => c.label), ['Inside']);
      assert.equal(alone.warnings.length, 1);
      // A team snapshot (exported without .git): the snapshot folder is the root.
      assert.deepEqual(loadDesignKit(team, { root: snap }).kit.colors.map((c) => c.label), ['Inside', 'Shared']);
      // A root that does not hold the team folder is not taken.
      assert.deepEqual(loadDesignKit(team, { root: join(base, 'elsewhere') }).kit.colors.map((c) => c.label), ['Inside']);
      // Only a kit.json without stylesheets: the default kit, as before.
      writeFileSync(join(team, 'design', 'kit.json'), '{"grid":{"breakpoints":[{"minWidth":0,"columns":4}]}}');
      assert.equal(loadDesignKit(team).kit.version, defaultKit().kit.version);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('changes version when a stylesheet or a file it names changes outside design/', () => {
    const r = brandRepo();
    try {
      r.kitJson(['../../packages/brand/styles/fonts.css', '../../packages/brand/styles/colors.css']);
      const one = loadDesignKit(r.team).kit.version;
      assert.equal(loadDesignKit(r.team).kit.version, one);
      writeFileSync(join(r.brand, 'styles', 'colors.css'), ':root{--color-acme-ink:#202020}');
      const two = loadDesignKit(r.team).kit.version;
      assert.notEqual(two, one);
      writeFileSync(join(r.brand, 'fonts', 'sans.woff2'), 'brand-font-two');
      assert.notEqual(loadDesignKit(r.team).kit.version, two);
    } finally {
      r.cleanup();
    }
  });
});

describe('Design routes', () => {
  it('only show and serve designs of threads the person may see', async () => {
    const { designs, cleanup } = setupDesigns();
    const mine = designs.create('Mine', 't_mine');
    const hidden = designs.create('Hidden', 't_dm');
    const asset = designs.saveAsset(hidden.id, 'a.png', PNG);
    const stub = {
      designs,
      canSee: (threadId: string) => threadId !== 't_dm',
      designKit: () => defaultKit(),
      createDesign: async (title: unknown, threadId: string | undefined) => {
        if (threadId === 't_dm') throw new (await import('./designs.ts')).DesignNotFoundError('No such thread');
        return designs.create(title, threadId ?? 't_new');
      },
      subscribe: () => () => undefined,
      claimUnownedThreads: () => 0,
    } as unknown as Runtime;
    const token = 'test-token';
    const server = await startServer(stub, { port: 0, token });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = { authorization: `Bearer ${token}` };
    try {
      const list = (await (await fetch(`${base}/api/designs`, { headers: auth })).json()) as { designs: Array<{ id: string }> };
      assert.deepEqual(list.designs.map((d) => d.id), [mine.id]);
      assert.equal((await fetch(`${base}/api/designs/${hidden.id}`, { headers: auth })).status, 404);
      assert.equal((await fetch(`${base}/api/designs/${hidden.id}/assets/${asset.file}`, { headers: auth })).status, 404);
      // Every other way at a design of a thread this person cannot see: as if it did not exist.
      designs.putFrames(hidden.id, [frame('h')]);
      const json = { ...auth, 'content-type': 'application/json' };
      for (const [method, path, body] of [
        ['GET', `/api/designs/${hidden.id}?frames=h`],
        ['PATCH', `/api/designs/${hidden.id}`, JSON.stringify({ title: 'Mine now' })],
        ['DELETE', `/api/designs/${hidden.id}`],
        ['PATCH', `/api/designs/${hidden.id}/frames`, JSON.stringify({ frames: [{ key: 'h', x: 9 }] })],
        ['DELETE', `/api/designs/${hidden.id}/frames/h`],
        ['POST', `/api/designs/${hidden.id}/frames/h/duplicate`],
        ['GET', `/api/designs/${hidden.id}/frames/h.png`],
        ['POST', `/api/designs/${hidden.id}/assets?name=b.png`, PNG],
        ['GET', `/api/designs/${hidden.id}/kit/kit.css`],
        ['GET', `/api/designs/${hidden.id}/image?url=${encodeURIComponent('https://cdn.example/a.png')}`],
      ] as const) {
        const r = await fetch(`${base}${path}`, { method, headers: json, body });
        assert.equal(r.status, 404, `${method} ${path}`);
      }
      const still = designs.get(hidden.id)!;
      assert.equal(still.title, 'Hidden');
      assert.deepEqual(still.frames.map((f) => [f.key, f.x]), [['h', 0]]);
      assert.equal((await fetch(`${base}/api/designs/${mine.id}`)).status, 401);
      const made = await fetch(`${base}/api/designs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'X', threadId: 't_dm' }) });
      assert.equal(made.status, 404);
      const patch = await fetch(`${base}/api/designs/${mine.id}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ archived: true }) });
      assert.equal(((await patch.json()) as { archivedAt: number | null }).archivedAt !== null, true);
      const bad = await fetch(`${base}/api/designs/${mine.id}/frames`, { method: 'PATCH', headers: auth, body: JSON.stringify({ frames: [{ key: 'nope', x: 1 }] }) });
      assert.equal(bad.status, 404);
      const conflict = designs.putFrames(mine.id, [frame('a')]).design.frames[0]!;
      const stale = await fetch(`${base}/api/designs/${mine.id}/frames`, {
        method: 'PATCH',
        headers: auth,
        body: JSON.stringify({ frames: [{ key: 'a', html: '<p>x</p>', baseUpdatedAt: conflict.updatedAt - 1 }] }),
      });
      assert.equal(stale.status, 409);
      assert.equal(((await stale.json()) as { frame: DesignFrame }).frame.key, 'a');
      // A body that is not a JSON object is the caller's mistake on every design route that reads one.
      for (const [method, path] of [
        ['PATCH', `/api/designs/${mine.id}`],
        ['PATCH', `/api/designs/${mine.id}/frames`],
        ['POST', '/api/designs'],
      ] as const) {
        for (const body of ['null', '[]', '3', '"x"']) {
          const r = await fetch(`${base}${path}`, { method, headers: json, body });
          assert.equal(r.status, 400, `${method} ${path} ${body}`);
        }
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      cleanup();
    }
  });
});

describe('The web image route', () => {
  it('answers 422 for an image that cannot be had, 502 for a failure that may pass, 503 with Retry-After when busy', async () => {
    const { designs, cleanup } = setupDesigns();
    const d = designs.create('Mine', 't_mine');
    const { WebImageError } = await import('./design-render.ts');
    const { WebImageBusyError } = await import('./design-images.ts');
    const answers: Record<string, () => Promise<unknown>> = {
      'https://cdn.example/gone.png': async () => Promise.reject(new WebImageError('Not an image (404 text/html).', true)),
      'https://cdn.example/slow.png': async () => Promise.reject(new WebImageError('socket hang up', false)),
      'https://cdn.example/busy.png': async () => Promise.reject(new WebImageBusyError()),
      'https://cdn.example/other.png': async () => undefined,
      'https://cdn.example/ok.png': async () => ({ mime: 'image/png', data: PNG }),
    };
    const stub = {
      designs,
      canSee: () => true,
      designKit: () => defaultKit(),
      designOutsideImage: (_id: string, url: string) => answers[url]!(),
      subscribe: () => () => undefined,
      claimUnownedThreads: () => 0,
    } as unknown as Runtime;
    const token = 'test-token';
    const server = await startServer(stub, { port: 0, token });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const get = (url: string) => fetch(`${base}/api/designs/${d.id}/image?url=${encodeURIComponent(url)}`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal((await get('https://cdn.example/gone.png')).status, 422);
      assert.equal((await get('https://cdn.example/slow.png')).status, 502);
      const busy = await get('https://cdn.example/busy.png');
      assert.deepEqual([busy.status, busy.headers.get('retry-after')], [503, '2']);
      assert.equal((await get('https://cdn.example/other.png')).status, 404);
      const ok = await get('https://cdn.example/ok.png');
      assert.deepEqual([ok.status, ok.headers.get('content-type')], [200, 'image/png']);
    } finally {
      server.close();
      cleanup();
    }
  });
});

describe('Stamps after a restart', () => {
  it('stays above the newest stored stamp when the clock was set back', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'crew-designs-'));
    const store = new Store(':memory:');
    const deps = { broadcast: () => undefined, thread: (id: string) => ({ title: `Thread ${id}`, createdBy: null, people: [], left: [] }), kit: () => defaultKit().kit, dir: join(root, 'designs') };
    try {
      const first = new Designs(store.db, deps);
      const d = first.create('D', 't_1');
      first.putFrames(d.id, [frame('a')]);
      const before = first.get(d.id)!;
      // A restart with the clock an hour back.
      t.mock.method(Date, 'now', () => before.updatedAt - 3_600_000);
      const again = new Designs(store.db, deps);
      again.putFrames(d.id, [frame('b')]);
      const after = again.get(d.id)!;
      assert.ok(after.updatedAt > before.updatedAt);
      assert.ok(after.frames.find((f) => f.key === 'b')!.updatedAt > before.frames[0]!.updatedAt);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Second review', () => {
  it("refuses to take off a frame someone wrote since the owner's copy (409, with the frame)", () => {
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('D', 't_1');
      const a = designs.putFrames(d.id, [frame('a')]).design.frames[0]!;
      const copy = designs.duplicateFrame(d.id, 'a');
      const made = copy.design.frames.find((f) => f.key === copy.key)!;
      // A teammate edits the copy: undoing the duplicate with the stamp it was made with must not delete it.
      designs.ownerEdit(d.id, { frames: [{ key: copy.key, html: '<p>theirs</p>' }] });
      assert.throws(() => designs.ownerEdit(d.id, { frames: [{ key: copy.key, deleted: true, baseUpdatedAt: made.updatedAt }] }), (err: unknown) => err instanceof DesignConflictError && err.frame.html === '<p>theirs</p>');
      assert.ok(designs.frame(d.id, copy.key));
      // With the stamp as it stands it goes; without a stamp as before.
      designs.ownerEdit(d.id, { frames: [{ key: copy.key, deleted: true, baseUpdatedAt: designs.frame(d.id, copy.key)!.updatedAt }] });
      designs.ownerEdit(d.id, { frames: [{ key: 'a', deleted: true }] });
      assert.equal(designs.get(d.id)!.frames.length, 0);
      assert.ok(a);
    } finally {
      cleanup();
    }
  });

  it('keeps every place in one range: moved, put back, duplicated and placed', () => {
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('D', 't_1');
      designs.putFrames(d.id, [frame('a')]);
      const far = DESIGN_LIMITS.coord;
      // At the edge: allowed; past it: refused, for a move and a restore alike.
      designs.ownerEdit(d.id, { frames: [{ key: 'a', x: far }] });
      assert.throws(() => designs.ownerEdit(d.id, { frames: [{ key: 'a', x: far + 1 }] }), /from -2000000 to 2000000/);
      // A copy would land past the edge: refused, not made where Undo could never put it back.
      assert.throws(() => designs.duplicateFrame(d.id, 'a'), /no room left/);
      // Moved back in: the copy is made, taken off and put back (Undo) at the same place.
      designs.ownerEdit(d.id, { frames: [{ key: 'a', x: far - 5000 }] });
      const { key } = designs.duplicateFrame(d.id, 'a');
      const copy = designs.frame(d.id, key)!;
      designs.ownerEdit(d.id, { frames: [{ key, deleted: true }] });
      const { updatedBy: _b, updatedAt: _a, ...restore } = copy;
      designs.ownerEdit(d.id, { frames: [{ key, restore }] });
      assert.equal(designs.frame(d.id, key)!.x, copy.x);
      assert.throws(() => designs.ownerEdit(d.id, { frames: [{ key: 'b', restore: { ...restore, key: 'b', x: -far - 1 } }] }), /from -2000000/);
    } finally {
      cleanup();
    }
  });

  it("reads only a cover's frames from the database", () => {
    const { designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('D', 't_1');
      designs.putFrames(d.id, [frame('a'), frame('b'), frame('c')]);
      const db = (designs as unknown as { db: { prepare(sql: string): unknown } }).db;
      const prepare = db.prepare.bind(db);
      const asked: string[] = [];
      db.prepare = (sql: string) => (asked.push(sql), prepare(sql));
      try {
        assert.deepEqual(designs.get(d.id, { keys: ['c', 'a', 'nope'] })!.frames.map((f) => f.key), ['a', 'c']);
        assert.deepEqual(designs.get(d.id, { keys: [] })!.frames, []);
      } finally {
        db.prepare = prepare;
      }
      const frameReads = asked.filter((q) => /FROM design_frames/.test(q) && /SELECT \*/.test(q));
      assert.ok(frameReads.length && frameReads.every((q) => /key IN/.test(q)), frameReads.join('\n'));
    } finally {
      cleanup();
    }
  });

  it("never follows a link out of a design's folder, for a stored image or the folder itself", () => {
    const { root, designs, cleanup } = setupDesigns();
    try {
      const d = designs.create('D', 't_1');
      const { file } = designs.saveAsset(d.id, 'a.png', PNG);
      const outside = join(root, 'outside.png');
      writeFileSync(outside, PNG);
      symlinkSync(outside, join(root, 'designs', d.id, 'link-0123456789ab.png'));
      assert.ok(designs.assetFile(d.id, file));
      assert.equal(designs.assetFile(d.id, 'link-0123456789ab.png'), undefined);
      assert.throws(() => designs.putFrames(d.id, [frame('x', 'r', { html: '<img src="assets/link-0123456789ab.png">' })]), /not stored/);
      // The whole folder a link: nothing in it is served, nothing is written through it.
      const e = designs.create('E', 't_1');
      mkdirSync(join(root, 'elsewhere'));
      writeFileSync(join(root, 'elsewhere', 'b-0123456789ab.png'), PNG);
      symlinkSync(join(root, 'elsewhere'), join(root, 'designs', e.id));
      assert.equal(designs.assetFile(e.id, 'b-0123456789ab.png'), undefined);
      assert.throws(() => designs.saveAsset(e.id, 'c.png', PNG), /no folder/);
    } finally {
      cleanup();
    }
  });

  it("never reads a kit that leads out of the team's folder, and caps kit.css and kit.json", () => {
    const root = mkdtempSync(join(tmpdir(), 'crew-kit-links-'));
    try {
      const secret = join(root, 'secret');
      mkdirSync(secret);
      writeFileSync(join(secret, 'kit.css'), ':root{--color-secret:#123456}');
      writeFileSync(join(secret, 'kit.json'), '{"colors":[{"label":"Secret","value":"#654321"}]}');
      // kit.css a link to outside: the default kit, not the secret.
      const a = join(root, 'team-a');
      mkdirSync(join(a, 'design'), { recursive: true });
      symlinkSync(join(secret, 'kit.css'), join(a, 'design', 'kit.css'));
      assert.doesNotMatch(loadDesignKit(a).kit.css, /secret/);
      // design/ itself a link to outside.
      const b = join(root, 'team-b');
      mkdirSync(b);
      symlinkSync(secret, join(b, 'design'));
      assert.doesNotMatch(loadDesignKit(b).kit.css, /secret/);
      // kit.json a link to outside: left out, the toolbar comes from kit.css.
      const c = join(root, 'team-c');
      mkdirSync(join(c, 'design'), { recursive: true });
      writeFileSync(join(c, 'design', 'kit.css'), ':root{--color-ink:#111111}');
      symlinkSync(join(secret, 'kit.json'), join(c, 'design', 'kit.json'));
      assert.deepEqual(loadDesignKit(c).kit.colors.map((x) => x.label), ['Ink']);
      // Too large: left out with a warning.
      const big = join(root, 'team-d');
      mkdirSync(join(big, 'design'), { recursive: true });
      writeFileSync(join(big, 'design', 'kit.css'), `:root{--color-ink:#111111}/*${'x'.repeat(600_000)}*/`);
      const loaded = loadDesignKit(big);
      assert.equal(loaded.kit.css, '');
      assert.ok(loaded.warnings.some((w) => /larger than/.test(w)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('names every file a frame loads: any case, every srcset candidate, svg hrefs, posters and image-set()', () => {
    const html =
      '<img SrC=assets/a.png><img srcset="assets/b.png 1x, assets/c.png 2x"><svg><image href="assets/d.png"/><image xlink:href="assets/e.png"/></svg>' +
      '<video POSTER="assets/f.png"></video><div style="background-image:image-set(&quot;assets/g.png&quot; 1x, url(assets/h.png) 2x)"></div>' +
      '<!-- <img src="assets/no.png"> --><p>assets/no2.png</p><a href="https://x.example/?next=assets/no3.png">x</a>';
    assert.deepEqual(designRefs(html).sort(), ['assets/a.png', 'assets/b.png', 'assets/c.png', 'assets/d.png', 'assets/e.png', 'assets/f.png', 'assets/g.png', 'assets/h.png']);
    const out = resolveDesignRefs(html, (r) => `blob:x/${r.slice(7, 8)}`);
    assert.match(out, /SrC=blob:x\/a>/);
    assert.match(out, /srcset="blob:x\/b 1x, blob:x\/c 2x"/);
    assert.match(out, /image-set\(&quot;blob:x\/g&quot; 1x, url\(blob:x\/h\) 2x\)/);
    assert.match(out, /<!-- <img src="assets\/no.png"> -->/);
  });
});
