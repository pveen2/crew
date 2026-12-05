// node --test: the frame renderer (design-render.ts). Its loopback server answers every request
// without throwing, images from the web come only from public addresses (redirects too) and only as
// images, and with a real Chrome (when one is installed): what the shot shows (no script, no local
// file), a host that never answers costs only the image, and Chrome and its profile go away when a
// render is stopped or the conductor exits.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { defaultKit } from '@crew/sdk/design-kit';
import { chromePath, fetchImage, pageServer, privateAddress, privateHost, renderFrames } from './design-render.ts';

const RED = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');

/** The pixels of an 8-bit RGB or RGBA PNG (what Chrome writes), enough to look at a shot. */
function decodePng(buf: Buffer): { width: number; height: number; at(x: number, y: number): [number, number, number] } {
  let off = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9]!;
    } else if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const r = raw[y * (stride + 1) + 1 + x]!;
      const a = x >= bpp ? out[y * stride + x - bpp]! : 0;
      const b = y ? out[(y - 1) * stride + x]! : 0;
      const c = x >= bpp && y ? out[(y - 1) * stride + x - bpp]! : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      out[y * stride + x] = (r + [0, a, b, (a + b) >> 1, paeth][filter]!) & 255;
    }
  }
  return { width, height, at: (x, y) => [...out.subarray((y * width + x) * bpp, (y * width + x) * bpp + 3)] as [number, number, number] };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as AddressInfo).port;
}

/** A raw request, so paths reach the server exactly as written. */
function get(port: number, path: string, method = 'GET'): Promise<{ status: number; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, headers: res.headers });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('The render server', () => {
  it('answers malformed escapes, other methods and unknown paths without throwing, and shares nothing cross-origin', async () => {
    const server = pageServer(new Map([['/p/page-0.html', '<p>x</p>']]), new Map([['/p/assets/a.png', { mime: 'image/png', data: RED }]]));
    const port = await listen(server);
    try {
      assert.equal((await get(port, '/%ff')).status, 400);
      assert.equal((await get(port, '/img/50%-off.png')).status, 400);
      assert.equal((await get(port, '/p/%E0%A4%A')).status, 400);
      assert.equal((await get(port, '/p/page-0.html', 'POST')).status, 405);
      assert.equal((await get(port, '/page-0.html')).status, 404);
      const page = await get(port, '/p/page-0.html');
      assert.equal(page.status, 200);
      const file = await get(port, '/p/assets/a.png');
      assert.equal(file.status, 200);
      assert.equal(file.headers['access-control-allow-origin'], undefined);
      assert.equal(page.headers['access-control-allow-origin'], undefined);
    } finally {
      server.close();
    }
  });
});

