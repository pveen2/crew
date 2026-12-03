# Security

Crew's agents read and draft. Changes to a live system wait for the owner's
approval, and code agents work in a sandboxed clone and open pull requests;
they never merge.

## Approvals

An agent's `approval({ toolName, input })` callback (or a tool's own
`approval: 'user-approval'`) returns `'user-approval'` to pause the call, or
`'deny'`. The call waits for the owner: in the thread itself and under
**Needs you** in the app's sidebar, or `pnpm crew approve|deny <id>`.

- `approvalTitle(input)` sets the card's title (what changes, what it costs).
- `alwaysAsk: true` makes every call wait again, even after approving all in
  the thread; only **Always allow in this thread**, chosen on that tool's own
  card, lets the rest of that thread's calls of that tool through (Studio
  generations, Meta ad changes, Shopify changes).
- A tool runs in the agent's bridge process and gets nothing from the
  conductor's environment except the variables it names in `env` (for example
  `['STUDIO_MCP_TOKEN']`), on every engine.
- External MCP connections cannot be paused mid-call; they are limited with
  `tools: { allow: [...] }`.

## Per engine

- Claude Code and Grok run with `dontAsk`, no shell, and only the tools an agent
  needs; draft roles may write only in `drafts/`.
- Codex runs with a permission profile Crew writes: read-only, draft agents
  may write only in `drafts/`, plus the deny list (see below for older Codex).
- Antigravity runs with per-run settings (`--settings`, never saved): anything
  not allowed is soft-denied in headless mode, and the allow rules are reading
  the session folder, `mcp(crew/*)`, the connection's allow-listed tools and,
  for draft agents, writing in `drafts/`; shell commands, Crew's deny paths and
  (without web access) URLs are denied.

## Files and environment

- One deny list (`denyPaths()` in `apps/conductor/src/config.ts`) keeps Claude
  Code and Grok agents out of this repo (the team folder, `.env.local`), Crew's
  engine folders, `conductor.json` (the app token), `crew.db`, `~/.ssh`,
  `~/.claude`, `~/.codex`, `~/.grok`, `~/.cursor`, `~/.agents`, `~/.config` and
  `~/Library`.
- One exception, on Claude Code only: in Crew's own Claude folder
  (`engines/claude`, not a shared `~/.claude`) agents without web access may read
  `projects/<session>/tool-results/`, where Claude Code saves an answer too big
  to show and has the agent read it. Everything else there stays unreadable
  (the sign-in, `.claude.json` and any other dotted file, Claude Code's folders,
  conversation logs, memory and task results), and nothing there is writable
  (`configFolderDeny` in `apps/conductor/src/engines/claude.ts`). Such an agent
  can read other threads' saved answers, which is why agents with web access
  (who could send them out) keep the whole folder denied.
- Codex's sandbox blocks writes and network. Where the installed Codex
  supports permission profiles, Crew also gives it the deny list; with the
  older sandbox it does **not block reads**, and a Codex agent could `cat` a
  file elsewhere on disk. Containers per session are out of scope.
- Agents inherit only basic environment variables (PATH, HOME, locale, proxy
  settings); nothing from `.env.local`. Codex shells get only the core set.
- Agents with a connection get no web search or web fetch by default, so store
  and customer data cannot be sent out. An agent's `webAccess: true` turns them
  back on: never set it on an agent with store or customer data.

## Code agents

`permissions: 'code'`, Claude Code only.

- They work in their own clone of the team's code repo (`code.repo` in
  `crew.config.ts`) in `repo/` of their session folder, on a `crew/<thread>`
  branch made from the base branch at the start of the thread.
- Their shell runs only in the CLI's own OS sandbox (Seatbelt on macOS,
  bubblewrap on Linux, set to refuse to start without it and never retry
  outside it): it writes only in the session folder (not its `AGENTS.md`,
  `.claude/`, `.agents/`, `context/` or `attachments/`), reads none of the deny
  paths, has no network and gets no credentials (MCP secrets go in its MCP
  config in `~/.crew/run`, not its environment).
- Codex is not allowed: its sandbox does not block reads.
- Anything that needs a credential runs in the conductor as a Crew tool, on the
  conductor's own git directory per session (in `~/.crew/run`, with its own
  branch, no hooks, no global config), reading `repo/` only as a work tree.
  Previews and reviews use a snapshot without symlinks or tool config
  (`shopify.theme.toml`, `.claude/`):
  - `theme_preview`: Shopify CLI `theme push --development`, never the live or
    a shared theme; Theme Access password in `SHOPIFY_CLI_THEME_TOKEN`.
  - `open_pull_request`: commits, pushes the branch and opens or updates its
    pull request, which then waits for the owner.
  - `code_review`: the `code.reviewer` model reads the diff, read-only. Its
    shell may write in one empty folder outside the snapshot (its HOME and
    TMPDIR, removed after the review), so the repo's own checks can run
    (`shopify theme check` keeps config there). Each review leaves one
    `[code_review]` line in the conductor's log.
- GitHub access is a GitHub App installed on the repo (Contents and Pull
  requests read/write), with one-hour tokens passed to git in the environment,
  never in a URL or on disk; without one Crew uses `gh auth token`.
- Agents never merge: protect the base branch on GitHub.

## The browser tab

The browser tab in a thread (the Mac app's `<webview>`) is the owner's own browser. Agents never
drive it; theirs is the headless one in `@crew/kit/browser`, with no saved logins and no extensions.

- Its pages get no permissions (camera, notifications, location, …) and no preload of the app's.
- Pages see a plain Chrome user agent (no `Electron/…`), since Google refuses sign-in to browsers
  that name themselves embedded. A page's pop-up (`window.open` with a size, such as "Continue with
  Google") opens as a small window that stays linked to the page that opened it, so the sign-in can
  hand back its result. It shows web pages only, with its address in the title. Links that open a
  new tab still open in a browser tab.
- FedCM (the browser's own "Sign in with Google" account picker) is off: Electron advertises it
  but shows no picker, so Google's button did nothing. Without it, Google uses its pop-up.
- **1Password** can be added in **Settings → Browser tab** (`apps/mac/electron/browser-extensions.cjs`).
  Only the extensions listed there can be added. The package comes from the Chrome Web Store, and
  Crew checks its signature against the extension's own key (`crx.cjs`) before unpacking it under
  `~/Library/Application Support/Crew/BrowserExtensions`. Agents cannot read or write that folder.
  Updates are checked once a day and take effect on the next start.
- Like in Chrome, the extension sees and can fill every page in the browser tab.
  `electron-chrome-extensions` supplies the extension APIs Electron lacks. Its preload runs only in
  the extension's own pages and service worker, never in a web page. The extension's windows and
  popup stay on its own pages; a web link they open goes to a browser tab, where its address shows.
  Only its own pages may write to the clipboard.
- It talks to the 1Password app through native messaging (`native-messaging.cjs`). Only hosts
  whose manifest lists the extension can start, and host names are checked before they become a
  path. 1Password's helper talks only to a signed app that the owner added in 1Password → Settings →
  Browser, so a checkout signs in to the extension itself.

## The local API

The local API binds to 127.0.0.1 and needs the token from `conductor.json` as a
header (the WebSocket takes it as `?token=`). The Electron window only ever
loads the app itself, and only that page can ask for the token.

For a shared conductor on a server behind Cloudflare Access, see
[server-briefing.md](server-briefing.md).

## Known gaps

- Grok has no way to pass an MCP server's env by name, so the per-session
  bridge token sits in that session's own `.grok/config.toml`. It works for
  that session only.
- Codex agents on the older sandbox can read files outside their session
  folder (see above).
