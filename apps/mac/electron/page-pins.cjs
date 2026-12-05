// Image and video pinning in the browser tab (for Boards): hover an image on any web page to get
// Crew's Pin button, or right-click an image/video and choose "Pin Image to Board…".
//
// Like page-notes.cjs, the page gets a small script in its own isolated world (WORLD 1078): the
// page's own scripts cannot see it, call it, or forge hover/click events. The Pin button and board
// menu live in Crew's renderer, never inside the web page.
//
// Media is fetched through the browser tab's own session (cookies, HTTP cache, Referer), with
// private-network protection on cross-host requests, streaming size caps, magic-byte MIME sniffing,
// and in-page blob:/canvas fallbacks.

const { lookup: dnsLookup } = require('node:dns');
const { isIP } = require('node:net');

const WORLD = 1078;
const MAX_PIN_MEDIA = 25 * 1024 * 1024;
const PIN_VIDEO_MIMES = new Set(['video/mp4', 'video/webm']);
const PRIVATE = 'Images on this Mac or its network cannot be pinned from a public page.';

/** Runs in the page (isolated world 1078). Defines `__crewPins` once per document. */
const PAGE_PIN_SCRIPT = String.raw`(() => {
if (globalThis.__crewPins) return true;
const MIN_SIZE = 96;
const MAX_READ_BYTES = 25 * 1024 * 1024;
const topWin = window;
let on = false;
let locked = false;
let current = null; // { id, el, kind, src, poster, alt }
let lastContext = null; // { id, el, kind, src, poster, alt, x, y, ts }
let nextId = 1;
const docTag = Math.random().toString(36).slice(2, 8);
const targets = new Map(); // id -> { el, kind, src, poster, alt }
const queue = [];
let waiter = null;
let lastSent = null; // { id, x, y, width, height } | null
let raf = 0;

function emit(ev) {
  queue.push(ev);
  if (waiter) { const w = waiter; waiter = null; w(queue.splice(0)); }
}

function rememberTarget(info) {
  for (const [id, item] of targets) {
    if (item.el === info.el && item.src === info.src && item.kind === info.kind) {
      item.alt = info.alt;
      item.poster = info.poster;
      return id;
    }
  }
  const id = 'p' + docTag + '-' + nextId++;
  targets.set(id, info);
  if (targets.size > 40) {
    const keep = new Set([current && current.id, lastContext && lastContext.id]);
    for (const k of targets.keys()) {
      if (targets.size <= 24) break;
      if (!keep.has(k)) targets.delete(k);
    }
  }
  return id;
}

// ----- geometry: element box in top viewport, through same-origin iframes
function topRect(el) {
  const r = el.getBoundingClientRect();
  let box = { x: r.left, y: r.top, w: r.width, h: r.height };
  let win = el.ownerDocument.defaultView;
  while (win && win !== topWin) {
    const fe = win.frameElement;
    if (!fe) break;
    const fr = fe.getBoundingClientRect();
    const sx = fe.offsetWidth ? fr.width / fe.offsetWidth : 1;
    const sy = fe.offsetHeight ? fr.height / fe.offsetHeight : 1;
    box = { x: fr.left + (fe.clientLeft + box.x) * sx, y: fr.top + (fe.clientTop + box.y) * sy, w: box.w * sx, h: box.h * sy };
    win = fe.ownerDocument.defaultView;
  }
  return box;
}

function pointIn(doc, ev) {
  if (doc === document) return { x: ev.clientX, y: ev.clientY };
  const fe = doc.defaultView && doc.defaultView.frameElement;
  if (!fe) return { x: ev.clientX, y: ev.clientY };
  const inner = topRect(fe);
  const sx = fe.offsetWidth ? inner.w / fe.offsetWidth : 1;
  const sy = fe.offsetHeight ? inner.h / fe.offsetHeight : 1;
  return { x: inner.x + (fe.clientLeft + ev.clientX) * sx, y: inner.y + (fe.clientTop + ev.clientY) * sy };
}

function isVisibleInViewport(b) {
  return b.x + b.w > 0 && b.y + b.h > 0 && b.x < topWin.innerWidth && b.y < topWin.innerHeight;
}

function bgUrlOf(el, cs) {
  const bg = cs.backgroundImage;
  if (!bg || bg === 'none' || !bg.includes('url(')) return '';
  if (cs.backgroundRepeat === 'repeat') return '';
  const m = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/.exec(bg);
  if (!m || !m[2]) return '';
  let resolved;
  try { resolved = new URL(m[2].trim(), el.ownerDocument.baseURI).href; } catch { return ''; }
  if (!/^(https?:|data:image\/|blob:)/i.test(resolved)) return '';
  if (/^data:image\/svg\+xml/i.test(resolved) || /\.svg(?:$|[?#])/i.test(resolved)) return '';
  return resolved;
}

function inspectMedia(el, minSize) {
  if (!el || el.nodeType !== 1 || !el.isConnected) return null;
  const doc = el.ownerDocument;
  if (el === doc.documentElement || el === doc.body) return null;
  const win = doc.defaultView;
  if (!win) return null;
  const cs = win.getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return null;
  const b = topRect(el);
  if (b.w < minSize || b.h < minSize || !isVisibleInViewport(b)) return null;

  const tag = el.tagName;
  if (tag === 'IMG') {
    if (!el.complete || !el.naturalWidth || !el.naturalHeight) return null;
    const src = el.currentSrc || el.src || '';
    if (!src || !/^(https?:|data:image\/|blob:)/i.test(src)) return null;
    return { el, kind: 'img', src, poster: '', alt: (el.getAttribute('alt') || el.getAttribute('title') || '').trim(), rect: b };
  }
  if (tag === 'VIDEO') {
    const sourceEl = el.querySelector('source[src]');
    const src = el.currentSrc || el.src || (sourceEl && sourceEl.src) || '';
    const poster = el.poster || '';
    const best = src || poster;
    if (!best || !/^(https?:|data:image\/|blob:)/i.test(best)) return null;
    return { el, kind: src ? 'video' : 'img', src: best, poster, alt: (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim(), rect: b };
  }
  const bg = bgUrlOf(el, cs);
  if (bg) {
    // Avoid huge page-wide wrapper containers with background images and lots of content.
    if (b.w >= topWin.innerWidth * 0.96 && b.h >= topWin.innerHeight * 0.96 && el.querySelectorAll('img, video, p, h1, h2, h3, article, section').length > 4) {
      return null;
    }
    return { el, kind: 'bg', src: bg, poster: '', alt: (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim(), rect: b };
  }
  return null;
}

const CHROME_SEL = 'nav, header, footer, dialog, [role="dialog"], [role="menu"], [role="menubar"], [role="toolbar"]';
const INPUT_SEL = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]';

function hasDirectText(el) {
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 3 && n.textContent && n.textContent.trim().length > 0) return true;
  }
  return false;
}

function opaqueBg(el) {
  const cs = el.ownerDocument.defaultView.getComputedStyle(el);
  const c = cs.backgroundColor;
  if (!c || c === 'transparent') return false;
  const m = /^rgba?\(([^)]+)\)$/.exec(c);
  if (!m) return false;
  const parts = m[1].split(/[\s,/]+/).filter(Boolean);
  const alpha = parts.length >= 4 ? parseFloat(parts[3]) : 1;
  return alpha > 0.85;
}

function findMediaAt(doc, e, minSize = MIN_SIZE) {
  const t = e.target;
  if (!t || t.nodeType !== 1) return null;
  // Direct hit on an <img> or <video> always wins (even inside a <button> or <a>).
  const direct = t.closest && t.closest('img, video');
  if (direct) {
    const m = inspectMedia(direct, minSize);
    if (m) return m;
  }
  // Never hijack typing fields or page chrome when the pointer is not directly on media.
  if (t.closest && (t.closest(INPUT_SEL) || t.closest(CHROME_SEL))) return null;
  const btn = t.closest && t.closest('button, [role="button"]');
  if (btn && (btn.innerText || '').trim().length > 0) return null;

  // Walk the stack under the pointer so transparent shields/overlays (Instagram, Pinterest, Shopify cards) still resolve to their image.
  const stack = doc.elementsFromPoint ? doc.elementsFromPoint(e.clientX, e.clientY) : [t];
  const limit = Math.min(stack.length, 10);
  for (let i = 0; i < limit; i++) {
    const el = stack[i];
    if (!el || el === doc.body || el === doc.documentElement) break;
    const m = inspectMedia(el, minSize);
    if (m) return m;
    // Stop looking underneath opaque surfaces, chrome, or real labeled controls.
    if (i > 0 && el.matches && (el.matches(CHROME_SEL) || el.matches(INPUT_SEL))) break;
    if (el.tagName === 'BUTTON' && (el.innerText || '').trim().length > 0) break;
    if (opaqueBg(el) && (hasDirectText(el) || el.tagName === 'SECTION' || el.tagName === 'ARTICLE' || el.tagName === 'DIALOG')) break;
  }
  return null;
}

function sameRect(a, b) {
  return a && b && a.id === b.id && Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
}

function sendHover(info, force = false) {
  const b = info.rect || topRect(info.el);
  if (b.w < MIN_SIZE || b.h < MIN_SIZE || !isVisibleInViewport(b)) {
    if (!locked) sendLeave();
    else emit({ type: 'rect', id: info.id, rect: null });
    return;
  }
  const rect = { x: b.x, y: b.y, width: b.w, height: b.h };
  const next = { id: info.id, ...rect };
  if (!force && sameRect(lastSent, next)) return;
  lastSent = next;
  emit({
    type: 'hover',
    id: info.id,
    kind: info.kind,
    src: info.src,
    alt: info.alt,
    rect,
    pageUrl: topWin.location.href,
    pageTitle: document.title || '',
  });
}

function sendLeave() {
  current = null;
  if (lastSent === null) return;
  lastSent = null;
  emit({ type: 'leave' });
}

function onMove(doc, e) {
  if (!on || locked || !e.isTrusted) return;
  if (e.buttons !== 0) return;
  const found = findMediaAt(doc, e);
  if (!found) {
    if (current) sendLeave();
    return;
  }
  const id = rememberTarget({ el: found.el, kind: found.kind, src: found.src, poster: found.poster, alt: found.alt });
  current = { id, el: found.el, kind: found.kind, src: found.src, poster: found.poster, alt: found.alt };
  sendHover({ ...current, rect: found.rect });
}

function onContextMenu(doc, e) {
  if (!e.isTrusted) return;
  const p = pointIn(doc, e);
  const found = findMediaAt(doc, e, 16);
  if (found) {
    const id = rememberTarget({ el: found.el, kind: found.kind, src: found.src, poster: found.poster, alt: found.alt });
    lastContext = { id, el: found.el, kind: found.kind, src: found.src, poster: found.poster, alt: found.alt, x: p.x, y: p.y, ts: Date.now() };
  } else {
    lastContext = { id: '', el: null, kind: '', src: '', poster: '', alt: '', x: p.x, y: p.y, ts: Date.now() };
  }
}

function scheduleTrack() {
  if (!on || !current || raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    if (!on || !current) return;
    if (!current.el.isConnected) {
      if (!locked) sendLeave();
      return;
    }
    const b = topRect(current.el);
    if (!isVisibleInViewport(b) || b.w < MIN_SIZE || b.h < MIN_SIZE) {
      if (!locked) sendLeave();
      else emit({ type: 'rect', id: current.id, rect: null });
      return;
    }
    const rect = { x: b.x, y: b.y, width: b.w, height: b.h };
    const next = { id: current.id, ...rect };
    if (sameRect(lastSent, next)) return;
    lastSent = next;
    emit({ type: 'rect', id: current.id, rect });
  });
}

// ----- hooking documents: top + same-origin iframes
const hooked = new WeakSet();
function hook(doc) {
  if (!doc || hooked.has(doc)) return;
  hooked.add(doc);
  const win = doc.defaultView;
  if (!win) return;
  win.addEventListener('mousemove', (e) => onMove(doc, e), { capture: true, passive: true });
  win.addEventListener('contextmenu', (e) => onContextMenu(doc, e), { capture: true, passive: true });
  win.addEventListener('scroll', scheduleTrack, { capture: true, passive: true });
  win.addEventListener('resize', scheduleTrack, { passive: true });
  if (doc === document) {
    doc.addEventListener('mouseleave', () => { if (on && !locked && current) sendLeave(); });
  }
  const scan = () => { for (const f of doc.querySelectorAll('iframe')) watchFrame(f); };
  scan();
  if (doc.documentElement) new MutationObserver(scan).observe(doc.documentElement, { childList: true, subtree: true });
}
function watchFrame(f) {
  if (f.__crewPinsWatched) return;
  f.__crewPinsWatched = true;
  const tryHook = () => { try { if (f.contentDocument && f.contentDocument.documentElement) hook(f.contentDocument); } catch {} };
  f.addEventListener('load', tryHook);
  tryHook();
}
function eachDoc(fn, doc = document) {
  fn(doc);
  for (const f of doc.querySelectorAll('iframe')) { try { if (f.contentDocument) eachDoc(fn, f.contentDocument); } catch {} }
}

async function blobToDataUrl(blob) {
  if (blob.size > MAX_READ_BYTES) throw new Error('That file is larger than 25 MB.');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error('Could not read the image.'));
    reader.readAsDataURL(blob);
  });
}

function drawElementDataUrl(el) {
  if (!el || !el.isConnected) return null;
  let w = 0, h = 0;
  if (el.tagName === 'IMG') { w = el.naturalWidth; h = el.naturalHeight; }
  else if (el.tagName === 'VIDEO') { w = el.videoWidth; h = el.videoHeight; }
  if (!w || !h) return null;
  const maxSide = 4096;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

globalThis.__crewPins = {
  start() {
    on = true;
    eachDoc(hook);
    return true;
  },
  stop() {
    on = false;
    locked = false;
    current = null;
    lastSent = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    return true;
  },
  lock(v) {
    locked = Boolean(v);
    return true;
  },
  lastContext() {
    if (!lastContext || Date.now() - lastContext.ts > 5000) return null;
    return {
      id: lastContext.id,
      kind: lastContext.kind,
      src: lastContext.src,
      poster: lastContext.poster,
      alt: lastContext.alt,
      x: lastContext.x,
      y: lastContext.y,
    };
  },
  async read(id) {
    const t = targets.get(id);
    if (!t) return null;
    const src = t.src || '';
    if (src.startsWith('data:')) return { dataUrl: src, alt: t.alt, poster: t.poster };
    if (src.startsWith('blob:')) {
      try {
        const res = await fetch(src);
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 0) return { dataUrl: await blobToDataUrl(blob), alt: t.alt, poster: t.poster };
        }
      } catch {}
    }
    try {
      const dataUrl = drawElementDataUrl(t.el);
      if (dataUrl) return { dataUrl, alt: t.alt, poster: t.poster };
    } catch {}
    return { dataUrl: null, alt: t.alt, poster: t.poster };
  },
  captureElement(id) {
    const t = targets.get(id);
    if (!t) return null;
    try {
      const dataUrl = drawElementDataUrl(t.el);
      return { dataUrl, alt: t.alt, poster: t.poster };
    } catch {
      return { dataUrl: null, alt: t.alt, poster: t.poster };
    }
  },
  next() {
    if (queue.length) return Promise.resolve(queue.splice(0));
    if (waiter) waiter([]);
    return new Promise((r) => { waiter = r; });
  },
  release() {
    if (waiter) { const w = waiter; waiter = null; w([]); }
    return true;
  },
};

hook(document);
return true;
})()`;

