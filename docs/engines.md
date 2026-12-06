# Engines

Crew runs every agent on an official coding CLI, signed in with the owner's own
subscription. This page covers how each engine is signed in, run and fed.

| Engine | CLI | Model string | Subscription |
| --- | --- | --- | --- |
| Claude Code | `claude` | `claude-code/opus@high` | Claude Pro / Max / Team |
| Codex | `codex` | `codex/gpt-6.2-sol@medium` | ChatGPT plan |
| Grok Build | `grok` | `grok/grok-4.6` (default) or `grok/grok-4.5` | SuperGrok or X (`XAI_API_KEY` is used only by the `x_search` helper) |
| Antigravity | `agy` | `antigravity/gemini-4-neon-high` (`agy models` lists them) | Google AI Pro/Ultra or Gemini Enterprise |

`model` in an agent's `agent.ts` is `<engine>/<model>[@reasoning]`.

## Sign-in and isolation

`pnpm crew login <claude|codex|grok|antigravity>` signs an engine in for Crew
only. Crew keeps its own engine config folders in
`~/.crew/engines/{claude,codex,grok,antigravity}` (`CLAUDE_CONFIG_DIR` /
`CODEX_HOME` / `GROK_HOME`, and `HOME` for Antigravity).

Codex and Grok also read personal files from your home folder whatever those
variables say (Codex: `~/.agents/skills`; Grok: `~/.claude`, `~/.cursor`,
`~/.agents`), so their Crew sessions also run with their own empty `HOME`, and
Crew switches off Grok's Claude/Cursor compatibility scanning. Agents never see
your personal settings, skills, MCP servers or history. Each session works only
in its own folder, `~/.crew/sessions/<thread>/<agent>-<id>/`.

**Antigravity.** Gemini models run on the Google Antigravity CLI (`agy`) with
the owner's Google subscription: Google AI Pro or Ultra, or Gemini Enterprise
("Use Business Account"). Plain Google Workspace plans do not include
Antigravity, and Google no longer serves subscriptions through the Gemini CLI.
The sign-in sits in the macOS keychain; Crew runs `agy` with its own `HOME` so
personal Antigravity settings, MCP servers and skills stay out.

## Translation

`apps/conductor/src/translate.ts` writes the same files for every engine into
each session folder. No `CLAUDE.md` and no `.claude/`:

| | All engines |
| --- | --- |
| Instructions | `AGENTS.md`: `lib/rules.md` + the agent's instructions + its setup, connections and skills (tools describe themselves) |
| Skills | `.agents/skills/<name>/SKILL.md` (own and shared) |
| Context | `context/brand/` (read-only copy), `drafts/` for draft agents |

Codex and Grok read `AGENTS.md` and `.agents/skills` natively. Claude Code reads
`AGENTS.md` natively and loads `.agents/` with `--plugin-dir` (its skills show
up as `.agents:<name>`). Antigravity reads both natively. MCP servers stay per
engine: a `--mcp-config` file in the run folder (Claude Code),
`-c mcp_servers.*` (Codex), `.grok/config.toml` in the session folder (Grok,
loaded with `--trust`), and `.agents/mcp_config.json` in the session folder
(Antigravity).

See what an agent becomes on an engine: `pnpm crew translate <agent> <engine>`.

## Headless runs

- **Claude Code**: `claude -p --input-format stream-json --output-format
  stream-json --replay-user-messages --verbose` with `--session-id`/`--resume`,
  `--permission-mode dontAsk`, a limited `--tools` set, `--strict-mcp-config`.
- **Codex**: `codex app-server` (JSON-RPC on stdio: `thread/start` or
  `thread/resume`, then `turn/start`) with `approval_policy=never` and a
  permission profile Crew writes: read-only (draft agents may write only in
  `drafts/`) plus Crew's deny list. A Codex too old for profiles cannot be
  picked as a thread's lead model; agents set to it in `agent.ts` run with
  `sandbox_mode` and no deny list. The app server is marked
  experimental in the CLI, so a Codex update can break this adapter.
- **Grok**: `grok --prompt-file <f> --output-format streaming-json` with
  `-s`/`-r`, `--permission-mode dontAsk` and a limited `--tools` set.
- **Antigravity**: `agy` with per-run settings (`--settings`, never saved); see
  [security](security.md).

Prompts go in on stdin (Claude Code, Codex) or a file (Grok).

## Messages while an agent works

