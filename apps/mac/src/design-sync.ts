// A design's frames as this app instance shows and changes them, kept apart from React and the DOM
// so it can be tested against the conductor's own store: the owner's changes shown at once and saved
// one after another, the conductor's answers put in order, and undo that never writes over anyone.
//
// Order: the design's updatedAt grows with every change on the conductor, so of two states the one
// with the larger updatedAt is the newer. An answer older than what is shown (a slow GET that started
// before a save) is dropped; a notice of a newer state that comes while a save is on its way is kept
// and fetched once the saves are done (the save's own answer may already hold it).
//
// Undo: a step that changed a frame's html (or took a frame off, or made one) remembers the stamp
// (the frame's updatedAt) each side of it has as this instance's own saves left it. Undoing or
// redoing it is allowed only while the frame still has that stamp, and the conductor is asked to
// check it too (baseUpdatedAt, for html and for taking a frame off); anything else means someone
// wrote the frame meanwhile, and the frame's html steps leave the history.

import type { DesignFrame, DesignResponse, DesignSummary, UpdateDesignFramesRequest } from '@crew/protocol';

export type FrameChange = UpdateDesignFramesRequest['frames'][number];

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
  /**
   * For frames whose html (or presence) the step changes: the stamp each one has with the design at
   * that side of the step, as this instance's own saves left it (null: not on the design). Filled in
   * as the saves are answered; a side without its stamp cannot be gone back to.
   */
  stamps?: { before: Map<string, number | null>; after: Map<string, number | null> };
  /**
   * Where steps were that someone else's change took out of the history: ⌘Z (or ⇧⌘Z) reaching it
   * tells the owner why nothing is taken back, rather than doing nothing, or an older step, unasked.
   */
  dropped?: true;
}

/** Undo and redo for one design. A frame someone else wrote drops the steps that would undo its html. */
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

  /** The step to take back; a dropped one's place is used up (it has nothing to redo). */
  undo(): HistoryStep | undefined {
    const step = this.done.pop();
    if (step && !step.dropped) this.undone.push(step);
    return step;
  }

  redo(): HistoryStep | undefined {
    const step = this.undone.pop();
    if (step && !step.dropped) this.done.push(step);
    return step;
  }

  get canUndo(): boolean {
    return this.done.length > 0;
  }

  get canRedo(): boolean {
    return this.undone.length > 0;
  }

  /**
   * A save left `key` at `stamp` with the design at side `side` of `step`. That is also the state at
   * the neighbouring side of the next step touching the frame's html (after this one) or the one
   * before: the frame is where both meet, so both remember the stamp.
   */
  link(step: HistoryStep, side: 'before' | 'after', key: string, stamp: number | null): void {
    step.stamps ??= { before: new Map(), after: new Map() };
    step.stamps[side].set(key, stamp);
    // In time: done oldest first, then undone from the one undone last (the earliest of them).
    const line = [...this.done, ...[...this.undone].reverse()];
    const at = line.indexOf(step);
    if (at < 0) return;
    const touches = (s: HistoryStep) => s.before.concat(s.after).some((f) => f.key === key && (f.html !== undefined || f.frame !== undefined));
    const by = side === 'after' ? 1 : -1;
    for (let i = at + by; i >= 0 && i < line.length; i += by) {
      const other = line[i]!;
      if (!touches(other)) continue;
      other.stamps ??= { before: new Map(), after: new Map() };
      other.stamps[side === 'after' ? 'before' : 'after'].set(key, stamp);
      break;
    }
  }

  /**
   * Someone else (an agent, a teammate) wrote these frames: undoing an older text edit would overwrite
   * their work. The steps go; with `mark` (the owner has not been told) one marker stays where they
   * were, so ⌘Z there says why instead of quietly doing nothing.
   */
  forgetHtml(keys: readonly string[], mark = true): void {
    if (!keys.length) return;
    const hit = (s: HistoryStep) => s.before.concat(s.after).some((f) => keys.includes(f.key) && (f.html !== undefined || f.frame !== undefined));
    const drop = (list: HistoryStep[]) => {
      const out: HistoryStep[] = [];
      for (const s of list) {
        if (!hit(s)) out.push(s);
        else if (mark && !out.at(-1)?.dropped) out.push({ label: s.label, before: [], after: [], dropped: true });
      }
      return out;
    };
    this.done = drop(this.done);
    this.undone = drop(this.undone);
  }
}

