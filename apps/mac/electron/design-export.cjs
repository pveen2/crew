// A design frame drawn for an export: its page (with every file inside it as a data: URL) in an
// offscreen window at a scale of 1, so the PNG has the frame's own pixel size, with its fonts.
//
// The page cannot run scripts or reach the network, and cannot show anything of this Mac: the one
// file: address that loads is the page itself (a data: URL is too small for long frames), every
// other request but data: files is refused, as are sub-frames, every navigation (a meta refresh to
// a local file would otherwise end up in the PNG; CSP does not govern navigation) and new windows.

const { randomUUID } = require('node:crypto');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const DESIGN_EXPORT_PARTITION = 'crew-design-export';
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline' data:; media-src data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`;

/** Whether the export session lets a request through: the page being drawn, and data: files in it. */
function exportRequestAllowed(details, page) {
  const url = String(details.url || '');
  if (details.resourceType === 'mainFrame') return page !== null && sameAddress(url, page);
  if (details.resourceType === 'subFrame' || details.resourceType === 'object') return false;
  return /^data:/i.test(url);
}

function sameAddress(a, b) {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

/** The page drawn right now (one at a time, see renderDesignFrame), the only file: address allowed. */
let currentPage = null;
let guarded = false;
/** Draws queued one after another, whoever asks: the request filter above knows one page at a time. */
let drawing = Promise.resolve();

/**
 * Draws one frame's page; resolves PNG bytes. `electron`: { BrowserWindow, session }. Draws run one
 * at a time: two at once would let one draw's page through for the other, or shut the other's page
 * out once the first had loaded (and each is a full-size page in memory).
 */
function renderDesignFrame(electron, html, width, height) {
  const run = drawing.then(() => drawOne(electron, html, width, height));
  drawing = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Pooled offscreen window reused across consecutive frame exports (idle-closed after 15s). */
let pooledWin = null;
let pooledCtor = null;
let poolIdleTimer = null;

function releasePooledWindow() {
  if (poolIdleTimer) {
    clearTimeout(poolIdleTimer);
    poolIdleTimer = null;
  }
  const win = pooledWin;
  pooledWin = null;
  pooledCtor = null;
  try {
    if (win && (!win.isDestroyed || !win.isDestroyed())) win.destroy();
  } catch {}
}

function schedulePoolCleanup() {
  if (poolIdleTimer) clearTimeout(poolIdleTimer);
  poolIdleTimer = setTimeout(releasePooledWindow, 15_000);
  poolIdleTimer.unref?.();
}

function acquireWindow(BrowserWindow, width, height) {
  if (poolIdleTimer) {
    clearTimeout(poolIdleTimer);
    poolIdleTimer = null;
  }
  if (pooledWin && pooledCtor === BrowserWindow && (!pooledWin.isDestroyed || !pooledWin.isDestroyed())) {
    pooledWin.setContentSize(width, height);
    return pooledWin;
  }
  releasePooledWindow();
  const win = new BrowserWindow({
    show: false,
    width,
    height,
    useContentSize: true,
    frame: false,
    enableLargerThanScreen: true,
    backgroundColor: '#ffffff',
    webPreferences: { offscreen: true, partition: DESIGN_EXPORT_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  const refuse = (e) => e.preventDefault();
  win.webContents.on('will-navigate', refuse);
  win.webContents.on('will-frame-navigate', refuse);
  win.webContents.on('will-redirect', refuse);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-attach-webview', refuse);
  win.webContents.setFrameRate(30);
  pooledWin = win;
  pooledCtor = BrowserWindow;
  return win;
}

async function drawOne(electron, html, width, height) {
  const { BrowserWindow, session } = electron;
  const ses = session.fromPartition(DESIGN_EXPORT_PARTITION);
  if (!guarded) {
    guarded = true;
    ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !exportRequestAllowed(details, currentPage) }));
    ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  }
  const page = html.replace(/<head>/i, `<head>${CSP}`);
  // A folder of its own, so the name cannot be guessed or raced by another program on this Mac.
  const dir = await mkdtemp(join(tmpdir(), 'crew-design-export-'));
  const file = join(dir, `${randomUUID()}.html`);
  await writeFile(file, page, { mode: 0o600 });
  const win = acquireWindow(BrowserWindow, width, height);
  currentPage = pathToFileURL(file).href;
  let failed = false;
  try {
    await win.loadFile(file);
    // Loaded: nothing else may come in as a page, not even this one again.
    currentPage = null;
    // Offscreen pages draw at the display's scale (2 on a Retina Mac): zoomed out by as much, in a
    // window as much smaller, the page still lays out at the frame's size and one CSS pixel is one
    // pixel of the PNG.
    const dpr = Number(await win.webContents.executeJavaScript('devicePixelRatio', true)) || 1;
    win.webContents.setZoomFactor(dpr !== 1 ? 1 / dpr : 1);
    win.setContentSize(Math.ceil(width / dpr), Math.ceil(height / dpr));
    // Fonts and images decoded, and a frame painted at the final size.
    // A frame that never paints (very tall pages can stall the offscreen compositor) still gets captured after a while.
    await Promise.race([
      win.webContents.executeJavaScript(
        `Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode().catch(() => {}))]).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))`,
        true,
      ),
      new Promise((resolve) => setTimeout(resolve, 8000)),
    ]);
    // The page is still the one written above: a navigation that got past the guards fails the export.
    if (!sameAddress(win.webContents.getURL(), pathToFileURL(file).href)) throw new Error('The frame tried to leave its page.');
    let image = await win.webContents.capturePage({ x: 0, y: 0, width, height });
    const size = image.getSize();
    if (size.width !== width || size.height !== height) image = image.resize({ width, height, quality: 'best' });
    return new Uint8Array(image.toPNG());
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    currentPage = null;
    if (failed) releasePooledWindow();
    else schedulePoolCleanup();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

module.exports = { DESIGN_EXPORT_PARTITION, exportRequestAllowed, renderDesignFrame };
