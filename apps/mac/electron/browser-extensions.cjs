// 1Password in the browser tab: the owner's password manager where they sign in to sites.
//
// The browser tab is an Electron <webview>, which runs Chrome extensions only in part. Here:
// - Install: the owner adds 1Password in Settings → Browser tab. Its package comes from the Chrome Web
//   Store, its signature is checked against 1Password's own key (crx.cjs), and it is unpacked under
//   Crew's app folder (~/Library/Application Support/Crew/BrowserExtensions, which agents cannot
//   read or write). Updates are checked once a day and used from the next start.
// - Run: electron-chrome-extensions adds the extension APIs Electron lacks (tabs, windows, the
//   toolbar action and its popup, context menus, notifications). Its preload runs only in the
//   extension's own pages and service worker, never in a web page.
// - The 1Password app: native-messaging.cjs. 1Password only answers a signed app the owner added
//   in 1Password → Settings → Browser (an installed Crew release, not a checkout).
//
// Only the extensions in EXTENSIONS can be installed. Each one sees every page in the browser tab
// (that is how a password manager fills a form), so the list is kept to ones the owner trusts.
//
// Agents never use this browser: theirs is a separate headless one (@crew/kit/browser), with no
// saved logins and no extensions.

const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { ElectronChromeExtensions } = require('electron-chrome-extensions');
const { openCrx } = require('./crx.cjs');
const { installNativeMessaging } = require('./native-messaging.cjs');

/** The extensions the owner can add. */
const EXTENSIONS = [
  {
    id: 'aeblfdkhhhdcdjpifhhbdiojplfjncoa',
    name: '1Password',
    // What the owner does once, in the 1Password app, before the extension can unlock with it.
    setup: 'In 1Password, open Settings → Browser and add Crew under "Connect with 1Password in the browser". Then unlock 1Password.',
  },
];
const KNOWN = new Map(EXTENSIONS.map((e) => [e.id, e]));
const DAY = 24 * 60 * 60_000;
const MAX_CRX = 100 * 1024 * 1024;

const isWebUrl = (url) => /^https?:\/\//i.test(url);

/** Compares Chrome extension versions ("8.12.48.25"): -1, 0 or 1. */
function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * @param {object} o
 * @param {Electron.Session} o.session     the browser tab's session
 * @param {string} o.userData              app.getPath('userData')
 * @param {(url: string) => void} o.openWebUrl  opens a web page in the browser tab of the window in front
 * @param {(url: string) => void} o.openExternal
 * @param {() => Electron.WebContents[]} o.appContents  the app's own windows, to tell them of changes
 * @param {(event: Electron.IpcMainInvokeEvent) => boolean} o.fromAppFrame  the call comes from the app itself
 * @param {boolean} o.appSigned  a signed release, which 1Password's app agrees to talk to
 * @param {typeof import('electron')} o.electron
 */