/** Sniffs image/video MIME type from file magic bytes when the server sends a generic or missing Content-Type. */
function sniffMediaMime(buf) {
  if (!buf || buf.length < 4) return '';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6) {
    const head6 = buf.subarray(0, 6).toString('ascii');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1' || brand === 'msf1') return 'image/avif';
    return 'video/mp4';
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return 'image/x-icon';
  const textHead = buf.subarray(0, Math.min(buf.length, 256)).toString('utf8').trimStart();
  if (/^(?:<\?xml[\s\S]*?)?<svg[\s>]/i.test(textHead)) return 'image/svg+xml';
  return '';
}

/** Decodes a data: URL into { mime, data (base64), name }. */
function decodeDataUrl(raw, fallbackName = 'image') {
  const m = /^data:([^;,]*)(;charset=[^;,]*)?(;base64)?,(.*)$/is.exec(raw);
  if (!m) throw new Error('That image could not be read.');
  const mime = (m[1] || 'application/octet-stream').trim().toLowerCase();
  const isBase64 = Boolean(m[3]);
  const payload = m[4] || '';
  let buf;
  try {
    buf = isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8');
  } catch {
    throw new Error('That image could not be read.');
  }
  if (!buf.length) throw new Error('That image is empty.');
  if (buf.length > MAX_PIN_MEDIA) throw new Error('That file is larger than 25 MB.');
  const detected = !mime || mime === 'application/octet-stream' ? sniffMediaMime(buf) : mime;
  if (!detected.startsWith('image/') && !PIN_VIDEO_MIMES.has(detected)) {
    throw new Error('Only images (PNG, JPEG, GIF, WebP) and videos (MP4, WebM) can be pinned.');
  }
  return { mime: detected, name: cleanName(fallbackName), data: buf.toString('base64') };
}

