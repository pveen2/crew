// node --test: tests browser-tab image pinning helpers, MIME sniffing, host/SSRF checks, and script syntax.

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const vm = require('node:vm');
const { isIP } = require('node:net');
const { _internals, setupPagePins } = require('./page-pins.cjs');

const { PAGE_PIN_SCRIPT, sniffMediaMime, decodeDataUrl, assertAllowedHost, fetchViaSession, cleanName } = _internals;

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
const WEBP = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1');
const AVIF = Buffer.from('\x00\x00\x00\x1cftypavif', 'latin1');
const MP4 = Buffer.from('\x00\x00\x00\x18ftypisom', 'latin1');
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]);

describe('page-pins isolated script', () => {
  it('compiles cleanly as valid JavaScript', () => {
    assert.doesNotThrow(() => new vm.Script(PAGE_PIN_SCRIPT));
  });
});

describe('sniffMediaMime', () => {
  it('identifies PNG, JPEG, GIF, WebP, AVIF, MP4, WebM, and SVG', () => {
    assert.equal(sniffMediaMime(PNG), 'image/png');
    assert.equal(sniffMediaMime(JPEG), 'image/jpeg');
    assert.equal(sniffMediaMime(Buffer.from('GIF89a...')), 'image/gif');
    assert.equal(sniffMediaMime(WEBP), 'image/webp');
    assert.equal(sniffMediaMime(AVIF), 'image/avif');
    assert.equal(sniffMediaMime(MP4), 'video/mp4');
    assert.equal(sniffMediaMime(WEBM), 'video/webm');
    assert.equal(sniffMediaMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'image/svg+xml');
    assert.equal(sniffMediaMime(Buffer.from('<!DOCTYPE html><html></html>')), '');
  });
});

describe('decodeDataUrl', () => {
  it('decodes base64 images and sniffs octet-stream payloads', () => {
    const out = decodeDataUrl(`data:application/octet-stream;base64,${PNG.toString('base64')}`, 'Hero shot');
    assert.equal(out.mime, 'image/png');
    assert.equal(out.name, 'Hero shot');
    assert.equal(out.data, PNG.toString('base64'));
  });

  it('rejects non-media data URLs', () => {
    assert.throws(() => decodeDataUrl('data:text/html;base64,PGh0bWw+PC9odG1sPg=='), /Only images/);
  });
});

describe('assertAllowedHost', () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const privateLookup = async () => [{ address: '127.0.0.1', family: 4 }];

  it('blocks private hosts and DNS rebinding from public pages', async () => {
    await assert.rejects(
      assertAllowedHost(new URL('http://127.0.0.1:4317/img.png'), 'https://example.com/page', { isLocalName, isPrivateIp, lookup: publicLookup }),
      /cannot be pinned/,
    );
    await assert.rejects(
      assertAllowedHost(new URL('http://localhost:3000/img.png'), 'https://example.com/page', { isLocalName, isPrivateIp, lookup: publicLookup }),
      /cannot be pinned/,
    );
    await assert.rejects(
      assertAllowedHost(new URL('https://rebind.evil.com/img.png'), 'https://example.com/page', { isLocalName, isPrivateIp, lookup: privateLookup }),
      /cannot be pinned/,
    );
  });

  it('allows public CDNs and same-host local previews', async () => {
    await assert.doesNotReject(
      assertAllowedHost(new URL('https://cdn.shopify.com/pic.webp'), 'https://glossier.com/p/1', { isLocalName, isPrivateIp, lookup: publicLookup }),
    );
    await assert.doesNotReject(
      assertAllowedHost(new URL('http://localhost:3000/hero.png'), 'http://localhost:3000/preview', { isLocalName, isPrivateIp, lookup: privateLookup }),
    );
  });
});

describe('fetchViaSession', () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  it('fetches via session with Referer, follows public redirects, and sniffs octet-stream', async () => {
    const calls = [];
    const ses = {
      async fetch(url, init) {
        calls.push({ url, headers: init.headers });
        if (url === 'https://site.example/img') {
          return new Response(null, { status: 302, headers: { location: 'https://cdn.example/photo.webp' } });
        }
        return new Response(WEBP, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      },
    };
    const res = await fetchViaSession(ses, 'https://site.example/img', {
      pageUrl: 'https://site.example/lookbook',
      kind: 'img',
      alt: '',
      isLocalName,
      isPrivateIp,
      lookup: publicLookup,
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers.referer, 'https://site.example/lookbook');
    assert.equal(res.mime, 'image/webp');
    assert.equal(res.name, 'photo.webp');
    assert.equal(res.data, WEBP.toString('base64'));
  });

  it('blocks redirects into localhost/private IPs', async () => {
    const ses = {
      async fetch() {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:4317/secret.png' } });
      },
    };
    await assert.rejects(
      fetchViaSession(ses, 'https://evil.example/redirect.png', {
        pageUrl: 'https://evil.example/',
        kind: 'img',
        alt: '',
        isLocalName,
        isPrivateIp,
        lookup: publicLookup,
      }),
      /cannot be pinned/,
    );
  });

  it('rejects HTML responses (e.g. login wall)', async () => {
    const ses = {
      async fetch() {
        return new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      },
    };
    await assert.rejects(
      fetchViaSession(ses, 'https://site.example/private.png', {
        pageUrl: 'https://site.example/',
        kind: 'img',
        alt: '',
        isLocalName,
        isPrivateIp,
        lookup: publicLookup,
      }),
      /text\/html/,
    );
  });

  it('accepts AVIF so the renderer can convert it to PNG', async () => {
    const ses = {
      async fetch() {
        return new Response(AVIF, { status: 200, headers: { 'content-type': 'image/avif' } });
      },
    };
    const res = await fetchViaSession(ses, 'https://cdn.example/look.avif', {
      pageUrl: 'https://site.example/',
      kind: 'img',
      alt: 'Spring look',
      isLocalName,
      isPrivateIp,
      lookup: publicLookup,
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

  it('cleanName falls back to URL filename or image', () => {
    assert.equal(cleanName('', 'https://cdn.example/a/b/summer%20dress.jpg?w=800'), 'summer dress.jpg');
    assert.equal(cleanName('  Line 1\nLine 2  '), 'Line 1 Line 2');
    assert.equal(cleanName(''), 'image');
  });
});
