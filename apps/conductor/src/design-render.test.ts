// node --test: the frame renderer (design-render.ts). Its loopback server answers every request
// without throwing, images from the web come only from public addresses (redirects too) and only as
// images, and with a real Chrome (when one is installed): what the shot shows (no script, no local
// file), a host that never answers costs only the image, and Chrome and its profile go away when a
// render is stopped or the conductor exits.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { defaultKit } from '@crew/sdk/design-kit';
import { designOutsideImages, htmlUrls, tokenizeHtml, withoutNestedPages } from '@crew/protocol';
import {
  RenderBusyError,
  RenderError,
  chromePath,
  fetchImage,
  pageServer,
  privateAddress,
  privateHost,
  renderFrames,
  renderQueued,
  renderableHtml,
  sniffWebImage,
  sweepRenderProfiles,
  type FetchedImage,
} from './design-render.ts';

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

const RENDER_MODULE = JSON.stringify(new URL('./design-render.ts', import.meta.url).href);

/** Runs a script as a stand-in conductor; answers its exit code and output. */
function runScript(script: string, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

/** A program standing in for Chrome: `body` is a shell script. */
function fakeChrome(dir: string, body: string): string {
  const file = join(dir, 'chrome');
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

async function processes(): Promise<string> {
  return new Promise<string>((resolve) => {
    const p = spawn('ps', ['-axww', '-o', 'command='], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (c) => (out += c));
    p.on('exit', () => resolve(out));
  });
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

describe('Images from the web: what comes in', () => {
  it('takes only bytes that are an image, whatever the server says they are', async () => {
    const web = createServer((req, res) => {
      if (req.url === '/page.png') return res.writeHead(200, { 'content-type': 'image/png' }).end('<html><script>x</script></html>');
      if (req.url === '/svg.png') return res.writeHead(200, { 'content-type': 'image/svg+xml' }).end('<svg xmlns="http://www.w3.org/2000/svg"/>');
      res.writeHead(200, { 'content-type': 'image/jpeg' }).end(RED);
    });
    const port = await listen(web);
    const opts = { plainHttp: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }], allowAddress: () => true };
    try {
      await assert.rejects(fetchImage(`http://public.example:${port}/page.png`, opts), /Not an image/);
      await assert.rejects(fetchImage(`http://public.example:${port}/svg.png`, opts), /Not an image/);
      // Said to be a JPEG, is a PNG: it goes on as what its bytes are.
      assert.equal((await fetchImage(`http://public.example:${port}/red`, opts)).mime, 'image/png');
    } finally {
      web.closeAllConnections();
      web.close();
    }
    const avif = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypmif1\0\0\0\0mif1avifmiaf', 'ascii')]);
    assert.equal(sniffWebImage(avif), 'image/avif');
    assert.equal(sniffWebImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), undefined);
  });

  it('opens a connection of its own for every request, so an address checked for one is never reused for another', async () => {
    let connections = 0;
    const web = createServer({ keepAlive: true }, (_req, res) => res.writeHead(200, { 'content-type': 'image/png' }).end(RED));
    web.on('connection', () => (connections += 1));
    const port = await listen(web);
    const opts = { plainHttp: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }], allowAddress: () => true };
    try {
      await fetchImage(`http://public.example:${port}/a.png`, opts);
      await fetchImage(`http://public.example:${port}/b.png`, opts);
      assert.equal(connections, 2);
    } finally {
      web.closeAllConnections();
      web.close();
    }
  });

  it('stops taking bytes when the render has had its share', async () => {
    const web = createServer((_req, res) => res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.concat([RED, Buffer.alloc(5000)])));
    const port = await listen(web);
    const opts = { plainHttp: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }], allowAddress: () => true };
    try {
      const budget = { left: 8000 };
      await fetchImage(`http://public.example:${port}/a.png`, { ...opts, budget });
      await assert.rejects(fetchImage(`http://public.example:${port}/b.png`, { ...opts, budget }), /too large/);
    } finally {
      web.closeAllConnections();
      web.close();
    }
  });
});

