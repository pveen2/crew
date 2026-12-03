// Image to video with Google's gemini-omni (the Interactions API). Changing or upscaling a video
// continues the interaction that made it: Google refuses uploaded video input in the EEA.

import { MediaError, toBase64, type AspectRatio, type ImageRef } from './types.ts';

export const VIDEO_MODEL = 'gemini-omni-1.2-flash';
export const VIDEO_RESOLUTIONS = ['720p', '1080p', '4k'] as const;
export type VideoResolution = (typeof VIDEO_RESOLUTIONS)[number];
export const VIDEO_RATIOS = ['9:16', '16:9'] as const satisfies readonly AspectRatio[];
export type VideoRatio = (typeof VIDEO_RATIOS)[number];
export const VIDEO_SECONDS = [4, 6, 8, 10] as const;

export interface VideoRequest {
  /** What should happen (may be empty: calm, natural motion). */
  prompt: string;
  aspectRatio: VideoRatio;
  durationSeconds: number;
  sound: boolean;
}

export type VideoSource = { type: 'image'; image: ImageRef } | { type: 'video'; task: 'change' | 'upscale'; interactionId: string };

export interface GeneratedVideo {
  bytes: Uint8Array;
  /** Keep it: a later change or upscale continues from it. */
  interactionId: string | null;
}

const API = 'https://generativelanguage.googleapis.com/v1beta';
/** Higher resolutions take longer; 4K gets about eight minutes. */
const POLLS: Record<VideoResolution, number> = { '720p': 40, '1080p': 80, '4k': 160 };
const POLL_MS = 3000;

const KEEP = 'Keep every product, package, label, logo and line of text exactly as it appears: no warping, no new text, no extra products.';
const BASE = {
  image: `Animate this still image into a short, natural video. ${KEEP} Use calm, believable motion and keep the composition.`,
  change: `Edit the previous video as directed. ${KEEP} Keep everything the direction does not change.`,
};
const UPSCALE = 'Upscale the previous video. Change nothing else.';

export function videoPrompt(req: Pick<VideoRequest, 'prompt' | 'sound'>, base: keyof typeof BASE = 'image'): string {
  const steer = req.prompt.trim();
  return [BASE[base], steer ? `Direction: ${steer}` : '', req.sound ? 'Add fitting ambient sound. No dialogue or voiceover.' : 'Silent video: no music, no dialogue, no sound effects.']
    .filter(Boolean)
    .join('\n\n');
}

export async function generateVideo(opts: {
  apiKey: string;
  source: VideoSource;
  request: VideoRequest;
  resolution: VideoResolution;
  fetcher?: typeof fetch;
  wait?: (ms: number) => Promise<unknown>;
  signal?: AbortSignal;
}): Promise<GeneratedVideo> {
  const { apiKey, source, request, resolution, signal } = opts;
  const fetcher = opts.fetcher ?? fetch;
  const wait = opts.wait ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const headers = { 'x-goog-api-key': apiKey };
  const created = await fetcher(`${API}/interactions`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(interactionBody(source, request, resolution)),
    signal,
  });
  const interaction = (await readJson(created, 'Video generation')) as Interaction | null;
  const fileId = videoFileId(interaction);
  const polls = POLLS[resolution];
  for (let i = 0; i < polls; i += 1) {
    signal?.throwIfAborted();
    const file = (await readJson(await fetcher(`${API}/files/${fileId}`, { headers, signal }), 'Video file')) as { state?: string };
    if (file.state === 'ACTIVE') break;
    if (file.state === 'FAILED') throw new MediaError('Google could not finish the video.', true);
    if (i === polls - 1) throw new MediaError('The video took too long to finish.', true);
    await wait(POLL_MS);
  }
  const download = await fetcher(`${API}/files/${fileId}:download?alt=media`, { headers, signal });
  if (!download.ok) throw new MediaError(`The video download failed (${download.status}).`, true);
  return { bytes: new Uint8Array(await download.arrayBuffer()), interactionId: interaction?.id ?? null };
}

function interactionBody(source: VideoSource, req: VideoRequest, resolution: VideoResolution) {
  // Continuing an interaction takes no task setting: the prompt and resolution say what to do.
  if (source.type === 'video') {
    return {
      model: VIDEO_MODEL,
      previous_interaction_id: source.interactionId,
      input: [{ type: 'text', text: source.task === 'upscale' ? UPSCALE : videoPrompt(req, 'change') }],
      response_format: { type: 'video', resolution, delivery: 'uri' },
    };
  }
  return {
    model: VIDEO_MODEL,
    input: [
      { type: 'image', mime_type: source.image.mime, data: toBase64(source.image.bytes) },
      { type: 'text', text: videoPrompt(req) },
    ],
    generation_config: { video_config: { task: 'image_to_video' } },
    response_format: { type: 'video', aspect_ratio: req.aspectRatio, resolution, duration: `${req.durationSeconds}s`, delivery: 'uri' },
  };
}

async function readJson(res: Response, label: string): Promise<unknown> {
  const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  if (!res.ok) throw new MediaError(`${label} failed (${res.status})${body?.error?.message ? `: ${body.error.message}` : '.'}`, res.status === 429 || res.status >= 500);
  return body;
}

interface Interaction {
  id?: string;
  steps?: Array<{ content?: Array<{ type?: string; uri?: string }> }>;
}

function videoFileId(interaction: Interaction | null): string {
  const uri = (interaction?.steps ?? []).flatMap((s) => s.content ?? []).find((p) => p.type === 'video')?.uri;
  const id = uri ? /\/files\/([^:/?]+)/.exec(uri)?.[1] : undefined;
  if (id) return id;
  throw new MediaError('Google returned no video. Its safety filters may have blocked the image or the prompt.');
}
