// Renders design frames to PNG with headless Chrome or Chromium, driven over the DevTools protocol
// (the one-shot --screenshot flag hangs on a server's Linux ARM Chromium and never writes the file).
//
// The page is the frame as the app draws it (designFrameDocument), served from a loopback server
// that lives for one render and holds only that page and the files it names: the design's images
// and the kit's fonts and logos, under a random path no other page on this machine can guess.
// Every request Chrome makes is checked: that server, and https images the frame links, and
// nothing else (no file: urls, no other hosts, no scripts). Images from the web are fetched here,
// not by Chrome, from an address checked to be public and then used for the connection itself, so
// a name that resolves to this machine or a private network never gets a request.
//
// A render can only fail its own promise: nothing in here throws into the conductor, and Chrome
// and its profile are removed when the render ends, fails, is aborted, or the conductor exits.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESIGN_LIMITS, designFrameDocument, designRefs, type DesignFrame, type DesignKit } from '@crew/protocol';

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
/** How long a page waits for its fonts and images before the shot; what has not come by then stays empty. */
const IMAGE_WAIT_MS = 15_000;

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

// ---------------------------------------------------------------------------
// Chrome, and cleaning up after it

/** Every Chrome running for a render, with how to remove it: the exit hook reaches them all. */
const live = new Set<() => void>();
let exitHooked = false;
function onConductorExit(cleanup: () => void): () => void {
  if (!exitHooked) {
    exitHooked = true;
    // 'exit' handlers must be synchronous: a SIGKILL and a rmSync are.
    process.on('exit', () => {
      for (const c of live) c();
    });
  }
  live.add(cleanup);
  return () => live.delete(cleanup);
}