describe('Images from the web', () => {
  it('keeps names and addresses of this machine and private networks out', () => {
    for (const h of ['localhost', '127.0.0.1', '10.0.0.2', '192.168.1.1', '[::1]', 'metadata', '169.254.169.254', 'printer.local', 'router.home.arpa', 'x.localhost.']) assert.ok(privateHost(h), h);
    for (const h of ['cdn.example.com', '8.8.8.8']) assert.ok(!privateHost(h), h);
    const blocked = [
      '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.127.255.254', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.0.1',
      '198.18.0.1', '198.19.255.255', '224.0.0.1', '239.255.255.250', '255.255.255.255', '192.0.2.1',
      '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%en0', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1',
      '64:ff9b::7f00:1', '64:ff9b::a00:1', '2002:7f00:1::', 'not-an-ip',
    ];
    for (const ip of blocked) assert.ok(privateAddress(ip), ip);
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '198.20.0.1', '2606:4700:4700::1111']) assert.ok(!privateAddress(ip), ip);
  });

  it('fetches only from public addresses, follows redirects only to them, and only images within the cap and time', async () => {
    const hits: string[] = [];
    const web = createServer((req, res) => {
      hits.push(req.url!);
      if (req.url === '/ok.png') return res.writeHead(200, { 'content-type': 'image/png' }).end(RED);
      if (req.url === '/page') return res.writeHead(200, { 'content-type': 'text/html' }).end('<p>no</p>');
      if (req.url === '/to-private') return res.writeHead(302, { location: 'http://inside.example/secret.png' }).end();
      if (req.url === '/to-ok') return res.writeHead(301, { location: '/ok.png' }).end();
      if (req.url === '/big') return res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.alloc(5000));
      // /hang: accepts and never answers.
    });
    const port = await listen(web);
    // Names as a resolver would answer them: public.example is "public" (it is this test's server).
    const addresses: Record<string, string> = { 'public.example': '127.0.0.1', 'inside.example': '10.0.0.5', 'rebind.example': '127.0.0.1' };
    const lookup = async (host: string) => (addresses[host] ? [{ address: addresses[host]!, family: 4 }] : []);
    const opts = { plainHttp: true, lookup, allowAddress: (ip: string) => ip === '127.0.0.1' };
    const base = `http://public.example:${port}`;
    try {
      assert.deepEqual((await fetchImage(`${base}/ok.png`, opts)).data, RED);
      assert.deepEqual((await fetchImage(`${base}/to-ok`, opts)).data, RED);
      await assert.rejects(fetchImage(`${base}/page`, opts), /Not an image/);
      await assert.rejects(fetchImage(`${base}/to-private`, opts), /not a public host/);
      await assert.rejects(fetchImage(`${base}/big`, { ...opts, maxBytes: 1000 }), /too large/);
      const t = Date.now();
      await assert.rejects(fetchImage(`${base}/hang`, { ...opts, timeoutMs: 300 }));
      assert.ok(Date.now() - t < 3000);
      // With the real rule, a public-looking name that resolves to this machine gets no request at all.
      const before = hits.length;
      await assert.rejects(fetchImage(`http://rebind.example:${port}/ok.png`, { plainHttp: true, lookup }), /not a public host/);
      await assert.rejects(fetchImage(`http://127.0.0.1:${port}/ok.png`, { plainHttp: true, lookup }), /not a public host/);
      await assert.rejects(fetchImage(`http://[::ffff:127.0.0.1]:${port}/ok.png`, { plainHttp: true, lookup }), /not a public host/);
      assert.equal(hits.length, before);
      await assert.rejects(fetchImage(`${base}/ok.png`, { lookup }), /Only https/);
    } finally {
      web.closeAllConnections();
      web.close();
    }
  });
});

