// node --test: the image and video providers against a mocked fetch, with the request and response
// shapes from Google's and OpenAI's API references. No key is real and nothing is spent.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { MediaError, generateVideo, gradientPng, imageModels, imagePromptText, imageProvider, videoAvailable, type ImageRequest } from './index.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
const req = (over: Partial<ImageRequest> = {}): ImageRequest => ({ prompt: 'A jar on linen', aspectRatio: '4:5', references: [], variantIndex: 1, variantCount: 1, ...over });

/** A fetch that answers each call in turn and keeps what it was sent. */
function mockFetch(...answers: Array<() => Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = answers.shift();
    if (!next) throw new Error('unexpected fetch');
    return next();
  }) as typeof fetch;
  return { f, calls };
}
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('models', () => {
  it('offers only the models there is a key for', () => {
    assert.deepEqual(imageModels({}), []);
    assert.ok(imageModels({ GEMINI_API_KEY: 'g' }).every((m) => m.provider === 'google'));
    assert.ok(imageModels({ OPENAI_API_KEY: 'o' }).every((m) => m.provider === 'openai'));
    assert.equal(imageModels({ CREW_MEDIA_FAKE: '1' }).length, imageModels({ GEMINI_API_KEY: 'g', OPENAI_API_KEY: 'o' }).length);
    assert.equal(videoAvailable({ OPENAI_API_KEY: 'o' }), false);
    assert.equal(videoAvailable({ GEMINI_API_KEY: 'g' }), true);
  });
  it('says which key a model needs', () => {
    assert.throws(() => imageProvider({ GEMINI_API_KEY: 'g' }, 'gpt-image-2.5-flare'), /OPENAI_API_KEY/);
    assert.throws(() => imageProvider({ GEMINI_API_KEY: 'g' }, 'nope'), MediaError);
  });
});

describe('prompt', () => {
  it('adds edit rules only when there is a source, and variant wording only for several', () => {
    const plain = imagePromptText(req());
    assert.match(plain, /^A jar on linen/);
    assert.doesNotMatch(plain, /canvas to edit/);
    assert.match(imagePromptText(req({ source: { bytes: PNG, mime: 'image/png' } })), /canvas to edit/);
    assert.match(imagePromptText(req({ variantIndex: 2, variantCount: 4 })), /Variant 2 of 4/);
    assert.match(imagePromptText(req({ references: [{ bytes: PNG, mime: 'image/png' }] })), /reference images as visual inspiration/);
  });
  it('adds identity and packaging instructions for models and products', () => {
    const out = imagePromptText(
      req({
        models: [{ bytes: PNG, mime: 'image/png' }],
        products: [{ bytes: PNG, mime: 'image/png' }],
        productCards: [
          {
            name: 'Natural Deodorant',
            handle: 'deodorant',
            size: '50 ml',
            format: 'matte bottle',
            labelText: 'WAKEY DEO',
            packDimensions: { containerHeightMm: 112, containerDiameterMm: 38 },
          },
        ],
      }),
    );
    assert.match(out, /multi-view turnaround sheets/);
    assert.match(out, /Natural Deodorant \(@deodorant\)/);
    assert.match(out, /112 mm high × 38 mm diameter/);
    assert.match(out, /On-pack words: "WAKEY DEO"/);
    assert.match(out, /Product packshots specify manufactured geometry/);
  });
});

describe('Google images', () => {
  it('sends the prompt and images inline and reads the image back', async () => {
    const { f, calls } = mockFetch(json({ candidates: [{ content: { parts: [{ text: 'here' }, { inlineData: { mimeType: 'image/png', data: b64(PNG) } }] } }] }));
    const out = await imageProvider({ GEMINI_API_KEY: 'key' }, 'gemini-nano-banana-2.1', f).generate(
      req({
        imageSize: '4K',
        source: { bytes: PNG, mime: 'image/png' },
        models: [{ bytes: PNG, mime: 'image/png', label: 'Model Emma (@emma)' }],
        products: [{ bytes: PNG, mime: 'image/webp', label: 'Product Natural Deodorant (@deodorant) — packshot 1 of 2' }],
        references: [{ bytes: PNG, mime: 'image/jpeg' }],
      }),
    );
    assert.deepEqual(out.bytes, PNG);
    assert.equal(out.mime, 'image/png');
    assert.match(calls[0]!.url, /models\/gemini-nano-banana-2\.1:generateContent$/);
    assert.equal((calls[0]!.init!.headers as Record<string, string>)['x-goog-api-key'], 'key');
    const body = JSON.parse(String(calls[0]!.init!.body));
    assert.deepEqual(body.generationConfig.imageConfig, { aspectRatio: '4:5', imageSize: '4K' });
    const inline = body.contents[0].parts.filter((p: { inline_data?: unknown }) => p.inline_data);
    assert.equal(inline.length, 4);
    const texts = body.contents[0].parts.map((p: { text?: string }) => p.text ?? '').join('\n');
    assert.match(texts, /Approved model reference images/);
    assert.match(texts, /Model Emma \(@emma\):/);
    assert.match(texts, /Product Natural Deodorant \(@deodorant\) — packshot 1 of 2:/);
  });
  it('retries a busy provider, then says why it stopped', async () => {
    const { f, calls } = mockFetch(json({}, 503), json({ promptFeedback: { blockReason: 'SAFETY' } }));
    const p = new (await import('./gemini-image.ts')).GeminiImageProvider('gemini-3-pro-image', 'k', f, [0]);
    await assert.rejects(p.generate(req()), /blocked this request \(SAFETY\)/);
    assert.equal(calls.length, 2);
  });
});

