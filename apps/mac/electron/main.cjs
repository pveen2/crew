// Electron main process. Holds no agent logic: it opens a window and tells
// the renderer where the conductor is.
//
// Two ways to run:
// - From a checkout (`pnpm app`, or Crew.app from `pnpm install-app`): updates
//   are a git pull of main, see updateFromGit below.
// - Installed from the DMG (app.isPackaged): updates come from GitHub Releases
//   through electron-updater, see releaseUpdates below.

const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, Notification, session, shell, nativeTheme, webContents } = require('electron');
const { setupPageNotes } = require('./page-notes.cjs');
// 1Password in the browser tab (browser-extensions.cjs). Required before the app is ready: the
// extension library registers its icon scheme then.
const { setupBrowserExtensions } = require('./browser-extensions.cjs');
// Comments on a page in the browser tab (page-notes.cjs).
const pageNotes = setupPageNotes({ ipcMain, webContents });
const { execFile, execFileSync, spawn } = require('node:child_process');
const { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { lookup: dnsLookup } = require('node:dns');
const { isIP } = require('node:net');
const http = require('node:http');
const https = require('node:https');
const { brotliDecompressSync, gunzipSync, inflateSync } = require('node:zlib');
const { pathToFileURL } = require('node:url');
const { createTeams } = require('./team.cjs');
const { installRelease } = require('./self-update.cjs');
const { ensureAccess, accessToken, forgetAccess, loginEmail, resetAccess, signOut } = require('./access.cjs');
const { createServer } = require('node:http');

// "Sign in with Google" buttons ask the browser for its own account picker (FedCM) when it says it
// has one. Electron says so but shows no picker, so a click did nothing. Without FedCM, Google opens
// its sign-in pop-up instead (see browserWindowOpen). Set before the app is ready.
app.commandLine.appendSwitch('disable-features', 'FedCm');

const CREW_HOME = process.env.CREW_HOME || join(homedir(), '.crew');
const APP_FILE = join(__dirname, '..', 'dist', 'index.html');
// Unpackaged (`electron .`), so the Dock shows Electron's icon unless we set ours.
// assets/icon.png is the app icon inset to the macOS icon grid (824 in 1024).
// The path works from electron/ (a checkout) and build/ (the bundled main in the DMG).
const ICON = join(__dirname, '..', 'electron', 'assets', 'icon.png');
const PRELOAD = join(__dirname, 'preload.cjs');
/**
 * Optional settings in ~/.crew/app.json:
 *   teamDir       the team folder the built-in conductor runs (default: the example team)
 *   env           extra environment for the built-in conductor, e.g. { "SHOPIFY_STORE": "…" }
 *   conductorUrl  + token: use a conductor elsewhere (a server) instead
 *   lastServer    the server last chosen on the Team screen, kept when switching back to this Mac
 *                 (+ lastServerToken: its token, if it had one)
 *   defaultModel  the lead's model for new threads, e.g. "codex/gpt-6.2-sol@high" (Settings);
 *                 sent with each new thread, so it also works with a conductor elsewhere
 *   linkTarget    where a web link clicked in a thread opens: "crew" (the browser tab), "browser"
 *                 (the system browser), or unset to ask each time
 */
const SETTINGS_FILE = join(CREW_HOME, 'app.json');

/** True only for the app's own document (the built file or the dev server), never any other page. */
function isAppUrl(raw) {
  try {
    const url = new URL(raw);
    url.hash = '';
    url.search = '';
    if (process.env.CREW_RENDERER_URL) return url.origin === new URL(process.env.CREW_RENDERER_URL).origin;
    return url.href === pathToFileURL(APP_FILE).href;
  } catch {
    return false;
  }
}

function readSettings() {
  try {
    return existsSync(SETTINGS_FILE) ? JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) : {};
  } catch (err) {
    console.error(`[crew] ${SETTINGS_FILE}: ${err.message}`);
    return {};
  }
}

function writeSettings(settings) {
  mkdirSync(CREW_HOME, { recursive: true });
  writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
}

function conductorInfo() {
  // A conductor elsewhere (a server): CREW_CONDUCTOR_URL + CREW_CONDUCTOR_TOKEN, or ~/.crew/app.json.
  if (process.env.CREW_CONDUCTOR_URL && process.env.CREW_CONDUCTOR_TOKEN) {
    return { url: process.env.CREW_CONDUCTOR_URL, token: process.env.CREW_CONDUCTOR_TOKEN };
  }
  const settings = readSettings();
  // A server behind Cloudflare Access needs no token: the Access login is the credential.
  if (settings.conductorUrl) return { url: String(settings.conductorUrl).replace(/\/+$/, ''), token: String(settings.token ?? '') };
  // Otherwise the conductor on this Mac.
  try {
    const info = JSON.parse(readFileSync(join(CREW_HOME, 'conductor.json'), 'utf8'));
    return { url: `http://127.0.0.1:${info.port}`, token: info.token };
  } catch {
    return null;
  }
}

// The installed app brings its own conductor (Resources/runtime, built by
// scripts/build-runtime.mjs) and runs it on Electron's built-in Node, so
// nothing but the app is needed. It starts with the app, unless a conductor is
// already running (pnpm conductor, Crew.app from a checkout) or the settings
// point at one elsewhere, and it stops when the app quits.
let conductorChild = null;

