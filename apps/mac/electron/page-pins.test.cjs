// node --test: tests browser-tab image pinning helpers, MIME sniffing, connect-time DNS validation,
// real HTTP redirect handling, data URL decoding, and context-menu gating.

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const http = require('node:http');
const { isIP } = require('node:net');
const { describe, it } = require('node:test');
const vm = require('node:vm');
const { _internals, setupPagePins } = require('./page-pins.cjs');

const {
  PAGE_PIN_SCRIPT,
  sniffMediaMime,
  decodeDataUrl,
  decodePercentBytes,
  makePublicLookup,
  refererFor,
  cookieHeaderFor,
  fetchViaBrowser,
  cleanName,
} = _internals;

function isLocalName(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan');
}
function isPrivateIp(ip) {
  let a = ip.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = /^(?:0{0,4}:){0,4}:?(?:0{0,4}:)?ffff:(?:([\d.]+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(a);
  if (mapped) a = mapped[1] ?? [parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255, parseInt(mapped[3], 16) >> 8, parseInt(mapped[3], 16) & 255].join('.');
  if (isIP(a) === 4) {
    const [x, y] = a.split('.').map(Number);
    return x === 0 || x === 10 || x === 127 || x >= 224 || (x === 100 && y >= 64 && y < 128) || (x === 169 && y === 254) || (x === 172 && y >= 16 && y < 32) || (x === 192 && y === 168);
  }
  return isIP(a) !== 6 || a.startsWith('::') || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || a.startsWith('ff');
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0xff, 0xff, 0xff]);
const WEBP = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1');
const AVIF = Buffer.from('\x00\x00\x00\x1cftypavif', 'latin1');
const MP4 = Buffer.from('\x00\x00\x00\x18ftypisom', 'latin1');
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]);

function fakeResponse(statusCode, headers, body = Buffer.alloc(0)) {
  const stream = Readable.from(body.length ? [body] : []);
  stream.statusCode = statusCode;
  stream.headers = headers;
  return stream;
}

describe('page-pins isolated script', () => {
  it('compiles cleanly as valid JavaScript', () => {
    assert.doesNotThrow(() => new vm.Script(PAGE_PIN_SCRIPT));
  });
});

describe('sniffMediaMime', () => {
  it('identifies PNG, JPEG, GIF, WebP, AVIF, MP4, WebM, TIFF, and SVG', () => {
    assert.equal(sniffMediaMime(PNG), 'image/png');
    assert.equal(sniffMediaMime(JPEG), 'image/jpeg');
    assert.equal(sniffMediaMime(GIF), 'image/gif');
    assert.equal(sniffMediaMime(WEBP), 'image/webp');
    assert.equal(sniffMediaMime(AVIF), 'image/avif');
    assert.equal(sniffMediaMime(MP4), 'video/mp4');
    assert.equal(sniffMediaMime(WEBM), 'video/webm');
    assert.equal(sniffMediaMime(Buffer.from('\x00\x00\x00\x14ftypqt  ', 'latin1')), 'video/quicktime');
    assert.equal(sniffMediaMime(Buffer.from([0x49, 0x49, 0x2a, 0x00])), 'image/tiff');
    assert.equal(sniffMediaMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'image/svg+xml');
    assert.equal(sniffMediaMime(Buffer.from('<!DOCTYPE html><html></html>')), '');
  });
});

describe('decodeDataUrl & decodePercentBytes', () => {
  it('sniffs actual bytes instead of trusting declared MIME (rejects spoofed HTML, detects mislabeled AVIF)', () => {
    const avifAsJpeg = decodeDataUrl(`data:image/jpeg;base64,${AVIF.toString('base64')}`, 'Hero');
    assert.equal(avifAsJpeg.mime, 'image/avif');
    assert.equal(avifAsJpeg.name, 'Hero');

    const htmlAsPng = `data:image/png;base64,${Buffer.from('<!DOCTYPE html><html>oops</html>').toString('base64')}`;
    assert.throws(() => decodeDataUrl(htmlAsPng), /Only images/);
  });

  it('decodes percent-encoded binary GIF containing non-UTF-8 bytes', () => {
    // %80 and %FF are invalid UTF-8 sequences that decodeURIComponent rejects, but RFC 2397 allows.
    const encoded = 'data:image/gif,GIF89a%01%00%01%00%80%00%00%FF%FF%FF';
    const out = decodeDataUrl(encoded, 'pixel.gif');
    assert.equal(out.mime, 'image/gif');
    assert.deepEqual(Buffer.from(out.data, 'base64'), GIF);
  });

  it('preserves UTF-8 characters in non-base64 SVG data URLs', () => {
    const svg = 'data:image/svg+xml;charset=utf-8,<svg xmlns="http://www.w3.org/2000/svg"><text>Hi ✨</text></svg>';
    const out = decodeDataUrl(svg, 'badge');
    assert.equal(out.mime, 'image/svg+xml');
    assert.match(Buffer.from(out.data, 'base64').toString('utf8'), /Hi ✨/);
  });

  it('decodePercentBytes handles literal percent signs cleanly', () => {
    assert.equal(decodePercentBytes('100%25%ZZ').toString('utf8'), '100%%ZZ');
  });
});

