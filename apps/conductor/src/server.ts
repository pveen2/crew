// Local HTTP API and WebSocket. Binds to 127.0.0.1 only. Every request needs
// the app token from ~/.crew/conductor.json; bridge calls use a per-session
// token instead.

import { createReadStream } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { gzip } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { DESIGN_LIMITS } from '@crew/protocol';
import type { ClientMessage, CreateBoardRequest, CreateBoardThreadRequest, CreateModelReferenceRequest, CreateThreadRequest, DeriveMediaRequest, GenerateImagesRequest, MediaListResponse, MediaRef, PinRequest, PinSource, SendDmRequest, SendMessageRequest, ServerMessage } from '@crew/protocol';
import { MediaError } from '@crew/kit/media';
import { MAX_PIN_BYTES, MAX_VIDEO_PIN_BYTES, PIN_TYPES, Refused, normalizeMediaMime, type Runtime } from './runtime.ts';
import { connections, signIn } from './connections.ts';
import { accessEmail, accessEnabled, accessExpiry } from './access.ts';
import { cancelLogin, loginInput, loginState } from './server-login.ts';
import { PUBLIC_WEB_FILES, serveWeb } from './web.ts';
import { DesignConflictError, DesignInputError, DesignNotFoundError } from './designs.ts';
import { RenderBusyError, WebImageError } from './design-render.ts';
import { WebImageBusyError } from './design-images.ts';

/** A conductor on a (Linux) server rather than someone's Mac. */
const onServer = process.platform !== 'darwin';
/** CREW_ADMINS: who may sign tools in on a server (comma-separated emails). */
const admins = new Set((process.env.CREW_ADMINS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean));
const isAdmin = (email: string | null) => Boolean(email && admins.has(email.toLowerCase()));

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    // Room for a few attached images (base64).
    if (data.length > 60_000_000) throw new Error('Request too large');
  }
  return (data ? JSON.parse(data) : {}) as T;
}

/** A JSON object from the body, for the design routes: anything else (null, a list, a number) is the caller's mistake (400). */
async function readDesignJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readJson<unknown>(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new DesignInputError('Send a JSON object.');
  return body as Record<string, unknown>;
}

