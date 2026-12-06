// The artboard's arithmetic, kept apart from React and the DOM so it can be tested on its own:
// where frames go when tidied, the view (pan and zoom), snapping while dragging, what a marquee
// catches, the owner's undo history, and turning resolved file addresses back into the names
// frames store. Frames are placed freely; rows only come back with Tidy up.

import type { DesignFrame, DesignKit, DesignKitChoice, DesignKitGrid } from '@crew/protocol';
import { CREW_BODY_ATTRS, DESIGN_LIMITS, designGridAt, designFrameDocument, designOutsideImages, designRefs, mapHtmlUrls, resolveOutsideImages, splitLeadingStyles, withoutNestedPages, wrapCrewBody } from '@crew/protocol';

export const FRAME_GAP = 96;
export const ROW_GAP = 600;
export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 4;
export const ZOOM_STEP = 1.25;

export interface View {
  x: number;
  y: number;
  zoom: number;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Placed = Pick<DesignFrame, 'key' | 'x' | 'y' | 'width' | 'height'>;

/** The smallest box around every frame (or the ones given). */
export function boundsOf(frames: readonly Box[]): Box {
  if (!frames.length) return { x: 0, y: 0, width: 0, height: 0 };
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const f of frames) {
    left = Math.min(left, f.x);
    top = Math.min(top, f.y);
    right = Math.max(right, f.x + f.width);
    bottom = Math.max(bottom, f.y + f.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Tidy up: frames back in rows by their `row`, FRAME_GAP apart inside a row and ROW_GAP between rows.
 * Rows keep the order of their first frame (in the design's order); inside a row frames keep the
 * order they have on the artboard from left to right, so a tidy respects what the owner arranged.
 * Starts where the frames' top-left corner is now, so the view does not jump.
 */
export function tidyLayout(frames: readonly (Placed & Pick<DesignFrame, 'row'>)[]): Map<string, { x: number; y: number }> {
  const rows = new Map<string, (Placed & Pick<DesignFrame, 'row'>)[]>();
  for (const f of frames) rows.set(f.row, [...(rows.get(f.row) ?? []), f]);
  const origin = boundsOf(frames);
  const out = new Map<string, { x: number; y: number }>();
  let y = origin.y;
  for (const row of rows.values()) {
    const ordered = [...row].sort((a, b) => a.x - b.x || a.y - b.y);
    let x = origin.x;
    for (const f of ordered) {
      out.set(f.key, { x, y });
      x += f.width + FRAME_GAP;
    }
    y += Math.max(...row.map((f) => f.height)) + ROW_GAP;
  }
  return out;
}

/** A place on the artboard as the conductor takes it: whole, and at most DESIGN_LIMITS.coord from the origin. */
export function clampCoord(value: number): number {
  return Math.max(-DESIGN_LIMITS.coord, Math.min(DESIGN_LIMITS.coord, Math.round(value)));
}

export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/**
 * Where each design was left on screen (pan and zoom), kept on this device: a design reopens where
 * it was left, also after the app quit. Saved a moment after the last move, over what is stored now
 * (another window of the app may have saved its own), and only the most recent designs are kept.
 */
export class DesignViews {
  private readonly views = new Map<string, View>();
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  private readonly key: string;
  private readonly max: number;
  private pending = new Map<string, View>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(storage: Pick<Storage, 'getItem' | 'setItem'> | null, key = 'crew.design.views', max = 100) {
    this.storage = storage;
    this.key = key;
    this.max = max;
    for (const [id, v] of Object.entries(this.read())) this.views.set(id, v);
  }

  private read(): Record<string, View> {
    try {
      const raw = JSON.parse(this.storage?.getItem(this.key) ?? '{}') as unknown;
      if (!raw || typeof raw !== 'object') return {};
      const ok = (v: unknown): v is View =>
        !!v && typeof v === 'object' && ['x', 'y', 'zoom'].every((k) => Number.isFinite((v as Record<string, unknown>)[k])) && (v as View).zoom > 0;
      return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, View] => ok(e[1])).map(([id, v]) => [id, { x: v.x, y: v.y, zoom: clampZoom(v.zoom) }]));
    } catch {
      return {};
    }
  }

  get(id: string): View | undefined {
    return this.views.get(id);
  }

  has(id: string): boolean {
    return this.views.has(id);
  }

  set(id: string, view: View): void {
    this.views.delete(id);
    this.views.set(id, view);
    this.pending.set(id, view);
    if (this.timer === null) this.timer = setTimeout(() => this.flush(), 400);
  }

  /** Writes what changed now (also when the window closes). */
  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.size || !this.storage) return;
    const stored = this.read();
    for (const [id, v] of this.pending) {
      delete stored[id];
      stored[id] = v;
    }
    this.pending.clear();
    const ids = Object.keys(stored);
    for (const id of ids.slice(0, Math.max(0, ids.length - this.max))) delete stored[id];
    try {
      this.storage.setItem(this.key, JSON.stringify(stored));
    } catch {
      /* storage unavailable: the views last for this session */
    }
  }
}