On Claude Code and Codex an owner message goes into the running turn
(steering) and the agent reads it at its next step: Claude Code takes it as
another stream-json user message, Codex as `turn/steer`. Both report when the
agent has read it, and until then the message shows "Sent · reads this at the
next step". A message that misses the turn (it ended first) becomes the next
turn.

On Grok and Antigravity, a message waits for the turn to end and shows "Queued"
until then. Messages also queue when others are already waiting, and for a
specialist's answer to its own question, so the reply reaches whoever asked it
for work. Grok (`grok agent stdio`, `x.ai/interject`) and Antigravity (`agy
acp`, a second `session/prompt`) can steer too, through ACP; not wired up yet.

A waiting message shows as a chip above the composer, where it can be edited or
removed until the agent has it. `CREW_STEERING=off` turns steering off: every
message then waits.

## The `crew` MCP server

Each CLI starts the `crew` MCP server (`apps/conductor/src/mcp-bridge.ts`,
stdio). It offers the lead's subagent tools, `ask_owner`, `show_preview`,
`save_artifact`, `read_artifact`, `list_docs` and the agent's own `tools/`. A
subagent tool starts or reuses that specialist's session in the same thread, on
its engine and model, waits and returns the answer. Turns time out per the
lead's `limits` in `agent/agent.ts`.

**Lazy connections.** A connection with many tools can set `lazy: true` in
`defineConnection`: the agent then gets `<name>_find(query)` (matching tools
with their argument schemas) and `<name>_call(tool, arguments)` instead of
every schema (`apps/conductor/src/lazy-mcp.ts`, the same on every engine). Only
allowed tools that the server marks read-only can be called.

## Engine subagents

Each CLI can start helper agents of its own. Crew turns them off, so the lead
delegates only to the team's specialists and every hand-off shows as a card. A
specialist on Claude Code may get them back with `engineSubagents: true` in its
`agent.ts` (never the lead), for example a Developer searching a big repo
without filling its own context. Helpers run in the specialist's process with
its tools, sandbox and web access, and finish within its turn; their steps stay
inside its card, which shows "Helper: …" while one works. A skill with
`context: fork` also starts a helper, so the loader allows one only on such an
agent.

| Engine | Subagents |
| --- | --- |
| Claude Code | `Agent` tool only with `engineSubagents`; `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` keeps helpers in the turn (2.1.332 starts them in the background otherwise) |
| Codex | always off: `features.multi_agent=false` (on by default in 0.172) |
| Grok | always off: `--no-subagents` (its helpers run in the background with a toolset of their own) |
| Antigravity | always off: refused by the tool guard below |

**Antigravity's tool guard.** agy runs some tools whatever its permission rules
say (`invoke_subagent` and `search_web` ran with deny rules in place), and its
headless mode can default to `auto`, which approves workspace edits. A
`PreToolUse` hook in `.agents/hooks.json` runs a small script
(`run/<session>/agy-guard.cjs`) before those tools: it refuses agy's subagents,
the browser, tools that message, schedule or start work outside the turn,
`search_web` and `read_url_content` without web access, and every file write
except a draft agent's writes inside its `drafts/` folder (by real path, so a
symlink cannot lead out). In the installed Mac app the script runs with
`ELECTRON_RUN_AS_NODE=1`. Slash commands in the
prompt are off (`--disable-slash-commands`).

## Thread titles

A new thread first shows its opening line. In the background a small model on
the lead's engine (Haiku on Claude Code, GPT-6-Luna on Codex; otherwise, or when
that model is unavailable, the lead's own model) writes a 3–6 word title and
replaces it.

## Spend

Spend is shown at API prices. Claude Code and Grok report their own cost. For
Antigravity, which reports only tokens, the conductor uses the model's list
price from LiteLLM's public price list (fetched once a day, kept in
`~/.crew/prices.json`). Models not on that list stay unpriced, and so do
Antigravity turns from before this pricing (their saved usage is not reliable).

## Recovery

Threads, sessions, turns and events are stored in `~/.crew/crew.db`. On start,
the conductor marks running turns as interrupted, closes their subagent cards,
stops any CLI left over from a crash (only if its command line still names that
Crew session), and marks the thread as needing you. Resume uses the CLI's own
session resume. Owner messages that were still queued when Crew stopped are
kept and handed to the agent on Resume. Stop and Mark done also drop queued
turns, and say so in the thread.