function conductorRunning() {
  try {
    const { pid } = JSON.parse(readFileSync(join(CREW_HOME, 'conductor.json'), 'utf8'));
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** PATH as a login shell sees it: Finder starts apps with a bare PATH, and the agent CLIs live in the owner's. */
function loginPath() {
  try {
    const out = execFileSync(process.env.SHELL || '/bin/zsh', ['-lc', 'printf %s "$PATH"'], { encoding: 'utf8', timeout: 10_000 });
    return out.split('\n').at(-1) || process.env.PATH;
  } catch {
    return process.env.PATH;
  }
}

const RUNTIME = join(process.resourcesPath || '', 'runtime');
let cachedPath = null;
const teams = createTeams({
  crewHome: CREW_HOME,
  readSettings,
  writeSettings,
  env: () => ({ ...process.env, PATH: (cachedPath ??= loginPath()) }),
  exampleDir: join(RUNTIME, 'crew'),
});

/** True when this app runs its own conductor (installed, and not pointed elsewhere). */
function ownsConductor() {
  return app.isPackaged && !process.env.CREW_CONDUCTOR_URL && !readSettings().conductorUrl;
}

let launchInFlight = null;
function startConductor() {
  launchInFlight ??= launchConductor().finally(() => { launchInFlight = null; });
  return launchInFlight;
}

async function launchConductor() {
  if (!ownsConductor() || conductorChild || conductorRunning()) return;
  const settings = readSettings();
  const logs = join(CREW_HOME, 'logs');
  mkdirSync(logs, { recursive: true });
  const team = teams.config();
  // A GitHub team needs Crew's clone before the first start (later starts reuse it).
  if (team.kind === 'github') {
    try {
      await teams.ensureClone(team);
    } catch (err) {
      console.error(`[crew] ${err.message}`);
    }
  }
  if (conductorRunning()) return;
  const log = openSync(join(logs, 'conductor.log'), 'a');
  try {
    conductorChild = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', join(RUNTIME, 'apps', 'conductor', 'src', 'main.ts')],
      {
        cwd: RUNTIME,
        env: {
          ...process.env,
          ...(settings.env && typeof settings.env === 'object' ? settings.env : {}),
          ELECTRON_RUN_AS_NODE: '1',
          PATH: (cachedPath ??= loginPath()),
          CREW_TEAM_DIR: process.env.CREW_TEAM_DIR || teams.teamDir(team),
          // A GitHub team: the conductor keeps it on the branch's latest commit
          // (snapshots behind a symlink). Never a folder team or a CREW_TEAM_DIR
          // override: those run as they are, and an inherited 1 is overridden.
          ...(team.kind === 'github' && !process.env.CREW_TEAM_DIR
            ? {
                CREW_TEAM_AUTO_UPDATE: '1',
                CREW_TEAM_CLONE: teams.cloneDir(team.repo),
                CREW_TEAM_SNAPSHOTS: teams.snapshotsDir(team.repo, team.branch),
                CREW_TEAM_REMOTE: 'origin',
                CREW_TEAM_BRANCH: team.branch,
              }
            : { CREW_TEAM_AUTO_UPDATE: '0' }),
        },
        stdio: ['ignore', log, log],
      },
    );
  } finally {
    closeSync(log);
  }
  const child = conductorChild;
  child.once('error', (err) => console.error('[crew] conductor:', err.message));
  child.once('close', (code) => {
    console.error(`[crew] conductor exited (${code}); see ${join(logs, 'conductor.log')}`);
    if (conductorChild === child) conductorChild = null;
  });
}

/** Stops this app's conductor and waits for it (it stops running turns first; they can be resumed). */
function stopConductor() {
  const child = conductorChild;
  if (!child) return Promise.resolve();
  conductorChild = null;
  return new Promise((done) => {
    child.once('exit', () => done());
    child.kill('SIGTERM');
    setTimeout(done, 15_000);
  });
}

async function restartConductor() {
  await stopConductor();
  await startConductor();
}

app.on('before-quit', () => {
  // The conductor stops its running turns on SIGTERM; they can be resumed later.
  conductorChild?.kill('SIGTERM');
  // The 1Password app's helper, if an extension had it running.
  browserExtensions?.stop();
});

// The Team screen.
ipcMain.handle('crew:team-info', async () => ({ supported: ownsConductor(), ...(await teams.info()) }));
ipcMain.handle('crew:team-set', async (_e, next) => {
  if (!ownsConductor()) return 'Only the installed Crew app runs its own team. From a checkout, set CREW_TEAM_DIR in .env.local.';
  try {
    await teams.set(next);
    await restartConductor();
    return null;
  } catch (err) {
    return String(err.message || err);
  }
});
ipcMain.handle('crew:team-choose-folder', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  const r = await dialog.showOpenDialog(win, { title: 'Choose the team folder', properties: ['openDirectory'], message: 'The folder with agent/agent.ts, for example the crew folder in your repo.' });
  return r.canceled ? null : r.filePaths[0] ?? null;
});

