// The image models Create offers, and which of them this server has a key for.

import type { AspectRatio, ImageSize, MediaEnv } from './types.ts';

export const IMAGE_MODELS = [
  { id: 'gemini-nano-banana-2.1', provider: 'google', label: 'Nano Banana 2.1' },
  { id: 'gemini-3.1-flash-image', provider: 'google', label: 'Gemini 3.1 Flash' },
  { id: 'gemini-3-pro-image', provider: 'google', label: 'Gemini 3 Pro' },
  { id: 'gpt-image-2.5-flare', provider: 'openai', label: 'GPT Image 2.5 Flare' },
  { id: 'gpt-image-2.5-sunburst', provider: 'openai', label: 'GPT Image 2.5 Sunburst' },
  { id: 'gpt-image-2.6-sunburst', provider: 'openai', label: 'GPT Image 2.6 Sunburst' },
] as const;

export type ImageModel = (typeof IMAGE_MODELS)[number];
export type ImageModelId = ImageModel['id'];

const fake = (env: MediaEnv) => env.CREW_MEDIA_FAKE === '1';

/** The models there is a key for (all of them when faking), the first Google one first. */
export function imageModels(env: MediaEnv): ImageModel[] {
  return IMAGE_MODELS.filter((m) => fake(env) || Boolean(m.provider === 'openai' ? env.OPENAI_API_KEY : env.GEMINI_API_KEY));
}

export function imageModel(id: string): ImageModel | undefined {
  return IMAGE_MODELS.find((m) => m.id === id);
}

/** Image to video needs Google's key (or faking). */
export function videoAvailable(env: MediaEnv): boolean {
  return fake(env) || Boolean(env.GEMINI_API_KEY);
}

const OPENAI_DIMENSIONS: Record<ImageSize, Record<AspectRatio, string>> = {
  '1K': { '1:1': '1024x1024', '4:5': '1024x1280', '2:3': '1024x1536', '9:16': '864x1536', '16:9': '1536x864' },
  '2K': { '1:1': '2048x2048', '4:5': '1536x1920', '2:3': '1536x2304', '9:16': '1152x2048', '16:9': '2048x1152' },
  '4K': { '1:1': '2880x2880', '4:5': '2560x3200', '2:3': '2304x3456', '9:16': '2160x3840', '16:9': '3840x2160' },
};

export function openAiDimensions(ratio: AspectRatio, size: ImageSize = '1K'): string {
  return OPENAI_DIMENSIONS[size][ratio];
}
