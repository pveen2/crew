// Image and video generation (the Create tab): Google and OpenAI image models, and image to video
// with Google's gemini-omni. Keys come from the conductor's environment.

import { FakeImageProvider } from './fake.ts';
import { GeminiImageProvider } from './gemini-image.ts';
import { imageModel, imageModels } from './models.ts';
import { OpenAiImageProvider } from './openai-image.ts';
import { MediaError, type ImageProvider, type MediaEnv } from './types.ts';

export * from './types.ts';
export { IMAGE_MODELS, imageModel, imageModels, videoAvailable, openAiDimensions, type ImageModel, type ImageModelId } from './models.ts';
export { UPSCALE_PROMPT, VARIATIONS_PROMPT, imagePromptText, productCardText } from './prompt.ts';
export { OPENAI_MAX_IMAGES } from './openai-image.ts';
export { VIDEO_MODEL, VIDEO_RATIOS, VIDEO_RESOLUTIONS, VIDEO_SECONDS, generateVideo, videoPrompt, type GeneratedVideo, type VideoRatio, type VideoRequest, type VideoResolution, type VideoSource } from './gemini-video.ts';
export { gradientPng } from './fake.ts';

/** The provider for this model, if this server has its key. */
export function imageProvider(env: MediaEnv, modelId: string, fetcher: typeof fetch = fetch): ImageProvider {
  const model = imageModel(modelId);
  if (!model) throw new MediaError('Pick one of the image models.');
  if (!imageModels(env).some((m) => m.id === model.id)) {
    throw new MediaError(`${model.label} needs ${model.provider === 'openai' ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY'} on the server.`);
  }
  if (env.CREW_MEDIA_FAKE === '1') return new FakeImageProvider(model.id);
  return model.provider === 'openai' ? new OpenAiImageProvider(model.id, env.OPENAI_API_KEY!, fetcher) : new GeminiImageProvider(model.id, env.GEMINI_API_KEY!, fetcher);
}
