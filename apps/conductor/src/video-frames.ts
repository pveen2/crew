// Stills from an attached video, so an agent can see what is in it: no engine can play a video,
// but every one can look at an image. Made with ffmpeg next to the video in the thread's
// attachments folder; without ffmpeg (or for a file it cannot read) there are simply none.

import { execFile } from 'node:child_process';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Enough to follow what happens in a short clip, few enough to stay cheap to look at. */
export const STILLS = 6;
/** Longest side of a still: plenty to read a label or a face. */
const STILL_SIDE = 1024;
const TIMEOUT_MS = 30_000;

/** The stills of `file` (a video in a thread's attachments folder), by name. */
export function stillNames(file: string): string[] {
  const stem = file.replace(/\.[^.]*$/, '');
  return Array.from({ length: STILLS }, (_, i) => `${stem}-still-${i + 1}.jpg`);
}

/** The stills of `file` that exist in `dir`: all of them, or none. */
export function existingStills(dir: string, file: string): string[] {
  const names = stillNames(file);
  return names.every((n) => existsSync(join(dir, n))) ? names : [];
}

let ffmpegMissing = false;

/** Seconds of video in `path`, or undefined when ffprobe cannot tell. */
async function duration(path: string): Promise<number | undefined> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path], {
    timeout: TIMEOUT_MS,
  });
  const s = Number.parseFloat(stdout.trim());
  return Number.isFinite(s) && s > 0 ? s : undefined;
}

/**
 * Makes the stills of the video `file` in `dir` (spread over its length) unless they exist, and
 * returns their names. Each is written under a dot name first: the folder is copied into agents'
 * folders and dot files are skipped there while being written. Returns [] when ffmpeg is not
 * installed or the video cannot be read; that never fails the message.
 */
export async function makeStills(dir: string, file: string): Promise<string[]> {
  const have = existingStills(dir, file);
  if (have.length) return have;
  if (ffmpegMissing) return [];
  const src = join(dir, file);
  const names = stillNames(file);
  try {
    const secs = (await duration(src)) ?? 0;
    for (const [i, name] of names.entries()) {
      // Evenly inside the clip, never the very first or last frame (often black).
      const at = secs ? ((i + 0.5) / names.length) * secs : 0;
      const tmp = join(dir, `.${name}`);
      await run(
        'ffmpeg',
        [
          '-v', 'error', '-y',
          '-ss', at.toFixed(3), '-i', src,
          '-frames:v', '1',
          '-vf', `scale='min(${STILL_SIDE},iw)':'min(${STILL_SIDE},ih)':force_original_aspect_ratio=decrease`,
          '-q:v', '3',
          tmp,
        ],
        { timeout: TIMEOUT_MS },
      );
      if (!existsSync(tmp)) throw new Error(`ffmpeg wrote no still at ${at.toFixed(1)}s`);
      renameSync(tmp, join(dir, name));
    }
    return names;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      ffmpegMissing = true;
      console.warn('[stills] ffmpeg/ffprobe not found: agents get attached videos without stills');
    } else {
      console.warn(`[stills] ${file}: ${(err as Error).message.split('\n')[0]}`);
    }
    for (const n of names) {
      rmSync(join(dir, n), { force: true });
      rmSync(join(dir, `.${n}`), { force: true });
    }
    return [];
  }
}
