// Renders design frames to PNG with headless Chrome or Chromium, driven over the DevTools protocol
// (the one-shot --screenshot flag hangs on a server's Linux ARM Chromium and never writes the file).
//
// The page is the frame as the app draws it (designFrameDocument), served from a loopback server
// that lives for one render and holds only that page and the files it names: the design's images
// and the kit's fonts and logos. Every request Chrome makes is checked: that server, and https
// images the frame links, and nothing else (no file: urls, no other hosts, no scripts). Fonts and
// images have loaded before the shot.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { isIP, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { designFrameDocument, designRefs, type DesignFrame, type DesignKit } from '@crew/protocol';

/** Chrome or Chromium: CREW_CHROME_PATH, AGENT_BROWSER_EXECUTABLE_PATH, then the usual places. */
export function chromePath(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    env.CREW_CHROME_PATH?.trim(),
    env.AGENT_BROWSER_EXECUTABLE_PATH?.trim(),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/opt/crew-chromium/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ];
  const found = candidates.find((p) => p && existsSync(p));
  if (!found) throw new Error('No Chrome or Chromium found to render designs with. Install one, or set CREW_CHROME_PATH to its program in the conductor environment.');
  return found;
}

const TIMEOUT_MS = 60_000;

function withTimeout<T>(promise: Promise<T>, what: string, ms = TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Chrome timed out (${what}).`)), ms);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Starts headless Chrome and resolves with its DevTools WebSocket address. */
function launch(chrome: string, profile: string): { child: ChildProcess; wsUrl: Promise<string> } {
  const child = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--mute-audio',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-domain-reliability',
      '--disable-extensions',
      '--disable-sync',
      '--disable-features=Translate,MediaRouter,OptimizationHints',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const wsUrl = new Promise<string>((resolve, reject) => {
    let log = '';
    child.stderr!.on('data', (chunk: Buffer) => {
      log += chunk.toString();
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (m) resolve(m[1]!);
    });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`Chrome exited (${code}) before it started: ${log.trim().slice(-300)}`)));
  });
  return { child, wsUrl: withTimeout(wsUrl, 'start') };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Cdp = (method: string, params?: Record<string, unknown>) => Promise<any>;

interface Tab {
  send: Cdp;
  once(event: string): Promise<void>;
  on(event: string, fn: (params: Record<string, unknown>) => void): void;
  close(): void;
}

/** One page target over a flat DevTools session. */
async function openTab(wsUrl: string): Promise<Tab> {
  const ws = new WebSocket(wsUrl);
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('Could not reach Chrome.'));
    }),
    'connect',
  );
  let nextId = 0;
  const pending = new Map<number, (msg: { error?: { message: string }; result?: unknown }) => void>();
  const waiters = new Map<string, Array<() => void>>();
  const handlers = new Map<string, Array<(params: Record<string, unknown>) => void>>();
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data)) as { id?: number; method?: string; params?: Record<string, unknown>; error?: { message: string }; result?: unknown };
    if (msg.id !== undefined) {
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    } else if (msg.method) {
      for (const fn of handlers.get(msg.method) ?? []) fn(msg.params ?? {});
      for (const done of waiters.get(msg.method) ?? []) done();
      waiters.delete(msg.method);
    }
  };
  const raw = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    withTimeout(
      new Promise<any>((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      }),
      method,
    );
  const { targetId } = await raw('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await raw('Target.attachToTarget', { targetId, flatten: true });
  return {
    send: (method, params) => raw(method, params, sessionId),
    once: (event) => withTimeout(new Promise<void>((resolve) => waiters.set(event, [...(waiters.get(event) ?? []), resolve])), event),
    on: (event, fn) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
    close: () => ws.close(),
  };
}

/** A host an image may not come from: this machine or a private network. */
export function privateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.') && !isIP(h)) return true;
  if (isIP(h) === 4) {
    const [a, b] = h.split('.').map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (isIP(h) === 6) return h === '::1' || h === '::' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:');
  return false;
}

export interface RenderJob {
  frame: Pick<DesignFrame, 'width' | 'height' | 'html'>;
  /** Output pixels per frame pixel: 1 for a full-size PNG, less for a smaller look. */
  scale?: number;
  format?: 'png' | 'jpeg';
}

export interface RenderOptions {
  kit: Pick<DesignKit, 'css'> & { version?: string };
  /** The bytes behind an `assets/…` or `kit/…` name the page uses. */
  file(ref: string): { mime: string; data: Buffer } | undefined;
  chrome?: string;
}

/** Renders frames one after another in one Chrome. Answers the images in the same order. */
export async function renderFrames(jobs: RenderJob[], opts: RenderOptions): Promise<Buffer[]> {
  if (!jobs.length) return [];
  const chrome = opts.chrome ?? chromePath();
  // The pages and their files, served from loopback for this render only.
  const pages = new Map<string, string>();
  const files = new Map<string, { mime: string; data: Buffer }>();
  jobs.forEach((job, i) => {
    const doc = designFrameDocument(job.frame, opts.kit, (ref) => `/${ref}`);
    // No script runs: the page says so, and script requests are refused below.
    pages.set(`/page-${i}.html`, doc.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'">`));
    for (const ref of designRefs(`${opts.kit.css}\n${job.frame.html}`)) {
      if (files.has(`/${ref}`)) continue;
      const f = opts.file(ref);
      if (f) files.set(`/${ref}`, f);
    }
  });
  const server: Server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    const page = pages.get(path);
    if (page !== undefined) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page);
      return;
    }
    const f = files.get(path);
    if (!f) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': f.mime, 'access-control-allow-origin': '*' });
    res.end(f.data);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const profile = mkdtempSync(join(tmpdir(), 'crew-design-render-'));
  const { child, wsUrl } = launch(chrome, profile);
  try {
    const tab = await openTab(await wsUrl);
    try {
      // Every request: the page's own server, or an https image on a public host. Nothing else.
      tab.on('Fetch.requestPaused', (p) => {
        const request = p.request as { url: string };
        let ok = false;
        try {
          const u = new URL(request.url);
          ok = u.origin === origin || (u.protocol === 'https:' && p.resourceType === 'Image' && !privateHost(u.hostname));
        } catch {
          ok = false;
        }
        const reply = ok ? tab.send('Fetch.continueRequest', { requestId: p.requestId }) : tab.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' });
        reply.catch(() => undefined);
      });
      await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
      await tab.send('Page.enable');
      const out: Buffer[] = [];
      for (let i = 0; i < jobs.length; i++) {
        const { frame } = jobs[i]!;
        const scale = Math.min(1, Math.max(0.05, jobs[i]!.scale ?? 1));
        await tab.send('Emulation.setDeviceMetricsOverride', { width: frame.width, height: frame.height, deviceScaleFactor: 1, mobile: false });
        const loaded = tab.once('Page.loadEventFired');
        await tab.send('Page.navigate', { url: `${origin}/page-${i}.html` });
        await loaded;
        // Fonts and images, then two frames so the layout has settled. Images from the web get 15 s.
        await tab.send('Runtime.evaluate', {
          expression: `Promise.race([
            Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode().catch(() => {}))]),
            new Promise((r) => setTimeout(r, 15000)),
          ]).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))`,
          awaitPromise: true,
        });
        const format = jobs[i]!.format ?? 'png';
        const { data } = await tab.send('Page.captureScreenshot', {
          format,
          ...(format === 'jpeg' ? { quality: 85 } : {}),
          clip: { x: 0, y: 0, width: frame.width, height: frame.height, scale },
        });
        out.push(Buffer.from(data as string, 'base64'));
      }
      return out;
    } finally {
      tab.close();
    }
  } finally {
    child.kill('SIGKILL');
    server.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

// One Chrome at a time: renders wait their turn instead of starting many browsers at once.
let queue: Promise<unknown> = Promise.resolve();
/** Recent renders, by page and size: the app asking for the same PNG again gets it at once. */
const recent = new Map<string, Buffer>();
const RECENT_MAX = 24;

/** renderFrames, one call at a time, with recent results kept. */
export function renderQueued(jobs: RenderJob[], opts: RenderOptions): Promise<Buffer[]> {
  const keys = jobs.map((j) =>
    createHash('sha256')
      .update(`${j.frame.width}x${j.frame.height}@${j.scale ?? 1}:${j.format ?? 'png'}\0${opts.kit.version ?? ''}\0${opts.kit.css}\0${j.frame.html}`)
      .digest('hex'),
  );
  if (keys.every((k) => recent.has(k))) return Promise.resolve(keys.map((k) => recent.get(k)!));
  const run = queue.then(async () => {
    const out = await renderFrames(jobs, opts);
    keys.forEach((k, i) => {
      recent.delete(k);
      recent.set(k, out[i]!);
      while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value!);
    });
    return out;
  });
  queue = run.catch(() => undefined);
  return run;
}
