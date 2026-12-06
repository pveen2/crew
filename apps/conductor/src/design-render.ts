// Renders design frames to PNG with headless Chrome or Chromium, driven over the DevTools protocol
// (the one-shot --screenshot flag hangs on a server's Linux ARM Chromium and never writes the file).
//
// The page is the frame as the app draws it (designFrameDocument), served from a loopback server
// that lives for one render and holds only that page and the files it names: the design's images
// and the kit's fonts and logos, under a random path no other page on this machine can guess.
//
// Chrome reaches nothing else. That server is also its only proxy, loopback included, and no name
// resolves (host-resolver-rules), so a connection Chrome opens on its own (a preconnect, a prefetch,
// a DNS prefetch) goes to that server, which answers nothing but its own paths. Every request a page
// makes is checked as well: that server, and https images the frame links, and nothing else (no
// file: urls, no other hosts, no scripts). Images from the web are fetched here, not by Chrome, from
// an address checked to be public and then used for the connection itself, so a name that resolves
// to this machine or a private network never gets a request; and only for a render whose asker may
// use the web (an agent with webAccess off gets its outside images left out, and told so).
//
// A render can only fail its own promise: every wait is made with its failure handled, nothing in
// here throws into the conductor, its errors are RenderErrors (main.ts logs one that slips through
// instead of exiting), and Chrome, its helpers and its profile are removed when the render ends,
// fails, is aborted, or the conductor exits.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { existsSync, mkdtempSync, readdirSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESIGN_LIMITS, designFrameDocument, designRefs, tokenizeHtml, withoutNestedPages, type DesignFrame, type DesignKit } from '@crew/protocol';
import { sniffDesignImage } from './designs.ts';

/** A render's own failure: it belongs to the request that asked for the render, never to the conductor. */
export class RenderError extends Error {}
/** Too many renders waiting already: the asker should try again in a moment (HTTP 503). */
export class RenderBusyError extends RenderError {}
/**
 * An image from the web that could not be had. `permanent`: asking again soon gets the same answer
 * (not https, not a public host, not an image, too large, gone at its address: a 4xx other than 408
 * and 429); otherwise it may come next time (a timeout, a dropped connection, a 5xx, a full budget).
 */
export class WebImageError extends RenderError {
  readonly permanent: boolean;
  constructor(message: string, permanent: boolean) {
    super(message);
    this.permanent = permanent;
  }
}

/** What main.ts calls once at start: the safety net below, on every rejection nobody handled. */
export function installRenderSafetyNet(): void {
  process.on('unhandledRejection', renderSafetyNet);
}

/**
 * For process.on('unhandledRejection') in main.ts (installRenderSafetyNet). Node ends the process on a rejection nobody
 * handled, and that stays so for everything else (a bug elsewhere must not leave the conductor
 * running in a state no one checked): this rethrows it. A RenderError that slipped through is only
 * logged, as a render's failure belongs to its own request. With other listeners (a test runner),
 * they decide.
 */
export function renderSafetyNet(reason: unknown): void {
  if (reason instanceof RenderError) {
    console.warn(`[design render] ${reason.message}`);
    return;
  }
  if (process.listenerCount('unhandledRejection') > 1) return;
  throw reason;
}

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
  if (!found) throw new RenderError('No Chrome or Chromium found to render designs with. Install one, or set CREW_CHROME_PATH to its program in the conductor environment.');
  return found;
}

const TIMEOUT_MS = 60_000;
/** How long a page waits for its fonts and images before the shot; what has not come by then stays empty. */
const IMAGE_WAIT_MS = 15_000;

/** Images from the web one render fetches at once, at most. */
const FETCHES_AT_ONCE = 4;
/** Different images from the web one page may name; more are left out. */
const OUTSIDE_IMAGES_PER_PAGE = 40;
/** Bytes of images from the web one render takes in, all together. */
const OUTSIDE_BYTES_PER_RENDER = 48 * 1024 * 1024;
/** Renders waiting for their turn; one more is refused as busy. */
const QUEUED_MAX = 6;

