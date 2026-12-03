// Made-up images for CREW_MEDIA_FAKE=1: a soft gradient PNG in the asked ratio, a different tint per
// variant, after a short wait. No API is called and nothing is spent.

import { crc32, deflateSync } from 'node:zlib';
import type { AspectRatio, GeneratedImage, ImageProvider, ImageRequest } from './types.ts';
import { waitFor } from './types.ts';

const SIZES: Record<AspectRatio, [number, number]> = { '4:5': [480, 600], '1:1': [520, 520], '2:3': [440, 660], '9:16': [405, 720], '16:9': [720, 405] };
const TINTS: Array<[[number, number, number], [number, number, number]]> = [
  [[251, 233, 220], [185, 134, 105]],
  [[223, 231, 226], [127, 154, 138]],
  [[255, 246, 230], [213, 165, 111]],
  [[232, 228, 241], [142, 131, 173]],
];

export class FakeImageProvider implements ImageProvider {
  readonly provider = 'fake';
  readonly model: string;
  private readonly delayMs: number;
  constructor(model: string, delayMs = 1500) {
    this.model = model;
    this.delayMs = delayMs;
  }

  async generate(req: ImageRequest): Promise<GeneratedImage> {
    await waitFor(this.delayMs, req.signal);
    const [w, h] = SIZES[req.aspectRatio];
    const [a, b] = TINTS[(req.variantIndex - 1) % TINTS.length]!;
    return { bytes: gradientPng(w, h, a, b), mime: 'image/png', provider: this.provider, model: this.model };
  }
}

/** A top-to-bottom gradient as an RGB PNG. */
export function gradientPng(w: number, h: number, top: [number, number, number], bottom: [number, number, number]): Uint8Array {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const t = y / (h - 1);
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x += 1) {
      // A soft light spot up and to the left.
      const spot = Math.max(0, 1 - Math.hypot(x / w - 0.4, y / h - 0.35) * 2) * 0.35;
      for (let c = 0; c < 3; c += 1) {
        const v = top[c]! + (bottom[c]! - top[c]!) * t;
        raw[row + 1 + x * 3 + c] = Math.round(v + (255 - v) * spot);
      }
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return new Uint8Array(
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]),
  );
}
