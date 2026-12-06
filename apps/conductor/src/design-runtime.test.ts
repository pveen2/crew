// node --test: the design tools as the runtime serves them: the bridge hears whether they are on and
// how to write a frame with the team's kit, a team tool of the same name turns them off, and an
// agent's call makes a design, writes frames, puts one card in the chat and tells the app.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { ServerMessage } from '@crew/protocol';

// Its own CREW_HOME and a team with a design kit: set before the conductor's modules read them.
const home = mkdtempSync(join(tmpdir(), 'crew-design-runtime-'));
const team = join(home, 'team');
mkdirSync(join(team, 'design'), { recursive: true });
writeFileSync(join(team, 'design', 'kit.css'), ':root{--color-clay:#c8553d;--type-72:72px;--font-display:"Acme Display",serif}');
process.env.CREW_HOME = home;
process.env.CREW_TEAM_DIR = team;

const { Store } = await import('./db.ts');
const { Runtime } = await import('./runtime.ts');
const { chromePath, WebImageError } = await import('./design-render.ts');
type WebImageError = InstanceType<typeof WebImageError>;

const hasChrome = () => {
  try {
    return Boolean(chromePath());
  } catch {
    return false;
  }
};

after(() => rmSync(home, { recursive: true, force: true }));

const store = new Store(join(home, 'crew.db'));
const runtime = new Runtime(store);
const internals = runtime as unknown as {
  running: Map<string, unknown>;
  buildMcp: (crew: unknown, agent: unknown, session: unknown, canDelegate: boolean) => Record<string, { env: Record<string, string> }>;
};
after(() => store.db.close());
const heard: ServerMessage[] = [];
runtime.subscribe((m) => heard.push(m));

function thread(id: string) {
  const now = Date.now();
  const sessionId = `s_${id}`;
  const workdir = join(home, 'sessions', sessionId);
  mkdirSync(join(workdir, 'drafts'), { recursive: true });
  store.insertThread({ id, title: 'Ads', status: 'idle', rootSessionId: sessionId, createdAt: now, updatedAt: now, archived: false, benched: [] } as never);
  store.insertSession({
    id: sessionId,
    threadId: id,
    role: 'lead',
    engine: 'claude',
    model: 'test',
    reasoning: null,
    status: 'running',
    engineSessionId: null,
    engineSessionStarted: false,
    parentSessionId: null,
    depth: 0,
    workdir,
    createdAt: now,
    updatedAt: now,
  } as never);
  return store.session(sessionId)!;
}

const lead = { name: 'lead', label: 'Lead', isLead: true, permissions: 'draft', tools: [], def: {}, connections: {} };
const crew = { agents: { lead }, config: {} };

describe('Design tools in the runtime', () => {
  it("tells the bridge they are on, with the team's kit in the guide; a team tool of the same name wins", () => {
    const env = internals.buildMcp(crew, lead, thread('t_1'), true).crew!.env;
    assert.equal(env.CREW_HAS_DESIGNS, '1');
    assert.match(env.CREW_DESIGN_GUIDE!, /var\(--color-clay\) #c8553d/);
    assert.match(env.CREW_DESIGN_GUIDE!, /Acme Display \(font-family: var\(--font-display\)\)/);
    const own = { ...lead, tools: [{ name: 'render_design', file: '/x/render_design.ts', description: '', env: [] }] };
    assert.equal(internals.buildMcp({ agents: { lead: own }, config: {} }, own, thread('t_2'), true).crew!.env.CREW_HAS_DESIGNS, '0');
  });

  it('an agent makes a design and writes frames: one card per call, and the app hears it', async () => {
    const s = thread('t_3');
    internals.running.set(s.id, { turnId: 'u_1', controller: new AbortController(), done: new Promise(() => {}), steer: null, crew });
    try {
      const signal = new AbortController().signal;
      const out = await runtime.handleTool(s.id, 'put_design_frames', { title: 'Spring', frames: [{ key: 'a', row: 'Story', title: 'A', width: 1080, height: 1920, html: '<h1>Hi</h1>' }] }, signal);
      const id = JSON.parse(typeof out === 'string' ? out : out.text).design.id as string;
      const cards = store.eventsOfThread('t_3').filter((e) => e.type === 'design');
      assert.equal(cards.length, 1);
      assert.deepEqual(cards[0]!.type === 'design' && [cards[0]!.designId, cards[0]!.frames], [id, ['a']]);
      const told = heard.filter((m) => m.kind === 'design');
      assert.ok(told.some((m) => m.kind === 'design' && m.design.id === id && m.frames?.includes('a')));
      assert.equal(runtime.designs.get(id)!.kit.colors[0]!.hex, '#c8553d');
    } finally {
      internals.running.delete(s.id);
    }
  });

  it('renders for an agent without web access with no image from the web fetched, and says which it left out', { skip: hasChrome() ? false : 'no Chrome installed' }, async () => {
    const s = thread('t_4');
    const offline = { ...lead, webAccess: false };
    internals.running.set(s.id, { turnId: 'u_2', controller: new AbortController(), done: new Promise(() => {}), steer: null, crew: { agents: { lead: offline }, config: {} } });
    try {
      const url = `https://cdn.example/offline-${Date.now()}.png`;
      const put = await runtime.handleTool(s.id, 'put_design_frames', { title: 'Off', frames: [{ key: 'a', row: 'r', title: 'A', width: 100, height: 100, html: `<img src="${url}">` }] }, new AbortController().signal);
      const id = JSON.parse(typeof put === 'string' ? put : put.text).design.id as string;
      const out = await runtime.handleTool(s.id, 'render_design', { design: id }, new AbortController().signal);
      const json = JSON.parse(typeof out === 'string' ? out : out.text);
      assert.deepEqual(json.frames[0].imagesFromTheWeb.leftOut, [url]);
      assert.match(json.frames[0].imagesFromTheWeb.why, /no web access/);
    } finally {
      internals.running.delete(s.id);
    }
  });

  it("fetches for an export only the images from the web a design draws, with the renderer's checks", async () => {
    const d = runtime.designs.create('Export', 't_1');
    runtime.designs.putFrames(d.id, [{ key: 'a', row: 'r', title: 'A', width: 100, height: 100, html: '<img src="https://127.0.0.1/inside.png"><a href="https://link.example/x.png">a link</a>' }]);
    assert.equal(await runtime.designOutsideImage(d.id, 'https://elsewhere.example/x.png'), undefined);
    assert.equal(await runtime.designOutsideImage(d.id, 'https://link.example/x.png'), undefined);
    await assert.rejects(runtime.designOutsideImage(d.id, 'https://127.0.0.1/inside.png'), (err: WebImageError) => err instanceof WebImageError && err.permanent && /not a public host/.test(err.message));
    // A frame naming another image: known at once (what a design draws is read again after each change).
    runtime.designs.putFrames(d.id, [{ key: 'b', row: 'r', title: 'B', width: 100, height: 100, html: '<img src="https://127.0.0.2/second.png">' }]);
    await assert.rejects(runtime.designOutsideImage(d.id, 'https://127.0.0.2/second.png'), /not a public host/);
    runtime.designs.deleteFrames(d.id, ['b']);
    assert.equal(await runtime.designOutsideImage(d.id, 'https://127.0.0.2/second.png'), undefined);
  });
});