describe('makePublicLookup', () => {
  it('fails closed on DNS errors and refuses private IPs at connect time', async () => {
    const privateLookup = makePublicLookup(isPrivateIp, (_host, _opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]));
    await assert.rejects(
      new Promise((res, rej) => privateLookup('rebind.evil.com', { all: false }, (err, addr) => (err ? rej(err) : res(addr)))),
      /cannot be pinned/,
    );

    const errLookup = makePublicLookup(isPrivateIp, (_host, _opts, cb) => cb(new Error('ENOTFOUND')));
    await assert.rejects(
      new Promise((res, rej) => errLookup('missing.invalid', { all: false }, (err, addr) => (err ? rej(err) : res(addr)))),
      /ENOTFOUND/,
    );

    const okLookup = makePublicLookup(isPrivateIp, (_host, _opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]));
    const addr = await new Promise((res, rej) => okLookup('example.com', { all: false }, (err, a) => (err ? rej(err) : res(a))));
    assert.equal(addr, '93.184.216.34');
  });
});

describe('refererFor & cookieHeaderFor', () => {
  it('applies strict-origin-when-cross-origin for Referer', () => {
    assert.equal(refererFor(new URL('https://a.com/img.png'), 'https://a.com/p?x=1'), 'https://a.com/p?x=1');
    assert.equal(refererFor(new URL('https://cdn.b.com/img.png'), 'https://a.com/secret/path'), 'https://a.com/');
    assert.equal(refererFor(new URL('http://cdn.b.com/img.png'), 'https://a.com/secret'), undefined);
  });

  it('sends Lax/Strict cookies only same-origin and never across public-suffix sibling subdomains', async () => {
    const ses = {
      cookies: {
        async get() {
          return [
            { name: 'sid', value: '123', sameSite: 'lax', secure: true },
            { name: 'pub', value: 'ok', sameSite: 'no_restriction', secure: true },
          ];
        },
      },
    };
    assert.equal(await cookieHeaderFor(ses, new URL('https://app.github.io/img.png'), 'https://app.github.io/page'), 'sid=123; pub=ok');
    assert.equal(await cookieHeaderFor(ses, new URL('https://victim.github.io/img.png'), 'https://evil.github.io/page'), 'pub=ok');
  });
});

describe('fetchViaBrowser', () => {
  const publicLookup = (_host, _opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);

  it('follows real HTTP redirects via Node http.get on same-host localhost', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/final.webp' });
        res.end();
      } else if (req.url === '/final.webp') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(WEBP);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const out = await fetchViaBrowser({
        url: `http://127.0.0.1:${port}/redirect`,
        pageUrl: `http://127.0.0.1:${port}/page`,
        kind: 'img',
        alt: '',
        isLocalName,
        isPrivateIp,
      });
      assert.equal(out.mime, 'image/webp');
      assert.equal(out.name, 'final.webp');
      assert.equal(out.data, WEBP.toString('base64'));
    } finally {
      server.close();
    }
  });

  it('blocks cross-host redirects into localhost and refuses HTML spoofed as image/png', async () => {
    await assert.rejects(
      fetchViaBrowser({
        url: 'https://evil.example/start',
        pageUrl: 'https://evil.example/',
        kind: 'img',
        alt: '',
        isLocalName,
        isPrivateIp,
        lookup: publicLookup,
        requestOnce: async () => fakeResponse(302, { location: 'http://127.0.0.1:4317/secret.png' }),
      }),
      /cannot be pinned/,
    );

    await assert.rejects(
      fetchViaBrowser({
        url: 'https://site.example/broken.png',
        pageUrl: 'https://site.example/',
        kind: 'img',
        alt: '',
        isLocalName,
        isPrivateIp,
        lookup: publicLookup,
        requestOnce: async () => fakeResponse(200, { 'content-type': 'image/png' }, Buffer.from('<!DOCTYPE html><html>404</html>')),
      }),
      /not a supported image/,
    );
  });

  it('prefers sniffed AVIF over mislabeled Content-Type: image/jpeg so renderer converts it', async () => {
    const res = await fetchViaBrowser({
      url: 'https://cdn.example/look.jpg',
      pageUrl: 'https://site.example/',
      kind: 'img',
      alt: 'Spring look',
      isLocalName,
      isPrivateIp,
      lookup: publicLookup,
      requestOnce: async () => fakeResponse(200, { 'content-type': 'image/jpeg' }, AVIF),
    });
    assert.equal(res.mime, 'image/avif');
    assert.equal(res.name, 'Spring look');
  });
});