/**
 * The frames someone else changed between two states from the server: html this app instance did
 * not write (a new updatedAt that is not one of its own saves), or a frame put on or taken off by
 * someone else. `before` is each frame's updatedAt as last seen (undefined: the first load, nothing
 * to compare); `gone` are frames this instance itself just took off. A frame that was only moved or
 * renamed by this instance gets no pass: its html may still have been written by someone else.
 */
export function framesChangedElsewhere(
  before: ReadonlyMap<string, number> | undefined,
  after: readonly Pick<DesignFrame, 'key' | 'updatedAt'>[],
  own: (key: string, updatedAt: number) => boolean,
  gone: ReadonlySet<string> = new Set(),
): string[] {
  if (!before) return [];
  const out: string[] = [];
  const now = new Set<string>();
  for (const f of after) {
    now.add(f.key);
    if (before.get(f.key) !== f.updatedAt && !own(f.key, f.updatedAt)) out.push(f.key);
  }
  for (const key of before.keys()) if (!now.has(key) && !gone.has(key)) out.push(key);
  return out;
}

/** A history side as the changes that bring the design to it. */
export function changesFor(states: readonly FrameState[]): FrameChange[] {
  return states.map((s) => {
    if (s.frame === null) return { key: s.key, deleted: true };
    if (s.frame) {
      const { updatedAt: _a, updatedBy: _b, ...restore } = s.frame;
      return { key: s.key, restore };
    }
    const c: FrameChange = { key: s.key };
    if (s.x !== undefined) c.x = s.x;
    if (s.y !== undefined) c.y = s.y;
    if (s.title !== undefined) c.title = s.title;
    if (s.html !== undefined) c.html = s.html;
    return c;
  });
}

/** A frame as it is after a change (deleted: undefined). */
function applied(frame: DesignFrame | undefined, c: FrameChange): DesignFrame | undefined {
  if (c.deleted) return undefined;
  if (c.restore) return frame ?? { ...c.restore, updatedBy: 'owner', updatedAt: 0 };
  if (!frame) return undefined;
  const next: DesignFrame = { ...frame };
  if (c.x !== undefined) next.x = c.x;
  if (c.y !== undefined) next.y = c.y;
  if (c.title !== undefined) next.title = c.title;
  if (c.width !== undefined) next.width = c.width;
  if (c.height !== undefined) next.height = c.height;
  if (c.html !== undefined) {
    next.html = c.html;
    next.updatedBy = 'owner';
  }
  return next;
}

/** A change that needs the frame's stamp: its html, or whether it is on the design at all. */
const stamped = (c: FrameChange) => c.html !== undefined || c.deleted === true || c.restore !== undefined;

// ---------------------------------------------------------------------------

export interface SyncAnswer<T> {
  status: number;
  json: T & { error?: string; frame?: DesignFrame };
}

export interface DesignSyncDeps {
  request<T>(method: 'GET' | 'PATCH' | 'POST', path: string, body?: unknown): Promise<SyncAnswer<T>>;
  /** The design as shown now (undefined: not open). */
  shown(id: string): DesignResponse | undefined;
  /** Show the design so (its frames and summary). */
  show(id: string, design: DesignResponse): void;
  /** A save started (1) or ended (-1). */
  saving(delta: 1 | -1): void;
  /** A load started, or ended (with what went wrong, or null). */
  loading(id: string, on: boolean, error?: string | null): void;
  /** A quiet note to the owner (a toast). */
  tell(note: { title: string; description?: string; error?: boolean }): void;
  /** Runs `fn` after `ms` (a refetch after several notices in a row is one). */
  later(fn: () => void, ms: number): void;
}

