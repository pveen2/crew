// Designs: boards of fixed-size HTML frames (ads, posters, page mockups) that agents put up and the
// owner arranges, edits and exports in the app. Every design belongs to a thread; whoever may see
// the thread may see the design (the caller checks, with the thread id this module gives).
//
// A frame's html is the body content of one page of exactly width x height pixels. Images stored
// with a design live in <dir>/<design id>/<file> and are named `assets/<file>` in frames; their
// names carry a hash of their bytes, so a name never changes what it points at.
//
// Places on the artboard: a new frame goes to the right of the right-most frame of its row
// (gap 96), or starts a new row under everything (gap 600, x = 0), moved right past any frame in
// the way (the owner may have dragged one there). A frame put again under its key
// keeps its place, even one the owner moved. Moving or renaming a frame is not an html edit:
// updatedBy and updatedAt change only with the html.

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  DESIGN_FILE,
  DESIGN_FRAME_KEY,
  DESIGN_LIMITS,
  designRefs,
  tokenizeHtml,
  type DesignAssetResponse,
  type DesignAuthor,
  type DesignFrame,
  type DesignKit,
  type DesignResponse,
  type DesignSummary,
  type ServerMessage,
  type UpdateDesignFramesRequest,
} from '@crew/protocol';
import { paths } from './config.ts';

/** Space between frames in a row, and between rows. */
export const FRAME_GAP = 96;
export const ROW_GAP = 600;
/** Frames shown on a design's cover in a list. */
const COVER_FRAMES = 4;

/** Images a design may store, by their first bytes. */
export const DESIGN_ASSET_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/** Bad input: the message says what to send instead (HTTP 400). */
export class DesignInputError extends Error {}
/** No such design or frame (HTTP 404). */
export class DesignNotFoundError extends Error {}
/** The owner's edit is based on an older version of the frame (HTTP 409). */
export class DesignConflictError extends Error {
  readonly frame: DesignFrame;
  constructor(frame: DesignFrame) {
    super(`"${frame.key}" was changed meanwhile. Here it is as it stands now.`);
    this.frame = frame;
  }
}

const newId = () => `g_${randomBytes(6).toString('base64url')}`;

// ---------------------------------------------------------------------------
// Checking input: every field from an agent or the app, before it reaches the database

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new DesignInputError(`${field} is required.`);
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (trimmed.length > max) throw new DesignInputError(`${field} must be ${max} characters or fewer.`);
  return trimmed;
}

function side(value: unknown, field: string, max: number = DESIGN_LIMITS.maxSide): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < DESIGN_LIMITS.minSide || value > max) {
    throw new DesignInputError(`${field} must be a whole number of pixels from ${DESIGN_LIMITS.minSide} to ${max}.`);
  }
  return value;
}

/** A place on the artboard: a whole number of pixels within DESIGN_LIMITS.coord of the origin, as for every place. */
function coord(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(Math.round(value)) > DESIGN_LIMITS.coord) {
    throw new DesignInputError(`${field} must be a number of pixels from -${DESIGN_LIMITS.coord} to ${DESIGN_LIMITS.coord}.`);
  }
  return Math.round(value);
}

/** A place found for a new frame or a copy, refused when it would be off the artboard (the same range as a move). */
function placed(at: { x: number; y: number }): { x: number; y: number } {
  if (Math.abs(at.x) > DESIGN_LIMITS.coord || Math.abs(at.y) > DESIGN_LIMITS.coord) {
    throw new DesignInputError('There is no room left on the artboard for another frame there: move frames closer together (Tidy up) first.');
  }
  return at;
}

export function parseDesignTitle(value: unknown): string {
  return text(value, 'Title', DESIGN_LIMITS.title);
}

export function parseFrameKey(value: unknown): string {
  const key = text(value, 'Frame key', DESIGN_LIMITS.key);
  if (!DESIGN_FRAME_KEY.test(key)) throw new DesignInputError(`Frame key "${key}" must use lowercase letters, numbers and dashes.`);
  return key;
}

