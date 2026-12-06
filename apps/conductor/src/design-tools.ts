// Designs as tools for agents: an agent puts fixed-size HTML frames (ads, posters, page mockups) on
// a design the owner sees live in the app, reads the owner's edits back, and renders frames to look
// at them. Designs are drafts: these tools follow the agent's own approval policy, like
// show_preview, and spend nothing.
//
// An agent with a drafts/ folder works in files: get_design { saveTo } writes each frame as a page
// that opens on its own (kit/kit.css and assets/ beside it), and put_design_frames { file } reads a
// page back, keeps its <style> blocks and body, drops scripts and the kit stylesheet link, and
// stores the local images it names with the design. So html never has to pass through its context.

import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, posix } from 'node:path';
import {
  DESIGN_LIMITS,
  decodeHtml,
  designFrameDocument,
  designRefs,
  CREW_BODY_ATTRS,
  escapeHtmlAttr,
  liftCrewBody,
  splitLeadingStyles,
  wrapCrewBody,
  isImagePlace,
  mapHtmlUrls,
  tokenizeHtml,
  type DesignFrame,
  type DesignKit,
  type DesignResponse,
  type DesignSummary,
  type HtmlToken,
  type HtmlUrlPlace,
} from '@crew/protocol';
import { designKitGuide } from '@crew/sdk/design-kit';
import { MAX_INLINE_IMAGE_BYTES, MAX_INLINE_IMAGES, MAX_INLINE_TOTAL_BYTES, openDraft, readFrom, type ToolImage, type ToolResult } from './create-tools.ts';
import { DesignInputError, parseFrameKey, sniffDesignImage, type Designs } from './designs.ts';
import type { RenderJob, RenderResult } from './design-render.ts';

/** Crew's design tools. A team's own tool or specialist with one of these names wins. */
export const DESIGN_TOOLS = new Set(['list_designs', 'create_design', 'get_design', 'put_design_frames', 'delete_design_frames', 'render_design']);

export function designToolClashes(toolNames: readonly string[]): string[] {
  return toolNames.filter((n) => DESIGN_TOOLS.has(n));
}

/** How to write a frame, for the tool descriptions. The kit part comes from the team's own kit. */
export function designGuide(kit: DesignKit): string {
  return [
    'A design is a board of fixed-size HTML frames (ads, posters, page sections) that the owner sees live in Crew, arranges, edits and exports as PNG.',
    'Each frame is the body content of one page of exactly width x height pixels, never a whole document: a <style> block first, then the markup, with a fixed pixel layout.',
    designKitGuide(kit),
    'Make each text block one element (h1, p, div) with only inline children (em, strong, span, br), so the owner can click it and edit it.',
    'Images: assets/<file> (stored with the design: put_design_frames stores local and attachments/ images for you) or https links. Scripts never run and web fonts other than the kit\'s are not loaded.',
    'Group formats in rows, e.g. "Story 1080×1920", "Feed 4:5 1080×1350", "Feed 1:1 1080×1080": frames with the same row line up, one column per concept.',
  ].join(' ');
}

export interface DesignToolDeps {
  designs: Designs;
  kit(): { kit: DesignKit; file(name: string): { mime: string; data: Buffer } | undefined };
  /** Whether the thread's owner may see a thread (designs of other threads). */
  canSee(threadId: string): boolean;
  /** A file in a thread's attachments folder, or undefined. */
  attachmentFile(threadId: string, file: string): { mime: string; data: Buffer } | undefined;
  /** Save a rendered PNG in the thread's attachments (answers its name there), and refresh the agent's copy. */
  saveAttachment(threadId: string, name: string, data: Buffer): string;
  /** Renders frames to images (design-render.ts), with images from the web only for an agent with web access. */
  render(jobs: RenderJob[], opts: { kit: DesignKit; file(ref: string): { mime: string; data: Buffer } | undefined }): Promise<RenderResult>;
  /** Whether the agent may use the web: without it, its renders leave images from the web out. */
  webAccess: boolean;
  /** The card in the chat: an agent made a design or put frames on one. */
  announce(design: DesignSummary, frames: string[]): void;
}

export interface DesignToolContext {
  threadId: string;
  workdir: string;
  /** The agent may read and write its drafts/ folder. */
  canReadDrafts: boolean;
}

