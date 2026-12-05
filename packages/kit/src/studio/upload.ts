import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, join, sep } from 'node:path';
import { z } from 'zod';
import { defineTool } from '@crew/sdk/define';
import { callStudio, studioFromEnv } from './client.ts';
import { shrinkVideo } from './shrink-video.ts';

// Puts finished files into a Studio workspace's assets, so each gets a public
// CDN link another agent or tool can use (Meta ads take images and videos by
// URL, not as files; a PDF or a self-contained HTML page can be shared by
// link, and Studio runs HTML sandboxed). Uploads come from the agent's own session folder only:
// drafts/ (what it made) and attachments/ (what the owner attached in the
// thread). No approval: it costs nothing, but every link is public, so only
// final work goes up, and every call makes new links.

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const VIDEO_TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
const DOCUMENT_TYPES: Record<string, string> = { '.pdf': 'application/pdf', '.html': 'text/html', '.htm': 'text/html' };
type Kind = 'image' | 'video' | 'document';

function kindOf(ext: string): { kind: Kind; contentType: string } | null {
  if (IMAGE_TYPES[ext]) return { kind: 'image', contentType: IMAGE_TYPES[ext] };
  if (VIDEO_TYPES[ext]) return { kind: 'video', contentType: VIDEO_TYPES[ext] };
  if (DOCUMENT_TYPES[ext]) return { kind: 'document', contentType: DOCUMENT_TYPES[ext] };
  return null;
}
/** Studio's MCP takes at most 8 MiB per file; bigger videos are made smaller first (shrink-video.ts). */
const MAX_BYTES = 8 * 1024 * 1024;
/** The biggest video that is read in to be made smaller. */
const MAX_VIDEO_SOURCE_BYTES = 300 * 1024 * 1024;
const FOLDERS = ['drafts', 'attachments'];

/**
 * A file in the session's drafts/ or attachments/. Both must be real folders in
 * the session folder (an agent that can write could swap one for a link to
 * somewhere else), and the file, links followed, must be inside one of them.
 */
function sessionFile(rel: string): string {
  const cwd = process.cwd();
  if (!existsSync(join(cwd, 'AGENTS.md'))) throw new Error('studio_upload only runs in an agent session.');
  const root = realpathSync(cwd);
  const target = join(root, rel);
  const real = existsSync(target) ? realpathSync(target) : null;
  if (real && insideSession(root, real)) return real;
  throw new Error(`${rel}: not a file in drafts/ or attachments/.`);
}

/** `real` (a path without links) is a file under a real drafts/ or attachments/ in `root`. */
function insideSession(root: string, real: string): boolean {
  return FOLDERS.some((folder) => {
    const base = join(root, folder);
    const st = lstatSync(base, { throwIfNoEntry: false });
    // Missing, or a link: never trusted.
    return st?.isDirectory() === true && real.startsWith(base + sep) && statSync(real).isFile();
  });
}

/**
 * Reads a checked file through one open handle, then checks again that the
 * path still has no links, still lies inside the session and is still the file
 * that was opened. A file swapped between the check and the read is refused.
 */
