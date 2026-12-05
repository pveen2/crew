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

describe('Stop and Create', () => {
  it('Stop while product packshots load, with the bridge call still open: no provider request', async () => {
    const store = new Store(join(home, 'crew.db'));
    const runtime = new Runtime(store);
    const now = Date.now();
    const workdir = join(home, 'sessions', 's_lead');
    mkdirSync(workdir, { recursive: true });
    store.insertThread({ id: 't_1', title: 'Shoot', status: 'idle', rootSessionId: 's_lead', createdAt: now, updatedAt: now, archived: false, benched: [] } as never);
    store.insertSession({
      id: 's_lead',
      threadId: 't_1',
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
    store.allowTool('t_1', 'paid:lead:generate_image');
    const lead = { name: 'lead', label: 'Lead', isLead: true, permissions: 'draft', tools: [], def: {} };
    const crew = { agents: { lead }, config: {} };
    const internals = runtime as unknown as {
      running: Map<string, unknown>;
      references: { resolveForGeneration: (...a: unknown[]) => Promise<unknown> };
    };
    internals.running.set('s_lead', { turnId: 'u_1', controller: new AbortController(), done: new Promise(() => {}), steer: null, crew });
    // The owner presses Stop while the packshots load.
    internals.references.resolveForGeneration = async () => {
      runtime.stopSession('s_lead');
      return { modelImages: [], modelNames: [], productImages: [], productCards: [], productNames: [] };
    };
    const bridgeCall = new AbortController(); // the bridge has not noticed yet
    await assert.rejects(
      runtime.handleTool('s_lead', 'generate_image', { prompt: 'Bottle on sand', products: ['gid://shopify/Product/1'] }, bridgeCall.signal),
      /stopped/,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetches, 0);
    assert.equal(runtime.media.list({ thread: 't_1' }).items.length, 0);
    store.db.close();
  });
});