// A sign-in running on a server (an engine or Shopify) may send the browser back
// to 127.0.0.1:<port>, where the CLI listens, but on the server. Listen on
// that port on this Mac for a while and pass the address on to the server.
const relays = new Map();
ipcMain.handle('crew:login-relay', async (event, port, loginId) => {
  const frame = event.senderFrame;
  if (!frame || frame.parent || !isAppUrl(frame.url)) return 'Not allowed.';
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || typeof loginId !== 'string') return 'Bad sign-in.';
  const info = conductorInfo();
  if (!info) return 'Not connected to the server.';
  relays.get(port)?.close();
  const server = createServer(async (req, res) => {
    const text = `http://127.0.0.1:${port}${req.url}`;
    let ok = false;
    try {
      // Crew switched conductors since this relay was made: send nothing to the old one.
      if (conductorInfo()?.url !== info.url) throw new Error('switched');
      const token = accessToken();
      const r = await fetch(`${info.url}/api/logins/${encodeURIComponent(loginId)}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${info.token}`, ...(token ? { 'cf-access-token': token } : {}) },
        body: JSON.stringify({ text }),
      });
      ok = r.ok;
    } catch {}
    res.writeHead(ok ? 200 : 502, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Crew</title><body style="font:16px -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:90vh"><div style="text-align:center"><h2>${ok ? 'Done' : 'That did not work'}</h2><p>${ok ? 'You can close this tab and go back to Crew.' : 'Go back to Crew and try again.'}</p></div>`);
    if (ok) setTimeout(() => server.close(), 1000);
  });
  relays.set(port, server);
  setTimeout(() => server.close(), 15 * 60_000).unref();
  server.on('close', () => relays.get(port) === server && relays.delete(port));
  return await new Promise((resolve) => {
    server.once('error', (err) => resolve(`Could not listen on port ${port} for the sign-in: ${err.message}`));
    server.listen(port, '127.0.0.1', () => resolve(null));
  });
});

// Where Crew runs: on this Mac (its own conductor) or on a server.
function serverUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    if (u.protocol !== 'https:' || !u.hostname.includes('.') || u.pathname.replace(/\/+$/, '') || u.search) return null;
    return u.origin;
  } catch {
    return null;
  }
}

// Settings → Default model: the lead's model for new threads, or none for the team's agent.ts.
ipcMain.handle('crew:default-model', () => {
  const ref = readSettings().defaultModel;
  return typeof ref === 'string' ? ref : '';
});
ipcMain.handle('crew:default-model-set', (event, ref) => {
  const frame = event.senderFrame;
  if (!frame || frame.parent || !isAppUrl(frame.url)) return;
  const value = typeof ref === 'string' ? ref.trim() : '';
  // `<engine>/<model>[@effort]`; the conductor checks it again when a thread starts.
  if (value && !/^(claude-code|codex|grok|antigravity)\/[\w.:-]+(@(low|medium|high|xhigh|max))?$/.test(value)) return;
  const settings = readSettings();
  if (value) settings.defaultModel = value;
  else delete settings.defaultModel;
  writeSettings(settings);
});

ipcMain.handle('crew:where-info', () => {
  if (process.env.CREW_CONDUCTOR_URL) return { mode: 'server', url: process.env.CREW_CONDUCTOR_URL, fixed: true };
  const s = readSettings();
  // lastServer: the server chosen before, so switching back to it needs no typing.
  const lastServer = s.conductorUrl ?? s.lastServer ?? null;
  return s.conductorUrl
    ? { mode: 'server', url: s.conductorUrl, lastServer, fixed: !app.isPackaged }
    : { mode: 'local', url: null, lastServer, fixed: !app.isPackaged };
});
ipcMain.handle('crew:where-set', async (event, next) => {
  const frame = event.senderFrame;
  if (!frame || frame.parent || !isAppUrl(frame.url)) return 'Not allowed.';
  if (!app.isPackaged || process.env.CREW_CONDUCTOR_URL) return 'From a checkout, set this with CREW_CONDUCTOR_URL.';
  const settings = readSettings();
  const url = next?.mode === 'server' ? serverUrl(next.url) : null;
  if (next?.mode === 'server' && !url) return 'Enter the server address, for example crew.example.com.';
  // From here on, sign-ins and relays for the old conductor are over, before anything waits.
  resetAccess();
  for (const relay of relays.values()) {
    relay.close();
    relay.closeAllConnections();
  }
  if (next?.mode === 'server') {
    // A token set by hand stays (or comes back) only for the server it was set for.
    const token =
      serverUrl(settings.conductorUrl) === url ? settings.token : serverUrl(settings.lastServer) === url ? settings.lastServerToken : undefined;
    settings.conductorUrl = url;
    settings.lastServer = url;
    if (token) settings.token = token;
    else delete settings.token;
    delete settings.lastServerToken;
    writeSettings(settings);
    await stopConductor();
  } else {
    if (settings.conductorUrl) {
      settings.lastServer = settings.conductorUrl;
      if (settings.token) settings.lastServerToken = settings.token;
      else delete settings.lastServerToken;
    }
    delete settings.conductorUrl;
    delete settings.token;
    writeSettings(settings);
    await startConductor().catch((err) => console.error('[crew] conductor:', err.message));
  }
  // Reconnect from scratch against the new conductor, in a new window: the
  // preload's local-conductor abilities (Start conductor) are fixed per window.
  const old = BrowserWindow.fromWebContents(event.sender);
  const bounds = old?.getBounds();
  let route;
  try {
    route = new URL(old?.webContents.getURL() ?? '').hash;
  } catch {}
  const win = createWindow(route);
  if (bounds) win.setBounds(bounds);
  old?.destroy();
  return null;
});

const BROWSER_PARTITION = 'persist:crew-browser';
const isWebUrl = (url) => /^https?:\/\//i.test(url);

// Sites where the owner signs in go to their own browser, which has their password manager
// and passkeys; Google also refuses sign-in in embedded browsers. Everything else opens in
// the browser tab.
const SIGN_IN_HOSTS = ['accounts.google.com'];
function needsOwnBrowser(url) {
  try {
    const { hostname } = new URL(url);
    return SIGN_IN_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

// Notifications from the app: what waits on the owner, a DM, an agent that finished. Kept until
// clicked or replaced (macOS drops a Notification that is garbage collected before it is clicked).
const notifications = new Map();
/** The call comes from the app's own top frame (not a preview iframe or the browser tab). */
function fromAppFrame(event) {
  const frame = event.senderFrame;
  return Boolean(frame && !frame.parent && isAppUrl(frame.url));
}
ipcMain.handle('crew:notify', (event, n) => {
  if (!fromAppFrame(event)) return;
  if (!Notification.isSupported() || !n || typeof n.title !== 'string') return;
  const tag = String(n.tag ?? '');
  notifications.get(tag)?.close();
  const note = new Notification({ title: n.title.slice(0, 200), body: String(n.body ?? '').slice(0, 400), silent: false });
  const sender = event.sender;
  note.on('click', () => {
    notifications.delete(tag);
    const win = BrowserWindow.fromWebContents(sender);
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    sender.send('crew:notification-click', tag);
  });
  note.on('close', () => notifications.get(tag) === note && notifications.delete(tag));
  notifications.set(tag, note);
  note.show();
});
/** All notifications go: a new page (sign-out, another server, a reload) or a closed window. */
function clearNotifications() {
  for (const note of notifications.values()) note.close();
  notifications.clear();
}
ipcMain.handle('crew:badge', (event, count) => {
  if (!fromAppFrame(event)) return;
  const n = Math.max(0, Math.floor(Number(count) || 0));
  app.setBadgeCount(n);
});

ipcMain.handle('crew:open-external', (event, url) => {
  const frame = event.senderFrame;
  if (!frame || frame.parent || !isAppUrl(frame.url)) return;
  if (typeof url === 'string' && isWebUrl(url)) return shell.openExternal(url);
});

/** What Pin may fetch from the web for a board: images, and short videos. */
const PIN_MEDIA = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm']);
const MAX_PIN_MEDIA = 25 * 1024 * 1024;
/** A host name for this Mac or its network: Pin never fetches those (a doc must not reach into the LAN). */
function isLocalName(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan');
}
/**
 * An address on this Mac, its network, or not routable on the internet: v4, v6, and v4 inside v6
 * in any spelling (::ffff:127.0.0.1 and ::ffff:7f00:1 alike).
 */
function isPrivateIp(ip) {
  let a = ip.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = /^(?:0{0,4}:){0,4}:?(?:0{0,4}:)?ffff:(?:([\d.]+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(a);
  if (mapped) a = mapped[1] ?? [parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255, parseInt(mapped[3], 16) >> 8, parseInt(mapped[3], 16) & 255].join('.');
  if (isIP(a) === 4) {
    const [x, y] = a.split('.').map(Number);
    return x === 0 || x === 10 || x === 127 || x >= 224 || (x === 100 && y >= 64 && y < 128) || (x === 169 && y === 254) || (x === 172 && y >= 16 && y < 32) || (x === 192 && y === 168);
  }
  // Any other v6: everything under ::/96 (unspecified, loopback, v4-compatible in any spelling),
  // unique-local, link-local and multicast.
  return isIP(a) !== 6 || a.startsWith('::') || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || a.startsWith('ff');
}
const PRIVATE = 'Images on this Mac or its network cannot be pinned.';
/**
 * DNS for Pin's requests: refuses a name that resolves to a private address. It runs when the
 * request connects, so the address checked is the address used (no second, different answer).
 */
function publicLookup(hostname, options, cb) {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return cb(err);
    if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) return cb(Object.assign(new Error(PRIVATE), { code: 'EPRIVATE' }));
    if (options && options.all) cb(null, addresses);
    else cb(null, addresses[0].address, addresses[0].family);
  });
}
/**
 * One GET, no cookies, no redirects followed; the response streams. Its own agents, never the global
 * one: Node's proxy support (NODE_USE_ENV_PROXY) would resolve the host itself, past publicLookup.
 */
const pinAgents = { 'http:': new http.Agent(), 'https:': new https.Agent() };
function getOnce(url, signal) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const headers = { accept: 'image/*,video/mp4,video/webm;q=0.8', 'accept-encoding': 'identity', 'user-agent': 'Crew' };
    const req = mod.get(url, { agent: pinAgents[url.protocol], lookup: publicLookup, signal, headers }, resolve);
    req.on('error', reject);
  });
}
/**
 * An image or video on the web, for Pin: a doc's images come from other sites, which seldom let a
 * page read them. Fetched with Node (not the browser session: no cookies), up to 25 MB, in 30
 * seconds in all. Redirects are followed by hand and every hop is checked, so a public link cannot
 * lead into this Mac or its network.
 */
ipcMain.handle('crew:fetch-media', async (event, url) => {
  const frame = event.senderFrame;
  if (!frame || frame.parent || !isAppUrl(frame.url)) throw new Error('Not allowed');
  if (typeof url !== 'string' || !isWebUrl(url)) throw new Error('Only web images can be pinned.');
  const signal = AbortSignal.timeout(30_000);
  let target = new URL(url);
  let res;
  for (let hop = 0; ; hop++) {
    const host = target.hostname.replace(/^\[|\]$/g, '');
    // A name for this Mac or its network, or an address (no lookup runs for one): checked here.
    if (isLocalName(host) || (isIP(host) && isPrivateIp(host))) throw new Error(PRIVATE);
    res = await getOnce(target, signal);
    const next = res.statusCode >= 300 && res.statusCode < 400 ? res.headers.location : undefined;
    if (!next) break;
    res.destroy();
    if (hop >= 5) throw new Error('The site redirected too many times.');
    target = new URL(next, target);
    if (!isWebUrl(target.href)) throw new Error('Only web images can be pinned.');
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    res.destroy();
    throw new Error(`The site answered ${res.statusCode}.`);
  }
  const mime = String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!PIN_MEDIA.has(mime) || Number(res.headers['content-length'] ?? 0) > MAX_PIN_MEDIA) {
    res.destroy();
    if (!PIN_MEDIA.has(mime)) throw new Error(mime ? `That is ${mime}; only PNG, JPEG, GIF, WebP, MP4 and WebM can be pinned.` : 'That is not an image.');
    throw new Error('That file is larger than 25 MB.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > MAX_PIN_MEDIA) {
      res.destroy();
      throw new Error('That file is larger than 25 MB.');
    }
    chunks.push(chunk);
  }
  // Asked for as is, but a server may still compress: undo it, within the same size limit.
  let data = Buffer.concat(chunks);
  const encoding = String(res.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  if (encoding !== 'identity') {
    const opts = { maxOutputLength: MAX_PIN_MEDIA };
    if (encoding === 'gzip' || encoding === 'x-gzip') data = gunzipSync(data, opts);
    else if (encoding === 'deflate') data = inflateSync(data, opts);
    else if (encoding === 'br') data = brotliDecompressSync(data, opts);
    else throw new Error(`The site sent it encoded as ${encoding}.`);
  }
  const name = decodeURIComponent(target.pathname.split('/').pop() || 'image').slice(0, 120);
  return { mime, name, data: data.toString('base64') };
});

/**
 * The menu bar: Electron's own, plus ⌘T (File → New Tab: a browser tab in the open thread) and ⌘W. That is File → Close Tab, which closes the doc or
 * browser tab open in the window (the app decides); with none open, the window closes.
 */
function setMenu() {
  const isMac = process.platform === 'darwin';
  const newTab = {
    label: 'New Tab',
    accelerator: 'CmdOrCtrl+T',
    click: (_item, win) => {
      if (win && !win.isDestroyed() && isAppUrl(win.webContents.getURL())) win.webContents.send('crew:new-tab');
    },
  };
  const closeTab = {
    label: 'Close Tab',
    accelerator: 'CmdOrCtrl+W',
    click: (_item, win) => {
      if (!win || win.isDestroyed()) return;
      // A page that is not the app (it failed to load): no tabs to close, so the window.
      if (isAppUrl(win.webContents.getURL())) win.webContents.send('crew:close-tab');
      else win.close();
    },
  };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(isMac ? [{ role: 'appMenu' }] : []),
      { label: 'File', submenu: [newTab, closeTab, { label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W', role: 'close' }] },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
      // macOS puts its menu search here.
      { role: 'help', submenu: [{ label: 'Crew on GitHub', click: () => shell.openExternal('https://github.com/pveen2/crew') }] },
    ]),
  );
}

ipcMain.handle('crew:close-window', (event) => {
  if (!fromAppFrame(event)) return;
  BrowserWindow.fromWebContents(event.sender)?.close();
});

/** Extensions in the browser tab (1Password); set up when the app is ready. */
let browserExtensions = null;
/** What an installed extension's own pages may use: copying a password from its popup. */
const EXTENSION_PERMISSIONS = new Set(['clipboard-sanitized-write']);
function isExtensionPage(url) {
  try {
    return Boolean(browserExtensions?.isExtensionOrigin(new URL(url).origin));
  } catch {
    return false;
  }
}

/**
 * The browser tab's session: pages get no permissions (camera, notifications, location, …). Only an
 * installed extension's own pages may write to the clipboard.
 */
function hardenBrowserSession() {
  const ses = session.fromPartition(BROWSER_PARTITION);
  ses.setPermissionRequestHandler((_wc, permission, callback, details) =>
    callback(EXTENSION_PERMISSIONS.has(permission) && isExtensionPage(details?.requestingUrl ?? '')),
  );
  ses.setPermissionCheckHandler((_wc, permission, origin) => EXTENSION_PERMISSIONS.has(permission) && isExtensionPage(origin));
  // Pages see Chrome, as the browser underneath is: Google turns away sign-ins from a browser that
  // says it is Electron (or an app), and some sites show less to one.
  const ua = ses.getUserAgent().replace(new RegExp(` (Electron|${app.getName().replace(/\W/g, '\\$&')})/\\S+`, 'g'), '');
  ses.setUserAgent(ua);
}

/** A page's pop-up (window.open with a size): sign-in with Google, Apple, Microsoft and the like. */
const POPUP_OPTIONS = {
  width: 520,
  height: 680,
  minWidth: 320,
  minHeight: 240,
  autoHideMenuBar: true,
  webPreferences: { partition: BROWSER_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
};

/**
 * New windows from a page in the browser tab. A pop-up ("Continue with Google") opens as a small
 * window of its own, still linked to the page that opened it, so the sign-in can hand its result
 * back; as a tab it would be cut off from that page. Links to a new tab open in a browser tab, and
 * cmd-click goes to the system browser, as in the rest of the app.
 */
function browserWindowOpen(openUrl) {
  return ({ url, disposition }) => {
    if (isWebUrl(url)) {
      if (disposition === 'new-window') return { action: 'allow', overrideBrowserWindowOptions: POPUP_OPTIONS };
      if (disposition === 'background-tab') shell.openExternal(url);
      else openUrl(url);
    } else if (/^mailto:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  };
}

/**
 * A pop-up window from the browser tab: web pages only, its address in the title (it has no address
 * bar), and 1Password can fill it. Its own pop-ups get the same.
 */
function watchPopup(popup, openUrl) {
  const contents = popup.webContents;
  const title = () => {
    try {
      const host = new URL(contents.getURL()).host;
      popup.setTitle(`${host} — ${contents.getTitle()}`);
    } catch {}
  };
  contents.on('page-title-updated', (e) => {
    e.preventDefault();
    title();
  });
  contents.on('did-navigate', title);
  contents.setWindowOpenHandler(browserWindowOpen(openUrl));
  contents.on('did-create-window', (child) => watchPopup(child, openUrl));
  const onlyWeb = (e) => {
    if (!e.isMainFrame || isWebUrl(e.url)) return;
    e.preventDefault();
    if (/^mailto:/i.test(e.url)) shell.openExternal(e.url);
  };
  contents.on('will-frame-navigate', onlyWeb);
  contents.on('will-redirect', onlyWeb);
  contents.on('context-menu', (_e, params) => showContextMenu(popup, contents, params, openUrl, true));
  browserExtensions?.attachTab(contents, popup);
}

/** The app's package.json (in the DMG, with what the release build added, like crewSigned). */
function appPackage() {
  try {
    return JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
  } catch {
    return {};
  }
}

/** The app's windows (not a page that failed to load in one). */
function appWindows() {
  return BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && isAppUrl(w.webContents.getURL()));
}

/** A web page an extension opens: in the browser tab of the window in front, as a clicked link would. */
function openInFrontWindow(url) {
  const win = appWindows().find((w) => w.isFocused()) ?? appWindows()[0];
  if (!win || needsOwnBrowser(url)) return void shell.openExternal(url);
  win.webContents.send('crew:open-url', url);
}

/**
 * Where a web link clicked in a thread opens: the saved choice, or the app asks (LinkPrompt.tsx),
 * which then opens it itself. `openInCrew` opens it in the browser tab.
 */
function chooseLinkTarget(win, url, openInCrew) {
  const saved = readSettings().linkTarget;
  if (saved === 'browser') return shell.openExternal(url);
  if (saved === 'crew') return openInCrew(url);
  win.webContents.send('crew:ask-url', url);
}
/** "Always do this" in the link prompt: 'crew', 'browser', or null to ask again. */
ipcMain.handle('crew:link-target-set', (event, target) => {
  if (!fromAppFrame(event)) return;
  const settings = readSettings();
  if (target === 'crew' || target === 'browser') settings.linkTarget = target;
  else delete settings.linkTarget;
  writeSettings(settings);
});

/**
 * Right-click: a web link opens in the system browser or the browser tab, or is copied; the browser
 * tab (`inBrowserTab`) can also hand its page to the system browser. Text gets copy and paste.
 */
function showContextMenu(win, contents, params, openInCrew, inBrowserTab = false) {
  const items = [];
  const link = params.linkURL;
  if (link && isWebUrl(link)) {
    items.push(
      { label: 'Open Link in Browser', click: () => shell.openExternal(link) },
      // Sign-in pages always go to the system browser (needsOwnBrowser).
      ...(needsOwnBrowser(link) ? [] : [{ label: 'Open Link in Crew', click: () => openInCrew(link) }]),
      { label: 'Copy Link', click: () => clipboard.writeText(link) },
      { type: 'separator' },
    );
  }
  // An extension's own items (1Password: fill, generate a password), as in Chrome.
  if (inBrowserTab) {
    const extensionItems = browserExtensions?.contextMenuItems(contents, params) ?? [];
    if (extensionItems.length) items.push(...extensionItems, { type: 'separator' });
  }
  const { editFlags } = params;
  if (params.isEditable) {
    items.push(
      { role: 'cut', enabled: editFlags.canCut },
      { role: 'copy', enabled: editFlags.canCopy },
      { role: 'paste', enabled: editFlags.canPaste },
      { role: 'selectAll' },
      { type: 'separator' },
    );
  } else if (params.selectionText) {
    items.push({ role: 'copy' }, { type: 'separator' });
  }
  if (inBrowserTab) {
    const page = contents.getURL();
    if (isWebUrl(page)) {
      items.push(
        { label: 'Back', enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
        { label: 'Reload', click: () => contents.reload() },
        { label: 'Open Page in Browser', click: () => shell.openExternal(page) },
        { label: 'Copy Page Link', click: () => clipboard.writeText(page) },
      );
    }
  }
  while (items.length && items[items.length - 1].type === 'separator') items.pop();
  if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
}

/** `openHash`: the route to open (a replaced window keeps its own). */
function createWindow(openHash) {
  const win = new BrowserWindow({
    icon: ICON,
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 600,
    title: 'Crew',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 13 }, // centred in the 40px title bar (app.css .titlebar, --cr-height-titlebar)
    vibrancy: 'sidebar',
    visualEffectState: 'followWindow',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: PRELOAD,
      additionalArguments: ownsConductor() ? ['--crew-local-conductor'] : [],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: true, // the browser tab in the preview panel
    },
  });

  // Extensions (1Password) see the window from the start, before its first browser tab.
  browserExtensions?.attachWindow(win);

  // Notifications can show someone's DM, and their click goes to the page that made them: they
  // go when that page does (sign-out, another server, a reload) or the window closes.
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) clearNotifications();
  });
  win.on('closed', clearNotifications);

  // Web links open in the browser tab of the preview panel, as in T3 Code. Cmd-click (a background
  // tab) still opens the system browser, and so does a link when no thread is on screen.
  const openUrl = (url) => (needsOwnBrowser(url) ? shell.openExternal(url) : win.webContents.send('crew:open-url', url));
  // A link clicked in the app itself (a message, not a preview) asks where to open, unless the owner
  // chose for good: the browser tab has no password manager unless the owner added 1Password
  // (Settings → Browser tab), and no passkeys of the Mac's own.
  const askUrl = (url) => (needsOwnBrowser(url) ? shell.openExternal(url) : chooseLinkTarget(win, url, openUrl));
  win.webContents.setWindowOpenHandler(({ url, disposition, frameName }) => {
    if (/^https?:/.test(url)) {
      if (disposition === 'background-tab') shell.openExternal(url);
      // A link in a preview (PreviewPanel.tsx prepareHtml) opens in the browser tab as before.
      else if (frameName === 'crew-preview') openUrl(url);
      else askUrl(url);
    } else if (/^mailto:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // The window only ever shows the app.
  const guard = (e, url) => {
    if (isAppUrl(url)) return;
    e.preventDefault();
    if (/^https?:/.test(url)) askUrl(url);
  };
  win.webContents.on('context-menu', (_e, params) => showContextMenu(win, win.webContents, params, openUrl));
  win.webContents.on('will-navigate', guard);
  win.webContents.on('will-redirect', guard);
  win.webContents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame) return guard(e, e.url);
    // A preview iframe is a srcdoc document. A link clicked inside it would load the page into
    // the frame, and most sites refuse to be framed, which leaves the preview blank.
    if (/^https?:/.test(e.url)) {
      e.preventDefault();
      openUrl(e.url);
    }
  });

  // The browser tab is a <webview> in its own persistent session (sign-ins stay), with no preload
  // and no Node, and only web pages.
  // Preferences are rebuilt rather than trusted: the <webview> attributes could ask for more.
  // (With 1Password added, the extension library's preload is registered on the session, but it only
  // acts in the extension's own pages, never in a web page: browser-extensions.cjs.)
  /** Each attaching tab's first address, in order, for did-attach-webview. */
  const attaching = [];
  win.webContents.on('will-attach-webview', (e, prefs, params) => {
    if (params.partition !== BROWSER_PARTITION || !isWebUrl(params.src || '')) {
      e.preventDefault();
      return;
    }
    attaching.push(params.src);
    for (const key of ['preload', 'enableBlinkFeatures', 'disableBlinkFeatures', 'additionalArguments']) delete prefs[key];
    Object.assign(prefs, {
      partition: BROWSER_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
    });
  });
  win.webContents.on('did-attach-webview', (_e, guest) => {
    pageNotes.watchKeys(guest, win.webContents);
    // Extensions see it as a tab (1Password fills it); one an extension opened gets its tab.
    browserExtensions?.attachTab(guest, win, attaching.shift());
    guest.on('context-menu', (_ev, params) => showContextMenu(win, guest, params, openUrl, true));
    // ⌘T and ⌘W in a browser tab: a page could take the keys before the menu sees them, so they are caught here.
    guest.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown' || !input.meta || input.shift || input.alt || input.control) return;
      const channel = { t: 'crew:new-tab', w: 'crew:close-tab' }[input.key.toLowerCase()];
      if (!channel) return;
      e.preventDefault();
      if (!input.isAutoRepeat && !win.isDestroyed()) win.webContents.send(channel);
    });
    // A page's new tab becomes another browser tab in the panel, a pop-up (sign-in) a small window.
    guest.setWindowOpenHandler(browserWindowOpen(openUrl));
    guest.on('did-create-window', (popup) => watchPopup(popup, openUrl));
    // The page itself stays on web pages, also after a redirect. Its own iframes may be about:blank.
    const onlyWeb = (e) => {
      if (!e.isMainFrame || isWebUrl(e.url)) return;
      e.preventDefault();
      if (/^mailto:/i.test(e.url)) shell.openExternal(e.url);
    };
    guest.on('will-frame-navigate', onlyWeb);
    // A sign-in page reached from inside the tab also goes to the owner's own browser.
    guest.on('will-navigate', (e) => {
      if (!needsOwnBrowser(e.url)) return;
      e.preventDefault();
      shell.openExternal(e.url);
    });
    guest.on('will-redirect', onlyWeb);
  });

  const hash = openHash ?? process.env.CREW_OPEN ?? '';
  if (process.env.CREW_RENDERER_URL) win.loadURL(process.env.CREW_RENDERER_URL + hash);
  else win.loadFile(APP_FILE, { hash: hash.replace(/^#/, '') });

  // Development aid: CREW_SNAPSHOT=/path.png captures the window after load and quits.
  if (process.env.CREW_SNAPSHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        require('node:fs').writeFileSync(process.env.CREW_SNAPSHOT, img.toPNG());
        app.quit();
      }, Number(process.env.CREW_SNAPSHOT_DELAY || 2500));
    });
  }
  return win;
}

// Updates. The renderer asks `crew:update-check` for an UpdateInfo or null and
// calls `crew:update-apply` when the owner clicks the sidebar's update button.
//   { badge, title, stopsAgents }  shown on the button
// apply resolves with an error message, or null once it is under way.
// `crew:update-check-now` (Settings → Updates) asks GitHub right away:
//   { version, update, note }  this version, a waiting update or null, and why
//   none can be offered (a checkout off main, GitHub unreachable), or null

// From a checkout (only when opened from Crew.app, see scripts/install-app.sh):
// an update is a fast-forward pull of main. Exit code 75 tells the launcher to
// reinstall dependencies and start everything again, the conductor included.
const REPO = join(__dirname, '..', '..', '..');
const RESTART_CODE = 75;
const git = (...args) =>
  new Promise((resolve, reject) =>
    execFile('git', args, { cwd: REPO, timeout: 60_000 }, (err, out) => (err ? reject(err) : resolve(out.trim()))),
  );

const updateFromGit = {
  async check() {
    if (!process.env.CREW_LAUNCHER) return null;
    try {
      if ((await git('rev-parse', '--abbrev-ref', 'HEAD')) !== 'main') return null;
      if (await git('status', '--porcelain')) return null;
      await git('fetch', '--quiet', 'origin', 'main');
      const count = Number(await git('rev-list', '--count', 'HEAD..origin/main'));
      if (!count) return null;
      return { badge: String(count), title: `${count} new change${count === 1 ? '' : 's'} on main. Click to update and restart.`, stopsAgents: true };
    } catch {
      return null;
    }
  },
  async checkNow() {
    let version = app.getVersion();
    try {
      version = `${version} (${await git('rev-parse', '--short', 'HEAD')})`;
    } catch {}
    if (!process.env.CREW_LAUNCHER) return { version, update: null, note: 'Crew runs from a checkout here. Update it with git pull.' };
    try {
      const branch = await git('rev-parse', '--abbrev-ref', 'HEAD');
      if (branch !== 'main') return { version, update: null, note: `The checkout is on ${branch}. Crew only updates itself on main.` };
      if (await git('status', '--porcelain')) return { version, update: null, note: 'The checkout has changes that are not committed. Commit or discard them to update.' };
      await git('fetch', '--quiet', 'origin', 'main');
    } catch (err) {
      return { version, update: null, note: `Could not check: ${String(err.message || err).split('\n')[0]}` };
    }
    const update = await this.check();
    return { version, update, note: null };
  },
  async apply() {
    try {
      // The offer may be older than a branch switch: only ever move main, and only a clean one.
      const branch = await git('rev-parse', '--abbrev-ref', 'HEAD');
      if (branch !== 'main') return `The checkout is on ${branch} now. Crew only updates itself on main.`;
      if (await git('status', '--porcelain')) return 'The checkout has changes that are not committed. Commit or discard them to update.';
      await git('pull', '--ff-only', '--quiet', 'origin', 'main');
    } catch (err) {
      return String(err.message || err);
    }
    app.exit(RESTART_CODE);
    return null;
  },
};

// Installed from the DMG: GitHub Releases of this repo (electron-builder's
// publish setting writes the feed into the app). Clicking Update Crew installs
// the new version and restarts into it, like any Mac app. A build signed with
// a Developer ID uses Apple's updater (downloaded in the background, installed
// on restart); an unsigned build installs it itself (self-update.cjs). The
// built-in conductor stops for the restart, so running agents stop too.
const releaseUpdates = (() => {
  let updater = null;
  let available = null; // electron-updater's UpdateInfo for a newer version
  let ready = null; // version downloaded by Apple's updater (signed builds)
  const pkg = (() => {
    try {
      return JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
    } catch {
      return {};
    }
  })();
  const signed = pkg.crewSigned === true;
  const repo = pkg.crewRepo || 'pveen2/crew';

  function start() {
    ({ autoUpdater: updater } = require('electron-updater'));
    updater.autoDownload = signed;
    updater.autoInstallOnAppQuit = signed;
    // Releases are plain versions (v0.1.7). A local build such as 0.1.6-local.1 would otherwise
    // look only for "local" pre-releases and never offer an update.
    updater.allowPrerelease = false;
    // Errors are logged once, by the 'error' handler below.
    updater.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    updater.on('update-available', (info) => {
      available = info;
    });
    updater.on('update-downloaded', (info) => {
      ready = info.version;
    });
    updater.on('error', (err) => console.error('[crew] update:', err?.message || err));
    updater.on('update-not-available', () => {
      available = null;
    });
    // A signed build downloads in the background; its failure is reported by the 'error' handler.
    const check = () =>
      updater.checkForUpdates().then(
        (r) => r?.downloadPromise?.catch(() => {}),
        () => {},
      );
    check();
    setInterval(check, 4 * 60 * 60_000);
  }

  // A newer release than this one: signed builds offer it once Apple's updater has
  // downloaded it, unsigned builds as soon as GitHub lists it.
  function waiting() {
    const version = signed ? ready : available?.version;
    if (!version) return null;
    return { badge: version, title: `Crew ${version} is out. Click to install it and restart.`, stopsAgents: ownsConductor() };
  }

  return {
    start,
    async check() {
      return waiting();
    },
    async checkNow() {
      const version = app.getVersion();
      if (!updater) return { version, update: null, note: 'Updates are not running in this copy of Crew.' };
      try {
        // Sets or clears `available` through the events above.
        const result = await updater.checkForUpdates();
        result?.downloadPromise?.catch(() => {});
        return { version, update: waiting(), note: null };
      } catch (err) {
        return { version, update: waiting(), note: `Could not reach GitHub: ${err.message || err}` };
      }
    },
    async apply() {
      try {
        if (signed && ready) {
          await stopConductor();
          setImmediate(() => updater.quitAndInstall());
          return null;
        }
        if (!available) return 'No update is waiting.';
        const info = available;
        await installRelease({
          info,
          repo,
          fetchImpl: (url) => net.fetch(url),
          logDir: join(CREW_HOME, 'logs'),
          quit: () => {
            // Stop the conductor first, so the new version starts its own on a free port.
            void stopConductor().then(() => app.quit());
          },
        });
        return null;
      } catch (err) {
        const page = available ? `https://github.com/${repo}/releases/tag/v${available.version}` : `https://github.com/${repo}/releases`;
        return `${err.message || err}\n\nYou can also download it from ${page}`;
      }
    },
  };
})();