/** Chrome and its helpers: it runs in a process group of its own, so one kill reaches them all. */
function killChrome(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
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
    { stdio: ['ignore', 'ignore', 'pipe'], detached: true },
  );
  const wsUrl = new Promise<string>((resolve, reject) => {
    let log = '';
    child.stderr!.on('data', (chunk: Buffer) => {
      log = (log + chunk.toString()).slice(-4000);
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (m) resolve(m[1]!);
    });
    child.stderr!.on('error', () => undefined);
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

/** One page target over a flat DevTools session. When the connection goes, everything waiting on it fails. */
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
  let closed: string | null = null;
  const pending = new Map<number, (msg: { error?: { message: string }; result?: unknown }) => void>();
  const waiters = new Map<string, Array<{ resolve: () => void; reject: (err: Error) => void }>>();
  const handlers = new Map<string, Array<(params: Record<string, unknown>) => void>>();
  const gone = (why: string) => {
    if (closed) return;
    closed = why;
    for (const done of pending.values()) done({ error: { message: why } });
    pending.clear();
    for (const list of waiters.values()) for (const w of list) w.reject(new Error(why));
    waiters.clear();
  };
  ws.onclose = () => gone('Chrome closed the connection.');
  ws.onerror = () => gone('The connection to Chrome failed.');
  ws.onmessage = (event) => {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; error?: { message: string }; result?: unknown };
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    } else if (msg.method) {
      for (const fn of handlers.get(msg.method) ?? []) {
        try {
          fn(msg.params ?? {});
        } catch {
          // A handler that trips never takes the conductor down; the render fails on its own timeout.
        }
      }
      for (const w of waiters.get(msg.method) ?? []) w.resolve();
      waiters.delete(msg.method);
    }
  };
  const raw = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    withTimeout(
      new Promise<any>((resolve, reject) => {
        if (closed) return reject(new Error(closed));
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
    once: (event) =>
      withTimeout(
        new Promise<void>((resolve, reject) => {
          if (closed) return reject(new Error(closed));
          waiters.set(event, [...(waiters.get(event) ?? []), { resolve, reject }]);
        }),
        event,
      ),
    on: (event, fn) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
    close: () => {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Images from the web

/** A host name an image may not come from: this machine or a private network, by its name alone. */
export function privateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (isIP(h)) return privateAddress(h);
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa') || !h.includes('.');
}

// Addresses that are not the public internet: this machine, private and shared networks, link-local
// (cloud metadata), benchmarking, documentation, multicast and reserved space, and the IPv6 forms that
// carry an IPv4 address inside (mapped, NAT64, 6to4, Teredo), which could point at any of those.
const NOT_PUBLIC_V4 = new BlockList();
// Apart: one list checks an IPv4 address against IPv6 rules too, and ::/96 would catch them all.
const NOT_PUBLIC_V6 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  NOT_PUBLIC_V4.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 96],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  NOT_PUBLIC_V6.addSubnet(net, bits, 'ipv6');
}

/** An IP address that is not on the public internet (or not an address at all). */
export function privateAddress(ip: string): boolean {
  const a = ip.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const family = isIP(a);
  if (!family) return true;
  return family === 4 ? NOT_PUBLIC_V4.check(a, 'ipv4') : NOT_PUBLIC_V6.check(a, 'ipv6');
}

export interface FetchedImage {
  mime: string;
  data: Buffer;
}

export interface ImageFetchOptions {
  signal?: AbortSignal;
  /** Every address a name resolves to (dns.lookup with all: true by default). */
  lookup?(host: string): Promise<Array<{ address: string; family: number }>>;
  /** Whether an address may be fetched from: public ones only by default. */
  allowAddress?(ip: string): boolean;
  /** Tests only: plain http, for a local server standing in for a host on the web. */
  plainHttp?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

/**
 * An image from the web, fetched by the conductor for a render: GET only, https, every address the
 * name resolves to public, the connection made to the address that was checked (so the name cannot
 * resolve elsewhere in between), each redirect checked the same way, an image type, a size cap and a
 * time limit. Throws when any of that fails.
 */
export async function fetchImage(url: string, opts: ImageFetchOptions = {}): Promise<FetchedImage> {
  const lookup = opts.lookup ?? ((host: string) => dns.lookup(host, { all: true, verbatim: true }));
  const allow = opts.allowAddress ?? ((ip: string) => !privateAddress(ip));
  const maxBytes = opts.maxBytes ?? DESIGN_LIMITS.asset;
  const signal = AbortSignal.any([AbortSignal.timeout(opts.timeoutMs ?? 10_000), ...(opts.signal ? [opts.signal] : [])]);
  let current = url;
  for (let hop = 0; hop <= (opts.maxRedirects ?? 3); hop++) {
    signal.throwIfAborted();
    const u = new URL(current);
    if (u.protocol !== (opts.plainHttp ? 'http:' : 'https:')) throw new Error(`Only https images: ${u.protocol}`);
    if (u.username || u.password) throw new Error('No credentials in image links.');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!isIP(host) && privateHost(host)) throw new Error(`${host} is not a public host.`);
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host);
    if (!addresses.length || addresses.some((a) => !allow(a.address))) throw new Error(`${host} is not a public host.`);
    const pinned = addresses[0]!;
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = (opts.plainHttp ? httpRequest : httpsRequest)(
        u,
        {
          method: 'GET',
          signal,
          headers: { accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8', 'user-agent': 'Mozilla/5.0 (compatible; design render)' },
          // The connection goes to the address checked above, never to a second lookup of the name.
          lookup: ((_name: string, o: { all?: boolean }, cb: (...args: unknown[]) => void) =>
            o?.all ? cb(null, [{ address: pinned.address, family: pinned.family }]) : cb(null, pinned.address, pinned.family)) as never,
        },
        resolve,
      );
      req.on('error', reject);
      req.end();
    });
    const status = res.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
      res.resume();
      current = new URL(res.headers.location, current).toString();
      continue;
    }
    const mime = String(res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (status !== 200 || !mime.startsWith('image/')) {
      res.resume();
      throw new Error(`Not an image (${status} ${mime || 'no type'}).`);
    }
    if (Number(res.headers['content-length'] ?? 0) > maxBytes) {
      res.destroy();
      throw new Error('The image is too large.');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) {
        res.destroy();
        throw new Error('The image is too large.');
      }
      chunks.push(chunk);
    }
    return { mime, data: Buffer.concat(chunks) };
  }
  throw new Error('Too many redirects.');
}