/** `promise`, or a RenderError after `ms`. The timer goes with it either way. */
function withTimeout<T>(promise: Promise<T>, what: string, ms = TIMEOUT_MS, onTimeout?: () => void): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        reject(new RenderError(`Chrome timed out (${what}).`));
      }, ms);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

/** A promise someone may never wait for: its failure is handled here too, so it can never go unhandled. */
function quiet<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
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

/**
 * Chrome and its helpers: it runs in a process group of its own (its pid is the group's id), so one
 * kill reaches them all. Also once Chrome itself has exited: a helper it left behind is still in
 * that group (a group's id is not handed out again while anything is in it).
 */
function killGroup(pgid: number | undefined, child?: ChildProcess): void {
  if (pgid === undefined) return;
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // No such group (all gone), or not ours to signal: at least Chrome itself.
    try {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** Whether anything is left in the process group `pgid`. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    // EPERM: something is there, only not ours to signal.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Waits until Chrome's process group is empty, for at most `ms`: its helpers write to the profile until they are gone. */
async function groupGone(pgid: number | undefined, ms: number): Promise<void> {
  if (pgid === undefined) return;
  const until = Date.now() + ms;
  while (groupAlive(pgid) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
}

const PROFILE_PREFIX = 'crew-design-render-';
/** How long the delete of a profile keeps trying, in steps that grow from 50 ms. */
export const PROFILE_DELETE_MS = 2500;
/** A profile left behind older than this is a render's that has ended (no render runs this long). */
export const STALE_PROFILE_MS = 5 * 60_000;

/** Deletes a folder now, or answers why not; never throws. */
function tryRemove(dir: string): Error | undefined {
  try {
    rmSync(dir, { recursive: true, force: true });
    return undefined;
  } catch (err) {
    return err as Error;
  }
}

/**
 * Deletes a render's Chrome profile, trying again for a while (something still writing in it makes
 * the delete fail with ENOTEMPTY). When it still fails it is left for sweepRenderProfiles and said
 * once: the render itself succeeded, and cleaning up after it never fails it.
 */
export async function removeProfile(dir: string, ms = PROFILE_DELETE_MS): Promise<boolean> {
  const until = Date.now() + ms;
  let wait = 50;
  for (;;) {
    const err = tryRemove(dir);
    if (!err) return true;
    if (Date.now() + wait > until) {
      console.warn(`[design render] Left Chrome's profile ${dir} to be removed later (${err.message}).`);
      return false;
    }
    await new Promise((r) => setTimeout(r, wait));
    wait = Math.min(wait * 2, 800);
  }
}

/** Whether a Chrome is still running on the profile `dir` (a long render's): its lock names its pid. */
function chromeRunsIn(dir: string): boolean {
  let lock: string;
  try {
    lock = readlinkSync(join(dir, 'SingletonLock'));
  } catch {
    return false;
  }
  const pid = Number(/-(\d+)$/.exec(lock)?.[1]);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Removes the profiles renders left behind (see removeProfile) once they are older than `olderThanMs`,
 * so a render running now keeps its own. Run at conductor start and before every render; never throws.
 */
export function sweepRenderProfiles(olderThanMs = STALE_PROFILE_MS, dir = tmpdir()): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith(PROFILE_PREFIX)) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs < olderThanMs) continue;
    } catch {
      continue;
    }
    if (chromeRunsIn(path)) continue;
    tryRemove(path);
  }
}

/**
 * Flags for a Chrome that reaches only `proxy` (the render's own server): every request, loopback
 * too, goes through it, and no name resolves. They exist in every Chrome and Chromium this runs
 * with, including a server's Linux ARM Chromium.
 */
export function isolationFlags(proxy: string): string[] {
  return [`--proxy-server=http://${proxy}`, '--proxy-bypass-list=<-loopback>', `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${proxy.replace(/:\d+$/, '')}`];
}

