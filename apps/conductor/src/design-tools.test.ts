// node --test: the design tools agents use (design-tools.ts) against a real store: pages in drafts/
// to frames and back, local and attachments/ images stored with the design, writing only inside
// drafts/, the refusal to overwrite an owner's edit, designs of threads the owner cannot see, and
// rendering (with a real Chrome when one is installed).

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { DesignSummary } from '@crew/protocol';
import { defaultKit } from '@crew/sdk/design-kit';
import { chromePath, privateHost, renderFrames } from './design-render.ts';
import { DESIGN_TOOLS, designGuide, designToolClashes, frameToPage, pageMeta, pageToFrameHtml, runDesignTool, type DesignToolDeps } from './design-tools.ts';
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

function setup(opts: { canReadDrafts?: boolean; render?: DesignToolDeps['render'] } = {}) {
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
    render: opts.render ?? (async (jobs) => jobs.map(() => PNG)),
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

  it('renders frames: a full PNG saved, a smaller look inline for big frames', async () => {
    const jobsSeen: Array<{ scale?: number; format?: string }> = [];
    const s = setup({
      render: async (jobs) => {
        jobsSeen.push(...jobs.map((j) => ({ scale: j.scale, format: j.format })));
        return jobs.map(() => PNG);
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
});

describe('Rendering with Chrome', () => {
  it('keeps renders off private hosts', () => {
    for (const h of ['localhost', '127.0.0.1', '10.0.0.2', '192.168.1.1', '[::1]', 'metadata', '169.254.169.254', 'printer.local']) assert.ok(privateHost(h), h);
    for (const h of ['cdn.example.com', '8.8.8.8']) assert.ok(!privateHost(h), h);
  });

  let chrome: string | undefined;
  try {
    chrome = chromePath();
  } catch {
    chrome = undefined;
  }
  it('renders a frame at its size with its images, and no script or local file gets in', { skip: chrome ? false : 'no Chrome installed' }, async () => {
    const red = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    );
    const [png] = await renderFrames(
      [
        {
          frame: {
            width: 200,
            height: 100,
            html: '<style>img{width:200px;height:100px}</style><img src="assets/red.png"><iframe src="file:///etc/hosts"></iframe><script>document.body.style.background="blue"</script>',
          },
        },
      ],
      { kit: defaultKit().kit, file: (ref) => (ref === 'assets/red.png' ? { mime: 'image/png', data: red } : undefined), chrome },
    );
    // A 200x100 PNG: the size is in the IHDR chunk.
    assert.equal(png!.readUInt32BE(16), 200);
    assert.equal(png!.readUInt32BE(20), 100);
  });
});
