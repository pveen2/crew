// node --test: the design tools agents use (design-tools.ts) against a real store: pages in drafts/
// to frames and back, local and attachments/ images stored with the design, writing only inside
// drafts/, the refusal to overwrite an owner's edit, designs of threads the owner cannot see, and
// what render_design does with the images (the renderer itself: design-render.test.ts).

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { designFrameDocument, designRefs, resolveDesignRefs, type DesignSummary } from '@crew/protocol';
import { defaultKit, loadDesignKit } from '@crew/sdk/design-kit';
import { DESIGN_TOOLS, designGuide, designToolClashes, frameToPage, pageMeta, pageToFrameHtml, runDesignTool, withoutScripts, type DesignToolDeps } from './design-tools.ts';
import { Store } from './db.ts';
import { Designs } from './designs.ts';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PNG2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);
const THREAD = 't_here';

function setupDesigns() {
  const root = mkdtempSync(join(tmpdir(), 'crew-design-tools-'));
  const store = new Store(':memory:');
  const designs = new Designs(store.db, {
    broadcast: () => undefined,
    thread: (id) => ({ title: `Thread ${id}`, createdBy: null, people: [], left: [] }),
    kit: () => defaultKit().kit,
    dir: join(root, 'designs'),
  });
  return { root, designs, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function setup(opts: { canReadDrafts?: boolean; render?: DesignToolDeps['render']; webAccess?: boolean } = {}) {
  const base = setupDesigns();
  const workdir = join(base.root, 'work');
  mkdirSync(join(workdir, 'drafts'), { recursive: true });
  const announced: Array<{ design: DesignSummary; frames: string[] }> = [];
  const saved = new Map<string, Buffer>();
  const deps: DesignToolDeps = {
    designs: base.designs,
    kit: () => defaultKit(),
    canSee: (threadId) => threadId !== 't_private',
    attachmentFile: (threadId, file) => (threadId === THREAD && file === 'photo.png' ? { mime: 'image/png', data: PNG2 } : undefined),
    saveAttachment: (_t, name, data) => {
      saved.set(name, data);
      return `attachments/${name}`;
    },
    render: opts.render ?? (async (jobs) => ({ shots: jobs.map(() => PNG), pages: jobs.map(() => ({ leftOut: [], failed: [] })) })),
    webAccess: opts.webAccess ?? true,
    announce: (design, frames) => announced.push({ design, frames }),
  };
  const ctx = { threadId: THREAD, workdir, canReadDrafts: opts.canReadDrafts ?? true };
  const run = async (tool: string, args: Record<string, unknown>) => {
    const out = await runDesignTool(deps, ctx, tool, args);
    return typeof out === 'string' ? { text: out, json: JSON.parse(out) } : { ...out, json: JSON.parse(out.text) };
  };
  return { ...base, workdir, announced, saved, run, deps };
}

describe('Pages to frames', () => {
  it('keeps styles and body, drops scripts, the kit link and Crew’s own size rule', () => {
    const page = frameToPage({ key: 'a', row: 'Story', title: 'A & B', width: 1080, height: 1920, html: '<style>.x{color:red}</style><p class="x">Hi</p>' });
    assert.deepEqual(pageMeta(page), { title: 'A & B', key: 'a', row: 'Story', width: 1080, height: 1920 });
    const withScript = page.replace('</body>', '<script>alert(1)</script></body>');
    assert.equal(pageToFrameHtml(withScript), '<style>.x{color:red}</style><p class="x">Hi</p>');
    assert.throws(() => pageToFrameHtml(page.replace('<link rel="stylesheet" href="kit/kit.css">', '<link rel="stylesheet" href="https://fonts.example.com/a.css">')), /put these styles in the page/);
    assert.equal(pageToFrameHtml('<p>fragment</p><script>x</script>'), '<p>fragment</p>');
  });

  it('a page body with a class and style: saved back on <body>, put again unchanged, drawn with them on <body>', () => {
    const page = '<!doctype html><html><head><style>body{padding:120px}body.theme-dark h1{color:#f2c14e}</style></head><body class="theme-dark" style="background:#13221b"><h1>Grown</h1></body></html>';
    const html = pageToFrameHtml(page);
    assert.equal(html, '<style>body{padding:120px}body.theme-dark h1{color:#f2c14e}</style>\n<div data-crew-body class="theme-dark" style="background:#13221b">\n<h1>Grown</h1>\n</div>');
    // get_design saveTo: the page's body has them again, so it looks right opened on its own.
    const saved = frameToPage({ key: 'landing', row: 'Landing', title: 'Landing', width: 1440, height: 2400, html });
    assert.match(saved, /<body class="theme-dark" style="background:#13221b">\n<style>body\{padding:120px\}/);
    assert.equal(pageToFrameHtml(saved), html);
    // Every place that draws the frame (render, artboard, export) puts them on <body>, where the page's rules match.
    assert.match(designFrameDocument({ width: 1440, height: 2400, html }, { css: '' }), /<body data-crew-body class="theme-dark" style="background:#13221b"><style>body\{padding:120px\}[^<]*<\/style>\n<h1>Grown<\/h1><\/body>/);
  });

  it('reads a body to its last </body>, and drops scripts the way a browser reads them', () => {
    // A stray </body> inside the frame does not cut it short.
    assert.equal(pageToFrameHtml('<!doctype html><html><head></head><body><p>a</p></body><p>b</p>\n</body></html>'), '<p>a</p></body><p>b</p>');
    // A script ends at its first </script, as in a browser; "<script" in a comment, an attribute or a <style> is text.
    assert.equal(withoutScripts('<p>a</p><script>var s = 1;</script ><p>b</p>'), '<p>a</p><p>b</p>');
    assert.equal(withoutScripts('<p title="<script>x</script>">t</p>'), '<p title="<script>x</script>">t</p>');
    assert.equal(withoutScripts('<!-- <script>x</script> --><style>/* <script> */ p{color:red}</style>'), '<!-- <script>x</script> --><style>/* <script> */ p{color:red}</style>');
    assert.equal(withoutScripts('<SCRIPT src="a.js"></SCRIPT><script\ntype="module">import "x"</script>ok</script>'), 'ok');
    assert.equal(withoutScripts('<p>a</p><script>never closed'), '<p>a</p>');
    assert.equal(withoutScripts('a < b, <3 and <!x>'), 'a < b, <3 and <!x>');
  });

  it('lists the team kit in the guide and lets a team tool of the same name win', () => {
    const guide = designGuide(defaultKit().kit);
    assert.match(guide, /var\(--type-48\)/);
    assert.match(guide, /var\(--color-accent\) #2f5bea/);
    assert.deepEqual(designToolClashes(['render_design', 'other']), ['render_design']);
    assert.equal(DESIGN_TOOLS.size, 6);
  });
});

describe('Design tools', () => {
  it('makes a design from a title, stores local and attachments/ images, and saves pages that round-trip', async () => {
    const s = setup();
    try {
      mkdirSync(join(s.workdir, 'drafts', 'ads', 'photos'), { recursive: true });
      writeFileSync(join(s.workdir, 'drafts', 'ads', 'photos', 'hero.png'), PNG);
      writeFileSync(
        join(s.workdir, 'drafts', 'ads', 'story.html'),
        `<!doctype html><html><head><title>Story one</title><link rel="stylesheet" href="../kit/kit.css"><style>.w{background:url('photos/hero.png')}</style></head>
<body><div class="w"><img src="photos/hero.png"><img src="../../attachments/photo.png"><img src="https://cdn.example.com/a.jpg"><img src="kit/logo.svg"></div><script>x()</script></body></html>`,
      );
      const put = await s.run('put_design_frames', { title: 'Spring', frames: [{ key: 'story', row: 'Story 1080×1920', width: 1080, height: 1920, file: 'drafts/ads/story.html' }] });
      assert.equal(put.json.made, true);
      const design = s.designs.get(put.json.design.id)!;
      const html = design.frames[0]!.html;
      assert.equal(design.frames[0]!.title, 'Story one');
      assert.doesNotMatch(html, /script|photos\/|attachments\//);
      assert.match(html, /https:\/\/cdn\.example\.com\/a\.jpg/);
      assert.match(html, /kit\/logo\.svg/);
      const refs = [...html.matchAll(/assets\/([\w.-]+)/g)].map((m) => m[1]);
      assert.equal(new Set(refs).size, 2);
      assert.equal(s.announced.length, 1);
      assert.deepEqual(s.announced[0]!.frames, ['story']);

      // Saved as pages, the same frame comes back unchanged (its images stay the design's own).
      const got = await s.run('get_design', { design: design.id, saveTo: 'drafts/spring' });
      assert.equal(got.json.frames[0].file, 'drafts/spring/story.html');
      for (const ref of new Set(refs)) assert.ok(existsSync(join(s.workdir, 'drafts', 'spring', 'assets', ref!)));
      assert.match(readFileSync(join(s.workdir, 'drafts', 'spring', 'kit', 'kit.css'), 'utf8'), /--type-48/);
      await s.run('put_design_frames', { design: design.id, frames: [{ file: 'drafts/spring/story.html' }] });
      const after = s.designs.get(design.id)!.frames[0]!;
      assert.equal(after.html, html);
      assert.deepEqual([after.row, after.width, after.height], ['Story 1080×1920', 1080, 1920]);
    } finally {
      s.cleanup();
    }
  });

  it('stores images named without quotes (src=photos/x.png), and knows the design\'s own that way', async () => {
    const s = setup();
    try {
      mkdirSync(join(s.workdir, 'drafts', 'p'), { recursive: true });
      writeFileSync(join(s.workdir, 'drafts', 'p', 'hero.png'), PNG);
      writeFileSync(join(s.workdir, 'drafts', 'p', 'a.html'), '<body><img src=hero.png alt=x><a href="https://example.com/?next=assets/none.png">l</a></body>');
      const put = await s.run('put_design_frames', { title: 'U', frames: [{ key: 'a', row: 'r', title: 't', width: 100, height: 100, file: 'drafts/p/a.html' }] });
      const html = s.designs.get(put.json.design.id)!.frames[0]!.html;
      assert.match(html, /^<img src=assets\/hero-[0-9a-f]+\.png alt=x>/);
      // A link that only contains assets/… is left alone.
      assert.match(html, /\?next=assets\/none\.png/);
      // Put back as it is: the unquoted name is the design's own image.
      writeFileSync(join(s.workdir, 'drafts', 'p', 'b.html'), `<body>${html}</body>`);
      await s.run('put_design_frames', { design: put.json.design.id, frames: [{ key: 'a', row: 'r', title: 't', width: 100, height: 100, file: 'drafts/p/b.html' }] });
      assert.equal(s.designs.get(put.json.design.id)!.frames[0]!.html, html);
      writeFileSync(join(s.workdir, 'drafts', 'p', 'c.html'), '<body><img src=nope.png></body>');
      await assert.rejects(s.run('put_design_frames', { design: put.json.design.id, frames: [{ key: 'a', row: 'r', title: 't', width: 100, height: 100, file: 'drafts/p/c.html' }] }), /Images not found: nope\.png/);
    } finally {
      s.cleanup();
    }
  });

  it('gives back an awkward frame unchanged through a saved page, an owner\'s toolbar style included', async () => {
    const s = setup();
    try {
      const d = s.designs.create('R', THREAD);
      const a = s.designs.saveAsset(d.id, 'a.png', PNG).ref;
      const b = s.designs.saveAsset(d.id, 'b.png', PNG2).ref;
      // What Chromium writes for an inline style the app's toolbar changed (url with &quot;), next to
      // entities, &amp; in links, srcset, url() in <style>, comments, CDATA-like text, an attribute
      // holding "<script>", and a stray </body>.
      const html = [
        `<style>.h{background:url('${b}') no-repeat} /* </body> <script> */</style>`,
        `<div class="h" style="background-image: url(&quot;${a}&quot;); color: rgb(47, 91, 234);">Fish &amp; chips &lt;b&gt; &#8217;</div>`,
        `<a href="https://example.com/?a=1&amp;b=2">link</a><img srcset="${a} 1x, ${b} 2x" src=${a} alt="">`,
        `<!-- a note </body> <script>x</script> --><p title="<script>">t</p><p><![CDATA[ x < y ]]></p></body><i>after</i>`,
      ].join('\n');
      s.designs.putFrames(d.id, [{ key: 'r', row: 'r', title: 'R', width: 300, height: 300, html }]);
      const stored = s.designs.get(d.id)!.frames[0]!.html;
      assert.equal(stored, html);
      await s.run('get_design', { design: d.id, saveTo: 'drafts/r' });
      for (const ref of [a, b]) assert.ok(existsSync(join(s.workdir, 'drafts', 'r', ref)), ref);
      await s.run('put_design_frames', { design: d.id, frames: [{ file: 'drafts/r/r.html' }] });
      const back = s.designs.get(d.id)!.frames[0]!.html;
      assert.equal(back, html);
      // The style the browser wrote still names the image, and it resolves.
      assert.ok(designRefs(back).includes(a));
      assert.match(resolveDesignRefs(back, (r) => (r === a ? 'blob:x' : undefined)), /url\(&quot;blob:x&quot;\)/);
    } finally {
      s.cleanup();
    }
  });

  it('reads a page with one tokenising pass: "<body>" in a CSS string, a body\'s own class and style, a title with "&quot;" in it', async () => {
    const s = setup();
    try {
      mkdirSync(join(s.workdir, 'drafts', 'q'), { recursive: true });
      writeFileSync(join(s.workdir, 'drafts', 'q', 'hero.png'), PNG);
      const page =
        `<!doctype html><html><head><title>Say &amp;quot;hi&amp;quot; &amp; go</title><style>.x::before{content:"<body>"}</style><!-- <body class="no"> --></head>` +
        `<body class="dark" style="background:#000;display:flex" onload="x()"><p class="x">Hi</p><img srcset="hero.png 2x"></body></html>`;
      writeFileSync(join(s.workdir, 'drafts', 'q', 'a.html'), page);
      assert.equal(pageMeta(page).title, 'Say &quot;hi&quot; & go');
      const put = await s.run('put_design_frames', { title: 'Q', frames: [{ key: 'a', row: 'r', width: 200, height: 200, file: 'drafts/q/a.html' }] });
      const design = s.designs.get(put.json.design.id)!;
      const f = design.frames[0]!;
      // The title as written, decoded once; the CSS with "<body>" in it kept whole; the body's class and style on a wrapper.
      assert.equal(f.title, 'Say &quot;hi&quot; & go');
      assert.match(f.html, /^<style>\.x::before\{content:"<body>"\}<\/style>\n<div data-crew-body class="dark" style="background:#000;display:flex">\n<p class="x">Hi<\/p>/);
      assert.doesNotMatch(f.html, /onload|class="no"/);
      // A srcset-only local image is stored with the design too.
      assert.match(f.html, /srcset="assets\/hero-[0-9a-f]{12}\.png 2x"/);
      // And round-trips: saved as a page and put again, nothing changes (title included).
      await s.run('get_design', { design: design.id, saveTo: 'drafts/q2' });
      const saved = readFileSync(join(s.workdir, 'drafts', 'q2', 'a.html'), 'utf8');
      assert.equal(pageMeta(saved).title, f.title);
      await s.run('put_design_frames', { design: design.id, frames: [{ file: 'drafts/q2/a.html' }] });
      const back = s.designs.get(design.id)!.frames[0]!;
      assert.equal(back.html, f.html);
      assert.equal(back.title, f.title);
    } finally {
      s.cleanup();
    }
  });

  it('stores local images wherever a browser would load one: SrC=, srcset candidates, svg hrefs, posters, image-set()', async () => {
    const s = setup();
    try {
      mkdirSync(join(s.workdir, 'drafts', 'm'), { recursive: true });
      for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) writeFileSync(join(s.workdir, 'drafts', 'm', `${n}.png`), PNG);
      const html =
        '<img SrC=a.png><img srcset="b.png 1x, c.png 2x"><svg><image xlink:href="d.png"/></svg><video poster="e.png"></video>' +
        '<div style="background:image-set(&quot;f.png&quot; 1x)"></div><a href="a.png">a link is not an image</a>';
      writeFileSync(join(s.workdir, 'drafts', 'm', 'p.html'), `<body>${html}</body>`);
      const put = await s.run('put_design_frames', { title: 'M', frames: [{ key: 'p', row: 'r', title: 't', width: 100, height: 100, file: 'drafts/m/p.html' }] });
      const out = s.designs.get(put.json.design.id)!.frames[0]!.html;
      assert.equal(designRefs(out).length, 6);
      assert.match(out, /<a href="a\.png">/);
    } finally {
      s.cleanup();
    }
  });

  it('refuses images that lead nowhere or outside, and leaves no empty design behind', async () => {
    const s = setup();
    try {
      writeFileSync(join(s.workdir, 'secret.png'), PNG);
      writeFileSync(join(s.workdir, 'drafts', 'p.html'), '<body><img src="../secret.png"></body>');
      await assert.rejects(s.run('put_design_frames', { title: 'X', frames: [{ key: 'a', row: 'r', title: 't', width: 100, height: 100, file: 'drafts/p.html' }] }), /Images not found: \.\.\/secret\.png/);
      assert.equal(s.designs.list().length, 0);
      await assert.rejects(s.run('put_design_frames', { title: 'X', frames: [{ key: 'a', row: 'r', title: 't', width: 100, height: 100, file: '../secret.png' }] }), /inside drafts/);
      writeFileSync(join(s.workdir, 'drafts', 'q.html'), '<body><img src="nope.png"></body>');
      await assert.rejects(s.run('put_design_frames', { title: 'X', frames: [{ key: 'a', row: 'r', title: 't', width: 100, height: 100, file: 'drafts/q.html' }] }), /Images not found/);
    } finally {
      s.cleanup();
    }
  });

  it('never writes through a link in drafts/', async () => {
    const s = setup();
    try {
      const d = s.designs.create('D', THREAD);
      s.designs.putFrames(d.id, [{ key: 'a', row: 'r', title: 't', width: 100, height: 100, html: '<p>a</p>' }]);
      const outside = join(s.root, 'outside');
      mkdirSync(outside);
      symlinkSync(outside, join(s.workdir, 'drafts', 'linked'));
      await assert.rejects(s.run('get_design', { design: d.id, saveTo: 'drafts/linked' }), /not a folder/);
      mkdirSync(join(s.workdir, 'drafts', 'ok'));
      writeFileSync(join(outside, 'target.txt'), 'keep');
      symlinkSync(join(outside, 'target.txt'), join(s.workdir, 'drafts', 'ok', 'a.html'));
      await assert.rejects(s.run('get_design', { design: d.id, saveTo: 'drafts/ok' }), /cannot be written|not a plain file/);
      assert.equal(readFileSync(join(outside, 'target.txt'), 'utf8'), 'keep');
      await assert.rejects(s.run('get_design', { design: d.id, saveTo: '../x' }), /inside drafts/);
    } finally {
      s.cleanup();
    }
  });

  it("asks for get_design before overwriting the owner's edit, and hides other people's designs", async () => {
    const s = setup({ canReadDrafts: false });
    try {
      const made = await s.run('create_design', { title: 'Ads' });
      const id = made.json.design.id as string;
      await s.run('put_design_frames', { design: id, frames: [{ key: 'a', row: 'r', title: 't', width: 100, height: 100, html: '<p>a</p>' }] });
      const f = s.designs.get(id)!.frames[0]!;
      s.designs.ownerEdit(id, { frames: [{ key: 'a', html: '<p>owner</p>', baseUpdatedAt: f.updatedAt }] });
      const again = { design: id, frames: [{ key: 'a', row: 'r', title: 't', width: 100, height: 100, html: '<p>b</p>' }] };
      await assert.rejects(s.run('put_design_frames', again), /get_design first/);
      const read = await s.run('get_design', { design: id });
      assert.equal(read.json.frames[0].updatedBy, 'owner');
      assert.equal(read.json.frames[0].html, '<p>owner</p>');
      await s.run('put_design_frames', again);
      await assert.rejects(s.run('get_design', { design: id, saveTo: 'drafts/x' }), /no drafts/);

      const other = s.designs.create('Theirs', 't_other');
      const secret = s.designs.create('Secret', 't_private');
      const list = await s.run('list_designs', {});
      assert.deepEqual(list.json.thisThread.map((d: { id: string }) => d.id), [id]);
      assert.deepEqual(list.json.otherThreads.map((d: { id: string }) => d.id), [other.id]);
      await assert.rejects(s.run('get_design', { design: secret.id }), /No design/);
      await assert.rejects(s.run('put_design_frames', { frames: again.frames }), new RegExp(id));
    } finally {
      s.cleanup();
    }
  });

  it('get_design keys: saves only those frames, and only they count as read', async () => {
    const s = setup();
    try {
      const id = (await s.run('create_design', { title: 'Ads' })).json.design.id as string;
      const frame = (key: string, html: string) => ({ key, row: 'r', title: key, width: 100, height: 100, html });
      await s.run('put_design_frames', { design: id, frames: [frame('a', '<p>a</p>'), frame('b', '<p>b</p>')] });
      for (const f of s.designs.get(id)!.frames) s.designs.ownerEdit(id, { frames: [{ key: f.key, html: `<p>owner ${f.key}</p>`, baseUpdatedAt: f.updatedAt }] });
      const got = await s.run('get_design', { design: id, saveTo: 'drafts/only-a', keys: ['a'] });
      assert.deepEqual(got.json.frames.map((f: { key: string }) => f.key), ['a']);
      assert.ok(existsSync(join(s.workdir, 'drafts/only-a/a.html')));
      assert.ok(!existsSync(join(s.workdir, 'drafts/only-a/b.html')));
      await s.run('put_design_frames', { design: id, frames: [frame('a', '<p>agent a</p>')] });
      await assert.rejects(s.run('put_design_frames', { design: id, frames: [frame('b', '<p>agent b</p>')] }), /get_design first/);
      const inline = await s.run('get_design', { design: id, keys: ['b'] });
      assert.deepEqual(inline.json.frames.map((f: { key: string; html: string }) => [f.key, f.html]), [['b', '<p>owner b</p>']]);
      await s.run('put_design_frames', { design: id, frames: [frame('b', '<p>agent b</p>')] });
      await assert.rejects(s.run('get_design', { design: id, keys: ['nope'] }), /No frame nope/);
    } finally {
      s.cleanup();
    }
  });

  it('get_design saveTo: a kit with stylesheets from elsewhere in the repository is saved whole beside the pages', async () => {
    const s = setup();
    const repo = join(s.root, 'repo');
    try {
      mkdirSync(join(repo, '.git'), { recursive: true });
      mkdirSync(join(repo, 'packages', 'brand', 'fonts'), { recursive: true });
      mkdirSync(join(repo, 'team', 'design'), { recursive: true });
      writeFileSync(join(repo, 'packages', 'brand', 'fonts', 'sans.woff2'), 'brand-font');
      writeFileSync(join(repo, 'packages', 'brand', 'type.css'), "@font-face{font-family:'Acme Sans';src:url(fonts/sans.woff2)}");
      writeFileSync(join(repo, 'team', 'design', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      writeFileSync(join(repo, 'team', 'design', 'kit.css'), '.logo{mask-image:url(logo.svg)}');
      writeFileSync(join(repo, 'team', 'design', 'kit.json'), JSON.stringify({ css: ['../../packages/brand/type.css'] }));
      s.deps.kit = () => loadDesignKit(join(repo, 'team'));
      const id = (await s.run('create_design', { title: 'Ads' })).json.design.id as string;
      await s.run('put_design_frames', { design: id, frames: [{ key: 'a', row: 'r', title: 'a', width: 100, height: 100, html: '<p class="logo">a</p><img src="kit/logo.svg">' }] });
      const got = await s.run('get_design', { design: id, saveTo: 'drafts/kit' });
      assert.equal(got.json.missing, undefined);
      const dir = join(s.workdir, 'drafts', 'kit');
      const css = readFileSync(join(dir, 'kit', 'kit.css'), 'utf8');
      const font = /url\("(src-[0-9a-f]{10}\/sans\.woff2)"\)/.exec(css)?.[1];
      assert.ok(font, css);
      // Every name in the saved stylesheet is a file beside it: the folder opens on its own.
      assert.equal(readFileSync(join(dir, 'kit', font!), 'utf8'), 'brand-font');
      assert.match(css, /url\("logo\.svg"\)/);
      assert.ok(existsSync(join(dir, 'kit', 'logo.svg')));
      assert.equal(pageToFrameHtml(readFileSync(join(dir, 'a.html'), 'utf8')), '<p class="logo">a</p><img src="kit/logo.svg">');
    } finally {
      s.cleanup();
    }
  });

  it('renders frames: a full PNG saved, a smaller look inline for big frames', async () => {
    const jobsSeen: Array<{ scale?: number; format?: string }> = [];
    const s = setup({
      render: async (jobs) => {
        jobsSeen.push(...jobs.map((j) => ({ scale: j.scale, format: j.format })));
        return { shots: jobs.map(() => PNG), pages: jobs.map(() => ({ leftOut: [], failed: [] })) };
      },
    });
    try {
      const d = s.designs.create('D', THREAD);
      s.designs.putFrames(d.id, [
        { key: 'small', row: 'r', title: 't', width: 400, height: 400, html: '<p>a</p>' },
        { key: 'page', row: 'web', title: 't', width: 1440, height: 6000, html: '<p>b</p>' },
      ]);
      const out = await s.run('render_design', { design: d.id });
      assert.equal(out.images?.length, 2);
      assert.equal(out.images?.[1]?.mimeType, 'image/jpeg');
      assert.equal(jobsSeen.length, 3);
      assert.ok(jobsSeen[2]!.scale! < 0.3);
      assert.equal(s.saved.size, 2);
      assert.match(out.json.frames[0].file, /^attachments\/design-small-[0-9a-f]{10}\.png$/);
      await assert.rejects(s.run('render_design', { design: d.id, keys: ['nope'] }), /No frame nope/);
    } finally {
      s.cleanup();
    }
  });

  it('tells an agent without web access which images from the web its render left out, and why; and which failed', async () => {
    const s = setup({
      webAccess: false,
      render: async (jobs) => ({
        shots: jobs.map(() => PNG),
        pages: jobs.map(() => ({ leftOut: ['https://cdn.example/a.png'], failed: [{ url: 'https://cdn.example/b.png', why: 'It did not come in time.' }] })),
      }),
    });
    try {
      const d = s.designs.create('D', THREAD);
      s.designs.putFrames(d.id, [{ key: 'a', row: 'r', title: 't', width: 400, height: 400, html: '<img src="https://cdn.example/a.png">' }]);
      const out = await s.run('render_design', { design: d.id });
      const web = out.json.frames[0].imagesFromTheWeb;
      assert.deepEqual(web.leftOut, ['https://cdn.example/a.png']);
      assert.match(web.why, /no web access/);
      assert.deepEqual(web.failed, [{ url: 'https://cdn.example/b.png', why: 'It did not come in time.' }]);
    } finally {
      s.cleanup();
    }
  });
});
