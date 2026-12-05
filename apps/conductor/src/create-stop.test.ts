// node --test: the owner's Stop (Runtime.stopSession) reaches a Create call an agent is making, even
// while the bridge's own call is still open: nothing is sent to the image provider after it.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

// Its own CREW_HOME and an image model: set before the conductor's modules read them.
const home = mkdtempSync(join(tmpdir(), 'crew-create-stop-'));
process.env.CREW_HOME = home;
process.env.OPENAI_API_KEY = 'test-key';
let fetches = 0;
globalThis.fetch = (async () => {
  fetches += 1;
  return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64') }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}) as typeof fetch;

const { Store } = await import('./db.ts');
const { Runtime } = await import('./runtime.ts');

after(() => rmSync(home, { recursive: true, force: true }));

const store = new Store(join(home, 'crew.db'));
const runtime = new Runtime(store);
const internals = runtime as unknown as {
  running: Map<string, unknown>;
  references: { resolveForGeneration: (...a: unknown[]) => Promise<unknown> };
  buildMcp: (crew: unknown, agent: unknown, session: unknown, canDelegate: boolean) => Record<string, { env: Record<string, string> }>;
};
after(() => store.db.close());

/** A thread with its lead's session. */
function thread(id: string, benched: string[] = []) {
  const now = Date.now();
  const sessionId = `s_${id}`;
  const workdir = join(home, 'sessions', sessionId);
  mkdirSync(workdir, { recursive: true });
  store.insertThread({ id, title: 'Shoot', status: 'idle', rootSessionId: sessionId, createdAt: now, updatedAt: now, archived: false, benched } as never);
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
  // The owner already allowed paid Create calls in this thread: nothing waits on an approval.
  store.allowTool(id, 'paid:lead:generate_image');
  return store.session(sessionId)!;
}

const lead = { name: 'lead', label: 'Lead', isLead: true, permissions: 'draft', tools: [], def: {}, connections: {} };
const imageMaker = { name: 'generate-image', label: 'Image maker', description: 'Makes images', isLead: false, permissions: 'draft', tools: [], def: {}, connections: {} };
const crew = { agents: { lead }, config: {} };

describe('Stop and Create', () => {
  it('Stop while product packshots load, with the bridge call still open: no provider request', async () => {
    thread('t_1');
    internals.running.set('s_t_1', { turnId: 'u_1', controller: new AbortController(), done: new Promise(() => {}), steer: null, crew });
    // The owner presses Stop while the packshots load.
    internals.references.resolveForGeneration = async () => {
      runtime.stopSession('s_t_1');
      return { modelImages: [], modelNames: [], productImages: [], productCards: [], productNames: [] };
    };
    const bridgeCall = new AbortController(); // the bridge has not noticed yet
    await assert.rejects(
      runtime.handleTool('s_t_1', 'generate_image', { prompt: 'Bottle on sand', products: ['gid://shopify/Product/1'] }, bridgeCall.signal),
      /stopped/,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetches, 0);
    assert.equal(runtime.media.list({ thread: 't_1' }).items.length, 0);
    internals.running.delete('s_t_1');
  });

  it('a Create call with no turn running (it ended, or was stopped) starts nothing', async () => {
    thread('t_2');
    await assert.rejects(runtime.handleTool('s_t_2', 'generate_image', { prompt: 'Late call' }, new AbortController().signal), /only run during a turn/);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetches, 0);
    assert.equal(runtime.media.list({ thread: 't_2' }).items.length, 0);
  });

  it('a specialist named like a Create tool turns Create off for the lead only while it is not benched', () => {
    const team = { agents: { lead, 'generate-image': imageMaker }, config: {} };
    const hasMedia = (id: string, benched: string[]) => internals.buildMcp(team, lead, thread(id, benched), true).crew!.env.CREW_HAS_MEDIA;
    assert.equal(hasMedia('t_3', []), '0');
    assert.equal(hasMedia('t_4', ['generate-image']), '1');
  });
});
