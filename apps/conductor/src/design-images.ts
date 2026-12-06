// Images from the web that designs draw, as the conductor fetches them for the app (the artboard,
// covers, an export) and for its own renders: one place, so the whole conductor fetches only a few
// at once, holds a bounded number of bytes while it does, refuses more waiting than it can serve
// (busy: the asker tries again in a moment), and keeps what it just fetched for a short while, so
// the artboard, the covers and an export a moment later do not fetch the same image three times.
//
// And which images a design draws, kept per state of the design: the app asks for each of its images
// one by one, and reading and tokenising every frame of a large design for each would hold up the
// conductor for a tenth of a second at a time.

import { fetchImage, WebImageError, type ByteBudget, type FetchedImage } from './design-render.ts';

/** Too many fetches waiting already: try again in a moment (HTTP 503 with Retry-After). */
export class WebImageBusyError extends WebImageError {
  constructor() {
    super('Busy fetching other images: try again in a moment.', false);
  }
}

export interface WebImagesOptions {
  /** How one image is fetched (fetchImage with the renderer's checks; tests stand in for the web). */
  fetch?(url: string, signal: AbortSignal, budget: ByteBudget): Promise<FetchedImage>;
  /** Fetches running at once, conductor-wide. */
  atOnce?: number;
  /** Fetches waiting for a turn; one more is refused as busy (renders wait regardless). */
  waitingMax?: number;
  /** Bytes all running fetches may hold together. */
  bytesInFlight?: number;
  /** Bytes of fetched images kept for askers that come soon after. */
  cacheBytes?: number;
  /** How long a fetched image is kept. */
  cacheMs?: number;
  now?(): number;
}

interface Shared {
  promise: Promise<FetchedImage>;
  stop: AbortController;
  /** Askers still waiting for it: when the last goes away, the fetch is stopped. */
  askers: number;
}

export class WebImages {
  private readonly opts: Required<Omit<WebImagesOptions, 'fetch' | 'now'>>;
  private readonly fetchOne: NonNullable<WebImagesOptions['fetch']>;
  private readonly now: () => number;
  private running = 0;
  private readonly waiting: Array<{ go: () => void; counted: boolean }> = [];
  private counted = 0;
  private readonly inFlight: ByteBudget;
  private readonly shared = new Map<string, Shared>();
  /** url → image and when it goes, oldest first. */
  private readonly cache = new Map<string, { image: FetchedImage; until: number }>();
  private cached = 0;

  constructor(opts: WebImagesOptions = {}) {
    this.opts = {
      atOnce: opts.atOnce ?? 4,
      waitingMax: opts.waitingMax ?? 24,
      bytesInFlight: opts.bytesInFlight ?? 64 * 1024 * 1024,
      cacheBytes: opts.cacheBytes ?? 48 * 1024 * 1024,
      cacheMs: opts.cacheMs ?? 60_000,
    };
    this.fetchOne = opts.fetch ?? ((url, signal, budget) => fetchImage(url, { signal, budget }));
    this.now = opts.now ?? Date.now;
    this.inFlight = { left: this.opts.bytesInFlight };
  }

  /** Bytes kept now (for tests and bounds). */
  get cachedBytes(): number {
    return this.cached;
  }

  /** Fetches running and waiting now (for tests). */
  get load(): { running: number; waiting: number } {
    return { running: this.running, waiting: this.waiting.length };
  }

  /**
   * The image at `url`: kept from a moment ago, the same fetch another asker started, or a new one in
   * its turn. `wait`: wait for a turn however many wait (a render, which has its own bounds); else
   * busy (WebImageBusyError) when too many wait already. `budget`: the asker's own bytes (a render's),
   * which this image counts against. Failures are WebImageError (permanent or not).
   */
  async get(url: string, opts: { signal?: AbortSignal; wait?: boolean; budget?: ByteBudget } = {}): Promise<FetchedImage> {
    opts.signal?.throwIfAborted();
    const kept = this.cache.get(url);
    let image: FetchedImage;
    if (kept && kept.until > this.now()) {
      // Freshest last: what is used goes last.
      this.cache.delete(url);
      this.cache.set(url, kept);
      image = kept.image;
    } else {
      if (kept) this.forget(url);
      image = await this.join(url, opts);
    }
    if (opts.budget) {
      opts.budget.left -= image.data.length;
      if (opts.budget.left < 0) throw new WebImageError('The images of this render are too large together.', false);
    }
    return image;
  }