interface Track {
  /** updatedAt of the newest state from the server applied (-Infinity: none since the last restart). */
  rev: number;
  /** The newest updatedAt a notice told of. */
  heard: number;
  /** Each frame's stamp in that state (undefined: never loaded). */
  stamps: Map<string, number> | undefined;
  /** That state as the server sent it, without the changes still on their way. */
  last: DesignResponse | undefined;
  /** Stamps this instance's own saves produced, per frame (only those not older than the frame's current one). */
  own: Map<string, Set<number>>;
  /** Frames with a change on its way, and how many: their local copy wins over an answer. */
  pending: Map<string, number>;
  /**
   * Frames whose html (or presence) a request on its way right now writes: an answer that crosses it
   * may already show its stamp, before this instance knows the stamp is its own. Its own answer, or a
   * refusal (409), settles who wrote the frame.
   */
  writing: Map<string, number>;
  /** Saves (and duplicates) one after another. */
  queue: Promise<unknown>;
  /** Saves queued or on their way. */
  busy: number;
  loading: Promise<void> | null;
  refetchAt: number;
}

export class DesignSync {
  private readonly deps: DesignSyncDeps;
  private readonly tracks = new Map<string, Track>();
  private readonly histories = new Map<string, DesignHistory>();
  /** Bumped on a fresh start (reconnect): loads asked for before it are dropped. */
  private epoch = 0;

  constructor(deps: DesignSyncDeps) {
    this.deps = deps;
  }

  private track(id: string): Track {
    let t = this.tracks.get(id);
    if (!t) {
      t = { rev: -Infinity, heard: -Infinity, stamps: undefined, last: undefined, own: new Map(), pending: new Map(), writing: new Map(), queue: Promise.resolve(), busy: 0, loading: null, refetchAt: 0 };
      this.tracks.set(id, t);
    }
    return t;
  }

  /** One history per design for this session: it outlives the page, so the chat opening or closing keeps it. */
  history(id: string): DesignHistory {
    let h = this.histories.get(id);
    if (!h) this.histories.set(id, (h = new DesignHistory()));
    return h;
  }

  /** The design is no longer open: what was kept for it goes (not while a save is on its way). */
  drop(id: string): void {
    const t = this.tracks.get(id);
    if (t && (t.busy || t.loading)) return;
    this.tracks.delete(id);
    this.histories.delete(id);
  }

  /** Resolves once the saves queued for a design now are through (whatever their outcome). */
  idle(id: string): Promise<void> {
    return this.tracks.get(id)?.queue.then(() => undefined) ?? Promise.resolve();
  }

  /** Designs kept now (for tests and bounds). */
  get size(): number {
    return this.tracks.size;
  }

  /** After a reconnect: any state the server sends next is taken as it is (its clock may have started over). */
  restart(): void {
    this.epoch += 1;
    for (const t of this.tracks.values()) {
      t.rev = -Infinity;
      t.heard = -Infinity;
      t.loading = null;
    }
  }

  private isOwn(t: Track, key: string, stamp: number): boolean {
    return t.own.get(key)?.has(stamp) ?? false;
  }

  private addOwn(t: Track, key: string, stamp: number): void {
    const set = t.own.get(key) ?? new Set<number>();
    set.add(stamp);
    t.own.set(key, set);
  }

  /**
   * A state from the server, shown when it is not older than what is shown, with the owner's changes
   * still on their way kept on top. Frames whose html someone else wrote meanwhile leave the history.
   * `gone`: frames this instance's own request took off. Answers whether it was applied.
   */
  apply(id: string, d: DesignResponse, opts: { gone?: ReadonlySet<string> } = {}): boolean {
    const t = this.track(id);
    if (d.updatedAt < t.rev) return false;
    const elsewhere = framesChangedElsewhere(t.stamps, d.frames, (key, at) => this.isOwn(t, key, at) || t.writing.has(key), new Set([...(opts.gone ?? []), ...t.writing.keys()]));
    this.history(id).forgetHtml(elsewhere);
    t.stamps = new Map(d.frames.map((f) => [f.key, f.updatedAt]));
    t.rev = d.updatedAt;
    t.last = d;
    // Own stamps older than a frame's current one can never be its stamp again (stamps only grow).
    for (const [key, set] of t.own) {
      const now = t.stamps.get(key);
      if (now === undefined) t.own.delete(key);
      else for (const s of set) if (s < now) set.delete(s);
    }
    this.showWithPending(id, d);
    return true;
  }

  /** After a hold is let go: the newest state known from the server, with what is still on its way. */
  private reshow(id: string): void {
    const t = this.tracks.get(id);
    if (t?.last) this.showWithPending(id, t.last);
  }