const updates = app.isPackaged ? releaseUpdates : updateFromGit;
ipcMain.handle('crew:update-check', () => updates.check());
ipcMain.handle('crew:update-check-now', () => updates.checkNow());
let applying = null;
ipcMain.handle('crew:update-apply', () => {
  applying ??= updates.apply().finally(() => {
    applying = null;
  });
  return applying;
});

// The conductor token is handed only to the app's own top-level document.
ipcMain.handle('crew:info', async (event) => {
  const frame = event.senderFrame;
  if (!frame || frame.parent || !isAppUrl(frame.url)) return null;
  const info = conductorInfo();
  // A conductor on a server sits behind Cloudflare Access: sign in first.
  if (info && !(await ensureAccess(info.url, CREW_HOME))) return null;
  return info;
});

// The server turned the Access login away (it ran out, or the session was ended):
// forget it and sign in again in the browser.
ipcMain.handle('crew:reauth', async (event) => {
  const frame = event.senderFrame;
  if (!frame || frame.parent || !isAppUrl(frame.url)) return null;
  const info = conductorInfo();
  if (!info) return null;
  forgetAccess(info.url, CREW_HOME);
  if (!(await ensureAccess(info.url, CREW_HOME))) return null;
  // Who signed in: the app checks it is still the person on screen before resending.
  return { ...info, email: loginEmail(accessToken()) };
});

