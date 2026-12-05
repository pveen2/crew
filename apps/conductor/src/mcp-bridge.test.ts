// node --test: the crew MCP bridge (mcp-bridge.ts) never fails to start over two tools of one name:
// a specialist or team tool named like one of Crew's Create tools, or like each other.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const BRIDGE = join(dirname(fileURLToPath(import.meta.url)), 'mcp-bridge.ts');

/** Start the bridge, list its tools over stdio, and stop it. */
async function listTools(env: Record<string, string>): Promise<{ tools: Array<{ name: string; description?: string; annotations?: Record<string, boolean> }>; stderr: string }> {
  const child = spawn(process.execPath, [BRIDGE], {
    env: { ...process.env, CREW_URL: 'http://127.0.0.1:1', CREW_SESSION_ID: 's_1', CREW_THREAD_ID: 't_1', CREW_AGENT: 'lead', CREW_BRIDGE_TOKEN: 'x', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  const send = (msg: unknown) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const deadline = Date.now() + 15_000;
    for (;;) {
      const line = stdout.split('\n').find((l) => l.includes('"id":2'));
      if (line) return { tools: (JSON.parse(line) as { result: { tools: Array<{ name: string; description?: string }> } }).result.tools, stderr };
      if (child.exitCode !== null) throw new Error(`The bridge exited (${child.exitCode}): ${stderr}`);
      if (Date.now() > deadline) throw new Error(`No tool list from the bridge: ${stderr}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    child.kill();
  }
}

describe('crew bridge', () => {
  it('starts with a specialist and a team tool named like a Create tool, and lists every name once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-bridge-'));
    try {
      const tool = (description: string) => `export default { kind: 'tool', description: ${JSON.stringify(description)}, inputSchema: { shape: {} }, execute: async () => 'ok' };\n`;
      writeFileSync(join(dir, 'inspect_media.ts'), tool('team inspect'));
      // A team tool with a specialist's name: the specialist keeps it.
      writeFileSync(join(dir, 'ask_designer.ts'), tool('team ask'));
      const { tools, stderr } = await listTools({
        CREW_HAS_MEDIA: '1',
        CREW_TOOL_FILES: JSON.stringify([join(dir, 'inspect_media.ts'), join(dir, 'ask_designer.ts')]),
        CREW_SUBAGENTS: JSON.stringify([
          { tool: 'generate_image', name: 'generate-image', label: 'Image maker', description: 'Makes images' },
          { tool: 'ask_designer', name: 'ask-designer', label: 'Designer', description: 'Designs' },
        ]),
      });
      const names = tools.map((t) => t.name);
      assert.equal(new Set(names).size, names.length);
      assert.match(tools.find((t) => t.name === 'generate_image')?.description ?? '', /Image maker/);
      assert.equal(tools.find((t) => t.name === 'inspect_media')?.description, 'team inspect');
      assert.match(tools.find((t) => t.name === 'ask_designer')?.description ?? '', /Designer/);
      assert.ok(names.includes('derive_media'));
      assert.match(stderr, /two tools are named "ask_designer"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says get_design can write (saveTo overwrites pages in drafts/), unlike the design tools that only read", async () => {
    const { tools } = await listTools({ CREW_HAS_DESIGNS: '1' });
    const get = tools.find((t) => t.name === 'get_design')!;
    assert.equal(get.annotations?.readOnlyHint, false);
    assert.equal(get.annotations?.destructiveHint, true);
    assert.match(get.description ?? '', /saveTo overwrites/);
    assert.equal(tools.find((t) => t.name === 'list_designs')?.annotations?.readOnlyHint, true);
    // render_design writes PNGs to attachments/ and may fetch images from the web.
    const render = tools.find((t) => t.name === 'render_design')!;
    assert.equal(render.annotations?.readOnlyHint, false);
    assert.equal(render.annotations?.destructiveHint, false);
    assert.equal(render.annotations?.openWorldHint, true);
  });

  it('a cancelled MCP call drops its request to the conductor (which then stops what it was doing)', async () => {
    let closed: () => void = () => {};
    const requestClosed = new Promise<void>((resolve) => (closed = resolve));
    let received: () => void = () => {};
    const requestReceived = new Promise<void>((resolve) => (received = resolve));
    // A conductor that never answers: like a Create call waiting on the owner or the provider.
    const conductor = createServer((req, res) => {
      received();
      res.on('close', () => {
        if (!res.writableEnded) closed();
      });
    });
    await new Promise<void>((resolve) => conductor.listen(0, '127.0.0.1', resolve));
    const child = spawn(process.execPath, [BRIDGE], {
      env: {
        ...process.env,
        CREW_URL: `http://127.0.0.1:${(conductor.address() as AddressInfo).port}`,
        CREW_SESSION_ID: 's_1',
        CREW_THREAD_ID: 't_1',
        CREW_AGENT: 'lead',
        CREW_BRIDGE_TOKEN: 'x',
        CREW_HAS_MEDIA: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const send = (msg: unknown) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'A bottle' } } });
      const timeout = (what: string) => new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), 10_000));
      await Promise.race([requestReceived, timeout('the request')]);
      send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2, reason: 'stopped' } });
      await Promise.race([requestClosed, timeout('the request to close')]);
    } finally {
      child.kill();
      conductor.closeAllConnections();
      await new Promise<void>((resolve) => conductor.close(() => resolve()));
    }
  });
});
