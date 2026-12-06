// Comments on a web page in the browser tab, like a designer's pins in Figma.
//
// The page gets a small script in an isolated world: the page's own scripts cannot see it, call it
// or fake what it reports. It outlines what is under the pointer, takes a click (or a dragged
// area) as a pick and keeps the numbered pins on their spot while the page scrolls or zooms. It
// blocks the page's own clicks only while commenting is on; scrolling and zooming still reach it.
//
// The renderer drives it over `crew:page-notes` (start, stop, pins, reveal, capture, clear) and
// hears picks and keys on `crew:page-notes-event`. The notes themselves (text, crops) live in the
// renderer; the page only knows pin numbers.

const WORLD = 1077;

/** Runs in the page (isolated world). Defines `__crewNotes` once per document. */
const PAGE_SCRIPT = String.raw`(() => {
if (globalThis.__crewNotes) return true;
const BLUE = '#005bd3';
const topWin = window;
let on = false;
let hoverEl = null;
let alt = false;
let drag = null; // { x, y, doc, el } in top-viewport px while the mouse is down
let pins = []; // { id, n, selected, draft }
const anchors = new Map(); // id -> { el, fx, fy, fw, fh, area }
const queue = [];
let waiter = null;
let hidden = false;
let nextId = 1;
// Ids differ per document: a new page starts again, and its picks must not look like old ones.
const docTag = Math.random().toString(36).slice(2, 8);

function emit(ev) {
  queue.push(ev);
  if (waiter) { const w = waiter; waiter = null; w(queue.splice(0)); }
}

// ----- geometry: an element's box in the top page's viewport, through same-origin iframes and zoom
function topRect(el) {
  let r = el.getBoundingClientRect();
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
  // A mouse event's client point, in the top page's viewport.
  if (doc === document) return { x: ev.clientX, y: ev.clientY };
  const fe = doc.defaultView.frameElement;
  const inner = topRect(fe);
  const sx = fe.offsetWidth ? inner.w / fe.offsetWidth : 1;
  const sy = fe.offsetHeight ? inner.h / fe.offsetHeight : 1;
  return { x: inner.x + (fe.clientLeft + ev.clientX) * sx, y: inner.y + (fe.clientTop + ev.clientY) * sy };
}

// ----- naming: what the thing is, and the frame (artboard, section) it sits in
const clip = (s, n) => { s = (s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
function kindOf(el) {
  const t = el.tagName.toLowerCase();
  if (t === 'img' || t === 'picture' || t === 'svg' || t === 'video' || t === 'canvas') return 'Image';
  if (/^h[1-6]$/.test(t)) return 'Heading';
  if (t === 'a') return 'Link';
  if (t === 'button' || el.getAttribute('role') === 'button') return 'Button';
  if (t === 'input' || t === 'textarea' || t === 'select') return 'Field';
  if (t === 'iframe') return 'Frame';
  const bg = el.ownerDocument.defaultView.getComputedStyle(el).backgroundImage;
  if (bg && bg !== 'none' && /url\(/.test(bg)) return 'Image';
  if (el.children.length === 0 && (el.textContent || '').trim()) return 'Text';
  if (/^(p|li|span|em|strong|small|label|figcaption|blockquote)$/.test(t)) return 'Text';
  return 'Block';
}
function nameOf(el) {
  const own = el.getAttribute('alt') || el.getAttribute('aria-label') || el.getAttribute('title');
  if (own) return clip(own, 40);
  if (el.tagName === 'IMG') return clip((el.currentSrc || el.src || '').split('/').pop().split('?')[0], 40);
  return clip(el.innerText || el.textContent, 40);
}
function contextOf(el) {
  let node = el;
  while (node) {
    for (let n = node; n && n.nodeType === 1; n = n.parentElement) {
      const v = n.getAttribute('data-frame') || n.getAttribute('data-crew-frame');
      if (v) return clip(v, 70);
      if (n.tagName === 'FIGURE') {
        const cap = n.querySelector(':scope > figcaption');
        // The caption's own words, without the buttons or icons that often sit in it.
        const own = cap ? [...cap.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent).join(' ') : '';
        const words = (own.trim() ? own : cap ? cap.innerText : '').replace(/[^\p{L}\p{N}\p{P}\s]/gu, ' ');
        if (words.trim()) return clip(words, 70);
      }
      if (n !== el && /^(SECTION|ARTICLE|FIGURE|MAIN|ASIDE)$/.test(n.tagName) && n.getAttribute('aria-label')) return clip(n.getAttribute('aria-label'), 70);
    }
    const fe = node.ownerDocument.defaultView.frameElement;
    if (!fe) break;
    if (fe.getAttribute('data-frame')) return clip(fe.getAttribute('data-frame'), 70);
    const parentFig = fe.closest('figure');
    if (!parentFig && fe.title) return clip(fe.title, 70);
    node = fe;
  }
  return '';
}
function selectorOf(el) {
  const parts = [];
  for (let n = el; n && n.nodeType === 1 && parts.length < 5; n = n.parentElement) {
    if (n.id && /^[a-zA-Z][\w-]*$/.test(n.id)) { parts.unshift('#' + n.id); break; }
    let s = n.tagName.toLowerCase();
    const cls = [...n.classList].filter((c) => /^[a-zA-Z][\w-]{1,30}$/.test(c) && !/^(is|has)-/.test(c)).slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    const p = n.parentElement;
    if (p) {
      const same = [...p.children].filter((c) => c.tagName === n.tagName);
      if (same.length > 1) s += ':nth-of-type(' + (same.indexOf(n) + 1) + ')';
    }
    parts.unshift(s);
    if (n.tagName === 'BODY') break;
  }
  let sel = parts.join(' > ');
  const fe = el.ownerDocument.defaultView.frameElement;
  if (fe) sel = selectorOf(fe) + ' >>> ' + sel;
  return sel;
}
function describe(el) {
  const kind = kindOf(el);
  const name = nameOf(el);
  return { kind, name, label: name ? kind + ' “' + name + '”' : kind, context: contextOf(el), selector: selectorOf(el), text: clip(el.innerText || el.getAttribute('alt') || '', 240) };
}

// ----- the layer: a closed shadow root over the page, never in the page's way
const host = document.createElement('div');
host.setAttribute('style', 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;');
const root = host.attachShadow({ mode: 'closed' });
root.innerHTML = '<style>' +
  ':host{all:initial}' +
  '.hov{position:fixed;border:1.5px solid ' + BLUE + ';background:rgba(0,91,211,.06);border-radius:3px;pointer-events:none;display:none;box-sizing:border-box}' +
  '.tag{position:fixed;background:' + BLUE + ';color:#fff;font:500 11px/16px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;padding:2px 7px;border-radius:5px;white-space:nowrap;pointer-events:none;display:none;max-width:420px;overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 8px rgba(0,0,0,.18)}' +
  '.tag b{font-weight:600;opacity:.8;margin-right:6px}' +
  '.area{position:fixed;border:1.5px dashed ' + BLUE + ';background:rgba(0,91,211,.06);border-radius:3px;pointer-events:none;box-sizing:border-box}' +
  '.pin{position:fixed;width:24px;height:24px;margin:-24px 0 0 0;border-radius:12px 12px 12px 3px;background:#1f1f1f;color:#fff;font:600 11.5px/24px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;text-align:center;box-shadow:0 0 0 2px #fff,0 3px 10px rgba(0,0,0,.28);cursor:pointer;pointer-events:auto;transition:transform .12s ease-out;user-select:none}' +
  '.pin:hover{transform:scale(1.08)}' +
  '.pin.sel{background:' + BLUE + '}' +
  '.pin.draft{background:' + BLUE + '}' +
  '.box{position:fixed;border:1.5px dashed rgba(31,31,31,.55);border-radius:3px;pointer-events:none;box-sizing:border-box}' +
  '.box.sel{border-color:' + BLUE + ';border-style:solid}' +
  '</style><div class="hov"></div><div class="tag"></div><div class="area" hidden></div><div class="pins"></div>';
const hov = root.querySelector('.hov');
const tag = root.querySelector('.tag');
const areaBox = root.querySelector('.area');
const pinLayer = root.querySelector('.pins');
const mount = () => { if (!host.isConnected) document.documentElement.appendChild(host); };

// ----- hooking documents: the top one and every same-origin iframe, now and later
const hooked = new WeakSet();

function hook(doc) {
  if (!doc || hooked.has(doc)) return;
  hooked.add(doc);
  const win = doc.defaultView;
  const opts = { capture: true };
  win.addEventListener('mousemove', (e) => onMove(doc, e), opts);
  win.addEventListener('mousedown', (e) => onDown(doc, e), opts);
  win.addEventListener('mouseup', (e) => onUp(doc, e), opts);
  for (const type of ['click', 'dblclick', 'auxclick', 'contextmenu', 'submit']) {
    win.addEventListener(type, (e) => { if (on && !fromPin(e)) { e.preventDefault(); e.stopImmediatePropagation(); } }, opts);
  }
  // Pointer presses stay away from the page too, but are not cancelled: that would also cancel
  // the mousedown and mouseup a pick is made of.
  for (const type of ['pointerdown', 'pointerup']) {
    win.addEventListener(type, (e) => { if (on && !fromPin(e)) e.stopImmediatePropagation(); }, opts);
  }
  win.addEventListener('keydown', onKey, opts);
  win.addEventListener('keyup', (e) => { if (e.isTrusted && e.key === 'Alt') { alt = false; refreshHover(); } }, opts);
  for (const type of ['scroll', 'resize', 'load', 'transitionend', 'animationend']) win.addEventListener(type, scheduleDraw, opts);
  new ResizeObserver(scheduleDraw).observe(doc.documentElement);
  const scan = () => { for (const f of doc.querySelectorAll('iframe')) watchFrame(f); };
  scan();
  new MutationObserver((records) => {
    scheduleDraw();
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'IFRAME') watchFrame(n);
        else if (n.querySelectorAll) { for (const f of n.querySelectorAll('iframe')) watchFrame(f); }
      }
    }
  }).observe(doc.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  if (on) addCursor(doc);
}
function watchFrame(f) {
  if (f.__crewWatched) return;
  f.__crewWatched = true;
  const tryHook = () => { try { if (f.contentDocument && f.contentDocument.documentElement) hook(f.contentDocument); } catch {} };
  f.addEventListener('load', tryHook);
  tryHook();
}
function addCursor(doc) {
  try {
    let st = doc.getElementById('__crew-notes-cursor');
    if (!st) { st = doc.createElement('style'); st.id = '__crew-notes-cursor'; (doc.head || doc.documentElement).appendChild(st); }
    st.textContent = '*,*::before,*::after{cursor:crosshair!important;user-select:none!important}';
  } catch {}
}
function eachDoc(fn, doc = document) {
  fn(doc);
  for (const f of doc.querySelectorAll('iframe')) { try { if (f.contentDocument) eachDoc(fn, f.contentDocument); } catch {} }
}
// From outside the closed layer, a press on a pin targets the layer's host.
function fromPin(e) { return e.target === host; }

// ----- pointer
function targetAt(doc, e) {
  let el = e.target;
  if (!el || el.nodeType !== 1 || el === host) return null;
  if (el === doc.documentElement || el === doc.body) return null;
  if (alt && el.parentElement && el.parentElement !== doc.body) el = el.parentElement;
  return el;
}
// Only the person's own input counts: the page could dispatch made-up events on the shared DOM.
function onMove(doc, e) {
  if (!on || hidden || !e.isTrusted) return;
  alt = e.altKey;
  if (drag) {
    const p = pointIn(doc, e);
    const x = Math.min(drag.x, p.x), y = Math.min(drag.y, p.y), w = Math.abs(p.x - drag.x), h = Math.abs(p.y - drag.y);
    if (w > 6 || h > 6) {
      drag.moved = true;
      areaBox.hidden = false;
      Object.assign(areaBox.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
      hov.style.display = tag.style.display = 'none';
    }
    return;
  }
  if (fromPin(e)) { hov.style.display = tag.style.display = 'none'; hoverEl = null; return; }
  hoverEl = targetAt(doc, e);
  scheduleDraw();
}
let lastHoverEl = null;
let lastHoverAlt = false;
let lastHoverDesc = null;
function refreshHover() {
  if (!on || !hoverEl || hidden || !hoverEl.isConnected) { hov.style.display = tag.style.display = 'none'; lastHoverEl = null; return; }
  let el = hoverEl;
  if (alt && el.parentElement && el.parentElement !== el.ownerDocument.body) el = el.parentElement;
  const b = topRect(el);
  Object.assign(hov.style, { display: 'block', left: b.x - 2 + 'px', top: b.y - 2 + 'px', width: b.w + 4 + 'px', height: b.h + 4 + 'px' });
  if (el !== lastHoverEl || alt !== lastHoverAlt || !lastHoverDesc) {
    lastHoverEl = el;
    lastHoverAlt = alt;
    lastHoverDesc = describe(el);
    tag.innerHTML = '';
    if (lastHoverDesc.context) { const c = document.createElement('b'); c.textContent = lastHoverDesc.context; tag.appendChild(c); }
    tag.appendChild(document.createTextNode(lastHoverDesc.label));
  }
  tag.style.display = 'block';
  const ty = b.y - 24 < 4 ? b.y + b.h + 6 : b.y - 24;
  tag.style.left = Math.max(4, Math.min(b.x - 2, innerWidth - 430)) + 'px';
  tag.style.top = ty + 'px';
}
function onDown(doc, e) {
  if (!on || !e.isTrusted || e.button !== 0 || fromPin(e)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const p = pointIn(doc, e);
  drag = { x: p.x, y: p.y, doc, el: targetAt(doc, e), moved: false };
}
function onUp(doc, e) {
  if (!on || !drag || !e.isTrusted || e.button !== 0) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const d = drag;
  drag = null;
  areaBox.hidden = true;
  const p = pointIn(doc, e);
  if (d.moved) {
    const x = Math.min(d.x, p.x), y = Math.min(d.y, p.y), w = Math.abs(p.x - d.x), h = Math.abs(p.y - d.y);
    // The area hangs on what is under its middle, so it moves with the page.
    let el = elementAtTop(x + w / 2, y + h / 2) || d.el;
    if (!el) return;
    const b = topRect(el);
    const id = 'n' + docTag + '-' + nextId++;
    anchors.set(id, { el, fx: (x - b.x) / (b.w || 1), fy: (y - b.y) / (b.h || 1), fw: w / (b.w || 1), fh: h / (b.h || 1), area: true });
    const desc = describe(el);
    hoverEl = null;
    emit({ type: 'pick', id, doc: docTag, url: location.href, area: true, rect: { x, y, width: w, height: h }, ...desc, kind: 'Area', label: 'Area' });
    return;
  }
  let el = d.el;
  if (!el) return;
  if (alt && el.parentElement && el.parentElement !== el.ownerDocument.body) el = el.parentElement;
  const b = topRect(el);
  const id = 'n' + docTag + '-' + nextId++;
  anchors.set(id, { el, fx: (p.x - b.x) / (b.w || 1), fy: (p.y - b.y) / (b.h || 1), area: false });
  hov.style.display = tag.style.display = 'none';
  hoverEl = null;
  emit({ type: 'pick', id, doc: docTag, url: location.href, area: false, point: { x: p.x, y: p.y }, rect: { x: b.x, y: b.y, width: b.w, height: b.h }, ...describe(el) });
}
function elementAtTop(x, y) {
  let doc = document, el = doc.elementFromPoint(x, y);
  while (el && el.tagName === 'IFRAME') {
    let inner;
    try { inner = el.contentDocument; } catch {}
    if (!inner) break;
    const b = topRect(el);
    const sx = el.offsetWidth ? b.w / el.offsetWidth : 1;
    const sy = el.offsetHeight ? b.h / el.offsetHeight : 1;
    const ix = (x - b.x) / sx - el.clientLeft, iy = (y - b.y) / sy - el.clientTop;
    const next = inner.elementFromPoint(ix, iy);
    if (!next || next === inner.documentElement || next === inner.body) break;
    el = next;
  }
  return el === document.documentElement || el === document.body ? null : el;
}

// ----- keys while commenting (when the page has focus)
function editable(t) { return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)); }
// Typing in a field, also inside a web component. A focused component whose inside is closed to
// us may hold a field: its keys are left alone too.
function typing(e) {
  const t = (e.composedPath && e.composedPath()[0]) || e.target;
  if (editable(t)) return true;
  return !!(t && t.tagName && t.tagName.includes('-') && !t.shadowRoot && t.ownerDocument.activeElement === t);
}
function onKey(e) {
  if (!e.isTrusted) return;
  if (e.key === 'Alt') { alt = true; refreshHover(); }
  if (!on) return;
  const k = e.key;
  // Esc stops commenting also from a field in the page; the other keys are text there.
  if (k === 'Escape') emit({ type: 'exit' });
  // The real target, also inside a web component (the event is retargeted to its host).
  else if (typing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
  else if (k === '[' || k === ']') emit({ type: 'step', dir: k === ']' ? 1 : -1 });
  else if ((k === 'Backspace' || k === 'Delete') && pins.some((p) => p.selected)) emit({ type: 'delete' });
  else if (k.toLowerCase() === 'c') emit({ type: 'exit' });
  else return;
  e.preventDefault();
  e.stopImmediatePropagation();
}

// ----- pins, drawn every frame so they ride along with scrolling, zooming and panning
const pinEls = new Map();
function drawPins() {
  if (hidden) { pinLayer.style.display = 'none'; return; }
  pinLayer.style.display = on ? '' : 'none';
  for (const p of pins) {
    const a = anchors.get(p.id);
    let el = pinEls.get(p.id);
    if (!a || !a.el.isConnected) { if (el) { el.pin.remove(); el.box && el.box.remove(); pinEls.delete(p.id); } continue; }
    if (!el) {
      const pin = document.createElement('div');
      pin.className = 'pin';
      pin.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      pin.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); emit({ type: 'open', id: p.id }); });
      pinLayer.appendChild(pin);
      let box = null;
      if (a.area) { box = document.createElement('div'); box.className = 'box'; pinLayer.insertBefore(box, pin); }
      el = { pin, box };
      pinEls.set(p.id, el);
    }
    const b = topRect(a.el);
    const x = b.x + a.fx * b.w, y = b.y + a.fy * b.h;
    el.pin.textContent = String(p.n);
    el.pin.className = 'pin' + (p.selected ? ' sel' : '') + (p.draft ? ' draft' : '');
    if (a.area) {
      const w = a.fw * b.w, h = a.fh * b.h;
      Object.assign(el.box.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
      el.box.className = 'box' + (p.selected || p.draft ? ' sel' : '');
      el.pin.style.left = x + w - 4 + 'px';
      el.pin.style.top = y + 4 + 'px';
    } else {
      el.pin.style.left = x + 'px';
      el.pin.style.top = y + 'px';
    }
  }
  for (const [id, el] of pinEls) if (!pins.some((p) => p.id === id)) { el.pin.remove(); el.box && el.box.remove(); pinEls.delete(id); }
}
let rafId = 0;
function scheduleDraw() {
  if (rafId || hidden || (!on && !pins.length)) return;
  rafId = requestAnimationFrame(loop);
}
function stopLoop() {
  if (!rafId) return;
  cancelAnimationFrame(rafId);
  rafId = 0;
}
function loop() {
  rafId = 0;
  if (hidden || (!on && !pins.length)) return;
  if (pins.length || pinEls.size) drawPins();
  if (on && hoverEl && !drag) refreshHover();
}

const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
globalThis.__crewNotes = {
  start() { on = true; mount(); eachDoc(hook); eachDoc(addCursor); drawPins(); scheduleDraw(); return true; },
  stop() {
    on = false; drag = null; hoverEl = null; lastHoverEl = null; areaBox.hidden = true;
    hov.style.display = tag.style.display = 'none';
    eachDoc((d) => { const st = d.getElementById('__crew-notes-cursor'); if (st) st.remove(); });
    drawPins();
    if (!pins.length) stopLoop();
    return true;
  },
  pins(list) {
    pins = list;
    for (const id of [...anchors.keys()]) if (!list.some((p) => p.id === id)) anchors.delete(id);
    drawPins();
    if (on || pins.length) scheduleDraw();
    else stopLoop();
    return true;
  },
  rect(id) {
    const a = anchors.get(id);
    if (!a || !a.el.isConnected) return null;
    const b = topRect(a.el);
    if (a.area) return { x: b.x + a.fx * b.w, y: b.y + a.fy * b.h, width: a.fw * b.w, height: a.fh * b.h };
    return { x: b.x, y: b.y, width: b.w, height: b.h, px: b.x + a.fx * b.w, py: b.y + a.fy * b.h };
  },
  reveal(id) {
    const a = anchors.get(id);
    if (!a || !a.el.isConnected) return false;
    const b = topRect(a.el);
    if (b.y < 0 || b.x < 0 || b.y + b.h > innerHeight || b.x + b.w > innerWidth) a.el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
    return true;
  },
  // The document and address: a crop is only kept from the page (and route) the spot was picked on.
  async hide() { hidden = true; stopLoop(); hov.style.display = tag.style.display = 'none'; drawPins(); await frames(); return { w: innerWidth, h: innerHeight, doc: docTag + ' ' + location.href }; },
  show() { hidden = false; drawPins(); scheduleDraw(); return docTag + ' ' + location.href; },
  // One poll at a time: a newer one (or stop) releases the older with nothing.
  next() { if (queue.length) return Promise.resolve(queue.splice(0)); if (waiter) waiter([]); return new Promise((r) => { waiter = r; }); },
  release() { if (waiter) { const w = waiter; waiter = null; w([]); } return true; },
};
mount();
hook(document);
return true;
})()`;

