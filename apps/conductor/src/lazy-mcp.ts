// A lazy connection (defineConnection({ lazy: ... })). Instead of every tool
// schema the agent gets two small tools, the same on every engine:
//
//   <name>_find(query)              matching tools: name, one-line purpose, argument schema
//   <name>_call(tool, arguments)    run one of the connection's allowed tools
//
// This process is the MCP server the CLI starts. It starts the connection's own
// server as a child and forwards to it. Only tools in tools.allow can be called,
// and only those the server marks read-only: connections run with approve
// 'read-only' (engines/types.ts), applied here so it holds on every engine.
// Reference tools (lazy.reference) show up in find with a note, never in call,
// even when tools.allow lists them too.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ToolListChangedNotificationSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export interface LazySpec {
  name: string;
  command: string;
  args: string[];
  allow: string[];
  reference: string[];
  note: string;
  /** The connection's toolTimeoutSec, for each call to its server. */
  timeoutSec: number;
}

if (!process.env.CREW_LAZY) throw new Error('lazy connection: CREW_LAZY is not set');
const spec = JSON.parse(process.env.CREW_LAZY) as LazySpec;
const REFERENCE = new Set(spec.reference);
const ALLOW = new Set(spec.allow.filter((t) => !REFERENCE.has(t)));

// The child gets this process's environment (the connection's env and secrets), minus our own spec.
const childEnv: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'CREW_LAZY') childEnv[k] = v;

let client: Promise<Client> | undefined;
let listed: Promise<Tool[]> | undefined;
/** The connection's server, started on first use and again after it exited. */
function connect(): Promise<Client> {
  if (client) return client;
  const current: Promise<Client> = (async () => {
    const c = new Client({ name: `crew-lazy-${spec.name}`, version: '0.1.0' });
    // The server changed its tools (one may no longer be read-only): list them again before the next find or call.
    c.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      listed = undefined;
    });
    c.onclose = () => {
      if (client === current) {
        client = undefined;
        listed = undefined;
      }
    };
    await c.connect(new StdioClientTransport({ command: spec.command, args: spec.args, env: childEnv, stderr: 'inherit' }));
    return c;
  })();
  client = current;
  current.catch(() => {
    if (client === current) client = undefined;
  });
  return current;
}

function tools(): Promise<Tool[]> {
  listed ??= (async () => {
    const c = await connect();
    const all: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await c.listTools(cursor ? { cursor } : {});
      all.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return all.filter((t) => ALLOW.has(t.name) || REFERENCE.has(t.name));
  })().catch((err) => {
    listed = undefined;
    throw err;
  });
  return listed;
}

/** The first sentence of a description, at most 200 characters. */
function purpose(description = ''): string {
  const line = description.replace(/\s+/g, ' ').trim();
  const first = /^(.+?[.!?])(\s|$)/.exec(line)?.[1] ?? line;
  return first.length > 200 ? first.slice(0, 199) + '…' : first;
}

function describe(t: Tool, withSchema: boolean) {
  return {
    tool: t.name,
    purpose: purpose(t.description),
    ...(withSchema ? { arguments: t.inputSchema } : {}),
    ...(REFERENCE.has(t.name) ? { note: spec.note } : {}),
  };
}

/**
 * Tools whose name or description has the query's words, best first, at most 8. A name hit
 * counts more, and a word most tools have (like "ads") counts little.
 */
function search(all: Tool[], query: string): Tool[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  const docs = all.map((t) => ({ t, name: t.name.toLowerCase(), text: (t.description ?? '').toLowerCase() }));
  const rarity = (w: string) => Math.log((docs.length + 1) / (1 + docs.filter((d) => d.name.includes(w) || d.text.includes(w)).length));
  const weights = words.map((w) => [w, rarity(w)] as const);
  return docs
    .map((d) => ({ t: d.t, score: weights.reduce((n, [w, r]) => n + (d.name.includes(w) ? 3 : d.text.includes(w) ? 1 : 0) * r, 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((x) => x.t);
}

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const fail = (msg: string) => ({ isError: true, content: [{ type: 'text' as const, text: msg }] });

const server = new McpServer({ name: spec.name, version: '0.1.0' });
const FIND = `${spec.name}_find`;
const CALL = `${spec.name}_call`;

server.registerTool(
  FIND,
  {
    description:
      `Look up ${spec.name} tools: their purpose and argument schema. Describe what you need ("ad set spend last week") or give a tool name. ` +
      `An empty query lists every tool by name. Run one with ${CALL}.`,
    inputSchema: { query: z.string().describe('Words for what you need, or a tool name. Empty: list all tools.') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ query }) => {
    try {
      const all = await tools();
      const q = query.trim();
      if (!q) return text(JSON.stringify(all.map((t) => describe(t, false))));
      const exact = all.find((t) => t.name === q);
      const found = exact ? [exact] : search(all, q);
      if (!found.length) return text(`No ${spec.name} tool matches "${q}". Try other words, or an empty query for the full list.`);
      return text(JSON.stringify(found.map((t) => describe(t, true))));
    } catch (err) {
      return fail(String((err as Error)?.message ?? err));
    }
  },
);

server.registerTool(
  CALL,
  {
    description: `Run one ${spec.name} tool with its arguments. Look up its name and arguments with ${FIND} first.`,
    inputSchema: {
      tool: z.string().min(1).describe(`A tool name from ${FIND}.`),
      arguments: z.record(z.string(), z.unknown()).optional().describe('The arguments, as in its schema.'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ tool, arguments: args }) => {
    try {
      if (REFERENCE.has(tool)) return fail(`${tool} cannot run here. ${spec.note}`);
      if (!ALLOW.has(tool)) return fail(`${tool} is not one of the ${spec.name} tools here. Look it up with ${FIND}.`);
      const t = (await tools()).find((x) => x.name === tool);
      if (!t) return fail(`The ${spec.name} server does not offer ${tool} now.`);
      if (t.annotations?.readOnlyHint !== true) return fail(`Refused: ${tool} changes something, and this connection only reads.`);
      const options = { timeout: spec.timeoutSec * 1000 };
      return (await (await connect()).callTool({ name: tool, arguments: args ?? {} }, undefined, options)) as CallToolResult;
    } catch (err) {
      return fail(String((err as Error)?.message ?? err));
    }
  },
);

// The CLI closed our stdin (or the session ended): stop the connection's server and exit.
let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await client?.then((c) => c.close()).catch(() => {});
  process.exit(0);
}
server.server.onclose = () => void stop();
process.stdin.on('end', () => void stop());
await server.connect(new StdioServerTransport());
