// The artboard's arithmetic, kept apart from React and the DOM so it can be tested on its own:
// where frames go when tidied, the view (pan and zoom), snapping while dragging, what a marquee
// catches, the owner's undo history, and turning resolved file addresses back into the names
// frames store. Frames are placed freely; rows only come back with Tidy up.

import type { DesignFrame, DesignKit, DesignKitChoice } from '@crew/protocol';
import { designFrameDocument } from '@crew/protocol';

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
// The owner's history: moves, renames, text and photo edits, deletes, in one list

/** One frame's fields before or after a change; `frame: null` means it was not on the design. */
export interface FrameState {
  key: string;
  x?: number;
  y?: number;
  title?: string;
  html?: string;
  /** For a delete or its undo: the whole frame, or null when it is gone. */
  frame?: DesignFrame | null;
}

export interface HistoryStep {
  label: string;
  before: FrameState[];
  after: FrameState[];
}

/** Undo and redo for one design. A frame an agent rewrote drops the steps that would undo its html. */
export class DesignHistory {
  private done: HistoryStep[] = [];
  private undone: HistoryStep[] = [];
  private readonly limit: number;
  constructor(limit = 200) {
    this.limit = limit;
  }

  push(step: HistoryStep): void {
    this.done.push(step);
    if (this.done.length > this.limit) this.done.shift();
    this.undone = [];
  }

  undo(): HistoryStep | undefined {
    const step = this.done.pop();
    if (step) this.undone.push(step);
    return step;
  }

  redo(): HistoryStep | undefined {
    const step = this.undone.pop();
    if (step) this.done.push(step);
    return step;
  }

  get canUndo(): boolean {
    return this.done.length > 0;
  }

  get canRedo(): boolean {
    return this.undone.length > 0;
  }

  /** Someone else (an agent, a teammate) wrote these frames: undoing an older text edit would overwrite their work. */
  forgetHtml(keys: readonly string[]): void {
    const hit = (s: HistoryStep) => s.before.concat(s.after).some((f) => keys.includes(f.key) && (f.html !== undefined || f.frame !== undefined));
    this.done = this.done.filter((s) => !hit(s));
    this.undone = this.undone.filter((s) => !hit(s));
  }
}

/**
 * The frames someone else changed between two states from the server: html this app instance did
 * not write (a new updatedAt that is not one of its own saves), or a frame put on or taken off by
 * someone else. `before` is each frame's updatedAt as last seen (undefined: the first load, nothing
 * to compare); `ours` are keys this instance itself just changed (its own delete, duplicate). Their
 * html steps leave this instance's undo history (DesignHistory.forgetHtml); moves stay undoable.
 */
export function framesChangedElsewhere(
  before: ReadonlyMap<string, number> | undefined,
  after: readonly Pick<DesignFrame, 'key' | 'updatedAt'>[],
  own: (key: string, updatedAt: number) => boolean,
  ours: ReadonlySet<string> = new Set(),
): string[] {
  if (!before) return [];
  const out: string[] = [];
  const now = new Set<string>();
  for (const f of after) {
    now.add(f.key);
    if (ours.has(f.key)) continue;
    if (before.get(f.key) !== f.updatedAt && !own(f.key, f.updatedAt)) out.push(f.key);
  }
  for (const key of before.keys()) if (!now.has(key) && !ours.has(key)) out.push(key);
  return out;
}

// ---------------------------------------------------------------------------
// The text toolbar's choices

