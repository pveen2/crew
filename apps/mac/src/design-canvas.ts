// The artboard's arithmetic, kept apart from React and the DOM so it can be tested on its own:
// where frames go when tidied, the view (pan and zoom), snapping while dragging, what a marquee
// catches, the owner's undo history, and turning resolved file addresses back into the names
// frames store. Frames are placed freely; rows only come back with Tidy up.

import type { DesignFrame, DesignKitChoice } from '@crew/protocol';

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

  /** An agent wrote these frames: undoing an older text edit would overwrite its work. */
  forgetHtml(keys: readonly string[]): void {
    const hit = (s: HistoryStep) => s.before.concat(s.after).some((f) => keys.includes(f.key) && (f.html !== undefined || f.frame !== undefined));
    this.done = this.done.filter((s) => !hit(s));
    this.undone = this.undone.filter((s) => !hit(s));
  }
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
