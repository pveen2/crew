// Image and video pinning in the browser tab (for Boards): hover an image on any web page to get
// Crew's Pin button, or right-click an image/video and choose "Pin Image to Board…".
//
// Like page-notes.cjs, the page gets a small script in its own isolated world (WORLD 1078): the
// page's own scripts cannot see it, call it, or forge hover/click events. The Pin button and board
// menu live in Crew's renderer, never inside the web page.
//
// Media is fetched via Node http/https with connect-time DNS validation (single resolution, no DNS
// rebinding), browser-session cookies (SameSite-aware) and User-Agent, strict-origin-when-cross-origin
// Referer, manual redirect validation on every hop, 25 MB streaming caps, byte-level MIME sniffing,
// and in-page blob:/data:/canvas fallbacks.

const { lookup: dnsLookup } = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { isIP } = require('node:net');
const { brotliDecompressSync, gunzipSync, inflateSync } = require('node:zlib');

const WORLD = 1078;
const MAX_PIN_MEDIA = 25 * 1024 * 1024;
/** Videos fetched from the web may be larger, as for a doc's video (crew:fetch-media in main.cjs). */
const MAX_PIN_VIDEO = 100 * 1024 * 1024;
const PIN_VIDEO_MIMES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
const ONLY_MEDIA = 'Only images (PNG, JPEG, GIF, WebP) and videos (MP4, MOV, WebM) can be pinned.';
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const PRIVATE = 'Images on this Mac or its network cannot be pinned from a public page.';

/** Dedicated agents: never the global agent, so NODE_USE_ENV_PROXY cannot bypass connect-time DNS checks. */
const pinAgents = { 'http:': new http.Agent(), 'https:': new https.Agent() };

