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

const TIMEOUT_MS = spec.timeoutSec * 1000;

let client: Promise<Client> | undefined;
/** Bumped when the server's tool list changes or the server restarts: older lists are stale. */
let generation = 0;
let listed: { generation: number; tools: Tool[] } | undefined;
/** Server processes that have not exited yet, killed when this proxy stops. */
const running = new Set<number>();

/** The connection's server, started on first use and again after it exited. */
function connect(deadline: number, signal: AbortSignal): Promise<Client> {
  if (client) return client;
  const c = new Client({ name: `crew-lazy-${spec.name}`, version: '0.1.0' });
  // The server changed its tools (one may no longer be read-only): list them again before trusting them.
  c.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    generation++;
  });
  const transport = new StdioClientTransport({ command: spec.command, args: spec.args, env: childEnv, stderr: 'inherit' });
  let pid: number | null = null;
  // Set before connect(), which chains it after its own handler: pending requests fail at once when the server exits.
  transport.onclose = () => {
    if (pid) running.delete(pid);
    if (client === current) {
      client = undefined;
      generation++;
    }
  };
  const current: Promise<Client> = c.connect(transport, { timeout: Math.max(1, deadline - Date.now()), signal }).then(() => c);
  // connect() spawns the process before its first await, so the pid is known now.
  pid = transport.pid;
  if (pid) running.add(pid);
  client = current;
  current.catch(() => {
    if (client === current) client = undefined;
    void transport.close();
  });
  return current;
}

