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
//   read_file(<session folder>), read_file(<appData>/mcp/<server>),
//   read_file(<appData>/brain/<conv>/.system_generated/steps) (when !webAccess),
//   mcp(crew/*), mcp(<connection>/<allowed tool>),
//   write_file(<session folder>/drafts) for draft agents,
// plus deny rules for shell commands, Crew's deny paths (narrowed around agy's
// own appData mcp/ and steps/ folders when using Crew's engine home) and
// (without web access) every URL.

import { closeSync, mkdirSync, openSync, readdirSync, readSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { paths, sharedEngineHome } from '../config.ts';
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

/**
 * Antigravity writes truncated tool outputs to `<appDataDir>/brain/<conversationId>/.system_generated/steps/<step>/output.txt`
 * and omits `output` from the stream-json `tool_info`. Read just enough for the event log.
 */
function readStepOutputPreview(appDataDir: string, conversationId: string | null, step: number, maxBytes = 8192): string | null {
  if (!conversationId || !Number.isInteger(step) || step < 0) return null;
  if (/[/\\]|\.\./.test(conversationId)) return null;
  const file = join(appDataDir, 'brain', conversationId, '.system_generated', 'steps', String(step), 'output.txt');
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return n > 0 ? buf.subarray(0, n).toString('utf8') : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function hasToolError(info: unknown): boolean {
  if (!info || typeof info !== 'object') return false;
  const err = (info as Json).error;
  return err != null && err !== false && err !== '';
}

export function infoText(info: unknown, fallback?: () => string | null): string {
  if (info == null) return '';
  if (typeof info === 'string') return info;
  const o = info as Json;
  for (const k of ['output', 'result', 'response', 'text', 'content']) {
    if (typeof o[k] === 'string') return o[k] as string;
  }
  if (typeof o.error === 'string') return o.error;
  if (o.error && typeof o.error === 'object' && typeof (o.error as Json).message === 'string') {
    return (o.error as Json).message as string;
  }
  const preview = fallback?.();
  if (preview != null) return preview;
  // Truncated MCP results arrive with only { name, parameters } and no output/error field.
  if (typeof o.name === 'string' && Object.keys(o).every((k) => k === 'name' || k === 'parameters')) {
    return '(output truncated)';
  }
  return JSON.stringify(info);
}

// Sensitive folders and files inside Antigravity's appData dir (~/.gemini/antigravity-cli),
// some created only after first use. Kept denied explicitly alongside any other entries on disk.
const APPDATA_DENY_ENTRIES = [
  'builtin',
  'cache',
  'cli.log',
  'conversation_summaries.db',
  'conversation_summaries.db-shm',
  'conversation_summaries.db-wal',
  'conversations',
  'crashes',
  'implicit',
  'installation_id',
  'jetbox_summaries_proto.pb',
  'jetski_state.pbtxt',
  'last_check.timestamp',
  'log',
  'presence',
  'settings.json',
  'updater',
];

function listDirNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Crew's Antigravity engine folder (`~/.crew/engines/antigravity`): no agent writes in it, and
 * none reads credentials, keychains, settings or conversation logs. Only the session's own MCP
 * schema folders (`mcp/<server>`) and — for agents without web access — truncated tool outputs
 * (`brain/<conv>/.system_generated/steps`) are left readable, matching Claude Code's policy.
 */
export function buildAntigravityPermissions(opts: {
  workdir: string;
  permissions: EngineRunOptions['permissions'];
  webAccess: boolean;
  denyPaths: string[];
  mcpServers: EngineRunOptions['mcpServers'];
  resumeId: string | null;
  antigravityHome: string;
  sharedHome: boolean;
}): { allow: string[]; deny: string[] } {
  const antigravityDir = dirname(opts.antigravityHome);
  const geminiDir = join(opts.antigravityHome, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity-cli');
  const agentsDir = join(opts.workdir, '.agents');

  const allow: string[] = [`read_file(${opts.workdir})`];
  for (const [name, s] of Object.entries(opts.mcpServers)) {
    if (s.allowTools) for (const t of s.allowTools) allow.push(`mcp(${name}/${t})`);
    else allow.push(`mcp(${name}/*)`);
    if (!opts.sharedHome) allow.push(`read_file(${join(appDataDir, 'mcp', name)})`);
  }
  if (!opts.sharedHome && !opts.webAccess) {
    const conv = opts.resumeId && !/[/\\]|\.\./.test(opts.resumeId) ? opts.resumeId : '*';
    allow.push(`read_file(${join(appDataDir, 'brain', conv, '.system_generated', 'steps')})`);
  }
  if (opts.permissions === 'draft') allow.push(`write_file(${join(opts.workdir, 'drafts')})`);

  const deny = ['command(*)', `write_file(${agentsDir})`, `write_file(${join(opts.workdir, 'AGENTS.md')})`];
  const denySet = new Set<string>(deny);
  const addDeny = (rule: string) => {
    if (!denySet.has(rule)) {
      denySet.add(rule);
      deny.push(rule);
    }
  };

  for (const p of opts.denyPaths) {
    addDeny(`write_file(${p})`);
    if (p === antigravityDir && !opts.sharedHome) {
      const homeName = basename(opts.antigravityHome);
      for (const entry of listDirNames(antigravityDir)) {
        if (entry !== homeName) addDeny(`read_file(${join(antigravityDir, entry)})`);
      }
      for (const entry of new Set(['Library', '.ssh', '.config', ...listDirNames(opts.antigravityHome)])) {
        if (entry !== '.gemini') addDeny(`read_file(${join(opts.antigravityHome, entry)})`);
      }
      for (const entry of new Set(['config', ...listDirNames(geminiDir)])) {
        if (entry !== 'antigravity-cli') addDeny(`read_file(${join(geminiDir, entry)})`);
      }
      const keepAppData = new Set(opts.webAccess ? ['mcp'] : ['mcp', 'brain']);
      for (const entry of new Set([...APPDATA_DENY_ENTRIES, ...listDirNames(appDataDir)])) {
        if (!keepAppData.has(entry)) addDeny(`read_file(${join(appDataDir, entry)})`);
      }
      // Block OAuth token backups/files matching antigravity-oauth-token* even if created later.
      addDeny(`read_file(${join(appDataDir, 'antigravity-oauth-token*')})`);
      const allowedMcp = new Set(Object.keys(opts.mcpServers));
      for (const entry of listDirNames(join(appDataDir, 'mcp'))) {
        if (!allowedMcp.has(entry)) addDeny(`read_file(${join(appDataDir, 'mcp', entry)})`);
      }
      if (opts.webAccess) {
        addDeny(`read_file(${join(appDataDir, 'brain')})`);
      } else {
        const brainDir = join(appDataDir, 'brain');
        // Deny every prior conversation's folder so a new or resumed session cannot read another thread's step outputs.
        for (const entry of listDirNames(brainDir)) {
          if (entry !== opts.resumeId) addDeny(`read_file(${join(brainDir, entry)})`);
        }
        addDeny(`read_file(${join(brainDir, '*', '.system_generated', 'logs')})`);
        addDeny(`read_file(${join(brainDir, '*', 'scratch')})`);
      }
    } else {
      addDeny(`read_file(${p})`);
    }
  }
  if (!opts.webAccess) addDeny('read_url(*)');
  return { allow, deny };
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
    const appDataDir = join(env.HOME ?? paths.engines.antigravityHome, '.gemini', 'antigravity-cli');

    // MCP servers for this session. Secrets stay out of the file: the servers
    // inherit them from agy's own environment.
    const mcpServers: Record<string, unknown> = {};
    for (const [name, s] of Object.entries(opts.mcpServers)) {
      Object.assign(env, s.secretEnv);
      mcpServers[name] = { command: s.command, args: s.args, env: s.env };
    }
    const agentsDir = join(opts.workdir, '.agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, 'mcp_config.json'), JSON.stringify({ mcpServers }, null, 2) + '\n', { mode: 0o600 });

    const { allow, deny } = buildAntigravityPermissions({
      workdir: opts.workdir,
      permissions: opts.permissions,
      webAccess: opts.webAccess,
      denyPaths: opts.denyPaths,
      mcpServers: opts.mcpServers,
      resumeId: opts.resumeId,
      antigravityHome: paths.engines.antigravityHome,
      sharedHome: sharedEngineHome,
    });
    const settingsFile = join(opts.runDir, 'agy-settings.json');
    writeFileSync(
      settingsFile,
      JSON.stringify({ toolPermission: 'request-review', permissions: { allow, deny } }, null, 2),
      { mode: 0o600 },
    );

    const args = ['-p', opts.prompt, '--output-format', 'stream-json', '--settings', settingsFile, '--model', opts.model];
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
                const output = infoText(msg.tool_info, () => readStepOutputPreview(appDataDir, engineSessionId, step));
                emit({ kind: 'tool_result', callId, output: truncate(output), isError: state !== 'DONE' || hasToolError(msg.tool_info) });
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
