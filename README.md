# Crew

**A digital team for your business.** A lead agent and a few specialists that
run on the official **Claude Code**, **Codex**, **Grok Build** and **Google
Antigravity** CLIs, signed in with your own subscriptions. No API keys, no
per-token bill on top of the plans you already pay for.

You work with them in a Mac app (or on your iPhone, or from the terminal).
Every question is its own thread. Agents read, research and draft; changes to
a live system, like your Shopify store or your Meta ads, wait for your approval
(until you choose to always allow a tool in that thread).

> **Status: early.** Everything runs on your own machine, or on one server
> your team shares.

## What it looks like

- **Threads.** Ask a question; the lead answers or brings in a specialist,
  whose work shows as a card you can open and step into.
- **Needs you.** Approvals, questions from agents and failed turns gather at
  the top of the sidebar. You answer them in the thread.
- **Docs in the thread.** Longer work opens as a document beside the chat.
  Agents can also draw a visual right in the thread.
- **Any model, per thread.** Pick the lead's model when you start a thread.
  Mix engines in one team: a Claude lead, a Codex developer, a Grok researcher.
- **Your team is a folder.** Agents, instructions and skills live as plain
  files in your own repo, and Crew follows its branch.

## Quick start

### The app (recommended)

1. Download `Crew-<version>-arm64.dmg` (Apple silicon) or `Crew-<version>.dmg`
   (Intel) from [Releases](https://github.com/pveen2/crew/releases), open it
   and drag Crew to Applications.
2. Open Crew. Releases are signed and notarized by Apple, so it opens like any
   other app and installs its own updates on restart.
3. In **Settings → Connections**, install and sign in to the engines your
   agents use (Claude Code at least). Each opens Terminal with the right
   command.
4. Click the team name at the top of the sidebar to pick a team:
   - **From GitHub**: a repo, the team folder in it and a branch, for example
     `your-org/your-repo`, `crew`, `main`. Crew keeps its own copy in
     `~/.crew/teams` and follows that branch: within a minute of a new commit,
     the next turn runs on it. No click, no restart.
   - **Folder on this Mac**: runs a folder as it is; you keep it up to date.
   - **Example team**: the GM and Web researcher in this repo.

The app brings its own conductor and Node, and starts and stops it with the
app. It updates itself from GitHub Releases (checked at start and every four
hours; install one from **Settings → Updates**). Keep it in a folder it can
write to, such as Applications.

### From source

Needs Node 24+, pnpm 10, and the CLIs of the engines you use on your PATH:
`claude`, `codex`, `grok` (`curl -fsSL https://x.ai/cli/install.sh | bash`),
`agy` (`curl -fsSL https://antigravity.google/cli/install.sh | bash`), plus
`agent-browser` and `shopify` if your team uses them.

```sh
pnpm install
cp .env.example .env.local
pnpm crew login claude            # each engine signs in for Crew only
pnpm crew login codex
pnpm crew login grok
pnpm crew login antigravity       # Google sign-in, then /quit
pnpm crew doctor                  # checks sign-ins, team, Shopify, conductor
pnpm dev                          # conductor + Mac app (or: pnpm conductor / pnpm app)
```

**Without a terminal:** `pnpm install-app` puts **Crew.app** in
`~/Applications`. It starts the conductor (unless one is running) and the app
with live reload, installing dependencies first when the lockfile has changed.
Quitting the app stops the conductor it started. Logs are in `~/.crew/logs/`.
On a clean `main` with newer commits on GitHub, **Settings → Updates** pulls
and restarts. Run `pnpm install-app` again after moving the repo.

## Build your team

A team is a folder you keep with the business, for example `crew/` in the
brand's own monorepo. `crew/` in this repo is a small example. Point the
conductor at any team with `CREW_TEAM_DIR`, or pick it in the app.

The layout follows [eve](https://eve.dev). Names come from paths; there is no
registry. `pnpm crew info` shows what Crew found.

```
crew.config.ts                 defineCrew({ name, shopify: { store }, brand: 'lib/brand' })
agent/                         the lead: owns every thread
  agent.ts                     defineAgent({ model: 'claude-code/opus', approval, limits })
  instructions.md
  tools/<name>.ts              defineTool (file name = tool name, snake_case)
  skills/<name>/SKILL.md       or skills/<name>.ts → sharedSkill('<name>') from lib/skills
  subagents/<name>/            one folder per specialist, same layout
    agent.ts                   defineAgent({ description, model: 'codex/gpt-6.2-sol@medium' })
    connections/shopify.ts     export default shopifyConnection({ store })
lib/                           shared: rules.md, brand/, skills/
design/                        the design kit: kit.css, kit.json, fonts and logos
```

A minimal specialist:

```ts
// agent/subagents/web-researcher/agent.ts
import { defineAgent } from '@crew/sdk/define';

export default defineAgent({
  label: 'Web researcher',
  description: 'Researches the public web and X and returns a sourced report.',
  model: 'claude-code/sonnet@high',
  permissions: 'read-only',
  webAccess: true,
});
```

The rules:

- **`model` is `<engine>/<model>[@reasoning]`.** The one difference from eve,
  because Crew runs on the official CLIs. See [engines](docs/engines.md).
- **One level of delegation.** The lead gets one tool per specialist
  (`web_researcher(message)`). A specialist sees only the brief, not the
  lead's conversation, and does not delegate further. Asked again in the same
  thread, it continues its own session there.
- **Subagents inherit nothing.** Shared pieces are factories from `@crew/kit`
  used in a one-line file, so an allow-list cannot drift. Only `lib/rules.md`
  and `lib/brand/` go to every agent (brand documents as a read-only
  `context/brand/` in each session).
- **Artifacts are optional.** Agents answer in messages. They may save long
  work with `save_artifact`, and show it with `show_preview`.
- **Approvals are code.** An agent's `approval({ toolName, input })` returns
  `'user-approval'` to pause a call for you, or `'deny'`. See
  [security](docs/security.md).
- **A team needs nothing installed.** When its files import `@crew/sdk`,
  `@crew/kit` or `zod` and its repo lacks them, Crew supplies its own.

### Connections

`@crew/kit` has ready-made connections: **Shopify** (reads, and changes that
wait for approval), a guarded headless **browser**, **X search**, **Studio**
uploads, **Meta ads**, **DataForSEO** and **Google Search Console**. Details,
sign-in and limits: [docs/connections.md](docs/connections.md).

### Designs

Agents design in Crew: ads in story and feed formats, posters, page mockups.
A design is a board of fixed-size HTML frames that belongs to a thread. The
agent puts frames on it with `put_design_frames`, looks at them with
`render_design` (headless Chrome, `CREW_CHROME_PATH` if it is not found), and
reads your edits back with `get_design`. You see every frame live in the
thread and under **Designs**, move them around, change their text and export
PNGs. Images from the web a frame shows are fetched by the Crew server, with
its address checks, for the artboard, exports and renders alike: opening a
design never has your Mac ask for an address an agent chose.

Every frame is drawn with the team's design kit, the `design/` folder next to
`crew.config.ts`:

- `design/kit.css`: `@font-face` rules, custom properties and base styles.
  Its relative `url(...)` paths stay inside `design/`. Frames name those files `kit/<file>`
  (`kit/fonts/brand.woff2`).
- The text toolbar comes from the custom properties: `--font-<name>` (fonts),
  `--type-<pixels>` (sizes) and `--color-<name>: #rrggbb` (colours). Or list
  the choices exactly in `design/kit.json`:
  `{ "fonts": [{ "label", "value" }], "sizes": [...], "colors": [{ "label", "value", "hex" }] }`.
- A font can carry its face: `{ "label", "value", "style": "italic", "weight": 300 }`.
  The toolbar sets family, style and weight together and recognises a font by
  all three, so a serif that only comes as an italic at 300 stays that face.
  Left out, they are taken from the family's `@font-face` rule when it has
  exactly one.
- The column grid, in `design/kit.json` too:
  `"grid": { "color": "#rrggbb", "breakpoints": [{ "minWidth", "columns", "gutter", "margin" }] }`
  (pixels; a frame uses the last breakpoint its width reaches). **Grid** (or
  G) on the artboard shows it over every frame; it is never in an export or a
  render, and agents are told its columns per width.
- For stylesheets the team already keeps in its repository, use
  `"css": ["../../packages/brand/colors.css", ...]` in
  `design/kit.json`, paths relative to `design/`. They are read in order, then
  `design/kit.css` if there is one (or where the list names `kit.css`). A
  `url(...)` is relative to the stylesheet it is in; frames name a file
  outside `design/` `kit/src-<short hash of its folder>/<file>`.
  Shared stylesheets and their assets must stay inside the repository, even
  after following symlinks. Crew uses the team folder when there is no
  repository and skips Git markers at or above the home directory. For a
  GitHub-synced team, Crew uses the whole commit snapshot. Hidden files
  including `.git` and `.env` are excluded. Stylesheets must be `.css` and
  local assets must be fonts or images.
- List shared stylesheets in `kit.json`. Crew ignores CSS `@import`
  directives. The combined stylesheets have a 500 KB limit, and Crew skips
  files that exceed the kit's limits or fail its path checks with a warning
  in the conductor log.

Without a `design/` folder Crew uses a plain kit: system fonts, a few neutral
colours, a size scale and a 12-column grid. `crew/design/` is a small example.

`get_design` with `saveTo` writes each frame as a page in the agent's
`drafts/`; `keys` limits it (or the html it returns) to some frames, and only
those count as read when the agent puts frames back over your edits.

## Safe by default

- Each agent works only in its own session folder, with Crew's own engine
  sign-ins: never your personal settings, skills, MCP servers or history.
- No shell, only the tools an agent needs, and a shared deny list for
  secrets and system folders.
- Agents with a connection (store, ads, customer data) get no web search or
  fetch unless their `agent.ts` sets `webAccess: true`, so that data stays in.
- Code agents work in an OS-sandboxed clone without network or credentials,
  and open pull requests. They never merge.
- The local API listens on 127.0.0.1 only and needs a token.

Known gap: Codex's sandbox may not block reads outside its folder. The full
picture:
[docs/security.md](docs/security.md).

## Terminal

```sh
pnpm crew ask "Which products are out of stock?"      # new thread, follows it live
pnpm crew send <threadId> "Answer to your question…"   # --session <id> to step in
pnpm crew resume <threadId>                            # after a restart
pnpm crew status                                       # threads, what waits on you, who is working
pnpm crew show <threadId>
pnpm crew approve <id>                                 # or: deny <id>
pnpm crew info                                         # what Crew found in the team folder
pnpm crew translate web-researcher claude-code         # what an agent becomes per engine
```

## Repo

```
apps/conductor     local server: sessions, subagent calls, approvals, events, SQLite, WebSocket
apps/mac           Electron + React app (display only, no agent logic)
apps/ios           native iPhone app, SwiftUI (display only; see apps/ios/README.md)
crew/              the example team: a GM and a Web researcher
packages/sdk       @crew/sdk: defineAgent, defineTool, defineCrew and the team loader
packages/kit       @crew/kit: ready-made connections
packages/protocol  shared types for events and the API
packages/ui        the Crew design system (see its README)
scripts/crew.ts    the `pnpm crew` command
deploy/            systemd units for a shared conductor on a server
docs/              engines, security, connections, server setup
```

## Configuration

- **A shared server**: Team screen → Where Crew runs → **Server**, enter its
  address (for example `crew.example.com`) and **Connect**. Sign-in opens in
  your browser. Setting one up: [docs/server-briefing.md](docs/server-briefing.md).
- `~/.crew/app.json` (the installed app): the team, extra environment for the
  conductor (`"env": { "SHOPIFY_STORE": "…" }`), or a conductor elsewhere
  (`{ "conductorUrl": "https://…", "token": "…" }`). A conductor that is
  already running (`pnpm conductor`) is used as it is.
- `CREW_TEAM_DIR`: the team folder.
- `CREW_HOME`: moves all Crew data (default `~/.crew`).
- `CREW_STEERING=off`: messages wait for the turn to end instead of steering it.
- `SHOPIFY_STORE`: overrides the team's store.
- `CREW_CHROME_PATH`: the Chrome or Chromium that renders design frames.

Everything lives in `~/.crew`: `crew.db` (threads, turns, events), `designs/`, `sessions/`,
`engines/` (sign-ins), `teams/`, `logs/`. After a crash or restart, interrupted
threads show under **Needs you** with Resume.

## Troubleshooting

- **"Electron failed to install correctly"**: Electron's installer sometimes
  fails to unpack under Node 26. Unzip the cached download by hand:
  `cd node_modules/.pnpm/electron@*/node_modules/electron && mkdir -p dist && unzip -q ~/Library/Caches/electron/*/electron-v*-darwin-arm64.zip -d dist && printf 'Electron.app/Contents/MacOS/Electron' > path.txt`
- **The app opens as plain Node**: some terminals set `ELECTRON_RUN_AS_NODE=1`.
  `pnpm app` clears it.
- **Shopify stopped working**: its authentication expired. Sign in again in
  **Settings → Connections**, or on a server with `shopify store auth` (see
  [docs/connections.md](docs/connections.md)).
- **Dev only**: `CREW_SHARED_ENGINE_HOME=1` reuses your personal Claude Code,
  Codex and Grok sign-in instead of Crew's own folders. Agents may then see your
  personal skills and settings. Don't use it for real work.
