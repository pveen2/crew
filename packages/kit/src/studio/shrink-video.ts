// Makes a video small enough for Studio's per-file cap: an H.264 MP4 (what Meta and every browser
// play) at the bitrate that fits, at most 1920 px on its longest side. A phone video of 10 to 25 MB
// lands well under 8 MB this way. Needs ffmpeg and ffprobe on the PATH.

import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

const AUDIO_KBPS = 96;
/** Below this a video turns to mush: better to say so than to upload that. */
const MIN_VIDEO_KBPS = 300;
const MAX_VIDEO_KBPS = 6000;
const MAX_SIDE = 1920;
/** A few minutes of phone video on a small server; the tool call waits for it. */
const TIMEOUT_MS = 5 * 60_000;

/**
 * The one demuxer an extension allows, so ffmpeg never probes for another format: some (HLS
 * playlists, concat lists) open further local files, which would then end up on a public CDN.
 */
const DEMUXERS: Record<string, string> = { '.mov': 'mov', '.mp4': 'mov', '.m4v': 'mov', '.webm': 'matroska' };
const safeInput = (path: string, demuxer: string) => ['-protocol_whitelist', 'file', '-format_whitelist', demuxer, '-f', demuxer, '-i', path];

/** The container does not say how long it is: a WebM recorded straight from a browser, often. */
class NoDuration extends Error {}

interface Probe {
  seconds: number;
  /** HLG or PQ: an iPhone's HDR video, which looks washed out unless it is tone-mapped. */
  hdr: boolean;
  audio: boolean;
}

async function probe(input: string[]): Promise<Probe> {
  const { stdout } = await run(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,color_transfer', '-of', 'json', ...input],
    { timeout: 30_000 },
  );
  const info = JSON.parse(stdout) as { format?: { duration?: string }; streams?: { codec_type?: string; color_transfer?: string }[] };
  const seconds = Number.parseFloat(info.format?.duration ?? '');
  const video = info.streams?.find((s) => s.codec_type === 'video');
  if (!video) throw new Error('ffprobe found no video in it');
  if (!Number.isFinite(seconds) || seconds <= 0) throw new NoDuration();
  const transfer = video.color_transfer ?? '';
  return { seconds, hdr: transfer === 'arib-std-b67' || transfer === 'smpte2084', audio: Boolean(info.streams?.some((s) => s.codec_type === 'audio')) };
}

const SCALE = `scale=w='min(${MAX_SIDE},iw)':h='min(${MAX_SIDE},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
const TONEMAP = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv';

async function encode(input: string[], out: string, videoKbps: number, tonemap: boolean): Promise<void> {
  await run(
    'ffmpeg',
    [
      '-v', 'error', '-y', ...input,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', [tonemap ? TONEMAP : '', SCALE, 'format=yuv420p'].filter(Boolean).join(','),
      '-c:v', 'libx264', '-preset', 'faster', '-profile:v', 'high',
      '-b:v', `${videoKbps}k`, '-maxrate', `${Math.round(videoKbps * 1.3)}k`, '-bufsize', `${videoKbps * 2}k`,
      '-c:a', 'aac', '-b:a', `${AUDIO_KBPS}k`, '-ac', '2',
      '-movflags', '+faststart',
      out,
    ],
    { timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
  );
}

/**
 * The video in `data` as an MP4 of at most `maxBytes`, or an error that says why not (no ffmpeg,
 * too long to fit in watchable quality). `rel` names the file in errors. `warning` says when HDR
 * colours could not be tone-mapped, so the MP4 may look washed out.
 */
export async function shrinkVideo(rel: string, data: Buffer, ext: string, maxBytes: number): Promise<{ bytes: Buffer; warning?: string }> {
  const demuxer = DEMUXERS[ext.toLowerCase()];
  if (!demuxer) throw new Error(`${rel}: only MP4, MOV and WebM videos can be made smaller.`);
  const dir = mkdtempSync(join(tmpdir(), 'crew-shrink-'));
  try {
    const src = join(dir, `in${ext}`);
    const out = join(dir, 'out.mp4');
    writeFileSync(src, data, { mode: 0o600 });
    let input = safeInput(src, demuxer);
    let info: Probe;
    try {
      try {
        info = await probe(input);
      } catch (err) {
        if (!(err instanceof NoDuration)) throw err;
        // A copy into a new file has the duration the bitrate is worked out from.
        const copy = join(dir, 'copy.mkv');
        await run('ffmpeg', ['-v', 'error', '-y', ...input, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', copy], { timeout: TIMEOUT_MS });
        input = safeInput(copy, 'matroska');
        info = await probe(input);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`${rel} is over ${maxBytes / (1024 * 1024)} MB and ffmpeg is not installed to make it smaller.`);
      }
      throw new Error(`${rel} could not be read as a video: ${(err as Error).message.split('\n')[0]}`);
    }
    // 95% of the cap, for the MP4's own overhead and bitrate overshoot.
    const budgetKbps = (maxBytes * 8 * 0.95) / 1000 / info.seconds;
    let videoKbps = Math.min(MAX_VIDEO_KBPS, Math.floor(budgetKbps - (info.audio ? AUDIO_KBPS : 0)));
    if (videoKbps < MIN_VIDEO_KBPS) {
      throw new Error(`${rel} is ${Math.round(info.seconds)} s long: too long to fit ${maxBytes / (1024 * 1024)} MB in watchable quality.`);
    }
    let tonemap = info.hdr;
    let warning: string | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await encode(input, out, videoKbps, tonemap);
      } catch (err) {
        // An ffmpeg without zimg cannot tone-map: plain colours beat no video, said out loud.
        if (tonemap) {
          tonemap = false;
          warning = 'its HDR colours could not be converted, so it may look washed out: check it before using it';
          continue;
        }
        throw new Error(`${rel} could not be converted: ${(err as Error).message.split('\n').slice(-2).join(' ').trim()}`);
      }
      const bytes = readFileSync(out);
      if (bytes.length <= maxBytes) return { bytes, ...(warning ? { warning } : {}) };
      videoKbps = Math.floor(videoKbps * 0.75);
      if (videoKbps < MIN_VIDEO_KBPS) break;
    }
    throw new Error(`${rel} stays over ${maxBytes / (1024 * 1024)} MB even when converted.`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