// ---------------------------------------------------------------------------
// The loopback server a render's pages come from

/**
 * The server for one render: its pages and files under `prefix` (random), GET only, nothing
 * readable by another origin. No request can throw: a bad one gets 400 or 404.
 */
export function pageServer(pages: ReadonlyMap<string, string>, files: ReadonlyMap<string, { mime: string; data: Buffer }>): Server {
  const server = createServer((req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end();
        return;
      }
      let path: string;
      try {
        path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
      const page = pages.get(path);
      if (page !== undefined) {
        res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
        res.end(page);
        return;
      }
      const f = files.get(path);
      if (!f) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { ...headers, 'content-type': f.mime });
      res.end(f.data);
    } catch {
      res.destroy();
    }
  });
  server.on('clientError', (_err, socket) => socket.destroy());
  return server;
}

// ---------------------------------------------------------------------------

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
  /** Stops the render: Chrome is killed and the promise rejects. */
  signal?: AbortSignal;
  /** How long a page waits for fonts and images (15 s). */
  imageWaitMs?: number;
  /** How an https image is fetched (fetchImage; tests stand in for the web). */
  fetchImage?(url: string, signal: AbortSignal): Promise<FetchedImage>;
}

/** Renders frames one after another in one Chrome. Answers the images in the same order. */
export async function renderFrames(jobs: RenderJob[], opts: RenderOptions): Promise<Buffer[]> {
  if (!jobs.length) return [];
  opts.signal?.throwIfAborted();
  const chrome = opts.chrome ?? chromePath();
  const getImage = opts.fetchImage ?? ((url: string, signal: AbortSignal) => fetchImage(url, { signal }));
  const wait = Math.max(0, opts.imageWaitMs ?? IMAGE_WAIT_MS);
  // The pages and their files, served from loopback for this render only, under a path no one else knows.
  const prefix = `/${randomBytes(16).toString('hex')}`;
  const pages = new Map<string, string>();
  const files = new Map<string, { mime: string; data: Buffer }>();
  jobs.forEach((job, i) => {
    const doc = designFrameDocument(job.frame, opts.kit, (ref) => `${prefix}/${ref}`);
    // No script runs: the page says so, and script requests are refused below.
    pages.set(`${prefix}/page-${i}.html`, doc.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'">`));
    for (const ref of designRefs(`${opts.kit.css}\n${job.frame.html}`)) {
      if (files.has(`${prefix}/${ref}`)) continue;
      const f = opts.file(ref);
      if (f) files.set(`${prefix}/${ref}`, f);
    }
  });
  const server = pageServer(pages, files);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  server.on('error', () => undefined);
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const profile = mkdtempSync(join(tmpdir(), 'crew-design-render-'));
  let child: ChildProcess | undefined;
  const removeProfile = () => rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  const forget = onConductorExit(() => {
    if (child) killChrome(child);
    removeProfile();
  });
  // Aborted, or Chrome gone: the render stops at once instead of waiting on a dead connection.
  const stop = new AbortController();
  const onAbort = () => stop.abort(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error('The render was stopped.'));
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const stopped = new Promise<never>((_, reject) => stop.signal.addEventListener('abort', () => reject(stop.signal.reason), { once: true }));
  stopped.catch(() => undefined);
  /** Image fetches still running for the page on screen. */
  const inflight = new Set<AbortController>();
  /** The one page that may load as a document right now. */
  let showing = '';
  try {
    return await Promise.race([
      stopped,
      (async () => {
        const started = launch(chrome, profile);
        child = started.child;
        child.on('exit', () => stop.abort(new Error('Chrome quit during the render.')));
        if (stop.signal.aborted) killChrome(child);
        stop.signal.addEventListener('abort', () => killChrome(started.child), { once: true });
        const tab = await openTab(await started.wsUrl);
        try {
          // Every request: this render's own pages and files, or an https image (fetched here). Nothing else.
          tab.on('Fetch.requestPaused', (p) => {
            const requestId = p.requestId;
            const request = (p.request ?? {}) as { url?: string; method?: string };
            const refuse = (reason = 'BlockedByClient') => void tab.send('Fetch.failRequest', { requestId, errorReason: reason }).catch(() => undefined);
            let u: URL;
            try {
              u = new URL(String(request.url));
            } catch {
              return refuse();
            }
            if (request.method !== 'GET') return refuse();
            // The page leaving itself (a meta refresh, a link): a 204 keeps it where it is, where a
            // refusal would put Chrome's error page in the shot.
            if (p.resourceType === 'Document' && u.toString() !== showing) {
              void tab.send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: [], body: '' }).catch(() => undefined);
              return;
            }
            if (u.origin === origin && u.pathname.startsWith(`${prefix}/`)) {
              void tab.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
              return;
            }
            if (u.protocol !== 'https:' || p.resourceType !== 'Image') return refuse();
            const ctl = new AbortController();
            inflight.add(ctl);
            getImage(u.toString(), ctl.signal)
              .then(
                (img) =>
                  tab.send('Fetch.fulfillRequest', {
                    requestId,
                    responseCode: 200,
                    responseHeaders: [
                      { name: 'Content-Type', value: img.mime },
                      { name: 'X-Content-Type-Options', value: 'nosniff' },
                    ],
                    body: img.data.toString('base64'),
                  }),
                () => tab.send('Fetch.failRequest', { requestId, errorReason: ctl.signal.aborted ? 'Aborted' : 'BlockedByClient' }),
              )
              .catch(() => undefined)
              .finally(() => inflight.delete(ctl));
          });
          await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
          await tab.send('Page.enable');
          const out: Buffer[] = [];
          for (let i = 0; i < jobs.length; i++) {
            const { frame } = jobs[i]!;
            const scale = Math.min(1, Math.max(0.05, jobs[i]!.scale ?? 1));
            await tab.send('Emulation.setDeviceMetricsOverride', { width: frame.width, height: frame.height, deviceScaleFactor: 1, mobile: false });
            // Not the load event: an image whose host never answers would hold it for as long as it likes.
            const ready = tab.once('Page.domContentEventFired');
            showing = `${origin}${prefix}/page-${i}.html`;
            const nav = await tab.send('Page.navigate', { url: showing });
            if (nav?.errorText) throw new Error(`Could not open the frame (${nav.errorText}).`);
            await ready;
            // Fonts, images and the load event, for at most `wait`; then two frames so the layout has settled.
            await tab.send('Runtime.evaluate', {
              expression: `Promise.race([
                Promise.all([
                  document.fonts.ready,
                  new Promise((r) => (document.readyState === 'complete' ? r() : addEventListener('load', r, { once: true }))),
                  ...[...document.images].map((i) => i.decode().catch(() => {})),
                ]),
                new Promise((r) => setTimeout(r, ${wait})),
              ]).then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))`,
              awaitPromise: true,
            });
            const format = jobs[i]!.format ?? 'png';
            const { data } = await tab.send('Page.captureScreenshot', {
              format,
              ...(format === 'jpeg' ? { quality: 85 } : {}),
              clip: { x: 0, y: 0, width: frame.width, height: frame.height, scale },
            });
            // Images still on their way are given up: the shot has them empty.
            for (const ctl of inflight) ctl.abort();
            out.push(Buffer.from(data as string, 'base64'));
          }
          return out;
        } finally {
          tab.close();
        }
      })(),
    ]);
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    for (const ctl of inflight) ctl.abort();
    server.close();
    server.closeAllConnections();
    if (child) {
      const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>((r) => child!.once('exit', () => r()));
      killChrome(child);
      // Chrome's helpers write to the profile until they are gone.
      await withTimeout(exited, 'quit', 5000).catch(() => undefined);
    }
    removeProfile();
    forget();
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
    // Stopped while it waited its turn: no Chrome for it.
    opts.signal?.throwIfAborted();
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