export async function runDesignTool(deps: DesignToolDeps, ctx: DesignToolContext, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
  switch (tool) {
    case 'list_designs':
      return listDesigns(deps, ctx);
    case 'create_design': {
      const design = deps.designs.create(args.title, ctx.threadId);
      deps.announce(design, []);
      return JSON.stringify({ design: { id: design.id, title: design.title }, note: 'The owner sees it in this thread and in Designs. Put frames on it with put_design_frames.' }, null, 2);
    }
    case 'get_design':
      return getDesign(deps, ctx, args);
    case 'put_design_frames':
      return putDesignFrames(deps, ctx, args);
    case 'delete_design_frames': {
      const design = findDesign(deps, ctx, args.design);
      const after = deps.designs.deleteFrames(design.id, args.keys, { threadId: ctx.threadId });
      return JSON.stringify({ design: brief(after), frames: after.frames.map((f) => f.key) }, null, 2);
    }
    case 'render_design':
      return renderDesign(deps, ctx, args);
    default:
      throw new Error(`Unknown tool ${tool}`);
  }
}

// ---------------------------------------------------------------------------

const brief = (d: DesignSummary) => ({ id: d.id, title: d.title, frameCount: d.frameCount });

/** A design by id (or exact title) that this thread's owner may see. */
function findDesign(deps: DesignToolDeps, ctx: DesignToolContext, raw: unknown): DesignResponse {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) throw new DesignInputError('Name the design: its id from list_designs.');
  let design = deps.designs.get(value);
  if (!design) {
    const byTitle = [...deps.designs.list(), ...deps.designs.list({ archived: true })].filter(
      (d) => d.title.toLowerCase() === value.toLowerCase() && (d.threadId === ctx.threadId || deps.canSee(d.threadId)),
    );
    const pick = byTitle.find((d) => d.threadId === ctx.threadId) ?? byTitle[0];
    design = pick ? deps.designs.get(pick.id) : undefined;
  }
  if (!design || (design.threadId !== ctx.threadId && !deps.canSee(design.threadId))) {
    throw new DesignInputError(`No design "${value}". list_designs lists the ones you can use.`);
  }
  return design;
}

function listDesigns(deps: DesignToolDeps, ctx: DesignToolContext): string {
  const all = deps.designs.list();
  const mine = all.filter((d) => d.threadId === ctx.threadId);
  const others = all.filter((d) => d.threadId !== ctx.threadId && deps.canSee(d.threadId)).slice(0, 50);
  const show = (d: DesignSummary) => ({ id: d.id, title: d.title, frames: d.frameCount, updatedAt: new Date(d.updatedAt).toISOString() });
  return JSON.stringify(
    {
      thisThread: mine.map(show),
      otherThreads: others.map((d) => ({ ...show(d), thread: d.threadTitle })),
      ...(mine.length || others.length ? {} : { note: 'No designs yet. create_design makes one in this thread (or put_design_frames with a title).' }),
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// Files in drafts/

/** A path the agent names inside drafts/ ("drafts/x/y" or "x/y"), as clean segments. */
function draftSegments(raw: string, what: string): string[] {
  const rel = raw.trim().replace(/^\.\//, '').replace(/^drafts\/?/, '').replace(/\/+$/, '');
  const segs = rel ? rel.split('/') : [];
  if (!segs.length || segs.some((s) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s))) {
    throw new DesignInputError(`${what} must be a folder or file inside drafts/, like drafts/spring-ads (letters, numbers, dots, dashes).`);
  }
  return segs;
}

function draftsRoot(ctx: DesignToolContext): string {
  if (!ctx.canReadDrafts) throw new DesignInputError('You have no drafts/ folder: pass html instead of files.');
  const dir = join(realpathSync(ctx.workdir), 'drafts');
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory() || realpathSync(dir) !== dir) throw new DesignInputError('drafts/ is not a folder.');
  return dir;
}

/**
 * Writes files under drafts/<segments>. Every folder on the way must be a real folder (made when
 * missing), never a link; a file is opened without following a link, and one with other names
 * (a hard link) is never overwritten.
 */
function writeDraftFiles(ctx: DesignToolContext, base: string[], files: Array<{ path: string[]; data: string | Buffer }>): void {
  const root = draftsRoot(ctx);
  const ensureDir = (segs: string[]) => {
    let cur = root;
    for (const s of segs) {
      cur = join(cur, s);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st) mkdirSync(cur, { mode: 0o755 });
      else if (st.isSymbolicLink() || !st.isDirectory()) throw new DesignInputError(`drafts/${segs.join('/')} is not a folder.`);
    }
    return cur;
  };
  for (const f of files) {
    const segs = [...base, ...f.path];
    const dir = ensureDir(segs.slice(0, -1));
    const target = join(dir, segs.at(-1)!);
    let fd: number;
    try {
      fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
    } catch {
      throw new DesignInputError(`drafts/${segs.join('/')} cannot be written (is it a link?).`);
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) throw new DesignInputError(`drafts/${segs.join('/')} is not a plain file.`);
      ftruncateSync(fd, 0);
      const buf = typeof f.data === 'string' ? Buffer.from(f.data) : f.data;
      let off = 0;
      while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off, off);
    } finally {
      closeSync(fd);
    }
  }
}

