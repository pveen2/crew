// Google's image models (Nano Banana, Gemini image) through generateContent. Images go inline.

import { imagePromptText } from './prompt.ts';
import { MediaError, fromBase64, toBase64, waitFor, type GeneratedImage, type ImageProvider, type ImageRequest } from './types.ts';

const API = 'https://generativelanguage.googleapis.com/v1beta/models';

interface GeminiInline {
  mimeType?: string;
  mime_type?: string;
  data?: string;
}
interface GeminiResponse {
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ inlineData?: GeminiInline; inline_data?: GeminiInline }> } }>;
}

const retryable = (status: number) => status === 429 || status >= 500;

export class GeminiImageProvider implements ImageProvider {
  readonly provider = 'google';
  readonly model: string;
  private readonly apiKey: string;
  private readonly fetcher: typeof fetch;
  private readonly retryDelaysMs: number[];
  constructor(model: string, apiKey: string, fetcher: typeof fetch = fetch, retryDelaysMs = [1000, 2500]) {
    this.model = model;
    this.apiKey = apiKey;
    this.fetcher = fetcher;
    this.retryDelaysMs = retryDelaysMs;
  }

  async generate(req: ImageRequest): Promise<GeneratedImage> {
    const inline = (ref: { mime: string; bytes: Uint8Array }) => ({ inline_data: { mime_type: ref.mime, data: toBase64(ref.bytes) } });
    const models = req.models ?? [];
    const products = req.products ?? [];
    const labeledParts = (list: Array<{ bytes: Uint8Array; mime: string; label?: string }>) =>
      list.flatMap((ref) => (ref.label ? [{ text: `${ref.label}:` }, inline(ref)] : [inline(ref)]));
    const parts = [
      { text: imagePromptText(req) },
      ...(req.source ? [{ text: 'Source image to edit:' }, inline(req.source)] : []),
      ...(models.length
        ? [{ text: 'Approved model reference images (identity only; do not copy split-grid layout or studio background):' }, ...labeledParts(models)]
        : []),
      ...(products.length
        ? [{ text: 'Product packshots (preserve packaging geometry, closure and artwork accurately):' }, ...labeledParts(products)]
        : []),
      ...(req.references.length ? [{ text: req.source ? 'Additional reference images for the change:' : 'Reference images:' }, ...labeledParts(req.references)] : []),
    ];
    const init: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          responseModalities: ['TEXT', 'IMAGE'],
          imageConfig: { aspectRatio: req.aspectRatio, ...(req.imageSize ? { imageSize: req.imageSize } : {}) },
        },
      }),
      signal: req.signal,
    };
    for (let attempt = 0; ; attempt += 1) {
      let res: Response;
      try {
        res = await this.fetcher.call(globalThis, `${API}/${this.model}:generateContent`, init);
      } catch (err) {
        req.signal?.throwIfAborted();
        if (attempt >= this.retryDelaysMs.length) throw new MediaError('Could not reach Google image generation.', true);
        await waitFor(this.retryDelaysMs[attempt]!, req.signal);
        continue;
      }
      if (res.ok) return this.image((await res.json()) as GeminiResponse);
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      if (!retryable(res.status) || attempt >= this.retryDelaysMs.length) {
        throw new MediaError(`Google image generation failed (${res.status})${body?.error?.message ? `: ${body.error.message}` : '.'}`, retryable(res.status));
      }
      await waitFor(this.retryDelaysMs[attempt]!, req.signal);
    }
  }

  private image(payload: GeminiResponse): GeneratedImage {
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const data = parts.map((p) => p.inlineData ?? p.inline_data).find((d) => d?.data);
    if (!data?.data) {
      const blocked = payload.promptFeedback?.blockReason;
      if (blocked) throw new MediaError(`Google blocked this request (${blocked}). Try another prompt or other images.`);
      const finish = payload.candidates?.[0]?.finishReason;
      throw new MediaError(finish ? `Google returned no image (${finish}). Try another prompt or other images.` : 'Google returned no image.');
    }
    return { bytes: fromBase64(data.data), mime: data.mimeType ?? data.mime_type ?? 'image/png', provider: this.provider, model: this.model };
  }
}