export function parseFrameHtml(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new DesignInputError('Frame html is required.');
  const html = value.trim();
  // Real start tags only: "<body>" inside a CSS string, a comment or an attribute is the frame's own
  // text, and a stray end tag is ignored by a browser.
  const whole = tokenizeHtml(html).some(
    (t) => (t.type === 'start' && (t.name === 'html' || t.name === 'head' || t.name === 'body')) || (t.type === 'decl' && /^<!doctype/i.test(html.slice(t.start, t.end))),
  );
  if (whole) {
    throw new DesignInputError('Send the body content only: a <style> block, then the markup. Style the frame with a wrapper element, not <body>.');
  }
  if (html.length > DESIGN_LIMITS.html) {
    throw new DesignInputError(`Frame html must be ${DESIGN_LIMITS.html} characters or fewer. Store images as assets instead of inlining them.`);
  }
  return html;
}

export interface FrameInput {
  key: string;
  row: string;
  title: string;
  width: number;
  height: number;
  html: string;
}

export function parseFrameInput(value: unknown): FrameInput {
  if (!value || typeof value !== 'object') throw new DesignInputError('Each frame must be an object.');
  const f = value as Record<string, unknown>;
  return {
    key: parseFrameKey(f.key),
    row: text(f.row, 'Frame row', DESIGN_LIMITS.row),
    title: text(f.title, 'Frame title', DESIGN_LIMITS.title),
    width: side(f.width, 'Frame width'),
    height: side(f.height, 'Frame height', DESIGN_LIMITS.maxHeight),
    html: parseFrameHtml(f.html),
  };
}

export function parseFrameInputs(value: unknown): FrameInput[] {
  if (!Array.isArray(value) || value.length === 0) throw new DesignInputError('Send at least one frame.');
  if (value.length > DESIGN_LIMITS.framesPerPush) throw new DesignInputError(`Send at most ${DESIGN_LIMITS.framesPerPush} frames per call.`);
  const frames = value.map(parseFrameInput);
  if (new Set(frames.map((f) => f.key)).size !== frames.length) throw new DesignInputError('Frame keys must be unique.');
  return frames;
}

/** A file name stored with a design or in the kit (DESIGN_FILE), never leaving its folder. */
export function safeDesignFile(name: string): boolean {
  return DESIGN_FILE.test(name) && !name.split('/').some((p) => p === '.' || p === '..') && name.length <= 200;
}

/** PNG, JPEG, WebP or GIF by their first bytes; anything else undefined. */
export function sniffDesignImage(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString('ascii'))) return 'image/gif';
  return undefined;
}

// ---------------------------------------------------------------------------
// Placement

type Box = Pick<DesignFrame, 'row' | 'x' | 'y' | 'width' | 'height'>;

/**
 * Where a new frame of `row` goes, among the frames already there: after the right-most frame of
 * its row, or on a new row under everything. The owner may have dragged any frame into that space,
 * so the spot moves right past every frame it would touch (FRAME_GAP clear) until it is free.
 */
export function placeFrame(frames: Box[], row: string, size: { width: number; height: number } = { width: 0, height: 0 }): { x: number; y: number } {
  const inRow = frames.filter((f) => f.row === row);
  let at: { x: number; y: number };
  if (inRow.length) {
    const last = inRow.reduce((a, b) => (b.x + b.width > a.x + a.width ? b : a));
    at = { x: last.x + last.width + FRAME_GAP, y: last.y };
  } else if (!frames.length) return { x: 0, y: 0 };
  else at = { x: 0, y: Math.max(...frames.map((f) => f.y + f.height)) + ROW_GAP };
  // Each step passes one frame for good, so this ends within as many steps as there are frames.
  for (let i = 0; i <= frames.length; i += 1) {
    const hit = frames.find(
      (f) => at.x < f.x + f.width + FRAME_GAP && at.x + size.width + FRAME_GAP > f.x && at.y < f.y + f.height + FRAME_GAP && at.y + size.height + FRAME_GAP > f.y,
    );
    if (!hit) break;
    at = { x: hit.x + hit.width + FRAME_GAP, y: at.y };
  }
  return at;
}

