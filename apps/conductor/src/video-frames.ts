// Stills from an attached video, so an agent can see what is in it: no engine can play a video,
// but every one can look at an image. Made with ffmpeg next to the video in the thread's
// attachments folder; without ffmpeg (or for a file it cannot read) there are simply none.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Enough to follow what happens in a short clip, few enough to stay cheap to look at. */
export const STILLS = 6;
/** Longest side of a still: plenty to read a label or a face. */
const STILL_SIDE = 1024;
const TIMEOUT_MS = 30_000;

/**
 * The one demuxer a video's extension allows, so ffmpeg never probes for another format: some
 * (HLS playlists, concat lists) open further local files, which would leak them into stills.
 */
export function demuxerFor(file: string): string | undefined {
  return ({ '.mov': 'mov', '.mp4': 'mov', '.m4v': 'mov', '.webm': 'matroska' } as Record<string, string>)[extname(file).toLowerCase()];
}

/** Input options that keep ffmpeg/ffprobe to this one local file in its own format. */
export function safeInput(path: string, demuxer: string): string[] {
  return ['-protocol_whitelist', 'file', '-format_whitelist', demuxer, '-f', demuxer, '-i', path];
}

/** The names the stills of `file` (a video in a thread's attachments folder) can have. */
export function stillNames(file: string): string[] {
  const stem = file.replace(/\.[^.]*$/, '');
  return Array.from({ length: STILLS }, (_, i) => `${stem}-still-${i + 1}.jpg`);
}

/** The stills of `file` that exist in `dir`, in order. */
export function existingStills(dir: string, file: string): string[] {
  return stillNames(file).filter((n) => existsSync(join(dir, n)));
}

let ffmpegMissing = false;
/** One run per video at a time: a held message and its release may ask for the same stills. */
const making = new Map<string, Promise<string[]>>();

/** Seconds of video in `path`, or undefined when ffprobe cannot tell. */
async function duration(path: string, demuxer: string): Promise<number | undefined> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', ...safeInput(path, demuxer)], {
    timeout: TIMEOUT_MS,
  });
  const s = Number.parseFloat(stdout.trim());
  return Number.isFinite(s) && s > 0 ? s : undefined;
}

/**
 * Makes the stills of the video `file` in `dir` (spread over its length) unless some exist, and
 * returns the names of those there are. Each is written under a unique dot name first: the folder
 * is copied into agents' folders and dot files are skipped there while being written. A moment
 * ffmpeg cannot grab (past a slow clip's last frame) is left out. Returns [] when ffmpeg is not
 * installed or the video cannot be read; that never fails the message.
 */
export function makeStills(dir: string, file: string): Promise<string[]> {
  const key = join(dir, file);
  const busy = making.get(key);
  if (busy) return busy;
  const job = make(dir, file).finally(() => making.delete(key));
  making.set(key, job);
  return job;
}

async function make(dir: string, file: string): Promise<string[]> {
  const have = existingStills(dir, file);
  if (have.length) return have;
  const demuxer = demuxerFor(file);
  if (ffmpegMissing || !demuxer) return [];
  const src = join(dir, file);
  const names = stillNames(file);
  let secs: number;
  try {
    secs = (await duration(src, demuxer)) ?? 0;
  } catch (err) {
    note(file, err);
    return [];
  }
  for (const [i, name] of names.entries()) {
    // Evenly inside the clip, never the very first or last frame (often black).
    const at = secs ? ((i + 0.5) / names.length) * secs : 0;
    const tmp = join(dir, `.${randomBytes(4).toString('hex')}-${name}`);
    try {
      await run(
        'ffmpeg',
        [
          '-v', 'error', '-y',
          '-ss', at.toFixed(3), ...safeInput(src, demuxer),
          '-frames:v', '1',
          '-vf', `scale='min(${STILL_SIDE},iw)':'min(${STILL_SIDE},ih)':force_original_aspect_ratio=decrease`,
          '-q:v', '3',
          tmp,
        ],
        { timeout: TIMEOUT_MS },
      );
      if (existsSync(tmp)) renameSync(tmp, join(dir, name));
    } catch (err) {
      note(file, err);
      if (ffmpegMissing) break;
    } finally {
      rmSync(tmp, { force: true });
    }
    // Without a duration there is only the one still at the start.
    if (!secs) break;
  }
  return existingStills(dir, file);
}

function note(file: string, err: unknown): void {
  if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
    if (!ffmpegMissing) console.warn('[stills] ffmpeg/ffprobe not found: agents get attached videos without stills');
    ffmpegMissing = true;
  } else {
    console.warn(`[stills] ${file}: ${(err as Error).message.split('\n')[0]}`);
  }
}