/** A file inside drafts/ (by its path from the agent's folder, e.g. "drafts/ads/a.html"), read whole. */
function readDraft(ctx: DesignToolContext, path: string, max: number): Buffer {
  draftsRoot(ctx);
  const rel = path.replace(/^drafts\//, '');
  const { fd, size } = openDraft(ctx, rel, path);
  try {
    if (size > max) throw new DesignInputError(`${path} is larger than ${Math.round(max / (1024 * 1024))} MB.`);
    return readFrom(fd, size);
  } finally {
    closeSync(fd);
  }
}

/** The base rules and the kit, as a stylesheet in a kit/ folder next to saved pages. */
function kitStylesheet(kit: DesignKit): string {
  // The page as designFrameDocument makes it, minus the size: one source for the base rules.
  const doc = designFrameDocument({ width: 1, height: 1, html: '' }, { css: kit.css.replace(/(["'(,\s])kit\//g, '$1') });
  const style = /<style>([\s\S]*)\nhtml,body\{width:1px;height:1px\}<\/style>/.exec(doc)?.[1] ?? '';
  return `/* Written by Crew: the team's design kit, as every frame is drawn with it. Changes here are not kept. */\n${style}\n`;
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A frame's html as a page's body: a data-crew-body wrapper's class and style back on <body> (pageToFrameHtml wraps them again). */
function pageBody(html: string): string {
  const lifted = liftCrewBody(html);
  if (!lifted) return `<body>\n${html.trim()}`;
  const attrs = lifted.attrs.map((a) => ` ${a.name}="${escapeHtmlAttr(a.value)}"`).join('');
  return `<body${attrs}>\n${lifted.styles ? `${lifted.styles}\n` : ''}${lifted.inner.trim()}`;
}

/** A frame as a page that opens on its own next to kit/ and assets/. */
export function frameToPage(frame: Pick<DesignFrame, 'key' | 'row' | 'title' | 'width' | 'height' | 'html'>): string {
  const meta = escapeHtml(JSON.stringify({ key: frame.key, row: frame.row, width: frame.width, height: frame.height }));
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(frame.title)}</title>
<meta name="crew-frame" content="${meta}">
<link rel="stylesheet" href="kit/kit.css">
<style data-crew-frame>html,body{width:${frame.width}px;height:${frame.height}px}</style>
</head>
${pageBody(frame.html)}
</body>
</html>
`;
}

async function getDesign(deps: DesignToolDeps, ctx: DesignToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const design = findDesign(deps, ctx, args.design);
  const saveTo = typeof args.saveTo === 'string' && args.saveTo.trim() ? args.saveTo : undefined;
  const meta = (f: DesignFrame) => ({ key: f.key, row: f.row, title: f.title, width: f.width, height: f.height, updatedBy: f.updatedBy, updatedAt: new Date(f.updatedAt).toISOString() });
  // Only some frames: only they are given (or saved), and only they count as read for the overwrite guard.
  const only = Array.isArray(args.keys) && args.keys.length ? [...new Set(args.keys.map(parseFrameKey))] : undefined;
  const missing = (only ?? []).filter((k) => !design.frames.some((f) => f.key === k));
  if (missing.length) throw new DesignInputError(`No frame ${missing.join(', ')} on this design.`);
  const frames = only ? design.frames.filter((f) => only.includes(f.key)) : design.frames;
  if (!saveTo) {
    deps.designs.markSeen(design.id, ctx.threadId, only);
    return JSON.stringify({ design: brief(design), frames: frames.map((f) => ({ ...meta(f), html: f.html })) }, null, 2);
  }
  const base = draftSegments(saveTo, 'saveTo');
  const { kit, file } = deps.kit();
  const files: Array<{ path: string[]; data: string | Buffer }> = [{ path: ['kit', 'kit.css'], data: kitStylesheet(kit) }];
  const refs = new Set<string>(designRefs(kit.css, 'css'));
  for (const f of frames) {
    files.push({ path: [`${f.key}.html`], data: frameToPage(f) });
    for (const r of designRefs(f.html)) refs.add(r);
  }
  const notFound: string[] = [];
  for (const ref of refs) {
    const [top, ...rest] = ref.split('/');
    const data = top === 'assets' ? deps.designs.assetFile(design.id, rest.join('/'))?.data : file(rest.join('/'))?.data;
    if (data) files.push({ path: [top!, ...rest], data });
    else notFound.push(ref);
  }
  writeDraftFiles(ctx, base, files);
  deps.designs.markSeen(design.id, ctx.threadId, only);
  const folder = `drafts/${base.join('/')}`;
  return JSON.stringify(
    {
      design: brief(design),
      folder,
      frames: frames.map((f) => ({ ...meta(f), file: `${folder}/${f.key}.html` })),
      ...(notFound.length ? { missing: notFound } : {}),
      note:
        'Each frame is a page you can edit and open on its own (kit/kit.css and assets/ are beside it; do not edit kit/). ' +
        'Frames by the owner (updatedBy "owner") hold their edits: build on them. Put changed pages back with put_design_frames { frames: [{ key, file }] }.',
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// From a page (or html) to a frame

interface PageMeta {
  key?: string;
  row?: string;
  width?: number;
  height?: number;
  title?: string;
}

/** What a saved page says about its frame (the crew-frame meta and its <title>), each decoded once. */
export function pageMeta(page: string): PageMeta {
  const out: PageMeta = {};
  const tokens = tokenizeHtml(page);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type !== 'start') continue;
    if (t.name === 'body') break;
    if (t.name === 'title' && out.title === undefined) {
      const raw = tokens[i + 1]?.type === 'raw' ? page.slice(tokens[i + 1]!.start, tokens[i + 1]!.end) : '';
      const title = decodeHtml(raw).trim();
      if (title) out.title = title;
    }
    if (t.name === 'meta' && t.attrs.find((a) => a.name === 'name')?.value === 'crew-frame') {
      try {
        const j = JSON.parse(t.attrs.find((a) => a.name === 'content')?.value ?? '') as Record<string, unknown>;
        if (typeof j.key === 'string') out.key = j.key;
        if (typeof j.row === 'string') out.row = j.row;
        if (typeof j.width === 'number') out.width = j.width;
        if (typeof j.height === 'number') out.height = j.height;
      } catch {
        // A broken meta: the frame's fields must be given.
      }
    }
  }
  return out;
}

/**
 * A whole page reduced to a frame's body content: its <style> blocks (not Crew's own size rule),
 * then the body, without scripts. A link to the kit's stylesheet is dropped (every frame has the
 * kit); any other stylesheet link is refused, as it would not load. A body's own class and style go
 * on a wrapper <div data-crew-body> around its content (frames have no <body> of their own; the
 * wrapper fills the frame), which a saved page keeps as it is, so get_design saveTo and put again
 * change nothing. A fragment stays as it is. The body runs to the last </body>, so a stray one
 * inside the frame does not cut it short. Read with one tokenising pass, so a "<body>" inside a
 * style, a comment or an attribute is not the body.
 */
export function pageToFrameHtml(page: string): string {
  const tokens = tokenizeHtml(page);
  const open = tokens.findIndex((t) => t.type === 'start' && t.name === 'body');
  if (open < 0) {
    if (tokens.some((t) => (t.type === 'start' && (t.name === 'html' || t.name === 'head')) || (t.type === 'decl' && /^<!doctype/i.test(page.slice(t.start, t.end))))) {
      throw new DesignInputError('The page has no <body>.');
    }
    return withoutScripts(page).trim();
  }
  const bodyTag = tokens[open] as Extract<HtmlToken, { type: 'start' }>;
  let close = -1;
  let endHtml = -1;
  for (let i = tokens.length - 1; i > open; i--) {
    const t = tokens[i]!;
    if (t.type === 'end' && t.name === 'body') {
      close = i;
      break;
    }
    if (t.type === 'end' && t.name === 'html' && endHtml < 0) endHtml = i;
  }
  const bodyEnd = close >= 0 ? tokens[close]!.start : endHtml >= 0 ? tokens[endHtml]!.start : page.length;
  const styles: string[] = [];
  for (let i = 0; i < open; i++) {
    const t = tokens[i]!;
    if (t.type !== 'start') continue;
    if (t.name === 'link') {
      const href = t.attrs.find((a) => a.name === 'href')?.value.trim() ?? '';
      const rel = t.attrs.find((a) => a.name === 'rel')?.value ?? '';
      if (/^(?:\.\/)?(?:[^?#]*\/)?kit(?:\/[^?#/]*)?\.css(?:[?#].*)?$/i.test(href)) continue;
      if (/(?:^|\s)stylesheet(?:\s|$)/i.test(rel)) throw new DesignInputError(`Frames only get the team's kit; put these styles in the page instead: ${page.slice(t.start, t.end)}`);
      continue;
    }
    if (t.name === 'style' && !t.attrs.some((a) => a.name.startsWith('data-crew-'))) {
      // The element as written: its start tag, its CSS and its end tag.
      const raw = tokens[i + 1]?.type === 'raw' ? tokens[i + 1]! : undefined;
      const end = tokens[raw ? i + 2 : i + 1];
      const stop = end?.type === 'end' && end.name === 'style' ? end.end : (raw?.end ?? t.end);
      styles.push(page.slice(t.start, stop));
    }
  }
  let body = withoutScripts(page.slice(bodyTag.end, bodyEnd)).trim();
  const kept = bodyTag.attrs.filter((a) => CREW_BODY_ATTRS.has(a.name) && a.value.trim());
  // The body's own leading <style> blocks stay in front of the wrapper, as a frame keeps them.
  if (kept.length) {
    const lead = splitLeadingStyles(body);
    body = wrapCrewBody(lead.styles, kept, lead.rest);
  }
  return [...styles, body].join('\n').trim();
}

/**
 * html without its <script> elements, read the way a browser tokenises it rather than with one
 * pattern: a script runs to the first </script (so a "</script>" in its code ends it there, as in a
 * browser), and "<script" inside a comment, an attribute value or a <style> is left alone. Stray
 * </script> tags go too. Everything else comes out character for character.
 */
export function withoutScripts(html: string): string {
  let out = '';
  let at = 0;
  for (const t of tokenizeHtml(html)) {
    // A script's start tag, its code and its end tag (or a stray one).
    if ((t.type === 'start' || t.type === 'end' || t.type === 'raw') && t.name === 'script') {
      out += html.slice(at, t.start);
      at = t.end;
    }
  }
  return at ? out + html.slice(at) : html;
}

/**
 * Stores the images html names from the agent's folder (drafts/… or attachments/…, relative to
 * `fromDir`) with the design and points the html at them (assets/<file>), wherever a browser would
 * load them (src in any case, every srcset candidate, svg hrefs, posters, inline styles and <style>
 * blocks). Links to the web, data: urls, kit/ files and the design's own assets stay. A name that
 * leads nowhere is refused.
 */
function storeLocalImages(deps: DesignToolDeps, ctx: DesignToolContext, designId: string, html: string, fromDir: string): string {
  const stored = new Map<string, string>();
  const missing: string[] = [];
  const swap = (raw: string, place: HtmlUrlPlace): string | undefined => {
    const value = raw.trim();
    if (!value || !isImagePlace(place) || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(value) || /^(?:\.\/)?kit\//.test(value)) return undefined;
    const clean = value.split(/[?#]/)[0]!;
    const path = posix.normalize(posix.join(fromDir, clean));
    if (stored.has(path)) return stored.get(path);
    let data: Buffer | undefined;
    let name = posix.basename(path);
    if (path.startsWith('drafts/') && ctx.canReadDrafts) {
      try {
        data = readDraft(ctx, path, DESIGN_LIMITS.asset);
      } catch (err) {
        if (!(err instanceof Error) || !/was not found|must stay inside/.test(err.message)) throw err;
      }
    } else if (/^attachments\/[\w][\w.-]*$/.test(path)) {
      data = deps.attachmentFile(ctx.threadId, path.slice('attachments/'.length))?.data;
    }
    // assets/<file> the design already has (a page saved by get_design names them so).
    const own = /^(?:\.\/)?assets\/([^/]+)$/.exec(clean);
    if (!data && own && deps.designs.assetFile(designId, own[1]!)) return undefined;
    if (!data) {
      missing.push(value);
      return undefined;
    }
    if (!sniffDesignImage(data)) throw new DesignInputError(`${value} is not a PNG, JPEG, WebP or GIF image.`);
    name = name.replace(/-[0-9a-f]{12}(\.[a-z]+)$/, '$1');
    const { ref } = deps.designs.saveAsset(designId, name, data);
    stored.set(path, ref);
    return ref;
  };
  const out = mapHtmlUrls(html, swap);
  if (missing.length) {
    throw new DesignInputError(
      `Images not found: ${[...new Set(missing)].join(', ')}. Name images by a path in drafts/ or attachments/ (relative to the page), an https link, or assets/<file> the design already has.`,
    );
  }
  return out;
}

const PAGE_MAX = 2 * 1024 * 1024;

async function putDesignFrames(deps: DesignToolDeps, ctx: DesignToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const list = Array.isArray(args.frames) ? args.frames : [];
  if (!list.length) throw new DesignInputError('Send at least one frame.');
  if (list.length > DESIGN_LIMITS.framesPerPush) throw new DesignInputError(`Send at most ${DESIGN_LIMITS.framesPerPush} frames per call.`);
  // Pages are read (and checked) before anything is made.
  const pages = list.map((raw, i) => {
    const f = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    if (typeof f.file === 'string' && f.file.trim()) {
      const segs = draftSegments(f.file, `frames[${i}].file`);
      const path = `drafts/${segs.join('/')}`;
      const page = readDraft(ctx, path, PAGE_MAX).toString('utf8');
      return { f, html: pageToFrameHtml(page), meta: pageMeta(page), fromDir: posix.dirname(path) };
    }
    if (typeof f.html !== 'string') throw new DesignInputError(`frames[${i}] needs html or a file.`);
    return { f, html: f.html, meta: {} as PageMeta, fromDir: '.' };
  });
  let design: DesignResponse | undefined;
  let made = false;
  if (args.design !== undefined && args.design !== null && String(args.design).trim()) design = findDesign(deps, ctx, args.design);
  else if (typeof args.title === 'string' && args.title.trim()) {
    design = deps.designs.get(deps.designs.create(args.title, ctx.threadId).id)!;
    made = true;
  } else {
    const mine = deps.designs.list().filter((d) => d.threadId === ctx.threadId);
    throw new DesignInputError(
      mine.length
        ? `Name the design: ${mine.map((d) => `${d.id} ("${d.title}")`).join(', ')}. Or pass a title to make a new one.`
        : 'There is no design in this thread yet: pass a title to make one.',
    );
  }
  try {
    const frames = pages.map(({ f, html, meta, fromDir }) => ({
      key: f.key ?? meta.key,
      row: f.row ?? meta.row,
      title: f.title ?? meta.title,
      width: f.width ?? meta.width,
      height: f.height ?? meta.height,
      html: storeLocalImages(deps, ctx, design!.id, html, fromDir),
    }));
    const { design: after, written } = deps.designs.putFrames(design.id, frames, { threadId: ctx.threadId });
    deps.announce(after, written);
    return JSON.stringify(
      {
        design: brief(after),
        ...(made ? { made: true } : {}),
        written: after.frames.filter((f) => written.includes(f.key)).map((f) => ({ key: f.key, row: f.row, width: f.width, height: f.height, x: f.x, y: f.y })),
        note: 'The owner sees these live in this thread and in Designs. Check how they look with render_design before you say they are done.',
      },
      null,
      2,
    );
  } catch (err) {
    // A design made for this call and left empty by its failure is not kept.
    if (made && !deps.designs.get(design.id)?.frameCount) deps.designs.remove(design.id);
    throw err;
  }
}

// ---------------------------------------------------------------------------

/** The longest side of an image an agent looks at (larger ones are scaled down by the model anyway). */
const LOOK_SIDE = 1568;
const MAX_RENDERS = 8;

async function renderDesign(deps: DesignToolDeps, ctx: DesignToolContext, args: Record<string, unknown>): Promise<ToolResult> {
  const design = findDesign(deps, ctx, args.design);
  const keys = Array.isArray(args.keys) && args.keys.length ? [...new Set(args.keys.map(parseFrameKey))] : design.frames.map((f) => f.key);
  const missing = keys.filter((k) => !design.frames.some((f) => f.key === k));
  if (missing.length) throw new DesignInputError(`No frame ${missing.join(', ')} on this design.`);
  if (!keys.length) throw new DesignInputError('The design has no frames yet.');
  if (keys.length > MAX_RENDERS) throw new DesignInputError(`Render at most ${MAX_RENDERS} frames per call: pass keys.`);
  const frames = keys.map((k) => design.frames.find((f) => f.key === k)!);
  const { kit, file } = deps.kit();
  const resolve = (ref: string) => {
    const [top, ...rest] = ref.split('/');
    return top === 'assets' ? deps.designs.assetFile(design.id, rest.join('/')) : file(rest.join('/'));
  };
  const look = (f: DesignFrame) => Math.min(1, LOOK_SIDE / Math.max(f.width, f.height));
  // Full size for the file; a smaller look for the agent's eyes, when the full one is too big.
  const jobs: RenderJob[] = [];
  for (const f of frames) {
    jobs.push({ frame: f });
    if (look(f) < 1) jobs.push({ frame: f, scale: look(f), format: 'jpeg' });
  }
  const { shots, pages } = await deps.render(jobs, { kit, file: resolve });
  const images: ToolImage[] = [];
  let inlineBytes = 0;
  let at = 0;
  const out = frames.map((f) => {
    const report = pages[at]!;
    const full = shots[at++]!;
    const small = look(f) < 1 ? shots[at++]! : undefined;
    // Images from the web the shot is missing, and why: the agent must not take a hole for its design.
    const outside = {
      ...(report.leftOut.length
        ? {
            leftOut: report.leftOut,
            why: deps.webAccess
              ? 'The frame names more images from the web than one render fetches; store them with the design instead.'
              : 'You have no web access, so images from the web are not fetched for your renders: they show empty. Store images with the design (a path in drafts/ or attachments/) to see them.',
          }
        : {}),
      ...(report.failed.length ? { failed: report.failed } : {}),
    };
    const name = `design-${f.key}-${createHash('sha256').update(full).digest('hex').slice(0, 10)}.png`;
    const saved = deps.saveAttachment(ctx.threadId, name, full);
    const show = small ?? full;
    let inline = false;
    if (images.length < MAX_INLINE_IMAGES && show.length <= MAX_INLINE_IMAGE_BYTES && inlineBytes + show.length <= MAX_INLINE_TOTAL_BYTES) {
      images.push({ data: show.toString('base64'), mimeType: small ? 'image/jpeg' : 'image/png' });
      inlineBytes += show.length;
      inline = true;
    }
    return {
      key: f.key,
      width: f.width,
      height: f.height,
      file: saved,
      ...(inline ? (small ? { shownAt: `${Math.round(look(f) * 100)}%` } : {}) : { shownInline: false }),
      ...(Object.keys(outside).length ? { imagesFromTheWeb: outside } : {}),
    };
  });
  return {
    text: JSON.stringify(
      {
        design: brief(design),
        frames: out,
        note: 'Look at each image above before you reply: text that runs out of its box, overlaps, empty space, missing images or fonts. Full-size PNGs are in attachments/. A frame not shown inline: render it on its own.',
      },
      null,
      2,
    ),
    ...(images.length ? { images } : {}),
  };
}
