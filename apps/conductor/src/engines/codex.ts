// Codex adapter, over the app server (JSON-RPC on stdio):
//   codex app-server -c <config>...
//   → initialize, thread/start (or thread/resume <thread id>), turn/start
// The process lives for one turn. While the turn runs, owner messages go in
// with turn/steer; Codex reports a userMessage item with our clientId once the
// agent has read one. The turn ends on turn/completed.
// Crew's own config folder via CODEX_HOME. The app server is marked
// experimental in the CLI, so a Codex update can change this protocol.

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { paths, sharedEngineHome } from '../config.ts';
import { agentBaseEnv, runJsonl, truncate, type StdinHandle } from './process.ts';
import type { EngineAdapter, EngineEvent, EngineResult, EngineRunOptions } from './types.ts';

/** A TOML value. JSON strings and arrays of strings are valid TOML. */
function toml(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') {
    return `{ ${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)} = ${toml(v)}`).join(', ')} }`;
  }
  throw new Error(`Cannot write ${typeof value} as TOML`);
}

function mcpResultText(item: Record<string, unknown>): { text: string; isError: boolean } {
  const error = item.error as { message?: string } | null | undefined;
  if (error) return { text: error.message ?? JSON.stringify(error), isError: true };
  const result = item.result as { content?: Array<{ type?: string; text?: string }> } | null | undefined;
  const text = (result?.content ?? []).map((c) => (c.type === 'text' ? (c.text ?? '') : `[${c.type}]`)).join('\n');
  return { text, isError: item.status === 'failed' };
}

type UserInput = { type: 'text'; text: string; text_elements: [] } | { type: 'localImage'; path: string };

/** Only images go as native localImage inputs; PDFs and videos are named in the prompt and read from attachments/. */
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp)$/i;
export function inputOf(text: string, images: string[] = []): UserInput[] {
  return [{ type: 'text', text, text_elements: [] }, ...images.filter((path) => IMAGE_PATH.test(path)).map((path) => ({ type: 'localImage' as const, path }))];
}

/**
 * The sandbox as a Codex permission profile, every part set here: read everything but the paths
 * no agent may read or write ("deny", as the other engines refuse them), write nothing but a
 * draft agent's drafts/ (not /tmp or $TMPDIR, as on Claude Code and Grok), network off. A folder
 * of the agent's own inside a denied one (the code reviewer's snapshot under run/) stays
 * readable: the more specific entry wins.
 */
function profile(opts: Pick<EngineRunOptions, 'permissions' | 'denyPaths' | 'workdir' | 'scratchDir'>): Record<string, unknown> {
  // Real paths: on Linux, bubblewrap mounts over each denied path and cannot follow a symlink in it
  // (a server's team folder under team-snapshots/current: "bwrap: Can't mkdir parents … Read-only file system").
  // And no denied path inside another: bubblewrap masks the outer one first and then cannot create
  // the inner mount point in it (team-snapshots and team-snapshots/<sha>/crew).
  const all = [...new Set(opts.denyPaths.map(real))];
  const deny = all.filter((p) => !all.some((q) => q !== p && p.startsWith(`${q}/`)));
  const workdir = real(opts.workdir);
  const filesystem: Record<string, string> = Object.fromEntries(deny.map((p) => [p, 'deny']));
  if (deny.some((p) => workdir === p || workdir.startsWith(`${p}/`))) filesystem[workdir] = 'read';
  if (opts.permissions === 'draft') filesystem[join(workdir, 'drafts')] = 'write';
  if (opts.scratchDir) filesystem[real(opts.scratchDir)] = 'write';
  return { extends: ':read-only', filesystem, network: { enabled: false } };
}

/** The path with every symlink resolved; as given when it does not exist. */
function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Permission profiles with "deny" are recent (checked with codex-cli 0.172.0). Asked once per
 * conductor: the installed Codex validates a profile like Crew's, with Crew's environment.
 * An older Codex runs with sandbox_mode as before, without the denied paths.
 */
let profilesSupported: Promise<{ ok: boolean; version: string }> | null = null;
function probeProfiles(): Promise<{ ok: boolean; version: string }> {
  profilesSupported ??= new Promise((resolve) => {
    const env = codexEnv();
    const probe = profile({ permissions: 'read-only', denyPaths: [paths.run], workdir: paths.run + '/probe' });
    const args = ['app-server', '--print-startup-config', '-c', 'default_permissions="crew_probe"', '-c', `permissions.crew_probe=${toml(probe)}`];
    execFile('codex', args, { env, timeout: 30_000 }, (err) => {
      if (!err) return resolve({ ok: true, version: '' });
      execFile('codex', ['--version'], { env, timeout: 10_000 }, (_e, out) => {
        const version = String(out ?? '').trim() || 'This Codex';
        console.warn(
          `[crew] ${version} does not take a permission profile with "deny" ` +
            '(codex-cli 0.172.0 does): Codex agents run without the denied paths. Update Codex to enforce them.',
        );
        resolve({ ok: false, version });
      });
    });
  });
  return profilesSupported;
}

/**
 * Null when the installed Codex enforces Crew's denied paths; otherwise why not, for the owner.
 * A lead picked on Codex is refused then (one whose agent.ts says codex runs as before).
 */
export async function codexDenyPathsProblem(): Promise<string | null> {
  const { ok, version } = await probeProfiles();
  return ok ? null : `${version} can't enforce Crew's denied paths; update Codex or pick another model.`;
}

/** Crew's own Codex sign-in folder, and an empty HOME (Codex reads ~/.agents/skills whatever CODEX_HOME says). */
function codexEnv(): Record<string, string> {
  const env = agentBaseEnv();
  if (!sharedEngineHome) {
    env.CODEX_HOME = paths.engines.codex;
    env.HOME = paths.engines.codexHome;
  }
  return env;
}

interface RpcError {
  code?: number;
  message?: string;
}

export const codex: EngineAdapter = {
  engine: 'codex',

  loginCommand() {
    return { command: 'codex', args: ['login'], env: { CODEX_HOME: paths.engines.codex } };
  },

  async run(opts: EngineRunOptions): Promise<EngineResult> {
    const started = Date.now();
    const env = codexEnv();

    const cfg: Array<[string, unknown]> = [];
    if (opts.permissions === 'draft') mkdirSync(join(opts.workdir, 'drafts'), { recursive: true });
    if ((await probeProfiles()).ok) {
      // A profile instead of sandbox_mode (the two do not mix), which Codex's sandbox (Seatbelt on
      // macOS, Landlock on Linux) enforces on every command. The name is the session's: Codex keeps
      // it with the thread and needs it again to resume. Not a name a config.toml would have (Codex
      // merges a profile with a same-named one there, which could open a denied path).
      const name = `crew_${createHash('sha256').update(opts.runDir).digest('hex').slice(0, 12)}`;
      cfg.push(['default_permissions', name], [`permissions.${name}`, profile(opts)]);
    } else {
      cfg.push(['sandbox_mode', opts.permissions === 'draft' ? 'workspace-write' : 'read-only']);
      if (opts.permissions === 'draft') {
        cfg.push(['sandbox_workspace_write.exclude_tmpdir_env_var', true], ['sandbox_workspace_write.exclude_slash_tmp', true]);
      }
    }
    cfg.push(
      ['approval_policy', 'never'],
      // Shell commands get only the core variables (PATH, HOME, …), never anything else.
      ['shell_environment_policy.inherit', 'core'],
    );
    if (opts.scratchDir) {
      // Codex's own HOME sits in a denied folder, so a tool that keeps config there cannot start
      // (shopify theme check: "Failed to access local storage"). The shell gets this folder instead.
      const scratch = real(opts.scratchDir);
      cfg.push(['shell_environment_policy.set', { HOME: scratch, TMPDIR: scratch }]);
    }
    if (!opts.webAccess) cfg.push(['web_search', 'disabled']);
    // Codex's own sub-agents are on by default (multi_agent, codex-cli 0.172): always off, both
    // versions (engineSubagents is Claude Code only).
    cfg.push(['features.multi_agent', false], ['features.multi_agent_v2', false]);
    if (opts.reasoning) cfg.push(['model_reasoning_effort', opts.reasoning]);
    for (const [name, s] of Object.entries(opts.mcpServers)) {
      Object.assign(env, s.secretEnv);
      const key = `mcp_servers.${name}`;
      cfg.push([`${key}.command`, s.command], [`${key}.args`, s.args], [`${key}.env`, s.env]);
      if (Object.keys(s.secretEnv).length) cfg.push([`${key}.env_vars`, Object.keys(s.secretEnv)]);
      cfg.push([`${key}.tool_timeout_sec`, s.toolTimeoutSec], [`${key}.startup_timeout_sec`, 30]);
      if (s.allowTools) cfg.push([`${key}.enabled_tools`, s.allowTools]);
      // With approval_policy=never Codex refuses any tool that needs its approval, so every tool
      // Crew lets through runs, as on the other engines. Crew itself asks the owner for changes.
      cfg.push([`${key}.default_tools_approval_mode`, 'approve']);
    }

    const args = ['app-server'];
    for (const [k, v] of cfg) args.push('-c', `${k}=${toml(v)}`);

    let engineSessionId: string | null = opts.resumeId;
    let lastText = '';
    // The message item the draft text belongs to.
    let draftItem: unknown = null;
    let failure: string | undefined;
    let lastError: string | undefined;
    let completed = false;
    let resumeFailed = false;
    const emit = (e: EngineEvent) => opts.onEvent(e);

    // JSON-RPC over stdin/stdout.
    let io: StdinHandle | null = null;
    let nextId = 0;
    const calls = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: RpcError) => void }>();
    const request = (method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = ++nextId;
        calls.set(id, { resolve, reject });
        if (!io?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }))) {
          calls.delete(id);
          reject({ message: 'Codex is not running' });
        }
      });
    const notify = (method: string, params: unknown) => io?.write(JSON.stringify({ jsonrpc: '2.0', method, params }));
    const finish = () => io?.end();

    // Owner messages steered into the turn that the agent has not read yet, by clientUserMessageId.
    const unread = new Map<string, { resolve: () => void; reject: (err: Error) => void }>();
    let threadId: string | null = null;
    let activeTurnId: string | null = null;
    const closeSteer = () => {
      if (activeTurnId === null) return;
      activeTurnId = null;
      opts.onSteer?.(null);
    };

    const start = async () => {
      try {
        await request('initialize', {
          clientInfo: { name: 'crew', title: 'Crew', version: '0' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        });
        notify('initialized', {});
        const threadParams = { model: opts.model, cwd: opts.workdir };
        let thread: Record<string, unknown>;
        if (opts.resumeId) {
          try {
            thread = await request('thread/resume', { threadId: opts.resumeId, ...threadParams, excludeTurns: true });
          } catch (err) {
            resumeFailed = true;
            throw err;
          }
        } else {
          thread = await request('thread/start', threadParams);
        }
        threadId = String((thread.thread as { id: string }).id);
        engineSessionId = threadId;
        emit({ kind: 'session', engineSessionId });

        const turn = await request('turn/start', { threadId, input: inputOf(opts.prompt, opts.images) });
        const turnId = String((turn.turn as { id: string }).id);
        if (completed || failure) return;
        activeTurnId = turnId;
        opts.onSteer?.((text, images) => {
          if (activeTurnId !== turnId) return Promise.reject(new Error('The turn has ended'));
          const clientUserMessageId = randomUUID();
          return new Promise<void>((resolve, reject) => {
            unread.set(clientUserMessageId, { resolve, reject });
            request('turn/steer', { threadId, expectedTurnId: turnId, clientUserMessageId, input: inputOf(text, images) }).catch(
              (err: RpcError) => {
                unread.delete(clientUserMessageId);
                reject(new Error(err.message ?? 'Codex did not take the message'));
              },
            );
          });
        });
      } catch (err) {
        failure = (err as RpcError).message ?? String(err);
        finish();
      }
    };

    const run = await runJsonl({
      command: 'codex',
      args,
      cwd: opts.workdir,
      env,
      stdin: '',
      keepStdinOpen: true,
      onStdin(handle) {
        io = handle;
        void start();
      },
      signal: opts.signal,
      onSpawn: opts.onSpawn,
      onLine(msg) {
        // A response to one of our requests.
        if (msg.id !== undefined && msg.method === undefined) {
          const call = calls.get(Number(msg.id));
          calls.delete(Number(msg.id));
          if (msg.error) call?.reject(msg.error as RpcError);
          else call?.resolve((msg.result ?? {}) as Record<string, unknown>);
          return;
        }
        // A request from Codex (approvals, elicitations). With approval_policy=never
        // these should not come; refuse anything that does.
        if (msg.id !== undefined) {
          io?.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported by Crew' } }));
          return;
        }
        const method = msg.method as string;
        const p = (msg.params ?? {}) as Record<string, unknown>;
        if (method === 'turn/completed') {
          closeSteer();
          const turn = p.turn as { status?: string; error?: { message?: string } | null };
          if (turn.status === 'completed') completed = true;
          else failure = turn.error?.message ?? (turn.status === 'interrupted' ? 'Codex turn was interrupted' : 'Codex turn failed');
          finish();
        } else if (method === 'error') {
          // Also sent for retries; only fatal if the turn never completes.
          lastError = (p.error as { message?: string })?.message ?? 'Codex error';
        } else if (method === 'item/agentMessage/delta') {
          if (typeof p.delta === 'string') {
            // A new message item (Codex retried after a failed stream) starts the draft over.
            const restart = p.itemId !== draftItem;
            draftItem = p.itemId;
            emit({ kind: 'text_delta', text: p.delta, restart });
          }
        } else if (method === 'item/started' || method === 'item/completed') {
          const item = p.item as Record<string, unknown>;
          const id = String(item.id);
          const done = method === 'item/completed';
          switch (item.type) {
            case 'userMessage': {
              const clientId = item.clientId as string | null;
              if (clientId && unread.has(clientId)) {
                unread.get(clientId)!.resolve();
                unread.delete(clientId);
              }
              break;
            }
            case 'agentMessage':
              if (done && typeof item.text === 'string' && item.text.trim()) {
                lastText = item.text;
                emit({ kind: 'text', text: item.text });
              }
              break;
            case 'reasoning': {
              const text = [...((item.summary as string[]) ?? []), ...((item.content as string[]) ?? [])].join('\n\n');
              if (done && text.trim()) emit({ kind: 'thinking', text });
              break;
            }
            case 'commandExecution':
              if (!done) emit({ kind: 'tool_call', callId: id, name: 'shell', input: { command: item.command } });
              else
                emit({
                  kind: 'tool_result',
                  callId: id,
                  output: truncate(String(item.aggregatedOutput ?? '')),
                  isError: item.status !== 'completed' || (item.exitCode !== 0 && item.exitCode !== null),
                });
              break;
            case 'mcpToolCall':
              if (!done) emit({ kind: 'tool_call', callId: id, name: `mcp__${item.server}__${item.tool}`, input: item.arguments });
              else {
                const r = mcpResultText(item);
                emit({ kind: 'tool_result', callId: id, output: truncate(r.text), isError: r.isError });
              }
              break;
            case 'webSearch':
              if (!done) emit({ kind: 'tool_call', callId: id, name: 'web_search', input: { query: item.query } });
              else emit({ kind: 'tool_result', callId: id, output: '', isError: false });
              break;
            case 'fileChange':
              if (done) {
                emit({ kind: 'tool_call', callId: id, name: 'file_change', input: { changes: item.changes } });
                emit({ kind: 'tool_result', callId: id, output: String(item.status ?? ''), isError: item.status !== 'completed' });
              }
              break;
          }
        }
      },
    });

    closeSteer();
    for (const u of unread.values()) u.reject(new Error('The turn ended before the agent read it'));
    unread.clear();
    for (const c of calls.values()) c.reject({ message: 'Codex exited' });
    calls.clear();

    const durationMs = Date.now() - started;
    if (run.aborted) return { ok: false, engineSessionId, finalText: lastText, error: 'Stopped', durationMs };
    if (!completed || failure) {
      const error = failure ?? lastError ?? (run.stderrTail || `codex exited with code ${run.exitCode}`);
      return { ok: false, engineSessionId, finalText: lastText, error: notSignedInHint(error), resumeFailed, durationMs };
    }
    return { ok: true, engineSessionId, finalText: lastText, durationMs };
  },
};

function notSignedInHint(error: string): string {
  if (/not logged in|login|401|unauthorized|auth/i.test(error)) {
    return `${error}\n\nCodex is not signed in for Crew. Run: pnpm crew login codex`;
  }
  return error;
}