function setupBrowserExtensions({ session: ses, userData, openWebUrl, openExternal, appContents, fromAppFrame: fromApp, appSigned, electron }) {
  const { BrowserWindow, net, ipcMain } = electron;
  const root = join(userData, 'BrowserExtensions');
  const stateFile = join(root, 'state.json');
  const log = (m) => console.error(`[crew] browser extensions: ${m}`);

  /** { [id]: { version, checkedAt } }: what is installed (the folder is root/id/version). */
  const readState = () => {
    try {
      return JSON.parse(readFileSync(stateFile, 'utf8'));
    } catch {
      return {};
    }
  };
  const writeState = (state) => {
    mkdirSync(root, { recursive: true });
    writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n');
  };
  /** The version running now, per extension (an update waits for the next start). */
  const loaded = new Map();
  /** An install, update or removal in progress, per extension. */
  const busy = new Map();

  // ---- the extension APIs (electron-chrome-extensions) ----

  /** Web pages an extension asked to open, waiting for their browser tab to attach. */
  const pendingTabs = [];

  const extensions = new ElectronChromeExtensions({
    session: ses,
    // chrome.tabs.create: a web page opens in the browser tab, an extension page in a window of its own.
    async createTab(details) {
      const url = typeof details.url === 'string' ? details.url : '';
      if (isWebUrl(url)) return await openWebTab(url);
      if (!extensionUrlOf(url)) throw new Error('Crew opens only web pages and the extension\'s own pages.');
      const win = extensionWindow(url, {});
      return [win.webContents, win];
    },
    async createWindow(details) {
      const url = Array.isArray(details.url) ? details.url[0] : details.url;
      if (typeof url !== 'string' || !extensionUrlOf(url)) {
        if (typeof url === 'string' && isWebUrl(url)) openWebUrl(url);
        throw new Error('Crew opens windows only for the extension\'s own pages.');
      }
      const win = extensionWindow(url, details);
      extensions.addTab(win.webContents, win);
      return win;
    },
    removeTab(tab, win) {
      // A tab of an extension window: the window goes with it. Browser tabs are the app's to close.
      if (win && !win.isDestroyed() && ownWindows.has(win)) win.close();
    },
    removeWindow(win) {
      if (ownWindows.has(win) && !win.isDestroyed()) win.close();
    },
  });

  const nativeMessaging = installNativeMessaging(extensions, { userData, log });

  /** chrome-extension://<id>/… of an installed extension: its origin, or null. */
  function extensionUrlOf(url) {
    try {
      const u = new URL(url);
      return u.protocol === 'chrome-extension:' && loaded.has(u.hostname) ? u.origin : null;
    } catch {
      return null;
    }
  }

  /** Windows Crew made for an extension's pages (its welcome page, a window it asked for). */
  const ownWindows = new Set();
  function extensionWindow(url, details) {
    const win = new BrowserWindow({
      width: Math.min(Math.max(Number(details.width) || 960, 320), 1600),
      height: Math.min(Math.max(Number(details.height) || 720, 240), 1200),
      title: KNOWN.get(new URL(url).hostname)?.name ?? 'Extension',
      autoHideMenuBar: true,
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false },
    });
    ownWindows.add(win);
    win.once('closed', () => ownWindows.delete(win));
    void win.loadURL(url);
    return win;
  }

  /** Opens a web page in the browser tab and resolves with its tab once it attaches (attachTab). */
  function openWebTab(url) {
    return new Promise((resolve, reject) => {
      const entry = {
        url,
        resolve,
        timer: setTimeout(() => {
          pendingTabs.splice(pendingTabs.indexOf(entry), 1);
          reject(new Error('The page opened outside Crew.'));
        }, 5000),
      };
      pendingTabs.push(entry);
      openWebUrl(url);
    });
  }

  /**
   * Pages of the browser session that are not browser tabs: the extension's popup, windows and
   * background pages. They stay on the extension's own pages: a web link opens in the browser tab
   * (where its address shows) instead of in a window without one.
   */
  electron.app.on('web-contents-created', (_e, contents) => {
    if (contents.session !== ses || contents.getType() === 'webview') return;
    // A web page's own pop-up (a sign-in window): main.cjs looks after it.
    if (contents.opener && isWebUrl(contents.opener.url || '')) return;
    contents.setWindowOpenHandler(({ url }) => {
      if (isWebUrl(url)) openWebUrl(url);
      else if (extensionUrlOf(url)) extensionWindow(url, {});
      else if (/^mailto:/i.test(url)) openExternal(url);
      return { action: 'deny' };
    });
    const stay = (e) => {
      if (!e.isMainFrame || extensionUrlOf(e.url)) return;
      e.preventDefault();
      if (isWebUrl(e.url)) openWebUrl(e.url);
    };
    contents.on('will-frame-navigate', stay);
    contents.on('will-redirect', stay);
  });

  // The popup lives in its own window; ⌘W there closes it like Esc.
  extensions.on('browser-action-popup-created', (popup) => {
    popup.browserWindow?.webContents.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && input.meta && input.key.toLowerCase() === 'w') {
        e.preventDefault();
        popup.destroy();
      }
    });
  });

  // ---- install, update, remove ----

  /** Downloads the extension from the Chrome Web Store and unpacks it. Returns its version. */
  async function download(id) {
    const query = new URLSearchParams({ response: 'redirect', prodversion: process.versions.chrome, acceptformat: 'crx3', x: `id=${id}&uc` });
    const res = await net.fetch(`https://clients2.google.com/service/update2/crx?${query}`);
    if (!res.ok) throw new Error(`The Chrome Web Store answered ${res.status}.`);
    if (Number(res.headers.get('content-length') || 0) > MAX_CRX) throw new Error('The download is too large.');
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('The Chrome Web Store sent nothing. Try again later.');
    if (buf.length > MAX_CRX) throw new Error('The download is too large.');
    const { zip, key } = openCrx(buf, id);
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.tmp-${randomBytes(6).toString('hex')}`);
    const zipFile = `${tmp}.zip`;
    try {
      writeFileSync(zipFile, zip);
      mkdirSync(tmp);
      // The archive is the publisher's, as signed (openCrx): macOS's own unzip.
      await new Promise((resolve, reject) =>
        execFile('/usr/bin/ditto', ['-x', '-k', zipFile, tmp], { timeout: 120_000 }, (err) => (err ? reject(err) : resolve())),
      );
      const manifestFile = join(tmp, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
      if (typeof manifest.version !== 'string' || !/^\d+(\.\d+){0,3}$/.test(manifest.version)) throw new Error('The package has no version.');
      // The key gives the extension its own ID in Crew, as in Chrome. Updates are Crew's to fetch.
      manifest.key = key;
      delete manifest.update_url;
      writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
      const target = join(dir, manifest.version);
      rmSync(target, { recursive: true, force: true });
      renameSync(tmp, target);
      return manifest.version;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(zipFile, { force: true });
    }
  }

  /** The newest version on the Chrome Web Store, or null when it has none newer than `current`. */
  async function newerVersion(id, current) {
    const query = new URLSearchParams({ prodversion: process.versions.chrome, acceptformat: 'crx3', x: `id=${id}&v=${current}&uc` });
    const res = await net.fetch(`https://clients2.google.com/service/update2/crx?${query}`);
    if (!res.ok) return null;
    const xml = await res.text();
    const check = /<updatecheck\b[^>]*>/.exec(xml)?.[0] ?? '';
    const version = /\bversion="([\d.]+)"/.exec(check)?.[1];
    return /\bstatus="ok"/.test(check) && version && compareVersions(version, current) > 0 ? version : null;
  }

  async function load(id, version) {
    const dir = join(root, id, version);
    const ext = await ses.extensions.loadExtension(dir, { allowFileAccess: false });
    if (ext.id !== id) {
      ses.extensions.removeExtension(ext.id);
      throw new Error(`Loaded ${ext.id} instead of ${id}.`);
    }
    loaded.set(id, version);
  }

  function run(id, job) {
    if (busy.has(id)) return busy.get(id);
    const p = job().finally(() => {
      busy.delete(id);
      changed();
    });
    busy.set(id, p);
    changed();
    return p;
  }

  /** Settings → Add. Resolves with an error message, or null. */
  function install(id) {
    if (!KNOWN.has(id)) return Promise.resolve('Crew cannot add that extension.');
    return run(id, async () => {
      try {
        const version = await download(id);
        if (loaded.has(id)) {
          ses.extensions.removeExtension(id);
          loaded.delete(id);
        }
        await load(id, version);
        const state = readState();
        state[id] = { version, checkedAt: Date.now() };
        writeState(state);
        pruneVersions(id, version);
        return null;
      } catch (err) {
        log(`install ${id}: ${err.message}`);
        return `Could not add ${KNOWN.get(id).name}: ${err.message}`;
      }
    });
  }

  /** Settings → Remove. Its saved data (sign-in, settings) goes with it. */
  function remove(id) {
    if (!KNOWN.has(id)) return Promise.resolve('Not an extension Crew knows.');
    return run(id, async () => {
      nativeMessaging.closeAll(id);
      // Its windows (welcome page, popup) go with it.
      for (const win of electron.BrowserWindow.getAllWindows()) {
        try {
          if (!win.isDestroyed() && new URL(win.webContents.getURL()).origin === `chrome-extension://${id}`) win.destroy();
        } catch {}
      }
      if (loaded.has(id)) ses.extensions.removeExtension(id);
      loaded.delete(id);
      const state = readState();
      delete state[id];
      writeState(state);
      rmSync(join(root, id), { recursive: true, force: true });
      await ses.clearStorageData({ origin: `chrome-extension://${id}` }).catch(() => {});
      return null;
    });
  }

  /** Old versions go once a newer one is in use. */
  function pruneVersions(id, keep) {
    try {
      for (const name of readdirSync(join(root, id))) if (name !== keep) rmSync(join(root, id, name), { recursive: true, force: true });
    } catch {}
  }

  /** At start: load what is installed, then look for an update (at most once a day). */
  async function start() {
    const state = readState();
    for (const [id, entry] of Object.entries(state)) {
      if (!KNOWN.has(id) || typeof entry?.version !== 'string') continue;
      if (!existsSync(join(root, id, entry.version, 'manifest.json'))) {
        log(`${id} ${entry.version} is missing; add it again in Settings`);
        continue;
      }
      try {
        await load(id, entry.version);
        pruneVersions(id, entry.version);
      } catch (err) {
        log(`load ${id}: ${err.message}`);
      }
    }
    changed();
    for (const [id, entry] of Object.entries(state)) {
      if (!loaded.has(id) || Date.now() - (entry.checkedAt || 0) < DAY) continue;
      void run(id, async () => {
        try {
          const next = await newerVersion(id, entry.version);
          const version = next ? await download(id) : entry.version;
          const fresh = readState();
          if (fresh[id]) {
            fresh[id] = { version, checkedAt: Date.now() };
            writeState(fresh);
          }
        } catch (err) {
          log(`update ${id}: ${err.message}`);
        }
      });
    }
  }

  // ---- tabs and the toolbar ----

  /**
   * An app window: extensions see it as a browser window from the start, as in Chrome. Without one,
   * 1Password's first run (chrome.windows.getCurrent) gets null and stops before its welcome page.
   * The library adds a window only with its first tab, so its store is told directly.
   */
  function attachWindow(win) {
    try {
      extensions.ctx.store.addWindow(win);
    } catch (err) {
      log(`window: ${err.message}`);
    }
  }

  /** A browser tab attached (main.cjs did-attach-webview): extensions now see it as a tab. */
  function attachTab(guest, win, src) {
    extensions.addTab(guest, win);
    const i = pendingTabs.findIndex((p) => p.url === src);
    if (i >= 0) {
      const [entry] = pendingTabs.splice(i, 1);
      clearTimeout(entry.timer);
      entry.resolve([guest, win]);
    }
  }

  /** The browser tab on screen: what an extension's popup fills in. */
  function selectTab(tabId) {
    const tab = electron.webContents.fromId(tabId);
    if (!tab || tab.session !== ses || tab.getType() !== 'webview') return;
    try {
      extensions.selectTab(tab);
    } catch {}
  }

  /** An action's icon for a tab, as a data URL (the extension sets it, e.g. locked or unlocked). */
  async function iconFor(id, tabId) {
    try {
      const res = await extensions.api.browserAction.handleCRXRequest(
        new Request(`crx://extension-icon/${id}/32/2${tabId ? `?tabId=${tabId}` : ''}`),
      );
      if (!res.ok) return null;
      return `data:image/png;base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
    } catch {
      return null;
    }
  }

  /** For Settings and the toolbar: every extension Crew knows, and its state for this tab. */
  async function info(tabId) {
    const state = readState();
    const actions = extensions.api.browserAction.getState().actions;
    return Promise.all(
      EXTENSIONS.map(async (e) => {
        const running = loaded.get(e.id) ?? null;
        const action = running ? actions.find((a) => a.id === e.id) : undefined;
        const tab = action && tabId ? action.tabs?.[tabId] : undefined;
        return {
          id: e.id,
          name: e.name,
          setup: e.setup,
          version: running,
          // Downloaded, used from the next start.
          nextVersion: state[e.id]?.version && state[e.id].version !== running ? state[e.id].version : null,
          busy: busy.has(e.id),
          appSigned,
          action: action
            ? {
                title: tab?.title ?? action.title ?? e.name,
                icon: await iconFor(e.id, tabId),
                badge: tab?.text ?? action.text ?? '',
                badgeColor: tab?.color ?? action.color ?? null,
              }
            : null,
        };
      }),
    );
  }

  /** Opens an extension's popup under its button. `rect` is the button, in the window's content. */
  function openPopup(id, tabId, rect) {
    if (!loaded.has(id)) return;
    const tab = electron.webContents.fromId(tabId);
    if (!tab || tab.session !== ses) return;
    const r = rect && typeof rect === 'object' ? rect : {};
    const num = (v) => (Number.isFinite(v) ? Math.round(v) : 0);
    selectTab(tabId);
    extensions.api.browserAction.activateClick({
      eventType: 'click',
      extensionId: id,
      tabId,
      anchorRect: { x: num(r.x), y: num(r.y), width: num(r.width), height: num(r.height) },
    });
  }

  /** The extensions' items for the right-click menu in a browser tab. */
  function contextMenuItems(guest, params) {
    try {
      return extensions.getContextMenuItems(guest, params);
    } catch {
      return [];
    }
  }

  // The app's windows hear when an action changes (icon, badge) or an extension comes or goes.
  let queued = false;
  function changed() {
    if (queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      for (const contents of appContents()) contents.send('crew:browser-extensions-changed');
    }, 50);
  }
  const browserAction = extensions.api.browserAction;
  const onUpdate = browserAction.onUpdate.bind(browserAction);
  browserAction.onUpdate = () => {
    onUpdate();
    changed();
  };

  // ---- the app's calls (preload.cjs → crewHost) ----

  ipcMain.handle('crew:browser-extensions', (event, tabId) => (fromApp(event) ? info(Number.isInteger(tabId) ? tabId : undefined) : []));
  ipcMain.handle('crew:browser-extension-install', (event, id) => (fromApp(event) ? install(id) : 'Not allowed.'));
  ipcMain.handle('crew:browser-extension-remove', (event, id) => (fromApp(event) ? remove(id) : 'Not allowed.'));
  ipcMain.handle('crew:browser-extension-popup', (event, id, tabId, rect) => {
    if (fromApp(event) && Number.isInteger(tabId)) openPopup(id, tabId, rect);
  });
  ipcMain.handle('crew:browser-tab-active', (event, tabId) => {
    if (fromApp(event) && Number.isInteger(tabId)) selectTab(tabId);
  });

  return {
    start,
    attachWindow,
    attachTab,
    contextMenuItems,
    /** A page that may use the browser session's permissions it asks for (clipboard): an installed extension's own. */
    isExtensionOrigin: (origin) => Boolean(extensionUrlOf(`${origin}/`)),
    stop: () => nativeMessaging.closeAll(),
  };
}

module.exports = { setupBrowserExtensions, EXTENSIONS, compareVersions };