describe('OpenAI images', () => {
  it('uses generations without images and edits with them', async () => {
    const { f, calls } = mockFetch(json({ data: [{ b64_json: b64(PNG) }] }), json({ data: [{ b64_json: b64(PNG) }] }));
    const p = imageProvider({ OPENAI_API_KEY: 'sk' }, 'gpt-image-2.5-flare', f);
    await p.generate(req());
    await p.generate(
      req({
        aspectRatio: '16:9',
        models: [{ bytes: PNG, mime: 'image/png', label: 'Model Mia (@mia)' }],
        products: [{ bytes: PNG, mime: 'image/png', label: 'Product Toner (@hydrating-toner)' }],
        references: [{ bytes: PNG, mime: 'image/png' }],
      }),
    );
    assert.match(calls[0]!.url, /images\/generations$/);
    assert.equal(JSON.parse(String(calls[0]!.init!.body)).size, '1024x1280');
    assert.match(calls[1]!.url, /images\/edits$/);
    const form = calls[1]!.init!.body as FormData;
    assert.equal(form.get('size'), '1536x864');
    assert.equal(form.getAll('image[]').length, 3);
    assert.match(String(form.get('prompt')), /Image 1: Model Mia \(@mia\)/);
    assert.match(String(form.get('prompt')), /Image 2: Product Toner \(@hydrating-toner\)/);
  });
  it('does not retry a used-up quota', async () => {
    const { f, calls } = mockFetch(json({ error: { code: 'insufficient_quota' } }, 429));
    await assert.rejects(imageProvider({ OPENAI_API_KEY: 'sk' }, 'gpt-image-2.5-flare', f).generate(req()), /quota is used up/);
    assert.equal(calls.length, 1);
  });
  it('refuses a GIF', async () => {
    const { f } = mockFetch();
    await assert.rejects(imageProvider({ OPENAI_API_KEY: 'sk' }, 'gpt-image-2.5-flare', f).generate(req({ references: [{ bytes: PNG, mime: 'image/gif' }] })), /PNG, JPEG or WebP/);
  });
});

describe('Google video', () => {
  it('creates, waits for the file, downloads, and keeps the interaction', async () => {
    const mp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
    const { f, calls } = mockFetch(
      json({ id: 'int_1', steps: [{ content: [{ type: 'video', uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123' }] }] }),
      json({ state: 'PROCESSING' }),
      json({ state: 'ACTIVE' }),
      () => new Response(mp4),
    );
    const out = await generateVideo({
      apiKey: 'g',
      fetcher: f,
      wait: async () => undefined,
      source: { type: 'image', image: { bytes: PNG, mime: 'image/png' } },
      request: { prompt: 'slow push in', aspectRatio: '9:16', durationSeconds: 6, sound: false },
      resolution: '720p',
    });
    assert.deepEqual(out.bytes, mp4);
    assert.equal(out.interactionId, 'int_1');
    const body = JSON.parse(String(calls[0]!.init!.body));
    assert.equal(body.response_format.duration, '6s');
    assert.match(body.input[1].text, /Direction: slow push in/);
    assert.match(calls[3]!.url, /files\/abc123:download\?alt=media$/);
  });
  it('continues the interaction to upscale', async () => {
    const { f, calls } = mockFetch(json({ id: 'int_2', steps: [{ content: [{ type: 'video', uri: '/v1beta/files/x9' }] }] }), json({ state: 'ACTIVE' }), () => new Response(new Uint8Array([1])));
    await generateVideo({ apiKey: 'g', fetcher: f, source: { type: 'video', task: 'upscale', interactionId: 'int_1' }, request: { prompt: '', aspectRatio: '9:16', durationSeconds: 6, sound: false }, resolution: '1080p' });
    const body = JSON.parse(String(calls[0]!.init!.body));
    assert.equal(body.previous_interaction_id, 'int_1');
    assert.equal(body.response_format.resolution, '1080p');
  });
});

describe('fake', () => {
  it('makes a real PNG in the asked ratio', async () => {
    const out = await imageProvider({ CREW_MEDIA_FAKE: '1' }, 'gemini-nano-banana-2.1').generate(req({ aspectRatio: '16:9' }));
    assert.equal(out.provider, 'fake');
    const png = Buffer.from(out.bytes);
    assert.equal(png.readUInt32BE(16), 720);
    assert.equal(png.readUInt32BE(20), 405);
  });
  it('writes rows the decoder accepts', () => {
    const png = Buffer.from(gradientPng(4, 3, [0, 0, 0], [255, 255, 255]));
    const idat = png.indexOf('IDAT');
    const len = png.readUInt32BE(idat - 4);
    assert.equal(inflateSync(png.subarray(idat + 4, idat + 4 + len)).length, (4 * 3 + 1) * 3);
  });
});
