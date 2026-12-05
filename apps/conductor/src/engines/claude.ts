// Claude Code adapter. Headless mode:
//   claude -p --input-format stream-json --output-format stream-json --replay-user-messages --verbose
//          [--session-id <uuid> | --resume <id>]
// The prompt goes in on stdin as a JSON user message, and stdin stays open
// until the turn's result, so owner messages can be written in mid-turn
// (steering). Claude Code echoes each one back (isReplay) once the agent has
// read it, between steps. Crew's own config folder via CLAUDE_CONFIG_DIR.
// Instructions come from AGENTS.md (read natively) and skills from .agents/skills
// (loaded with --plugin-dir .agents); no CLAUDE.md or .claude/ folder.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths, sharedEngineHome } from '../config.ts';
import { agentBaseEnv, runJsonl, truncate, type StdinHandle } from './process.ts';
import { addUsage, readUsage, type EngineAdapter, type EngineEvent, type EngineResult, type EngineRunOptions } from './types.ts';
import type { Usage } from '@crew/protocol';

function userLine(text: string, uuid: string): string {
  return JSON.stringify({ type: 'user', uuid, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } });
}

// No Agent tool unless the agent's engineSubagents allows it: the lead delegates only through
// Crew's tools, and a specialist's helpers stay inside its card.
const READ_TOOLS = ['Read', 'Glob', 'Grep', 'Skill', 'TodoWrite'];
const WEB_TOOLS = ['WebSearch', 'WebFetch'];
const DRAFT_TOOLS = ['Write', 'Edit'];

function claudeEnv(): Record<string, string> {
  const env = agentBaseEnv();
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  if (!sharedEngineHome) env.CLAUDE_CONFIG_DIR = paths.engines.claude;
  // A specialist call or an owner approval can take many minutes.
  env.MCP_TOOL_TIMEOUT = String(60 * 60 * 1000);
  env.MCP_TIMEOUT = String(30 * 1000);
  env.DISABLE_AUTOUPDATER = '1';
  // Nothing runs in the background: Crew ends a turn at its first result, so a helper agent or
  // shell left running would be cut off. Claude Code 2.1.332 starts Agent helpers in the
  // background by default; with this they finish before the agent answers.
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
  // No auto-memory: it writes under CLAUDE_CONFIG_DIR, where agents may not write, so every
  // attempt is refused. Agents keep what they know in AGENTS.md and the team's docs.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  return env;
}

// Folders Claude Code makes in its config folder, some only once they are first used.
const CONFIG_DIRS = [
  'backups', 'bridge-spawn', 'cache', 'chrome', 'debug', 'downloads', 'file-history', 'ide', 'paste-cache', 'plans',
  'plugins', 'session-env', 'sessions', 'shell-snapshots', 'skills', 'state', 'tasks', 'telemetry', 'todos', 'usage-data',
];

/**
 * Crew's Claude config folder (CLAUDE_CONFIG_DIR): no agent writes in it, and none reads it,
 * except projects/<session>/tool-results/. Claude Code saves an answer too big to show there and
 * has the agent Read or Grep it. The sign-in (.credentials.json), .claude.json and any other file
 * with a dot in its name stay unreadable, including ones made later, as do Claude Code's folders
 * and, in projects/, conversation logs, memory and task results. Saved answers come from every
 * thread, so only agents without web access get this (they cannot send another thread's store
 * data out). Not used with a shared engine home either: then the folder is the owner's own
 * ~/.claude, denied as a whole.
 */
function configFolderDeny(dir: string): string[] {
  // Edit rules cover every tool that writes files, Read rules every tool that reads them (Glob
  // and Grep too); only these two kinds match paths (Claude Code 2.1).
  const deny = [`Edit(/${dir})`, `Edit(/${dir}/**)`];
  let present: string[] = [];
  try {
    present = readdirSync(dir).filter((f) => f !== 'projects');
  } catch {
    // Not made yet.
  }
  const hidden = ['*.*', ...new Set([...CONFIG_DIRS, ...present])].flatMap((e) => [`${dir}/${e}`, `${dir}/${e}/**`]);
  // Conversation logs, also kept as <session>.jsonl.superseded-<time>.
  hidden.push(...['**/*.jsonl*', '**/memory/**', '**/subagents/**', '**/mcp-tasks/**'].map((g) => `${dir}/projects/${g}`));
  deny.push(...hidden.map((p) => `Read(/${p})`));
  return deny;
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c: { type?: string; text?: string }) => (c?.type === 'text' ? (c.text ?? '') : `[${c?.type ?? 'content'}]`))
      .join('\n');
  }
  return JSON.stringify(content);
}