/** Runs in the page (isolated world 1078). Defines `__crewPins` once per document. */
const PAGE_PIN_SCRIPT = String.raw`(() => {
if (globalThis.__crewPins) return true;
const MIN_SIZE = 96;
const MAX_READ_BYTES = 25 * 1024 * 1024;
const MAX_DATA_URL_CHARS = Math.ceil(MAX_READ_BYTES * 1.4) + 2048;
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

/** Never send multi-megabyte inline data: payloads over IPC during hover; read on demand when pinning. */
function wireSrc(src) {
  if (!src) return '';
  if (src.startsWith('data:') && src.length > 256) return 'data:';
  return src;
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
  // Skip repeating tile patterns, but allow cover/contain/full-bleed cards that leave background-repeat at its default.
  const tiled = cs.backgroundRepeat === 'repeat' && !/^(cover|contain|100%)/.test(cs.backgroundSize || '');
  if (tiled) return '';
  const m = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/.exec(bg);
  if (!m || !m[2]) return '';
  let resolved;
  try { resolved = new URL(m[2].trim(), el.ownerDocument.baseURI).href; } catch { return ''; }
  if (!/^(https?:|data:image\/|blob:)/i.test(resolved)) return '';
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
    src: wireSrc(info.src),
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

let moveRaf = 0;
let pendingMove = null;
function onMove(doc, e) {
  if (!on || locked || !e.isTrusted) return;
  if (e.buttons !== 0) return;
  pendingMove = { doc, target: e.target, clientX: e.clientX, clientY: e.clientY };
  if (moveRaf) return;
  moveRaf = requestAnimationFrame(() => {
    moveRaf = 0;
    const m = pendingMove;
    pendingMove = null;
    if (!m || !on || locked) return;
    const found = findMediaAt(m.doc, m);
    if (!found) {
      if (current) sendLeave();
      return;
    }
    const id = rememberTarget({ el: found.el, kind: found.kind, src: found.src, poster: found.poster, alt: found.alt });
    current = { id, el: found.el, kind: found.kind, src: found.src, poster: found.poster, alt: found.alt };
    sendHover({ ...current, rect: found.rect });
  });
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

// ----- hooking documents: top + same-origin iframes (cross-origin embeds are handled via context menu)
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
  if (doc.documentElement) {
    new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.tagName === 'IFRAME') watchFrame(n);
          else if (n.querySelectorAll) { for (const f of n.querySelectorAll('iframe')) watchFrame(f); }
        }
      }
    }).observe(doc.documentElement, { childList: true, subtree: true });
  }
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
      src: wireSrc(lastContext.src),
      poster: wireSrc(lastContext.poster),
      alt: lastContext.alt,
      x: lastContext.x,
      y: lastContext.y,
    };
  },
  async read(id) {
    const t = targets.get(id);
    if (!t) return null;
    const src = t.src || '';
    if (src.startsWith('data:')) {
      if (src.length > MAX_DATA_URL_CHARS) throw new Error('That file is larger than 25 MB.');
      return { dataUrl: src, alt: t.alt, poster: t.poster };
    }
    if (src.startsWith('blob:')) {
      try {
        const res = await fetch(src);
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 0) return { dataUrl: await blobToDataUrl(blob), alt: t.alt, poster: t.poster };
        }
      } catch (err) {
        if (err && /25 MB/.test(String(err.message))) throw err;
      }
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

/** Sniffs image/video MIME type from file magic bytes (authoritative over declared Content-Type). */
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
    if (brand === 'qt  ') return 'video/quicktime';
    return 'video/mp4';
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return 'image/x-icon';
  if ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)) {
    return 'image/tiff';
  }
  const textHead = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').replace(/^\ufeff/, '').trimStart();
  if (/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(textHead)) return 'image/svg+xml';
  return '';
}

/**
 * Decodes a percent-encoded data: payload byte-for-byte per RFC 2397 / Fetch spec, so binary
 * images containing non-UTF-8 %XX sequences (e.g. percent-encoded GIF/PNG) decode cleanly.
 */
function decodePercentBytes(payload) {
  const bytes = [];
  for (let i = 0; i < payload.length; ) {
    if (payload[i] === '%' && i + 2 < payload.length) {
      const hex = payload.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 3;
        if (bytes.length > MAX_PIN_MEDIA) throw new Error('That file is larger than 25 MB.');
        continue;
      }
    }
    const cp = payload.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (cp < 0x80) {
      bytes.push(cp);
    } else {
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
    }
    if (bytes.length > MAX_PIN_MEDIA) throw new Error('That file is larger than 25 MB.');
  }
  return Buffer.from(bytes);
}

/** Decodes a data: URL into { mime, data (base64), name }, using byte-level MIME sniffing. */
function decodeDataUrl(raw, fallbackName = 'image') {
  const m = /^data:([^;,]*)(?:;[^;,]*)*?(;base64)?,(.*)$/is.exec(raw);
  if (!m) throw new Error('That image could not be read.');
  const isBase64 = Boolean(m[2]);
  const payload = m[3] || '';
  if (isBase64) {
    // Reject oversized base64 before allocating a buffer.
    const cleanLen = payload.replace(/\s+/g, '').length;
    if (Math.floor((cleanLen * 3) / 4) > MAX_PIN_MEDIA) throw new Error('That file is larger than 25 MB.');
  } else if (payload.length > MAX_PIN_MEDIA * 3) {
    throw new Error('That file is larger than 25 MB.');
  }
  const buf = isBase64 ? Buffer.from(payload, 'base64') : decodePercentBytes(payload);
  if (!buf.length) throw new Error('That image is empty.');
  if (buf.length > MAX_PIN_MEDIA) throw new Error('That file is larger than 25 MB.');
  const sniffed = sniffMediaMime(buf);
  if (!sniffed || (!sniffed.startsWith('image/') && !PIN_VIDEO_MIMES.has(sniffed))) {
    throw new Error(ONLY_MEDIA);
  }
  return { mime: sniffed, name: cleanName(fallbackName), data: buf.toString('base64') };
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

function isWebUrl(url) {
  return /^https?:\/\//i.test(String(url ?? ''));
}

/** Strict same-origin check (avoids public-suffix mistakes like *.co.uk or *.github.io). */
function isSameOrigin(targetUrl, pageUrl) {
  try {
    return targetUrl.origin === new URL(pageUrl).origin;
  } catch {
    return false;
  }
}

/** strict-origin-when-cross-origin Referer policy. */
function refererFor(targetUrl, pageUrl) {
  if (!isWebUrl(pageUrl)) return undefined;
  try {
    const p = new URL(pageUrl);
    if (p.protocol === 'https:' && targetUrl.protocol === 'http:') return undefined;
    if (p.origin === targetUrl.origin) return p.href;
    return `${p.origin}/`;
  } catch {
    return undefined;
  }
}

/** Cookie header from the browser tab's session: all matching cookies same-origin, only SameSite=None cross-origin. */
async function cookieHeaderFor(ses, targetUrl, pageUrl) {
  if (!ses?.cookies?.get) return undefined;
  let cookies;
  try {
    cookies = await ses.cookies.get({ url: targetUrl.href });
  } catch {
    return undefined;
  }
  if (!Array.isArray(cookies) || !cookies.length) return undefined;
  const sameOrigin = isSameOrigin(targetUrl, pageUrl);
  const allowed = cookies.filter((c) => {
    if (!c || !c.name) return false;
    if (c.secure && targetUrl.protocol !== 'https:') return false;
    if (sameOrigin) return true;
    return c.sameSite === 'no_restriction' && targetUrl.protocol === 'https:';
  });
  if (!allowed.length) return undefined;
  return allowed.map((c) => `${c.name}=${c.value}`).join('; ');
}

/**
 * Connect-time DNS lookup that refuses any private/local IP address and fails closed on errors.
 * Runs when Node opens the socket, so the checked IP is the exact IP connected to.
 */
function makePublicLookup(isPrivateIp, baseLookup = dnsLookup) {
  return function publicLookup(hostname, options, cb) {
    const opts = typeof options === 'function' ? { all: true } : { ...options, all: true };
    const done = typeof options === 'function' ? options : cb;
    baseLookup(hostname, opts, (err, addresses) => {
      if (err) return done(err);
      if (!addresses || !addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
        return done(Object.assign(new Error(PRIVATE), { code: 'EPRIVATE' }));
      }
      if (typeof options === 'object' && options && options.all) done(null, addresses);
      else done(null, addresses[0].address, addresses[0].family);
    });
  };
}

function nodeGetOnce(url, { headers, lookup, signal }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.get(url, { agent: pinAgents[url.protocol], lookup, signal, headers }, resolve);
    req.on('error', reject);
  });
}

/**
 * Fetches an image or video using Node http/https with:
 * - connect-time DNS pinning (`publicLookup`) on every cross-host hop (no TOCTOU / DNS rebinding)
 * - manual redirect handling (works reliably across all 301/302/303/307/308 redirects)
 * - SameSite-aware cookies from the browser tab's session, browser User-Agent, and Referer
 * - 25 MB streaming & decompression cap and authoritative magic-byte MIME sniffing
 */
async function fetchViaBrowser({
  url,
  pageUrl,
  kind,
  alt,
  ses,
  userAgent,
  isLocalName,
  isPrivateIp,
  lookup = dnsLookup,
  requestOnce = nodeGetOnce,
}) {
  const signal = AbortSignal.timeout(30_000);
  let target = new URL(url);
  if (!isWebUrl(target.href)) throw new Error('Only web images can be pinned.');
  const pageHost = hostnameOf(pageUrl);
  const publicLookup = makePublicLookup(isPrivateIp, lookup);
  const accept =
    kind === 'video'
      ? 'video/mp4,video/webm,video/*;q=0.8,*/*;q=0.5'
      : 'image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8,*/*;q=0.5';

  let res;
  for (let hop = 0; ; hop++) {
    const host = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const sameHost = Boolean(pageHost && host === pageHost);
    if (!sameHost && (isLocalName(host) || (isIP(host) && isPrivateIp(host)))) {
      throw new Error(PRIVATE);
    }
    const referer = refererFor(target, pageUrl);
    const cookie = await cookieHeaderFor(ses, target, pageUrl);
    const headers = {
      accept,
      'accept-encoding': 'identity',
      'user-agent': userAgent || 'Crew',
      ...(referer ? { referer } : {}),
      ...(cookie ? { cookie } : {}),
    };
    res = await requestOnce(target, { headers, lookup: sameHost ? lookup : publicLookup, signal });
    const next = REDIRECT_CODES.has(res.statusCode) ? res.headers.location : undefined;
    if (!next) break;
    res.destroy?.();
    if (hop >= 5) throw new Error('The site redirected too many times.');
    target = new URL(next, target);
    if (!isWebUrl(target.href)) throw new Error('Only web images can be pinned.');
  }

  if (res.statusCode < 200 || res.statusCode >= 300) {
    res.destroy?.();
    throw new Error(`The site answered ${res.statusCode}.`);
  }

  const headerMime = String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (headerMime && !headerMime.startsWith('image/') && !PIN_VIDEO_MIMES.has(headerMime) && headerMime !== 'application/octet-stream' && headerMime !== 'binary/octet-stream') {
    res.destroy?.();
    throw new Error(`That is ${headerMime}; only PNG, JPEG, GIF, WebP, MP4, MOV and WebM can be pinned.`);
  }

  // Videos may be up to 100 MB; the sniffed bytes decide below whether it really is one.
  const maxBytes = kind === 'video' || headerMime.startsWith('video/') ? MAX_PIN_VIDEO : MAX_PIN_MEDIA;
  const tooLarge = () => new Error(`That file is larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  const contentLength = Number(res.headers['content-length'] ?? 0);
  if (contentLength > maxBytes) {
    res.destroy?.();
    throw tooLarge();
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      res.destroy?.();
      throw tooLarge();
    }
    chunks.push(buf);
  }

  let data = Buffer.concat(chunks);
  const encoding = String(res.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  if (encoding && encoding !== 'identity') {
    const opts = { maxOutputLength: maxBytes };
    if (encoding === 'gzip' || encoding === 'x-gzip') data = gunzipSync(data, opts);
    else if (encoding === 'deflate') data = inflateSync(data, opts);
    else if (encoding === 'br') data = brotliDecompressSync(data, opts);
    else throw new Error(`The site sent it encoded as ${encoding}.`);
  }

  if (!data.length) throw new Error('That image is empty.');
  const sniffed = sniffMediaMime(data);
  if (!sniffed || (!sniffed.startsWith('image/') && !PIN_VIDEO_MIMES.has(sniffed))) {
    throw new Error(headerMime ? `That is not a supported image or video (${headerMime}).` : 'That is not an image.');
  }
  if (!PIN_VIDEO_MIMES.has(sniffed) && data.length > MAX_PIN_MEDIA) throw new Error('That file is larger than 25 MB.');
  return { mime: sniffed, name: cleanName(alt, target.href), data: data.toString('base64') };
}