// ---------------------------------------------------------------------------

type Row = Record<string, SQLInputValue>;

interface DesignRow {
  id: string;
  title: string;
  threadId: string;
  createdAt: number;
  updatedAt: number;
  pushedAt: number;
  archivedAt: number | null;
}

function toDesign(r: Row): DesignRow {
  return {
    id: r.id as string,
    title: r.title as string,
    threadId: r.thread_id as string,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    pushedAt: Number(r.pushed_at),
    archivedAt: r.archived_at === null || r.archived_at === undefined ? null : Number(r.archived_at),
  };
}

function toFrame(r: Row): DesignFrame & { position: number } {
  return {
    key: r.key as string,
    row: r.row_label as string,
    title: r.title as string,
    width: Number(r.width),
    height: Number(r.height),
    x: Number(r.x),
    y: Number(r.y),
    html: r.html as string,
    updatedBy: r.updated_by as DesignAuthor,
    updatedAt: Number(r.updated_at),
    position: Number(r.position),
  };
}

export interface DesignThreadInfo {
  title: string;
  createdBy: string | null;
  people: string[];
  left: string[];
}

export interface DesignsDeps {
  broadcast(msg: ServerMessage): void;
  /** The thread a design belongs to, for its summary (undefined: no such thread). */
  thread(threadId: string): DesignThreadInfo | undefined;
  /** The team's kit as it is now. */
  kit(): DesignKit;
  /** Where designs' images are kept (one folder per design). Defaults to ~/.crew/designs. */
  dir?: string;
}

/** What an agent's write did. */
export interface PutResult {
  design: DesignResponse;
  written: string[];
}

export class Designs {
  readonly dir: string;
  /**
   * Times handed out, one after another: two writes in the same millisecond still differ. Starts from
   * the newest stamp stored, so a clock set back before a restart still gives newer stamps (the app
   * takes the larger updatedAt as the newer state, and undo checks a frame's stamp).
   */
  private lastNow: number;

  private readonly db: DatabaseSync;
  private readonly deps: DesignsDeps;

  constructor(db: DatabaseSync, deps: DesignsDeps) {
    this.db = db;
    this.deps = deps;
    this.dir = deps.dir ?? paths.designs;
    const newest = db.prepare('SELECT MAX(at) AS at FROM (SELECT MAX(updated_at) AS at FROM designs UNION ALL SELECT MAX(updated_at) FROM design_frames)').get() as { at: number | null } | undefined;
    this.lastNow = Number(newest?.at ?? 0);
  }