export const claudeCode: EngineAdapter = {
  engine: 'claude-code',

  loginCommand() {
    return { command: 'claude', args: ['auth', 'login'], env: { CLAUDE_CONFIG_DIR: paths.engines.claude } };
  },

  async run(opts: EngineRunOptions): Promise<EngineResult> {
    const started = Date.now();
    mkdirSync(opts.runDir, { recursive: true, mode: 0o700 });

    const env = claudeEnv();
    const code = opts.permissions === 'code' && !opts.oneShot;
    const mcpServers: Record<string, unknown> = {};
    for (const [name, s] of Object.entries(opts.mcpServers)) {
      if (code) {
        // A code agent has a shell, which inherits Claude Code's environment. Its MCP secrets go
        // in the MCP config instead: a 0600 file in runDir, which the agent cannot read (deny paths).
        mcpServers[name] = { type: 'stdio', command: s.command, args: s.args, env: { ...s.env, ...s.secretEnv } };
      } else {
        // Secrets reach the MCP server through the inherited process environment.
        Object.assign(env, s.secretEnv);
        mcpServers[name] = { type: 'stdio', command: s.command, args: s.args, env: s.env };
      }
    }
    const mcpFile = join(opts.runDir, 'claude-mcp.json');
    writeFileSync(mcpFile, JSON.stringify({ mcpServers }, null, 2), { mode: 0o600 });

    const deny: string[] = [];
    for (const p of opts.denyPaths) {
      // Claude Code writes absolute paths as //abs; cover the path itself and anything below it.
      if (p === paths.engines.claude && !sharedEngineHome && !opts.webAccess) deny.push(...configFolderDeny(p));
      else for (const tool of ['Read', 'Edit', 'Write', 'Glob', 'Grep']) deny.push(`${tool}(/${p})`, `${tool}(/${p}/**)`);
    }
    const settings: Record<string, unknown> = { permissions: { deny } };
    if (code) {
      // Claude Code reads project settings (hooks!) from .claude/ in its working folder. The
      // folder exists before the sandbox starts, so the sandbox can keep it read-only.
      mkdirSync(join(opts.workdir, '.claude'), { recursive: true });
      // The shell runs only inside Claude Code's OS sandbox (Seatbelt on macOS, bubblewrap on
      // Linux): it writes only in its own folder (the checkout is repo/), never Crew's setup files
      // there, reads none of the deny paths and has no network. It refuses to start rather than
      // run commands unsandboxed, and never retries outside it. Absolute paths: the sandbox
      // ignores relative ones in denyWrite (checked on macOS, Claude Code 2.x).
      settings.sandbox = {
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        filesystem: {
          allowWrite: [join(opts.workdir, 'repo')],
          denyWrite: ['AGENTS.md', 'CLAUDE.md', '.claude', '.mcp.json', '.agents', 'context', 'attachments'].map((f) => join(opts.workdir, f)),
          denyRead: opts.denyPaths,
        },
        network: { allowedDomains: [], strictAllowlist: true },
      };
    }
    const settingsFile = join(opts.runDir, 'claude-settings.json');
    writeFileSync(settingsFile, JSON.stringify(settings, null, 2), { mode: 0o600 });

    const web = opts.webAccess ? WEB_TOOLS : [];
    // Helpers run in this process: the same tools, permission rules and sandbox as the agent.
    const helpers = opts.engineSubagents ? ['Agent'] : [];
    const tools = [...READ_TOOLS, ...web, ...(opts.permissions === 'draft' || code ? DRAFT_TOOLS : []), ...(code ? ['Bash'] : []), ...helpers];
    // Absolute (//abs, as in deny above): Claude Code reads ./drafts/** from where its shell last
    // stood, so after a `cd repo` every edit in repo/ was refused (checked with Claude Code 2.1.332).
    // By the path as given and by its real one: where the data folder sits behind a symlink,
    // Claude Code wants an allow rule to match both.
    const own = (tool: string, folder: string) => {
      const given = join(opts.workdir, folder);
      let real = given;
      try {
        real = join(realpathSync(opts.workdir), folder);
      } catch {
        // No such folder yet: the path as given is all there is.
      }
      return [...new Set([given, real])].map((p) => `${tool}(/${p}/**)`);
    };
    const allowed = [
      ...READ_TOOLS,
      ...web,
      ...helpers,
      ...(opts.permissions === 'draft' ? [...own('Write', 'drafts'), ...own('Edit', 'drafts')] : []),
      ...(code ? [...own('Write', 'repo'), ...own('Edit', 'repo'), 'Bash'] : []),
      ...Object.entries(opts.mcpServers).flatMap(([n, s]) => (s.allowTools ? s.allowTools.map((t) => `mcp__${n}__${t}`) : [`mcp__${n}`])),
    ];

    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--replay-user-messages',
      '--include-partial-messages',
      '--verbose',
      '--model', opts.model,
      '--permission-mode', 'dontAsk',
      '--tools', opts.oneShot ? '' : tools.join(','),
      ...(opts.oneShot ? ['--no-session-persistence'] : ['--allowedTools', allowed.join(',')]),
      '--setting-sources', 'project',
      '--settings', settingsFile,
      '--strict-mcp-config',
      '--mcp-config', mcpFile,
    ];
    // Skills live in .agents/skills (shared with Codex and Grok); Claude Code loads them as a plugin folder.
    const agentsDir = join(opts.workdir, '.agents');
    if (existsSync(join(agentsDir, 'skills'))) args.push('--plugin-dir', agentsDir);
    if (opts.reasoning) args.push('--effort', opts.reasoning);
    if (opts.resumeId) args.push('--resume', opts.resumeId);
    else if (opts.newSessionId) args.push('--session-id', opts.newSessionId);

    let engineSessionId: string | null = opts.resumeId ?? opts.newSessionId ?? null;
    let finalText = '';
    let lastText = '';
    let resultError: string | undefined;
    let gotResult = false;
    // What this run used, added up per result. total_cost_usd is a running total for the
    // whole Claude session, earlier runs included when resumed, so it is not used.
    let usage: Usage | undefined;
    // Assistant messages since the last result, by message id: what a stopped run used.
    const unsettled = new Map<string, Usage>();
    const emit = (e: EngineEvent) => opts.onEvent(e);

    // Owner messages written in mid-turn that the agent has not read yet.
    const unread = new Map<string, { resolve: () => void; reject: (err: Error) => void }>();
    let stdin: StdinHandle | null = null;
    let steerOpen = true;
    const closeSteer = () => {
      if (!steerOpen) return;
      steerOpen = false;
      opts.onSteer?.(null);
    };

    const run = await runJsonl({
      command: 'claude',
      args,
      cwd: opts.workdir,
      env,
      stdin: userLine(opts.prompt, randomUUID()) + '\n',
      keepStdinOpen: true,
      onStdin(io) {
        stdin = io;
        opts.onSteer?.((text) => {
          if (!steerOpen) return Promise.reject(new Error('The turn has ended'));
          const uuid = randomUUID();
          return new Promise<void>((resolve, reject) => {
            unread.set(uuid, { resolve, reject });
            if (!io.write(userLine(text, uuid))) {
              unread.delete(uuid);
              reject(new Error('The turn has ended'));
            }
          });
        });
      },
      signal: opts.signal,
      onSpawn: opts.onSpawn,
      onLine(msg) {
        const type = msg.type as string;
        if (type === 'user' && msg.isReplay) {
          // The agent has read an owner message (or the first prompt).
          const uuid = String(msg.uuid ?? '');
          unread.get(uuid)?.resolve();
          unread.delete(uuid);
          return;
        }
        if (type === 'system' && msg.subtype === 'init') {
          engineSessionId = msg.session_id as string;
          emit({ kind: 'session', engineSessionId });
          return;
        }
        // Events from Claude Code's own subagents (Task tool) stay inside the card.
        if (msg.parent_tool_use_id) return;

        if (type === 'stream_event') {
          const ev = msg.event as { type?: string; delta?: { type?: string; text?: unknown }; content_block?: { type?: string } } | undefined;
          // A new text block starts the draft over (a retried message never mixes with the one before).
          if (ev?.type === 'content_block_start' && ev.content_block?.type === 'text') emit({ kind: 'text_delta', text: '', restart: true });
          else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
            emit({ kind: 'text_delta', text: ev.delta.text });
          }
          return;
        }
        if (type === 'assistant') {
          const m = msg.message as { id?: string; usage?: unknown } | undefined;
          const u = readUsage(m?.usage);
          if (u && m?.id) unsettled.set(m.id, { ...u, costUsd: null });
          const content = (msg.message as { content?: Array<Record<string, unknown>> })?.content ?? [];
          for (const block of content) {
            if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              lastText = block.text;
              emit({ kind: 'text', text: block.text });
            } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
              emit({ kind: 'thinking', text: block.thinking });
            } else if (block.type === 'tool_use') {
              emit({ kind: 'tool_call', callId: String(block.id), name: String(block.name), input: block.input });
            }
          }
        } else if (type === 'user') {
          const content = (msg.message as { content?: unknown })?.content;
          if (!Array.isArray(content)) return;
          for (const block of content as Array<Record<string, unknown>>) {
            if (block.type === 'tool_result') {
              emit({
                kind: 'tool_result',
                callId: String(block.tool_use_id),
                output: truncate(toolResultText(block.content)),
                isError: Boolean(block.is_error),
              });
            }
          }
        } else if (type === 'result') {
          // No more steering. A message written just before the result was not
          // read in this turn: Claude Code answers it in one more turn on the
          // same process, and only that turn's result counts.
          closeSteer();
          gotResult = true;
          if (typeof msg.session_id === 'string') engineSessionId = msg.session_id;
          const u = readUsage(msg.usage);
          if (u) usage = addUsage(usage, { ...u, costUsd: costSinceLastResult(msg) });
          unsettled.clear();
          if (msg.is_error || msg.subtype !== 'success') {
            resultError = String(msg.result ?? (msg.errors as unknown) ?? msg.subtype ?? 'Claude Code reported an error');
          } else {
            resultError = undefined;
            finalText = String(msg.result ?? '');
          }
          if (unread.size === 0) stdin?.end();
        }
      },
    });

    closeSteer();
    for (const u of unread.values()) u.reject(new Error('The turn ended before the agent read it'));
    unread.clear();

    const durationMs = Date.now() - started;
    // Stopped or crashed before a result: keep what the assistant messages reported (tokens only).
    for (const u of unsettled.values()) usage = addUsage(usage, u);
    if (run.aborted) {
      return { ok: false, engineSessionId, finalText: lastText, error: 'Stopped', durationMs, usage };
    }
    const resumeFailed = Boolean(opts.resumeId) && /no conversation found/i.test(run.stderrTail + (resultError ?? ''));
    if (!gotResult || resultError || run.exitCode !== 0) {
      const error = resultError ?? (run.stderrTail || `claude exited with code ${run.exitCode}`);
      return { ok: false, engineSessionId, finalText: finalText || lastText, error: notSignedInHint(error), resumeFailed, durationMs, usage };
    }
    return { ok: true, engineSessionId, finalText: finalText || lastText, durationMs, usage };
  },
};

/**
 * This result's own cost: model_usage_since_last_result has a costUSD per model.
 * Null when the CLI does not report it (older versions).
 */
function costSinceLastResult(msg: Record<string, unknown>): number | null {
  const per = msg.model_usage_since_last_result as Record<string, { costUSD?: unknown }> | undefined;
  if (!per || typeof per !== 'object') return null;
  let sum: number | null = null;
  for (const m of Object.values(per)) if (typeof m?.costUSD === 'number') sum = (sum ?? 0) + m.costUSD;
  return sum;
}

function notSignedInHint(error: string): string {
  if (/not logged in|login|authenticate|invalid api key|oauth/i.test(error)) {
    return `${error}\n\nClaude Code is not signed in for Crew. Run: pnpm crew login claude`;
  }
  return error;
}
