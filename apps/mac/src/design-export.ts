// Exporting frames as PNGs at their real pixel size. In the Mac app the page is drawn by Electron
// itself, offscreen at a scale of 1 (main.cjs, crew:render-design-frame), so fonts and images come
// out exactly as on the artboard. In a browser (the web app) the page is drawn into a canvas
// through an SVG foreignObject. Either way the page carries its files with it as data: URLs, so
// nothing has to be fetched while it is drawn: the design's images and the kit's files, and the
// images from the web the frame shows, fetched for it by the conductor (as for the artboard and
// its renders).

import type { DesignFrame, DesignKit } from '@crew/protocol';
import { designFileDataUrl } from './designs';
import { canvasFrameDocument, designFileRefs, designZipName, frameFileName, type LeftOut } from './design-canvas';

export { leftOutNote, type LeftOut } from './design-canvas';

/** Files a frame names that could not be had for its export: web images that are gone, mostly. */
export class MissingFilesError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(missing.length === 1 ? `The image ${missing[0]} could not be had.` : `${missing.length} images could not be had: ${missing.join(', ')}.`);
    this.missing = missing;
  }
}

/**
 * The frame's page with every file inside it: `assets/…` and `kit/…` files, and the images from the
 * web it draws (fetched through the conductor, the same bytes the artboard shows). One that cannot
 * be had fails the frame, naming it, rather than leaving a hole; with `anyway` it is left out, as the
 * artboard shows it.
 */
async function selfContained(
  designId: string,
  frame: Pick<DesignFrame, 'width' | 'height' | 'html'>,
  kit: DesignKit,
  anyway: boolean,
  tried: Set<string>,
  cache: Map<string, Promise<string | undefined>>,
): Promise<string> {
  const refs = [...new Set([...designFileRefs(frame.html), ...designFileRefs(kit.css, 'css')])];
  // A web image the artboard could not have is asked for once more, once per export (not per frame).
  // Shared kit fonts/assets are data-URL-encoded once per export batch instead of once per frame.
  const urls = await Promise.all(
    refs.map((r) => {
      let p = cache.get(r);
      if (!p) {
        const fresh = !tried.has(r);
        tried.add(r);
        p = designFileDataUrl(designId, r, kit.version, { fresh });
        cache.set(r, p);
      }
      return p;
    }),
  );
  const missing = refs.filter((_, i) => !urls[i]);
  if (missing.length && !anyway) throw new MissingFilesError(missing);
  const files = new Map(refs.flatMap((r, i) => (urls[i] ? [[r, urls[i]!] as const] : [])));
  // As the artboard draws it (no nested pages), with every address inside the page.
  return canvasFrameDocument(frame, kit, (ref) => files.get(ref));
}

/** One frame as a PNG of exactly width × height pixels. */
export async function framePng(
  designId: string,
  frame: Pick<DesignFrame, 'width' | 'height' | 'html'>,
  kit: DesignKit,
  anyway = false,
  tried = new Set<string>(),
  cache = new Map<string, Promise<string | undefined>>(),
): Promise<Blob> {
  const html = await selfContained(designId, frame, kit, anyway, tried, cache);
  const host = window.crewHost?.renderDesignFrame;
  if (host) {
    const bytes = await host(html, frame.width, frame.height);
    return new Blob([bytes as BlobPart], { type: 'image/png' });
  }
  return foreignObjectPng(html, frame.width, frame.height);
}

/** The browser's way: the page as XHTML in an SVG, drawn into a canvas. */
async function foreignObjectPng(html: string, width: number, height: number): Promise<Blob> {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const s of doc.querySelectorAll('script')) s.remove();
  const xhtml = new XMLSerializer().serializeToString(doc.documentElement);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject x="0" y="0" width="100%" height="100%">${xhtml}</foreignObject></svg>`;
  const image = new Image(width, height);
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser cannot export images.');
  context.drawImage(image, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not export the PNG.'))), 'image/png'));
}

/**
 * Exports frames: one is a PNG, several a zip of PNGs named by their keys. A single frame with an
 * image that cannot be had fails (MissingFilesError: the owner may export it anyway). In a zip such
 * a frame is left out and the rest still go: one dead link does not hold up thirty frames. Resolves
 * the frames left out; with `anyway` none are, their missing images left out instead (leftOutNote's
 * `again`: the whole selection once more, as one zip).
 */
export async function exportFrames(
  designId: string,
  title: string,
  frames: Pick<DesignFrame, 'key' | 'title' | 'width' | 'height' | 'html'>[],
  kit: DesignKit,
  opts: { anyway?: boolean } = {},
): Promise<LeftOut[]> {
  const anyway = opts.anyway ?? false;
  const tried = new Set<string>();
  const cache = new Map<string, Promise<string | undefined>>();
  if (frames.length === 1) {
    const f = frames[0]!;
    saveBlob(await framePng(designId, f, kit, anyway, tried, cache), frameFileName(f));
    return [];
  }
  const files: { name: string; bytes: Uint8Array }[] = [];
  const left: LeftOut[] = [];
  // One at a time: a design can hold long page mockups, and each is drawn at full size.
  for (const f of frames) {
    try {
      files.push({ name: frameFileName(f), bytes: new Uint8Array(await (await framePng(designId, f, kit, anyway, tried, cache)).arrayBuffer()) });
    } catch (err) {
      if (!(err instanceof MissingFilesError)) throw err;
      left.push({ key: f.key, title: f.title, missing: err.missing });
    }
  }
  if (!files.length) throw new MissingFilesError([...new Set(left.flatMap((l) => l.missing))]);
  saveBlob(zipFiles(files), designZipName(title));
  return left;
}

function saveBlob(blob: Blob, name: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

// ---------------------------------------------------------------------------
// A plain zip, without compression: PNGs are compressed already.

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function zipFiles(files: { name: string; bytes: Uint8Array }[]): Blob {
  const encoder = new TextEncoder();
  const today = new Date();
  const date = ((today.getFullYear() - 1980) << 9) | ((today.getMonth() + 1) << 5) | today.getDate();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const crc = crc32(file.bytes);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, file.bytes.length, true);
    local.setUint32(22, file.bytes.length, true);
    local.setUint16(26, name.length, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(14, date, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, file.bytes.length, true);
    entry.setUint32(24, file.bytes.length, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    parts.push(new Uint8Array(local.buffer), name, file.bytes);
    central.push(new Uint8Array(entry.buffer), name);
    offset += 30 + name.length + file.bytes.length;
  }
  const size = central.reduce((sum, part) => sum + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)] as BlobPart[], { type: 'application/zip' });
}