  /** The server's state with the frames that have a change on its way as they are shown now. */
  private showWithPending(id: string, d: DesignResponse): void {
    const t = this.track(id);
    const here = this.deps.shown(id);
    let frames = d.frames;
    if (here && t.pending.size) {
      const mineNow = new Map(here.frames.map((f) => [f.key, f]));
      frames = d.frames.filter((f) => !t.pending.has(f.key) || mineNow.has(f.key)).map((f) => (t.pending.has(f.key) ? mineNow.get(f.key)! : f));
      // A frame restored here and not on the server yet stays too.
      for (const f of here.frames) if (t.pending.has(f.key) && !frames.some((x) => x.key === f.key)) frames.push(f);
    }
    this.deps.show(id, { ...d, frames, frameCount: frames.length });
  }

  /** The design with its frames and kit (again, with `fresh`). */
  load(id: string, opts: { fresh?: boolean } = {}): Promise<void> {
    const t = this.track(id);
    if (t.loading) return t.loading;
    if (this.deps.shown(id) && !opts.fresh) return Promise.resolve();
    const epoch = this.epoch;
    this.deps.loading(id, true);
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const r = await this.deps.request<DesignResponse>('GET', `/api/designs/${encodeURIComponent(id)}`);
        if (epoch !== this.epoch) return;
        if (r.status >= 400 || r.json.error) throw new Error(r.json.error ?? `HTTP ${r.status}`);
        this.apply(id, r.json);
        this.deps.loading(id, false, null);
      } catch (err) {
        if (epoch === this.epoch) this.deps.loading(id, false, (err as Error).message);
      } finally {
        if (t.loading === run) t.loading = null;
        this.settle(id);
      }
    })();
    t.loading = run;
    return run;
  }

  /** A notice that the design changed on the conductor (`frames`: an agent wrote those). */
  heard(summary: DesignSummary, frames: readonly string[] = []): void {
    const id = summary.id;
    if (!this.deps.shown(id)) return;
    const t = this.track(id);
    // An agent wrote frames: undoing an older text edit of those would overwrite its work.
    this.history(id).forgetHtml(frames);
    t.heard = Math.max(t.heard, summary.updatedAt);
    this.settle(id);
  }

  /** A newer state was told of than is shown: fetched once no save is on its way (one fetch for several notices). */
  private settle(id: string): void {
    const t = this.tracks.get(id);
    if (!t || t.busy || t.loading || t.heard <= t.rev || t.refetchAt) return;
    t.refetchAt = Date.now();
    this.deps.later(() => {
      t.refetchAt = 0;
      if (!t.busy && t.heard > t.rev) void this.load(id, { fresh: true });
      else this.settle(id);
    }, 120);
  }

  private hold(t: Track, keys: readonly string[], by: 1 | -1): void {
    for (const k of keys) {
      const n = (t.pending.get(k) ?? 0) + by;
      if (n > 0) t.pending.set(k, n);
      else t.pending.delete(k);
    }
  }

  /** Whether a step may go from side `from`: each frame it rewrites still has the stamp this instance left it with. */
  private stepFits(t: Track, step: HistoryStep, from: 'before' | 'after', keys: readonly string[]): string[] {
    const bad: string[] = [];
    for (const key of keys) {
      const expected = step.stamps?.[from].get(key);
      const now = t.stamps?.get(key);
      const ok = expected === null ? now === undefined : expected !== undefined && now === expected;
      if (!ok) bad.push(key);
    }
    return bad;
  }

  /** The owner made a change: kept for ⌘Z, shown at once, then saved. */
  commit(id: string, step: HistoryStep): Promise<boolean> {
    step.stamps ??= { before: new Map(), after: new Map() };
    this.history(id).push(step);
    return this.save(id, changesFor(step.after), { step, to: 'after' });
  }

  /** ⌘Z (back) or ⇧⌘Z: the step's other side, if no one wrote its frames meanwhile. */
  replay(id: string, back: boolean): Promise<boolean> {
    const h = this.history(id);
    const step = back ? h.undo() : h.redo();
    if (!step) return Promise.resolve(false);
    if (step.dropped) {
      this.deps.tell({ title: `Cannot ${back ? 'undo' : 'redo'} that`, description: 'Someone changed the frame since. It shows their version.' });
      return Promise.resolve(false);
    }
    const from = back ? 'after' : 'before';
    const to = back ? 'before' : 'after';
    const t = this.track(id);
    const keys = step[to].filter((s) => s.html !== undefined || s.frame !== undefined).map((s) => s.key);
    // Nothing of these frames on its way: checked now, so a step that no longer fits changes nothing on screen.
    if (!keys.some((k) => t.pending.has(k))) {
      const bad = this.stepFits(t, step, from, keys);
      if (bad.length) {
        this.refuse(id, step, bad);
        return Promise.resolve(false);
      }
    }
    return this.save(id, changesFor(step[to]), { step, from, to });
  }

  /** A step that would write over someone's work: out of the history, and the owner is told. */
  private refuse(id: string, step: HistoryStep, keys: readonly string[]): void {
    this.history(id).forgetHtml(keys, false);
    this.deps.tell({ title: `Cannot ${step.label === 'Duplicate' ? 'take back the duplicate' : 'undo that'}`, description: 'Someone changed the frame since. It shows their version.' });
  }

  /** Changes without a history step (the app's own, e.g. a rename from elsewhere). */
  change(id: string, changes: FrameChange[]): Promise<boolean> {
    return this.save(id, changes, {});
  }

  /**
   * Shows changes at once and saves them after the ones before. A fresh change (no `from`) is based
   * on the stamp the frame had when the owner made it, or on this instance's own later save of it;
   * an undo or redo on the stamp its step remembers (and goes only while the frame still has it).
   * Resolves false when the change did not go through.
   */
  private save(id: string, changes: FrameChange[], ctx: { step?: HistoryStep; from?: 'before' | 'after'; to?: 'before' | 'after' }): Promise<boolean> {
    const here = this.deps.shown(id);
    if (!here || !changes.length) return Promise.resolve(true);
    const t = this.track(id);
    const byKey = new Map(here.frames.map((f) => [f.key, f]));
    // What the owner saw when they made it: the base of a fresh change.
    const started = new Map(changes.filter(stamped).map((c) => [c.key, byKey.get(c.key)?.updatedAt ?? null]));
    let frames = [...here.frames];
    for (const c of changes) {
      const at = frames.findIndex((f) => f.key === c.key);
      const next = applied(at >= 0 ? frames[at] : undefined, c);
      if (at >= 0 && next) frames[at] = next;
      else if (at >= 0) frames.splice(at, 1);
      else if (next) frames = [...frames, next];
    }
    this.deps.show(id, { ...here, frames, frameCount: frames.length });
    this.deps.saving(1);
    const keys = changes.map((c) => c.key);
    this.hold(t, keys, 1);
    t.busy += 1;
    let released = false;
    // Each change lets go of its hold once, whatever happens (a second release would take the next save's).
    const release = () => {
      if (released) return;
      released = true;
      this.hold(t, keys, -1);
    };
    const run = async (): Promise<boolean> => {
      try {
        const body: FrameChange[] = [];
        const bad: string[] = [];
        for (const c of changes) {
          if (!stamped(c)) {
            body.push(c);
            continue;
          }
          const now = t.stamps?.get(c.key);
          let base: number | null | undefined;
          if (!ctx.from) {
            const start = started.get(c.key);
            base = now !== undefined && this.isOwn(t, c.key, now) ? now : start;
          } else {
            if (this.stepFits(t, ctx.step!, ctx.from, [c.key]).length) {
              bad.push(c.key);
              continue;
            }
            base = ctx.step!.stamps![ctx.from].get(c.key);
          }
          body.push(c.restore || base === null || base === undefined ? c : { ...c, baseUpdatedAt: base });
        }
        if (bad.length && ctx.step) this.refuse(id, ctx.step, bad);
        if (!body.length) {
          release();
          this.reshow(id);
          return false;
        }
        const writes = body.filter(stamped).map((c) => c.key);
        for (const k of writes) t.writing.set(k, (t.writing.get(k) ?? 0) + 1);
        let r: SyncAnswer<DesignResponse>;
        try {
          r = await this.deps.request<DesignResponse>('PATCH', `/api/designs/${encodeURIComponent(id)}/frames`, { frames: body } satisfies UpdateDesignFramesRequest);
        } finally {
          for (const k of writes) {
            const n = (t.writing.get(k) ?? 1) - 1;
            if (n > 0) t.writing.set(k, n);
            else t.writing.delete(k);
          }
        }
        release();
        if (r.status === 409) {
          const theirs = r.json.frame;
          this.history(id).forgetHtml(theirs ? [theirs.key] : keys, false);
          const shown = this.deps.shown(id);
          if (theirs && shown) this.deps.show(id, { ...shown, frames: shown.frames.map((f) => (f.key === theirs.key ? theirs : f)) });
          this.deps.tell({ title: 'This frame changed meanwhile', description: theirs ? `${theirs.title} shows the newer version now.` : 'The newer version is shown now.' });
          await this.load(id, { fresh: true });
          return false;
        }
        if (r.status >= 400 || r.json.error) throw new Error(r.json.error ?? `HTTP ${r.status}`);
        const gone = new Set<string>();
        const history = this.history(id);
        for (const c of body) {
          if (!stamped(c)) continue;
          // A fresh change was based on this stamp: the side it left.
          if (!ctx.from && ctx.step && c.baseUpdatedAt !== undefined) history.link(ctx.step, 'before', c.key, c.baseUpdatedAt);
          if (c.deleted) {
            gone.add(c.key);
            if (ctx.step) history.link(ctx.step, ctx.to!, c.key, null);
            continue;
          }
          const f = r.json.frames.find((x) => x.key === c.key);
          if (!f) continue;
          this.addOwn(t, f.key, f.updatedAt);
          if (ctx.step) history.link(ctx.step, ctx.to!, c.key, f.updatedAt);
        }
        // An older answer than what is shown (a GET that crossed this save) is not applied, but the hold
        // is gone now: the newest state is shown again, or the screen would keep this change over theirs.
        if (!this.apply(id, r.json, { gone })) this.reshow(id);
        return !bad.length;
      } catch (err) {
        release();
        // Whatever this change was, the history cannot count on it: its frames' html steps go.
        this.history(id).forgetHtml(
          changes.filter(stamped).map((c) => c.key),
          false,
        );
        this.deps.tell({ title: 'Could not save the change', description: (err as Error).message, error: true });
        await this.load(id, { fresh: true });
        return false;
      } finally {
        this.deps.saving(-1);
        t.busy -= 1;
        this.settle(id);
      }
    };
    const p = t.queue.then(run);
    t.queue = p.catch(() => undefined);
    return p;
  }

  /** A copy of a frame beside it, after the saves before it; answers the copy as the server made it. */
  duplicate(id: string, key: string): Promise<DesignFrame | null> {
    const t = this.track(id);
    t.busy += 1;
    const run = async (): Promise<DesignFrame | null> => {
      try {
        const r = await this.deps.request<DesignResponse & { key: string }>('POST', `/api/designs/${encodeURIComponent(id)}/frames/${encodeURIComponent(key)}/duplicate`);
        if (r.status >= 400 || r.json.error) throw new Error(r.json.error ?? `HTTP ${r.status}`);
        const copy = r.json.frames.find((f) => f.key === r.json.key);
        if (!copy) throw new Error('The copy is missing from the answer.');
        this.addOwn(t, copy.key, copy.updatedAt);
        // Nothing of the copy is shown before this answer: an older answer not applied leaves a newer state
        // on screen, which holds the copy too (stamps only grow).
        this.apply(id, r.json);
        return copy;
      } catch (err) {
        this.deps.tell({ title: 'Could not duplicate the frame', description: (err as Error).message, error: true });
        return null;
      } finally {
        t.busy -= 1;
        this.settle(id);
      }
    };
    const p = t.queue.then(run);
    t.queue = p.catch(() => undefined);
    return p;
  }

  /** Copies this instance made (duplicate answers them): Undo takes them off again, only while no one changed them. */
  pushCopies(id: string, copies: readonly DesignFrame[]): void {
    if (!copies.length) return;
    this.history(id).push({
      label: 'Duplicate',
      before: copies.map((f) => ({ key: f.key, frame: null })),
      after: copies.map((f) => ({ key: f.key, frame: f })),
      stamps: { before: new Map(copies.map((f) => [f.key, null])), after: new Map(copies.map((f) => [f.key, f.updatedAt])) },
    });
  }
}