describe('Rendering with Chrome', () => {
  let chrome: string | undefined;
  try {
    chrome = chromePath();
  } catch {
    chrome = undefined;
  }
  const skip = chrome ? false : 'no Chrome installed';
  const kit = defaultKit().kit;

  it('renders a frame at its size with its images, and no script or local file gets in', { skip }, async () => {
    const [png, objectPng] = await renderFrames(
      [
        {
          frame: {
            width: 200,
            height: 100,
            // Left: the stored image. Right: the page's own red, which a script would turn blue.
            // Over it all, a file: iframe that would draw /etc/hosts as text on white, and a refresh
            // that would swap the page for another (or for Chrome's error page).
            html:
              '<style>body{background:#f00}img{width:100px;height:100px}iframe{position:absolute;inset:0;width:200px;height:100px;border:0}</style>' +
              '<img src="assets/red.png"><iframe src="file:///etc/hosts"></iframe><meta http-equiv="refresh" content="0;url=https://example.com/">' +
              '<script>document.body.style.background="#00f"</script>',
          },
        },
        {
          // An <object> of a local file: Chrome draws only its pale "blocked" placeholder, never the file's text on white.
          frame: { width: 200, height: 100, html: '<style>body{background:#f00}</style><object data="file:///etc/hosts" style="position:absolute;inset:0;width:200px;height:100px"></object>' },
        },
      ],
      { kit, file: (ref) => (ref === 'assets/red.png' ? { mime: 'image/png', data: RED } : undefined), chrome },
    );
    const shot = decodePng(png!);
    assert.equal(shot.width, 200);
    assert.equal(shot.height, 100);
    for (let y = 0; y < 100; y += 3) for (let x = 0; x < 200; x += 3) assert.deepEqual(shot.at(x, y), [255, 0, 0], `pixel ${x},${y}`);
    const object = decodePng(objectPng!);
    for (let y = 0; y < 100; y++) {
      for (let x = 0; x < 200; x++) {
        const [r, g, b] = object.at(x, y);
        assert.ok(r >= 200 && g <= 120 && b <= 120, `object pixel ${x},${y}: ${r},${g},${b}`);
      }
    }
  });

  it('survives image paths with malformed escapes', { skip }, async () => {
    const [png] = await renderFrames([{ frame: { width: 100, height: 100, html: '<img src="/%ff"><img src="/img/50%-off.png"><div style="background:url(/%zz)">x</div>' } }], { kit, chrome, file: () => undefined });
    assert.equal(decodePng(png!).width, 100);
  });

  it('shows web images it got, and leaves out one whose host never answers instead of waiting for it', { skip }, async () => {
    const hang = createServer(() => undefined);
    const port = await listen(hang);
    try {
      const t = Date.now();
      const [png] = await renderFrames(
        [
          {
            frame: {
              width: 200,
              height: 100,
              html: '<style>body{background:#00f}img{position:absolute;top:0;width:100px;height:100px}</style><img src="https://cdn.example/red.png" style="left:0"><img src="https://slow.example/x.png" style="left:100px">',
            },
          },
        ],
        {
          kit,
          file: () => undefined,
          chrome,
          imageWaitMs: 800,
          // The web, stood in for: one host answers at once, one accepts and never answers.
          fetchImage: (url, signal) =>
            url.startsWith('https://cdn.example/')
              ? Promise.resolve({ mime: 'image/png', data: RED })
              : fetchImage(url.replace('https://slow.example', `http://slow.example:${port}`), { signal, plainHttp: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }], allowAddress: () => true, timeoutMs: 30_000 }),
        },
      );
      assert.ok(Date.now() - t < 8000, `took ${Date.now() - t} ms`);
      const shot = decodePng(png!);
      assert.deepEqual(shot.at(50, 50), [255, 0, 0]);
      assert.deepEqual(shot.at(150, 50), [0, 0, 255]);
    } finally {
      hang.closeAllConnections();
      hang.close();
    }
  });

  it('stops at once when aborted, and leaves no Chrome or profile behind', { skip }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-render-abort-'));
    const was = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    const stop = new AbortController();
    try {
      const run = renderFrames([{ frame: { width: 100, height: 100, html: '<img src="https://slow.example/x.png">' } }], {
        kit,
        file: () => undefined,
        chrome,
        signal: stop.signal,
        fetchImage: (_url, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
      });
      await new Promise((r) => setTimeout(r, 1500));
      process.env.TMPDIR = was;
      const t = Date.now();
      stop.abort();
      await assert.rejects(run);
      assert.ok(Date.now() - t < 6000);
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      process.env.TMPDIR = was;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes Chrome and its profile with it when the conductor exits mid-render', { skip }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-render-exit-'));
    try {
      // A conductor stand-in: starts a render that waits on an image, then exits.
      const script = `
        import { renderFrames } from ${JSON.stringify(new URL('./design-render.ts', import.meta.url).href)};
        setTimeout(() => process.exit(0), 2000);
        await renderFrames([{ frame: { width: 100, height: 100, html: '<img src="https://slow.example/x.png">' } }], {
          kit: { css: '' }, chrome: ${JSON.stringify(chrome)}, file: () => undefined, fetchImage: () => new Promise(() => {}),
        });`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TMPDIR: dir }, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', (c) => (err += c));
      const code = await new Promise((r) => child.on('exit', r));
      assert.equal(code, 0, err);
      assert.deepEqual(readdirSync(dir), []);
      // No Chrome still running on a profile in that folder.
      const ps = await new Promise<string>((resolve) => {
        const p = spawn('ps', ['-axww', '-o', 'command='], { stdio: ['ignore', 'pipe', 'ignore'] });
        let out = '';
        p.stdout.on('data', (c) => (out += c));
        p.on('exit', () => resolve(out));
      });
      assert.ok(!ps.includes(dir), 'a Chrome is still running');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