  private join(url: string, opts: { signal?: AbortSignal; wait?: boolean }): Promise<FetchedImage> {
    let s = this.shared.get(url);
    if (!s) {
      const stop = new AbortController();
      const promise = this.turn(stop.signal, opts.wait ?? false)
        .then((done) => this.fetchCounted(url, stop.signal).finally(done))
        .then((image) => {
          this.keep(url, image);
          return image;
        })
        .catch((err: unknown) => {
          if (err instanceof WebImageError) throw err;
          // A dropped connection, a timeout, the last asker gone: may well work next time.
          throw new WebImageError((err as Error)?.message ?? String(err), false);
        })
        .finally(() => {
          if (this.shared.get(url) === s) this.shared.delete(url);
        });
      // Nobody may be listening when the last asker went away.
      promise.catch(() => undefined);
      s = { promise, stop, askers: 0 };
      this.shared.set(url, s);
    }
    const mine = s;
    mine.askers += 1;
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      mine.askers -= 1;
      if (mine.askers === 0) {
        // Out of the list at once: whoever asks next starts a fetch of their own, not this stopped one.
        if (this.shared.get(url) === mine) this.shared.delete(url);
        mine.stop.abort(new WebImageError('No one waits for the image any more.', false));
      }
    };
    const signal = opts.signal;
    if (!signal) return mine.promise.finally(leave);
    return new Promise<FetchedImage>((resolve, reject) => {
      const onAbort = () => {
        leave();
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      mine.promise.then(resolve, reject).finally(() => {
        signal.removeEventListener('abort', onAbort);
        leave();
      });
    });
  }

  /** A fetch with every byte it takes in counted against the bytes all running fetches may hold. */
  private async fetchCounted(url: string, signal: AbortSignal): Promise<FetchedImage> {
    const shared = this.inFlight;
    let used = 0;
    const budget: ByteBudget = {
      get left() {
        return shared.left;
      },
      set left(v: number) {
        used += shared.left - v;
        shared.left = v;
      },
    };
    try {
      return await this.fetchOne(url, signal, budget);
    } finally {
      shared.left += used;
    }
  }

  /** Waits for a turn; answers the function that gives it back. */
  private turn(signal: AbortSignal, wait: boolean): Promise<() => void> {
    const done = () => {
      this.running -= 1;
      const next = this.waiting.shift();
      if (next) {
        if (next.counted) this.counted -= 1;
        next.go();
      }
    };
    if (this.running < this.opts.atOnce) {
      this.running += 1;
      return Promise.resolve(done);
    }
    if (!wait && this.counted >= this.opts.waitingMax) return Promise.reject(new WebImageBusyError());
    return new Promise((resolve, reject) => {
      const entry = {
        counted: !wait,
        go: () => {
          signal.removeEventListener('abort', onAbort);
          this.running += 1;
          resolve(done);
        },
      };
      const onAbort = () => {
        const at = this.waiting.indexOf(entry);
        if (at >= 0) {
          this.waiting.splice(at, 1);
          if (entry.counted) this.counted -= 1;
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (entry.counted) this.counted += 1;
      this.waiting.push(entry);
    });
  }

  private keep(url: string, image: FetchedImage): void {
    if (image.data.length > this.opts.cacheBytes) return;
    this.forget(url);
    this.cache.set(url, { image, until: this.now() + this.opts.cacheMs });
    this.cached += image.data.length;
    // Oldest out first, the expired ones with them.
    const now = this.now();
    for (const [old, e] of this.cache) {
      if (this.cached <= this.opts.cacheBytes && e.until > now) break;
      this.forget(old);
    }
  }

  private forget(url: string): void {
    const e = this.cache.get(url);
    if (!e) return;
    this.cache.delete(url);
    this.cached -= e.image.data.length;
  }
}

/**
 * Which images from the web each design draws, kept per state of the design (its updatedAt, which
 * every change of a frame moves) and kit version, so asking whether it draws one is a lookup. A few
 * designs are kept, the one used last kept longest.
 */
export class OutsideImageNames {
  private readonly kept = new Map<string, { state: string; names: ReadonlySet<string> }>();
  private readonly max: number;

  constructor(max = 32) {
    this.max = max;
  }

  /** Whether the design in `state` names `url`; `names` reads them when this state is new here. */
  has(designId: string, state: string, url: string, names: () => Iterable<string>): boolean {
    let e = this.kept.get(designId);
    if (e?.state !== state) e = { state, names: new Set(names()) };
    this.kept.delete(designId);
    this.kept.set(designId, e);
    while (this.kept.size > this.max) this.kept.delete(this.kept.keys().next().value!);
    return e.names.has(url);
  }

  forget(designId: string): void {
    this.kept.delete(designId);
  }
}
