// Google Antigravity CLI adapter (`agy`), for Gemini models on the owner's
// Google subscription (Gemini 4 Neon and others). Headless mode:
//   agy -p <prompt> --output-format stream-json --settings <file> --model <id> [--conversation <id>]
//
// Antigravity reads AGENTS.md and .agents/skills natively, and per-workspace
// MCP servers from .agents/mcp_config.json, so it fits the shared session layout
// without engine-specific files.
//
// Sign-in lives in the OS keyring (`pnpm crew login antigravity` runs `agy`
// once). Its settings live in ~/.gemini; Crew runs it with HOME pointed at
// Crew's own folder so personal settings, MCP servers and skills stay out.
//
// Permissions: per-run settings (--settings, never saved). With the default
// `request-review` mode anything not explicitly allowed is soft-denied in
// headless mode, so the allow rules are the whole policy:
//   read_file(<session folder>), mcp(crew/*), mcp(<connection>/<allowed tool>),
//   write_file(<session folder>/drafts) for draft agents,
// plus deny rules for shell commands, Crew's deny paths and (without web
// access) every URL. Some tools run whatever these rules say (subagents, web
// search, the browser): a PreToolUse hook in .agents/hooks.json refuses those.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nodeChildEnv, paths, sharedEngineHome } from '../config.ts';
import { agentBaseEnv, runJsonl, truncate } from './process.ts';
import { addUsage, readUsage, type EngineAdapter, type EngineEvent, type EngineResult, type EngineRunOptions } from './types.ts';
import type { Usage } from '@crew/protocol';

function agyEnv(): Record<string, string> {
  const env = agentBaseEnv();
  if (!sharedEngineHome) env.HOME = paths.engines.antigravityHome;
  return env;
}

type Json = Record<string, unknown>;

/** Antigravity nests an event's data under its name ({"event":"init","init":{…}}); accept it flat too. */
function payload(msg: Json): Json {
  const nested = msg[String(msg.event)];
  return nested && typeof nested === 'object' ? { ...msg, ...(nested as Json) } : msg;
}

function infoText(info: unknown): string {
  if (info == null) return '';
  if (typeof info === 'string') return info;
  const o = info as Json;
  for (const k of ['output', 'result', 'response', 'text', 'content']) if (typeof o[k] === 'string') return o[k] as string;
  return JSON.stringify(info);
}

/**
 * Tools agy runs whatever the permission rules say (checked with agy 1.5.23, Dec 2026:
 * invoke_subagent and search_web ran with deny rules and request-review), refused by a PreToolUse
 * hook in .agents/hooks.json instead, which agy does enforce. Always: the browser, tools that
 * message, schedule or start work outside the turn, and agy's own subagents (Crew's helper agents
 * run on Claude Code only). Without web access, web search and fetch as well.
 */
export function blockedTools(opts: Pick<EngineRunOptions, 'webAccess'>): string[] {
  const blocked = [
    'browser_.*', '.*_browser_.*', 'send_message', 'schedule', 'manage_inbox', 'run_workflow', 'search_marketplace',
    'invoke_subagent', 'run_subagent', 'define_subagent', 'manage_subagents',
  ];
  if (!opts.webAccess) blocked.push('search_web', 'read_url_content');
  return blocked;
}

/**
 * Tools that write files. agy's headless mode can default to `auto`, which approves workspace
 * edits whatever the allow rules say, so the hook checks them too: a read-only agent may not
 * write at all, a draft agent only inside its drafts/ folder.
 */
export const WRITE_TOOLS = [
  'write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit',
  // Any other tool whose name says it changes files, including ones a later agy adds.
  '.*(write|edit|replace|delete|remove|move|rename|mkdir|create_file|create_dir).*',
];

/**
 * The hook: reads agy's tool call on stdin and answers deny for a blocked tool, or for a write
 * that is not wholly inside `drafts` (null: no writes at all). Every argument whose name says
 * file or path must resolve inside it, and there must be one.
 */