describe('setupPagePins IPC & contextMenuItem', () => {
  it('rejects requests from windows that do not own the tab', async () => {
    const handlers = new Map();
    const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
    const owner = { id: 1 };
    const guest = { id: 42, isDestroyed: () => false, hostWebContents: owner };
    const webContents = { fromId: (id) => (id === 42 ? guest : null) };
    setupPagePins({ ipcMain, webContents, isLocalName, isPrivateIp });
    const handler = handlers.get('crew:page-pins');
    await assert.rejects(handler({ sender: { id: 99 } }, 42, 'start'), /No such tab/);
  });

  it('hides Pin context menu when pinning is stopped (e.g. Comment mode) and captures hit immediately when active', async () => {
    const handlers = new Map();
    const sent = [];
    const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
    const owner = { id: 1, isDestroyed: () => false, send: (ch, id, evs) => sent.push({ ch, id, evs }) };
    let scriptReady = false;
    let lastContextCalls = 0;
    const stopped = [];
    const guest = {
      id: 7,
      isDestroyed: () => false,
      hostWebContents: owner,
      getURL: () => 'https://example.com/gallery',
      getTitle: () => 'Gallery',
      getZoomFactor: () => 1,
      async executeJavaScriptInIsolatedWorld(_world, [{ code }]) {
        if (code.includes('release()') && !code.includes('globalThis.__crewPins =')) {
          return vm.runInNewContext(code, { __crewPins: {
            stop: () => stopped.push('stop'),
            release: () => stopped.push('release'),
          } });
        }
        if (code === 'typeof globalThis.__crewPins === "object"') return scriptReady;
        if (code.includes('globalThis.__crewPins =')) { scriptReady = true; return true; }
        if (code.includes('next()')) return new Promise(() => {});
        if (code.includes('lastContext()')) {
          lastContextCalls++;
          return { id: 'p1-1', kind: 'img', src: 'blob:https://example.com/1', alt: 'Look 1', x: 50, y: 60 };
        }
        return true;
      },
    };
    const webContents = { fromId: (id) => (id === 7 ? guest : null) };
    const win = { isDestroyed: () => false, webContents: owner };
    const api = setupPagePins({ ipcMain, webContents, isLocalName, isPrivateIp });
    const invoke = handlers.get('crew:page-pins');

    // Before start (or after stop in Comment mode), contextMenuItem returns null.
    assert.equal(await api.contextMenuItem(win, guest, { mediaType: 'image', srcURL: 'https://example.com/a.jpg', x: 10, y: 20 }), null);

    // After start, contextMenuItem captures lastContext() eagerly on menu build (not on click).
    await invoke({ sender: owner }, 7, 'start');
    const item = await api.contextMenuItem(win, guest, { mediaType: 'image', srcURL: 'blob:https://example.com/1', x: 10, y: 20 });
    assert.ok(item);
    assert.equal(item.label, 'Pin Image to Board…');
    assert.equal(lastContextCalls, 1);
    item.click();
    assert.equal(lastContextCalls, 1); // did not wait until click to read lastContext
    assert.equal(sent.length, 1);
    assert.equal(sent[0].evs[0].id, 'p1-1');

    // After stop (Comment mode enabled), contextMenuItem returns null again.
    await invoke({ sender: owner }, 7, 'stop');
    assert.deepEqual(stopped, ['stop', 'release']);
    assert.equal(await api.contextMenuItem(win, guest, { mediaType: 'image', srcURL: 'https://example.com/a.jpg', x: 10, y: 20 }), null);
  });

  it('cleanName falls back to URL filename or image', () => {
    assert.equal(cleanName('', 'https://cdn.example/a/b/summer%20dress.jpg?w=800'), 'summer dress.jpg');
    assert.equal(cleanName('  Line 1\nLine 2  '), 'Line 1 Line 2');
    assert.equal(cleanName(''), 'image');
  });
});
