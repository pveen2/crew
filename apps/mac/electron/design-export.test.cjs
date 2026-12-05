// node --test: what the export window lets in (design-export.cjs): the one page being drawn and
// the data: files inside it. No other file of this Mac, no sub-frames, no network.

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { exportRequestAllowed, renderDesignFrame } = require('./design-export.cjs');

const PAGE = 'file:///var/folders/x/T/crew-design-export-abc/0b6c.html';

describe('Design export requests', () => {
  it('loads only the page being drawn, and only data: files in it', () => {
    assert.ok(exportRequestAllowed({ url: PAGE, resourceType: 'mainFrame' }, PAGE));
    assert.ok(exportRequestAllowed({ url: 'data:image/png;base64,AAAA', resourceType: 'image' }, PAGE));
    assert.ok(exportRequestAllowed({ url: 'data:font/woff2;base64,AAAA', resourceType: 'font' }, PAGE));
    // A meta refresh or link to a local file, or the page again once loaded.
    assert.ok(!exportRequestAllowed({ url: 'file:///etc/hosts', resourceType: 'mainFrame' }, PAGE));
    assert.ok(!exportRequestAllowed({ url: PAGE, resourceType: 'mainFrame' }, null));
    // Sub-frames of anything, even a data: page, and local files as images or styles.
    for (const resourceType of ['subFrame', 'object']) {
      assert.ok(!exportRequestAllowed({ url: 'file:///etc/hosts', resourceType }, PAGE));
      assert.ok(!exportRequestAllowed({ url: 'data:text/html,x', resourceType }, PAGE));
    }
    assert.ok(!exportRequestAllowed({ url: 'file:///Users/me/secret.png', resourceType: 'image' }, PAGE));
    assert.ok(!exportRequestAllowed({ url: PAGE, resourceType: 'image' }, PAGE));
    assert.ok(!exportRequestAllowed({ url: 'https://example.com/a.png', resourceType: 'image' }, PAGE));
  });
});

/** Electron as renderDesignFrame uses it: each window's page goes through the session's request filter, slowly. */
function fakeElectron() {
  let filter = null;
  let open = 0;
  let most = 0;
  const ses = { webRequest: { onBeforeRequest: (fn) => (filter = fn) }, setPermissionRequestHandler: () => undefined };
  class BrowserWindow {
    constructor() {
      open += 1;
      most = Math.max(most, open);
      this.url = 'about:blank';
      this.webContents = {
        on: () => undefined,
        setWindowOpenHandler: () => undefined,
        setFrameRate: () => undefined,
        setZoomFactor: () => undefined,
        executeJavaScript: async (code) => (code === 'devicePixelRatio' ? 1 : undefined),
        getURL: () => this.url,
        capturePage: async () => ({ getSize: () => ({ width: 10, height: 10 }), toPNG: () => Buffer.from('png') }),
      };
    }
    async loadFile(file) {
      const url = require('node:url').pathToFileURL(file).href;
      await new Promise((r) => setTimeout(r, 20));
      const cancel = await new Promise((r) => filter({ url, resourceType: 'mainFrame' }, (answer) => r(answer.cancel)));
      if (cancel) throw new Error('ERR_BLOCKED_BY_CLIENT');
      this.url = url;
    }
    setContentSize() {}
    destroy() {
      open -= 1;
    }
  }
  return { electron: { BrowserWindow, session: { fromPartition: () => ses } }, most: () => most };
}

describe('Design exports at the same time', () => {
  it('draws one page at a time, so neither shuts the other out', async () => {
    const fake = fakeElectron();
    const draws = await Promise.all([1, 2, 3].map(() => renderDesignFrame(fake.electron, '<html><head></head><body>x</body></html>', 10, 10)));
    assert.equal(draws.length, 3);
    for (const png of draws) assert.equal(Buffer.from(png).toString(), 'png');
    assert.equal(fake.most(), 1);
  });
});