async function readBinary(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) throw new MediaError(`That file is larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks, size);
}

type MediaSource = { mime: string; data: Buffer } | { mime: string; path: string; size: number };

/** Sends a media file, honouring single byte Range requests and streaming from disk when possible. */
function sendMedia(req: IncomingMessage, res: ServerResponse, file: MediaSource, headers: Record<string, string>): void {
  const total = 'data' in file ? file.data.length : file.size;
  const range = req.headers.range;
  const pipeRange = (start: number, end: number) => {
    if ('data' in file) {
      res.end(file.data.subarray(start, end + 1));
      return;
    }
    if (total === 0) {
      res.end();
      return;
    }
    const stream = createReadStream(file.path, { start, end });
    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  };
  if (typeof range === 'string' && /^bytes=(?:\d+-\d*|-\d+)$/.test(range.trim())) {
    const [rawStart, rawEnd] = range.trim().slice(6).split('-');
    let start: number;
    let end: number;
    if (!rawStart && rawEnd) {
      const suffix = Number(rawEnd);
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = Number(rawStart);
      end = rawEnd ? Math.min(total - 1, Number(rawEnd)) : total - 1;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= total) {
      res.writeHead(416, { 'content-range': `bytes */${total}`, 'accept-ranges': 'bytes', ...headers });
      res.end();
      return;
    }
    res.writeHead(206, {
      'content-type': file.mime,
      'content-length': String(end - start + 1),
      'content-range': `bytes ${start}-${end}/${total}`,
      'accept-ranges': 'bytes',
      ...headers,
    });
    pipeRange(start, end);
    return;
  }
  res.writeHead(200, { 'content-type': file.mime, 'content-length': String(total), 'accept-ranges': 'bytes', ...headers });
  pipeRange(0, Math.max(0, total - 1));
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded) return;
  const json = JSON.stringify(body);
  const accept = String(res.req?.headers['accept-encoding'] ?? '');
  const acceptsGzip = accept.split(',').some((item) => {
    const [encoding, quality] = item.trim().toLowerCase().split(/\s*;\s*/);
    return encoding === 'gzip' && (quality === undefined || /^q=/.test(quality) && Number(quality.slice(2)) > 0);
  });
  if (json.length >= 2048) res.setHeader('vary', 'accept-encoding');
  if (json.length >= 2048 && acceptsGzip) {
    gzip(json, (err, compressed) => {
      if (res.writableEnded) return;
      if (err) {
        res.writeHead(status, { ...headers, 'content-type': 'application/json' });
        res.end(json);
        return;
      }
      res.writeHead(status, {
        ...headers,
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(compressed.length),
      });
      res.end(compressed);
    });
    return;
  }
  res.writeHead(status, { ...headers, 'content-type': 'application/json' });
  res.end(json);
}

/** The thread a socket message is about, if any. */
function threadOf(msg: ServerMessage): string | null {
  switch (msg.kind) {
    case 'event':
      return msg.event.threadId;
    case 'thread':
      return msg.thread.id;
    case 'session':
      return msg.session.threadId;
    case 'turn':
      return msg.turn.threadId;
    case 'inbox':
      return msg.item.threadId;
    case 'doc':
      return msg.doc.threadId;
    case 'design':
      return msg.design.threadId;
    case 'presence':
    case 'draft':
    case 'draft_delta':
      return msg.threadId;
    case 'dm':
      return msg.dm.id;
    case 'dm_message':
      return msg.message.dmId;
    default:
      return null;
  }
}

/** A share token: 32 random bytes, base64url. */
const SHARE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * CREW_PUBLIC_URL: the server's public address (https://crew.example.com), for share
 * links. Only https; a path or anything after the host is dropped.
 */
const PUBLIC_ORIGIN = (() => {
  const raw = process.env.CREW_PUBLIC_URL?.trim();
  if (!raw) return null;
  const url = new URL(raw);
  if (url.protocol !== 'https:') throw new Error('CREW_PUBLIC_URL must start with https://');
  return url.origin;
})();

/**
 * The public link for a share token, always on CREW_PUBLIC_URL: never on a Host or
 * X-Forwarded-Host header, which the caller controls. Without it, no share links.
 */
function shareUrl(token: string): string {
  if (!PUBLIC_ORIGIN) throw new Error('Share links need CREW_PUBLIC_URL (the app’s https address) in the server’s .env.local.');
  return `${PUBLIC_ORIGIN}/s/${token}`;
}

function corsHeaders(res: ServerResponse): void {
  // The app renderer may be served from the Vite dev server in development.
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'authorization, content-type');
  res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
}

export function startServer(runtime: Runtime, opts: { port: number; token: string }) {
  // Threads from before people were recorded were the first admin's: Crew had one person then.
  const firstAdmin = [...admins][0];
  if (accessEnabled && firstAdmin) {
    const claimed = runtime.claimUnownedThreads(firstAdmin);
    if (claimed) console.log(`[people] ${claimed} earlier thread(s) now belong to ${firstAdmin}`);
  }

  const server = createServer(async (req, res) => {
    corsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);

    try {
      // Calls from the MCP bridge inside an agent session.
      if (url.pathname === '/internal/tool' && req.method === 'POST') {
        const body = await readJson<{ sessionId: string; tool: string; args: Record<string, unknown> }>(req);
        const token = String(req.headers['x-crew-bridge'] ?? '');
        if (!body.sessionId || !runtime.checkBridgeToken(body.sessionId, token)) return send(res, 401, { error: 'Unauthorized' });
        // If the agent process goes away while a specialist or an approval is waiting, stop waiting.
        const gone = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) gone.abort();
        });
        try {
          const result = await runtime.handleTool(body.sessionId, body.tool, body.args ?? {}, gone.signal);
          return send(res, 200, typeof result === 'string' ? { text: result } : result);
        } catch (err) {
          return send(res, 200, { error: (err as Error).message });
        }
      }

      // App sign-in through the person's own browser (behind Cloudflare Access):
      // hand the Access login to the app waiting on this Mac, and only there.
      // The iPhone app (?to=ios) signs in in a system sign-in sheet that only
      // returns to the app that opened it, through its crew:// address.
      if (url.pathname === '/auth/app-login' && req.method === 'GET') {
        if (!accessEnabled) return send(res, 404, { error: 'Not found' });
        if (!(await accessEmail(req))) return send(res, 401, { error: 'Sign in through Cloudflare Access' });
        const ios = url.searchParams.get('to') === 'ios';
        const appPort = Number(url.searchParams.get('port'));
        const state = url.searchParams.get('state') ?? '';
        if ((!ios && (!Number.isInteger(appPort) || appPort < 1024 || appPort > 65535)) || !/^[A-Za-z0-9_-]{32,128}$/.test(state)) {
          return send(res, 400, { error: 'Bad sign-in request' });
        }
        const jwt = String(req.headers['cf-access-jwt-assertion']);
        const back = ios
          ? `crew://signed-in?state=${state}&token=${encodeURIComponent(jwt)}`
          : `http://127.0.0.1:${appPort}/callback?state=${state}&token=${encodeURIComponent(jwt)}`;
        res.writeHead(302, { location: back, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        res.end();
        return;
      }

      // The home screen icons and manifest are public: after "Add to Home Screen"
      // iOS fetches the icon again without the Access cookie and, refused, saves a
      // blurry screenshot instead. Cloudflare Access bypasses these paths too.
      if (accessEnabled && req.method === 'GET' && PUBLIC_WEB_FILES.has(url.pathname)) {
        if (await serveWeb(url.pathname, res, { fallback: false })) return;
        return send(res, 404, { error: 'Not found' });
      }

      // Share links (/s/<token>) are public: anyone with the link sees a read-only
      // snapshot of one thread, without signing in. Cloudflare Access bypasses /s/*.
      // /s/assets/* is the app's code (the share page is the same app); no data.
      if (accessEnabled && req.method === 'GET' && parts[0] === 's') {
        res.setHeader('x-robots-tag', 'noindex, nofollow');
        res.setHeader('referrer-policy', 'no-referrer');
        if (parts[1] === 'assets' && parts.length === 3) {
          if (await serveWeb(`/assets/${parts[2]}`, res, { fallback: false })) return;
          return send(res, 404, { error: 'Not found' });
        }
        const token = parts[1] ?? '';
        if (!SHARE_TOKEN.test(token)) return send(res, 404, { error: 'Not found' });
        // /s/<token>/ would load the page's code from /s/<token>/assets: send it to /s/<token>.
        if (parts.length === 2 && url.pathname.endsWith('/')) {
          res.writeHead(301, { location: `/s/${token}`, 'cache-control': 'no-store' });
          res.end();
          return;
        }
        if (parts.length === 2) {
          if (await serveWeb('/index.html', res, { fallback: false })) return;
          return send(res, 404, { error: 'Not found' });
        }
        if (parts.length === 3 && parts[2] === 'data') {
          const shared = runtime.sharedSnapshot(token);
          res.setHeader('cache-control', 'no-store');
          return shared ? send(res, 200, shared) : send(res, 404, { error: 'This link does not work any more.' });
        }
        if (parts.length === 4 && parts[2] === 'files') {
          const file = runtime.sharedFile(token, parts[3]!);
          if (!file) return send(res, 404, { error: 'Not found' });
          sendMedia(req, res, file, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          return;
        }
        return send(res, 404, { error: 'Not found' });
      }

      // HTTP takes the token only as a header; the ?token= form is for the WebSocket alone.
      // Behind Cloudflare Access the person's Access login is what counts; the app
      // token is only needed without it (a conductor on a Mac).
      let email: string | null = null;
      if (accessEnabled) {
        email = await accessEmail(req);
        if (!email) return send(res, 401, { error: 'Sign in through Cloudflare Access' });
        email = email.toLowerCase();
        runtime.touchPerson(email);
      } else {
        const auth = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
        if (!sameToken(auth, opts.token)) return send(res, 401, { error: 'Unauthorized' });
      }

      if (parts[0] !== 'api') {
        // Behind Access the conductor also serves the app itself, for phones.
        if (accessEnabled && req.method === 'GET' && (await serveWeb(url.pathname, res))) return;
        return send(res, 404, { error: 'Not found' });
      }
      const [, a, id, action] = parts;

      if (req.method === 'GET' && a === 'state') return send(res, 200, { ...(await runtime.stateFor(email)), sharing: accessEnabled && Boolean(PUBLIC_ORIGIN), me: email, people: accessEnabled ? runtime.people() : [] });
      // Search in what was said (⌘K): GET /api/search?q=<words>
      if (req.method === 'GET' && a === 'search') return send(res, 200, { hits: runtime.search(url.searchParams.get('q') ?? '', email) });
      if (req.method === 'GET' && (a === 'agents' || a === 'roles')) return send(res, 200, await runtime.roles());
      if (req.method === 'GET' && a === 'spend') {
        const days = Math.min(366, Math.max(1, Math.round(Number(url.searchParams.get('days') ?? 30)) || 30));
        const tz = Number(url.searchParams.get('tz') ?? 0);
        return send(res, 200, runtime.spend(days, Number.isFinite(tz) && Math.abs(tz) <= 840 ? Math.round(tz) : 0));
      }

      // On a server only admins sign tools in, for the whole team.
      const mayManage = !onServer || isAdmin(email);
      if (a === 'connections') {
        if (req.method === 'GET' && !id) {
          const list = await connections(url.searchParams.has('refresh'));
          return send(res, 200, mayManage ? list : list.map((c) => ({ ...c, canSignIn: false })));
        }
        if (req.method === 'POST' && id && action === 'sign-in') {
          if (!mayManage) return send(res, 403, { error: 'Only the server admin signs tools in, for the whole team.' });
          const login = await signIn(id);
          return send(res, 200, login ?? { ok: true });
        }
      }

      // A sign-in running on the server: /api/logins/<id>, …/input, …/cancel
      if (a === 'logins' && id) {
        if (!mayManage) return send(res, 403, { error: 'Only the server admin signs tools in.' });
        if (req.method === 'GET' && !action) return send(res, 200, loginState(id) ?? { error: 'No such sign-in' });
        if (req.method === 'POST' && action === 'input') {
          const body = await readJson<{ text?: string }>(req);
          await loginInput(id, String(body.text ?? ''));
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && action === 'cancel') {
          cancelLogin(id);
          return send(res, 200, { ok: true });
        }
      }

      // Direct messages (team server): people chatting, no agent in it. Only its people see a DM.
      //   POST /api/dms { with: [emails], text, attachments? }   send to these people (their DM is made on the first message)
      //   GET  /api/dms/<id>/messages?before=<messageId>        the latest 200 messages, or the 200 before one
      //   POST /api/dms/<id>/messages { text, attachments? }
      if (a === 'dms') {
        if (!accessEnabled || !email) return send(res, 404, { error: 'Direct messages need a team server.' });
        if (id && !runtime.inDm(id, email)) return send(res, 404, { error: 'Not found' });
        if (req.method === 'POST' && !id) {
          const body = await readJson<Partial<SendDmRequest>>(req);
          const others = Array.isArray(body.with) ? body.with.map(String) : [];
          if (!String(body.text ?? '').trim() && !body.attachments?.length) return send(res, 400, { error: 'text or an image is required' });
          return send(res, 200, runtime.sendDmTo(email, others, String(body.text ?? ''), body.attachments, body.clientId));
        }
        if (id && action === 'messages' && req.method === 'GET') {
          const before = Number(url.searchParams.get('before'));
          return send(res, 200, runtime.dmMessages(id, Number.isInteger(before) && before > 0 ? before : undefined));
        }
        if (id && action === 'messages' && req.method === 'POST') {
          const body = await readJson<{ text?: unknown; attachments?: SendDmRequest['attachments']; clientId?: string }>(req);
          if (!String(body.text ?? '').trim() && !body.attachments?.length) return send(res, 400, { error: 'text or an image is required' });
          return send(res, 200, runtime.sendDm(id, email, String(body.text ?? ''), body.attachments, body.clientId));
        }
        return send(res, 404, { error: 'Not found' });
      }

      // A DM is only for the people in it: to anyone else it, and everything in it, does not exist.
      // Old DM threads (from before DMs were plain chats) are gone for everyone.
      if (id) {
        const kinds = { messages: 'message', sessions: 'session', inbox: 'inbox', docs: 'doc' } as const;
        const kind = kinds[a as keyof typeof kinds];
        const threadId = a === 'threads' || a === 'attachments' ? id : kind ? runtime.threadOf(kind, id) : undefined;
        if (threadId && !runtime.canSee(threadId, email)) return send(res, 404, { error: 'Not found' });
      }

      // Create (images and videos; on a team server the whole team's):
      //   GET  /api/media?filter=all|saved|videos&before=<cursor>   newest first, with the models set up
      //   POST /api/media { prompt, model, aspectRatio, count, … }   make images
      //   POST /api/media/<id>/derive { task, … }                   variations, upscale, video, video change/upscale
      //   POST /api/media/<id>/save { saved }   POST /api/media/<id>/delete   GET /api/media/<id>/file
      if (a === 'media') {
        try {
          const media = runtime.media;
          // Pins and attachments to work from, and the board or thread results go to, must be ones this person can see.
          const scopeOk = (id: unknown) => id === undefined || id === null || id === '' || (runtime.canSee(String(id), email) && !runtime.isDm(String(id)));
          const refsOk = (refs: Array<MediaRef | undefined>) =>
            refs.every((r) => !r || ((!('board' in r) || scopeOk(r.board)) && (!('thread' in r) || scopeOk(r.thread))));
          if (req.method === 'GET' && !id) {
            const filter = url.searchParams.get('filter');
            const board = url.searchParams.get('board') ?? undefined;
            const thread = url.searchParams.get('thread') ?? undefined;
            if (board && !scopeOk(board)) return send(res, 404, { error: 'No such board' });
            if (thread && !scopeOk(thread)) return send(res, 404, { error: 'No such thread' });
            const page = media.list({
              filter: filter === 'saved' || filter === 'videos' ? filter : 'all',
              before: url.searchParams.get('before') ?? undefined,
              board,
              thread,
            });
            return send(res, 200, { ...page, models: media.models(), counts: media.counts() } satisfies MediaListResponse);
          }
          if (req.method === 'POST' && !id) {
            const body = await readJson<GenerateImagesRequest>(req);
            if (!scopeOk(body.board) || !scopeOk(body.thread) || !refsOk([body.source, ...(Array.isArray(body.references) ? body.references : [])])) {
              return send(res, 404, { error: 'No such board or thread' });
            }
            return send(res, 200, { items: await media.generate(body, email) });
          }
          if (id && req.method === 'POST' && action === 'derive') {
            const body = await readJson<DeriveMediaRequest>(req);
            if (!scopeOk(body.board) || !scopeOk(body.thread)) return send(res, 404, { error: 'No such board or thread' });
            return send(res, 200, { items: media.derive(id, body, email) });
          }
          if (id && req.method === 'POST' && action === 'save') {
            const body = await readJson<{ saved?: unknown }>(req);
            return send(res, 200, { item: media.setSaved(id, body.saved !== false) });
          }
          if (id && req.method === 'POST' && action === 'delete') {
            media.remove(id);
            return send(res, 200, { ok: true });
          }
          if (id && req.method === 'GET' && action === 'file') {
            const file = url.searchParams.get('preview') === '1' ? await media.thumbnail(id)
              : typeof media.filePath === 'function' ? media.filePath(id) : media.file(id);
            if (!file) return send(res, 404, { error: 'Not found' });
            sendMedia(req, res, file, { 'cache-control': 'private, max-age=31536000, immutable' });
            return;
          }
          return send(res, 404, { error: 'Not found' });
        } catch (err) {
          if (err instanceof MediaError) return send(res, 400, { error: err.message });
          throw err;
        }
      }

      // References (Shopify products live lookup + saved model sheets):
      //   GET  /api/products[?refresh=1]
      //   GET  /api/models   POST /api/models   POST /api/models/<id>/delete   GET /api/models/<id>/file
      if (a === 'products' && req.method === 'GET' && !id) {
        const refresh = url.searchParams.get('refresh') === '1';
        return send(res, 200, await runtime.references.listProducts({ refresh }));
      }
      if (a === 'models') {
        try {
          if (req.method === 'GET' && !id) {
            return send(res, 200, { models: runtime.references.listModels() });
          }
          if (req.method === 'POST' && !id) {
            const body = await readJson<CreateModelReferenceRequest>(req);
            return send(res, 200, { model: runtime.references.createModel(body, email) });
          }
          if (id && req.method === 'POST' && action === 'delete') {
            runtime.references.deleteModel(id);
            return send(res, 200, { ok: true });
          }
          if (id && req.method === 'GET' && action === 'file') {
            const file = typeof runtime.references.modelFilePath === 'function' ? runtime.references.modelFilePath(id) : runtime.references.modelFile(id);
            if (!file) return send(res, 404, { error: 'Not found' });
            sendMedia(req, res, file, { 'cache-control': 'private, max-age=31536000, immutable' });
            return;
          }
          return send(res, 404, { error: 'Not found' });
        } catch (err) {
          if (err instanceof MediaError) return send(res, 400, { error: err.message });
          throw err;
        }
      }

      // Boards (moodboards), objects of their own with threads started from them (a board is the whole team's):
      //   GET  /api/boards[?closed=1]               open boards, or every closed one       { boards: Board[] }
      //   POST /api/boards { title }                a new, empty board                      Board
      //   GET  /api/boards/<id>                     the board, all its pins, its threads    BoardDetailResponse
      //   POST /api/boards/<id>/title { title }     rename                                  Board
      //   POST /api/boards/<id>/threads { text?, pins?, attachments?, model?, title? }      Thread
      //   POST /api/boards/<id>/unpin { file }      take a pin off                          { board }
      //   POST /api/boards/<id>/close | /reopen     Close board (its maker only, on a team server), Reopen board
      // POST /api/pins pins an image to a board (or to a new one). Marking a board's thread done
      // finishes that thread only.
      if (a === 'boards') {
        if (req.method === 'GET' && !id) return send(res, 200, { boards: runtime.boards({ closed: url.searchParams.get('closed') === '1' }) });
        if (req.method === 'POST' && !id) {
          const body = await readJson<Partial<CreateBoardRequest>>(req);
          return send(res, 200, runtime.createBoard(String(body.title ?? ''), email));
        }
        if (req.method === 'GET' && id && !action) {
          const detail = runtime.boardDetail(id);
          return detail ? send(res, 200, detail) : send(res, 404, { error: 'No such board' });
        }
        if (req.method === 'POST' && id && action === 'title') {
          const body = await readJson<{ title?: unknown }>(req);
          return send(res, 200, runtime.renameBoard(id, String(body.title ?? '')));
        }
        if (req.method === 'POST' && id && action === 'threads') {
          const body = await readJson<CreateBoardThreadRequest>(req);
          let model: string | undefined;
          try {
            model = await runtime.checkThreadModel(body.model, undefined);
          } catch (err) {
            return send(res, 400, { error: (err as Error).message });
          }
          const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : undefined);
          return send(
            res,
            200,
            await runtime.createBoardThread(
              id,
              { text: typeof body.text === 'string' ? body.text : '', uploads: body.attachments, pins: list(body.pins), model, title: typeof body.title === 'string' ? body.title : undefined, products: list(body.products), models: list(body.models) },
              email,
            ),
          );
        }
        if (req.method === 'POST' && id && action === 'unpin') {
          const body = await readJson<{ file?: unknown }>(req);
          return send(res, 200, { board: runtime.unpin(id, String(body.file ?? '')) });
        }
        if (req.method === 'POST' && id && (action === 'close' || action === 'reopen')) {
          if (action === 'close') runtime.closeBoard(id, email);
          else runtime.reopenBoard(id);
          return send(res, 200, { ok: true });
        }
      }
      if (a === 'pins' && req.method === 'POST' && !id) {
        const ct = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
        if (ct && ct !== 'application/json') {
          const board = url.searchParams.get('board') ?? undefined;
          const newBoard = url.searchParams.get('newBoard') ?? undefined;
          const name = url.searchParams.get('name') ?? undefined;
          const rawSource = url.searchParams.get('source');
          let source: PinSource | undefined;
          if (rawSource) {
            try {
              source = JSON.parse(rawSource) as PinSource;
            } catch {
              return send(res, 400, { error: 'Invalid pin source.' });
            }
          }
          if (board && !runtime.canSee(board, email)) return send(res, 404, { error: 'No such board' });
          const mime = normalizeMediaMime(ct, name);
          if (!PIN_TYPES[mime]) return send(res, 400, { error: 'Only images (PNG, JPEG, GIF, WebP) and videos (MP4, MOV, WebM) can be pinned.' });
          const maxBytes = mime.startsWith('video/') ? MAX_VIDEO_PIN_BYTES : MAX_PIN_BYTES;
          const declaredLen = Number(req.headers['content-length'] ?? 0);
          if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
            return send(res, 400, { error: `That file is larger than ${Math.round(maxBytes / (1024 * 1024))} MB.` });
          }
          const data = await readBinary(req, maxBytes);
          return send(res, 200, await runtime.pin({ board, newBoard, source, raw: { data, mime, name } }, email));
        }
        const body = await readJson<PinRequest>(req);
        // The board and the image's thread must both be ones this person can see.
        if (body.board && !runtime.canSee(String(body.board), email)) return send(res, 404, { error: 'No such board' });
        if (body.from && !runtime.canSee(String(body.from.threadId), email)) return send(res, 404, { error: 'Not found' });
        // A DM's images are for its people only: a board is the whole team's.
        if (body.from && runtime.isDm(String(body.from.threadId))) return send(res, 400, { error: 'Media from direct messages cannot be pinned.' });
        return send(res, 200, await runtime.pin(body, email));
      }

      if (a === 'threads') {
        if (req.method === 'POST' && !id) {
          const body = await readJson<CreateThreadRequest>(req);
          if (!body.text?.trim() && !body.attachments?.length) return send(res, 400, { error: 'text or an image is required' });
          let model: string | undefined;
          try {
            model = await runtime.checkThreadModel(body.model, body.role);
          } catch (err) {
            return send(res, 400, { error: (err as Error).message });
          }
          return send(
            res,
            200,
            await runtime.createThread(
              body.text,
              body.role,
              body.attachments,
              Array.isArray(body.benched) ? body.benched.map(String) : [],
              email,
              model,
              {
                products: Array.isArray(body.products) ? body.products.map(String) : undefined,
                models: Array.isArray(body.models) ? body.models.map(String) : undefined,
              },
            ),
          );
        }
        if (req.method === 'GET' && id && !action) {
          const detail = runtime.threadDetail(id);
          if (!detail) return send(res, 404, { error: 'No such thread' });
          // A pull request merged on GitHub meanwhile: its card closes (and the app hears) right after.
          void runtime.syncPullRequests(id).catch(() => undefined);
          const share = accessEnabled ? runtime.shareOf(id) : undefined;
          return send(res, 200, { ...detail, share: share && PUBLIC_ORIGIN ? { url: shareUrl(share.token), sharedAt: share.sharedAt } : null });
        }
        // Share links, on a team server only: share (or update the snapshot), and stop sharing.
        if (req.method === 'POST' && id && (action === 'share' || action === 'unshare')) {
          if (!accessEnabled) return send(res, 404, { error: 'Share links need a team server.' });
          if (!runtime.threadDetail(id)) return send(res, 404, { error: 'No such thread' });
          if (action === 'unshare') {
            runtime.unshareThread(id);
            return send(res, 200, { share: null });
          }
          if (!PUBLIC_ORIGIN) return send(res, 400, { error: 'Share links need CREW_PUBLIC_URL (the app’s https address) in the server’s .env.local.' });
          const share = await runtime.shareThread(id, email);
          return send(res, 200, { share: { url: shareUrl(share.token), sharedAt: share.sharedAt } });
        }
        if (req.method === 'POST' && id && action === 'messages') {
          const body = await readJson<SendMessageRequest>(req);
          if (!body.text?.trim() && !body.attachments?.length && !body.pins?.length) return send(res, 400, { error: 'text or an image is required' });
          return send(
            res,
            200,
            await runtime.sendMessage(id, body.text, body.sessionId, body.replyTo, body.attachments, email, {
              mentions: accessEnabled && Array.isArray(body.mentions) ? body.mentions.map(String) : [],
              toAgent: body.toAgent === true,
              notAnAnswer: body.notAnAnswer === true,
              pins: Array.isArray(body.pins) ? body.pins.map(String) : undefined,
              products: Array.isArray(body.products) ? body.products.map(String) : undefined,
              models: Array.isArray(body.models) ? body.models.map(String) : undefined,
            }),
          );
        }
        // Go ahead: the agent stops waiting for the people it held off for.
        if (req.method === 'POST' && id && action === 'release') {
          return send(res, 200, await runtime.releaseHeld(id, email));
        }
        // Follow a thread: it shows in your threads. Only with people (a team server).
        if (req.method === 'POST' && id && action === 'follow') {
          if (!email) return send(res, 400, { error: 'Following needs a team server.' });
          return send(res, 200, { thread: runtime.followThread(id, email) });
        }
        // Leave a thread: out of your threads until you write in it or join again.
        if (req.method === 'POST' && id && action === 'leave') {
          if (!email) return send(res, 400, { error: 'Leaving needs a team server.' });
          return send(res, 200, { thread: runtime.leaveThread(id, email) });
        }
        if (req.method === 'POST' && id && action === 'resume') {
          runtime.resumeThread(id);
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && id && action === 'title') {
          const body = await readJson<unknown>(req);
          const title = body && typeof body === 'object' ? (body as { title?: unknown }).title : undefined;
          if (typeof title !== 'string' || !title.trim()) return send(res, 400, { error: 'title is required' });
          if (!runtime.threadExists(id)) return send(res, 404, { error: 'No such thread' });
          runtime.retitleThread(id, title);
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && id && action === 'archive') {
          runtime.archiveThread(id);
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && id && action === 'reopen') {
          if (!runtime.threadExists(id)) return send(res, 404, { error: 'No such thread' });
          runtime.reopenThread(id);
          return send(res, 200, { ok: true });
        }
      }

      // An attached image, video or PDF, for the app: /api/attachments/<threadId>/<file>
      if (a === 'attachments' && id && action && req.method === 'GET') {
        const file = typeof runtime.attachmentPath === 'function' ? runtime.attachmentPath(id, action) : runtime.attachmentFile(id, action);
        if (!file) return send(res, 404, { error: 'Not found' });
        // A DM's files are never cached: whoever uses this browser next may not be in the DM.
        sendMedia(req, res, file, { 'cache-control': runtime.isDm(id) ? 'private, no-store' : 'private, max-age=31536000, immutable' });
        return;
      }

      // Docs (the Docs tab): GET /api/docs, GET /api/docs/<id>, POST /api/docs/<id>/status, POST /api/docs/<id>/archive,
      // GET|POST /api/docs/<id>/share, POST /api/docs/<id>/unshare
      if (a === 'docs') {
        if (req.method === 'GET' && !id) return send(res, 200, runtime.docs().filter((d) => runtime.canSee(d.threadId, email)));
        if (req.method === 'GET' && id && !action) {
          const doc = runtime.doc(id);
          return doc && runtime.canSee(doc.threadId, email) ? send(res, 200, doc) : send(res, 404, { error: 'No such doc' });
        }
        if (req.method === 'POST' && id && action === 'status') {
          const body = await readJson<unknown>(req);
          const status = body && typeof body === 'object' ? (body as { status?: unknown }).status : undefined;
          if (status !== 'draft' && status !== 'approved') return send(res, 400, { error: 'status must be draft or approved' });
          if (!runtime.doc(id)) return send(res, 404, { error: 'No such doc' });
          return send(res, 200, runtime.setDocStatus(id, status));
        }
        // A doc's share link, on a team server only: GET it, share this version (or point the link at it), stop sharing.
        if (id && action === 'share' && req.method === 'GET') {
          if (!runtime.doc(id)) return send(res, 404, { error: 'No such doc' });
          const share = accessEnabled && PUBLIC_ORIGIN ? runtime.docShareOf(id) : undefined;
          return send(res, 200, { share: share ? { url: shareUrl(share.token), sharedAt: share.sharedAt, docId: share.docId } : null });
        }
        if (req.method === 'POST' && id && (action === 'share' || action === 'unshare')) {
          if (!accessEnabled) return send(res, 404, { error: 'Share links need a team server.' });
          if (!runtime.doc(id)) return send(res, 404, { error: 'No such doc' });
          if (action === 'unshare') {
            runtime.unshareDoc(id);
            return send(res, 200, { share: null });
          }
          if (!PUBLIC_ORIGIN) return send(res, 400, { error: 'Share links need CREW_PUBLIC_URL (the app’s https address) in the server’s .env.local.' });
          const share = await runtime.shareDoc(id, email);
          return send(res, 200, { share: { url: shareUrl(share.token), sharedAt: share.sharedAt, docId: share.docId } });
        }
        if (req.method === 'POST' && id && action === 'archive') {
          const body = await readJson<unknown>(req);
          const archived = body && typeof body === 'object' ? (body as { archived?: unknown }).archived : undefined;
          if (typeof archived !== 'boolean') return send(res, 400, { error: 'archived must be true or false' });
          if (!runtime.doc(id)) return send(res, 404, { error: 'No such doc' });
          const thread = (body as { thread?: unknown }).thread === true;
          return send(res, 200, runtime.setDocArchived(id, archived, thread));
        }
      }

      // Designs (the Designs tab). A design is seen by whoever sees its thread.
      //   GET    /api/designs[?archived=1]                    DesignListResponse
      //   POST   /api/designs { title, threadId? }            DesignSummary (without a thread: a new thread of its own)
      //   GET    /api/designs/<id>[?frames=a,b]               DesignResponse (frames with html, or only those, and the kit)
      //   PATCH  /api/designs/<id> { title?, archived? }      DesignSummary
      //   DELETE /api/designs/<id>                            { ok: true }
      //   PATCH  /api/designs/<id>/frames { frames: [...] }   DesignResponse; 409 { error, frame } on a stale baseUpdatedAt
      //   DELETE /api/designs/<id>/frames/<key>               DesignResponse
      //   POST   /api/designs/<id>/frames/<key>/duplicate     DuplicateDesignFrameResponse
      //   GET    /api/designs/<id>/frames/<key>.png           the frame rendered at full size
      //   POST   /api/designs/<id>/assets?name=<file>         DesignAssetResponse (the image as the body)
      //   GET    /api/designs/<id>/assets/<file>              an image stored with the design
      //   GET    /api/designs/<id>/kit/<file…>                a file of the team's kit (also /api/design-kit/<file…>)
      //   GET    /api/designs/<id>/image?url=<https url>      an image from the web the design draws (for an export)
      if (a === 'designs' || a === 'design-kit') {
        try {
          const designs = runtime.designs;
          const tail = parts.slice(2).map((p) => decodeURIComponent(p));
          const kitFile = (name: string) => {
            const loaded = runtime.designKit();
            const file = loaded.file(name);
            if (!file) return send(res, 404, { error: 'Not found' });
            const etag = `"${loaded.kit.version}-${createHash('sha256').update(file.data).digest('hex').slice(0, 16)}"`;
            const headers: Record<string, string> = { etag, 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' };
            // A logo in svg must stay a picture: nothing in it runs, even opened on its own.
            if (file.mime.startsWith('image/svg')) headers['content-security-policy'] = "default-src 'none'; style-src 'unsafe-inline'";
            if (req.headers['if-none-match'] === etag) {
              res.writeHead(304, headers).end();
              return;
            }
            res.writeHead(200, { ...headers, 'content-type': file.mime, 'content-length': String(file.data.length) });
            res.end(file.data);
          };
          if (a === 'design-kit') {
            if (req.method === 'GET' && tail.length) return kitFile(tail.join('/'));
            return send(res, 404, { error: 'Not found' });
          }
          if (!id) {
            if (req.method === 'GET') {
              const archived = url.searchParams.get('archived') === '1';
              return send(res, 200, { designs: designs.list({ archived }).filter((d) => runtime.canSee(d.threadId, email)) });
            }
            if (req.method === 'POST') {
              const body = await readDesignJson(req);
              const threadId = typeof body.threadId === 'string' && body.threadId ? body.threadId : undefined;
              return send(res, 200, await runtime.createDesign(body.title, threadId, email));
            }
            return send(res, 404, { error: 'Not found' });
          }
          const threadId = designs.threadOf(id);
          if (!threadId || !runtime.canSee(threadId, email)) return send(res, 404, { error: 'No such design' });
          const [, rest0, rest1, rest2] = tail;
          if (!rest0) {
            if (req.method === 'GET') {
              const keys = url.searchParams.get('frames');
              return send(res, 200, designs.get(id, keys === null ? {} : { keys: keys.split(',').filter(Boolean) }));
            }
            if (req.method === 'PATCH') return send(res, 200, designs.update(id, await readDesignJson(req)));
            if (req.method === 'DELETE') {
              designs.remove(id);
              return send(res, 200, { ok: true });
            }
          }
          if (rest0 === 'frames') {
            if (req.method === 'PATCH' && !rest1) return send(res, 200, designs.ownerEdit(id, await readDesignJson(req)));
            if (req.method === 'DELETE' && rest1 && !rest2) return send(res, 200, designs.deleteFrames(id, [rest1]));
            if (req.method === 'POST' && rest1 && rest2 === 'duplicate' && tail.length === 4) {
              const { design, key } = designs.duplicateFrame(id, rest1);
              return send(res, 200, { ...design, key });
            }
            if (req.method === 'GET' && rest1?.endsWith('.png') && !rest2) {
              // The app moved on before the render finished: its Chrome stops rather than finish for no one.
              const gone = new AbortController();
              res.on('close', () => {
                if (!res.writableEnded) gone.abort();
              });
              const png = await runtime.designFramePng(id, rest1.slice(0, -4), gone.signal);
              if (!png) return send(res, 404, { error: 'No such frame' });
              res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length), 'cache-control': 'private, no-store' });
              res.end(png);
              return;
            }
          }
          if (rest0 === 'assets') {
            if (req.method === 'POST' && !rest1) {
              const declared = Number(req.headers['content-length'] ?? 0);
              if (Number.isFinite(declared) && declared > DESIGN_LIMITS.asset) return send(res, 400, { error: `That image is larger than ${DESIGN_LIMITS.asset / (1024 * 1024)} MB.` });
              const data = await readBinary(req, DESIGN_LIMITS.asset);
              return send(res, 200, designs.saveAsset(id, url.searchParams.get('name') ?? undefined, data));
            }
            if (req.method === 'GET' && rest1 && tail.length === 3) {
              const file = designs.assetFile(id, rest1);
              if (!file) return send(res, 404, { error: 'Not found' });
              // The name carries a hash of the bytes: it never points at anything else.
              sendMedia(req, res, file, { 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
              return;
            }
          }
          if (rest0 === 'kit' && req.method === 'GET' && tail.length > 2) return kitFile(tail.slice(2).join('/'));
          // An image from the web that the design draws, fetched by the conductor with the renderer's
          // checks: the app's export puts it inside the page instead of its window reaching the web.
          if (rest0 === 'image' && req.method === 'GET' && tail.length === 2) {
            const imageUrl = url.searchParams.get('url') ?? '';
            const gone = new AbortController();
            res.on('close', () => {
              if (!res.writableEnded) gone.abort();
            });
            let image: { mime: string; data: Buffer } | undefined;
            try {
              image = await runtime.designOutsideImage(id, imageUrl, gone.signal);
            } catch (err) {
              // The app remembers only 422 (this image cannot be had: no use asking again soon); 503 and
              // 502 it asks for again in a moment.
              if (err instanceof WebImageBusyError) return send(res, 503, { error: err.message }, { 'retry-after': '2' });
              const permanent = err instanceof WebImageError && err.permanent;
              return send(res, permanent ? 422 : 502, { error: `Could not get ${imageUrl}: ${(err as Error).message}` });
            }
            // Not (or no longer) drawn by the design: the next state of it may draw it again, so not permanent.
            if (!image) return send(res, 404, { error: 'The design draws no such image.' });
            res.writeHead(200, { 'content-type': image.mime, 'content-length': String(image.data.length), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
            res.end(image.data);
            return;
          }
          return send(res, 404, { error: 'Not found' });
        } catch (err) {
          if (err instanceof DesignConflictError) return send(res, 409, { error: err.message, frame: err.frame });
          if (err instanceof RenderBusyError) return send(res, 503, { error: err.message }, { 'retry-after': '2' });
          if (err instanceof DesignNotFoundError) return send(res, 404, { error: err.message });
          if (err instanceof DesignInputError || err instanceof SyntaxError || err instanceof URIError) return send(res, 400, { error: err.message });
          throw err;
        }
      }

      // A queued or steered owner message, before the agent has it: /api/messages/<eventId>/edit or /remove
      if (a === 'messages' && id && req.method === 'POST') {
        if (action === 'edit') {
          const body = await readJson<{ text?: string }>(req);
          await runtime.editQueuedMessage(Number(id), String(body.text ?? ''), email);
          return send(res, 200, { ok: true });
        }
        if (action === 'remove') {
          runtime.removeQueuedMessage(Number(id), email);
          return send(res, 200, { ok: true });
        }
      }

      if (a === 'sessions' && id && req.method === 'POST') {
        if (action === 'resume') {
          runtime.resumeSession(id);
          return send(res, 200, { ok: true });
        }
        if (action === 'stop') {
          runtime.stopSession(id);
          return send(res, 200, { ok: true });
        }
      }

      if (a === 'inbox' && id && action === 'resolve' && req.method === 'POST') {
        return send(res, 200, runtime.resolveInbox(id) ?? { error: 'No such item' });
      }
      if (a === 'inbox' && id && action === 'merge' && req.method === 'POST') {
        return send(res, 200, await runtime.mergePullRequest(id, email));
      }
      if (a === 'inbox' && id && ['approve', 'allow', 'allow-all', 'deny'].includes(action) && req.method === 'POST') {
        const always = action === 'allow' ? 'tool' : action === 'allow-all' ? 'all' : undefined;
        return send(res, 200, runtime.decideApproval(id, action !== 'deny', always, email));
      }

      return send(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof MediaError) return send(res, 400, { error: err.message });
      if (err instanceof Refused) return send(res, err.status, { error: err.message });
      console.error('[server]', err);
      return send(res, 500, { error: (err as Error).message });
    }
  });

  // Subagent calls and approvals can keep a request open for a long time.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 5_000;

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 1024 } });
  /** Each connection and who it is (null without Access: one person). */
  const clients = new Map<WebSocket, string | null>();
  /** Clients that opted into O(1) incremental `draft_delta` frames via `/ws?deltas=1`. */
  const deltaClients = new Set<WebSocket>();
  const drafts = new Map<string, Extract<ServerMessage, { kind: 'draft' }>>();

  server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const who = accessEnabled ? ((await accessEmail(req))?.toLowerCase() ?? null) : null;
    if (url.pathname !== '/ws' || (accessEnabled ? !who : !sameToken(url.searchParams.get('token') ?? '', opts.token))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const wantsDeltas = url.searchParams.get('deltas') === '1';
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.set(ws, who);
      if (wantsDeltas) deltaClients.add(ws);
      ws.on('message', (data) => {
        if (!who) return;
        let msg: ClientMessage;
        try {
          msg = JSON.parse(String(data)) as ClientMessage;
        } catch {
          return;
        }
        if (msg?.kind !== 'presence') return;
        const threadId = typeof msg.threadId === 'string' && runtime.canSee(msg.threadId, who) ? msg.threadId : null;
        const before = presence.get(ws)?.threadId ?? null;
        const typingUntil = threadId && msg.typing ? Date.now() + TYPING_MS : 0;
        presence.set(ws, { threadId, typingUntil });
        if (typingUntil) ensureTypingTimer();
        if (before && before !== threadId) sendPresence(before);
        if (threadId) sendPresence(threadId);
      });
      ws.send(JSON.stringify({ kind: 'hello', version: 1 } satisfies ServerMessage));
      if (wantsDeltas) {
        for (const draft of drafts.values()) {
          if (!who || runtime.canSee(draft.threadId, who)) ws.send(JSON.stringify(draft));
        }
      }
      if (who) {
        ws.send(JSON.stringify({ kind: 'online', people: online() } satisfies ServerMessage));
        // Someone came online: everyone hears it (a second window of theirs changes nothing).
        if ([...clients.values()].filter((w) => w === who).length === 1) broadcast({ kind: 'online', people: online() });
      }
      const gone = () => {
        if (!clients.has(ws)) return;
        clients.delete(ws);
        deltaClients.delete(ws);
        alive.delete(ws);
        expires.delete(ws);
        if (who && ![...clients.values()].includes(who)) broadcast({ kind: 'online', people: online() });
        const was = presence.get(ws)?.threadId;
        presence.delete(ws);
        if (was) sendPresence(was);
      };
      ws.on('close', gone);
      ws.on('error', gone);
      ws.on('pong', () => alive.add(ws));
      alive.add(ws);
      // The keepalive must not outlast the sign-in: the ping round closes a connection
      // whose Access login ran out, so the app reconnects and signs in again.
      const exp = who ? accessExpiry(req) : null;
      if (exp) expires.set(ws, exp);
    });
  });

  // Keepalive: a proxy in between (Cloudflare closes a quiet WebSocket after about
  // 100 seconds) would otherwise cut an idle app off. A connection that did not
  // answer the last ping is gone (a laptop that slept, a dropped network): close it.
  const alive = new Set<WebSocket>();
  /** When each connection's Access login runs out (team server). */
  const expires = new Map<WebSocket, number>();
  const pingTimer = setInterval(() => {
    for (const ws of clients.keys()) {
      if ((expires.get(ws) ?? Infinity) <= Date.now()) {
        ws.close(4001, 'Access login expired');
        continue;
      }
      if (!alive.delete(ws)) {
        ws.terminate();
        continue;
      }
      try {
        ws.ping();
      } catch {
        /* closing anyway */
      }
    }
  }, 30_000);
  pingTimer.unref();

  /** Who has Crew open: everyone with a connection (team server). */
  const online = () => [...new Set([...clients.values()].filter((w): w is string => Boolean(w)))];

  // Presence (team server): which thread each connection has open, and whether its person is typing.
  const TYPING_MS = 5000;
  const presence = new Map<WebSocket, { threadId: string | null; typingUntil: number }>();
  const sendPresence = (threadId: string) => {
    const now = Date.now();
    const viewing = new Set<string>();
    const typing = new Set<string>();
    for (const [ws, p] of presence) {
      const who = clients.get(ws);
      if (!who || p.threadId !== threadId) continue;
      viewing.add(who);
      if (p.typingUntil > now) typing.add(who);
    }
    broadcast({ kind: 'presence', threadId, viewing: [...viewing], typing: [...typing] });
  };
  // Typing stops on its own when the app stops saying so. Runs only while someone is typing.
  let typingTimer: NodeJS.Timeout | null = null;
  const ensureTypingTimer = () => {
    if (typingTimer) return;
    typingTimer = setInterval(() => {
      const now = Date.now();
      const ended = new Set<string>();
      let remaining = 0;
      for (const p of presence.values()) {
        if (!p.typingUntil) continue;
        if (p.typingUntil <= now) {
          p.typingUntil = 0;
          if (p.threadId) ended.add(p.threadId);
        } else {
          remaining++;
        }
      }
      for (const t of ended) sendPresence(t);
      if (remaining === 0 && typingTimer) {
        clearInterval(typingTimer);
        typingTimer = null;
      }
    }, 1000);
    typingTimer.unref();
  };

  const broadcast = (msg: ServerMessage) => {
    if (msg.kind === 'draft') {
      if (msg.text) drafts.set(msg.sessionId, msg);
      else drafts.delete(msg.sessionId);
    } else if (msg.kind === 'event' && (msg.event.type === 'turn_done' || (msg.event.type === 'message' && msg.event.role === 'assistant'))) {
      drafts.delete(msg.event.sessionId);
    }
    if (!clients.size) return;
    if (msg.kind === 'activity') {
      let localActivity: string | null = null;
      for (const [ws, who] of clients) {
        if (ws.readyState !== ws.OPEN) continue;
        if (!who) {
          localActivity ??= JSON.stringify({ ...msg, activity: msg.activity.filter((a) => runtime.canSee(a.threadId, null)) });
          ws.send(localActivity);
        } else {
          const filtered = msg.activity.filter((a) => runtime.canSee(a.threadId, who));
          ws.send(JSON.stringify({ kind: 'activity', activity: filtered } satisfies ServerMessage));
        }
      }
      return;
    }
    let data: string | null = null;
    const threadId = threadOf(msg);
    for (const [ws, who] of clients) {
      if (ws.readyState !== ws.OPEN) continue;
      // Route incremental draft_delta only to delta-capable clients, legacy full-text draft to others.
      if (msg.kind === 'draft_delta' && !deltaClients.has(ws)) continue;
      if (msg.kind === 'draft' && deltaClients.has(ws)) continue;
      // DMs go only to the people in them.
      if (threadId && who && !runtime.canSee(threadId, who)) continue;
      data ??= JSON.stringify(msg);
      ws.send(data);
    }
  };

  const unsubscribe = runtime.subscribe(broadcast);
  server.once('close', () => {
    unsubscribe?.();
    clearInterval(pingTimer);
    if (typingTimer) clearInterval(typingTimer);
  });

  return new Promise<typeof server>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => resolve(server));
  });
}
