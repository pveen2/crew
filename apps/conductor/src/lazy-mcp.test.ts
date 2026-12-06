import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const LAZY_MCP = fileURLToPath(new URL('./lazy-mcp.ts', import.meta.url));

function textOf(res: Awaited<ReturnType<Client['callTool']>>): string {
  const content = (res as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  return content.map((c) => c.text ?? '').join('\n');
}

describe('lazy-mcp', () => {
  it('accepts empty/omitted query, caps large search responses, and returns full schema on exact lookup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-lazy-mcp-'));
    const childScript = join(dir, 'child-mcp.mjs');
    writeFileSync(
      childScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const bigProps = Object.fromEntries(
  Array.from({ length: 30 }, (_, i) => [
    'field_' + i,
    { type: 'string', description: 'Detailed description for reporting field ' + i + ' ' + 'x'.repeat(160) },
  ]),
);
const tools = Array.from({ length: 6 }, (_, i) => ({
  name: 'ads_report_tool_' + i,
  description: 'Fetch campaign ads performance report variant ' + i + '.',
  inputSchema: { type: 'object', properties: bigProps, required: ['field_0'] },
  annotations: { readOnlyHint: true },
}));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'dummy', version: '1.0.0' } } });
  } else if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools } });
  } else {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Unsupported' } });
  }
});
`,
    );

    const spec = {
      name: 'demo',
      command: process.execPath,
      args: [childScript],
      allow: Array.from({ length: 4 }, (_, i) => `ads_report_tool_${i}`),
      reference: ['ads_report_tool_4', 'ads_report_tool_5'],
      note: 'Very long connection note '.repeat(120),
      timeoutSec: 15,
    };

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [LAZY_MCP],
      env: { ...process.env, CREW_LAZY: JSON.stringify(spec) },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test', version: '1.0.0' });

    try {
      await client.connect(transport);

      // Missing query defaults to "" and lists all tools without error.
      const listed = await client.callTool({ name: 'demo_find', arguments: {} });
      assert.notEqual(listed.isError, true);
      const listJson = JSON.parse(textOf(listed)) as Array<{ tool: string; arguments?: unknown }>;
      assert.equal(listJson.length, 6);
      assert.equal(listJson[0].arguments, undefined);

      // Keyword search matching 6 huge schemas stays <= 12,000 chars and includes lookup hints for omitted schemas.
      const searched = await client.callTool({ name: 'demo_find', arguments: { query: 'campaign ads report' } });
      assert.notEqual(searched.isError, true);
      const searchText = textOf(searched);
      assert.ok(searchText.length <= 12_000, `expected <= 12000 chars, got ${searchText.length}`);
      const searchJson = JSON.parse(searchText) as Array<{ tool: string; arguments?: unknown; schema?: string }>;
      assert.equal(searchJson.length, 6);
      assert.ok(searchJson[0].arguments, 'top match should keep its full schema when it fits');
      assert.ok(searchJson.some((t) => !t.arguments && t.schema?.includes('demo_find')), 'overflow matches should have schema lookup hint');

      // Exact lookup always returns the full schema for that tool.
      const exact = await client.callTool({ name: 'demo_find', arguments: { query: 'ads_report_tool_5' } });
      assert.notEqual(exact.isError, true);
      const exactJson = JSON.parse(textOf(exact)) as Array<{ tool: string; note?: string; arguments?: { properties?: Record<string, unknown> } }>;
      assert.equal(exactJson.length, 1);
      assert.equal(exactJson[0].tool, 'ads_report_tool_5');
      assert.ok(exactJson[0].arguments?.properties?.field_0);
      assert.ok((exactJson[0].note?.length ?? 0) <= 240, 'reference note should be bounded');

      // Huge unmatched query is truncated in the no-match message.
      const unmatched = await client.callTool({ name: 'demo_find', arguments: { query: 'zzznomatch'.repeat(2000) } });
      assert.notEqual(unmatched.isError, true);
      assert.ok(textOf(unmatched).length < 300, 'unmatched response should stay short');
    } finally {
      await transport.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