function readChecked(rel: string, path: string, max = MAX_BYTES): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    const root = realpathSync(process.cwd());
    const now = statSync(path, { throwIfNoEntry: false });
    if (
      !opened.isFile() ||
      realpathSync(path) !== path ||
      !insideSession(root, path) ||
      !now ||
      now.ino !== opened.ino ||
      now.dev !== opened.dev
    ) {
      throw new Error(`${rel} changed while it was being read; nothing was uploaded for it.`);
    }
    if (opened.size > max) throw new Error(`${rel} is over ${max / (1024 * 1024)} MB.`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

interface Uploaded {
  file: string;
  kind: Kind;
  id?: string;
  url?: string;
  /** Set when a video was made smaller to fit: what went up instead. */
  converted?: string;
}

function pick(result: unknown, key: 'output' | 'file'): { id?: string; url?: string } {
  const v = (result as Record<string, { id?: unknown; url?: unknown } | undefined>)?.[key];
  return { id: typeof v?.id === 'string' ? v.id : undefined, url: typeof v?.url === 'string' ? v.url : undefined };
}

export const studioUploadTool = (opts: { url: string; name?: string }) => {
  const studio = opts.name ?? 'Studio';
  return defineTool({
    description:
      `Upload final files to ${studio} and get a public CDN link for each: images (PNG, JPG, WebP, GIF), short videos (MP4, MOV, WebM) ` +
      'and documents (PDF, or a self-contained HTML page: everything inline, Studio runs it sandboxed), up to 8 MB each. ' +
      'A bigger video is first converted to a smaller MP4 (H.264, at most 1920 px) that fits; that can take a minute. ' +
      'For example for a Meta ad, or to share a report by link. Files from your drafts/ or the owner\'s attachments/ only. ' +
      'Every call makes new public links: upload only what is final, once. To update a video or document you uploaded before and keep its link, ' +
      'pass one file and its id as replace (same file type). Never call again after an error before checking the assets in Studio.',
    inputSchema: z.object({
      files: z
        .array(z.string().min(1).max(500))
        .min(1)
        .max(10)
        .describe('Paths in your session folder, e.g. "drafts/exports/winter/winter-4x5.png", "attachments/photo.jpg" or "drafts/report.html".'),
      replace: z
        .string()
        .uuid()
        .optional()
        .describe('Only with one video or document: the id of a file uploaded before, to update it at its existing link. Images cannot be replaced.'),
    }),
    env: ['STUDIO_MCP_TOKEN', 'STUDIO_MCP_URL'],
    async execute({ files, replace }) {
      // Check (and shrink) every file before the first upload, so a bad path uploads nothing.
      const checked: { rel: string; bytes: Buffer; kind: Kind; contentType: string; filename: string; converted?: string }[] = [];
      for (const rel of files) {
        const path = sessionFile(rel);
        const ext = extname(path).toLowerCase();
        const type = kindOf(ext);
        if (!type) throw new Error(`${rel}: only images (png, jpg, webp, gif), videos (mp4, mov, webm) and documents (pdf, html).`);
        const size = statSync(path).size;
        if (!size) throw new Error(`${rel} is empty.`);
        const shrink = type.kind === 'video' && size > MAX_BYTES;
        if (size > (shrink ? MAX_VIDEO_SOURCE_BYTES : MAX_BYTES)) throw new Error(`${rel} is over ${shrink ? 300 : 8} MB: upload it in ${studio} itself.`);
        // Read now, through the checked handle: later changes to the path do not matter.
        const bytes = readChecked(rel, path, shrink ? MAX_VIDEO_SOURCE_BYTES : MAX_BYTES);
        if (!bytes.length) throw new Error(`${rel} is empty.`);
        if (!shrink) {
          checked.push({ rel, bytes, ...type, filename: basename(path) });
          continue;
        }
        let small: Buffer;
        let warning: string | undefined;
        try {
          ({ bytes: small, warning } = await shrinkVideo(rel, bytes, ext, MAX_BYTES));
        } catch (err) {
          throw new Error(`${(err as Error).message} Upload it in ${studio} itself.`);
        }
        const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;
        checked.push({
          rel,
          bytes: small,
          kind: 'video',
          contentType: 'video/mp4',
          filename: `${basename(path, extname(path))}.mp4`,
          converted: `made smaller to fit: ${mb(bytes.length)} ${ext.slice(1).toUpperCase()} became a ${mb(small.length)} MP4${warning ? `; ${warning}` : ''}`,
        });
      }
      if (replace && (checked.length !== 1 || checked[0]!.kind === 'image')) {
        throw new Error('replace works for one video or document at a time; images always get a new link.');
      }

      const endpoint = studioFromEnv(opts.url);
      const uploaded: Uploaded[] = [];
      for (const f of checked) {
        const args = { filename: f.filename, contentType: f.contentType, data: f.bytes.toString('base64'), ...(replace ? { replace } : {}) };
        try {
          const result = await callStudio(endpoint, f.kind === 'image' ? 'upload_image' : 'upload_file', args);
          uploaded.push({ file: f.rel, kind: f.kind, ...pick(result, f.kind === 'image' ? 'output' : 'file'), ...(f.converted ? { converted: f.converted } : {}) });
        } catch (err) {
          const done = uploaded.length ? ` Already uploaded: ${uploaded.map((u) => `${u.file} → ${u.url}${u.converted ? ` (${u.converted})` : ''}`).join(', ')}.` : '';
          throw new Error(`${f.rel}: ${(err as Error).message}${done}`);
        }
      }
      return { uploaded };
    },
  });
};