function cleanName(raw, urlFallback = '') {
  const s = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (s) return s.slice(0, 120);
  if (urlFallback) {
    try {
      const seg = decodeURIComponent(new URL(urlFallback).pathname.split('/').pop() || '');
      if (seg) return seg.slice(0, 120);
    } catch {}
  }
  return 'image';
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return '';
  }
}

function lookupAll(host) {
  return new Promise((resolve, reject) => {
    dnsLookup(host, { all: true }, (err, addresses) => (err ? reject(err) : resolve(addresses)));
  });
}

/**
 * Checks whether a web fetch target is allowed for a browser tab currently viewing `pageUrl`:
 * - Same hostname as the page the user opened is allowed (e.g. a local dev preview or intranet).
 * - Any other host must be a public hostname resolving solely to public IP addresses.
 */
async function assertAllowedHost(targetUrl, pageUrl, { isLocalName, isPrivateIp, lookup = lookupAll }) {
  const host = targetUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const pageHost = hostnameOf(pageUrl);
  if (pageHost && host === pageHost) return;
  if (isLocalName(host) || (isIP(host) && isPrivateIp(host))) throw new Error(PRIVATE);
  if (!isIP(host)) {
    let addresses;
    try {
      addresses = await lookup(host);
    } catch {
      // Let session.fetch report DNS or proxy resolution errors if a proxy handles DNS.
      return;
    }
    if (addresses.length && addresses.some((a) => isPrivateIp(a.address))) throw new Error(PRIVATE);
  }
}

