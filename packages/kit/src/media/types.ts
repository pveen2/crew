// Image and video generation for the Create tab: the shapes the providers share.

export const ASPECT_RATIOS = ['4:5', '1:1', '2:3', '9:16', '16:9'] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];

export const IMAGE_SIZES = ['1K', '2K', '4K'] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];

/** An image handed to a provider: the picture to edit, or one to take after. */
export interface ImageRef {
  bytes: Uint8Array;
  mime: string;
  /** Optional label identifying the subject or product shown (e.g. 'Model Emma (@emma)'). */
  label?: string;
}

/** Verified product facts supplied alongside packshots so labels and proportions stay true. */
export interface ProductPromptCard {
  name: string;
  handle?: string;
  size?: string;
  format?: string;
  labelText?: string;
  packDimensions?: { containerHeightMm: number; containerDiameterMm: number };
}

export interface ImageRequest {
  /** What the person asked for (or a preset for upscale and variations). */
  prompt: string;
  aspectRatio: AspectRatio;
  /** Left out: the provider's default (about 1K). */
  imageSize?: ImageSize;
  /** The image to edit: the result keeps everything the prompt does not change. */
  source?: ImageRef;
  /** Style / direction images to take after (light, setting, composition). */
  references: ImageRef[];
  /** Approved model reference photos or multi-view turnaround sheets (identity only). */
  models?: ImageRef[];
  /** Approved product packshots (exact packaging geometry, closure and artwork). */
  products?: ImageRef[];
  /** Structured facts for selected products, included in the prompt alongside packshots. */
  productCards?: ProductPromptCard[];
  /** Which of `variantCount` images this is, from 1: each asks for a slightly different take. */
  variantIndex: number;
  variantCount: number;
  signal?: AbortSignal;
}

export interface GeneratedImage {
  bytes: Uint8Array;
  mime: string;
  provider: string;
  model: string;
}

export interface ImageProvider {
  provider: string;
  model: string;
  generate(req: ImageRequest): Promise<GeneratedImage>;
}

/** The keys that switch providers on; read from the conductor's environment, never handed to agents. */
export interface MediaEnv {
  GEMINI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  /** '1': made-up images, no API calls (local QA, screenshots, tests). */
  CREW_MEDIA_FAKE?: string;
}

/** A failure a person can act on. `retryable`: trying again may work (a busy or flaky provider). */
export class MediaError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'MediaError';
    this.retryable = retryable;
  }
}

export function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', aborted);
      resolve();
    }, ms);
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

export const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
export const fromBase64 = (data: string) => new Uint8Array(Buffer.from(data, 'base64'));
