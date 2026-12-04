// OpenAI's image models: /images/generations, or /images/edits when there are images to work from.

import { openAiDimensions } from './models.ts';
import { imagePromptText } from './prompt.ts';
import { MediaError, fromBase64, waitFor, type GeneratedImage, type ImageProvider, type ImageRequest } from './types.ts';

export const OPENAI_MAX_IMAGES = 16;
const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_BYTES = 50 * 1024 * 1024;

export class OpenAiImageProvider implements ImageProvider {
  readonly provider = 'openai';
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
    const models = req.models ?? [];
    const products = req.products ?? [];
    const images = [...(req.source ? [req.source] : []), ...models, ...products, ...req.references];
    if (images.length > OPENAI_MAX_IMAGES) throw new MediaError(`OpenAI takes at most ${OPENAI_MAX_IMAGES} images per request.`);
    const size = openAiDimensions(req.aspectRatio, req.imageSize);
    const roles = [
      ...(req.source ? ['The image to edit.'] : []),
      ...models.map((m) =>
        m.label
          ? `${m.label} — approved model reference (identity only; do not copy grid layout or background).`
          : 'An approved model reference (identity only; do not copy grid layout or background).',
      ),
      ...products.map((p) =>
        p.label
          ? `${p.label} — product packshot (preserve packaging geometry, closure and artwork accurately).`
          : 'A product packshot (preserve packaging geometry, closure and artwork accurately).',
      ),
      ...req.references.map((r) => (r.label ? `${r.label} — reference image.` : req.source ? 'A reference for the change.' : 'A reference image.')),
    ];
    const prompt = [imagePromptText(req, size), ...roles.map((r, i) => `Image ${i + 1}: ${r}`)].join('\n\n');
    const params = { model: this.model, prompt, size, quality: 'high', output_format: 'png', n: '1' };
    const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey}` };
    let body: string | FormData;
    if (images.length) {
      body = new FormData();
      for (const [k, v] of Object.entries(params)) body.append(k, v);
      images.forEach((img, i) => {
        if (!TYPES.has(img.mime)) throw new MediaError('OpenAI takes PNG, JPEG or WebP images only.');
        if (!img.bytes.byteLength || img.bytes.byteLength > MAX_BYTES) throw new MediaError('Each image for OpenAI must be under 50 MB.');
        const ext = img.mime === 'image/jpeg' ? 'jpg' : img.mime.split('/')[1];
        (body as FormData).append('image[]', new Blob([Uint8Array.from(img.bytes)], { type: img.mime }), `image-${i + 1}.${ext}`);
      });
    } else {
      body = JSON.stringify({ ...params, n: 1 });
      headers['content-type'] = 'application/json';
    }
    const endpoint = `https://api.openai.com/v1/images/${images.length ? 'edits' : 'generations'}`;
    for (let attempt = 0; ; attempt += 1) {
      req.signal?.throwIfAborted();
      let res: Response;
      try {
        res = await this.fetcher.call(globalThis, endpoint, { method: 'POST', headers, body, signal: req.signal });
      } catch {
        req.signal?.throwIfAborted();
        if (attempt >= this.retryDelaysMs.length) throw new MediaError('Could not reach OpenAI image generation.', true);
        await waitFor(this.retryDelaysMs[attempt]!, req.signal);
        continue;
      }
      if (res.ok) {
        const payload = (await res.json().catch(() => null)) as { data?: Array<{ b64_json?: string }> } | null;
        const b64 = payload?.data?.[0]?.b64_json;
        const bytes = typeof b64 === 'string' ? fromBase64(b64) : new Uint8Array();
        if (!bytes.byteLength) throw new MediaError('OpenAI returned no image.');
        return { bytes, mime: 'image/png', provider: this.provider, model: this.model };
      }
      const err = (await res.json().catch(() => null)) as { error?: { code?: string; type?: string; message?: string } } | null;
      const code = err?.error?.code;
      const quota = code === 'insufficient_quota' || code === 'billing_hard_limit_reached' || code === 'billing_not_active';
      const refused =
        err?.error?.type === 'invalid_request_error' || err?.error?.type === 'image_generation_user_error' || code === 'content_policy_violation' || code === 'moderation_blocked';
      const again = !quota && !refused && (res.status === 429 || res.status >= 500);
      if (!again || attempt >= this.retryDelaysMs.length) {
        throw new MediaError(
          quota
            ? 'The OpenAI image quota is used up. Check the project’s billing and limits.'
            : refused
              ? `OpenAI could not take this request${err?.error?.message ? `: ${err.error.message}` : '. Check the prompt and the images.'}`
              : `OpenAI image generation failed (${res.status}).`,
          again,
        );
      }
      await waitFor(this.retryDelaysMs[attempt]!, req.signal);
    }
  }
}