function isWebUrl(url) {
  return /^https?:\/\//i.test(String(url ?? ''));
}

/**
 * Fetches an image or video via the browser tab's own Electron session (with cookies, HTTP cache,
 * and Referer), following redirects manually so every hop is validated.
 */
async function fetchViaSession(ses, url, { pageUrl, kind, alt, isLocalName, isPrivateIp, lookup }) {
  const signal = AbortSignal.timeout(30_000);
  let target = new URL(url);
  if (!isWebUrl(target.href)) throw new Error('Only web images can be pinned.');
  const referer = isWebUrl(pageUrl) ? pageUrl : undefined;
  const accept =
    kind === 'video'
      ? 'video/mp4,video/webm,video/*;q=0.8,*/*;q=0.5'
      : 'image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8,*/*;q=0.5';

  let res;
  for (let hop = 0; ; hop++) {
    await assertAllowedHost(target, pageUrl, { isLocalName, isPrivateIp, lookup });
    res = await ses.fetch(target.href, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: { accept, ...(referer ? { referer } : {}) },
    });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!next) break;
    void res.body?.cancel?.().catch(() => undefined);
    if (hop >= 5) throw new Error('The site redirected too many times.');
    target = new URL(next, target);
    if (!isWebUrl(target.href)) throw new Error('Only web images can be pinned.');
  }

  if (res.status < 200 || res.status >= 300) {
    void res.body?.cancel?.().catch(() => undefined);
    throw new Error(`The site answered ${res.status}.`);
  }

  const contentLength = Number(res.headers.get('content-length') ?? 0);
  if (contentLength > MAX_PIN_MEDIA) {
    void res.body?.cancel?.().catch(() => undefined);
    throw new Error('That file is larger than 25 MB.');
  }

  const headerMime = String(res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (headerMime && !headerMime.startsWith('image/') && !PIN_VIDEO_MIMES.has(headerMime) && headerMime !== 'application/octet-stream' && headerMime !== 'binary/octet-stream') {
    void res.body?.cancel?.().catch(() => undefined);
    throw new Error(`That is ${headerMime}; only PNG, JPEG, GIF, WebP, MP4 and WebM can be pinned.`);
  }

  const chunks = [];
  let size = 0;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_PIN_MEDIA) {
          void reader.cancel().catch(() => undefined);
          throw new Error('That file is larger than 25 MB.');
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      reader.releaseLock?.();
    }
  } else {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > MAX_PIN_MEDIA) throw new Error('That file is larger than 25 MB.');
    chunks.push(Buffer.from(ab));
  }

  const data = Buffer.concat(chunks);
  if (!data.length) throw new Error('That image is empty.');
  const sniffed = sniffMediaMime(data);
  const mime =
    !headerMime || headerMime === 'application/octet-stream' || headerMime === 'binary/octet-stream' || headerMime === 'image/*'
      ? sniffed
      : headerMime;
  if (!mime || (!mime.startsWith('image/') && !PIN_VIDEO_MIMES.has(mime))) {
    throw new Error(mime ? `That is ${mime}; only PNG, JPEG, GIF, WebP, MP4 and WebM can be pinned.` : 'That is not an image.');
  }
  return { mime, name: cleanName(alt, target.href), data: data.toString('base64') };
}