export const GUARD_SCRIPT = `
const { basename, dirname, join, resolve, sep } = require('node:path');
const { lstatSync, realpathSync } = require('node:fs');
const [blockedRe, writeRe, given] = JSON.parse(process.argv[2]);
// By the path as given and by its real one (/var is /private/var on macOS).
const roots = given ? [...new Set([given, realpathSync(given)])] : [];
let input = '';
process.stdin.on('data', (c) => (input += c)).on('end', () => {
  let call = {};
  try { call = JSON.parse(input).toolCall ?? {}; } catch {}
  const name = String(call.name ?? '');
  const deny = (reason) => process.stdout.write(JSON.stringify({ decision: 'deny', reason }));
  if (new RegExp(blockedRe).test(name)) return deny('This tool is not available in Crew.');
  if (new RegExp(writeRe).test(name)) {
    if (!roots.length) return deny('This agent may not write files.');
    const args = call.args && typeof call.args === 'object' ? call.args : {};
    const paths = Object.entries(args).filter(([k, v]) => /file|path/i.test(k) && typeof v === 'string').map(([, v]) => resolve(String(JSON.parse(input).cwd ?? roots[0]), v));
    // The real path of the nearest folder that exists, so a symlink cannot lead out of drafts/.
    // A link whose target does not exist yet (lstat finds it, realpath cannot) gives null: refused.
    const real = (p) => {
      let dir = p;
      const rest = [];
      for (;;) {
        try { return join(realpathSync(dir), ...rest); } catch {}
        try { lstatSync(dir); return null; } catch {}
        const up = dirname(dir);
        if (up === dir) return p;
        rest.unshift(basename(dir));
        dir = up;
      }
    };
    const inside = (p) => [p, real(p)].every((q) => q !== null && roots.some((r) => q === r || q.startsWith(r + sep)));
    if (!paths.length || !paths.every(inside)) return deny('Write only inside your drafts/ folder.');
    return process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
  process.stdout.write('{}');
});
`;

const nodeEnvPrefix = Object.entries(nodeChildEnv).map(([k, v]) => `${k}=${v} `).join('');

const anchored = (names: string[]) => `^(${names.join('|')})$`;

function toolGuard(opts: Pick<EngineRunOptions, 'webAccess' | 'permissions' | 'workdir' | 'runDir'>) {
  const script = join(opts.runDir, 'agy-guard.cjs');
  writeFileSync(script, GUARD_SCRIPT, { mode: 0o600 });
  const drafts = opts.permissions === 'draft' ? join(opts.workdir, 'drafts') : null;
  const config = JSON.stringify([anchored(blockedTools(opts)), anchored(WRITE_TOOLS), drafts]);
  const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  return {
    'crew-tool-guard': {
      PreToolUse: [
        {
          matcher: anchored([...blockedTools(opts), ...WRITE_TOOLS]),
          // In the installed Mac app process.execPath is Electron, which runs a script as Node only with ELECTRON_RUN_AS_NODE.
          hooks: [{ type: 'command', command: `${nodeEnvPrefix}${q(process.execPath)} ${q(script)} ${q(config)}`, timeout: 10 }],
        },
      ],
    },
  };
}