/**
 * Where the artboard's shortcuts apply: the design's pane (not the chat beside it), or nowhere in
 * particular (the page itself) when the owner's last press (`pressed`) was on the design too (or a
 * toast), or there was none. Never a sidebar row, a menu, a popover or the chat's composer, nor the page after a
 * click on the chat's messages or the sidebar's empty space (which leaves the focus on the page):
 * Backspace there must not delete a frame.
 */
export function isArtboardKeyTarget(target: EventTarget | null, doc: Pick<Document, 'body' | 'documentElement'>, pressed: Element | null = null): boolean {
  const el = target as Element | null;
  const onDesign = (e: Element) => Boolean(e.closest?.('.pane-design')) && !e.closest?.('.pane-chat-beside');
  // A toast (its Undo) belongs to whatever it is about: it does not take the keys away.
  if (!el || el === doc.body || el === doc.documentElement) return !pressed || !pressed.isConnected || onDesign(pressed) || Boolean(pressed.closest?.('.cr-toast'));
  return onDesign(el);
}

/** Fits a box into the viewport, never past 100% so small frames stay sharp. */
export function fitView(box: Box, viewport: { width: number; height: number }, padding = { x: 64, top: 72, bottom: 48 }): View {
  if (!box.width || !box.height) return { x: padding.x, y: padding.top, zoom: 1 };
  const zoom = clampZoom(Math.min((viewport.width - padding.x * 2) / box.width, (viewport.height - padding.top - padding.bottom) / box.height, 1));
  return {
    zoom,
    x: (viewport.width - box.width * zoom) / 2 - box.x * zoom,
    y: padding.top + (viewport.height - padding.top - padding.bottom - box.height * zoom) / 2 - box.y * zoom,
  };
}

/** Zooms around a screen point so what is under the pointer stays put. */
export function zoomAt(view: View, zoom: number, point: { x: number; y: number }): View {
  const next = clampZoom(zoom);
  const scale = next / view.zoom;
  return { zoom: next, x: point.x - (point.x - view.x) * scale, y: point.y - (point.y - view.y) * scale };
}

/** A point on screen (relative to the viewport) on the artboard. */
export function toWorld(view: View, point: { x: number; y: number }): { x: number; y: number } {
  return { x: (point.x - view.x) / view.zoom, y: (point.y - view.y) / view.zoom };
}

/** Is a box on screen, or within `margin` screen pixels of it? */
export function isNearView(box: Box, view: View, viewport: { width: number; height: number }, margin = 400): boolean {
  const left = box.x * view.zoom + view.x;
  const top = box.y * view.zoom + view.y;
  return left < viewport.width + margin && top < viewport.height + margin && left + box.width * view.zoom > -margin && top + box.height * view.zoom > -margin;
}

/** The frames a marquee touches (any overlap counts, as in Figma). */
export function marqueeHits(rect: Box, frames: readonly Placed[]): string[] {
  const r = normalizeBox(rect);
  return frames
    .filter((f) => f.x < r.x + r.width && f.x + f.width > r.x && f.y < r.y + r.height && f.y + f.height > r.y)
    .map((f) => f.key);
}

/** A box dragged in any direction, with a positive width and height. */
export function normalizeBox(b: Box): Box {
  return {
    x: Math.min(b.x, b.x + b.width),
    y: Math.min(b.y, b.y + b.height),
    width: Math.abs(b.width),
    height: Math.abs(b.height),
  };
}