/**
 * Wires `crew:page-notes` for one window. `webContents` is Electron's module, to find a tab by id.
 * A tab is only reachable from the window that holds it.
 */
function setupPageNotes({ ipcMain, webContents }) {
  /** guest id -> a counter: a newer pump makes an older one stop. */
  const pumps = new Map();
  /** Tabs with notes to send: only there does ⌘⇧↵ in the page belong to Crew. */
  const sendable = new Set();

  const run = (guest, code) => guest.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]);
  const ensure = async (guest) => {
    const ready = await run(guest, 'typeof globalThis.__crewNotes === "object"');
    if (!ready) await run(guest, PAGE_SCRIPT);
  };
  const call = async (guest, expr) => {
    await ensure(guest);
    return run(guest, `globalThis.__crewNotes.${expr}`);
  };
  /** Runs `expr` only if `__crewNotes` is already injected (avoids injecting on idle tabs). */
  const callIfReady = (guest, expr) =>
    run(guest, `typeof globalThis.__crewNotes === "object" ? globalThis.__crewNotes.${expr} : true`);

  // Hands the page's events to the window as they come (a long poll on `next()`).
  // A newer `next()` releases the older one in the page, so at most one poll waits per tab.
  const pump = (guest, host) => {
    const id = guest.id;
    const gen = (pumps.get(id) ?? 0) + 1;
    pumps.set(id, gen);
    (async () => {
      while (pumps.get(id) === gen && !guest.isDestroyed() && !host.isDestroyed()) {
        let events;
        try {
          events = await run(guest, 'typeof globalThis.__crewNotes === "object" ? globalThis.__crewNotes.next() : null');
          if (events === null) return;
        } catch {
          return;
        }
        if (pumps.get(id) !== gen || host.isDestroyed()) return;
        if (Array.isArray(events) && events.length) host.send('crew:page-notes-event', id, events);
      }
    })();
  };

  ipcMain.handle('crew:page-notes', async (event, id, cmd, arg) => {
    const guest = webContents.fromId(Number(id));
    if (!guest || guest.isDestroyed() || guest.hostWebContents !== event.sender) throw new Error('No such tab');
    const json = JSON.stringify(arg ?? null);
    switch (cmd) {
      case 'start':
        await call(guest, 'start()');
        pump(guest, event.sender);
        return true;
      case 'stop':
        // The pump ends (a newer generation), and its waiting poll is released with nothing.
        pumps.set(guest.id, (pumps.get(guest.id) ?? 0) + 1);
        return run(guest, 'if (globalThis.__crewNotes) { globalThis.__crewNotes.stop(); globalThis.__crewNotes.release(); }');
      case 'keys':
        if (arg?.send) sendable.add(guest.id);
        else sendable.delete(guest.id);
        return true;
      case 'pins':
        if (!Array.isArray(arg) || !arg.length) return callIfReady(guest, 'pins([])');
        return call(guest, `pins(${json})`);
      case 'rect':
        return call(guest, `rect(${json})`);
      case 'reveal':
        return call(guest, `reveal(${json})`);
      case 'capture': {
        // A crop of the page around a note, without the outline and pins.
        const view = await call(guest, 'hide()');
        // Only a crop of the page the spot was picked on.
        const want = arg?.doc ? `${arg.doc} ${arg.url ?? ''}` : null;
        if (want && view.doc !== want) {
          await call(guest, 'show()').catch(() => undefined);
          return null;
        }
        let same = true;
        try {
          const pad = arg?.pad ?? 0;
          const x = Math.max(0, Math.floor(arg.x - pad));
          const y = Math.max(0, Math.floor(arg.y - pad));
          const width = Math.min(view.w - x, Math.ceil(arg.width + pad * 2));
          const height = Math.min(view.h - y, Math.ceil(arg.height + pad * 2));
          if (width < 4 || height < 4) return null;
          const img = await guest.capturePage({ x, y, width, height });
          // A new page came in while capturing: these pixels may be the new one's.
          same = !want || (await call(guest, 'show()').catch(() => null)) === want;
          if (!same || img.isEmpty()) return null;
          // Small enough to send along: at most 1200 px wide.
          const size = img.getSize();
          const out = size.width > 1200 ? img.resize({ width: 1200, quality: 'good' }) : img;
          return out.toDataURL();
        } finally {
          await call(guest, 'show()').catch(() => undefined);
        }
      }
      default:
        throw new Error(`Unknown command ${cmd}`);
    }
  });

  /** Keys that work while the page has focus: ⌘⇧C comments, ⌘⇧↵ sends the notes. */
  const watchKeys = (guest, host) => {
    // Read now: once the tab is destroyed, its id can no longer be read.
    const id = guest.id;
    guest.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown' || !input.meta || !input.shift || input.alt || input.control) return;
      // By physical key, so ⌘⇧C also works on a non-Latin layout. Held down, it toggles once.
      const key = input.key.toLowerCase();
      const isC = input.code === 'KeyC' || key === 'c';
      const type = isC ? (input.isAutoRepeat ? null : 'toggle') : key === 'enter' && sendable.has(id) ? 'send' : null;
      if (isC && input.isAutoRepeat) e.preventDefault();
      if (!type) return;
      e.preventDefault();
      if (!host.isDestroyed()) host.send('crew:page-notes-event', id, [{ type }]);
    });
    // A new page: its layer is gone, and the pump with it.
    // Generations only count up: an old pump never matches a new one.
    guest.on('did-navigate', () => pumps.set(id, (pumps.get(id) ?? 0) + 1));
    guest.on('destroyed', () => {
      pumps.delete(id);
      sendable.delete(id);
    });
  };

  return { watchKeys };
}

module.exports = { setupPageNotes };