describe('Pages as Chrome gets them', () => {
  it('drop links that open connections on their own, and nested pages of every kind', () => {
    const html =
      '<link rel="preconnect" href="http://10.0.0.1"><LINK REL="DNS-Prefetch" href="//x.example"><link rel=preload href=a.png as=image><link rel="prefetch next" href="b">' +
      '<iframe srcdoc="<p>in</p>"><p>fallback</p></iframe><object data="x.html"><p>fb</p></object><embed src="x.svg"><frame src="y"><p>kept</p><link rel="icon" href="i.png">';
    assert.equal(renderableHtml(html), '<p>fb</p><p>kept</p><link rel="icon" href="i.png">');
    // Inside a style or a comment it is not a link.
    assert.equal(renderableHtml('<style>a{content:"<iframe>"}</style><!-- <iframe> -->'), '<style>a{content:"<iframe>"}</style><!-- <iframe> -->');
  });

  it('take out what a browser may read as text or as markup: <noscript>, and after an <svg> or <math> a <style>, <title>, … holding a "<"', () => {
    const page = (c: string) => `<iframe srcdoc="<body style='background:${c}'></body>"></iframe>`;
    // Where scripts may not run (the artboard), <noscript> content is markup: the iframe is real.
    assert.equal(withoutNestedPages(`<p>a</p><noscript>${page('red')}</noscript><p>b</p>`), '<p>a</p><p>b</p>');
    assert.equal(withoutNestedPages('<noscript><p>only text</p></noscript>x'), 'x');
    // In foreign content a <style> is an element whose content is markup ("<p>" leaves the svg).
    assert.equal(withoutNestedPages(`<svg><style><p>${page('blue')}</style></svg><p>b</p>`), '<svg></svg><p>b</p>');
    for (const tag of ['title', 'textarea', 'xmp', 'script', 'noembed', 'noframes', 'plaintext']) {
      const out = withoutNestedPages(`<math><${tag}><p>${page('blue')}</${tag}></math><p>b</p>`);
      assert.doesNotMatch(out, /srcdoc/, tag);
    }
    // Read as text the style ends at the first "</style"; read as markup, not inside an attribute.
    // Either way nothing of it is left.
    const tricky = `<svg><style><p title="</style>${page('green')}">x</p></style></svg>`;
    assert.doesNotMatch(withoutNestedPages(tricky), /srcdoc|<style/);
    const early = `<svg><style>a{} <b title="x"></style>${page('green')}<p>after</p>`;
    assert.equal(withoutNestedPages(early), '<svg><p>after</p>');
    // An icon's own style (no "<" in it), a <style> before any svg, and <template> stay as they are.
    const icon = '<svg viewBox="0 0 10 10"><style>.a{fill:red} g > path{stroke:blue}</style><title>Logo</title><path class="a" d="M0 0h10v10z"/></svg>';
    assert.equal(withoutNestedPages(icon), icon);
    assert.equal(withoutNestedPages('<style>a::after{content:"<b>"}</style><p>x</p>'), '<style>a::after{content:"<b>"}</style><p>x</p>');
    assert.equal(withoutNestedPages(`<template><p>t</p>${page('x')}</template>`), '<template><p>t</p></template>');
    // Every character still in one token; the ambiguous region's urls are not read (it is never drawn).
    const all = `<svg><style><img src="https://cdn.example/in-style.png"></style></svg><img src="https://cdn.example/after.png"><noscript><img src="https://cdn.example/ns.png"></noscript>`;
    const tokens = tokenizeHtml(all);
    assert.equal(tokens.map((t) => all.slice(t.start, t.end)).join(''), all);
    assert.deepEqual(designOutsideImages(all), ['https://cdn.example/after.png']);
    assert.deepEqual(designOutsideImages(withoutNestedPages(all)), ['https://cdn.example/after.png']);
    assert.ok(!htmlUrls(all).some((u) => /in-style|ns\.png/.test(u.url)));
    // Deeply nested, the rest of the page is one region rather than a long wait.
    // After a logo's </svg> html reads as html again: a later <style> or <textarea> with a "<" stays.
    const logo = `<svg viewBox="0 0 10 10"><path d="M0 0h10v10z"/></svg><h1>Hi</h1><style>.b{background:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>")}</style><textarea>a<b</textarea><p>tail</p>`;
    assert.equal(withoutNestedPages(logo), logo);
    // An "</svg>" inside a <desc> closes nothing in a browser, so what follows still counts as foreign.
    assert.equal(withoutNestedPages(`<svg><desc></svg></desc><style><p>${page('blue')}</style></svg><p>b</p>`), '<svg><desc></svg></desc></svg><p>b</p>');
    assert.equal(withoutNestedPages(`<math></svg><style><p>${page('blue')}</style></math><p>b</p>`), '<math></svg></math><p>b</p>');
    const deep = `<svg>${'<style><p>'.repeat(200)}x`;
    assert.equal(withoutNestedPages(deep), '<svg>');
  });
});