export const antigravity: EngineAdapter = {
  engine: 'antigravity',

  loginCommand() {
    // Interactive agy: sign in with Google in the browser, then /quit.
    return { command: 'agy', args: [], env: { HOME: paths.engines.antigravityHome } };
  },

  async run(opts: EngineRunOptions): Promise<EngineResult> {
    const started = Date.now();
    mkdirSync(opts.runDir, { recursive: true, mode: 0o700 });
    const env = agyEnv();

    // MCP servers for this session. Secrets stay out of the file: the servers
    // inherit them from agy's own environment.
    const mcpServers: Record<string, unknown> = {};
    const allow: string[] = [`read_file(${opts.workdir})`];
    for (const [name, s] of Object.entries(opts.mcpServers)) {
      Object.assign(env, s.secretEnv);
      mcpServers[name] = { command: s.command, args: s.args, env: s.env };
      if (s.allowTools) for (const t of s.allowTools) allow.push(`mcp(${name}/${t})`);
      else allow.push(`mcp(${name}/*)`);
    }
    const agentsDir = join(opts.workdir, '.agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, 'mcp_config.json'), JSON.stringify({ mcpServers }, null, 2) + '\n', { mode: 0o600 });

    if (opts.permissions === 'draft') allow.push(`write_file(${join(opts.workdir, 'drafts')})`);
    const deny = ['command(*)', `write_file(${agentsDir})`, `write_file(${join(opts.workdir, 'AGENTS.md')})`];
    for (const p of opts.denyPaths) deny.push(`read_file(${p})`, `write_file(${p})`);
    if (!opts.webAccess) deny.push('read_url(*)');
    if (opts.permissions === 'draft') mkdirSync(join(opts.workdir, 'drafts'), { recursive: true });
    writeFileSync(join(agentsDir, 'hooks.json'), JSON.stringify(toolGuard(opts), null, 2) + '\n', { mode: 0o600 });
    const settingsFile = join(opts.runDir, 'agy-settings.json');
    writeFileSync(
      settingsFile,
      JSON.stringify({ toolPermission: 'request-review', permissions: { allow, deny } }, null, 2),
      { mode: 0o600 },
    );

    // No slash commands: a message starting with /plugin … must not change agy's setup, outside the tool guard.
    const args = ['-p', opts.prompt, '--output-format', 'stream-json', '--settings', settingsFile, '--model', opts.model, '--disable-slash-commands'];
    if (opts.reasoning) args.push('--effort', opts.reasoning);
    if (opts.resumeId) args.push('--conversation', opts.resumeId);

    let engineSessionId: string | null = opts.resumeId;
    let announced = false;
    let lastText = '';
    let finalText = '';
    const textByStep = new Map<number, string>();
    const toolSteps = new Set<number>();
    let failure: string | undefined;
    let done = false;
    let usage: Usage | undefined;
    const stepUsage = new Map<number, Usage>();
    const emit = (e: EngineEvent) => opts.onEvent(e);

    const announce = (id: unknown) => {
      if (typeof id !== 'string' || !id || announced) return;
      engineSessionId = id;
      announced = true;
      emit({ kind: 'session', engineSessionId: id });
    };

    const run = await runJsonl({
      command: 'agy',
      args,
      cwd: opts.workdir,
      env,
      stdin: '',
      signal: opts.signal,
      onSpawn: opts.onSpawn,
      onLine(raw) {
        const msg = payload(raw);
        announce(msg.conversation_id);
        switch (raw.event) {
          case 'step_update': {
            const step = Number(msg.step_index);
            // Per-step usage: this run's own work (the result's usage covers the whole conversation).
            const su = readUsage(msg.usage) ?? readUsage(msg.usage_metadata);
            if (su) stepUsage.set(step, su);
            const state = String(msg.state ?? '').toUpperCase();
            const type = String(msg.step_type ?? '');
            if (type === 'agent_response') {
              if (typeof msg.text_delta === 'string') textByStep.set(step, (textByStep.get(step) ?? '') + msg.text_delta);
              if (state === 'DONE') {
                const text = textByStep.get(step) ?? '';
                textByStep.delete(step);
                if (text.trim()) {
                  lastText = text;
                  emit({ kind: 'text', text });
                }
              }
            } else if (type === 'tool') {
              const callId = `step-${step}`;
              if (!toolSteps.has(step)) {
                toolSteps.add(step);
                // MCP calls arrive wrapped as call_mcp_tool { ServerName, ToolName, Arguments }: report them
                // as mcp__<server>__<tool> like the other engines, so the app and evals recognise them.
                const info = (msg.tool_info ?? {}) as Json;
                const p = (info.parameters ?? {}) as Json;
                const isMcp = msg.tool_name === 'call_mcp_tool' && typeof p.ServerName === 'string' && typeof p.ToolName === 'string';
                emit({
                  kind: 'tool_call',
                  callId,
                  name: isMcp ? `mcp__${p.ServerName}__${p.ToolName}` : String(msg.tool_name ?? 'tool'),
                  input: isMcp ? (p.Arguments ?? {}) : (info.parameters ?? info),
                });
              }
              if (state === 'DONE' || state === 'ERROR' || state === 'FAILED') {
                emit({ kind: 'tool_result', callId, output: truncate(infoText(msg.tool_info)), isError: state !== 'DONE' });
              }
            }
            break;
          }
          case 'result': {
            done = true;
            // Counts every turn of a resumed conversation, so only used when no step reported usage.
            if (!opts.resumeId) usage = readUsage(msg.usage) ?? readUsage(msg.usage_metadata);
            const status = String(msg.status ?? '').toUpperCase();
            if (typeof msg.response === 'string') finalText = msg.response;
            if (status && status !== 'SUCCESS') {
              const err = msg.error as Json | string | undefined;
              failure = (typeof err === 'string' ? err : (err?.message as string | undefined)) ?? `Antigravity finished with status ${status}`;
            }
            break;
          }
        }
      },
    });

    const durationMs = Date.now() - started;
    const text = finalText || lastText;
    if (stepUsage.size) {
      usage = undefined;
      for (const u of stepUsage.values()) usage = addUsage(usage, u);
    }
    if (run.aborted) return { ok: false, engineSessionId, finalText: text, error: 'Stopped', durationMs, usage };
    if (!done || failure || run.exitCode !== 0) {
      const error = failure ?? (run.stderrTail || `agy exited with code ${run.exitCode}`);
      const resumeFailed = Boolean(opts.resumeId) && /conversation .*(not found|does not exist)|unknown conversation/i.test(error + run.stderrTail);
      return { ok: false, engineSessionId, finalText: text, error: notSignedInHint(error), resumeFailed, durationMs, usage };
    }
    return { ok: true, engineSessionId, finalText: text, durationMs, usage };
  },
};

function notSignedInHint(error: string): string {
  if (/sign in|signed in|login|authenticat|unauthori[sz]ed|401|credential|keyring/i.test(error)) {
    return `${error}\n\nAntigravity is not signed in. Run: pnpm crew login antigravity`;
  }
  if (/license|plan|subscription|entitle/i.test(error)) {
    return `${error}\n\nThis Google account has no Antigravity plan for this model (Google AI Pro/Ultra, or Gemini Enterprise via "Use Business Account").`;
  }
  return error;
}