/** The topmost frame under a point on the artboard (later frames draw over earlier ones). */
export function frameAt(point: { x: number; y: number }, frames: readonly Placed[]): string | null {
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    const f = frames[i]!;
    if (point.x >= f.x && point.x <= f.x + f.width && point.y >= f.y && point.y <= f.y + f.height) return f.key;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Snapping while dragging

/** A line drawn while snapped: along x (a vertical line at `at`) or y, from `from` to `to`. */
export interface Guide {
  axis: 'x' | 'y';
  at: number;
  from: number;
  to: number;
}

/** Screen pixels within which an edge or centre snaps. */
export const SNAP_PX = 6;

/**
 * Where a dragged box lands when its edges or centre are close to another frame's: the move
 * (dx, dy) corrected by at most `threshold` (artboard pixels) per axis, and the guides to draw.
 */
export function snapMove(moving: Box, dx: number, dy: number, others: readonly Box[], threshold: number): { dx: number; dy: number; guides: Guide[] } {
  const box = { ...moving, x: moving.x + dx, y: moving.y + dy };
  const lines = (b: Box, axis: 'x' | 'y') =>
    axis === 'x' ? [b.x, b.x + b.width / 2, b.x + b.width] : [b.y, b.y + b.height / 2, b.y + b.height];
  const best = (axis: 'x' | 'y') => {
    let found: { delta: number; at: number } | null = null;
    for (const o of others) {
      for (const target of lines(o, axis)) {
        for (const mine of lines(box, axis)) {
          const delta = target - mine;
          if (Math.abs(delta) <= threshold && (!found || Math.abs(delta) < Math.abs(found.delta))) found = { delta, at: target };
        }
      }
    }
    return found;
  };
  const sx = best('x');
  const sy = best('y');
  const snapped = { ...box, x: box.x + (sx?.delta ?? 0), y: box.y + (sy?.delta ?? 0) };
  const guides: Guide[] = [];
  // Every line the snapped box now shares with another frame, spanning both.
  for (const axis of ['x', 'y'] as const) {
    if (!(axis === 'x' ? sx : sy)) continue;
    for (const o of others) {
      for (const target of lines(o, axis)) {
        if (!lines(snapped, axis).some((m) => Math.abs(m - target) < 0.5)) continue;
        const [from, to] =
          axis === 'x'
            ? [Math.min(o.y, snapped.y), Math.max(o.y + o.height, snapped.y + snapped.height)]
            : [Math.min(o.x, snapped.x), Math.max(o.x + o.width, snapped.x + snapped.width)];
        guides.push({ axis, at: target, from, to });
      }
    }
  }
  return { dx: dx + (sx?.delta ?? 0), dy: dy + (sy?.delta ?? 0), guides: dedupeGuides(guides) };
}

function dedupeGuides(guides: Guide[]): Guide[] {
  const byLine = new Map<string, Guide>();
  for (const g of guides) {
    const k = `${g.axis}:${Math.round(g.at)}`;
    const was = byLine.get(k);
    byLine.set(k, was ? { ...was, from: Math.min(was.from, g.from), to: Math.max(was.to, g.to) } : g);
  }
  return [...byLine.values()];
}

// ---------------------------------------------------------------------------
// The owner's history (design-sync.ts, where saves and answers are put in order with it)

export { DesignHistory, framesChangedElsewhere, type FrameState, type HistoryStep } from './design-sync.ts';

// ---------------------------------------------------------------------------
// The text toolbar's choices

/** The choice whose size is nearest to a size in pixels (`px` per choice, as measured in the frame). */
export function nearestChoice<T>(px: number, choices: readonly { choice: T; px: number }[]): T | null {
  let best: { choice: T; px: number } | null = null;
  for (const c of choices) if (!best || Math.abs(c.px - px) < Math.abs(best.px - px)) best = c;
  return best?.choice ?? null;
}

/** A text's face as the browser computes it (getComputedStyle): its family list, style and weight. */
export interface ComputedFace {
  fontFamily: string;
  fontStyle: string;
  fontWeight: string;
}

/** "italic" for italic and oblique, else "normal". */
const styleOf = (computed: string) => (/^(?:italic|oblique)/.test(computed.trim()) ? 'italic' : 'normal');

/**
 * The kit font a text is set in, by all a choice names: its family (as `families[i]` measured it in
 * the frame), and its style and weight when the choice has them. Of several that match, the one
 * naming the most wins (a "Serif italic" over a plain "Serif" for italic text). -1: none of them.
 */
export function fontChoiceAt(face: ComputedFace, families: readonly string[], fonts: readonly DesignKitChoice[]): number {
  let best = -1;
  let named = -1;
  fonts.forEach((f, i) => {
    if (families[i] !== face.fontFamily) return;
    if (f.style && styleOf(face.fontStyle) !== f.style) return;
    if (f.weight && Math.round(parseFloat(face.fontWeight)) !== Math.round(f.weight)) return;
    const n = (f.style ? 1 : 0) + (f.weight ? 1 : 0);
    if (n > named) {
      best = i;
      named = n;
    }
  });
  return best;
}

/**
 * The inline styles a kit font sets: its family with its style and weight together (an earlier canvas's toolbar
 * did the same), so an <em> switched to an upright grotesk is upright, not a slanted copy of it. What
 * a choice leaves out is cleared, so the face the last font set does not stay behind on the new one.
 */
export function fontStyles(font: DesignKitChoice): Partial<Pick<CSSStyleDeclaration, 'fontFamily' | 'fontStyle' | 'fontWeight'>> {
  return { fontFamily: font.value, fontStyle: font.style ?? '', fontWeight: font.weight ? String(font.weight) : '' };
}

/** What the font menu says for a text set in none of the kit's fonts: its family, and its face when that is not plain. */
export function customFontLabel(face: ComputedFace): string {
  const family = face.fontFamily.split(',')[0]?.trim().replace(/^["']|["']$/g, '') || 'Font';
  const weight = Math.round(parseFloat(face.fontWeight));
  const extra = [styleOf(face.fontStyle) === 'italic' ? 'italic' : '', weight && weight !== 400 ? String(weight) : ''].filter(Boolean).join(' ');
  return extra ? `${family} ${extra}` : family;
}

/** The kit colour a computed CSS colour (rgb(…) or #hex) is, by its hex. */
export function colorChoice(css: string, colors: readonly DesignKitChoice[]): DesignKitChoice | null {
  const hex = toHex(css);
  if (!hex) return null;
  return colors.find((c) => c.hex && toHex(c.hex) === hex) ?? null;
}

function toHex(css: string): string | null {
  const s = css.trim().toLowerCase();
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(s);
  if (rgb) return `#${rgb.slice(1, 4).map((p) => Number(p).toString(16).padStart(2, '0')).join('')}`;
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
  return /^#[0-9a-f]{6}$/.test(s) ? s : null;
}

// ---------------------------------------------------------------------------
// Files: resolved for display, named again for saving

/**
 * Every file a frame's html (or, with kind 'css', the kit) has the app fetch for it: its `assets/…`
 * and `kit/…` names, and the images from the web it draws (fetched through the conductor too).
 */
export function designFileRefs(text: string, kind: 'html' | 'css' = 'html'): string[] {
  return [...designRefs(text, kind), ...designOutsideImages(text, kind)];
}

/**
 * A frame's html as stored: every address the app gave a file (a blob: URL) back to the name it
 * stood for, `assets/…`, `kit/…` or the image's own https address, so a save never writes this
 * device's addresses. Swapped where a browser reads addresses, so a web address with "&" or quotes
 * in it is written back escaped as its place needs; any blob: URL left elsewhere is swapped as text.
 */
export function unresolveRefs(html: string, urls: ReadonlyMap<string, string>): string {
  if (!html.includes('blob:')) return html;
  const back = (url: string) => {
    const hash = url.indexOf('#');
    const ref = urls.get(hash < 0 ? url : url.slice(0, hash));
    return ref === undefined ? undefined : hash < 0 ? ref : ref + url.slice(hash);
  };
  let out = mapHtmlUrls(html, (url) => back(url));
  for (const [url, ref] of urls) if (out.includes(url)) out = out.split(url).join(ref);
  return out;
}

/**
 * The API path a frame's file is served at: an `assets/…` or `kit/…` name, or an https image the
 * design draws (fetched by the conductor, with its address checks). Null for anything else.
 */
export function designFilePath(designId: string, ref: string): string | null {
  if (isOutsideImage(ref)) return `/api/designs/${encodeURIComponent(designId)}/image?url=${encodeURIComponent(ref)}`;
  const m = /^(assets|kit)\/(.+)$/.exec(ref);
  if (!m || m[2]!.split('/').some((p) => !p || p === '.' || p === '..')) return null;
  return `/api/designs/${encodeURIComponent(designId)}/${m[1]}/${m[2]!.split('/').map(encodeURIComponent).join('/')}`;
}

/** An image from the web a frame names (the file cache fetches it through the conductor). */
export function isOutsideImage(ref: string): boolean {
  return /^https:\/\//i.test(ref);
}

/**
 * What a frame drawn in the app may load: its files (blob: and data: URLs the app made, web images
 * among them, fetched through the conductor), inline styles. Nothing from the web directly, so
 * opening a design never has this Mac ask for an address an agent chose; no scripts, no nested
 * frames or plugins: an <iframe src="file:///…"> in a frame would otherwise show a file of this Mac
 * on the artboard (the app itself is a file: page).
 */
export const CANVAS_FRAME_CSP =
  "default-src 'none'; img-src blob: data:; media-src blob: data:; font-src blob: data:; style-src 'unsafe-inline'; script-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/**
 * A frame's page for an iframe in the app (the artboard, a cover) or an export, with CANVAS_FRAME_CSP
 * in front and without nested pages: a policy keeps out a nested page that loads something, not an
 * <iframe srcdoc>, so none is drawn at all (an owner's edit saves the frame without them).
 * `resolve` gives the address of each file, web images included (by their https address); one it has
 * none for keeps its name, which the policy does not load: a broken image, never a request.
 */
export function canvasFrameDocument(frame: Pick<DesignFrame, 'width' | 'height' | 'html'>, kit: Pick<DesignKit, 'css'>, resolve: (ref: string) => string | undefined): string {
  const html = resolveOutsideImages(withoutNestedPages(frame.html), resolve);
  const css = resolveOutsideImages(kit.css, resolve, 'css');
  return designFrameDocument({ ...frame, html }, { css }, resolve).replace(
    '<head>',
    `<head><meta http-equiv="Content-Security-Policy" content="${CANVAS_FRAME_CSP}">`,
  );
}

// ---------------------------------------------------------------------------
// The files frames name, fetched once and handed out as blob: URLs

interface CachedFile {
  designId: string;
  ref: string;
  kitVersion: string | null;
  file: Promise<{ blob: Blob; url: string }>;
  url?: string;
}

/** Revoked blob: URLs still read back as their names (a page not rebuilt yet may show one), up to this many. */
const NAMES_MAX = 2000;
/** Files the server does not have, remembered up to this many. */
const MISSES_MAX = 500;
/**
 * A web image the conductor says cannot be had (422: gone at its address, not an image, too large,
 * not a public host) is not asked for again for this long: a frame showing a dead link is drawn
 * again on every edit, and each would otherwise fetch it anew.
 */
export const OUTSIDE_MISS_MS = 5 * 60_000;
/**
 * Any other failure (the conductor busy, a 502 from a slow host, a connection blip, signed out a
 * moment) may not happen next time: tried again after these waits, then left alone only this long.
 */
export const OUTSIDE_RETRY_MS = [1000, 3000];
export const OUTSIDE_QUIET_MS = 15_000;
/** Web images fetched at once: the conductor fetches each from the web, a few at a time itself. */
export const OUTSIDE_AT_ONCE = 4;

/** The status a failed fetch had ("HTTP 422: …"), or 0 when it never got an answer. */
function failedStatus(err: unknown): number {
  return Number(/\bHTTP (\d{3})\b/.exec((err as Error)?.message ?? '')?.[1] ?? 0);
}

/**
 * Frames' files by design: fetched once each and given a blob: URL, which is let go (revoked) when
 * nothing on screen shows the design any more (a while after the last view of it lets go: the chat
 * opening beside it remounts the canvas), and, while it is shown, when no frame and not the kit
 * names the file any more. A file the server does not have (404) is not asked for again: a kit file
 * per kit version, an image (named by its bytes) at all. A URL is handed out only while its file is
 * kept: one let go while it was on its way is fetched again for a view that still holds the design,
 * never handed out revoked. Images from the web (named by their https address) are fetched a few at
 * a time; one the conductor says cannot be had (422) is not asked for again for OUTSIDE_MISS_MS, any
 * other failure is tried again after a short wait (OUTSIDE_RETRY_MS) and then left alone only for
 * OUTSIDE_QUIET_MS. An export (`fresh`) tries every web image once more. URLs read back as their
 * names (so a frame's html read from the page never keeps one) for a long while after, but not for ever.
 */
export class DesignFileCache {
  /** blob: URL → the `assets/…` or `kit/…` name it stood for. */
  readonly names = new Map<string, string>();
  private readonly entries = new Map<string, CachedFile>();
  /** Files that could not be had, until when (Infinity: a stored file the server does not have). */
  private readonly misses = new Map<string, number>();
  private readonly holds = new Map<string, { count: number; gen: number }>();
  private readonly deps: {
    fetch(path: string): Promise<Blob>;
    createUrl(blob: Blob): string;
    revokeUrl(url: string): void;
    later(fn: () => void, ms: number): void;
    now?(): number;
  };
  private readonly graceMs: number;

  constructor(deps: DesignFileCache['deps'], graceMs = 30_000) {
    this.deps = deps;
    this.graceMs = graceMs;
  }

  private key(scope: string, designId: string, ref: string, kitVersion: string): string {
    // Images are stored by content (a new image is a new name); kit files change with the kit.
    return `${scope}|${designId}|${ref}${ref.startsWith('kit/') ? `|${kitVersion}` : ''}`;
  }

  private remember(url: string, ref: string): void {
    this.names.set(url, ref);
    if (this.names.size <= NAMES_MAX) return;
    const live = new Set([...this.entries.values()].map((e) => e.url));
    for (const old of this.names.keys()) {
      if (this.names.size <= NAMES_MAX) break;
      if (!live.has(old)) this.names.delete(old);
    }
  }

  /**
   * A file with its blob: URL, fetched the first time; undefined when it cannot be had. `fresh`: a web
   * image that could not be had before is asked for once more (an export).
   */
  async get(scope: string, designId: string, ref: string, kitVersion: string, opts: { fresh?: boolean; tries?: number } = {}): Promise<{ blob: Blob; url: string } | undefined> {
    const tries = opts.tries ?? 2;
    const path = designFilePath(designId, ref);
    const key = this.key(scope, designId, ref, kitVersion);
    if (!path) return undefined;
    const outside = isOutsideImage(ref);
    const missed = this.misses.get(key);
    if (missed !== undefined) {
      if (missed > this.now() && !(opts.fresh && outside)) return undefined;
      this.misses.delete(key);
    }
    let entry = this.entries.get(key);
    if (!entry) {
      const e: CachedFile = {
        designId,
        ref,
        kitVersion: ref.startsWith('kit/') ? kitVersion : null,
        file: (outside ? this.fetchOutside(path) : this.deps.fetch(path)).then((blob) => {
          const url = this.deps.createUrl(blob);
          this.remember(url, ref);
          // Let go before it arrived: not kept.
          if (this.entries.get(key) !== e) this.deps.revokeUrl(url);
          else e.url = url;
          return { blob, url };
        }),
      };
      e.file.catch((err: Error) => {
        if (this.entries.get(key) === e) this.entries.delete(key);
        const status = failedStatus(err);
        if (outside || status === 404) {
          this.misses.set(key, !outside ? Infinity : this.now() + (status === 422 ? OUTSIDE_MISS_MS : OUTSIDE_QUIET_MS));
          if (this.misses.size > MISSES_MAX) this.misses.delete(this.misses.keys().next().value!);
        }
      });
      this.entries.set(key, e);
      entry = e;
    }
    let got: { blob: Blob; url: string };
    try {
      got = await entry.file;
    } catch (err) {
      console.warn(`[designs] ${ref}: ${(err as Error).message}`);
      return undefined;
    }
    if (this.entries.get(key) === entry) return got;
    // Let go while it was on its way (its URL is revoked): again, for a view that still shows the design.
    if (tries > 0 && (this.holds.get(designId)?.count ?? 0) > 0) return this.get(scope, designId, ref, kitVersion, { ...opts, tries: tries - 1 });
    return undefined;
  }

  private outsideRunning = 0;
  private readonly outsideWaiting: Array<() => void> = [];

  /** A web image through the conductor, a few at a time; a failure that may pass is tried again after a short wait. */
  private async fetchOutside(path: string): Promise<Blob> {
    for (let attempt = 0; ; attempt++) {
      // A turn: a free one, or the one a finished fetch hands on.
      if (this.outsideRunning < OUTSIDE_AT_ONCE) this.outsideRunning += 1;
      else await new Promise<void>((go) => this.outsideWaiting.push(go));
      try {
        return await this.deps.fetch(path);
      } catch (err) {
        if (failedStatus(err) === 422 || attempt >= OUTSIDE_RETRY_MS.length) throw err;
      } finally {
        const next = this.outsideWaiting.shift();
        if (next) next();
        else this.outsideRunning -= 1;
      }
      // Its turn given back while it waits.
      await new Promise<void>((go) => this.deps.later(go, OUTSIDE_RETRY_MS[attempt]!));
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** A view shows this design's files until the function it answers is called. */
  hold(designId: string): () => void {
    const h = this.holds.get(designId) ?? { count: 0, gen: 0 };
    h.count += 1;
    h.gen += 1;
    this.holds.set(designId, h);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      h.count -= 1;
      if (h.count > 0) return;
      const gen = ++h.gen;
      this.deps.later(() => {
        if (h.count !== 0 || h.gen !== gen) return;
        this.release(designId, () => false);
        this.holds.delete(designId);
      }, this.graceMs);
    };
  }

  /** Lets go of a design's files no frame or kit names now (`refs`), and kit files of another kit version. */
  prune(designId: string, refs: ReadonlySet<string>, kitVersion: string): void {
    this.release(designId, (e) => refs.has(e.ref) && (e.kitVersion === null || e.kitVersion === kitVersion));
  }

  private release(designId: string, keep: (e: CachedFile) => boolean): void {
    for (const [key, e] of this.entries) {
      if (e.designId !== designId || keep(e)) continue;
      this.entries.delete(key);
      if (e.url) this.deps.revokeUrl(e.url);
    }
  }

  /** Files held right now (for tests). */
  get size(): number {
    return this.entries.size;
  }

  /** Names and misses remembered (for tests). */
  get remembered(): { names: number; misses: number; holds: number } {
    return { names: this.names.size, misses: this.misses.size, holds: this.holds.size };
  }
}

// ---------------------------------------------------------------------------
// ⌘K

/**
 * Whether ⌘K lists Designs before Threads: when a design's title matches what is typed better than
 * any thread's (`score`: how well a title matches, 0 for not at all), or, as well, when a design and
 * its own thread share the title (a design made from Designs gets a thread of its own under the same
 * title; the design is what was meant, its chat opens beside it).
 */
export function designsBeforeThreads(
  designs: readonly { threadId: string; title: string }[],
  threads: readonly { id: string; title: string }[],
  score: (title: string) => number,
): boolean {
  const best = (titles: readonly string[]) => titles.reduce((most, t) => Math.max(most, score(t)), 0);
  const designBest = best(designs.map((d) => d.title));
  if (designBest <= 0) return false;
  const threadBest = best(threads.map((t) => t.title));
  if (designBest > threadBest) return true;
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const shown = new Map(threads.filter((t) => score(t.title) > 0).map((t) => [t.id, t.title]));
  return designs.some((d) => score(d.title) > 0 && shown.has(d.threadId) && same(shown.get(d.threadId)!, d.title));
}

// ---------------------------------------------------------------------------
// Export names

export function frameFileName(frame: Pick<DesignFrame, 'key'>): string {
  return `${frame.key}.png`;
}

export function designZipName(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `${slug || 'design'}.zip`;
}

// ---------------------------------------------------------------------------
// Inside a frame (DOM): what a click selects, and the html to save

function isInline(element: Element): boolean {
  const display = element.ownerDocument.defaultView?.getComputedStyle(element).display ?? 'inline';
  return display === 'inline' || element.tagName === 'BR';
}

/**
 * The text block under a point: the nearest block element with text whose children are all
 * inline, so a headline with an italic word selects as one.
 */
export function textBlockAt(hit: Element | null): HTMLElement | null {
  let node = hit;
  while (node && node.tagName !== 'BODY' && node.tagName !== 'HTML') {
    if (!isInline(node)) {
      const text = node.textContent?.trim();
      const phrasing = [...node.children].every(isInline);
      return text && phrasing ? (node as HTMLElement) : null;
    }
    node = node.parentElement;
  }
  return null;
}

export function isPhoto(element: Element): element is HTMLImageElement {
  return element.tagName === 'IMG';
}

/** The text block or photo under a point; text wins, so a headline over a photo stays editable. */
export function selectableAt(doc: Document, x: number, y: number): HTMLElement | null {
  const text = textBlockAt(doc.elementFromPoint(x, y));
  if (text) return text;
  return (doc.elementsFromPoint(x, y).find(isPhoto) as HTMLElement | undefined) ?? null;
}

/**
 * The frame's markup as stored: the body without the canvas's editing attributes. A body drawn with
 * a page's class and style (designFrameDocument lifts a data-crew-body wrapper onto it) is wrapped
 * in it again, so an edit saves the frame in the form it came in.
 */
export function frameHtml(doc: Document, urls: ReadonlyMap<string, string>): string {
  const body = doc.body.cloneNode(true) as HTMLElement;
  for (const element of body.querySelectorAll('[contenteditable]')) element.removeAttribute('contenteditable');
  let html = body.innerHTML.trim();
  if (body.hasAttribute('data-crew-body')) {
    const attrs = [...body.attributes].filter((a) => CREW_BODY_ATTRS.has(a.name)).map((a) => ({ name: a.name, value: a.value }));
    const lead = splitLeadingStyles(html);
    html = wrapCrewBody(lead.styles, attrs, lead.rest);
  }
  return unresolveRefs(html, urls);
}

/** A frame an export left out, and the files it could not have. */
export interface LeftOut {
  key: string;
  title: string;
  missing: string[];
}

/**
 * What the owner is told about frames an export of `selection` left out, and what "Export anyway"
 * exports: the whole selection again, the missing images left empty, as one zip of the same name
 * (the left-out frames alone would make a second zip that replaces or sits beside the first).
 */
export function leftOutNote(left: readonly LeftOut[], selection: readonly string[]): { title: string; description: string; again: string[] } {
  const names = left.map((l) => l.title || l.key);
  const images = [...new Set(left.flatMap((l) => l.missing))];
  const exported = selection.length - left.length;
  return {
    title: `Exported ${exported} of ${selection.length} frames`,
    description: `Left out ${names.length === 1 ? names[0] : `${names.length} frames (${names.join(', ')})`}: ${images.length === 1 ? `the image ${images[0]} could not be had` : `${images.length} images could not be had (${images.join(', ')})`}.`,
    again: [...selection],
  };
}

/** Screen pixels the text or photo toolbar takes above what it edits: its height (36) and its gap (10). */
export const TOOLBAR_ROOM = 46;

/**
 * Whether the toolbar goes under the selected text or photo: above it, it would cover the frame's
 * label (which sits right on the frame's top edge) when the element starts closer than that to the
 * top of its frame. `top`: the element's top inside the frame, in the frame's pixels.
 */
export function toolbarBelow(top: number, zoom: number): boolean {
  return top * zoom < TOOLBAR_ROOM;
}

// ---------------------------------------------------------------------------
// The grid over frames

/** The grid's colour when the kit does not say. */
export const GRID_COLOR = '#ff4d8d';
/** Where the Grid toggle is remembered on this device. */
export const GRID_STORAGE_KEY = 'crew-design-grid';

/** A frame's grid as the app draws it: one element of stripes, the column numbers above them. */
export interface GridOverlay {
  /** The striped box: inside the side margins. */
  left: number;
  width: number;
  /** One column and the gutter after it: the stripes' period. */
  period: number;
  column: number;
  gutter: number;
  columns: number;
  color: string;
}

/**
 * How the grid of `kit` is drawn over a frame `width` wide, or null without one. No gutter: a line at
 * each column's right edge (the last on the frame's edge); with gutters, the columns are tinted.
 */
export function gridOverlay(grid: DesignKitGrid | undefined, width: number): GridOverlay | null {
  const g = designGridAt(grid, width);
  if (!g) return null;
  return {
    left: g.margin,
    width: width - 2 * g.margin,
    period: g.column + g.gutter,
    column: g.column,
    gutter: g.gutter,
    columns: g.columns,
    color: grid?.color ?? GRID_COLOR,
  };
}

/**
 * The stripes as one CSS background: a repeating gradient, so a frame's whole grid is one element
 * however many columns (pan and zoom stay as fast with it on). `line` is the line's width in CSS.
 */
export function gridBackground(o: GridOverlay, line = 'calc(1px * max(1, var(--inv, 1)))'): string {
  const px = (n: number) => `${Math.round(n * 1000) / 1000}px`;
  if (!o.gutter) {
    const ink = `color-mix(in srgb, ${o.color} 55%, transparent)`;
    return `repeating-linear-gradient(to right, transparent 0 calc(${px(o.column)} - ${line}), ${ink} calc(${px(o.column)} - ${line}) ${px(o.column)})`;
  }
  const tint = `color-mix(in srgb, ${o.color} 14%, transparent)`;
  return `repeating-linear-gradient(to right, ${tint} 0 ${px(o.column)}, transparent ${px(o.column)} ${px(o.period)})`;
}

/** Whether the grid is on, as remembered on this device. */
export function gridShown(storage: Pick<Storage, 'getItem'> | null): boolean {
  try {
    return storage?.getItem(GRID_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function rememberGrid(storage: Pick<Storage, 'setItem' | 'removeItem'> | null, on: boolean): void {
  try {
    if (on) storage?.setItem(GRID_STORAGE_KEY, '1');
    else storage?.removeItem(GRID_STORAGE_KEY);
  } catch {
    /* storage full or off: the grid is still toggled for now */
  }
}