/** Starts headless Chrome and resolves with its DevTools WebSocket address. */
function launch(chrome: string, profile: string, proxy: string): { child: ChildProcess; wsUrl: Promise<string> } {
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
      ...isolationFlags(proxy),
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
    child.on('error', (err) => reject(new RenderError(`Could not start Chrome: ${err.message}`)));
    child.on('exit', (code) => reject(new RenderError(`Chrome exited (${code}) before it started: ${log.trim().slice(-300)}`)));
  });
  return { child, wsUrl: quiet(withTimeout(wsUrl, 'start')) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Cdp = (method: string, params?: Record<string, unknown>) => Promise<any>;

interface Tab {
  send: Cdp;
  /** The next `event`. Made with its failure handled: when nobody waits for it after all, it fails quietly. */
  once(event: string): Promise<void>;
  on(event: string, fn: (params: Record<string, unknown>) => void): void;
  close(): void;
}

/** One page target over a flat DevTools session. When the connection goes, everything waiting on it fails. */
async function openTab(wsUrl: string): Promise<Tab> {
  const ws = new WebSocket(wsUrl);
  let closed: string | null = null;
  const pending = new Map<number, (msg: { error?: { message: string }; result?: unknown }) => void>();
  const waiters = new Map<string, Array<{ resolve: () => void; reject: (err: Error) => void }>>();
  const handlers = new Map<string, Array<(params: Record<string, unknown>) => void>>();
  const gone = (why: string) => {
    if (closed) return;
    closed = why;
    for (const done of pending.values()) done({ error: { message: why } });
    pending.clear();
    for (const list of waiters.values()) for (const w of list) w.reject(new RenderError(why));
    waiters.clear();
  };
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new RenderError('Could not reach Chrome.'));
    }),
    'connect',
    TIMEOUT_MS,
    () => ws.close(),
  );
  let nextId = 0;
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
  const raw = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
    let id = 0;
    return withTimeout(
      new Promise<any>((resolve, reject) => {
        if (closed) return reject(new RenderError(closed));
        id = ++nextId;
        pending.set(id, (msg) => (msg.error ? reject(new RenderError(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
        try {
          ws.send(JSON.stringify({ id, method, params, sessionId }));
        } catch {
          pending.delete(id);
          reject(new RenderError('The connection to Chrome failed.'));
        }
      }),
      method,
      TIMEOUT_MS,
      () => pending.delete(id),
    );
  };
  const { targetId } = await raw('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await raw('Target.attachToTarget', { targetId, flatten: true });
  return {
    send: (method, params) => raw(method, params, sessionId),
    once: (event) => {
      let entry: { resolve: () => void; reject: (err: Error) => void } | undefined;
      return quiet(
        withTimeout(
          new Promise<void>((resolve, reject) => {
            if (closed) return reject(new RenderError(closed));
            entry = { resolve, reject };
            waiters.set(event, [...(waiters.get(event) ?? []), entry]);
          }),
          event,
          TIMEOUT_MS,
          // Given up on: out of the list, so the connection closing later rejects nothing.
          () => waiters.set(event, (waiters.get(event) ?? []).filter((w) => w !== entry)),
        ),
      );
    },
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

/** Bytes still allowed in, shared by the fetches of one render. */
export interface ByteBudget {
  left: number;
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
  /** Shared with the other fetches of a render: every byte taken in counts against it. */
  budget?: ByteBudget;
}

/**
 * What an image from the web really is, by its first bytes: PNG, JPEG, WebP or GIF (as the images a
 * design stores) or AVIF. Anything else, SVG included (it can carry links and more), is no image here.
 */
export function sniffWebImage(buf: Buffer): string | undefined {
  const known = sniffDesignImage(buf);
  if (known) return known;
  // AVIF: an ISO media file whose ftyp box names avif or avis as its brand or a compatible one.
  if (buf.length >= 16 && buf.toString('ascii', 4, 8) === 'ftyp') {
    const size = Math.min(buf.readUInt32BE(0), buf.length, 256);
    for (let at = 8; at + 4 <= size; at += 4) {
      if (at === 12) continue;
      const brand = buf.toString('ascii', at, at + 4);
      if (brand === 'avif' || brand === 'avis') return 'image/avif';
    }
  }
  return undefined;
}

/**
 * An image from the web, fetched by the conductor for a render or an export: GET only, https, every
 * address the name resolves to public, the connection made to the address that was checked (so the
 * name cannot resolve elsewhere in between) and never shared with another request (no keep-alive
 * pool, where a socket opened to an earlier address could be reused), each redirect checked the same
 * way, bytes that really are an image, a size cap and a time limit. Throws when any of that fails.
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
    if (u.protocol !== (opts.plainHttp ? 'http:' : 'https:')) throw new WebImageError(`Only https images: ${u.protocol}`, true);
    if (u.username || u.password) throw new WebImageError('No credentials in image links.', true);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!isIP(host) && privateHost(host)) throw new WebImageError(`${host} is not a public host.`, true);
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host);
    if (!addresses.length || addresses.some((a) => !allow(a.address))) throw new WebImageError(`${host} is not a public host.`, true);
    const pinned = addresses[0]!;
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = (opts.plainHttp ? httpRequest : httpsRequest)(
        u,
        {
          method: 'GET',
          signal,
          // A connection of its own, closed after: the pin holds for this request only.
          agent: false,
          headers: { accept: 'image/avif,image/webp,image/png,image/*;q=0.8', 'user-agent': 'Mozilla/5.0 (compatible; design render)', connection: 'close' },
          // The connection goes to the address checked above, never to a second lookup of the name.
          lookup: ((_name: string, o: { all?: boolean }, cb: (...args: unknown[]) => void) =>
            o?.all ? cb(null, [{ address: pinned.address, family: pinned.family }]) : cb(null, pinned.address, pinned.family)) as never,
        },
        resolve,
      );
      req.on('error', reject);
      req.end();
    });
    // A response that breaks off later fails the read below, never the process.
    res.on('error', () => undefined);
    const status = res.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
      res.destroy();
      current = new URL(res.headers.location, current).toString();
      continue;
    }
    const claimed = String(res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (status !== 200 || !claimed.startsWith('image/')) {
      res.destroy();
      // Gone or refused at its address, or a page: permanent. A busy or broken server may answer next time.
      const permanent = status === 200 || (status >= 400 && status < 500 && status !== 408 && status !== 429);
      throw new WebImageError(`Not an image (${status} ${claimed || 'no type'}).`, permanent);
    }
    const declared = Number(res.headers['content-length'] ?? 0);
    if (declared > maxBytes || (opts.budget && declared > opts.budget.left)) {
      res.destroy();
      throw declared > maxBytes ? new WebImageError('The image is too large.', true) : new WebImageError('The images being fetched are too large together.', false);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (opts.budget) opts.budget.left -= chunk.length;
      if (size > maxBytes || (opts.budget && opts.budget.left < 0)) {
        res.destroy();
        throw size > maxBytes ? new WebImageError('The image is too large.', true) : new WebImageError('The images being fetched are too large together.', false);
      }
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    // What it is comes from its bytes: a page or a script sent as image/png is no image.
    const mime = sniffWebImage(data);
    if (!mime) throw new WebImageError(`Not an image (its bytes are not PNG, JPEG, WebP, GIF or AVIF, though it says ${claimed}).`, true);
    return { mime, data };
  }
  throw new WebImageError('Too many redirects.', true);
}

// ---------------------------------------------------------------------------
// The loopback server a render's pages come from

/**
 * The server for one render: its pages and files under `prefix` (random), GET only, nothing
 * readable by another origin. It is Chrome's proxy too, so a request may name any address: only its
 * own (127.0.0.1 and its port) is answered, and nothing is ever passed on. No request can throw: a
 * bad one gets 400 or 404.
 */
export function pageServer(pages: ReadonlyMap<string, string>, files: ReadonlyMap<string, { mime: string; data: Buffer }>): Server {
  const server = createServer((req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end();
        return;
      }
      const self = `127.0.0.1:${(server.address() as AddressInfo | null)?.port ?? 0}`;
      let path: string;
      try {
        // A request to the proxy names the whole address; one made to this server only a path.
        const target = new URL(req.url ?? '/', `http://${req.headers.host ?? self}`);
        if (target.protocol !== 'http:' || target.host !== self) {
          res.writeHead(404).end();
          return;
        }
        path = decodeURIComponent(target.pathname);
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
  // A tunnel (https or a WebSocket through the proxy) leads nowhere.
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.destroy());
  return server;
}

/** Links that make Chrome open a connection or fetch on its own, outside the page's requests. */
const HINT_RELS = /(?:^|\s)(?:preconnect|dns-prefetch|preload|prefetch|prerender|modulepreload|next|prev)(?:\s|$)/i;

/**
 * The frame's html as Chrome gets it for a render: without links that hint at connections, and
 * without nested pages (an <iframe srcdoc> is not a request, so no policy keeps it out). The stored
 * frame is not changed.
 */
export function renderableHtml(html: string): string {
  const frame = withoutNestedPages(html);
  let out = '';
  let at = 0;
  for (const t of tokenizeHtml(frame)) {
    if (t.type !== 'start' || t.name !== 'link' || !t.attrs.some((a) => a.name === 'rel' && HINT_RELS.test(a.value))) continue;
    out += frame.slice(at, t.start);
    at = t.end;
  }
  return at ? out + frame.slice(at) : frame;
}

// ---------------------------------------------------------------------------

export interface RenderJob {
  frame: Pick<DesignFrame, 'width' | 'height' | 'html'>;
  /** Output pixels per frame pixel: 1 for a full-size PNG, less for a smaller look. */
  scale?: number;
  format?: 'png' | 'jpeg';
}

/** What happened to a page's images from the web. */
export interface PageReport {
  /** Not fetched: the asker may not use the web, or the page named too many. */
  leftOut: string[];
  /** Fetched and failed, with why (or did not come in time). */
  failed: Array<{ url: string; why: string }>;
}

export interface RenderResult {
  /** One image per job, in order. */
  shots: Buffer[];
  pages: PageReport[];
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
  /** Whether images from the web are fetched (default true). False for an agent without web access. */
  web?: boolean;
  /** How an https image is fetched (fetchImage; tests stand in for the web). */
  fetchImage?(url: string, signal: AbortSignal, budget: ByteBudget): Promise<FetchedImage>;
}

/** Runs `fn` with at most `n` running at once. */
function limiter(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return (fn) =>
    new Promise((resolve, reject) => {
      const go = () => {
        running += 1;
        fn()
          .then(resolve, reject)
          .finally(() => {
            running -= 1;
            waiting.shift()?.();
          });
      };
      if (running < n) go();
      else waiting.push(go);
    });
}

/** Renders frames one after another in one Chrome. Answers the images in the same order. */
export async function renderFrames(jobs: RenderJob[], opts: RenderOptions): Promise<RenderResult> {
  if (!jobs.length) return { shots: [], pages: [] };
  opts.signal?.throwIfAborted();
  const chrome = opts.chrome ?? chromePath();
  const getImage = opts.fetchImage ?? ((url: string, signal: AbortSignal, budget: ByteBudget) => fetchImage(url, { signal, budget }));
  const web = opts.web ?? true;
  const wait = Math.max(0, opts.imageWaitMs ?? IMAGE_WAIT_MS);
  // The pages and their files, served from loopback for this render only, under a path no one else knows.
  const prefix = `/${randomBytes(16).toString('hex')}`;
  const pages = new Map<string, string>();
  const files = new Map<string, { mime: string; data: Buffer }>();
  jobs.forEach((job, i) => {
    const doc = designFrameDocument({ ...job.frame, html: renderableHtml(job.frame.html) }, opts.kit, (ref) => `${prefix}/${ref}`);
    // No script runs and nothing nests: the page says so, and such requests are refused below.
    pages.set(
      `${prefix}/page-${i}.html`,
      doc.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'">`),
    );
    for (const ref of [...designRefs(opts.kit.css, 'css'), ...designRefs(job.frame.html)]) {
      if (files.has(`${prefix}/${ref}`)) continue;
      const f = opts.file(ref);
      if (f) files.set(`${prefix}/${ref}`, f);
    }
  });
  const reports: PageReport[] = jobs.map(() => ({ leftOut: [], failed: [] }));
  const server = pageServer(pages, files);
  await new Promise<void>((resolve, reject) => {
    server.once('error', (err) => reject(new RenderError(`Could not serve the frame: ${err.message}`)));
    server.listen(0, '127.0.0.1', () => resolve());
  });
  server.on('error', () => undefined);
  const self = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const origin = `http://${self}`;
  sweepRenderProfiles();
  const profile = mkdtempSync(join(tmpdir(), PROFILE_PREFIX));
  let child: ChildProcess | undefined;
  /** Chrome's process group, kept until cleanup is done (its helpers may outlive Chrome). */
  let pgid: number | undefined;
  const forget = onConductorExit(() => {
    killGroup(pgid, child);
    // The process is going: one try, and what is left goes in the next start's sweep.
    tryRemove(profile);
  });
  // Aborted, or Chrome gone: the render stops at once instead of waiting on a dead connection.
  const stop = new AbortController();
  const onAbort = () => stop.abort(new RenderError(opts.signal?.reason instanceof Error ? opts.signal.reason.message : 'The render was stopped.'));
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const stopped = quiet(new Promise<never>((_, reject) => stop.signal.addEventListener('abort', () => reject(stop.signal.reason), { once: true })));
  // Aborted while the server was starting: the event has been and gone.
  if (opts.signal?.aborted) onAbort();
  /** Image fetches still running for the page on screen. */
  const inflight = new Map<AbortController, { url: string; page: number }>();
  const fetchSlot = limiter(FETCHES_AT_ONCE);
  const budget: ByteBudget = { left: OUTSIDE_BYTES_PER_RENDER };
  /** Each page's images from the web, by url: one fetch for an image named many times. */
  const fetched = new Map<string, Promise<FetchedImage>>();
  /** The one page that may load as a document right now, and which job it is. */
  let showing = '';
  let page = 0;
  try {
    return await Promise.race([
      stopped,
      (async () => {
        stop.signal.throwIfAborted();
        const started = launch(chrome, profile, self);
        child = started.child;
        pgid = child.pid;
        child.on('exit', () => stop.abort(new RenderError('Chrome quit during the render.')));
        if (stop.signal.aborted) killGroup(pgid, child);
        stop.signal.addEventListener('abort', () => killGroup(pgid, started.child), { once: true });
        const tab = await openTab(await started.wsUrl);
        try {
          // Every request: this render's own pages and files, or an https image (fetched here). Nothing else.
          tab.on('Fetch.requestPaused', (p) => {
            const requestId = p.requestId;
            const request = (p.request ?? {}) as { url?: string; method?: string };
            const refuse = (reason = 'BlockedByClient') => void quiet(tab.send('Fetch.failRequest', { requestId, errorReason: reason }));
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
              void quiet(tab.send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: [], body: '' }));
              return;
            }
            if (u.origin === origin && u.pathname.startsWith(`${prefix}/`)) {
              void quiet(tab.send('Fetch.continueRequest', { requestId }));
              return;
            }
            if (u.protocol !== 'https:' || p.resourceType !== 'Image') return refuse();
            const url = u.toString();
            const report = reports[page]!;
            const known = fetched.get(url);
            if (!known && (!web || fetched.size >= OUTSIDE_IMAGES_PER_PAGE)) {
              if (!report.leftOut.includes(url)) report.leftOut.push(url);
              return refuse();
            }
            const ctl = new AbortController();
            inflight.set(ctl, { url, page });
            const image =
              known ??
              quiet(
                fetchSlot(() => {
                  ctl.signal.throwIfAborted();
                  return getImage(url, ctl.signal, budget);
                }),
              );
            if (!known) fetched.set(url, image);
            image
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
                (err: Error) => {
                  if (!report.failed.some((f) => f.url === url)) report.failed.push({ url, why: ctl.signal.aborted ? 'It did not come in time.' : err.message });
                  return tab.send('Fetch.failRequest', { requestId, errorReason: ctl.signal.aborted ? 'Aborted' : 'BlockedByClient' });
                },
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
            page = i;
            fetched.clear();
            await tab.send('Emulation.setDeviceMetricsOverride', { width: frame.width, height: frame.height, deviceScaleFactor: 1, mobile: false });
            // Not the load event: an image whose host never answers would hold it for as long as it likes.
            // Waited for from before the navigation, so it is not missed; if the navigation fails, it fails quietly.
            const ready = tab.once('Page.domContentEventFired');
            showing = `${origin}${prefix}/page-${i}.html`;
            const nav = await tab.send('Page.navigate', { url: showing });
            if (nav?.errorText) throw new RenderError(`Could not open the frame (${nav.errorText}).`);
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
            // Images still on their way are given up: the shot has them empty, and the report says so.
            for (const [ctl, f] of inflight) {
              if (!reports[f.page]!.failed.some((x) => x.url === f.url)) reports[f.page]!.failed.push({ url: f.url, why: 'It did not come in time.' });
              ctl.abort();
            }
            out.push(Buffer.from(data as string, 'base64'));
          }
          return { shots: out, pages: reports };
        } finally {
          tab.close();
        }
      })(),
    ]);
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    for (const ctl of inflight.keys()) ctl.abort();
    server.close();
    server.closeAllConnections();
    if (child) {
      const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>((r) => child!.once('exit', () => r()));
      killGroup(pgid, child);
      // Chrome's helpers write to the profile until they are gone.
      await withTimeout(exited, 'quit', 5000).catch(() => undefined);
      // Helpers that outlived Chrome (or were started as it went) go too, and are waited for.
      killGroup(pgid, child);
      await groupGone(pgid, 3000);
    }
    await removeProfile(profile);
    forget();
    pgid = undefined;
  }
}

// One Chrome at a time: renders wait their turn instead of starting many browsers at once.
let queue: Promise<unknown> = Promise.resolve();
let queued = 0;
/** Recent renders, by page and size: the app asking for the same PNG again gets it at once. */
const recent = new Map<string, { shot: Buffer; page: PageReport }>();
const RECENT_MAX = 24;

/**
 * renderFrames, one call at a time, with recent results kept. A render without the web is kept
 * apart from one with it (never served what the web gave, never giving to one that may use it), and
 * a page whose image from the web failed is not kept, so asking again tries again.
 */
export function renderQueued(jobs: RenderJob[], opts: RenderOptions): Promise<RenderResult> {
  const web = opts.web ?? true;
  const keys = jobs.map((j) =>
    createHash('sha256')
      .update(`${web ? 'web' : 'no-web'}\0${j.frame.width}x${j.frame.height}@${j.scale ?? 1}:${j.format ?? 'png'}\0${opts.kit.version ?? ''}\0${opts.kit.css}\0${j.frame.html}`)
      .digest('hex'),
  );
  if (keys.every((k) => recent.has(k))) return Promise.resolve({ shots: keys.map((k) => recent.get(k)!.shot), pages: keys.map((k) => recent.get(k)!.page) });
  if (queued >= QUEUED_MAX) return Promise.reject(new RenderBusyError('Busy rendering other frames: try again in a moment.'));
  queued += 1;
  const run = queue.then(async () => {
    queued -= 1;
    // Stopped while it waited its turn: no Chrome for it.
    opts.signal?.throwIfAborted();
    const out = await renderFrames(jobs, opts);
    keys.forEach((k, i) => {
      recent.delete(k);
      if (out.pages[i]!.failed.length) return;
      recent.set(k, { shot: out.shots[i]!, page: out.pages[i]! });
      while (recent.size > RECENT_MAX) recent.delete(recent.keys().next().value!);
    });
    return out;
  });
  queue = run.catch(() => undefined);
  return run;
}