/**
 * Wires `crew:page-pins` for browser tabs. A tab is only reachable from the window that holds it.
 */
function setupPagePins({ ipcMain, webContents, isLocalName, isPrivateIp }) {
  /** guest id -> generation counter: a newer pump stops an older one. */
  const pumps = new Map();

  const run = (guest, code) => guest.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]);
  const ensure = async (guest) => {
    const ready = await run(guest, 'typeof globalThis.__crewPins === "object"');
    if (!ready) await run(guest, PAGE_PIN_SCRIPT);
  };
  const call = async (guest, expr) => {
    await ensure(guest);
    return run(guest, `globalThis.__crewPins.${expr}`);
  };

  const scaleEvent = (guest, ev) => {
    const z = typeof guest.getZoomFactor === 'function' ? guest.getZoomFactor() : 1;
    if (z === 1 || !ev) return ev;
    if (ev.rect) {
      return { ...ev, rect: { x: ev.rect.x * z, y: ev.rect.y * z, width: ev.rect.width * z, height: ev.rect.height * z } };
    }
    return ev;
  };

  const pump = (guest, host) => {
    const id = guest.id;
    const gen = (pumps.get(id) ?? 0) + 1;
    pumps.set(id, gen);
    (async () => {
      while (pumps.get(id) === gen && !guest.isDestroyed() && !host.isDestroyed()) {
        let events;
        try {
          events = await call(guest, 'next()');
        } catch {
          return;
        }
        if (pumps.get(id) !== gen || host.isDestroyed()) return;
        if (events.length) host.send('crew:page-pins-event', id, events.map((ev) => scaleEvent(guest, ev)));
      }
    })();
  };

  ipcMain.handle('crew:page-pins', async (event, id, cmd, arg) => {
    const guest = webContents.fromId(Number(id));
    if (!guest || guest.isDestroyed() || guest.hostWebContents !== event.sender) throw new Error('No such tab');
    switch (cmd) {
      case 'start':
        await call(guest, 'start()');
        pump(guest, event.sender);
        return true;
      case 'stop':
        pumps.set(guest.id, (pumps.get(guest.id) ?? 0) + 1);
        await call(guest, 'stop()');
        return call(guest, 'release()');
      case 'lock':
        return call(guest, `lock(${Boolean(arg)})`);
      case 'fetch': {
        const src = typeof arg?.src === 'string' ? arg.src.trim() : '';
        const targetId = typeof arg?.targetId === 'string' ? arg.targetId : '';
        // Authoritative tab URL for Referer and same-host checks (never trusting caller-supplied host overrides).
        const pageUrl = guest.getURL() || (typeof arg?.pageUrl === 'string' ? arg.pageUrl : '');
        const alt = typeof arg?.alt === 'string' ? arg.alt : '';
        const kind = typeof arg?.kind === 'string' ? arg.kind : 'img';

        if (!src) throw new Error('This image cannot be pinned from here.');
        if (src.startsWith('data:')) return decodeDataUrl(src, alt);

        if (src.startsWith('blob:')) {
          const read = targetId ? await call(guest, `read(${JSON.stringify(targetId)})`).catch(() => null) : null;
          if (read?.dataUrl) return decodeDataUrl(read.dataUrl, read.alt || alt);
          if (read?.poster && isWebUrl(read.poster)) {
            return fetchViaSession(guest.session, read.poster, { pageUrl, kind: 'img', alt: read.alt || alt, isLocalName, isPrivateIp });
          }
          throw new Error(kind === 'video' ? 'This video stream cannot be pinned directly.' : 'This image cannot be pinned from here.');
        }

        if (!isWebUrl(src)) throw new Error('Only web images can be pinned.');
        try {
          return await fetchViaSession(guest.session, src, { pageUrl, kind, alt, isLocalName, isPrivateIp });
        } catch (err) {
          // If the network fetch was refused (e.g. expired signed URL), try reading pixels directly from the loaded element.
          if (err?.message === PRIVATE) throw err;
          if (targetId) {
            const cap = await call(guest, `captureElement(${JSON.stringify(targetId)})`).catch(() => null);
            if (cap?.dataUrl) return decodeDataUrl(cap.dataUrl, cap.alt || alt);
            if (kind === 'video' && cap?.poster && isWebUrl(cap.poster)) {
              return fetchViaSession(guest.session, cap.poster, { pageUrl, kind: 'img', alt: cap.alt || alt, isLocalName, isPrivateIp });
            }
          }
          throw err;
        }
      }
      default:
        throw new Error(`Unknown command ${cmd}`);
    }
  });

  /** Lifecycle cleanup for one browser tab. */
  const watchTab = (guest) => {
    const id = guest.id;
    guest.on('did-navigate', () => pumps.set(id, (pumps.get(id) ?? 0) + 1));
    guest.on('destroyed', () => pumps.delete(id));
  };

  /** Right-click menu entry for an image or video in a browser tab (including overlay-covered/CSS images), or null. */
  const contextMenuItem = async (win, guest, params) => {
    const nativeMedia = (params.mediaType === 'image' || params.mediaType === 'video') && Boolean(params.srcURL);
    const readContext = () =>
      Promise.race([
        call(guest, 'lastContext()').catch(() => null),
        new Promise((resolve) => setTimeout(() => resolve(null), 150)),
      ]);
    const ctx = nativeMedia ? null : await readContext();
    const src = nativeMedia ? params.srcURL : ctx?.src || '';
    if (!src) return null;
    const isVideo = nativeMedia ? params.mediaType === 'video' : ctx?.kind === 'video';
    return {
      label: isVideo ? 'Pin Video to Board…' : 'Pin Image to Board…',
      click: () => {
        void (async () => {
          const hit = ctx ?? (await readContext());
          const z = typeof guest.getZoomFactor === 'function' ? guest.getZoomFactor() : 1;
          if (win.isDestroyed() || guest.isDestroyed()) return;
          win.webContents.send('crew:page-pins-event', guest.id, [
            {
              type: 'context',
              id: hit?.id || '',
              kind: isVideo ? 'video' : 'img',
              src,
              alt: hit?.alt || '',
              pageUrl: params.pageURL || guest.getURL(),
              pageTitle: guest.getTitle() || '',
              point: hit ? { x: hit.x * z, y: hit.y * z } : null,
              windowPoint: { x: params.x, y: params.y },
            },
          ]);
        })();
      },
    };
  };

  return { watchTab, contextMenuItem };
}

module.exports = {
  setupPagePins,
  // Exported for tests.
  _internals: {
    PAGE_PIN_SCRIPT,
    sniffMediaMime,
    decodeDataUrl,
    assertAllowedHost,
    fetchViaSession,
    cleanName,
  },
};