/** The choice whose size is nearest to a size in pixels (`px` per choice, as measured in the frame). */
export function nearestChoice<T>(px: number, choices: readonly { choice: T; px: number }[]): T | null {
  let best: { choice: T; px: number } | null = null;
  for (const c of choices) if (!best || Math.abs(c.px - px) < Math.abs(best.px - px)) best = c;
  return best?.choice ?? null;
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
 * A frame's html as stored: every address the app gave a file (a blob: URL) back to the
 * `assets/…` or `kit/…` name it stood for, so a save never writes this device's addresses.
 */
export function unresolveRefs(html: string, urls: ReadonlyMap<string, string>): string {
  let out = html;
  for (const [url, ref] of urls) if (out.includes(url)) out = out.split(url).join(ref);
  return out;
}

/** The API path a frame's file name is served at, or null for a name that is not one. */
export function designFilePath(designId: string, ref: string): string | null {
  const m = /^(assets|kit)\/(.+)$/.exec(ref);
  if (!m || m[2]!.split('/').some((p) => !p || p === '.' || p === '..')) return null;
  return `/api/designs/${encodeURIComponent(designId)}/${m[1]}/${m[2]!.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * What a frame drawn in the app may load: its files (blob: and data: URLs the app made), https
 * images, inline styles. No scripts, no nested frames or plugins: an <iframe src="file:///…"> in a
 * frame would otherwise show a file of this Mac on the artboard (the app itself is a file: page).
 */
export const CANVAS_FRAME_CSP =
  "default-src 'none'; img-src blob: data: https:; media-src blob: data: https:; font-src blob: data:; style-src 'unsafe-inline'; script-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/** A frame's page for an iframe in the app (the artboard, a cover), with CANVAS_FRAME_CSP in front. */
export function canvasFrameDocument(frame: Pick<DesignFrame, 'width' | 'height' | 'html'>, kit: Pick<DesignKit, 'css'>, resolve: (ref: string) => string | undefined): string {
  return designFrameDocument(frame, kit, resolve).replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${CANVAS_FRAME_CSP}">`);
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

/**
 * Frames' files by design: fetched once each and given a blob: URL, which is let go (revoked) when
 * nothing on screen shows the design any more (a while after the last view of it lets go: the chat
 * opening beside it remounts the canvas), and, while it is shown, when no frame and not the kit
 * names the file any more. A file the server does not have (404) is not asked for again: a kit file
 * per kit version, an image (named by its bytes) at all. Every URL ever handed out stays known by
 * its name, so a frame's html read back from the page never keeps a URL, even a revoked one.
 */
export class DesignFileCache {
  /** blob: URL → the `assets/…` or `kit/…` name it stood for. */
  readonly names = new Map<string, string>();
  private readonly entries = new Map<string, CachedFile>();
  private readonly misses = new Set<string>();
  private readonly holds = new Map<string, { count: number; gen: number }>();
  private readonly deps: {
    fetch(path: string): Promise<Blob>;
    createUrl(blob: Blob): string;
    revokeUrl(url: string): void;
    later(fn: () => void, ms: number): void;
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

  /** A file with its blob: URL, fetched the first time; undefined when it cannot be had. */
  get(scope: string, designId: string, ref: string, kitVersion: string): Promise<{ blob: Blob; url: string } | undefined> {
    const path = designFilePath(designId, ref);
    const key = this.key(scope, designId, ref, kitVersion);
    if (!path || this.misses.has(key)) return Promise.resolve(undefined);
    let entry = this.entries.get(key);
    if (!entry) {
      const e: CachedFile = {
        designId,
        ref,
        kitVersion: ref.startsWith('kit/') ? kitVersion : null,
        file: this.deps.fetch(path).then((blob) => {
          const url = this.deps.createUrl(blob);
          this.names.set(url, ref);
          // Let go before it arrived: not kept.
          if (this.entries.get(key) !== e) this.deps.revokeUrl(url);
          else e.url = url;
          return { blob, url };
        }),
      };
      e.file.catch((err: Error) => {
        if (this.entries.get(key) === e) this.entries.delete(key);
        if (/\bHTTP 404\b/.test(err.message)) this.misses.add(key);
      });
      this.entries.set(key, e);
      entry = e;
    }
    return entry.file.catch((err: Error) => {
      console.warn(`[designs] ${ref}: ${err.message}`);
      return undefined;
    });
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
        if (h.count === 0 && h.gen === gen) this.release(designId, () => false);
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
}

// ---------------------------------------------------------------------------
// ⌘K

/**
 * Whether ⌘K lists Designs before Threads: a design made from Designs gets a thread of its own under
 * the same title, so typing that title finds both, and the design is what was meant (its chat opens
 * beside it). True when a design and its own thread of the same title are both among the matches.
 */
export function designsBeforeThreads(
  designs: readonly { threadId: string; title: string }[],
  threads: readonly { id: string; title: string }[],
  matches: (title: string) => boolean,
): boolean {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const shown = new Map(threads.filter((t) => matches(t.title)).map((t) => [t.id, t.title]));
  return designs.some((d) => matches(d.title) && shown.has(d.threadId) && same(shown.get(d.threadId)!, d.title));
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

/** The frame's markup as stored: the body without the canvas's editing attributes. */
export function frameHtml(doc: Document, urls: ReadonlyMap<string, string>): string {
  const body = doc.body.cloneNode(true) as HTMLElement;
  for (const element of body.querySelectorAll('[contenteditable]')) element.removeAttribute('contenteditable');
  return unresolveRefs(body.innerHTML.trim(), urls);
}