/** Settles with `p`, or fails when the call's time is up or the agent cancels it. */
function within<T>(p: Promise<T>, deadline: number, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${spec.name} did not answer within ${spec.timeoutSec} s.`)), Math.max(0, deadline - Date.now()));
    const abort = () => reject(new Error('Cancelled.'));
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    p.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    });
  });
}

/** The allowed and reference tools, from a list fetched after the latest change. */
async function tools(deadline: number, signal: AbortSignal): Promise<Tool[]> {
  for (;;) {
    const gen = generation;
    if (listed?.generation === gen) return listed.tools;
    const c = await within(connect(deadline, signal), deadline, signal);
    const all: Tool[] = [];
    let cursor: string | undefined;
    do {
      signal.throwIfAborted();
      const page = await c.listTools(cursor ? { cursor } : {}, { timeout: Math.max(1, deadline - Date.now()), signal });
      all.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    // Trusted only if the list did not change (or the server restart) while it was on its way.
    if (gen === generation) {
      listed = { generation: gen, tools: all.filter((t) => ALLOW.has(t.name) || REFERENCE.has(t.name)) };
      return listed.tools;
    }
  }
}

/** The first sentence of a description, at most 200 characters. */
function purpose(description = ''): string {
  const line = description.replace(/\s+/g, ' ').trim();
  const first = /^(.+?[.!?])(\s|$)/.exec(line)?.[1] ?? line;
  return first.length > 200 ? first.slice(0, 199) + '…' : first;
}

const MAX_FIND_CHARS = 12_000;
const MAX_NOTE_CHARS = 240;

function trimNote(note: string): string {
  const clean = note.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_NOTE_CHARS ? clean.slice(0, MAX_NOTE_CHARS - 1) + '…' : clean;
}

function describe(t: Tool, withSchema: boolean, schemaHint?: string) {
  const note = REFERENCE.has(t.name) ? trimNote(spec.note) : '';
  return {
    tool: t.name,
    purpose: purpose(t.description),
    ...(withSchema ? { arguments: t.inputSchema } : {}),
    ...(schemaHint ? { schema: schemaHint } : {}),
    ...(note ? { note } : {}),
  };
}

/**
 * Format keyword-search matches without blowing past engine truncation limits.
 * Small matches keep every schema inline; large ones (like Meta Ads) include full schemas
 * for the top matches that fit within MAX_FIND_CHARS and a one-line summary for the rest.
 */
function formatSearchMatches(found: Tool[], findToolName: string): string {
  const full = found.map((t) => describe(t, true));
  const fullJson = JSON.stringify(full);
  if (fullJson.length <= MAX_FIND_CHARS) return fullJson;

  const result: ReturnType<typeof describe>[] = found.map((t) =>
    describe(t, false, `Call ${findToolName} with query "${t.name}" for its full argument schema.`),
  );
  // Even compact entries could exceed the budget if tool names or notes are unusually long: drop trailing matches.
  while (result.length > 1 && JSON.stringify(result).length > MAX_FIND_CHARS) result.pop();
  for (let i = 0; i < result.length; i++) {
    const prev = result[i];
    result[i] = full[i];
    if (JSON.stringify(result).length > MAX_FIND_CHARS) {
      result[i] = prev;
      break;
    }
  }
  return JSON.stringify(result);
}

/**
 * Tools whose name or description has the query's words, best first, at most 8. A name hit
 * counts more, and so does a rarer word.
 */
function search(all: Tool[], query: string): Tool[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  const docs = all.map((t) => ({ t, name: t.name.toLowerCase(), text: (t.description ?? '').toLowerCase() }));
  // Rarer words count more, but a word every tool has still counts.
  const rarity = (w: string) => 1 + Math.log((docs.length + 1) / (1 + docs.filter((d) => d.name.includes(w) || d.text.includes(w)).length));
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
      `Look up ${spec.name} tools: their purpose and argument schema. Describe what you need ("ad set spend last week") or give an exact tool name to guarantee its full argument schema. ` +
      `An empty query lists every tool by name. Run one with ${CALL}.`,
    inputSchema: { query: z.string().optional().default('').describe('Words for what you need, or an exact tool name. Empty: list all tools.') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ query }, extra) => {
    try {
      const all = await tools(Date.now() + TIMEOUT_MS, extra.signal);
      const q = (query ?? '').trim();
      if (!q) return text(JSON.stringify(all.map((t) => describe(t, false))));
      const exact = all.find((t) => t.name === q);
      if (exact) return text(JSON.stringify([describe(exact, true)]));
      const found = search(all, q);
      if (!found.length) {
        const preview = q.length > 120 ? q.slice(0, 119) + '…' : q;
        return text(`No ${spec.name} tool matches "${preview}". Try other words, or an empty query for the full list.`);
      }
      return text(formatSearchMatches(found, FIND));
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
  async ({ tool, arguments: args }, extra) => {
    try {
      // One time budget for the whole call, discovery included.
      const deadline = Date.now() + TIMEOUT_MS;
      if (REFERENCE.has(tool)) return fail(`${tool} cannot run here. ${spec.note}`);
      if (!ALLOW.has(tool)) return fail(`${tool} is not one of the ${spec.name} tools here. Look it up with ${FIND}.`);
      const t = (await tools(deadline, extra.signal)).find((x) => x.name === tool);
      if (!t) return fail(`The ${spec.name} server does not offer ${tool} now.`);
      if (t.annotations?.readOnlyHint !== true) return fail(`Refused: ${tool} changes something, and this connection only reads.`);
      const c = await within(connect(deadline, extra.signal), deadline, extra.signal);
      const left = deadline - Date.now();
      if (left <= 0) return fail(`${spec.name} did not answer within ${spec.timeoutSec} s.`);
      return (await c.callTool({ name: tool, arguments: args ?? {} }, undefined, { timeout: left, signal: extra.signal })) as CallToolResult;
    } catch (err) {
      return fail(String((err as Error)?.message ?? err));
    }
  },
);

// The CLI closed our stdin (or the session ended): stop the connection's server and exit.
let stopping = false;
const signalAll = (sig: NodeJS.Signals | 0) => {
  for (const pid of running) {
    try {
      process.kill(pid, sig);
    } catch {
      running.delete(pid); // Already gone.
    }
  }
};
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  // Kill rather than wait for a clean close: the server may still be starting, or half closed
  // after a failed start. SIGTERM, up to 2 s to exit, then SIGKILL.
  signalAll('SIGTERM');
  for (let waited = 0; running.size && waited < 2000; waited += 100) {
    await new Promise((r) => setTimeout(r, 100));
    signalAll(0);
  }
  signalAll('SIGKILL');
  process.exit(0);
}
server.server.onclose = () => void stop();
process.stdin.on('end', () => void stop());
await server.connect(new StdioServerTransport());