  private now(): number {
    this.lastNow = Math.max(Date.now(), this.lastNow + 1);
    return this.lastNow;
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // No transaction left to roll back.
      }
      throw err;
    }
  }

  private row(id: string): DesignRow | undefined {
    const r = this.db.prepare('SELECT * FROM designs WHERE id = ?').get(id) as Row | undefined;
    return r ? toDesign(r) : undefined;
  }

  private framesOf(id: string): Array<DesignFrame & { position: number }> {
    return (this.db.prepare('SELECT * FROM design_frames WHERE design_id = ? ORDER BY position, key').all(id) as Row[]).map(toFrame);
  }

  private summaryOf(d: DesignRow): DesignSummary {
    const thread = this.deps.thread(d.threadId);
    const cover = this.db
      .prepare('SELECT key, width, height, updated_at FROM design_frames WHERE design_id = ? ORDER BY position, key LIMIT ?')
      .all(d.id, COVER_FRAMES) as Row[];
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM design_frames WHERE design_id = ?').get(d.id) as Row;
    return {
      id: d.id,
      title: d.title,
      threadId: d.threadId,
      threadTitle: thread?.title ?? '',
      frameCount: Number(count.n),
      cover: cover.map((c) => ({ key: c.key as string, width: Number(c.width), height: Number(c.height), updatedAt: Number(c.updated_at) })),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      pushedAt: d.pushedAt,
      archivedAt: d.archivedAt,
      threadCreatedBy: thread?.createdBy ?? null,
      threadPeople: thread?.people ?? [],
      threadLeft: thread?.left ?? [],
    };
  }

  private must(id: string): DesignRow {
    const d = this.row(id);
    if (!d) throw new DesignNotFoundError('No such design');
    return d;
  }

  private publish(id: string, frames?: string[]): void {
    const d = this.row(id);
    if (d) this.deps.broadcast({ kind: 'design', design: this.summaryOf(d), ...(frames?.length ? { frames } : {}) });
  }

  /** The thread a design belongs to (to check who may see it), or undefined. */
  threadOf(id: string): string | undefined {
    return this.row(id)?.threadId;
  }

  /** Every design, newest change first: open ones, or with `archived` the closed ones. */
  list(opts: { archived?: boolean } = {}): DesignSummary[] {
    const rows = this.db
      .prepare(`SELECT * FROM designs WHERE archived_at IS ${opts.archived ? 'NOT NULL' : 'NULL'} ORDER BY updated_at DESC LIMIT 500`)
      .all() as Row[];
    return rows.map((r) => this.summaryOf(toDesign(r)));
  }

  summary(id: string): DesignSummary | undefined {
    const d = this.row(id);
    return d ? this.summaryOf(d) : undefined;
  }

  /** The design with its frames, or with `keys` only those (a cover needs a few, not every page: only theirs are read). */
  get(id: string, opts: { keys?: string[] } = {}): DesignResponse | undefined {
    const d = this.row(id);
    if (!d) return undefined;
    let frames: Array<DesignFrame & { position: number }>;
    if (opts.keys) {
      const keys = [...new Set(opts.keys)].slice(0, DESIGN_LIMITS.frames);
      frames = keys.length
        ? (
            this.db
              .prepare(`SELECT * FROM design_frames WHERE design_id = ? AND key IN (${keys.map(() => '?').join(', ')}) ORDER BY position, key`)
              .all(id, ...keys) as Row[]
          ).map(toFrame)
        : [];
    } else frames = this.framesOf(id);
    return { ...this.summaryOf(d), frames: frames.map(({ position: _p, ...f }) => f), kit: this.deps.kit() };
  }

  create(title: unknown, threadId: string): DesignSummary {
    const name = parseDesignTitle(title);
    const now = this.now();
    const id = newId();
    this.db
      .prepare('INSERT INTO designs (id, title, thread_id, created_at, updated_at, pushed_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
      .run(id, name, threadId, now, now, now);
    this.publish(id);
    return this.summary(id)!;
  }

  /** Rename, close or bring back. */
  update(id: string, patch: { title?: unknown; archived?: unknown }): DesignSummary {
    const d = this.must(id);
    const title = patch.title === undefined ? d.title : parseDesignTitle(patch.title);
    if (patch.archived !== undefined && typeof patch.archived !== 'boolean') throw new DesignInputError('archived must be true or false.');
    const archivedAt = patch.archived === undefined ? d.archivedAt : patch.archived ? (d.archivedAt ?? this.now()) : null;
    this.db.prepare('UPDATE designs SET title = ?, archived_at = ?, updated_at = ? WHERE id = ?').run(title, archivedAt, this.now(), id);
    this.publish(id);
    return this.summary(id)!;
  }

  /** Delete a design, its frames and its images. */
  remove(id: string): void {
    const d = this.must(id);
    const summary = this.summaryOf(d);
    this.db.prepare('DELETE FROM designs WHERE id = ?').run(id);
    rmSync(join(this.dir, id), { recursive: true, force: true });
    this.deps.broadcast({ kind: 'design', design: summary, deleted: true });
  }

  // -------------------------------------------------------------------------
  // Agents

  /** Frames an agent edited before it read them again: those the owner changed since `threadId` last saw them. */
  unseenOwnerEdits(id: string, threadId: string, keys: string[]): string[] {
    const want = new Set(keys);
    const seen = this.seenBy(id, threadId);
    return this.framesOf(id)
      .filter((f) => want.has(f.key) && f.updatedBy === 'owner' && seen.get(f.key) !== f.updatedAt)
      .map((f) => f.key);
  }

  private seenBy(id: string, threadId: string): Map<string, number> {
    const rows = this.db.prepare('SELECT key, updated_at FROM design_seen WHERE design_id = ? AND thread_id = ?').all(id, threadId) as Row[];
    return new Map(rows.map((r) => [r.key as string, Number(r.updated_at)]));
  }

  /** The thread's agents have now read these frames as they stand. */
  markSeen(id: string, threadId: string, keys?: string[]): void {
    const want = keys ? new Set(keys) : undefined;
    const put = this.db.prepare(
      'INSERT INTO design_seen (design_id, thread_id, key, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(design_id, thread_id, key) DO UPDATE SET updated_at = excluded.updated_at',
    );
    for (const f of this.framesOf(id)) if (!want || want.has(f.key)) put.run(id, threadId, f.key, f.updatedAt);
  }

  /**
   * An agent adds frames, or replaces frames with the same key (which keep their place). All or
   * nothing. With `threadId`, refuses to overwrite an owner's edit that thread has not read yet.
   */
  putFrames(id: string, raw: unknown, opts: { threadId?: string } = {}): PutResult {
    const input = parseFrameInputs(raw);
    this.must(id);
    for (const f of input) this.checkAssets(id, f.html);
    const keys = input.map((f) => f.key);
    if (opts.threadId) {
      const edited = this.unseenOwnerEdits(id, opts.threadId, keys);
      if (edited.length) {
        throw new DesignInputError(
          `The owner edited ${edited.join(', ')} since you last read ${edited.length === 1 ? 'it' : 'them'}. Call get_design first and build on their edits, then put the frames again.`,
        );
      }
    }
    this.transaction(() => {
      const frames = this.framesOf(id);
      const have = new Map(frames.map((f) => [f.key, f]));
      const added = input.filter((f) => !have.has(f.key)).length;
      if (frames.length + added > DESIGN_LIMITS.frames) throw new DesignInputError(`A design holds at most ${DESIGN_LIMITS.frames} frames.`);
      let position = Math.max(-1, ...frames.map((f) => f.position));
      const now = this.now();
      for (const f of input) {
        const old = have.get(f.key);
        if (old) {
          this.db
            .prepare('UPDATE design_frames SET row_label = ?, title = ?, width = ?, height = ?, html = ?, updated_by = ?, updated_at = ? WHERE design_id = ? AND key = ?')
            .run(f.row, f.title, f.width, f.height, f.html, 'agent', now, id, f.key);
          Object.assign(old, f);
        } else {
          const at = placed(placeFrame(frames, f.row, f));
          position += 1;
          this.db
            .prepare(
              'INSERT INTO design_frames (design_id, key, row_label, title, width, height, x, y, position, html, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            )
            .run(id, f.key, f.row, f.title, f.width, f.height, at.x, at.y, position, f.html, 'agent', now);
          frames.push({ ...f, ...at, updatedBy: 'agent', updatedAt: now, position });
        }
      }
      this.db.prepare('UPDATE designs SET updated_at = ?, pushed_at = ? WHERE id = ?').run(now, now, id);
    });
    if (opts.threadId) this.markSeen(id, opts.threadId, keys);
    this.publish(id, keys);
    return { design: this.get(id)!, written: keys };
  }

  /** Take frames off a design. With `threadId` (an agent), never one the owner edited unseen. */
  deleteFrames(id: string, rawKeys: unknown, opts: { threadId?: string } = {}): DesignResponse {
    this.must(id);
    if (!Array.isArray(rawKeys) || !rawKeys.length) throw new DesignInputError('Name at least one frame key.');
    const keys = [...new Set(rawKeys.map(parseFrameKey))];
    const have = new Set(this.framesOf(id).map((f) => f.key));
    const missing = keys.filter((k) => !have.has(k));
    if (missing.length) throw new DesignNotFoundError(`No frame ${missing.join(', ')} on this design.`);
    if (opts.threadId) {
      const edited = this.unseenOwnerEdits(id, opts.threadId, keys);
      if (edited.length) throw new DesignInputError(`The owner edited ${edited.join(', ')} since you last read it. Call get_design first; ask before deleting their work.`);
    }
    this.transaction(() => {
      for (const k of keys) {
        this.db.prepare('DELETE FROM design_frames WHERE design_id = ? AND key = ?').run(id, k);
        this.db.prepare('DELETE FROM design_seen WHERE design_id = ? AND key = ?').run(id, k);
      }
      this.db.prepare('UPDATE designs SET updated_at = ? WHERE id = ?').run(this.now(), id);
    });
    this.publish(id);
    return this.get(id)!;
  }

  // -------------------------------------------------------------------------
  // The owner

  /**
   * The owner's changes to frames, all or nothing: html (refused with DesignConflictError when
   * `baseUpdatedAt` is not the frame's current version), title, place, size, taking a frame off
   * (`deleted`) and putting one back (`restore`, the app's Undo).
   */
  ownerEdit(id: string, raw: unknown): DesignResponse {
    this.must(id);
    const list = raw && typeof raw === 'object' ? (raw as UpdateDesignFramesRequest).frames : undefined;
    if (!Array.isArray(list) || !list.length) throw new DesignInputError('Send at least one frame change.');
    if (list.length > DESIGN_LIMITS.frames) throw new DesignInputError(`Send at most ${DESIGN_LIMITS.frames} frame changes.`);
    const frames = this.framesOf(id);
    const byKey = new Map(frames.map((f) => [f.key, f]));
    type Change =
      | { kind: 'delete'; key: string }
      | { kind: 'restore'; frame: Omit<DesignFrame, 'updatedBy' | 'updatedAt'> }
      | { kind: 'edit'; key: string; html?: string; title?: string; x?: number; y?: number; width?: number; height?: number };
    const changes: Change[] = [];
    const touched = new Set<string>();
    for (const c of list) {
      if (!c || typeof c !== 'object') throw new DesignInputError('Each frame change must be an object.');
      const key = parseFrameKey(c.key);
      if (touched.has(key)) throw new DesignInputError(`"${key}" is changed twice in one request.`);
      touched.add(key);
      if (c.restore !== undefined) {
        if (byKey.has(key)) throw new DesignInputError(`"${key}" is still on the design; only a frame that was taken off can be put back.`);
        const r = c.restore as unknown as Record<string, unknown>;
        const f = parseFrameInput({ ...r, key });
        changes.push({ kind: 'restore', frame: { ...f, x: coord(r.x, 'x'), y: coord(r.y, 'y') } });
        continue;
      }
      const cur = byKey.get(key);
      if (!cur) throw new DesignNotFoundError(`No frame ${key} on this design.`);
      // Someone wrote the frame since the owner's copy (their Undo of a duplicate, a delete): not taken off.
      const stale = c.baseUpdatedAt !== undefined && c.baseUpdatedAt !== cur.updatedAt;
      if (c.deleted === true) {
        if (stale) {
          const { position: _p, ...frame } = cur;
          throw new DesignConflictError(frame);
        }
        changes.push({ kind: 'delete', key });
        continue;
      }
      const edit: Extract<Change, { kind: 'edit' }> = { kind: 'edit', key };
      if (c.html !== undefined) {
        edit.html = parseFrameHtml(c.html);
        this.checkAssets(id, edit.html);
        if (stale) {
          const { position: _p, ...frame } = cur;
          throw new DesignConflictError(frame);
        }
      }
      if (c.title !== undefined) edit.title = text(c.title, 'Frame title', DESIGN_LIMITS.title);
      if (c.x !== undefined) edit.x = coord(c.x, 'x');
      if (c.y !== undefined) edit.y = coord(c.y, 'y');
      if (c.width !== undefined) edit.width = side(c.width, 'Frame width');
      if (c.height !== undefined) edit.height = side(c.height, 'Frame height', DESIGN_LIMITS.maxHeight);
      changes.push(edit);
    }
    const added = changes.filter((c) => c.kind === 'restore').length - changes.filter((c) => c.kind === 'delete').length;
    if (frames.length + added > DESIGN_LIMITS.frames) throw new DesignInputError(`A design holds at most ${DESIGN_LIMITS.frames} frames.`);
    this.transaction(() => {
      const now = this.now();
      let position = Math.max(-1, ...frames.map((f) => f.position));
      for (const c of changes) {
        if (c.kind === 'delete') {
          this.db.prepare('DELETE FROM design_frames WHERE design_id = ? AND key = ?').run(id, c.key);
          this.db.prepare('DELETE FROM design_seen WHERE design_id = ? AND key = ?').run(id, c.key);
        } else if (c.kind === 'restore') {
          const f = c.frame;
          position += 1;
          this.db
            .prepare(
              'INSERT INTO design_frames (design_id, key, row_label, title, width, height, x, y, position, html, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            )
            .run(id, f.key, f.row, f.title, f.width, f.height, f.x, f.y, position, f.html, 'owner', now);
        } else {
          const cur = byKey.get(c.key)!;
          const htmlChanged = c.html !== undefined && c.html !== cur.html;
          this.db
            .prepare('UPDATE design_frames SET html = ?, title = ?, x = ?, y = ?, width = ?, height = ?, updated_by = ?, updated_at = ? WHERE design_id = ? AND key = ?')
            .run(
              c.html ?? cur.html,
              c.title ?? cur.title,
              c.x ?? cur.x,
              c.y ?? cur.y,
              c.width ?? cur.width,
              c.height ?? cur.height,
              htmlChanged ? 'owner' : cur.updatedBy,
              htmlChanged ? now : cur.updatedAt,
              id,
              c.key,
            );
        }
      }
      this.db.prepare('UPDATE designs SET updated_at = ? WHERE id = ?').run(now, id);
    });
    this.publish(id);
    return this.get(id)!;
  }

  /** A copy of a frame under a new key, placed at the end of its row. */
  duplicateFrame(id: string, rawKey: unknown): { design: DesignResponse; key: string } {
    this.must(id);
    const key = parseFrameKey(rawKey);
    const frames = this.framesOf(id);
    const src = frames.find((f) => f.key === key);
    if (!src) throw new DesignNotFoundError(`No frame ${key} on this design.`);
    if (frames.length >= DESIGN_LIMITS.frames) throw new DesignInputError(`A design holds at most ${DESIGN_LIMITS.frames} frames.`);
    const taken = new Set(frames.map((f) => f.key));
    const base = `${key.replace(/-copy(?:-\d+)?$/, '')}-copy`.slice(0, DESIGN_LIMITS.key - 4);
    let copy = base;
    for (let n = 2; taken.has(copy); n++) copy = `${base}-${n}`;
    const at = placed(placeFrame(frames, src.row, src));
    const now = this.now();
    const position = Math.max(...frames.map((f) => f.position)) + 1;
    this.transaction(() => {
      this.db
        .prepare(
          'INSERT INTO design_frames (design_id, key, row_label, title, width, height, x, y, position, html, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(id, copy, src.row, `${src.title} copy`.slice(0, DESIGN_LIMITS.title), src.width, src.height, at.x, at.y, position, src.html, 'owner', now);
      this.db.prepare('UPDATE designs SET updated_at = ? WHERE id = ?').run(now, id);
    });
    this.publish(id);
    return { design: this.get(id)!, key: copy };
  }

  frame(id: string, key: string): DesignFrame | undefined {
    const r = this.db.prepare('SELECT * FROM design_frames WHERE design_id = ? AND key = ?').get(id, key) as Row | undefined;
    if (!r) return undefined;
    const { position: _p, ...f } = toFrame(r);
    return f;
  }

  // -------------------------------------------------------------------------
  // Images stored with a design

  /** Every `assets/<file>` the html names must be one this design has. */
  private checkAssets(id: string, html: string): void {
    // The same names designFrameDocument resolves, so a frame never names an image it cannot show.
    const missing = designRefs(html)
      .filter((ref) => ref.startsWith('assets/'))
      .map((ref) => ref.slice('assets/'.length))
      .filter((file) => !this.assetPath(id, file));
    if (missing.length) {
      throw new DesignInputError(`${[...new Set(missing)].map((f) => `assets/${f}`).join(', ')} ${missing.length === 1 ? 'is' : 'are'} not stored with this design. Upload ${missing.length === 1 ? 'it' : 'them'} first.`);
    }
  }

  /** A stored image's path: a plain file in the design's own folder, never a link (which could lead anywhere). */
  private assetPath(id: string, file: string): string | undefined {
    if (!/^g_[\w-]+$/.test(id) || !safeDesignFile(file) || file.includes('/')) return undefined;
    const folder = join(this.dir, id);
    const p = join(folder, file);
    const dirSt = lstatSync(folder, { throwIfNoEntry: false });
    const st = lstatSync(p, { throwIfNoEntry: false });
    return dirSt?.isDirectory() && st?.isFile() ? p : undefined;
  }

  /**
   * Store an image with a design. Its type comes from its bytes, never from its name; the stored
   * name is the given name (cleaned) plus a hash of the bytes, so the same image stores once.
   */
  saveAsset(id: string, name: string | undefined, data: Buffer): DesignAssetResponse {
    this.must(id);
    if (data.length > DESIGN_LIMITS.asset) throw new DesignInputError(`That image is larger than ${DESIGN_LIMITS.asset / (1024 * 1024)} MB.`);
    const mime = sniffDesignImage(data);
    if (!mime) throw new DesignInputError('Only PNG, JPEG, WebP and GIF images can be stored with a design.');
    const stem =
      String(name ?? '')
        .split('/')
        .pop()!
        .replace(/\.[A-Za-z0-9]+$/, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'image';
    const file = `${stem}-${createHash('sha256').update(data).digest('hex').slice(0, 12)}.${DESIGN_ASSET_TYPES[mime]}`;
    const dir = join(this.dir, id);
    const dest = join(dir, file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The design's folder itself, never a link to somewhere else.
    if (!lstatSync(dir).isDirectory()) throw new DesignInputError('The design has no folder for images.');
    if (!existsSync(dest)) {
      // Written beside it and moved in place: a reader never sees half an image.
      const tmp = join(dir, `.${file}.${randomBytes(4).toString('hex')}`);
      writeFileSync(tmp, data, { mode: 0o600 });
      renameSync(tmp, dest);
    }
    return { ref: `assets/${file}`, file };
  }

  assetFile(id: string, file: string): { mime: string; data: Buffer } | undefined {
    const p = this.assetPath(id, file);
    if (!p) return undefined;
    // Opened without following a link (one swapped in since the check is refused), and read no further than the cap.
    let fd: number;
    try {
      fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return undefined;
    }
    let data: Buffer;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > DESIGN_LIMITS.asset) return undefined;
      data = Buffer.alloc(st.size);
      let off = 0;
      while (off < data.length) {
        const n = readSync(fd, data, off, data.length - off, off);
        if (!n) break;
        off += n;
      }
      data = data.subarray(0, off);
    } finally {
      closeSync(fd);
    }
    const mime = sniffDesignImage(data);
    return mime ? { mime, data } : undefined;
  }
}