// Sign out of the server: the login is forgotten, and the window starts over with a new sign-in.
ipcMain.handle('crew:sign-out', async (event) => {
  const frame = event.senderFrame;
  if (!frame || frame.parent || !isAppUrl(frame.url)) return;
  const info = conductorInfo();
  if (!info) return;
  await signOut(info.url, CREW_HOME);
  // Give the browser a moment to end the Access session before the new sign-in opens.
  const sender = event.sender;
  setTimeout(() => !sender.isDestroyed() && sender.reload(), 2000);
});

ipcMain.handle('crew:start-conductor', async (event) => {
  const frame = event.senderFrame;
  if (!frame || frame.parent || !isAppUrl(frame.url) || !ownsConductor()) {
    throw new Error('This window cannot start a local conductor.');
  }
  await startConductor();
});

app.whenReady().then(() => {
  nativeTheme.themeSource = 'system';
  if (app.isPackaged) {
    void startConductor().catch((err) => console.error('[crew] conductor:', err.message));
    releaseUpdates.start();
  }
  if (process.platform === 'darwin') app.dock?.setIcon(ICON);
  hardenBrowserSession();
  browserExtensions = setupBrowserExtensions({
    session: session.fromPartition(BROWSER_PARTITION),
    userData: app.getPath('userData'),
    openWebUrl: openInFrontWindow,
    openExternal: (url) => void shell.openExternal(url),
    appContents: () => appWindows().map((w) => w.webContents),
    fromAppFrame,
    // A signed release: the only kind the 1Password app agrees to talk to.
    appSigned: app.isPackaged && appPackage().crewSigned === true,
    electron: require('electron'),
  });
  void browserExtensions.start().catch((err) => console.error('[crew] browser extensions:', err.message));
  setMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