describe('A render never takes the conductor down', () => {
  it('a navigation that fails leaves no wait behind to fail on its own (a stand-in Chrome whose Page.navigate fails)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-render-cdp-'));
    try {
      // A DevTools endpoint that answers everything but refuses to navigate, then closes when the tab goes.
      const cdp = join(dir, 'cdp.mjs');
      writeFileSync(
        cdp,
        `import { WebSocketServer } from ${JSON.stringify(import.meta.resolve('ws'))};
        const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }, () => {
          process.stderr.write('DevTools listening on ws://127.0.0.1:' + wss.address().port + '/devtools/browser/x\\n');
        });
        wss.on('connection', (ws) => {
          ws.on('message', (m) => {
            const { id, method } = JSON.parse(String(m));
            if (method === 'Page.navigate') return ws.send(JSON.stringify({ id, error: { code: -32000, message: 'Cannot navigate to invalid URL' } }));
            ws.send(JSON.stringify({ id, result: method === 'Target.createTarget' ? { targetId: 't' } : method === 'Target.attachToTarget' ? { sessionId: 's' } : {} }));
          });
          ws.on('close', () => setTimeout(() => process.exit(0), 50));
        });`,
      );
      const chrome = fakeChrome(dir, `exec "${process.execPath}" "${cdp}"`);
      const { code, out, err } = await runScript(
        `import { renderFrames } from ${RENDER_MODULE};
        try {
          await renderFrames([{ frame: { width: 100, height: 100, html: '<p>x</p>' } }], { kit: { css: '' }, chrome: ${JSON.stringify(chrome)}, file: () => undefined });
        } catch (e) { console.log('failed: ' + e.message); }
        await new Promise((r) => setTimeout(r, 500));
        console.log('still here');`,
      );
      assert.equal(code, 0, err);
      assert.match(out, /failed: .*Page\.navigate: Cannot navigate/);
      assert.match(out, /still here/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("main.ts's safety net logs a render's stray failure and still ends the process on any other", async () => {
    // main.ts installs it at the top, before anything else runs (checked in its source: starting the
    // whole conductor here would take a port and a home folder).
    const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
    assert.match(main, /^import \{[^}]*\binstallRenderSafetyNet\b[^}]*\} from '\.\/design-render\.ts';$/m);
    assert.match(main, /^installRenderSafetyNet\(\);$/m);
    // The same install, in a process of its own.
    const net = `import { RenderError, installRenderSafetyNet } from ${RENDER_MODULE}; installRenderSafetyNet();`;
    const render = await runScript(`${net} Promise.reject(new RenderError('a stray wait')); await new Promise((r) => setTimeout(r, 200)); console.log('alive');`);
    assert.equal(render.code, 0, render.err);
    assert.match(render.out, /alive/);
    assert.match(render.err, /\[design render\] a stray wait/);
    const other = await runScript(`${net} Promise.reject(new Error('a real bug')); await new Promise((r) => setTimeout(r, 200)); console.log('alive');`);
    assert.notEqual(other.code, 0);
    assert.doesNotMatch(other.out, /alive/);
    assert.match(other.err, /a real bug/);
    assert.ok(new RenderBusyError('x') instanceof RenderError);
  });

  /**
   * A stand-in Chrome that renders (answers DevTools well enough for one frame) and, as `extra` says,
   * leaves its profile hard to delete: `locked` puts a folder in it that cannot be emptied, `writer`
   * starts a process outside Chrome's group (out of reach of its kill) that writes in it for `writer` ms.
   */
  function renderingChrome(dir: string, extra: { locked?: boolean; writer?: number }): string {
    const cdp = join(dir, 'cdp.mjs');
    writeFileSync(
      cdp,
      `import { WebSocketServer } from ${JSON.stringify(import.meta.resolve('ws'))};
      import { spawn } from 'node:child_process';
      import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
      const profile = process.argv.find((a) => a.startsWith('--user-data-dir=')).slice(16);
      if (${!!extra.locked}) {
        mkdirSync(profile + '/Locked');
        writeFileSync(profile + '/Locked/file', 'x');
        chmodSync(profile + '/Locked', 0o500);
      }
      if (${extra.writer ?? 0}) {
        const code = "const fs = require('node:fs'); const end = Date.now() + ${extra.writer ?? 0}; let i = 0;" +
          "(function go() { try { fs.writeFileSync(process.argv[1] + '/w' + i++, 'x'); } catch {} if (Date.now() < end) setImmediate(go); })();";
        spawn(process.execPath, ['-e', code, profile], { detached: true, stdio: 'ignore' }).unref();
      }
      // DevTools comes up once the writer writes, so it is at it before the render ends.
      while (${extra.writer ?? 0} && !existsSync(profile + '/w0')) await new Promise((r) => setTimeout(r, 10));
      const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 }, () => {
        process.stderr.write('DevTools listening on ws://127.0.0.1:' + wss.address().port + '/devtools/browser/x\\n');
      });
      wss.on('connection', (ws) => {
        ws.on('message', (m) => {
          const { id, method } = JSON.parse(String(m));
          const result = method === 'Target.createTarget' ? { targetId: 't' } : method === 'Target.attachToTarget' ? { sessionId: 's' } :
            method === 'Page.captureScreenshot' ? { data: ${JSON.stringify(RED.toString('base64'))} } : {};
          ws.send(JSON.stringify({ id, result }));
          if (method === 'Page.navigate') ws.send(JSON.stringify({ method: 'Page.domContentEventFired', params: {}, sessionId: 's' }));
        });
      });`,
    );
    return fakeChrome(dir, `exec "${process.execPath}" "${cdp}" "$@"`);
  }

  /** Runs `fn` with renders making their profiles in a folder of their own; answers it and what was warned. */
  async function withProfiles(fn: (tmp: string) => Promise<void>): Promise<string[]> {
    const tmp = mkdtempSync(join(tmpdir(), 'crew-render-profiles-'));
    const was = process.env.TMPDIR;
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (...args: unknown[]) => void warned.push(args.join(' '));
    process.env.TMPDIR = tmp;
    try {
      await fn(tmp);
    } finally {
      process.env.TMPDIR = was;
      console.warn = warn;
      for (const name of readdirSync(tmp)) if (existsSync(join(tmp, name, 'Locked'))) chmodSync(join(tmp, name, 'Locked'), 0o700);
      rmSync(tmp, { recursive: true, force: true });
    }
    return warned;
  }

  const notRoot = process.getuid?.() === 0 ? 'root can delete anything' : false;

  it('a profile that cannot be deleted never fails the render: it is left, said once, and swept later', { skip: notRoot }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-render-locked-'));
    try {
      const chrome = renderingChrome(dir, { locked: true });
      const warned = await withProfiles(async (tmp) => {
        const out = await renderFrames([{ frame: { width: 1, height: 1, html: '<p>x</p>' } }], { kit: { css: '' }, chrome, file: () => undefined });
        assert.equal(out.shots.length, 1);
        const left = readdirSync(tmp).filter((n) => n.startsWith('crew-design-render-'));
        assert.equal(left.length, 1);
        // Fresh, it stays (it could be a render running now); once old and deletable, the sweep takes it.
        chmodSync(join(tmp, left[0]!, 'Locked'), 0o700);
        sweepRenderProfiles(60_000, tmp);
        assert.equal(readdirSync(tmp).length, 1);
        sweepRenderProfiles(0, tmp);
        assert.deepEqual(readdirSync(tmp), []);
      });
      assert.equal(warned.length, 1, warned.join('\n'));
      assert.match(warned[0]!, /Left Chrome's profile .*crew-design-render-/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps trying to delete a profile something still writes in, and the render succeeds with it gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-render-writer-'));
    try {
      const chrome = renderingChrome(dir, { writer: 1800 });
      const warned = await withProfiles(async (tmp) => {
        const out = await renderFrames([{ frame: { width: 1, height: 1, html: '<p>x</p>' } }], { kit: { css: '' }, chrome, file: () => undefined });
        assert.equal(out.shots.length, 1);
        await new Promise((r) => setTimeout(r, 300));
        assert.deepEqual(readdirSync(tmp), []);
      });
      assert.deepEqual(warned, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sweeps only old profiles that no running Chrome holds, and nothing else', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'crew-render-sweep-'));
    try {
      const old = Date.now() / 1000 - 3600;
      for (const name of ['crew-design-render-old', 'crew-design-render-live', 'crew-design-render-dead', 'something-else']) {
        mkdirSync(join(tmp, name));
        writeFileSync(join(tmp, name, 'f'), 'x');
      }
      symlinkSync(`host.local-${process.pid}`, join(tmp, 'crew-design-render-live', 'SingletonLock'));
      symlinkSync('host.local-99999999', join(tmp, 'crew-design-render-dead', 'SingletonLock'));
      for (const name of readdirSync(tmp)) utimesSync(join(tmp, name), old, old);
      mkdirSync(join(tmp, 'crew-design-render-new'));
      sweepRenderProfiles(5 * 60_000, tmp);
      assert.deepEqual(readdirSync(tmp).sort(), ['crew-design-render-live', 'crew-design-render-new', 'something-else']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("kills Chrome's helpers even when Chrome itself exited first", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-render-group-'));
    const marker = `crew-render-helper-${process.pid}-${Date.now()}`;
    try {
      // A launcher that starts a helper in its group and exits before DevTools ever listens.
      const chrome = fakeChrome(dir, `"${process.execPath}" -e "setInterval(() => {}, 1000)" ${marker} </dev/null >/dev/null 2>&1 &\nsleep 0.3\nexit 3`);
      await assert.rejects(renderFrames([{ frame: { width: 100, height: 100, html: '<p>x</p>' } }], { kit: { css: '' }, chrome, file: () => undefined }), /Chrome (?:exited|quit)/);
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(!(await processes()).includes(marker), 'the helper is still running');
    } finally {
      spawn('pkill', ['-f', marker]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses more renders than may wait, as busy, and stops the waiting ones with the signal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-render-queue-'));
    const stop = new AbortController();
    try {
      // A Chrome that never gets going: the first render holds the queue.
      const chrome = fakeChrome(dir, 'exec sleep 30');
      const runs = Array.from({ length: 8 }, (_, i) =>
        renderQueued([{ frame: { width: 100, height: 100, html: `<p>${i}-${Date.now()}</p>` } }], { kit: { css: '' }, chrome, file: () => undefined, signal: stop.signal }),
      );
      const settled = Promise.allSettled(runs);
      await assert.rejects(runs[7]!, RenderBusyError);
      stop.abort();
      for (const r of await settled) assert.equal(r.status, 'rejected');
    } finally {
      rmSync(dir, { recursive: true, force: true });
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
    const {
      shots: [png, objectPng],
    } = await renderFrames(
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
    const {
      shots: [png],
    } = await renderFrames([{ frame: { width: 100, height: 100, html: '<img src="/%ff"><img src="/img/50%-off.png"><div style="background:url(/%zz)">x</div>' } }], { kit, chrome, file: () => undefined });
    assert.equal(decodePng(png!).width, 100);
  });

  it('shows web images it got, and leaves out one whose host never answers instead of waiting for it', { skip }, async () => {
    const hang = createServer(() => undefined);
    const port = await listen(hang);
    try {
      const t = Date.now();
      const {
        shots: [png],
        pages: [report],
      } = await renderFrames(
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
      // The image that never came is reported, so the asker knows the shot has a hole.
      assert.deepEqual(report!.failed.map((f) => f.url), ['https://slow.example/x.png']);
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

  it('reaches nothing but its own server: hints, prefetches, imports, fonts, media, pings and sockets open no connection', { skip }, async () => {
    let connections = 0;
    const listener = createTcpServer((socket) => {
      connections += 1;
      socket.on('error', () => undefined);
      socket.destroy();
    });
    await new Promise<void>((r) => listener.listen(0, '127.0.0.1', () => r()));
    const at = `127.0.0.1:${(listener.address() as AddressInfo).port}`;
    const h = `http://${at}`;
    try {
      const html =
        `<link rel="preconnect" href="${h}"><link rel="preconnect" href="http://localhost:${at.split(':')[1]}"><link rel="dns-prefetch" href="//${at}">` +
        `<link rel="preload" as="image" href="${h}/pl.png"><link rel="prefetch" href="${h}/pf"><link rel="stylesheet" href="${h}/s.css">` +
        `<style>@import url("${h}/imp.css");@font-face{font-family:X;src:url(${h}/f.woff2)}p{font-family:X;background:url(ws://${at}/ws)}div{background:url(wss://${at}/wss)}</style>` +
        `<video src="${h}/v.mp4" autoplay muted></video><audio src="${h}/a.mp3" autoplay></audio><a href="${h}/a" ping="${h}/ping">a</a><p>x</p><div>y</div>` +
        `<img src="${h}/i.png"><img src="https://${at}/i.png"><iframe src="${h}/f"></iframe><object data="${h}/o"></object><embed src="${h}/e">`;
      await renderFrames([{ frame: { width: 200, height: 100, html } }], { kit, chrome, file: () => undefined, imageWaitMs: 1500 });
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(connections, 0);
    } finally {
      listener.close();
    }
  });

  it('shows no nested page of any kind: src, srcdoc, object or embed', { skip }, async () => {
    const blue = '<body style=&quot;margin:0;background:#00f;width:400px;height:400px&quot;></body>';
    const cover = 'position:absolute;inset:0;width:200px;height:100px;border:0';
    const kinds = [
      `<iframe srcdoc="${blue}" style="${cover}"></iframe>`,
      `<iframe src="data:text/html,${encodeURIComponent('<body style="background:#00f"></body>')}" style="${cover}"></iframe>`,
      `<object data="data:text/html,${encodeURIComponent('<body style="background:#00f"></body>')}" style="${cover}"></object>`,
      `<embed src="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#00f"/></svg>')}" style="${cover}">`,
      // In an svg a <style>'s content is markup, so this iframe is real to Chrome.
      `<svg width="1" height="1"><style><p><iframe srcdoc="${blue}" style="${cover}"></iframe></style></svg>`,
      `<math><title><p><iframe srcdoc="${blue}" style="${cover}"></iframe></title></math>`,
    ];
    const { shots } = await renderFrames(
      kinds.map((k) => ({ frame: { width: 200, height: 100, html: `<style>body{background:#f00}</style>${k}` } })),
      { kit, chrome, file: () => undefined },
    );
    shots.forEach((png, i) => {
      const shot = decodePng(png);
      for (let y = 5; y < 100; y += 15) for (let x = 5; x < 200; x += 15) assert.deepEqual(shot.at(x, y), [255, 0, 0], `${kinds[i]} at ${x},${y}`);
    });
  });

  it('fetches nothing from the web for an asker without web access, says what it left out, and keeps that apart from renders with the web', { skip }, async () => {
    const asked: string[] = [];
    const fake = async (url: string): Promise<FetchedImage> => {
      asked.push(url);
      return { mime: 'image/png', data: RED };
    };
    const frame = { width: 100, height: 100, html: `<style>body{background:#00f}img{width:100px;height:100px}</style><img src="https://cdn.example/web-only-${Date.now()}.png">` };
    const withWeb = await renderQueued([{ frame }], { kit, chrome, file: () => undefined, fetchImage: fake });
    assert.deepEqual(decodePng(withWeb.shots[0]!).at(50, 50), [255, 0, 0]);
    assert.equal(asked.length, 1);
    // The same frame without the web: not the kept shot with the web's image in it, and no fetch.
    const without = await renderQueued([{ frame }], { kit, chrome, file: () => undefined, fetchImage: fake, web: false });
    assert.deepEqual(decodePng(without.shots[0]!).at(50, 50), [0, 0, 255]);
    assert.deepEqual(without.pages[0]!.leftOut, [frame.html.match(/https:[^"]+/)![0]]);
    assert.equal(asked.length, 1);
    // With the web again: kept, so no second fetch.
    await renderQueued([{ frame }], { kit, chrome, file: () => undefined, fetchImage: fake });
    assert.equal(asked.length, 1);
  });

  it('does not keep a render whose image from the web failed, so asking again tries again', { skip }, async () => {
    let tries = 0;
    const frame = { width: 100, height: 100, html: `<img src="https://cdn.example/flaky-${Date.now()}.png">` };
    const opts = {
      kit,
      chrome,
      file: () => undefined,
      fetchImage: async (): Promise<FetchedImage> => {
        tries += 1;
        throw new Error('the host is down');
      },
    };
    const first = await renderQueued([{ frame }], opts);
    assert.deepEqual(first.pages[0]!.failed, [{ url: frame.html.match(/https:[^"]+/)![0], why: 'the host is down' }]);
    await renderQueued([{ frame }], opts);
    assert.equal(tries, 2);
  });

  it('fetches a few images at once, and only so many per page', { skip }, async () => {
    let running = 0;
    let most = 0;
    const html = Array.from({ length: 45 }, (_, i) => `<img src="https://cdn.example/many-${i}.png" style="width:2px;height:2px">`).join('');
    const { pages } = await renderFrames([{ frame: { width: 100, height: 100, html } }], {
      kit,
      chrome,
      file: () => undefined,
      fetchImage: async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, 30));
        running -= 1;
        return { mime: 'image/png', data: RED };
      },
    });
    assert.ok(most <= 4, `${most} at once`);
    assert.equal(pages[0]!.leftOut.length, 5);
  });
});