/**
 * Wires `crew:page-pins` for browser tabs. A tab is only reachable from the window that holds it.
 */
function setupPagePins({ ipcMain, webContents, isLocalName, isPrivateIp }) {
  /** guest id -> generation counter: a newer pump stops an older one. */
  const pumps = new Map();
  /** Tabs where image pinning is currently active (hidden tabs and Comment mode are excluded). */
  const activeTabs = new Set();

  const run = (guest, code) => guest.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]);
  const ensure = async (guest) => {
    const ready = await run(guest, 'typeof globalThis.__crewPins === "object"');
    if (!ready) await run(guest, PAGE_PIN_SCRIPT);
  };
  const call = async (guest, expr) => {
    await ensure(guest);
    return run(guest, `globalThis.__crewPins.${expr}`);
  };
  const callIfReady = (guest, expr) =>
    run(guest, `typeof globalThis.__crewPins === "object" ? globalThis.__crewPins.${expr} : true`);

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
      try {
        await ensure(guest);
      } catch {
        return;
      }
      while (pumps.get(id) === gen && !guest.isDestroyed() && !host.isDestroyed()) {
        let events;
        try {
          events = await run(guest, 'typeof globalThis.__crewPins === "object" ? globalThis.__crewPins.next() : []');
        } catch {
          return;
        }
        if (pumps.get(id) !== gen || host.isDestroyed()) return;
        if (Array.isArray(events) && events.length) host.send('crew:page-pins-event', id, events.map((ev) => scaleEvent(guest, ev)));
      }
    })();
  };

  ipcMain.handle('crew:page-pins', async (event, id, cmd, arg) => {
    const guest = webContents.fromId(Number(id));
    if (!guest || guest.isDestroyed() || guest.hostWebContents !== event.sender) throw new Error('No such tab');
    switch (cmd) {
      case 'start':
        activeTabs.add(guest.id);
        await call(guest, 'start()');
        pump(guest, event.sender);
        return true;
      case 'stop':
        activeTabs.delete(guest.id);
        pumps.set(guest.id, (pumps.get(guest.id) ?? 0) + 1);
        return callIfReady(guest, '(stop(), release())');
      case 'lock':
        return call(guest, `lock(${Boolean(arg)})`);
      case 'fetch': {
        const src = typeof arg?.src === 'string' ? arg.src.trim() : '';
        const targetId = typeof arg?.targetId === 'string' ? arg.targetId : '';
        // Authoritative tab URL for Referer and same-host checks (never trusting caller-supplied host overrides).
        const pageUrl = guest.getURL() || (typeof arg?.pageUrl === 'string' ? arg.pageUrl : '');
        const alt = typeof arg?.alt === 'string' ? arg.alt : '';
        const kind = typeof arg?.kind === 'string' ? arg.kind : 'img';
        const userAgent = typeof guest.getUserAgent === 'function' ? guest.getUserAgent() : '';

        if (!src) throw new Error('This image cannot be pinned from here.');
        if (src === 'data:') {
          const read = targetId ? await call(guest, `read(${JSON.stringify(targetId)})`) : null;
          if (!read?.dataUrl) throw new Error('This image cannot be pinned from here.');
          return decodeDataUrl(read.dataUrl, read.alt || alt);
        }
        if (src.startsWith('data:')) return decodeDataUrl(src, alt);

        if (src.startsWith('blob:')) {
          const read = targetId ? await call(guest, `read(${JSON.stringify(targetId)})`) : null;
          if (read?.dataUrl) return decodeDataUrl(read.dataUrl, read.alt || alt);
          if (read?.poster && isWebUrl(read.poster)) {
            return fetchViaBrowser({ url: read.poster, pageUrl, kind: 'img', alt: read.alt || alt, ses: guest.session, userAgent, isLocalName, isPrivateIp });
          }
          throw new Error(kind === 'video' ? 'This video stream cannot be pinned directly.' : 'This image cannot be pinned from here.');
        }

        if (!isWebUrl(src)) throw new Error('Only web images can be pinned.');
        try {
          return await fetchViaBrowser({ url: src, pageUrl, kind, alt, ses: guest.session, userAgent, isLocalName, isPrivateIp });
        } catch (err) {
          // If the network fetch was refused (e.g. expired signed URL), try reading pixels directly from the loaded element.
          if (err?.message === PRIVATE) throw err;
          if (targetId) {
            const cap = await call(guest, `captureElement(${JSON.stringify(targetId)})`).catch(() => null);
            if (cap?.dataUrl) return decodeDataUrl(cap.dataUrl, cap.alt || alt);
            if (kind === 'video' && cap?.poster && isWebUrl(cap.poster)) {
              return fetchViaBrowser({ url: cap.poster, pageUrl, kind: 'img', alt: cap.alt || alt, ses: guest.session, userAgent, isLocalName, isPrivateIp });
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
    guest.on('destroyed', () => {
      pumps.delete(id);
      activeTabs.delete(id);
    });
  };

  /**
   * Right-click menu entry for an image or video in a browser tab (including overlay-covered/CSS
   * images), or null when not media or when pinning is paused (e.g. Comment mode).
   */
  const contextMenuItem = async (win, guest, params) => {
    if (!activeTabs.has(guest.id)) return null;
    const nativeMedia = (params.mediaType === 'image' || params.mediaType === 'video') && Boolean(params.srcURL);
    // Always capture the in-page target immediately on right-click (before the menu can sit open > 5s).
    const hit = await Promise.race([
      call(guest, 'lastContext()').catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), 150)),
    ]);
    const src = nativeMedia ? (params.srcURL.startsWith('data:') && hit?.id ? 'data:' : params.srcURL) : hit?.src || '';
    if (!src) return null;
    if (src.startsWith('data:') && src !== 'data:' && src.length > Math.ceil(MAX_PIN_MEDIA * 1.4) + 2048) return null;
    const isVideo = nativeMedia ? params.mediaType === 'video' : hit?.kind === 'video';
    const z = typeof guest.getZoomFactor === 'function' ? guest.getZoomFactor() : 1;
    const snap = {
      id: hit?.id || '',
      kind: isVideo ? 'video' : 'img',
      src,
      alt: hit?.alt || '',
      pageUrl: params.pageURL || guest.getURL(),
      pageTitle: guest.getTitle() || '',
      point: hit ? { x: hit.x * z, y: hit.y * z } : null,
      windowPoint: { x: params.x, y: params.y },
    };
    return {
      label: isVideo ? 'Pin Video to Board…' : 'Pin Image to Board…',
      click: () => {
        if (win.isDestroyed() || guest.isDestroyed()) return;
        win.webContents.send('crew:page-pins-event', guest.id, [{ type: 'context', ...snap }]);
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
    decodePercentBytes,
    makePublicLookup,
    isSameOrigin,
    refererFor,
    cookieHeaderFor,
    fetchViaBrowser,
    cleanName,
  },
};
