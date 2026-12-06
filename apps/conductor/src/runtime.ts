// The heart of the conductor. Threads own a root session (the lead, agent/);
// sessions run turns on their engine; the lead's subagent tools start or
// reuse a specialist's session in the same thread and wait for its answer.
// Specialists do not delegate further (one level, like eve).

import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import type {
  Board,
  BoardDetailResponse,
  SearchHit,
  AgentActivity,
  Attachment,
  AttachmentUpload,
  CrewEvent,
  CrewEventBody,
  Dm,
  DmMessage,
  DocFormat,
  DocResponse,
  DocStatus,
  DocSummary,
  DesignSummary,
  SpendResponse,
  Engine,
  InboxItem,
  InboxKind,
  Person,
  Pin,
  PinRequest,
  PinResponse,
  PinSource,
  QuestionOption,
  RoleSummary,
  ServerMessage,
  SharedDoc,
  SharedItem,
  SharedThread,
  StateResponse,
  Thread,
  ThreadDetailResponse,
  ThreadStatus,
  TurnStatus,
  Usage,
} from '@crew/protocol';
import { designOutsideImages, namePeople } from '@crew/protocol';
import { parseModel } from '@crew/sdk/define';
import { connections } from './connections.ts';
import { codexDenyPathsProblem } from './engines/codex.ts';
import { TEAM_ROOT, loadCrew, subagentToolName, type LoadedAgent, type LoadedCrew, type LoadedTool } from '@crew/sdk/load';
import { REAL_HOME, denyPaths, nodeChildEnv, paths, port, steeringEnabled } from './config.ts';
import { isEmail, type ArtifactRow, type BoardRow, type SessionRow, type Store } from './db.ts';
import { addUsage, engines, type EngineEvent, type McpServerSpec, type Steer } from './engines/index.ts';
import { LIST_PRICED_ENGINES, loadPrices, priceUsage } from './pricing.ts';
import { Media } from './media.ts';
import { CREATE_TOOLS, createToolClashes, runCreateTool, type ToolResult } from './create-tools.ts';
import { Designs, DesignNotFoundError, parseDesignTitle } from './designs.ts';
import { DESIGN_TOOLS, designGuide, designToolClashes, runDesignTool } from './design-tools.ts';
import { renderQueued } from './design-render.ts';
import { OutsideImageNames, WebImages } from './design-images.ts';
import { loadDesignKit, type LoadedDesignKit } from '@crew/sdk/design-kit';
import { teamSnapshotRoot } from './team-sync.ts';
import { existingStills, makeStills } from './video-frames.ts';
import { References, type ResolvedChatReferences } from './references.ts';
import { translateAgent } from './translate.ts';
import type { LazySpec } from './lazy-mcp.ts';
import { type CodeSettings, REVIEW_PROMPT, branchDiff, closePullRequest, codeSettings, ensureCheckout, mergePullRequest, openPullRequest, pullRequestState, snapshot, stagedTree, themePreview } from './code.ts';

type AbortReason = 'stop' | 'timeout' | 'shutdown';

interface RunningTurn {
  turnId: string;
  controller: AbortController;
  done: Promise<TurnOutcome>;
  /** Set while the engine can take an owner message into this turn. */
  steer: Steer | null;
  /** The team as this turn loaded it: one snapshot for the whole turn (team-sync.ts). */
  crew?: LoadedCrew;
  /** Whether this turn's agent got Create's tools: decided once, as its bridge registered them. */
  create?: { hasMedia: boolean; hasVideo: boolean };
}

export interface TurnOutcome {
  turnId: string;
  status: TurnStatus;
  text: string;
  error?: string;
}

interface TurnOptions {
  turnId?: string;
  callerSessionId?: string | null;
  resumed?: boolean;
  /** Abort the turn when this signal fires (the caller went away). */
  signal?: AbortSignal;
  /** The owner answered this specialist's question: pass its reply on to the colleague who asked it for work. */
  notifyParent?: boolean;
  /** Attachment files (names in the thread's attachments folder) sent with this turn's message. */
  images?: string[];
  /** The queued owner message this turn delivers: it can still be edited or removed until the turn starts. */
  queuedMessage?: QueuedMessage;
  /** Skip without a "dropped" line in the thread (the owner took the message back). */
  quiet?: boolean;
}

/** An owner message waiting for the agent's current turn to end. */
interface QueuedMessage {
  eventId: number;
  sessionId: string;
  /** Builds the agent's prompt from the (possibly edited) text. */
  prompt: (text: string) => string;
  /** Re-resolves @ references when the queued message was edited before starting. */
  resolveEdited?: (text: string) => Promise<{ prompt: string; images: string[] }>;
  text: string;
  edited?: boolean;
  removed: boolean;
  /** The question this message answers: reopened when the message is taken back. */
  replyTo?: string;
  /** Held messages this one releases: held again when it is taken back. */
  held?: number[];
  /** The exact references those held messages were sent with: theirs again when they are held again. */
  heldRefs?: Array<[number, { products?: string[]; models?: string[] }]>;
}

/**
 * An owner message written into a running turn that the agent has not read yet.
 * The engine has it and cannot give it back, so a change goes in after it as a
 * correction the agent reads together with it, at its next step.
 */
interface SteeredMessage extends QueuedMessage {
  threadId: string;
  /** The turn it was written into. */
  turnId: string;
  /** Who wrote it, as the agent is told ("The owner", or a name). */
  who: string;
  read: boolean;
  /** Settles once the engine is done with it: true when the agent read it. */
  delivered: Promise<boolean>;
  /** Counts its changes, so a correction that failed knows whether a newer one replaced it. */
  version: number;
  /** Counts edits as they are asked for: a slow one finishing after a newer one is dropped. */
  editSeq: number;
  /** The text the engine has: corrections name the message by it. */
  sent: string;
}

/** Normalize media MIME types (including .mov/.m4v and extension fallback when MIME is missing or octet-stream). */
export function normalizeMediaMime(mime: string, name?: string): string {
  const clean = String(mime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (clean === 'video/x-m4v' || clean === 'video/m4v') return 'video/mp4';
  if (clean === 'image/jpg') return 'image/jpeg';
  if (clean && clean !== 'application/octet-stream') return clean;
  const dot = (name ?? '').lastIndexOf('.');
  const ext = dot >= 0 ? (name ?? '').slice(dot + 1).toLowerCase() : '';
  return (
    ({
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      pdf: 'application/pdf',
      mp4: 'video/mp4',
      m4v: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
    } as Record<string, string>)[ext] ?? clean
  );
}

/** What the owner may attach to a message: images, videos and PDFs. */
const UPLOAD_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};
/** What the app may fetch from a thread's folder: attachments, and videos kept from a page (agent_browser_keep_media). */
const ATTACHMENT_TYPES: Record<string, string> = { ...UPLOAD_TYPES };
const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_UPLOAD_BYTES = 25 * 1024 * 1024;
/** What can be pinned to a board: images and videos. */
export const PIN_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};
export const MAX_PIN_BYTES = 25 * 1024 * 1024;
export const MAX_VIDEO_PIN_BYTES = 100 * 1024 * 1024;
const MAX_MEDIA_PIN_BYTES = 100 * 1024 * 1024;
/** How many pins a board's cover shows (the newest). */
const COVER_PINS = 4;

/** A board's name as typed: one line, at most 64 characters (by code point, so an emoji is never cut in half). */
function boardName(title: unknown): string {
  const name = Array.from(String(title ?? '').trim().replace(/\s+/g, ' ')).slice(0, 64).join('').trimEnd();
  if (!name) throw new Refused(400, 'A board needs a name.');
  return name;
}

/** A request refused for a reason the person can act on: the HTTP status, and what to tell them. */
export class Refused extends Error {
  readonly status: 400 | 403 | 404 | 409;
  constructor(status: 400 | 403 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

/** A new file name in a thread's attachments folder: a random prefix, then the name, made safe. */
function attachmentName(name: string, ext: string, fallback: string): string {
  const base = name.replace(/\.[^.]*$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || fallback;
  return `${randomBytes(3).toString('hex')}-${base}.${ext}`;
}

/** A pin's source as the app sent it, kept only where it makes sense: short text, web links. */
function cleanSource(src: PinSource | undefined): PinSource | undefined {
  if (!src || typeof src !== 'object') return undefined;
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined);
  const url = typeof src.url === 'string' && /^https?:\/\//i.test(src.url.trim()) ? src.url.trim().slice(0, 2000) : undefined;
  const out: PinSource = {
    ...(text(src.threadId) && /^[\w-]+$/.test(src.threadId!) ? { threadId: src.threadId } : {}),
    ...(text(src.threadTitle) ? { threadTitle: text(src.threadTitle) } : {}),
    ...(text(src.docTitle) ? { docTitle: text(src.docTitle) } : {}),
    ...(url ? { url } : {}),
    ...(typeof src.file === 'string' && /^[\w][\w.-]{0,120}$/.test(src.file) ? { file: src.file } : {}),
    ...(typeof src.mediaId === 'string' && /^m_[\w-]{1,40}$/.test(src.mediaId) ? { mediaId: src.mediaId } : {}),
    ...(text(src.prompt) ? { prompt: text(src.prompt) } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

/** One line per pin for the agent: its file, and where the owner found it. */
function pinLine(p: Pin): string {
  const from = [
    p.source?.mediaId && (p.source.prompt ? `made in Create from the prompt "${p.source.prompt}"` : 'made in Create'),
    p.source?.docTitle && `doc "${p.source.docTitle}"`,
    p.source?.threadTitle && `thread "${p.source.threadTitle}"`,
    p.source?.url,
  ]
    .filter(Boolean)
    .join(', ');
  return `attachments/${p.file}${p.mime.startsWith('video/') ? ' (video)' : ''}${from ? ` (from ${from})` : ''}`;
}
/** The most an ask-every-time approval shows; bigger inputs are refused, never cut off. */
const MAX_ALWAYS_ASK_SHOWN = 50_000;

/**
 * The thread files an HTML doc shows: `attachments/<file>` as the whole src, poster or srcset of an
 * <img>, <video> or <source> (the places the app fills in; see prepareHtml in PreviewPanel.tsx).
 * A share link serves these and no others, so it errs on the side of leaving one out: comments and
 * raw-text elements are skipped, and so is anything that is not such an attribute (data-src, text).
 */
export function docAttachments(html: string): Set<string> {
  const files = new Set<string>();
  const shown = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|style|template|textarea|noscript|title|xmp|iframe|noembed|plaintext)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
  for (const tag of shown.matchAll(/<(img|video|source)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)) {
    const video = tag[1]!.toLowerCase() === 'video';
    for (const attr of tag[2]!.matchAll(/(?:^|\s)(src|poster|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
      const name = attr[1]!.toLowerCase();
      if (name === 'poster' ? !video : name === 'srcset' && video) continue;
      const file = /^(?:\.\/)?attachments\/([\w][\w.-]*)$/.exec((attr[2] ?? attr[3] ?? attr[4] ?? '').trim())?.[1];
      if (file) files.add(file);
    }
  }
  return files;
}

/** Store uploaded images, videos and PDFs in the thread's attachments folder. */
function saveAttachments(threadId: string, uploads: AttachmentUpload[] | undefined): Attachment[] {
  if (!uploads?.length) return [];
  if (uploads.length > MAX_IMAGES) throw new Error(`At most ${MAX_IMAGES} files per message.`);
  const dir = join(paths.attachments, threadId);
  // Every upload is checked before the first is written: a refused message leaves no files.
  const checked = uploads.map((u) => {
    const mime = normalizeMediaMime(u.mime, u.name);
    const ext = UPLOAD_TYPES[mime];
    if (!ext) throw new Error(`${u.name}: only images (PNG, JPEG, GIF, WebP), videos (MP4, MOV, WebM) and PDFs can be attached.`);
    const data = Buffer.from(u.data, 'base64');
    if (!data.length) throw new Error(`${u.name} is empty.`);
    const limit = mime.startsWith('video/') ? MAX_VIDEO_UPLOAD_BYTES : MAX_IMAGE_BYTES;
    if (data.length > limit) throw new Error(`${u.name} is larger than ${limit / (1024 * 1024)} MB.`);
    return { u, mime, ext, data };
  });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return checked.map(({ u, mime, ext, data }) => {
    const file = attachmentName(u.name, ext, ext === 'pdf' ? 'document' : mime.startsWith('video/') ? 'video' : 'image');
    writeFileSync(join(dir, file), data, { mode: 0o600 });
    return { file, name: u.name || file, mime, size: data.length };
  });
}

/** A message's text when the owner sent only attachments. */
export function attachedText(atts: Attachment[]): string {
  if (!atts.length) return '';
  const pdf = atts.every((a) => a.mime === 'application/pdf');
  const video = atts.every((a) => a.mime.startsWith('video/'));
  const image = atts.every((a) => a.mime.startsWith('image/'));
  const what = pdf ? 'PDF' : video ? 'video' : image ? 'image' : 'file';
  return atts.length === 1 ? `See the attached ${what}.` : `See the attached ${what}s.`;
}

/** Stills per attached video file (see video-frames.ts); a video without any has none listed. */
export type Stills = Record<string, string[]>;

/** The stills of the videos among `atts`, made now where they are missing. */
async function videoStills(threadId: string, atts: Attachment[]): Promise<Stills> {
  const dir = join(paths.attachments, threadId);
  // In parallel: each video has its own time limit, so a message waits at most about that long.
  const videos = [...new Set(atts.filter((a) => a.mime.startsWith('video/')).map((a) => a.file))];
  return Object.fromEntries(await Promise.all(videos.map(async (f) => [f, await makeStills(dir, f)] as const)));
}

/** The stills already made for the videos among `atts`. */
function stillsOnDisk(threadId: string, atts: Attachment[]): Stills {
  const dir = join(paths.attachments, threadId);
  return Object.fromEntries(atts.filter((a) => a.mime.startsWith('video/')).map((a) => [a.file, existingStills(dir, a.file)]));
}

/** Removes the files a refused message saved (its uploads, not pins) and their stills. */
function discardAttachments(threadId: string, saved: Attachment[], stills: Stills): void {
  const dir = join(paths.attachments, threadId);
  for (const a of saved) for (const f of [a.file, ...(stills[a.file] ?? [])]) rmSync(join(dir, f), { force: true });
}

/** The still files of `atts`, to send along as images. */
const stillFiles = (atts: Attachment[], stills: Stills): string[] => atts.flatMap((a) => stills[a.file] ?? []);

/** How one attachment is named to the agent: a video with its stills, if it has any. */
function attachmentRef(a: Attachment, stills: Stills): string {
  if (!a.mime.startsWith('video/')) return `attachments/${a.file}`;
  const own = stills[a.file] ?? [];
  return `attachments/${a.file} (video${own.length ? `; stills: ${own.map((f) => `attachments/${f}`).join(', ')}` : ''})`;
}

/** What the agent is told about seeing attached videos: through their stills, or not at all. */
function videoNote(atts: Attachment[], stills: Stills): string {
  const videos = atts.filter((a) => a.mime.startsWith('video/'));
  if (!videos.length) return '';
  const seen = videos.some((a) => stills[a.file]?.length);
  const unseen = videos.some((a) => !stills[a.file]?.length);
  return (
    (seen ? ' You cannot play a video: its stills are frames spread evenly over it, in order. Look at them to see what it shows.' : '') +
    (unseen
      ? seen
        ? ' A video without stills cannot be seen: if what it shows matters, ask the owner.'
        : ' You cannot play a video and there are no stills of it, so you cannot see what it shows: if that matters, ask the owner.'
      : '')
  );
}

/** What the agent reads about the images, videos and PDFs that came with a message. */
export function attachmentNote(atts: Attachment[], stills: Stills = {}): string {
  if (!atts.length) return '';
  const pdfs = atts.filter((a) => a.mime === 'application/pdf').length;
  const videos = atts.filter((a) => a.mime.startsWith('video/')).length;
  const images = atts.filter((a) => a.mime.startsWith('image/')).length;
  const what = images === atts.length ? 'image' : videos === atts.length ? 'video' : pdfs === atts.length ? 'PDF' : 'file';
  return (
    `\n\n[The owner attached ${atts.length === 1 ? (what === 'image' ? 'an image' : `a ${what}`) : `${atts.length} ${what}s`}: ` +
    atts.map((a) => attachmentRef(a, stills)).join(', ') +
    '. They are in your attachments/ folder; look at them before you answer.' +
    videoNote(atts, stills) +
    ' To let a specialist see one, name the file in the brief: they have the same attachments/ folder.]'
  );
}

/**
 * Copies tagged product packshots and model reference sheets into the thread's attachments/ folder
 * (with stable filenames so re-tagging does not duplicate them) and formats a concise context note.
 */
function saveReferenceContext(threadId: string, resolved: ResolvedChatReferences): { note: string; files: string[] } {
  const warnings = resolved.warnings ?? [];
  if (!resolved.products.length && !resolved.models.length && !warnings.length) return { note: '', files: [] };
  const dir = join(paths.attachments, threadId);
  if (resolved.products.some((p) => p.images.length) || resolved.models.length) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const files: string[] = [];
  const lines: string[] = [];

  for (const { product, images } of resolved.products) {
    const saved: string[] = [];
    for (const img of images) {
      const file = `ref-${img.name}`;
      const dest = join(dir, file);
      if (!existsSync(dest)) writeFileSync(dest, img.data, { mode: 0o600 });
      saved.push(file);
      files.push(file);
    }
    const facts = [
      product.subtitle,
      product.price ? `Price: ${product.price.amount} ${product.price.currency}` : undefined,
      product.size ? `Net contents: ${product.size}` : undefined,
      product.format ? `Format: ${product.format}` : undefined,
      product.packDimensions
        ? `Bare-container dimensions: ${product.packDimensions.containerHeightMm} mm high × ${product.packDimensions.containerDiameterMm} mm diameter (excluding closure)`
        : undefined,
      product.labelText ? `On-pack words: "${product.labelText}"` : undefined,
      product.url ? `URL: ${product.url}` : undefined,
    ].filter(Boolean);
    lines.push(
      `- Product @${product.handle}: ${product.title} (Shopify ID: ${product.id})` +
        (facts.length ? `\n  ${facts.join(' · ')}` : '') +
        (saved.length ? `\n  Packshots in attachments/: ${saved.map((f) => `attachments/${f}`).join(', ')}` : ''),
    );
  }

  for (const { model, image } of resolved.models) {
    const file = `ref-${image.name}`;
    const dest = join(dir, file);
    if (!existsSync(dest)) writeFileSync(dest, image.data, { mode: 0o600 });
    files.push(file);
    lines.push(
      `- Model @${model.slug}: ${model.name}` +
        (model.notes ? `\n  Notes: ${model.notes}` : '') +
        `\n  Reference sheet in attachments/: attachments/${file}`,
    );
  }

  for (const w of warnings) lines.push(`- Note: ${w}`);

  const note =
    `\n\n[Tagged references in this message:\n${lines.join('\n')}` +
    (files.length ? '\nReference images are in your attachments/ folder (and shared with specialists if you name the attachments/ file in their brief).' : '') +
    ']';
  return { note, files };
}

function mergeResolvedReferences(a: ResolvedChatReferences, b: ResolvedChatReferences): ResolvedChatReferences {
  const warnings = [...(a.warnings ?? []), ...(b.warnings ?? [])];
  return {
    products: [...a.products, ...b.products.filter((bp) => !a.products.some((ap) => ap.product.id === bp.product.id))],
    models: [...a.models, ...b.models.filter((bm) => !a.models.some((am) => am.model.id === bm.model.id))],
    ...(warnings.length ? { warnings } : {}),
  };
}

/** Copy the thread's images into an agent's working folder (read-only). */
function syncAttachments(threadId: string, workdir: string): void {
  const src = join(paths.attachments, threadId);
  if (!existsSync(src)) return;
  const dest = join(workdir, 'attachments');
  // The folder is the conductor's: anything else in its place (a link an agent made) is replaced.
  const found = lstatSync(dest, { throwIfNoEntry: false });
  if (found && !found.isDirectory()) rmSync(dest, { force: true });
  mkdirSync(dest, { recursive: true });
  for (const f of readdirSync(src)) {
    // Dot files are images still being written (guard.ts).
    if (f.startsWith('.')) continue;
    const to = join(dest, f);
    if (lstatSync(to, { throwIfNoEntry: false })) continue;
    copyFileSync(join(src, f), to);
    chmodSync(to, 0o444);
  }
}

const NOT_STARTED = 'Not started: Crew stopped first';
/** A saved owner message that went to the agent inside the resume prompt. */
const REPLAYED = 'Replayed on resume';

/**
 * Stop a CLI left running by a conductor that crashed, with the MCP servers it
 * started. Only if its command line still names this Crew session (its run
 * folder or bridge env): after a reboot the pid may belong to something else.
 */
function killOrphan(pid: number | null, sessionId: string): void {
  if (!pid) return;
  try {
    const cmd = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    if (!cmd.includes(sessionId)) return;
    process.kill(-pid, 'SIGTERM');
  } catch {
    // Not running any more.
  }
}

/** What an agent answers when people are talking to each other: nothing is shown. */
const QUIET = '[quiet]';


const newId = (prefix: string) => `${prefix}_${randomBytes(6).toString('base64url')}`;

function titleFrom(text: string): string {
  const line = text.trim().split('\n')[0]!.replace(/\s+/g, ' ');
  return line.length > 64 ? line.slice(0, 61).trimEnd() + '…' : line || 'New thread';
}

/** Cleans a title a model wrote: one line, no quotes or trailing period, at most 64 characters. */
export function cleanTitle(raw: string): string {
  let t = raw.trim().split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  t = t.replace(/^(title|thread title)\s*:\s*/i, '').replace(/^[#*\s]+|[*\s]+$/g, '');
  t = t.replace(/^["'“‘`]+|["'”’`]+$/g, '').replace(/\.$/, '').replace(/\s+/g, ' ').trim();
  return t.length > 64 ? t.slice(0, 61).trimEnd() + '…' : t;
}

/**
 * The cheapest model per engine for the one-line thread title. Undefined: use the
 * lead's own model, which is also the fallback when the small one is not available.
 */
const TITLE_MODELS: Partial<Record<Engine, string>> = { 'claude-code': 'haiku', codex: 'gpt-6-luna' };

const TITLE_PROMPT = (text: string) =>
  'Write a short title (3 to 8 words, fewer than 40 characters) for a work thread that starts with the message below. ' +
  'Name the subject, not the request: "Rhode competitor research", not "Please research Rhode". ' +
  'Keep names and products as written. Same language as the message. ' +
  'Reply with the title only: no quotes, no period, no explanation. Do not use any tools.\n\n' +
  `<message>\n${text.slice(0, 4000)}\n</message>`;

/**
 * ask_owner's clickable answers, cleaned: 2–4 options with a label, and a
 * recommended index only when it points at one. Anything else: no buttons, the
 * owner types the answer, so a malformed list never blocks the question.
 */
export function questionOptions(args: Record<string, unknown>): { options?: QuestionOption[]; recommended?: number; multiSelect?: boolean } {
  if (!Array.isArray(args.options)) return {};
  const options: QuestionOption[] = [];
  let recommended: number | undefined;
  const seen = new Set<string>();
  args.options.forEach((o: unknown, index: number) => {
    const raw = typeof o === 'string' ? { label: o } : (o as Record<string, unknown> | null);
    const label = typeof raw?.label === 'string' ? raw.label.replace(/\s+/g, ' ').trim() : '';
    if (!label || /^(something else|other|anders|iets anders)\.?$/i.test(label)) return; // the text box covers it
    // The label is what gets sent back, so two equal labels would be the same answer.
    if (seen.has(label.toLowerCase()) || options.length === 4) return;
    seen.add(label.toLowerCase());
    // recommended points into the list the agent wrote: follow its option, not its position.
    if (index === args.recommended) recommended = options.length;
    const detail = typeof raw?.detail === 'string' ? raw.detail.replace(/\s+/g, ' ').trim() : '';
    options.push(detail ? { label, detail } : { label });
  });
  if (options.length < 2) return {};
  return { options, recommended, ...(args.multiSelect === true ? { multiSelect: true } : {}) };
}

/** The same clickable answers, recommendation and multi-select. */
function sameChoices(item: InboxItem, asked: ReturnType<typeof questionOptions>): boolean {
  const shape = (o: Pick<InboxItem, 'options' | 'recommended' | 'multiSelect'>) =>
    JSON.stringify([(o.options ?? []).map((x) => [x.label, x.detail ?? '']), o.recommended ?? null, Boolean(o.multiSelect)]);
  return shape(item) === shape(asked);
}

/**
 * Why an ask_owner question would show badly as a card, or null. Agents tend
 * to write choices into the text ("(A) … (B) …") and tack on a second
 * question, which leaves the owner a wall of bold text and no buttons. The
 * error goes back to the agent, which asks again properly.
 */
export function questionProblem(question: string, hasOptions: boolean): string | null {
  const inlineChoices = /(^|\s)\(?[A-D1-4][).:]\s/m;
  const listed = (question.match(/(^|\s)\(?[A-D1-4][).:]\s/gm) ?? []).length;
  if (!hasOptions && inlineChoices.test(question) && listed >= 2)
    return 'Put the choices in options (2–4, each a short label plus an optional one-line detail), not in the question text. Ask again with just the question.';
  if ((question.match(/\?/g) ?? []).length > 1)
    return 'Ask one question per call. Ask the most important one now and the next after the owner answers.';
  if (question.length > 240)
    return 'Keep the question to one short sentence (under 240 characters). Move prices, consequences and context into the options\' detail lines.';
  return null;
}

function snippet(text: string, max = 120): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** The thread grant for an ask-every-time tool: its own key, so older plain grants never cover it. */
function alwaysAskGrant(key: string): string {
  return `ask:${key}`;
}

/**
 * The thread grant for a call that spends money: its own key, so a plain grant never covers it
 * (not even one for a team tool of the same name that Crew's Create took over later).
 */
function paidGrant(key: string): string {
  return `paid:${key}`;
}

/** What kind of approval a call needs: asks every time, spends money (Create), or a plain one. */
export interface ApprovalKind {
  alwaysAsk: boolean;
  spends: boolean;
}

/**
 * Whether the thread's grants already cover a call (`key` is `agent:tool`). A tool that asks every
 * time is covered only by its own ask: grant. A call that spends money is covered only by a grant
 * for that tool, never by an "approve everything" (`*`) made for something else.
 */
export function grantCovers(allowed: readonly string[], key: string, kind: ApprovalKind): boolean {
  if (kind.alwaysAsk) return allowed.includes(alwaysAskGrant(key));
  if (kind.spends) return allowed.includes(paidGrant(key));
  return allowed.includes(key) || allowed.includes('*');
}

/**
 * The grants to save when the owner approves `waiter` for the rest of the thread. Approve
 * everything on a call that spends money also allows that tool by name: that prompt said it spends.
 */
export function grantsFor(always: 'tool' | 'all', waiter: { key: string } & ApprovalKind): string[] {
  if (always === 'tool') return [waiter.alwaysAsk ? alwaysAskGrant(waiter.key) : waiter.spends ? paidGrant(waiter.key) : waiter.key];
  return waiter.spends ? ['*', paidGrant(waiter.key)] : ['*'];
}

/** Whether a grant saved for `decided` also releases `other`, waiting in the same thread. */
export function grantReleases(always: 'tool' | 'all', decided: { key: string } & ApprovalKind, other: { key: string } & ApprovalKind): boolean {
  if (always === 'tool') return other.key === decided.key && other.alwaysAsk === decided.alwaysAsk && other.spends === decided.spends;
  if (other.alwaysAsk) return false;
  return !other.spends || (decided.spends && other.key === decided.key);
}

export class Runtime {
  private readonly running = new Map<string, RunningTurn>();
  /** Per session, the checkout's tree the last code_review that finished saw: open_pull_request opens nothing else. */
  private readonly reviewed = new Map<string, string>();
  /** Background title runs, by thread. */
  private readonly titleJobs = new Map<string, AbortController>();
  /** Owner messages still waiting for their turn, by message event id. */
  private readonly queuedMessages = new Map<number, QueuedMessage>();
  /** Owner messages written into a running turn and not read yet, by message event id. */
  private readonly steeredMessages = new Map<number, SteeredMessage>();
  /** Exact submitted reference IDs for held messages, by event id, so Go ahead uses the chosen model/product IDs. */
  private readonly heldRefIds = new Map<number, { products?: string[]; models?: string[] }>();
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Turns waiting to start, per session. */
  private readonly pending = new Map<string, number>();
  /** Bumped by Stop; queued turns from an older generation are skipped. */
  private readonly stopGen = new Map<string, number>();
  private readonly bridgeSecret = randomBytes(32);
  /** Tool calls waiting for the owner's approve or deny, by Inbox item id. */
  /**
   * Approvals waiting on the owner, by inbox id: how to wake the call, and the
   * thread and `agent:tool` it asks for (so "Always allow" can clear the rest).
   * An entry is removed the moment it is settled.
   */
  private readonly approvals = new Map<string, { settle: (approved: boolean) => void; threadId: string; key: string } & ApprovalKind>();
  private listeners = new Set<(msg: ServerMessage) => void>();
  private shuttingDown = false;

  private readonly store: Store;
  /** Create: images and videos made here. */
  readonly media: Media;
  /** References: live Shopify products and saved model sheets. */
  readonly references: References;
  /** Designs: boards of HTML frames agents put up and the owner edits. */
  readonly designs: Designs;
  /** Images from the web designs draw, fetched a few at a time conductor-wide and kept a short while. */
  readonly webImages = new WebImages();
  /** Which images from the web each design draws, per state of the design. */
  private readonly outsideNames = new OutsideImageNames();

  constructor(store: Store) {
    this.store = store;
    this.references = new References(store.db, {
      broadcast: (msg) => this.broadcast(msg),
      shopifyStore: async () => process.env.SHOPIFY_STORE?.trim() || (await loadCrew()).config.shopify?.store?.trim() || '',
    });
    this.media = new Media(store.db, {
      broadcast: (msg) => this.broadcast(msg),
      boardFile: (boardId, file) =>
        this.store.board(boardId) && this.store.pinsOf(boardId).some((p) => p.file === file) ? this.attachmentFile(boardId, file) : undefined,
      boardOpen: (boardId) => {
        const b = this.store.board(boardId);
        return Boolean(b && b.closedAt === null);
      },
      threadFile: (threadId, file) => this.attachmentFile(threadId, file),
      threadOpen: (threadId) => {
        const t = this.store.thread(threadId);
        return Boolean(t && !t.archived);
      },
      resolveReferences: (modelIds, productIds, reserved, maxRefs) => this.references.resolveForGeneration(modelIds, productIds, reserved, maxRefs),
    });
    this.designs = new Designs(store.db, {
      broadcast: (msg) => this.broadcast(msg),
      thread: (threadId) => {
        const t = this.store.thread(threadId);
        return t ? { title: t.title, createdBy: t.createdBy ?? null, people: this.store.peopleOfThread(threadId), left: this.store.leftOfThread(threadId) } : undefined;
      },
      kit: () => this.designKit().kit,
    });
  }

  /**
   * The team's design kit as it is now (its design/ folder; a new snapshot of the team brings a new
   * kit). A snapshot has no .git: its folder is where the kit's files may come from.
   */
  designKit(): LoadedDesignKit {
    return loadDesignKit(TEAM_ROOT, { root: teamSnapshotRoot() });
  }

  // -------------------------------------------------------------------------
  // Plumbing

  subscribe(fn: (msg: ServerMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private broadcast(msg: ServerMessage): void {
    // Activity contains the live thread title, session state and most recent work or message.
    if (msg.kind === 'thread' || msg.kind === 'session' || (msg.kind === 'event' &&
        ['message', 'tool_call', 'subagent_started', 'turn_done'].includes(msg.event.type))) {
      this.scheduleActivityBroadcast();
    }
    for (const fn of this.listeners) {
      try {
        fn(msg);
      } catch (err) {
        console.warn('[runtime] listener failed', err);
      }
    }
  }

  private activityTimer: NodeJS.Timeout | null = null;
  private scheduleActivityBroadcast(): void {
    if (this.shuttingDown || !this.listeners.size || this.activityTimer) return;
    this.activityTimer = setTimeout(() => {
      this.activityTimer = null;
      this.broadcast({ kind: 'activity', activity: this.activity() });
    }, 150);
    this.activityTimer.unref();
  }

  private emit(session: SessionRow, turnId: string | null, body: CrewEventBody): CrewEvent {
    const event = this.store.insertEvent({ ...body, threadId: session.threadId, sessionId: session.id, turnId, ts: Date.now() });
    this.broadcast({ kind: 'event', event });
    return event;
  }

  private setSession(id: string, patch: Parameters<Store['updateSession']>[1]): SessionRow {
    const s = this.store.updateSession(id, patch);
    this.broadcast({ kind: 'session', session: s });
    return s;
  }

  bridgeToken(sessionId: string): string {
    return createHmac('sha256', this.bridgeSecret).update(sessionId).digest('base64url');
  }

  checkBridgeToken(sessionId: string, token: string): boolean {
    const a = Buffer.from(this.bridgeToken(sessionId));
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private refreshThread(threadId: string): void {
    const thread = this.store.thread(threadId);
    if (!thread) return;
    const sessions = this.store.sessionsOfThread(threadId);
    const root = sessions.find((s) => s.id === thread.rootSessionId);
    let status: ThreadStatus = 'idle';
    if (this.store.openInboxOfThread(threadId, ['needs_you', 'approval']).length) status = 'needs_you';
    else if (sessions.some((s) => s.status === 'running' || s.status === 'queued')) status = 'running';
    else if (root?.status === 'interrupted') status = 'interrupted';
    else if (root?.status === 'error') status = 'error';
    const next = this.store.updateThread(threadId, { status });
    this.broadcast({ kind: 'thread', thread: this.withMeta(next) });
  }

  private addInbox(
    session: SessionRow,
    kind: InboxKind,
    title: string,
    body: string,
    extra: Pick<InboxItem, 'previewId' | 'options' | 'recommended' | 'multiSelect' | 'url' | 'askEveryTime' | 'for' | 'by'> = {},
  ): InboxItem {
    const item: InboxItem = {
      id: newId('i'),
      threadId: session.threadId,
      sessionId: session.id,
      kind,
      role: session.role,
      ...extra,
      title,
      body,
      status: 'open',
      createdAt: Date.now(),
    };
    this.store.insertInbox(item);
    this.broadcast({ kind: 'inbox', item });
    return item;
  }

  resolveInbox(id: string): InboxItem | undefined {
    // Dismissing an approval without deciding counts as a deny.
    this.approvals.get(id)?.settle(false);
    this.prChecks.delete(id);
    const item = this.store.resolveInbox(id);
    if (item) {
      this.broadcast({ kind: 'inbox', item });
      this.refreshThread(item.threadId);
    }
    return item;
  }

  /** The owner merges a Developer's pull request from its thread. The item is resolved and the thread says so. */
  async mergePullRequest(id: string, by: string | null = null): Promise<InboxItem> {
    const item = this.store.inboxItem(id);
    if (!item) throw new Error('No such item');
    if (item.kind !== 'pull_request' || !item.url) throw new Error('This item is not a pull request.');
    if (item.status !== 'open') return item;
    const settings = codeSettings((await loadCrew()).config.code);
    let result: Awaited<ReturnType<typeof mergePullRequest>>;
    try {
      result = await mergePullRequest(settings, item.url);
    } catch (err) {
      // Merged or closed on GitHub between the read and the merge: that closes the card too.
      const state = await pullRequestState(settings, item.url).catch(() => 'open' as const);
      if (state === 'open') throw err;
      result = { already: state };
    }
    if ('already' in result) return this.closePullRequestItem(item, result.already);
    this.joinThread(item.threadId, [by]);
    return this.closePullRequestItem(item, 'merged', `The owner merged pull request ${this.prName(item)} (${result.method}): ${item.url}`);
  }

  private prName(item: InboxItem): string {
    return item.title.replace(/^Pull request /, '').split(':')[0]!;
  }

  /** Closes a pull request item once, with one line in its thread; a second caller (sweep, merge) finds it closed and adds nothing. */
  private closePullRequestItem(item: InboxItem, state: 'merged' | 'closed', text?: string): InboxItem {
    const current = this.store.inboxItem(item.id);
    if (current?.status !== 'open') return current ?? item;
    const session = this.store.session(item.sessionId);
    if (session) this.emit(session, null, { type: 'status', text: text ?? `Pull request ${this.prName(item)} was ${state} on GitHub: ${item.url}` });
    return this.resolveInbox(item.id) ?? item;
  }

  /** Per pull request item: when it was last read from GitHub (or is being read), and how long to wait after failed reads. */
  private prChecks = new Map<string, { at: number; retryAt: number; backoff: number; reading?: boolean }>();

  /** Clears pull request items that were merged or closed on GitHub rather than from Crew.
   *  Runs at start, every few minutes, and (for one thread) when the owner opens it. */
  async syncPullRequests(threadId?: string): Promise<void> {
    const open = (threadId ? this.store.openInboxOfThread(threadId, ['pull_request']) : this.store.openInbox()).filter((i) => i.kind === 'pull_request' && i.url);
    // Opening a thread again soon after asks GitHub nothing new; a failed read waits its backoff; one read at a time per item.
    const isDue = (i: InboxItem, now: number) => {
      const c = this.prChecks.get(i.id);
      return !c || (!c.reading && now >= c.retryAt && (!threadId || now - c.at >= 30_000));
    };
    if (!open.some((i) => isDue(i, Date.now()))) return;
    let settings: CodeSettings;
    try {
      settings = codeSettings((await loadCrew()).config.code);
    } catch {
      return;
    }
    for (const item of open) {
      // Each item is claimed just before its own read (no await in between), so a slow read
      // holds only that item, and a second open or the sweep meanwhile skips it.
      const now = Date.now();
      if (this.store.inboxItem(item.id)?.status !== 'open' || !isDue(item, now)) continue;
      const before = this.prChecks.get(item.id);
      this.prChecks.set(item.id, { at: now, retryAt: before?.retryAt ?? 0, backoff: before?.backoff ?? 0, reading: true });
      try {
        const state = await pullRequestState(settings, item.url!);
        if (state !== 'open') this.closePullRequestItem(item, state);
        else if (this.store.inboxItem(item.id)?.status === 'open') this.prChecks.set(item.id, { at: Date.now(), retryAt: 0, backoff: 0 });
      } catch (err) {
        const backoff = Math.min((before?.backoff || 30_000) * 2, 30 * 60_000);
        const at = Date.now();
        if (this.store.inboxItem(item.id)?.status === 'open') this.prChecks.set(item.id, { at, retryAt: at + backoff, backoff });
        else this.prChecks.delete(item.id);
        console.warn(`Could not check ${item.url}: ${(err as Error).message}`);
      }
    }
  }

  private resolveInboxOf(threadId: string, kinds: InboxKind[], sessionId?: string): void {
    for (const item of this.store.openInboxOfThread(threadId, kinds)) {
      if (!sessionId || item.sessionId === sessionId) this.resolveInbox(item.id);
    }
  }

  // -------------------------------------------------------------------------
  // Read models

  private withMeta(t: Omit<Thread, 'roles' | 'statusText' | 'usage'>): Thread {
    const sessions = this.store.sessionsOfThread(t.id);
    const roles = [...new Set(sessions.map((s) => s.role))];
    let statusText = '';
    if (t.status === 'needs_you') statusText = 'Needs you';
    else if (t.status === 'interrupted') statusText = 'Interrupted';
    else if (t.status === 'error') statusText = 'Failed';
    else if (t.status === 'running') {
      const busy = sessions.filter((s) => s.status === 'running').at(-1);
      const last = busy && this.store.lastEventOfSession(busy.id, ['tool_call', 'subagent_started']);
      if (last?.type === 'subagent_started') statusText = `Waiting for ${last.role}`;
      else if (last?.type === 'tool_call') statusText = `Using ${last.name.replace(/^mcp__\w+?__/, '')}`;
      else statusText = 'Working';
    } else {
      const waiting = this.waitingFor(t.id, t.rootSessionId);
      statusText = waiting.length
        ? `Waiting for ${waiting.map((e) => this.nameOf(e)).join(', ')}`
        : 'Done';
    }
    return {
      ...t,
      roles,
      statusText,
      usage: this.store.usageOfThread(t.id),
      people: this.store.peopleOfThread(t.id),
      left: this.store.leftOfThread(t.id),
    };
  }

  // -------------------------------------------------------------------------
  // People (team server)

  private seen = new Map<string, number>();
  /** Records that someone signed in is using Crew (at most once a minute per person). */
  touchPerson(email: string): void {
    const key = email.toLowerCase();
    const now = Date.now();
    if (now - (this.seen.get(key) ?? 0) < 60_000) return;
    this.seen.set(key, now);
    this.store.touchPerson(key, now);
  }

  /** Everyone who has signed in, with names that tell people with the same first name apart. */
  people(): Person[] {
    const names = namePeople(this.store.people());
    return [...names].map(([email, name]) => ({ email, name }));
  }

  /** Someone's name as the team sees it: "Juliette", or "Paul Veen" when there are two Pauls. */
  nameOf(email: string): string {
    const e = email.toLowerCase();
    return namePeople([...this.store.people(), e]).get(e) ?? e;
  }

  /** Threads from before people were recorded go to the first admin. */
  claimUnownedThreads(email: string): number {
    return this.store.claimUnownedThreads(email);
  }

  /** "@Juliette": an Inbox item only she sees, until she writes in the thread or dismisses it. */
  private notifyMentions(session: SessionRow, by: string, mentions: string[], text: string): void {
    const thread = this.store.thread(session.threadId);
    for (const email of mentions) {
      if (this.store.openMentions(session.threadId, email).length) continue;
      this.addInbox(session, 'mention', `${this.nameOf(by)} tagged you in ${thread?.title ?? 'a thread'}`, snippet(text, 600), { for: email, by });
    }
  }

  /** The messages the agent held off on, for its next prompt. */
  private heldSummary(held: CrewEvent[], stills: Stills): string {
    // Named by path: Codex gets only images as input, and a PDF is read from attachments/.
    const files = (e: CrewEvent) => (e.type === 'message' && e.attachments?.length ? ` [attached: ${e.attachments.map((a) => attachmentRef(a, stills)).join(', ')}]` : '');
    const lines = held.map((e) => (e.type === 'message' ? `- ${e.by ? this.nameOf(e.by) : 'Someone'}: ${e.text}${files(e)}` : '')).filter(Boolean);
    const atts = held.flatMap((e) => (e.type === 'message' ? (e.attachments ?? []) : []));
    return `While you waited, people in this thread talked to each other (you held off because they tagged a person, not you):\n${lines.join('\n')}${videoNote(atts, stills).replace(/^ /, '\n')}`;
  }

  /** Who the agent is waiting for in a thread, if it holds off. */
  private waitingFor(threadId: string, rootSessionId: string): string[] {
    const held = this.store.heldMessages(threadId, rootSessionId);
    return [...new Set(held.flatMap((e) => (e.type === 'message' ? (e.mentions ?? []) : [])))];
  }

  /**
   * Resolves references for a specific batch of held messages: uses the exact model/product IDs
   * submitted with each held message when known (so a deleted-and-replaced slug cannot attach
   * the wrong portrait), falling back to free-text resolution only after a conductor restart.
   */
  private async resolveHeldBatch(threadId: string, batch: CrewEvent[]): Promise<ResolvedChatReferences> {
    if (!batch.length) return { products: [], models: [] };
    const knownProducts: string[] = [];
    const knownModels: string[] = [];
    const fallbackTexts: string[] = [];
    for (const h of batch) {
      const saved = this.heldRefIds.get(h.id);
      if (saved) {
        for (const p of saved.products ?? []) if (!knownProducts.includes(p)) knownProducts.push(p);
        for (const m of saved.models ?? []) if (!knownModels.includes(m)) knownModels.push(m);
      } else if (h.type === 'message' && h.text) {
        fallbackTexts.push(h.text);
      }
    }
    const fromIds =
      knownProducts.length || knownModels.length
        ? await this.references.resolveForChat(knownModels, knownProducts, { strict: false })
        : { products: [], models: [] };
    const fromText = fallbackTexts.length
      ? await this.references.resolveFromText(fallbackTexts.join('\n'), await this.mentionExclusions(threadId))
      : { products: [], models: [] };
    return mergeResolvedReferences(fromIds, fromText);
  }

  /** Go ahead: the agent stops waiting and reads what it held off on. */
  async releaseHeld(threadId: string, by: string | null): Promise<{ sessionId: string }> {
    const thread = this.store.thread(threadId);
    if (!thread) throw new Error(`No thread ${threadId}`);
    if (thread.archived) throw new Error('This thread is closed.');
    const session = this.store.session(thread.rootSessionId)!;
    const initialHeld = this.store.heldMessages(threadId, session.id);
    if (!initialHeld.length) return { sessionId: session.id };
    const targetIds = new Set(initialHeld.map((h) => h.id));
    const resolvedRefs = await this.resolveHeldBatch(threadId, initialHeld);
    const heldAtts = (batch: CrewEvent[]) => batch.flatMap((e) => (e.type === 'message' ? (e.attachments ?? []) : []));
    // Usually made when the message was held already; here only if that did not finish.
    await videoStills(threadId, heldAtts(initialHeld));

    // Re-check thread state and live held messages synchronously after awaiting lookup:
    // only release messages that were part of the resolved batch and are still held.
    const liveThread = this.store.thread(threadId);
    if (!liveThread) throw new Error(`No thread ${threadId}`);
    if (liveThread.archived) throw new Error('This thread is closed.');
    const liveHeld = this.store.heldMessages(threadId, session.id);
    const held = liveHeld.filter((h) => targetIds.has(h.id));
    if (!held.length) return { sessionId: session.id };

    // If a subset of the original batch was already released concurrently, keep only references
    // for the remaining batch; otherwise use the pre-resolved batch directly.
    const batchRefs = held.length === initialHeld.length ? resolvedRefs : await this.resolveHeldBatch(threadId, held);
    // Final synchronous guard if we had to re-resolve a shrunk subset.
    const finalLive = held.length === initialHeld.length ? held : this.store.heldMessages(threadId, session.id).filter((h) => targetIds.has(h.id));
    if (!finalLive.length) return { sessionId: session.id };
    if (this.store.thread(threadId)?.archived) throw new Error('This thread is closed.');

    const refContext = saveReferenceContext(threadId, batchRefs);
    for (const h of finalLive) {
      this.heldRefIds.delete(h.id);
      this.emit(session, null, { type: 'message_delivery', messageId: h.id, state: 'released' });
    }
    const who = by ? this.nameOf(by) : 'The owner';
    const stills = stillsOnDisk(threadId, heldAtts(finalLive));
    const prompt =
      `${this.heldSummary(finalLive, stills)}\n\n${who} asked you to go ahead without waiting for an answer.` +
      refContext.note +
      (liveThread.boardId ? this.boardNote(liveThread.boardId) : '');
    const images = [...heldAtts(finalLive).map((a) => a.file), ...stillFiles(heldAtts(finalLive), stills), ...refContext.files];
    void this.enqueueTurn(session.id, prompt, { turnId: newId('u'), images });
    return { sessionId: session.id };
  }

  /** Tokens reserved for agents and teammates so free-text @ resolution never mistakes them for products/models. */
  private async mentionExclusions(threadId: string): Promise<Set<string>> {
    const out = new Set<string>();
    try {
      const crew = await loadCrew();
      for (const a of Object.values(crew.agents)) {
        out.add(a.name.toLowerCase());
        if (a.label) {
          out.add(a.label.toLowerCase());
          out.add(a.label.toLowerCase().replace(/\s+/g, '-'));
        }
      }
    } catch {
      /* ignore */
    }
    const people = this.store.peopleOfThread(threadId);
    const names = namePeople(people);
    for (const n of names.values()) out.add(n.toLowerCase());
    return out;
  }

  private batchWithMeta(threads: Array<Omit<Thread, 'roles' | 'statusText' | 'usage'>>): Thread[] {
    if (!threads.length) return [];
    const meta = this.store.batchThreadMeta(threads);
    const emptyUsage: Usage = { costUsd: null, inputTokens: 0, outputTokens: 0, unpricedTokens: 0 };
    let peopleNames: Map<string, string> | null = null;
    const nameFor = (email: string) => {
      const e = email.toLowerCase();
      peopleNames ??= namePeople(this.store.people());
      return peopleNames.get(e) ?? namePeople([...peopleNames.keys(), e]).get(e) ?? e;
    };
    return threads.map((t) => {
      const sessions = meta.sessions.get(t.id) ?? [];
      const roles = [...new Set(sessions.map((s) => s.role))];
      let statusText = '';
      if (t.status === 'needs_you') statusText = 'Needs you';
      else if (t.status === 'interrupted') statusText = 'Interrupted';
      else if (t.status === 'error') statusText = 'Failed';
      else if (t.status === 'running') {
        const busy = sessions.filter((s) => s.status === 'running').at(-1);
        const last = busy && meta.latestWork.get(busy.id);
        if (last?.type === 'subagent_started') statusText = `Waiting for ${last.role}`;
        else if (last?.type === 'tool_call') statusText = `Using ${last.name.replace(/^mcp__\w+?__/, '')}`;
        else statusText = 'Working';
      } else {
        const held = meta.held.get(t.id);
        const waiting = held ? [...new Set(held.flatMap((e) => (e.type === 'message' ? (e.mentions ?? []) : [])))] : [];
        statusText = waiting.length ? `Waiting for ${waiting.map(nameFor).join(', ')}` : 'Done';
      }
      return {
        ...t,
        roles,
        statusText,
        usage: meta.usage.get(t.id) ?? emptyUsage,
        people: meta.people.get(t.id) ?? [],
        left: meta.left.get(t.id) ?? [],
      };
    });
  }

  async roles(loaded?: LoadedCrew): Promise<RoleSummary[]> {
    const crew = loaded ?? (await loadCrew());
    return Object.values(crew.agents).map((a) => ({
      name: a.name,
      label: a.label,
      description: a.description,
      engine: a.engine,
      model: a.model,
      permissions: a.permissions,
      isLead: a.isLead,
    }));
  }

  activity(): AgentActivity[] {
    return this.store.activeSessionDetails().map(({ session: s, title, since, last }) => {
      let doing = s.status === 'interrupted' ? 'Interrupted, waiting to resume' : 'Starting…';
      if (s.status !== 'interrupted' && last) {
        if (last.type === 'tool_call') doing = `Using ${last.name.replace(/^mcp__\w+?__/, '')}`;
        else if (last.type === 'subagent_started') doing = `Waiting for ${last.role}`;
        else if (last.type === 'message') doing = snippet(last.text, 90);
      }
      return {
        role: s.role,
        sessionId: s.id,
        threadId: s.threadId,
        threadTitle: title,
        status: s.status,
        doing,
        since,
      };
    });
  }

  /**
   * Cached visibility per thread/DM id: DM membership and old-DM flags are immutable once created,
   * so high-frequency WebSocket broadcasts avoid 2 SQLite queries per client per frame.
   */
  private visibilityCache = new Map<string, { dmPeople: Set<string> | null; oldDm: boolean }>();

  /**
   * Whether someone may see a thread or DM (by id): every thread, a DM only when they
   * are in it, and an old DM thread never. Without people (a Mac), every thread.
   */
  canSee(id: string, email: string | null): boolean {
    let entry = this.visibilityCache.get(id);
    if (!entry) {
      const people = this.store.dmPeople(id);
      entry = {
        dmPeople: people.length ? new Set(people) : null,
        oldDm: people.length ? false : this.store.isDmThread(id),
      };
      if (this.visibilityCache.size >= 2000) this.visibilityCache.clear();
      this.visibilityCache.set(id, entry);
    }
    if (entry.dmPeople) return Boolean(email && entry.dmPeople.has(email.toLowerCase()));
    return !entry.oldDm;
  }

  /**
   * The thread a resource belongs to, to check access before anyone reads or changes
   * it: a message (event id), session, Inbox item or doc. Undefined: no such thing.
   */
  threadOf(kind: 'message' | 'session' | 'inbox' | 'doc', id: string): string | undefined {
    if (kind === 'message') return Number.isInteger(Number(id)) ? this.store.event(Number(id))?.threadId : undefined;
    if (kind === 'session') return this.store.session(id)?.threadId;
    if (kind === 'inbox') return this.store.inboxItem(id)?.threadId;
    return this.doc(id)?.threadId;
  }

  /**
   * Messages containing `q` that this person may see, newest first, one per thread or DM, with
   * the words around the match. Threads are the team's; a DM only for its people.
   */
  search(q: string, email: string | null): SearchHit[] {
    const query = q.trim().slice(0, 200);
    if (query.length < 2) return [];
    const me = email?.toLowerCase() ?? null;
    const hits: SearchHit[] = [];
    for (const h of this.store.searchMessages(query, me, 60)) {
      if (hits.length >= 20) break;
      if (h.kind === 'dm') {
        // The query only returns my DMs; checked again, as this is what keeps them private.
        if (!me || !this.store.dmPeople(h.id).includes(me)) continue;
        hits.push({ kind: 'dm', id: h.id, by: h.by, snippet: matchSnippet(h.text, query), ts: h.ts });
        continue;
      }
      const thread = this.store.thread(h.id);
      if (!thread || !this.canSee(h.id, email)) continue;
      const board = thread.boardId ? this.store.board(thread.boardId)?.title : undefined;
      hits.push({ kind: 'thread', id: h.id, title: thread.title, ...(board ? { board } : {}), by: h.by, snippet: matchSnippet(h.text, query), ts: h.ts });
    }
    return hits;
  }

  /** The state for one person: their own DMs, and nothing from old DM threads. */
  async stateFor(email: string | null): Promise<StateResponse> {
    const s = await this.state();
    const ok = (threadId: string) => this.canSee(threadId, email);
    return {
      ...s,
      inbox: s.inbox.filter((i) => ok(i.threadId)),
      activity: s.activity.filter((a) => ok(a.threadId)),
      dms: email ? this.store.dmsOf(email) : [],
    };
  }

  // -------------------------------------------------------------------------
  // Direct messages (team server): people chatting, like Slack. No agent is in them.

  /** Who is in a DM with someone: the sender and the people they picked, all known emails. */
  private dmPeople(by: string, others: string[]): string[] {
    const people = [...new Set([by, ...others].map((e) => String(e).toLowerCase().trim()))];
    if (people.some((e) => !isEmail(e))) throw new Error('That is not an email address.');
    if (people.length < 2) throw new Error('Pick someone to message.');
    if (people.length > 9) throw new Error('A message can go to at most 8 people.');
    return people;
  }

  /** Old DM threads must have moved first: a new DM made before that would get their history merged in later. */
  private dmsReadyOrThrow(): void {
    if (!this.store.dmsReady) throw new Error('Messages are not available until the server has restarted.');
  }

  isDm(id: string): boolean {
    return this.store.dmPeople(id).length > 0;
  }

  /** Whether someone is in this DM (false: no such DM). */
  inDm(dmId: string, email: string): boolean {
    return this.store.dmPeople(dmId).includes(email.toLowerCase());
  }

  /** A DM's messages, for someone in it. */
  dmMessages(dmId: string, before?: number): DmMessage[] {
    return this.store.dmMessages(dmId, 200, before);
  }

  /** Sends a message to these people, in their DM (made with the first message). */
  sendDmTo(by: string, others: string[], text: string, uploads?: AttachmentUpload[], clientId?: string): { dm: Dm; message: DmMessage } {
    this.dmsReadyOrThrow();
    const dm = this.store.dmFor(this.dmPeople(by, others), () => newId('d'));
    this.visibilityCache.delete(dm.id);
    return this.sendDm(dm.id, by, text, uploads, clientId);
  }

  /** A message in a DM, from someone in it. A retried send (same clientId) lands once. */
  sendDm(dmId: string, by: string, text: string, uploads?: AttachmentUpload[], clientId?: string): { dm: Dm; message: DmMessage } {
    this.dmsReadyOrThrow();
    by = by.toLowerCase();
    if (!this.inDm(dmId, by)) throw new Error('No such conversation');
    const id = typeof clientId === 'string' && /^[\w-]{8,64}$/.test(clientId) ? clientId : undefined;
    const sent = id && this.store.dmMessageByClientId(dmId, by, id);
    if (sent) return { dm: this.store.dm(dmId)!, message: sent };
    const body = text.trim();
    if (!body && !uploads?.length) throw new Error('Write a message first.');
    const attachments = saveAttachments(dmId, uploads);
    const message = this.store.insertDmMessage({ dmId, by, text: body, ...(attachments.length ? { attachments } : {}), ts: Date.now() }, id);
    const dm = this.store.dm(dmId)!;
    this.broadcast({ kind: 'dm', dm });
    this.broadcast({ kind: 'dm_message', message });
    return { dm, message };
  }

  async state(): Promise<StateResponse> {
    const crew = await loadCrew();
    const active = this.store.activeThreads();
    const done = this.store.recentDoneThreads(200);
    const enriched = this.batchWithMeta([...active, ...done]);
    return {
      team: {
        name: crew.config.name,
        suggestions: crew.config.suggestions ?? [],
      },
      threads: enriched.slice(0, active.length),
      done: enriched.slice(active.length),
      boards: this.boards(),
      inbox: this.store.openInbox(),
      roles: await this.roles(crew),
      activity: this.activity(),
    };
  }

  threadDetail(threadId: string): ThreadDetailResponse | undefined {
    const thread = this.store.thread(threadId);
    if (!thread) return undefined;
    return {
      thread: this.withMeta(thread),
      sessions: this.store.sessionsOfThread(threadId),
      turns: this.store.turnsOfThread(threadId),
      events: this.store.eventsOfThread(threadId),
    };
  }

  // -------------------------------------------------------------------------
  // Share links: a read-only snapshot of the chat with the lead

  /** The thread's link (token and when it was taken), if it is shared. */
  shareOf(threadId: string): { token: string; sharedAt: number } | undefined {
    return this.store.shareOfThread(threadId);
  }

  /** Shares the thread, or takes a fresh snapshot for the link it already has. */
  async shareThread(threadId: string, by: string | null): Promise<{ token: string; sharedAt: number }> {
    const snapshot = await this.sharedThread(threadId);
    const token = this.store.saveShare(threadId, randomBytes(32).toString('base64url'), JSON.stringify(snapshot), snapshot.sharedAt, by);
    return { token, sharedAt: snapshot.sharedAt };
  }

  unshareThread(threadId: string): void {
    this.store.deleteShare(threadId);
  }

  /** What a link shows: a thread's snapshot, or a doc's. */
  sharedSnapshot(token: string): SharedThread | SharedDoc | undefined {
    const share = this.store.shareByToken(token);
    if (share) return JSON.parse(share.snapshot) as SharedThread;
    const doc = this.store.docShareByToken(token);
    return doc && (JSON.parse(doc.snapshot) as SharedDoc);
  }

  /** A doc's link (one per doc: every version in its thread), if it is shared. */
  docShareOf(docId: string): { token: string; docId: string; sharedAt: number } | undefined {
    const a = this.store.artifact(docId);
    return a?.shownAt ? this.store.docShareOfThread(a.threadId) : undefined;
  }

  /** Shares this version of a doc, or points the doc's link at it. Markdown and HTML only. */
  async shareDoc(docId: string, by: string | null): Promise<{ token: string; docId: string; sharedAt: number }> {
    const a = this.store.artifact(docId);
    if (!a?.shownAt) throw new Error('No such doc');
    if ((a.format !== 'markdown' && a.format !== 'html') || a.fromConcepts) throw new Error('Only Markdown and HTML docs can be shared.');
    const crew = await loadCrew();
    const agent = crew.agents[a.agent]?.label || a.agent;
    const snapshot: SharedDoc = { kind: 'doc', team: crew.config.name, title: a.title, agent, format: a.format, content: a.content, status: a.status ?? 'draft', sharedAt: Date.now() };
    const token = this.store.saveDocShare(a.threadId, docId, randomBytes(32).toString('base64url'), JSON.stringify(snapshot), snapshot.sharedAt, by);
    return { token, docId, sharedAt: snapshot.sharedAt };
  }

  unshareDoc(docId: string): void {
    const a = this.store.artifact(docId);
    if (a) this.store.deleteDocShare(a.threadId);
  }

  /**
   * An image a shared message carries, or an image or video a shared HTML doc shows
   * (`attachments/<file>`); nothing else in the thread's folder.
   */
  sharedFile(token: string, file: string): { mime: string; data: Buffer } | undefined {
    const share = this.store.shareByToken(token);
    if (share) {
      const items = (JSON.parse(share.snapshot) as SharedThread).items;
      const shared = items.some((i) => i.kind === 'message' && i.attachments?.some((a) => a.file === file));
      return shared ? this.attachmentFile(share.threadId, file) : undefined;
    }
    const docShare = this.store.docShareByToken(token);
    if (!docShare) return undefined;
    const doc = JSON.parse(docShare.snapshot) as SharedDoc;
    if (doc.format !== 'html' || !docAttachments(doc.content).has(file)) return undefined;
    const found = this.attachmentFile(docShare.threadId, file);
    return found && /^(image|video)\//.test(found.mime) ? found : undefined;
  }

  /**
   * What a link shows: the owner's messages, the lead's answers and questions, and
   * Markdown drafts it showed. No tool calls, thinking, approvals or specialists' work.
   */
  private async sharedThread(threadId: string): Promise<SharedThread> {
    const thread = this.store.thread(threadId);
    if (!thread) throw new Error('No such thread');
    const crew = await loadCrew();
    const events = this.store.eventsOfThread(threadId).filter((e) => e.sessionId === thread.rootSessionId);
    const session = this.store.session(thread.rootSessionId);
    const agent = (session && crew.agents[session.role]?.label) || session?.role || 'Agent';

    // Messages sent while the agent worked can be edited or taken back before it read them.
    const removed = new Set<number>();
    const edited = new Map<number, string>();
    for (const e of events) {
      if (e.type !== 'message_delivery') continue;
      if (e.state === 'removed') removed.add(e.messageId);
      if (e.state === 'edited' && e.text !== undefined) edited.set(e.messageId, e.text);
    }

    const items: SharedItem[] = [];
    for (const e of events) {
      if (e.type === 'message' && !removed.has(e.id)) {
        const text = edited.get(e.id) ?? e.text;
        if (e.role === 'user') {
          const name = e.by ? this.nameOf(e.by) : undefined;
          items.push({ kind: 'message', from: 'person', ...(name ? { name } : {}), text, ...(e.attachments?.length ? { attachments: e.attachments } : {}), ts: e.ts });
        }
        else if (text.trim()) items.push({ kind: 'message', from: 'agent', agent, text, ts: e.ts });
      } else if (e.type === 'needs_you') {
        const options = e.options?.length ? '\n\n' + e.options.map((o) => `- ${o.label}${o.detail ? ` (${o.detail})` : ''}`).join('\n') : '';
        items.push({ kind: 'message', from: 'agent', agent, text: e.question + options, ts: e.ts });
      } else if (e.type === 'preview') {
        items.push({ kind: 'doc', agent, title: e.title, format: e.format, ...(e.format === 'markdown' && !e.fromConcepts ? { content: e.content } : {}), ts: e.ts });
      }
    }
    return { team: crew.config.name, title: thread.title, createdAt: thread.createdAt, sharedAt: Date.now(), items };
  }

  // -------------------------------------------------------------------------
  // Threads and messages

  /** `pick`: a model the owner chose for this session instead of the agent's (parsed ModelRef). */
  private createSession(
    crew: LoadedCrew,
    threadId: string,
    agentName: string,
    parent: SessionRow | null,
    pick?: ReturnType<typeof parseModel>,
  ): SessionRow {
    const agent = crew.agents[agentName];
    if (!agent) throw new Error(`Unknown agent "${agentName}"`);
    const id = newId('s');
    const now = Date.now();
    const engine = pick?.engine ?? agent.engine;
    const session: SessionRow = {
      id,
      threadId,
      role: agent.name,
      engine,
      model: pick?.model ?? agent.model,
      // A picked model brings its own effort (none: the engine's default); otherwise the agent's applies.
      reasoning: pick ? (pick.reasoning ?? '') : null,
      status: 'idle',
      // Claude Code and Grok accept a session id up front; Codex and Antigravity report their own.
      engineSessionId: engine === 'codex' || engine === 'antigravity' ? null : randomUUID(),
      engineSessionStarted: false,
      parentSessionId: parent?.id ?? null,
      depth: parent ? parent.depth + 1 : 0,
      workdir: join(paths.sessions, threadId, `${agent.name}-${id.slice(2)}`),
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertSession(session);
    this.broadcast({ kind: 'session', session });
    return session;
  }

  /**
   * Checks a model picked for a new thread: a ModelRef string, for a thread that starts
   * with the lead, on an engine that is signed in. Returns it trimmed, or undefined for none.
   * Throws a message for the owner.
   */
  async checkThreadModel(model: unknown, roleName?: string): Promise<string | undefined> {
    if (model === undefined || model === null || model === '') return undefined;
    if (typeof model !== 'string') throw new Error('model must be a string like "codex/gpt-6.2-sol@high"');
    const ref = model.trim();
    const { engine } = parseModel(ref);
    const crew = await loadCrew();
    if (roleName && roleName !== crew.lead) throw new Error(`Only the lead (${crew.lead}) can start on a picked model; ${roleName} keeps its own.`);
    const id = engine === 'claude-code' ? 'claude' : engine;
    const status = (await connections()).find((c) => c.id === id)?.status;
    // 'unknown' (the check failed or timed out) is let through: the turn says so if it is not signed in.
    if (status === 'signed_out' || status === 'missing') {
      throw new Error(`${engine} is ${status === 'missing' ? 'not installed' : 'not signed in'} on this conductor. Pick another model.`);
    }
    const problem = engine === 'codex' ? await codexDenyPathsProblem() : null;
    if (problem) throw new Error(problem);
    return ref;
  }

  /** `model`: the thread owner's model for this thread (`<engine>/<model>[@effort]`); default: its agent.ts. */
  async createThread(
    text: string,
    roleName?: string,
    uploads?: AttachmentUpload[],
    benchedNames: string[] = [],
    by: string | null = null,
    model?: string,
    refs: { products?: string[]; models?: string[] } = {},
  ): Promise<Thread> {
    const crew = await loadCrew();
    const role = roleName ?? crew.lead;
    if (!crew.agents[role]) throw new Error(`Unknown agent "${role}". Agents: ${Object.keys(crew.agents).join(', ')}`);
    const pick = model?.trim() ? parseModel(model.trim()) : undefined;
    if (pick && role !== crew.lead) throw new Error(`Only the lead (${crew.lead}) can start on a picked model; ${role} keeps its own.`);
    const benched = [...new Set(benchedNames)];
    for (const name of benched) {
      const a = crew.agents[name];
      if (!a || a.isLead) throw new Error(`"${name}" is not a specialist on this team.`);
    }
    const now = Date.now();
    const threadId = newId('t');
    const rootId = 'pending';
    // Resolve tagged references before creating the thread or saving uploads so failures surface cleanly.
    const resolvedRefs =
      refs.products?.length || refs.models?.length
        ? await this.references.resolveForChat(refs.models ?? [], refs.products ?? [])
        : { products: [], models: [] };
    const attachments = saveAttachments(threadId, uploads);
    const stills = await videoStills(threadId, attachments);
    const refContext = saveReferenceContext(threadId, resolvedRefs);
    text = text.trim() || attachedText(attachments) || text;
    const createdBy = by?.toLowerCase() ?? null;
    const thread = { id: threadId, title: titleFrom(text), status: 'running' as const, rootSessionId: rootId, createdAt: now, updatedAt: now, archived: false, benched, createdBy };
    // Insert the thread first (sessions reference it), then point it at its root.
    this.store.insertThread(thread);
    const root = this.createSession(crew, threadId, role, null, pick);
    this.store.db.prepare('UPDATE threads SET root_session_id = ? WHERE id = ?').run(root.id, threadId);
    const saved = this.withMeta(this.store.thread(threadId)!);
    this.broadcast({ kind: 'thread', thread: saved });

    this.emit(root, null, { type: 'message', role: 'user', text, from: 'owner', ...(createdBy ? { by: createdBy } : {}), ...(attachments.length ? { attachments } : {}) });
    void this.enqueueTurn(root.id, text + attachmentNote(attachments, stills) + refContext.note, {
      images: [...attachments.map((a) => a.file), ...stillFiles(attachments, stills), ...refContext.files],
    });
    // On the thread's own lead model when one was picked, so the message goes only to that provider.
    void this.autoTitle(pick ? root : (crew.agents[crew.lead] ?? crew.agents[role]!), threadId, text);
    return saved;
  }

  /**
   * Replaces the first-line placeholder title with a short one from a small model,
   * on the lead's engine and the owner's subscription. Best effort: on any failure
   * the placeholder stays. Cancelled when the thread is renamed or closed first.
   */
  private async autoTitle(lead: Pick<LoadedAgent, 'engine' | 'model'>, threadId: string, text: string): Promise<void> {
    if (!text.trim() || this.shuttingDown) return;
    const dir = join(paths.run, `title-${threadId}`);
    const controller = new AbortController();
    this.titleJobs.set(threadId, controller);
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const run = (model: string) => engines[lead.engine].run({
        workdir: dir,
        runDir: dir,
        model,
        reasoning: lead.engine === 'codex' ? 'low' : undefined,
        permissions: 'read-only',
        prompt: TITLE_PROMPT(text),
        resumeId: null,
        mcpServers: {},
        denyPaths: denyPaths(),
        webAccess: false,
        oneShot: true,
        signal: controller.signal,
        onEvent: () => {},
      });
      const small = TITLE_MODELS[lead.engine];
      let result = await run(small ?? lead.model);
      if (!result.ok && small && small !== lead.model && !controller.signal.aborted) result = await run(lead.model);
      const title = result.ok ? cleanTitle(result.finalText) : '';
      const current = this.store.thread(threadId);
      if (controller.signal.aborted || !title || !current || current.archived) return;
      this.setTitle(threadId, title);
    } catch {
      // Keep the placeholder.
    } finally {
      clearTimeout(timer);
      if (this.titleJobs.get(threadId) === controller) this.titleJobs.delete(threadId);
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Left for the next start; harmless.
      }
    }
  }

  private cancelAutoTitle(threadId: string): void {
    this.titleJobs.get(threadId)?.abort();
    this.titleJobs.delete(threadId);
  }

  /** Changes the title only: a rename is not activity, so the sidebar order stays. */
  private setTitle(threadId: string, title: string): void {
    this.broadcast({ kind: 'thread', thread: this.withMeta(this.store.setThreadTitle(threadId, title)) });
  }

  /**
   * These people take part in the thread (team server): it shows in their threads and
   * their faces in its header. Writing, being tagged, approving and merging all count.
   */
  joinThread(threadId: string, emails: (string | null | undefined)[]): void {
    const before = this.store.peopleOfThread(threadId).length;
    for (const e of emails) if (e) this.store.addThreadPerson(threadId, e);
    if (this.store.peopleOfThread(threadId).length !== before) this.broadcast({ kind: 'thread', thread: this.withMeta(this.store.thread(threadId)!) });
  }

  /** Follow a thread you have not taken part in, so it is in your threads. */
  followThread(threadId: string, by: string): Thread {
    if (!this.store.thread(threadId)) throw new Error(`No thread ${threadId}`);
    this.joinThread(threadId, [by]);
    return this.withMeta(this.store.thread(threadId)!);
  }

  /** Leave a thread: it is no longer in your threads, even one you started. Writing or Join brings it back. */
  leaveThread(threadId: string, by: string): Thread {
    if (!this.store.thread(threadId)) throw new Error(`No thread ${threadId}`);
    this.store.removeThreadPerson(threadId, by);
    const thread = this.withMeta(this.store.thread(threadId)!);
    this.broadcast({ kind: 'thread', thread });
    return thread;
  }

  async sendMessage(
    threadId: string,
    text: string,
    sessionId?: string,
    replyTo?: string,
    uploads?: AttachmentUpload[],
    by: string | null = null,
    opts: { mentions?: string[]; toAgent?: boolean; notAnAnswer?: boolean; pins?: string[]; products?: string[]; models?: string[] } = {},
  ): Promise<{ sessionId: string }> {
    const thread = this.store.thread(threadId);
    if (!thread) throw new Error(`No thread ${threadId}`);
    if (thread.archived) throw new Error('This thread is closed.');
    // Pins picked on the thread's board go along as the message's images (copied into its folder). A
    // pin a teammate took off meanwhile is left out rather than refusing the message.
    if (opts.pins?.length && !thread.boardId) throw new Error('This thread is not on a board.');
    const pinned = opts.pins?.length && thread.boardId ? this.boardPins(thread.boardId, opts.pins, { skipMissing: true }) : [];
    // Only pins, and all of them gone: nothing is left to send.
    if (opts.pins?.length && !pinned.length && !text.trim() && !uploads?.length) throw new Error('Those pins are no longer on the board.');
    if ((uploads?.length ?? 0) + pinned.length > MAX_IMAGES) throw new Error(`At most ${MAX_IMAGES} files per message.`);
    const pinAtts = pinned.map(({ file, name, mime, size }): Attachment => ({ file, name, mime, size }));
    if (thread.boardId && pinned.length) this.copyPins(thread.boardId, threadId, pinned);
    const session = this.store.session(sessionId ?? thread.rootSessionId);
    if (!session || session.threadId !== threadId) throw new Error('That session is not part of this thread');

    by = by?.toLowerCase() ?? null;
    // People tagged in the message (team server). Tagging adds them to the thread.
    const mentions = [...new Set((opts.mentions ?? []).map((m) => String(m).toLowerCase().trim()))].filter(
      (m) => /^[^@\s]+@[^@\s]+$/.test(m) && m !== by,
    );
    // Writing joins the thread (you and whoever you tagged), and answers whoever tagged you here.
    // Only once the message is accepted: a refused one changes nobody's threads.
    const takePart = () => {
      if (!by) return;
      this.joinThread(threadId, [by, ...mentions]);
      for (const item of this.store.openMentions(threadId, by)) this.resolveInbox(item.id);
    };

    // A message to people only (@Juliette, is this OK?): the agent holds off until
    // someone answers, talks to it, or says Go ahead. Not for an answer to its question.
    if (by && mentions.length && !opts.toAgent && !replyTo && session.depth === 0) {
      const attachmentsHeld = [...saveAttachments(threadId, uploads), ...pinAtts];
      // Ready by the time the agent reads it; releasing waits for any still missing.
      void videoStills(threadId, attachmentsHeld);
      takePart();
      const heldText = text.trim() || attachedText(attachmentsHeld) || text;
      const heldEvent = this.emit(session, null, {
        type: 'message', role: 'user', text: heldText, from: 'owner', ...(by ? { by } : {}), ...(mentions.length ? { mentions } : {}), delivery: 'held',
        ...(attachmentsHeld.length ? { attachments: attachmentsHeld } : {}),
      });
      this.heldRefIds.set(heldEvent.id, {
        ...(opts.products?.length ? { products: opts.products } : {}),
        ...(opts.models?.length ? { models: opts.models } : {}),
      });
      if (by) this.notifyMentions(session, by, mentions, heldText);
      this.refreshThread(threadId);
      return { sessionId: session.id };
    }

    // Resolve tagged references BEFORE mutating state (saving attachments, resolving questions, or
    // releasing held messages), then re-check that the thread is still open synchronously below.
    const initialHeld = session.depth === 0 ? this.store.heldMessages(threadId, session.id) : [];
    const targetHeldIds = new Set(initialHeld.map((h) => h.id));
    const directRefs =
      opts.products?.length || opts.models?.length
        ? await this.references.resolveForChat(opts.models ?? [], opts.products ?? [])
        : { products: [], models: [] };
    const heldRefs = initialHeld.length ? await this.resolveHeldBatch(threadId, initialHeld) : { products: [], models: [] };
    // A reply to a question that is not (or no longer) open is refused before anything is saved:
    // saved files reach agents' folders as soon as any message syncs them. Checked again below.
    if (replyTo) {
      const item = this.store.inboxItem(replyTo);
      if (!item || item.sessionId !== session.id || item.kind !== 'needs_you') throw new Error('That question does not belong to this agent.');
      if (item.status !== 'open') throw new Error('This question was already answered or dismissed.');
    }
    if (this.store.thread(threadId)?.archived) throw new Error('This thread is closed.');
    // Saved before the question is resolved: a refused upload must leave it open for a retry.
    // Stills of a video take a moment, so they are made before the re-check below too.
    const uploaded = saveAttachments(threadId, uploads);
    const attachments = [...uploaded, ...pinAtts];
    const heldAtts = (batch: CrewEvent[]) => batch.flatMap((e) => (e.type === 'message' ? (e.attachments ?? []) : []));
    const madeStills = await videoStills(threadId, [...attachments, ...heldAtts(initialHeld)]);
    // A refused send leaves nothing of its own behind: agents get the whole folder on their next sync.
    const refuse = (message: string): never => {
      discardAttachments(threadId, uploaded, madeStills);
      throw new Error(message);
    };

    // Re-check thread & session synchronously after awaiting lookups: if the thread was archived
    // while Shopify responded, refuse the send cleanly with no side effects.
    const liveThread = this.store.thread(threadId);
    if (!liveThread) return refuse(`No thread ${threadId}`);
    if (liveThread.archived) return refuse('This thread is closed.');

    let question: InboxItem | undefined;
    if (replyTo) {
      // An answer to one question resolves that question only. A second answer
      // (a stale card, another device, a retry) would start another turn.
      const item = this.store.inboxItem(replyTo);
      if (!item || item.sessionId !== session.id || item.kind !== 'needs_you') {
        return refuse('That question does not belong to this agent.');
      }
      if (item.status !== 'open') return refuse('This question was already answered or dismissed.');
      question = item;
    } else if (!opts.notAnAnswer) {
      // A plain reply while exactly one question is open answers that question.
      // Not "@developer …" or "please ask @developer …": that hands new work to a specialist.
      const open = this.store.openInboxOfThread(threadId, ['needs_you']).filter((i) => i.sessionId === session.id);
      if (open.length === 1 && !(session.depth === 0 && mentionsSpecialist(text))) question = open[0];
    }
    takePart();
    if (question) this.resolveInbox(question.id);
    const answers = question?.id;
    const answered = Boolean(question);
    if (session.depth === 0) this.resolveInboxOf(threadId, ['error']);

    text = text.trim() || attachedText(attachments) || text;
    // An answer names its question: with several open, a bare "Yes" is ambiguous.
    // With several people in the thread the agent is told who wrote, and what it held off on.
    const multi = Boolean(by) && this.store.peopleOfThread(threadId).length > 1;
    const sender = multi && by ? this.nameOf(by) : 'The owner';
    // Only release held messages that belong to the resolved batch and are still held.
    const held = session.depth === 0 ? this.store.heldMessages(threadId, session.id).filter((h) => targetHeldIds.has(h.id)) : [];
    // What it held off on comes first, for an answer to its question too.
    // Held ones made meanwhile count too: stills are by file, so a merge is enough.
    const stills = { ...stillsOnDisk(threadId, heldAtts(held)), ...madeStills };
    const heldNote = held.length ? `${this.heldSummary(held, stills)}\n\nThen ` : '';
    const wrote = heldNote ? `${multi ? sender : 'the owner'} wrote:\n\n` : multi ? `${sender} wrote:\n\n` : '';
    const quietNote = multi && !question ? `\n\n(Several people work in this thread. If this is people talking to each other and nothing is asked of you, answer with exactly ${QUIET} and nothing else.)` : '';
    const activeHeldRefs = held.length === initialHeld.length && held.length > 0 ? heldRefs : { products: [], models: [] };
    const resolvedRefs = mergeResolvedReferences(directRefs, activeHeldRefs);
    const refContext = saveReferenceContext(threadId, resolvedRefs);

    const buildPrompt = (t: string, refNote: string) =>
      (question
        ? `${heldNote}${heldNote ? sender.charAt(0).toLowerCase() + sender.slice(1) : sender} answered your question "${snippet(question.body, 300)}":\n\n${t}`
        : session.depth === 0
          ? heldNote + wrote + t + quietNote
          : `Message from ${multi ? sender : 'the owner'}, who stepped into your work:\n\n${t}`) +
      attachmentNote(attachments, stills) +
      refNote +
      (liveThread.boardId && session.depth === 0 ? this.boardNote(liveThread.boardId) : '');
    const promptOf = (t: string) => buildPrompt(t, refContext.note);
    const heldRefIds = held.flatMap((h): Array<[number, { products?: string[]; models?: string[] }]> => {
      const saved = this.heldRefIds.get(h.id);
      return saved ? [[h.id, saved]] : [];
    });
    for (const h of held) {
      this.heldRefIds.delete(h.id);
      this.emit(session, null, { type: 'message_delivery', messageId: h.id, state: 'released' });
    }
    const prompt = promptOf(text);
    // Images from the messages it held off on come along, plus any tagged reference images.
    const baseImages = [
      ...heldAtts(held).map((a) => a.file),
      ...attachments.map((a) => a.file),
      ...stillFiles([...heldAtts(held), ...attachments], stills),
    ];
    const images = [...baseImages, ...refContext.files];
    const message = {
      type: 'message',
      role: 'user',
      text,
      from: 'owner',
      ...(by ? { by } : {}),
      ...(mentions.length ? { mentions } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(answers ? { replyTo: answers } : {}),
    } as const;
    if (by && mentions.length) this.notifyMentions(session, by, mentions, text);
    // An edited message waiting for the agent: its @ references are looked up again.
    const resolveEdited = async (editedText: string) => {
      const editedRefs = await this.references.resolveFromText(editedText, await this.mentionExclusions(threadId));
      const merged = mergeResolvedReferences(editedRefs, activeHeldRefs);
      const editedContext = saveReferenceContext(threadId, merged);
      return { prompt: buildPrompt(editedText, editedContext.note), images: [...baseImages, ...editedContext.files] };
    };

    // Steer: the agent is working and its engine can take the message into the
    // running turn, so it reads it at its next step. Not when other messages
    // are already queued (they go first), and not for a specialist's answer to
    // its own question (that reply has to reach whoever asked it for work).
    const run = this.running.get(session.id);
    const queued = (this.pending.get(session.id) ?? 0) > 0;
    if (steeringEnabled && run?.steer && !queued && !(answered && session.depth > 0)) {
      // The images must be in the agent's folder before it reads the message;
      // a new turn copies them at its start, a steered message has to do it here.
      // On a board the prompt lists every pin, so the newest must be there too.
      if (images.length || thread.boardId) this.syncFiles(threadId, session.workdir);
      const read = run.steer(prompt, images.map((f) => join(session.workdir, 'attachments', f)));
      const event = this.emit(session, run.turnId, { ...message, delivery: 'steer' });
      const steered: SteeredMessage = {
        eventId: event.id,
        sessionId: session.id,
        threadId,
        turnId: run.turnId,
        who: sender,
        prompt: promptOf,
        resolveEdited,
        text,
        removed: false,
        read: false,
        delivered: read.then(() => true, () => false),
        version: 0,
        editSeq: 0,
        sent: text,
        replyTo: answers,
        held: held.map((h) => h.id),
        heldRefs: heldRefIds,
      };
      this.steeredMessages.set(event.id, steered);
      read.then(
        () => {
          steered.read = true;
          this.steeredMessages.delete(event.id);
          if (!steered.removed) this.emit(session, run.turnId, { type: 'message_delivery', messageId: event.id, state: 'read' });
        },
        () => {
          this.steeredMessages.delete(event.id);
          // The turn ended before the agent read it. Stopped: the message is
          // dropped with the rest of the work. Taken back: nothing to deliver.
          // Otherwise it becomes the next turn, and can still be changed until it starts.
          if ((run.controller.signal.reason as AbortReason | undefined) === 'stop' || steered.removed) return;
          const turnId = newId('u');
          this.emit(session, run.turnId, { type: 'message_delivery', messageId: event.id, state: 'requeued', nextTurnId: turnId });
          const { eventId, sessionId, prompt: rebuild, text: latest, edited, replyTo, held: carried } = steered;
          const queuedMessage: QueuedMessage = { eventId, sessionId, prompt: rebuild, resolveEdited, text: latest, edited, removed: false, replyTo, held: carried, heldRefs: heldRefIds };
          this.queuedMessages.set(event.id, queuedMessage);
          void this.enqueueTurn(session.id, prompt, { turnId, images, queuedMessage });
        },
      );
      return { sessionId: session.id };
    }

    // Queue: the message waits for the current turn to end. It is tagged with
    // the turn that will deliver it, so the app can show it as queued until
    // that turn starts.
    const busy = Boolean(run) || queued;
    const turnId = newId('u');
    const event = this.emit(session, busy ? turnId : null, busy ? { ...message, delivery: 'queue' } : message);
    const queuedMessage: QueuedMessage | undefined = busy
      ? {
          eventId: event.id,
          sessionId: session.id,
          prompt: promptOf,
          resolveEdited,
          text,
          removed: false,
          replyTo: answers,
          held: held.map((h) => h.id),
          heldRefs: heldRefIds,
        }
      : undefined;
    if (queuedMessage) this.queuedMessages.set(event.id, queuedMessage);
    void this.enqueueTurn(session.id, prompt, { turnId, notifyParent: answered && session.depth > 0, images, queuedMessage });
    return { sessionId: session.id };
  }

  // -------------------------------------------------------------------------
  // Boards: moodboards of pinned images, each an object of its own; threads are started from one

  /** A board as the app gets it: the row, with how many pins it has and the newest few for its cover. */
  private boardOf(b: BoardRow): Board {
    return { ...b, pins: this.store.boardCovers([b.id], COVER_PINS).get(b.id) ?? { count: 0, cover: [] } };
  }
  private boardsOf(rows: BoardRow[]): Board[] {
    const covers = this.store.boardCovers(rows.map((b) => b.id), COVER_PINS);
    return rows.map((b) => ({ ...b, pins: covers.get(b.id) ?? { count: 0, cover: [] } }));
  }
  /** Tells every app about a board: it, and all its pins. */
  private broadcastBoard(boardId: string): Board {
    const row = this.store.board(boardId);
    if (!row) throw new Refused(404, 'No such board.');
    const board = this.boardOf(row);
    this.broadcast({ kind: 'board', board, pins: this.store.pinsOf(boardId) });
    return board;
  }

  /** Open boards (closed: every closed one), the most recently changed first. */
  boards(opts: { closed?: boolean } = {}): Board[] {
    return this.boardsOf(this.store.boards(opts));
  }

  /** A board with all its pins and every thread started from it. */
  boardDetail(boardId: string): BoardDetailResponse | undefined {
    const row = this.store.board(boardId);
    if (!row) return undefined;
    return { board: this.boardOf(row), pins: this.store.pinsOf(boardId), threads: this.batchWithMeta(this.store.threadsOfBoard(boardId)) };
  }

  /** A new, empty board. No thread yet: the first message on it starts one. */
  createBoard(title: string, by: string | null = null): Board {
    const name = boardName(title);
    const now = Date.now();
    const id = newId('b');
    this.store.insertBoard({ id, title: name, createdBy: by?.toLowerCase() ?? null, createdAt: now, updatedAt: now, closedAt: null });
    return this.broadcastBoard(id);
  }

  renameBoard(boardId: string, title: string): Board {
    if (!this.store.board(boardId)) throw new Refused(404, 'No such board.');
    this.store.updateBoard(boardId, { title: boardName(title) });
    return this.broadcastBoard(boardId);
  }

  /**
   * A thread started from a board: its agent sees the board's pins with every message. With a first
   * message (and pins picked to go along) it starts at once; without, it waits empty (Generate makes
   * images into it, `title` names it).
   */
  async createBoardThread(
    boardId: string,
    req: { text?: string; uploads?: AttachmentUpload[]; pins?: string[]; model?: string; title?: string; products?: string[]; models?: string[] },
    by: string | null = null,
  ): Promise<Thread> {
    const board = this.store.board(boardId);
    if (!board) throw new Refused(404, 'No such board.');
    if (board.closedAt !== null) throw new Refused(409, 'This board is closed. Reopen it to start a thread on it.');
    const text = String(req.text ?? '');
    const first = Boolean(text.trim() || req.uploads?.length || req.pins?.length);
    const crew = await loadCrew();
    const pick = req.model?.trim() ? parseModel(req.model.trim()) : undefined;
    const now = Date.now();
    const threadId = newId('t');
    const createdBy = by?.toLowerCase() ?? null;
    const title = first ? titleFrom(text.trim() || board.title) : titleFrom(String(req.title ?? '').trim() || board.title);
    this.store.insertThread({ id: threadId, title, status: 'idle', rootSessionId: 'pending', createdAt: now, updatedAt: now, archived: false, benched: [], createdBy, boardId });
    const root = this.createSession(crew, threadId, crew.lead, null, pick);
    this.store.db.prepare('UPDATE threads SET root_session_id = ? WHERE id = ?').run(root.id, threadId);
    this.broadcast({ kind: 'thread', thread: this.withMeta(this.store.thread(threadId)!) });
    if (first) {
      try {
        await this.sendMessage(threadId, text, undefined, undefined, req.uploads, by, { pins: req.pins, products: req.products, models: req.models });
      } catch (err) {
        // A message that could not go leaves no empty thread behind on the board.
        this.closeThreadRow(threadId);
        throw err;
      }
      if (text.trim()) void this.autoTitle(pick ? root : crew.agents[crew.lead]!, threadId, text);
    }
    return this.withMeta(this.store.thread(threadId)!);
  }

  async pin(req: PinRequest & { raw?: { data: Buffer; mime: string; name?: string } }, by: string | null = null): Promise<PinResponse> {
    let data: Buffer;
    let mime: string;
    let name: string;
    let fromMedia = false;
    if (req.raw) {
      data = req.raw.data;
      name = String(req.raw.name || '');
      mime = normalizeMediaMime(req.raw.mime, name);
      if (!name) name = mime.startsWith('video/') ? 'video' : 'image';
    } else if (req.from) {
      const found = this.attachmentFile(String(req.from.threadId), String(req.from.file));
      if (!found) throw new Error('That file is no longer there.');
      ({ data, mime } = found);
      name = String(req.from.file).replace(/^[0-9a-f]{6}-/, '');
      mime = normalizeMediaMime(mime, name);
    } else if (req.upload && typeof req.upload.data === 'string') {
      name = String(req.upload.name || '');
      mime = normalizeMediaMime(req.upload.mime, name);
      if (!name) name = mime.startsWith('video/') ? 'video' : 'image';
      data = Buffer.from(req.upload.data, 'base64');
    } else if (req.media) {
      const found = this.media.file(String(req.media));
      if (!found) throw new Error('That file is no longer there.');
      ({ data, mime } = found);
      mime = normalizeMediaMime(mime, found.name);
      name = mime.startsWith('video/') ? 'created-video' : 'created-image';
      fromMedia = true;
    } else {
      throw new Error('Nothing to pin.');
    }
    const ext = PIN_TYPES[mime];
    if (!ext) throw new Error('Only images (PNG, JPEG, GIF, WebP) and videos (MP4, MOV, WebM) can be pinned.');
    if (!data.length) throw new Error('That file is empty.');
    // Videos and Create outputs can be larger than ordinary image uploads.
    const maxBytes = fromMedia ? MAX_MEDIA_PIN_BYTES : mime.startsWith('video/') ? MAX_VIDEO_PIN_BYTES : MAX_PIN_BYTES;
    if (data.length > maxBytes) throw new Error(`That file is larger than ${maxBytes / (1024 * 1024)} MB.`);

    let board = req.board ? this.store.board(req.board) : undefined;
    if (req.board && !board) throw new Error('No such board.');
    if (board && board.closedAt !== null) throw new Error('This board is closed.');
    if (!board) {
      if (!req.newBoard?.trim()) throw new Error('Pick a board, or name a new one.');
      board = this.store.board(this.createBoard(req.newBoard, by).id)!;
    }
    const dir = join(paths.attachments, board.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = attachmentName(name, ext, mime.startsWith('video/') ? 'video' : 'image');
    writeFileSync(join(dir, file), data, { mode: 0o600 });
    const source = cleanSource(req.source);
    const pin: Pin = { file, name, mime, size: data.length, ...(source ? { source } : {}), ...(by ? { by: by.toLowerCase() } : {}) };
    this.store.insertPin(board.id, pin);
    this.store.updateBoard(board.id, {});
    return { board: this.broadcastBoard(board.id), pin };
  }

  /** Takes a pin off its board. The file stays: messages that sent it still show it. */
  unpin(boardId: string, file: string): Board {
    if (!this.store.board(boardId)) throw new Refused(404, 'No such board.');
    if (!this.store.deletePin(boardId, file)) throw new Refused(404, 'That pin is not on this board.');
    this.store.updateBoard(boardId, {});
    return this.broadcastBoard(boardId);
  }

  /** These pins of a board, in the order asked. Each must be on it, unless `skipMissing`. */
  private boardPins(boardId: string, files: string[], opts: { skipMissing?: boolean } = {}): Pin[] {
    if (!this.store.board(boardId)) throw new Error('No such board.');
    const pins = new Map(this.store.pinsOf(boardId).map((p) => [p.file, p]));
    return [...new Set(files.map(String))].flatMap((f) => {
      const p = pins.get(f);
      if (p) return [p];
      if (opts.skipMissing) return [];
      throw new Error('One of those pins is no longer on the board.');
    });
  }

  /** Pins going along with a message: copied into the thread's own folder, where its messages' files are. */
  private copyPins(boardId: string, threadId: string, pins: Pin[]): void {
    if (boardId === threadId) return;
    const dir = join(paths.attachments, threadId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const p of pins) {
      const from = join(paths.attachments, boardId, p.file);
      const to = join(dir, p.file);
      if (!existsSync(to) && existsSync(from)) copyFileSync(from, to);
    }
  }

  /**
   * The thread's files into an agent's folder, and on a board thread the board's pins as they stand
   * now (the prompt lists them all, as attachments/<file>).
   */
  private syncFiles(threadId: string, workdir: string): void {
    syncAttachments(threadId, workdir);
    const boardId = this.store.thread(threadId)?.boardId;
    if (!boardId || boardId === threadId) return;
    const files = this.store.pinsOf(boardId).map((p) => p.file);
    if (!files.length) return;
    const dest = join(workdir, 'attachments');
    const found = lstatSync(dest, { throwIfNoEntry: false });
    if (found && !found.isDirectory()) rmSync(dest, { force: true });
    mkdirSync(dest, { recursive: true });
    for (const f of files) {
      const from = join(paths.attachments, boardId, f);
      const to = join(dest, f);
      if (lstatSync(to, { throwIfNoEntry: false }) || !existsSync(from)) continue;
      copyFileSync(from, to);
      chmodSync(to, 0o444);
    }
  }

  /** What the lead reads about the board with every message in a thread on it: the pins, and where each came from. */
  private boardNote(boardId: string): string {
    const board = this.store.board(boardId);
    if (!board) return '';
    const pins = this.store.pinsOf(boardId);
    const about = `This thread was started from the board "${board.title}": a moodboard the owner pins images and videos to.`;
    if (!pins.length) return `\n\n[${about} Nothing is pinned yet.]`;
    const shown = pins.slice(-60);
    return (
      `\n\n[${about} Its ${pins.length} pin${pins.length === 1 ? ' is' : 's are'} in your attachments/ folder` +
      `${shown.length < pins.length ? ` (the newest ${shown.length} here)` : ''}, oldest first:\n` +
      shown.map((p) => `- ${pinLine(p)}`).join('\n') +
      '\nLook at the pins when the owner asks about the board. Pins they picked for this message are attached to it.]'
    );
  }

  /** Only whoever wrote a message may change it (on a team server, `by` is who asks). */
  private checkAuthor(eventId: number, by: string | null): void {
    if (!by) return;
    const e = this.store.event(eventId);
    if (e?.type === 'message' && e.by && e.by.toLowerCase() !== by.toLowerCase()) {
      throw new Error('Only the person who wrote this message can change it.');
    }
  }

  /** Change a queued or steered owner message before the agent has it. */
  async editQueuedMessage(eventId: number, text: string, by: string | null = null): Promise<void> {
    text = text.trim();
    if (!text) throw new Error('The message is empty.');
    this.checkAuthor(eventId, by);
    const steered = this.steeredMessages.get(eventId);
    if (steered && !this.queuedMessages.has(eventId)) return this.editSteered(steered, text);
    this.editQueued(eventId, text);
  }

  private editQueued(eventId: number, text: string): void {
    const q = this.takeQueued(eventId);
    q.text = text;
    q.edited = true;
    this.emit(this.store.session(q.sessionId)!, null, { type: 'message_delivery', messageId: eventId, state: 'edited', text });
  }

  /** Take back a queued or steered owner message before the agent has it. */
  removeQueuedMessage(eventId: number, by: string | null = null): void {
    this.checkAuthor(eventId, by);
    const steered = this.steeredMessages.get(eventId);
    if (steered && !this.queuedMessages.has(eventId)) return this.removeSteered(steered);
    const q = this.takeQueued(eventId);
    q.removed = true;
    this.queuedMessages.delete(eventId);
    this.takenBack(q);
  }

  /** A message taken back before the agent had it: what it carried goes back to how it was. */
  private takenBack(q: QueuedMessage, opts: { rehold?: boolean } = {}): void {
    const session = this.store.session(q.sessionId)!;
    this.emit(session, null, { type: 'message_delivery', messageId: q.eventId, state: 'removed' });
    // It carried held messages to the agent: they wait again, with the references they were sent with.
    // Not for a steered message: the engine has them already, and Go ahead would send them twice.
    if (opts.rehold !== false) {
      for (const [id, refs] of q.heldRefs ?? []) this.heldRefIds.set(id, refs);
      for (const id of q.held ?? []) this.emit(session, null, { type: 'message_delivery', messageId: id, state: 'rehold' });
      if (q.held?.length) this.refreshThread(session.threadId);
    }
    // A closed thread stays closed: no question opens in it again.
    if (this.store.thread(session.threadId)?.archived) return;
    // The answer was taken back: the question is open again.
    // Not when the agent has since asked it again: that newer card has the current choices.
    const answered = q.replyTo ? this.store.inboxItem(q.replyTo) : undefined;
    const askedAgain = answered && this.store.laterQuestions(answered.sessionId, answered.createdAt)
      .some((i) => i.body.trim() === answered.body.trim());
    if (answered && !askedAgain) {
      const item = this.store.reopenInbox(answered.id);
      if (item) {
        this.broadcast({ kind: 'inbox', item });
        this.refreshThread(item.threadId);
      }
    }
  }

  /** The steering function of the turn a steered message went into, while the agent can still be written to. */
  private steerOf(s: SteeredMessage): Steer {
    const run = this.running.get(s.sessionId);
    if (s.read || s.removed || !this.steeredMessages.has(s.eventId)) throw new Error('The agent already has this message.');
    if (!run?.steer || run.turnId !== s.turnId || run.controller.signal.aborted || this.store.thread(s.threadId)?.archived) {
      throw new Error('Too late to change: the agent is picking this message up now.');
    }
    return run.steer;
  }

  /**
   * Writes a correction after a steered message. Both wait for the agent's next
   * step, so it reads them together. Should the agent get the original but not
   * this correction, the correction becomes a turn of its own, unless a newer
   * change replaced it. Not read at all: the original is requeued with the change.
   */
  private correctSteered(s: SteeredMessage, steer: Steer, correction: string, images: string[] = []): void {
    const session = this.store.session(s.sessionId)!;
    const run = this.running.get(s.sessionId);
    const version = ++s.version;
    const gen = this.stopGen.get(s.sessionId) ?? 0;
    steer(correction, images.map((f) => join(session.workdir, 'attachments', f))).catch(async () => {
      const read = await s.delivered;
      if (!read || version !== s.version || (run?.controller.signal.reason as AbortReason | undefined) === 'stop') return;
      // Stopped since (also while a timed-out turn was still exiting): nothing new starts.
      if ((this.stopGen.get(s.sessionId) ?? 0) !== gen || this.store.thread(s.threadId)?.archived) return;
      void this.enqueueTurn(s.sessionId, correction, { images });
    });
  }

  private async editSteered(s: SteeredMessage, text: string): Promise<void> {
    this.steerOf(s);
    const seq = ++s.editSeq;
    let prompt: string;
    let images: string[] = [];
    try {
      ({ prompt, images } = s.resolveEdited ? await s.resolveEdited(text) : { prompt: s.prompt(text), images: [] });
    } catch (err) {
      prompt = s.prompt(text) + `\n\n[Note: could not update tagged references for this edited message (${err instanceof Error ? err.message : String(err)}).]`;
    }
    // The turn ended while the references were looked up: it now waits in the queue, and is changed there.
    if (!this.steeredMessages.has(s.eventId) && this.queuedMessages.has(s.eventId)) return this.editQueued(s.eventId, text);
    // A newer edit was saved while this one looked up its references: that one stands.
    if (seq !== s.editSeq) return;
    // Looked up again: the agent may have read it in the meantime.
    const steer = this.steerOf(s);
    // The images first: if they cannot be copied, nothing has changed yet.
    if (images.length) this.syncFiles(s.threadId, this.store.session(s.sessionId)!.workdir);
    s.text = text;
    s.edited = true;
    this.emit(this.store.session(s.sessionId)!, null, { type: 'message_delivery', messageId: s.eventId, state: 'edited', text });
    const who = s.who.charAt(0).toLowerCase() + s.who.slice(1);
    // Named by its words: other messages may have come in after it.
    this.correctSteered(
      s,
      steer,
      `[${s.who} changed their message "${snippet(s.sent)}" before you read it. Ignore that version and any earlier change to it: this is what ${who === 'the owner' ? 'they' : who} meant instead.]\n\n${prompt}`,
      images,
    );
  }

  private removeSteered(s: SteeredMessage): void {
    const steer = this.steerOf(s);
    s.removed = true;
    this.steeredMessages.delete(s.eventId);
    this.takenBack(s, { rehold: false });
    this.correctSteered(s, steer, `[${s.who} took back their message "${snippet(s.sent)}" before you read it. Ignore it, and any earlier change to it, and carry on with what you were doing.]`);
  }

  private takeQueued(eventId: number): QueuedMessage {
    const q = this.queuedMessages.get(eventId);
    if (!q || q.removed) throw new Error('The agent already has this message.');
    return q;
  }

  /** Continue an interrupted or failed session through the CLI's own resume. */
  resumeSession(sessionId: string): void {
    const session = this.store.session(sessionId);
    if (!session) throw new Error(`No session ${sessionId}`);
    if (this.store.thread(session.threadId)?.archived) throw new Error('This thread is closed.');
    if (this.running.has(sessionId)) throw new Error('This session is already running');
    this.resolveInboxOf(session.threadId, ['interrupted', 'error'], session.depth === 0 ? undefined : session.id);
    // Owner messages that were still waiting in the queue when Crew stopped.
    const unseen = this.store
      .turnsOfThread(session.threadId)
      .filter((t) => t.sessionId === sessionId && t.status === 'interrupted' && t.error === NOT_STARTED);
    for (const t of unseen) {
      this.store.finishTurn(t.id, 'cancelled', null, REPLAYED);
      // The resume prompt carries them, so the app stops showing them as waiting (with Edit and Remove).
      for (const messageId of this.store.messagesOfQueuedTurn(sessionId, t.id)) {
        this.emit(session, null, { type: 'message_delivery', messageId, state: 'read' });
      }
    }
    void this.enqueueTurn(
      sessionId,
      'Crew was restarted while you were working, so your last turn was interrupted. Continue the task where you left off. ' +
        'Any specialist you were waiting on was interrupted too: call them again if you still need their answer ' +
        '(they keep the work they already did).' +
        (unseen.length
          ? `\n\nThe owner also sent ${unseen.length === 1 ? 'this message' : 'these messages'} while you were busy, which you have not seen yet:\n\n` +
            unseen.map((t) => t.prompt).join('\n\n---\n\n')
          : ''),
      { resumed: true },
    );
  }

  resumeThread(threadId: string): void {
    const thread = this.store.thread(threadId);
    if (!thread) throw new Error(`No thread ${threadId}`);
    this.resumeSession(thread.rootSessionId);
  }

  stopSession(sessionId: string): void {
    const session = this.store.session(sessionId);
    if (!session) return;
    // Stop everything this session delegated to as well.
    const all = this.store.sessionsOfThread(session.threadId);
    const stopTree = (id: string) => {
      // Turns already waiting in this session's queue are dropped as well.
      this.stopGen.set(id, (this.stopGen.get(id) ?? 0) + 1);
      this.running.get(id)?.controller.abort('stop' satisfies AbortReason);
      for (const child of all.filter((s) => s.parentSessionId === id)) stopTree(child.id);
    };
    stopTree(sessionId);
  }

  threadExists(threadId: string): boolean {
    return !!this.store.thread(threadId);
  }

  /** The owner renames a thread from its header. Their words are kept as typed: one line, at most 64 characters. */
  retitleThread(threadId: string, raw: string): void {
    const thread = this.store.thread(threadId);
    if (!thread) throw new Error(`No thread ${threadId}`);
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line) throw new Error('Give the thread a title.');
    const chars = Array.from(line); // by code point, so an emoji is never cut in half
    const title = chars.length > 64 ? chars.slice(0, 63).join('').trimEnd() + '…' : line;
    this.cancelAutoTitle(threadId);
    if (title !== thread.title) this.setTitle(threadId, title);
  }

  /** Mark a thread done. On a board that finishes only this thread: the board stays (Close board closes it). */
  archiveThread(threadId: string): void {
    this.closeThreadRow(threadId);
  }

  private closeThreadRow(threadId: string): void {
    const thread = this.store.thread(threadId);
    if (!thread) return;
    this.stopSession(thread.rootSessionId);
    this.cancelAutoTitle(threadId);
    this.resolveInboxOf(threadId, ['needs_you', 'approval', 'interrupted', 'error', 'draft']);
    this.broadcast({ kind: 'thread', thread: this.withMeta(this.store.updateThread(threadId, { archived: true })) });
  }

  /**
   * Whether this person may close a board: on a team server only whoever made it (a board made
   * before boards had makers, or on a Mac, anyone). Reopening is open to everyone.
   */
  mayCloseBoard(boardId: string, by: string | null): boolean {
    const board = this.store.board(boardId);
    if (!board) return false;
    return !by || !board.createdBy || board.createdBy.toLowerCase() === by.toLowerCase();
  }

  /** Close board: it leaves Boards for Boards › Closed, where it can be reopened. Its threads stay as they are. */
  closeBoard(boardId: string, by: string | null = null): void {
    const board = this.store.board(boardId);
    if (!board) throw new Refused(404, 'No such board.');
    if (!this.mayCloseBoard(boardId, by)) throw new Refused(403, 'Only the person who made this board can close it.');
    if (board.closedAt !== null) return;
    const now = Date.now();
    this.store.updateBoard(boardId, { closedAt: now }, now);
    this.broadcastBoard(boardId);
  }

  /** Reopen a closed board: back in Boards, and pins can go on it again. */
  reopenBoard(boardId: string): void {
    const board = this.store.board(boardId);
    if (!board) throw new Refused(404, 'No such board.');
    if (board.closedAt === null) return;
    this.store.updateBoard(boardId, { closedAt: null });
    this.broadcastBoard(boardId);
  }

  /** Closed boards, the most recently closed first: every one. */
  closedBoards(): Board[] {
    return this.boards({ closed: true });
  }

  /** Take a done thread back: it rejoins the open list, and can be written in again. */
  reopenThread(threadId: string): void {
    const thread = this.store.thread(threadId);
    if (!thread || !thread.archived) return;
    this.broadcast({ kind: 'thread', thread: this.withMeta(this.store.updateThread(threadId, { archived: false })) });
  }

  // -------------------------------------------------------------------------
  // Turns

  private enqueueTurn(sessionId: string, prompt: string, opts: TurnOptions = {}): Promise<TurnOutcome> {
    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const gen = this.stopGen.get(sessionId) ?? 0;
    this.pending.set(sessionId, (this.pending.get(sessionId) ?? 0) + 1);
    const next = prev.catch(() => {}).then(async () => {
      // A queued owner message is fixed from here: it was edited, or taken back.
      const q = opts.queuedMessage;
      let turnOpts = opts;
      if (q) {
        this.queuedMessages.delete(q.eventId);
        if (q.removed) return this.skipTurn(sessionId, { ...opts, quiet: true });
        if (this.shuttingDown) return this.skipTurn(sessionId, turnOpts, q.prompt(q.text));
        if (q.edited && q.resolveEdited) {
          try {
            const resolved = await q.resolveEdited(q.text);
            prompt = resolved.prompt;
            turnOpts = { ...opts, images: resolved.images };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            prompt = q.prompt(q.text) + `\n\n[Note: could not update tagged references for this edited message (${msg}).]`;
          }
        } else {
          prompt = q.prompt(q.text);
        }
      }
      if (this.shuttingDown) return this.skipTurn(sessionId, turnOpts, prompt);
      const sess = this.store.session(sessionId);
      if (sess && this.store.thread(sess.threadId)?.archived) return this.skipTurn(sessionId, turnOpts);
      if ((this.stopGen.get(sessionId) ?? 0) !== gen || opts.signal?.aborted) return this.skipTurn(sessionId, turnOpts);
      return this.runTurn(sessionId, prompt, turnOpts);
    });
    this.queues.set(sessionId, next);
    void next.finally(() => {
      if (this.queues.get(sessionId) === next) this.queues.delete(sessionId);
    });
    return next;
  }

  private buildMcp(crew: LoadedCrew, agent: LoadedAgent, session: SessionRow, canDelegate: boolean): Record<string, McpServerSpec> {
    const subagents = canDelegate
      ? Object.values(crew.agents)
          .filter((a) => !a.isLead && !this.benchedIn(session.threadId).includes(a.name))
          .map((a) => ({ tool: subagentToolName(a.name), name: a.name, label: a.label, description: a.description }))
      : [];
    const create = this.running.get(session.id)?.create ?? this.createFor(crew, agent, session);
    const servers: Record<string, McpServerSpec> = {
      crew: {
        command: process.execPath,
        args: [paths.bridge],
        env: {
          ...nodeChildEnv,
          CREW_URL: `http://127.0.0.1:${port}`,
          CREW_SESSION_ID: session.id,
          CREW_THREAD_ID: session.threadId,
          CREW_AGENT: agent.name,
          CREW_CAN_CODE: agent.permissions === 'code' ? '1' : '0',
          CREW_HAS_THEME: crew.config.code?.theme ? '1' : '0',
          CREW_HAS_MEDIA: create.hasMedia ? '1' : '0',
          CREW_HAS_VIDEO: create.hasVideo ? '1' : '0',
          CREW_HAS_DESIGNS: this.designsFor(crew, agent, session) ? '1' : '0',
          CREW_DESIGN_GUIDE: designGuide(this.designKit().kit),
          CREW_TOOL_FILES: JSON.stringify(agent.tools.map((t) => t.file)),
          CREW_SUBAGENTS: JSON.stringify(subagents),
        },
        // Kept off command lines and config files. The agent's tools/*.ts run in the bridge and get
        // the environment values they name in `env`, and nothing else from the conductor's.
        secretEnv: { ...toolEnv(agent), CREW_BRIDGE_TOKEN: this.bridgeToken(session.id) },
        toolTimeoutSec: 60 * 60,
        approve: 'all',
      },
    };
    for (const [name, c] of Object.entries(agent.connections)) {
      const env: Record<string, string> = {};
      const secretEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(c.env ?? {})) {
        if (typeof v === 'string') env[k] = v;
        else if (process.env[v.fromEnv]) secretEnv[k] = process.env[v.fromEnv]!;
      }
      // Codex and Grok sessions run with their own HOME; MCP servers like the Shopify CLI need the real one.
      env.HOME = REAL_HOME;
      // Where a connection may keep images for this thread (the browser's screenshot keep: true).
      // They sit with the owner's attachments, so every agent's attachments/ folder gets them.
      env.CREW_IMAGES_DIR = join(paths.attachments, session.threadId);
      // Keeps each session's browser tabs to itself (guard.ts suffixes the browser session names).
      env.CREW_BROWSER_SCOPE = session.id;
      // Lets a connection keep state across this session's turns and conductor restarts
      // (DataForSEO's spend), in a folder of its own under CREW_HOME.
      env.CREW_SESSION_ID = session.id;
      env.CREW_STATE_DIR = join(paths.home, 'connections', name);
      servers[name] = {
        command: c.command,
        args: c.args ?? [],
        env,
        secretEnv,
        toolTimeoutSec: c.toolTimeoutSec ?? 120,
        approve: 'read-only',
        allowTools: c.tools.allow,
      };
      if (c.lazy) {
        // Two small tools instead of every schema; the proxy starts the real server itself (lazy-mcp.ts).
        const reference = typeof c.lazy === 'object' ? c.lazy : { reference: [], note: '' };
        const spec: LazySpec = { name, command: c.command, args: c.args ?? [], allow: c.tools.allow, ...reference, timeoutSec: c.toolTimeoutSec ?? 120 };
        servers[name] = {
          ...servers[name]!,
          command: process.execPath,
          args: [paths.lazyConnection],
          env: { ...env, ...nodeChildEnv, CREW_LAZY: JSON.stringify(spec) },
          allowTools: [`${name}_find`, `${name}_call`],
        };
      }
      // The agent's own tools/*.ts run in the crew bridge and may call the same
      // service (studio_generate next to the Studio connection): same secrets.
      if (agent.tools.length) Object.assign(servers.crew!.secretEnv, secretEnv);
    }
    return servers;
  }

  /** Specialists the owner switched off for this thread. */
  private benchedIn(threadId: string): string[] {
    return this.store.thread(threadId)?.benched ?? [];
  }

  /**
   * A queued turn that never runs: stopped by the owner, or Crew is shutting
   * down. In the second case an owner message is saved and replayed on Resume.
   */
  private skipTurn(sessionId: string, opts: TurnOptions, savePrompt?: string): TurnOutcome {
    const left = Math.max(0, (this.pending.get(sessionId) ?? 1) - 1);
    this.pending.set(sessionId, left);
    const turnId = opts.turnId ?? newId('u');
    const session = this.store.session(sessionId);
    if (session && savePrompt !== undefined && !opts.callerSessionId && !opts.resumed) {
      const now = Date.now();
      this.store.insertTurn({
        id: turnId, sessionId, threadId: session.threadId, prompt: savePrompt, status: 'interrupted',
        callerSessionId: null, result: null, error: NOT_STARTED, startedAt: now, endedAt: now, usage: null,
      });
      return { turnId, status: 'interrupted', text: '', error: NOT_STARTED };
    }
    if (session && savePrompt === undefined && !opts.quiet) {
      this.emit(session, opts.turnId ?? null, { type: 'status', text: 'A queued message was dropped because the work was stopped.' });
    }
    if (session && !this.running.has(sessionId) && left === 0 && !this.shuttingDown) {
      const s = this.setSession(sessionId, { status: 'idle' });
      this.refreshThread(s.threadId);
    }
    return { turnId, status: 'cancelled', text: '', error: 'Stopped before it started' };
  }

  private async runTurn(sessionId: string, prompt: string, opts: TurnOptions): Promise<TurnOutcome> {
    this.pending.set(sessionId, Math.max(0, (this.pending.get(sessionId) ?? 1) - 1));
    let session = this.store.session(sessionId)!;
    const turnId = opts.turnId ?? newId('u');
    const startedAt = Date.now();
    this.store.insertTurn({
      id: turnId,
      sessionId,
      threadId: session.threadId,
      prompt,
      status: 'running',
      callerSessionId: opts.callerSessionId ?? null,
      result: null,
      error: null,
      startedAt,
      endedAt: null,
      usage: null,
    });

    const controller = new AbortController();
    let resolveDone!: (o: TurnOutcome) => void;
    const done = new Promise<TurnOutcome>((r) => (resolveDone = r));
    this.running.set(sessionId, { turnId, controller, done, steer: null });

    session = this.setSession(sessionId, { status: 'running' });
    this.refreshThread(session.threadId);
    const callerRole = opts.callerSessionId ? this.store.session(opts.callerSessionId)?.role : undefined;
    this.emit(session, turnId, { type: 'turn_started', prompt, resumed: Boolean(opts.resumed), callerRole });

    // A turn on a specialist that was not started by the lead (the owner
    // stepped in, answered a question or resumed) still shows up as a card
    // in the caller's chat.
    const parent = session.parentSessionId ? this.store.session(session.parentSessionId) : undefined;
    const showCardInParent = parent && !opts.callerSessionId;
    if (showCardInParent) {
      this.emit(parent, this.running.get(parent.id)?.turnId ?? null, {
        type: 'subagent_started',
        childSessionId: session.id,
        childTurnId: turnId,
        role: session.role,
        engine: session.engine,
        model: session.model,
        brief: opts.resumed ? 'Resuming after a restart' : `Owner: ${prompt.replace(/^Message from the owner[^\n]*\n\n/, '')}`,
      });
    }

    const onCallerGone = () => controller.abort('stop' satisfies AbortReason);
    opts.signal?.addEventListener('abort', onCallerGone, { once: true });

    let outcome: TurnOutcome;
    let usage: Usage | undefined;
    let timer: NodeJS.Timeout | undefined;
    // Drops a draft the app still shows when the turn ends without its message (set once the engine runs).
    let endTurnDraft = () => {};
    try {
      const crew = await loadCrew();
      this.running.get(sessionId)!.crew = crew;
      const agent = crew.agents[session.role];
      if (!agent) throw new Error(`Agent "${session.role}" is no longer on the team`);
      const limits = crew.limits;
      const minutes = session.depth === 0 ? limits.threadTurnTimeoutMinutes : limits.turnTimeoutMinutes;
      timer = setTimeout(() => controller.abort('timeout' satisfies AbortReason), minutes * 60_000);

      // Only the lead, in the thread it owns, calls specialists.
      const canDelegate = agent.isLead && session.depth === 0;
      if (agent.permissions === 'code') {
        const title = this.store.thread(session.threadId)?.title ?? '';
        const fresh = !existsSync(join(session.workdir, 'repo', '.git'));
        if (fresh) this.emit(session, turnId, { type: 'status', text: `Getting a fresh copy of ${crew.config.code?.repo ?? 'the code repo'}…` });
        await ensureCheckout(codeSettings(crew.config.code), session.workdir, session.id, title);
      }
      const create = this.createFor(crew, agent, session, true);
      this.running.get(sessionId)!.create = create;
      translateAgent({
        crew,
        agent,
        engine: session.engine,
        workdir: session.workdir,
        canDelegate,
        benched: this.benchedIn(session.threadId),
        hasMedia: create.hasMedia,
        hasVideo: create.hasVideo,
        hasDesigns: this.designsFor(crew, agent, session, true),
      });
      this.syncFiles(session.threadId, session.workdir);

      const adapter = engines[session.engine];
      // The message being written, for the app: the whole text so far, at most every 50 ms.
      // The first piece goes out at once, so the answer starts showing as soon as it can.
      let draft = '';
      let draftSent = '';
      let draftTimer: NodeJS.Timeout | null = null;
      const sendDraft = (text: string, delta: string, reset: boolean) => {
        this.broadcast({ kind: 'draft', threadId: session.threadId, sessionId, text });
        this.broadcast({ kind: 'draft_delta', threadId: session.threadId, sessionId, delta, ...(reset ? { reset: true } : {}) });
      };
      const flushDraft = () => {
        draftTimer = null;
        if (draft === draftSent) return;
        const reset = !draftSent;
        const delta = reset ? draft : draft.slice(draftSent.length);
        draftSent = draft;
        sendDraft(draft, delta, reset);
      };
      /** The draft is done with. Tells the app to drop it when `drop`: no message replaces it. */
      const endDraft = (drop: boolean) => {
        if (draftTimer) clearTimeout(draftTimer);
        if (drop && draftSent) sendDraft('', '', true);
        draftTimer = null;
        draft = draftSent = '';
      };
      endTurnDraft = () => endDraft(true);
      const onEvent = (e: EngineEvent) => {
        switch (e.kind) {
          case 'text_delta':
            if (e.restart && draft) {
              // Start over; the app replaces its draft with the next piece, or drops it now if none comes.
              draft = '';
              if (draftTimer) clearTimeout(draftTimer);
              draftTimer = null;
              if (draftSent) sendDraft('', '', true);
              draftSent = '';
            }
            draft += e.text;
            // Nothing to show yet, or it may still become the quiet answer.
            if (!draftSent && (!draft.trim() || QUIET.startsWith(draft.trim()))) break;
            if (!draftSent) flushDraft();
            else draftTimer ??= setTimeout(flushDraft, 50);
            break;
          case 'session':
            session = this.setSession(sessionId, { engineSessionId: e.engineSessionId, engineSessionStarted: true });
            break;
          case 'text':
            // People talking to each other: the agent chose to stay quiet.
            if (e.text.trim() === QUIET) {
              endDraft(true);
              break;
            }
            // The message event replaces the draft in the app.
            endDraft(false);
            this.emit(session, turnId, { type: 'message', role: 'assistant', text: e.text, from: session.role });
            break;
          case 'thinking':
            this.emit(session, turnId, { type: 'thinking', text: e.text });
            break;
          case 'tool_call':
            this.emit(session, turnId, { type: 'tool_call', callId: e.callId, name: e.name, input: e.input });
            break;
          case 'tool_result':
            this.emit(session, turnId, { type: 'tool_result', callId: e.callId, output: e.output, isError: e.isError });
            break;
        }
      };
      const base = {
        workdir: session.workdir,
        runDir: join(paths.run, session.id),
        model: session.model,
        reasoning: session.reasoning == null ? agent.reasoning : session.reasoning || undefined,
        permissions: agent.permissions,
        mcpServers: this.buildMcp(crew, agent, session, canDelegate),
        denyPaths: denyPaths(),
        // Off by default for an agent that can read store or customer data, so it cannot send that data out.
        webAccess: agent.webAccess,
        signal: controller.signal,
        onEvent,
        onSpawn: (pid: number) => this.store.setTurnPid(turnId, pid),
        onSteer: (steer: Steer | null) => {
          const r = this.running.get(sessionId);
          if (r?.turnId === turnId) r.steer = steer;
        },
        images: (opts.images ?? []).map((f) => join(session.workdir, 'attachments', f)),
      };

      const canResume = session.engineSessionStarted && session.engineSessionId;
      let result = await adapter.run({
        ...base,
        prompt,
        resumeId: canResume ? session.engineSessionId : null,
        newSessionId: canResume ? undefined : (session.engineSessionId ?? undefined),
      });

      usage = result.usage;
      if (!result.ok && result.resumeFailed && !controller.signal.aborted) {
        // The CLI lost the conversation (for example it was killed before saving). Start fresh.
        this.emit(session, turnId, { type: 'status', text: 'Could not restore the earlier conversation; starting a fresh session.' });
        const freshId = session.engine === 'codex' || session.engine === 'antigravity' ? null : randomUUID();
        session = this.setSession(sessionId, { engineSessionId: freshId, engineSessionStarted: false });
        result = await adapter.run({
          ...base,
          prompt: `(Your earlier conversation in this thread could not be restored.)\n\n${prompt}`,
          resumeId: null,
          newSessionId: freshId ?? undefined,
        });
        usage = addUsage(usage, result.usage);
      }

      if (result.ok) {
        outcome = { turnId, status: 'done', text: result.finalText };
      } else {
        const reason = controller.signal.reason as AbortReason | undefined;
        if (controller.signal.aborted && reason === 'shutdown') outcome = { turnId, status: 'interrupted', text: result.finalText, error: 'Crew was shut down' };
        else if (controller.signal.aborted && reason === 'stop') outcome = { turnId, status: 'cancelled', text: result.finalText, error: 'Stopped' };
        else if (controller.signal.aborted && reason === 'timeout') outcome = { turnId, status: 'error', text: result.finalText, error: `Timed out after ${minutes} minutes` };
        else outcome = { turnId, status: 'error', text: result.finalText, error: result.error ?? 'Unknown error' };
      }
    } catch (err) {
      outcome = { turnId, status: 'error', text: '', error: (err as Error).message };
    } finally {
      clearTimeout(timer);
      endTurnDraft();
      opts.signal?.removeEventListener('abort', onCallerGone);
    }

    // Antigravity and Codex report only tokens: price them at the model's list price.
    if (LIST_PRICED_ENGINES.has(session.engine)) usage = priceUsage(session.model, usage);
    void loadPrices();
    this.store.finishTurn(turnId, outcome.status, outcome.text || null, outcome.error ?? null, usage);
    this.running.delete(sessionId);
    const queued = (this.pending.get(sessionId) ?? 0) > 0;
    const sessionStatus =
      outcome.status === 'interrupted' ? 'interrupted' : outcome.status === 'error' ? 'error' : queued ? 'queued' : 'idle';
    session = this.setSession(sessionId, { status: sessionStatus });
    this.emit(session, turnId, { type: 'turn_done', status: outcome.status, durationMs: Date.now() - startedAt, error: outcome.error, usage });

    if (showCardInParent) {
      this.emit(parent, this.running.get(parent.id)?.turnId ?? null, {
        type: 'subagent_done',
        childSessionId: session.id,
        childTurnId: turnId,
        role: session.role,
        status: outcome.status,
        result: outcome.text || outcome.error || '',
        durationMs: Date.now() - startedAt,
      });
    }

    // The GM asked this specialist for work, the specialist asked the owner, and
    // the owner has now answered: hand the specialist's new reply to the GM.
    if (opts.notifyParent && outcome.status === 'done' && parent && !this.shuttingDown) {
      void this.enqueueTurn(
        parent.id,
        `Update from ${session.role}: the owner answered their question, and they replied:\n\n${outcome.text}\n\n` +
          'Take this into account and continue the task.',
      );
    }

    if (outcome.status === 'error' && session.depth === 0) {
      this.addInbox(session, 'error', 'A turn failed', outcome.error ?? 'Unknown error');
    }
    if (outcome.status === 'interrupted' && session.depth === 0) {
      const title = this.store.thread(session.threadId)?.title ?? '';
      this.addInbox(session, 'interrupted', `Interrupted: ${title}`, 'Crew stopped while this thread was working. Resume to continue where it left off.');
    }
    this.refreshThread(session.threadId);
    resolveDone(outcome);
    return outcome;
  }

  /** An attached image, video or PDF on disk (for streaming without buffering up to 100 MB in RAM). */
  attachmentPath(threadId: string, file: string): { mime: string; path: string; size: number } | undefined {
    if (!/^[\w-]+$/.test(threadId) || !/^[\w.-]+$/.test(file) || file.startsWith('.')) return undefined;
    const p = join(paths.attachments, threadId, file);
    let size: number;
    try {
      const st = statSync(p);
      if (!st.isFile()) return undefined;
      size = st.size;
    } catch {
      return undefined;
    }
    const ext = file.split('.').pop()?.toLowerCase() ?? '';
    const mime =
      Object.entries(ATTACHMENT_TYPES).find(([, e]) => e === ext)?.[0] ??
      (ext === 'jpeg' ? 'image/jpeg' : ext === 'm4v' ? 'video/mp4' : 'application/octet-stream');
    return { mime, path: p, size };
  }

  /** An attached image, video or PDF for the app, or undefined. */
  attachmentFile(threadId: string, file: string): { mime: string; data: Buffer } | undefined {
    const info = this.attachmentPath(threadId, file);
    if (!info) return undefined;
    return { mime: info.mime, data: readFileSync(info.path) };
  }

  /** An attachment's size, without reading it (undefined: no such file). */
  attachmentSize(threadId: string, file: string): number | undefined {
    if (!/^[\w-]+$/.test(threadId) || !/^[\w.-]+$/.test(file) || file.startsWith('.')) return undefined;
    try {
      const st = statSync(join(paths.attachments, threadId, file));
      return st.isFile() ? st.size : undefined;
    } catch {
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Tools served through the MCP bridge

  async handleTool(sessionId: string, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const session = this.store.session(sessionId);
    if (!session) throw new Error('Unknown session');
    // Create only works inside a running turn: a call that arrives after the turn ended (or was
    // stopped) must not start anything, least of all something that costs money.
    if (CREATE_TOOLS.has(tool) && !this.running.has(sessionId)) throw new Error(`${tool} can only run during a turn.`);
    // The team this turn started with, not a newer one that arrived meanwhile.
    const crew = this.running.get(sessionId)?.crew ?? (await loadCrew());
    const agent = crew.agents[session.role];
    if (!agent) throw new Error(`Agent "${session.role}" no longer exists`);

    // The bridge asks before it runs one of the agent's own tools/*.ts.
    if (tool === 'approve') {
      const name = String(args.tool ?? '');
      const def = agent.tools.find((t) => t.name === name);
      if (!def) throw new Error(`Unknown tool ${name}`);
      await this.requireApproval(session, agent, name, (args.input ?? {}) as Record<string, unknown>, def.approval, signal, def);
      return 'approved';
    }

    // Create asks for its own approvals: after its inputs are checked, and the owner's OK for what spends money.
    // (A team's own tool or specialist of that name wins: then the call goes on below.)
    if (CREATE_TOOLS.has(tool) && (this.running.get(sessionId)?.create ?? this.createFor(crew, agent, session)).hasMedia) {
      // Stopped either way, nothing more is spent: the bridge's call gone, or the owner's Stop on the turn
      // (which ends the call only once the engine notices).
      const stop = new AbortController();
      const turn = this.running.get(sessionId)?.controller.signal;
      const onStop = () => stop.abort(new Error('The owner stopped this.'));
      const sources = [signal, ...(turn ? [turn] : [])];
      for (const s of sources) {
        if (s.aborted) onStop();
        else s.addEventListener('abort', onStop, { once: true });
      }
      try {
        return await this.createTool(session, agent, tool, args, stop.signal);
      } finally {
        for (const s of sources) s.removeEventListener('abort', onStop);
      }
    }

    await this.requireApproval(session, agent, tool, args, undefined, signal);

    if (agent.isLead && session.depth === 0) {
      const sub = Object.values(crew.agents).find((a) => !a.isLead && subagentToolName(a.name) === tool);
      if (sub && this.benchedIn(session.threadId).includes(sub.name)) {
        throw new Error(`The owner switched the ${sub.label} off for this thread. Do this part yourself or with the specialists you have.`);
      }
      if (sub) return this.callSubagent(crew, session, sub, String(args.message ?? ''), signal);
    }

    switch (tool) {
      case 'ask_owner':
        return this.askOwner(session, args);
      case 'show_preview':
        return this.showPreview(session, agent, args);
      case 'save_artifact':
        return this.saveArtifact(session, agent, args);
      case 'read_artifact':
        return this.readArtifact(session, String(args.id ?? ''));
      case 'list_docs':
        return this.listDocs(session);
      case 'list_designs':
      case 'create_design':
      case 'get_design':
      case 'put_design_frames':
      case 'delete_design_frames':
      case 'render_design':
        if (!this.designsFor(crew, agent, session)) throw new Error(`Unknown tool ${tool}`);
        return this.designTool(session, agent, tool, args, signal);
      case 'theme_preview':
      case 'code_review':
      case 'open_pull_request':
      case 'close_pull_request':
        if (agent.permissions !== 'code') throw new Error(`${tool} is only for agents with permissions 'code'.`);
        return this.codeTool(crew, session, tool, args, signal);
      default:
        throw new Error(`Unknown tool ${tool}`);
    }
  }

  private async codeReview(
    session: SessionRow,
    settings: CodeSettings,
    turnId: string | null,
    args: Record<string, unknown>,
    signal: AbortSignal,
    log: (outcome: string) => void,
  ): Promise<string> {
    // One tree for the diff, the snapshot and the record below: an edit meanwhile is not reviewed and does not count.
    const tree = await stagedTree(session.workdir, session.id, signal);
    const { stat, diff } = await branchDiff(settings, session.workdir, session.id, signal, tree);
    if (!stat) return `There are no changes against ${settings.base} to review.`;
    const max = 150_000;
    // The reviewer works in a snapshot of the branch: no symlinks, hooks or tool settings the agent could have planted.
    const dir = await snapshot(session.workdir, session.id, undefined, signal, { tree, root: paths.reviews });
    // A long diff is cut in the prompt; the whole of it waits beside the snapshot, where the reviewer can read it.
    const realDir = realpathSync(dir);
    const diffFile = `${dir}.diff`;
    if (diff.length > max) writeFileSync(diffFile, diff, { mode: 0o600 });
    const shown = diff.length > max ? `${diff.slice(0, max)}\n… (diff cut at ${max} characters; the whole diff is in ${diffFile})` : diff;
    // The engine's own files (settings, MCP config) stay in run/, which the reviewer cannot read.
    const runDir = join(paths.run, session.id, `review-${Date.now()}`);
    // The reviewer's shell writes here and nowhere else (HOME and TMPDIR): without it the repo's
    // own checks cannot start, as their tools keep config and caches in HOME.
    const scratchDir = `${dir}.home`;
    try {
      const rules = ['AGENTS.md', settings.themePath ? join(settings.themePath, 'AGENTS.md') : '']
        .filter(Boolean)
        .map((f) => join(dir, f))
        .filter((f) => existsSync(f))
        .map((f) => readFileSync(f, 'utf8'))
        .join('\n\n---\n\n');
      const { engine, model, reasoning } = parseModel(settings.reviewer);
      this.emit(session, turnId, { type: 'status', text: `Code review by ${model}…` });
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      const result = await engines[engine].run({
        workdir: dir,
        runDir,
        model,
        reasoning,
        permissions: 'read-only',
        prompt: REVIEW_PROMPT(shown, stat, typeof args.focus === 'string' ? args.focus : undefined, rules.slice(0, 40_000)),
        resumeId: null,
        newSessionId: engine === 'claude-code' ? randomUUID() : undefined,
        mcpServers: {},
        denyPaths: denyPaths(),
        scratchDir,
        webAccess: false,
        signal,
        onEvent: () => {},
      });
      if (!result.ok || !result.finalText.trim()) {
        log(signal.aborted ? 'stopped' : `failed (${(result.error ?? 'no answer').replace(/\s+/g, ' ').slice(0, 500)})`);
        throw new Error(
          `The review failed: ${result.error ?? 'no answer'}. Without a review you cannot open a pull request. ` +
            'Try once more; if it fails again, stop and tell the owner this error word for word.',
        );
      }
      this.reviewed.set(session.id, tree);
      log('done');
      // The reviewer names files in its snapshot, which is gone by now: point them at the developer's checkout.
      // (It may name them by their real path, where the data folder sits behind a symlink.)
      const repo = `${join(session.workdir, 'repo')}/`;
      const text = result.finalText.trim().replaceAll(`${realDir}/`, repo).replaceAll(`${dir}/`, repo);
      return `Review by ${model}:\n\n${text}`;
    } finally {
      // Each on its own: what a check left in the scratch folder (a folder without permissions)
      // must not fail a finished review or keep the rest from being removed.
      for (const p of [scratchDir, dir, runDir, diffFile]) {
        try {
          rmSync(p, { recursive: true, force: true });
        } catch (err) {
          console.warn(`[code_review] could not remove ${p}: ${(err as Error).message}`);
        }
      }
    }
  }

  private async codeTool(crew: LoadedCrew, session: SessionRow, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const settings = codeSettings(crew.config.code);
    const turnId = this.running.get(session.id)?.turnId ?? null;
    if (tool === 'theme_preview') {
      const page = typeof args.path === 'string' ? args.path : undefined;
      const p = await themePreview(settings, session.workdir, session.id, crew.config.shopify?.store, page, signal);
      this.emit(session, turnId, { type: 'status', text: `Theme preview of ${p.branch}: ${p.previewUrl}` });
      return [
        `Pushed ${p.branch} to the development theme ${p.themeId}.`,
        `Preview: ${p.previewUrl}`,
        p.editorUrl ? `Theme editor: ${p.editorUrl}` : '',
        'The links show whichever branch was pushed last; push again right before sharing them. The storefront may ask for its password. ' +
          'Share the preview and the theme editor link together, every time.',
      ].filter(Boolean).join('\n');
    }
    if (tool === 'code_review') {
      // One line per review in the conductor's log: a failing reviewer is otherwise only seen in the thread.
      const started = Date.now();
      let logged = false;
      const log = (outcome: string) => {
        logged = true;
        console.log(`[code_review] ${session.id} ${settings.reviewer}: ${outcome} after ${Math.round((Date.now() - started) / 1000)}s`);
      };
      try {
        return await this.codeReview(session, settings, turnId, args, signal, log);
      } catch (err) {
        if (!logged) log(signal.aborted ? 'stopped' : `failed (${String((err as Error).message).replace(/\s+/g, ' ').slice(0, 500)})`);
        throw err;
      }
    }
    if (tool === 'close_pull_request') {
      const reason = String(args.reason ?? '').trim();
      if (!reason) throw new Error('close_pull_request needs a reason.');
      const pr = await closePullRequest(settings, session.workdir, session.id, reason, signal);
      const text = `Closed pull request #${pr.number}: ${pr.url}` +
        (pr.commentError ? `\nCould not post the closing reason on GitHub: ${pr.commentError}` : '');
      // Its card no longer waits on the owner; the line says so once.
      const card = this.store.openInbox().find((i) => i.kind === 'pull_request' && i.url === pr.url);
      if (card) this.closePullRequestItem(card, 'closed', text);
      else this.emit(session, turnId, { type: 'status', text });
      return `${text}\nThe branch ${pr.branch} stays: open_pull_request opens a new pull request from it.`;
    }
    // open_pull_request
    const title = String(args.title ?? '').trim();
    const body = String(args.body ?? '').trim();
    if (!title || !body) throw new Error('open_pull_request needs a title and a body.');
    const reviewedTree = this.reviewed.get(session.id);
    if (!reviewedTree) {
      throw new Error('No code review in this thread yet: run code_review, fix what it finds, then open the pull request. If code_review fails, tell the owner its error.');
    }
    const pr = await openPullRequest(
      settings,
      session.workdir,
      session.id,
      {
        title,
        body: `${body}\n\n---\nOpened by the ${crew.agents[session.role]?.label ?? session.role} in Crew.`,
        commitMessage: typeof args.commitMessage === 'string' ? args.commitMessage : undefined,
      },
      signal,
      reviewedTree,
    );
    // A new pull request, or one with no open card (closed and reopened, or dismissed), waits on the owner.
    // One open card per pull request, also when two calls race on the same one.
    if (!this.store.openInbox().some((i) => i.kind === 'pull_request' && i.url === pr.url)) {
      // The owner merges: the pull request waits for them in the Inbox.
      this.addInbox(session, 'pull_request', `Pull request #${pr.number}: ${title}`, `${body.split('\n\n')[0]!.slice(0, 600)}\n\n\`${pr.branch}\` · ${pr.stat.split('\n').pop()?.trim() ?? ''}`, { url: pr.url });
    }
    this.emit(session, turnId, { type: 'status', text: `${pr.created ? 'Opened' : 'Updated'} pull request #${pr.number}: ${pr.url}` });
    return `${pr.created ? 'Opened' : 'Updated'} pull request #${pr.number} from ${pr.branch}: ${pr.url}\n\n${pr.stat}`;
  }

  /**
   * Apply the agent's approval policy (agent.ts `approval`, else the tool's own
   * default). 'user-approval' puts an item in the Inbox and waits for the owner.
   */
  private async requireApproval(
    session: SessionRow,
    agent: LoadedAgent,
    toolName: string,
    input: Record<string, unknown>,
    toolDefault: 'user-approval' | undefined,
    signal: AbortSignal,
    tool?: Partial<Pick<LoadedTool, 'approvalTitle' | 'alwaysAsk'>> & { spends?: boolean },
  ): Promise<void> {
    const decision = agent.def.approval?.({ toolName, input, agent: agent.name }) ?? toolDefault ?? (tool?.alwaysAsk ? 'user-approval' : undefined);
    if (!decision) return;
    if (decision === 'deny') throw new Error(`${toolName} is not allowed for the ${agent.label}.`);
    // The owner allowed this agent's tool, or everything ('*'), earlier in the thread.
    // A tool that asks every time is only covered by a grant made for that tool itself, saved
    // under its own key: a plain grant (from before it asked every time) never covers it.
    // A call that spends money is not covered by an earlier "approve everything" either.
    const key = `${agent.name}:${toolName}`;
    if (signal.aborted) throw new Error('The call was cancelled.');
    const alwaysAsk = tool?.alwaysAsk === true;
    const spends = tool?.spends === true;
    if (grantCovers(this.store.allowedTools(session.threadId), key, { alwaysAsk, spends })) return;

    const turnId = this.running.get(session.id)?.turnId ?? null;
    let shown = JSON.stringify(input, null, 2);
    // A tool that asks every time changes things outside Crew: the owner sees every character
    // they approve, and a change too big to show is refused instead of cut off.
    if (alwaysAsk && shown.length > MAX_ALWAYS_ASK_SHOWN) {
      throw new Error(
        `${toolName} input is ${shown.length} characters, more than the ${MAX_ALWAYS_ASK_SHOWN} the owner can review in one approval. Split it into smaller changes.`,
      );
    }
    if (!alwaysAsk && shown.length > 3000) shown = `${shown.slice(0, 2999)}…\n(cut off: 3000 of ${shown.length} characters shown)`;
    let title = `${agent.label} wants to run ${toolName}`;
    try {
      const custom = tool?.approvalTitle?.(input)?.replace(/\s+/g, ' ').trim();
      if (custom) title = `${agent.label}: ${custom.length > 200 ? custom.slice(0, 199) + '…' : custom}`;
    } catch {
      // A broken title must not block the approval; the default stays.
    }
    const item = this.addInbox(
      session,
      'approval',
      title,
      `${agent.label} wants to run \`${toolName}\`${alwaysAsk ? ' (asks every time)' : ''} with:\n\n\`\`\`json\n${shown}\n\`\`\`\n\nApprove or deny.`,
      alwaysAsk ? { askEveryTime: true } : {},
    );
    this.emit(session, turnId, { type: 'approval', inboxId: item.id, toolName, input });
    this.refreshThread(session.threadId);

    const approved = await new Promise<boolean>((resolve) => {
      const settle = (ok: boolean) => {
        this.approvals.delete(item.id);
        resolve(ok);
      };
      this.approvals.set(item.id, { settle, threadId: session.threadId, key, alwaysAsk, spends });
      if (signal.aborted) settle(false);
      else signal.addEventListener('abort', () => settle(false), { once: true });
    });
    if (this.store.inboxItem(item.id)?.status === 'open') this.resolveInbox(item.id);
    this.emit(session, turnId, { type: 'approval_done', inboxId: item.id, toolName, approved, ...(!approved && signal.aborted ? { stopped: true } : {}) });
    this.refreshThread(session.threadId);
    if (!approved) {
      throw new Error(`The owner denied ${toolName}. Do not try again another way; carry on without it or explain what is blocked.`);
    }
  }

  /**
   * The owner's decision on an approval item. `always`: 'tool' also allows this
   * agent's tool for the rest of the thread, 'all' allows every tool in it; both
   * approve the matching calls already waiting. A tool that asks every time can
   * only be allowed on its own ('tool'): 'all' never covers it.
   */
  decideApproval(inboxId: string, approved: boolean, always?: 'tool' | 'all', by: string | null = null): InboxItem {
    const item = this.store.inboxItem(inboxId);
    if (!item || item.kind !== 'approval') throw new Error('No such approval');
    const waiter = this.approvals.get(inboxId);
    if (!waiter) {
      if (item.status === 'open') this.resolveInbox(inboxId);
      throw new Error('This approval is no longer waiting: the turn that asked for it has ended.');
    }
    if (approved && always === 'all' && waiter.alwaysAsk) {
      throw new Error('This tool asks every time: allow it on its own, not with approve all.');
    }
    // Save the grant first: if that fails, nothing has been released yet.
    if (approved && always) for (const grant of grantsFor(always, waiter)) this.store.allowTool(waiter.threadId, grant);
    this.joinThread(waiter.threadId, [by]);
    waiter.settle(approved);
    const resolved = this.resolveInbox(inboxId) ?? item;
    if (approved && always) {
      for (const [id, other] of [...this.approvals]) {
        // A grant covers only calls of the same kind: a plain tool grant never releases an ask-every-time
        // call, and approve everything never releases another tool's call that spends money.
        if (other.threadId !== waiter.threadId || !grantReleases(always, waiter, other)) continue;
        if (!this.approvals.has(id)) continue; // settled meanwhile
        other.settle(true);
        this.resolveInbox(id);
      }
    }
    return resolved;
  }

  private async callSubagent(crew: LoadedCrew, caller: SessionRow, sub: LoadedAgent, brief: string, signal: AbortSignal): Promise<string> {
    if (caller.depth > 0) throw new Error('Specialists do not delegate. Do the work yourself or report what is missing.');
    if (!brief.trim()) throw new Error('The brief is empty.');
    // The specialist's turn loads the team as it is now: it may have been removed since this turn started.
    if (!(await loadCrew()).agents[sub.name]) throw new Error(`${sub.label} was removed from the team by an update. Do this part yourself or with the specialists you have.`);

    // Reuse this caller's earlier session with the specialist, unless it is busy.
    const existing = this.store
      .sessionsOfThread(caller.threadId)
      .filter((s) => s.role === sub.name && s.parentSessionId === caller.id && !this.running.has(s.id))
      .at(-1);
    const child = existing ?? this.createSession(crew, caller.threadId, sub.name, caller);
    const wasInterrupted = existing?.status === 'interrupted';

    const callerLabel = crew.agents[caller.role]?.label ?? caller.role;
    const prompt =
      (wasInterrupted ? '(Your previous work in this thread was interrupted by a restart; you keep what you did so far.)\n\n' : '') +
      `Brief from ${callerLabel}:\n\n${brief}\n\n` +
      `Your final message is returned to ${callerLabel} as your answer.`;

    const childTurnId = newId('u');
    const callerTurnId = this.running.get(caller.id)?.turnId ?? null;
    this.emit(caller, callerTurnId, {
      type: 'subagent_started',
      childSessionId: child.id,
      childTurnId,
      role: sub.name,
      engine: child.engine,
      model: child.model,
      brief,
    });

    const started = Date.now();
    const outcome = await this.enqueueTurn(child.id, prompt, { turnId: childTurnId, callerSessionId: caller.id, signal });
    // Images the specialist kept (attachments/shot-…) are needed by the caller in this same turn.
    this.syncFiles(caller.threadId, caller.workdir);

    this.emit(caller, callerTurnId, {
      type: 'subagent_done',
      childSessionId: child.id,
      childTurnId,
      role: sub.name,
      status: outcome.status,
      result: outcome.text || outcome.error || '',
      durationMs: Date.now() - started,
    });

    if (outcome.status === 'done') return outcome.text || `(${sub.label} finished without a written answer.)`;
    return `${sub.label} did not finish (${outcome.status}: ${outcome.error ?? 'no details'}).` + (outcome.text ? `\n\nPartial answer:\n${outcome.text}` : '');
  }

  private askOwner(session: SessionRow, args: Record<string, unknown>): string {
    const question = String(args.question ?? '').trim();
    if (!question) throw new Error('Write the question.');
    const { options, recommended, multiSelect } = questionOptions(args);
    const problem = questionProblem(question, Boolean(options));
    if (problem) throw new Error(`Not asked: ${problem}`);
    const next = session.depth === 0
      ? 'End your turn now and write nothing else: no summary, no restating the question. Their answer arrives as a new message.'
      : 'End your turn now with one line for whoever asked you for work: what you asked the owner. Their answer arrives as a new message.';
    // Models sometimes call ask_owner twice in a row with the same question:
    // the owner would get two identical cards. The open one stands; asked again
    // with other choices, the new card replaces it.
    const asked = { options, recommended, multiSelect };
    const open = this.store.openInboxOfThread(session.threadId, ['needs_you'])
      .filter((i) => i.sessionId === session.id && i.body.trim() === question);
    const keep = open.find((i) => sameChoices(i, asked));
    for (const i of open) if (i !== keep) this.resolveInbox(i.id);
    if (keep) return `You already asked this and the card is still open. ${next}`;
    const item = this.addInbox(session, 'needs_you', question.split('\n')[0]!.slice(0, 140), question, { options, recommended, multiSelect });
    this.emit(session, this.running.get(session.id)?.turnId ?? null, {
      type: 'needs_you',
      question,
      inboxId: item.id,
      ...(options ? { options, recommended, multiSelect } : {}),
    });
    this.refreshThread(session.threadId);
    // The owner sees the question as a card; repeating it in chat only adds noise.
    // A specialist's last message goes to whoever asked it for work, so that one
    // still says it is waiting.
    return session.depth === 0
      ? `Your question is on the owner's screen as a card. ${next}`
      : `Your question is waiting for the owner in the thread. ${next}`;
  }

  private showPreview(session: SessionRow, agent: LoadedAgent, args: Record<string, unknown>): string {
    let title = typeof args.title === 'string' ? args.title.trim() : '';
    let content = typeof args.content === 'string' ? args.content : '';
    let format = docFormat(args.format);
    let artifactId = typeof args.artifactId === 'string' ? args.artifactId.trim() : '';
    // An old concepts doc, read as Markdown: share links keep leaving its text out.
    let fromConcepts = false;
    if (artifactId) {
      const a = this.store.artifact(artifactId);
      if (!a || a.threadId !== session.threadId) throw new Error(`No artifact ${artifactId} in this thread.`);
      content = a.content;
      format = a.format;
      fromConcepts = a.fromConcepts === true;
      title ||= a.title;
    }
    if (!content.trim()) throw new Error('Pass an artifactId, or content to show.');
    title ||= 'Preview';
    // Only an html page can sit in the thread; Markdown and concepts keep the card and the panel.
    const inline = args.display === 'inline' && format === 'html';

    // Everything the owner is shown is a doc (Docs tab): content written inline becomes one too.
    const now = Date.now();
    if (!artifactId) {
      artifactId = newId('a');
      this.store.insertArtifact({ id: artifactId, threadId: session.threadId, sessionId: session.id, agent: agent.name, title, format, content, createdAt: now });
    }
    this.store.markShown(artifactId, now);
    const previewId = newId('p');
    this.emit(session, this.running.get(session.id)?.turnId ?? null, { type: 'preview', previewId, title, format, content, artifactId, ...(fromConcepts ? { fromConcepts } : {}), ...(inline ? { inline: true } : {}) });
    this.broadcastDoc(artifactId);
    // Only the thread owner's previews go to the Inbox; specialists' drafts usually feed into it.
    // Drafts go to Docs, not the Inbox: the Inbox is only for what blocks an agent.
    this.refreshThread(session.threadId);
    return `Shown to the owner ${inline ? 'in the thread' : 'in the preview panel'} as "${title}" (artifact ${artifactId}). list_docs lists the docs in this thread.`;
  }

  private saveArtifact(session: SessionRow, agent: LoadedAgent, args: Record<string, unknown>): string {
    const title = String(args.title ?? '').trim();
    const format = docFormat(args.format);
    const content = String(args.content ?? '');
    if (!title || !content.trim()) throw new Error('An artifact needs a title and content.');
    if (content.length > 200_000) throw new Error('Artifacts are capped at 200,000 characters. Split the work or shorten it.');
    const id = newId('a');
    this.store.insertArtifact({
      id,
      threadId: session.threadId,
      sessionId: session.id,
      agent: agent.name,
      title,
      format,
      content,
      createdAt: Date.now(),
    });
    this.emit(session, this.running.get(session.id)?.turnId ?? null, { type: 'status', text: `Saved artifact ${id}: ${title}` });
    return `Saved as artifact ${id} ("${title}", ${content.length} characters). Return this id with a short summary; do not paste the content.`;
  }

  private readArtifact(session: SessionRow, id: string): string {
    const a = this.store.artifact(id.trim());
    if (!a || a.threadId !== session.threadId) throw new Error(`No artifact ${id} in this thread.`);
    const status = a.status === 'approved' ? ', APPROVED by the owner: this is the version that counts' : '';
    return `# ${a.title}\n\n(artifact ${a.id} by ${a.agent}, ${a.format}${status})\n\n${a.content}`;
  }

  /** For agents: the docs the owner was shown in this thread, newest first, with their status. */
  private listDocs(session: SessionRow): string {
    const docs = this.store.docs(session.threadId);
    if (!docs.length) return 'No docs have been shown to the owner in this thread yet.';
    return docs.map((d) => `- ${d.id}: "${d.title}" by ${d.agent || 'unknown'}, ${d.status === 'approved' ? 'APPROVED' : 'draft'}${d.archivedAt ? ', archived' : ''}`).join('\n');
  }

  // -------------------------------------------------------------------------
  // Built-in Create for agents (create-tools.ts)

  /**
   * Whether the agent gets Create's tools: the server has an image model, and none of the agent's
   * own tools/*.ts, nor (for a lead that delegates) a specialist's tool it gets, has the same name.
   * The team's name wins. The specialists are the ones the bridge registers: not those benched.
   */
  private createFor(crew: LoadedCrew, agent: LoadedAgent, session: SessionRow, warn = false): { hasMedia: boolean; hasVideo: boolean } {
    const models = this.media.models();
    if (!models.image.length) return { hasMedia: false, hasVideo: false };
    const canDelegate = agent.isLead && session.depth === 0;
    const benched = canDelegate ? this.benchedIn(session.threadId) : [];
    const teamNames = [
      ...agent.tools.map((t) => t.name),
      ...(canDelegate ? Object.values(crew.agents).filter((a) => !a.isLead && !benched.includes(a.name)).map((a) => subagentToolName(a.name)) : []),
    ];
    const clashes = createToolClashes(teamNames);
    if (clashes.length) {
      if (warn) console.warn(`[create] ${agent.name} has its own ${clashes.join(', ')}: Crew's Create tools are off for this agent.`);
      return { hasMedia: false, hasVideo: false };
    }
    return { hasMedia: true, hasVideo: models.video };
  }

  private createTool(session: SessionRow, agent: LoadedAgent, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const thread = this.store.thread(session.threadId);
    return runCreateTool(
      {
        media: this.media,
        references: this.references,
        attachmentSize: (threadId, file) => this.attachmentSize(threadId, file),
        attachmentsRoot: paths.attachments,
        syncAttachments: (threadId, workdir) => this.syncFiles(threadId, workdir),
        boardPinSize: (boardId, file) => (this.store.pinsOf(boardId).some((p) => p.file === file) ? this.attachmentSize(boardId, file) : undefined),
        // Spending waits for the owner (Allow for this thread covers the rest of it), like any tool that costs money.
        approve: (input, spends) =>
          this.requireApproval(session, agent, tool, input, spends ? 'user-approval' : undefined, signal, spends ? { approvalTitle: () => spends.title, spends: true } : undefined),
      },
      {
        threadId: session.threadId,
        workdir: session.workdir,
        ...(thread?.boardId ? { boardId: thread.boardId } : {}),
        canReadDrafts: agent.permissions === 'draft',
        by: thread?.createdBy ?? null,
        sessionId: session.id,
      },
      tool,
      args,
      signal,
    );
  }

  // -------------------------------------------------------------------------
  // Designs for agents (design-tools.ts)

  /**
   * Whether the agent gets Crew's design tools: none of its own tools/*.ts, nor (for a lead that
   * delegates) a specialist's tool, has one of their names. The team's name wins.
   */
  private designsFor(crew: LoadedCrew, agent: LoadedAgent, session: SessionRow, warn = false): boolean {
    const canDelegate = agent.isLead && session.depth === 0;
    const benched = canDelegate ? this.benchedIn(session.threadId) : [];
    const clashes = designToolClashes([
      ...agent.tools.map((t) => t.name),
      ...(canDelegate ? Object.values(crew.agents).filter((a) => !a.isLead && !benched.includes(a.name)).map((a) => subagentToolName(a.name)) : []),
    ]);
    if (clashes.length && warn) console.warn(`[designs] ${agent.name} has its own ${clashes.join(', ')}: Crew's design tools are off for this agent.`);
    return !clashes.length;
  }

  /** `signal`: the agent went away; a render it started stops and its Chrome goes. */
  private designTool(session: SessionRow, agent: LoadedAgent, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const thread = this.store.thread(session.threadId);
    const owner = thread?.createdBy ?? null;
    return runDesignTool(
      {
        designs: this.designs,
        kit: () => this.designKit(),
        canSee: (threadId) => this.canSee(threadId, owner) && !this.isDm(threadId),
        attachmentFile: (threadId, file) => this.attachmentFile(threadId, file),
        saveAttachment: (threadId, name, data) => {
          if (!/^[\w-]+$/.test(threadId) || !/^[\w][\w.-]*$/.test(name)) throw new Error('Bad attachment name');
          const dir = join(paths.attachments, threadId);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          const dest = join(dir, name);
          if (!existsSync(dest)) writeFileSync(dest, data, { mode: 0o600 });
          if (session.workdir) syncAttachments(threadId, session.workdir);
          return `attachments/${name}`;
        },
        // An agent without web access gets no images from the web in its renders either: a link in a
        // frame would otherwise have the conductor fetch it for the agent (and say what was asked).
        render: (jobs, opts) => renderQueued(jobs, { ...opts, signal, web: agent.webAccess, fetchImage: (url, signal, budget) => this.webImages.get(url, { signal, budget, wait: true }) }),
        webAccess: agent.webAccess,
        announce: (design, frames) => {
          this.emit(session, this.running.get(session.id)?.turnId ?? null, { type: 'design', designId: design.id, title: design.title, frames });
        },
      },
      { threadId: session.threadId, workdir: session.workdir, canReadDrafts: agent.permissions === 'draft' },
      tool,
      args,
    );
  }

  /** The owner makes a design from the app: in a thread they can see, or in a new thread of its own. */
  async createDesign(title: unknown, threadId: string | undefined, by: string | null): Promise<DesignSummary> {
    if (threadId) {
      if (!this.store.thread(threadId) || !this.canSee(threadId, by) || this.isDm(threadId)) throw new DesignNotFoundError('No such thread');
      return this.designs.create(title, threadId);
    }
    // Checked before the thread is made, so a bad title leaves no empty thread behind.
    const name = parseDesignTitle(title);
    const crew = await loadCrew();
    const now = Date.now();
    const newThread = newId('t');
    const createdBy = by?.toLowerCase() ?? null;
    const threadTitle = Array.from(name).slice(0, 64).join('').trimEnd();
    this.store.insertThread({ id: newThread, title: threadTitle, status: 'idle', rootSessionId: 'pending', createdAt: now, updatedAt: now, archived: false, benched: [], createdBy });
    const root = this.createSession(crew, newThread, crew.lead, null);
    this.store.db.prepare('UPDATE threads SET root_session_id = ? WHERE id = ?').run(root.id, newThread);
    this.broadcast({ kind: 'thread', thread: this.withMeta(this.store.thread(newThread)!) });
    return this.designs.create(name, newThread);
  }

  /**
   * One frame of a design as a full-size PNG (headless Chrome), for the owner: with its images from
   * the web (the owner is not the one an agent's webAccess restricts; the app shows those images on
   * the artboard too). `signal`: whoever asked went away.
   */
  async designFramePng(designId: string, key: string, signal?: AbortSignal): Promise<Buffer | undefined> {
    const frame = this.designs.frame(designId, key);
    if (!frame) return undefined;
    const loaded = this.designKit();
    const { shots } = await renderQueued([{ frame }], {
      kit: loaded.kit,
      signal,
      web: true,
      fetchImage: (url, signal, budget) => this.webImages.get(url, { signal, budget, wait: true }),
      file: (ref) => {
        const [top, ...rest] = ref.split('/');
        return top === 'assets' ? this.designs.assetFile(designId, rest.join('/')) : loaded.file(rest.join('/'));
      },
    });
    return shots[0];
  }

  /**
   * An image from the web that a design's frames (or the kit) draw, fetched here with the renderer's
   * checks (public address, pinned, really an image, capped): what the app's export puts inside the
   * page, so an export shows what the artboard shows without its window reaching the network.
   * Undefined for a url the design does not name.
   */
  async designOutsideImage(designId: string, url: string, signal?: AbortSignal): Promise<{ mime: string; data: Buffer } | undefined> {
    const summary = this.designs.summary(designId);
    if (!summary) return undefined;
    const kit = this.designKit().kit;
    // The design's frames are read and searched once per change of the design, not once per image asked for.
    const named = this.outsideNames.has(designId, `${summary.updatedAt}|${kit.version}`, url, () => {
      const design = this.designs.get(designId);
      return design ? [...design.frames.flatMap((f) => designOutsideImages(f.html)), ...designOutsideImages(kit.css, 'css')] : [];
    });
    if (!named) return undefined;
    return this.webImages.get(url, { signal });
  }

  // -------------------------------------------------------------------------
  // Docs: what the owner has been shown, and whether they approved it

  private docSummary(a: Omit<ArtifactRow, 'content'>): DocSummary {
    const thread = this.store.thread(a.threadId);
    return {
      id: a.id,
      threadId: a.threadId,
      threadTitle: thread?.title ?? '',
      threadCreatedBy: thread?.createdBy ?? null,
      threadPeople: thread ? this.store.peopleOfThread(a.threadId) : [],
      threadLeft: thread ? this.store.leftOfThread(a.threadId) : [],
      agent: a.agent,
      title: a.title,
      format: a.format,
      status: a.status ?? 'draft',
      createdAt: a.createdAt,
      shownAt: a.shownAt ?? a.createdAt,
      approvedAt: a.approvedAt ?? null,
      archivedAt: a.archivedAt ?? null,
    };
  }

  private broadcastDoc(id: string): void {
    const a = this.store.artifact(id);
    if (a?.shownAt) this.broadcast({ kind: 'doc', doc: this.docSummary(a) });
  }

  /** What the team did and spent per day, for the Settings overview. */
  spend(days: number, tzOffsetMin: number): SpendResponse {
    return this.store.spend(days, tzOffsetMin);
  }

  docs(): DocSummary[] {
    return this.store.docs().map((a) => this.docSummary(a));
  }

  doc(id: string): DocResponse | undefined {
    const a = this.store.artifact(id);
    if (!a?.shownAt) return undefined;
    return { ...this.docSummary(a), content: a.content };
  }

  /**
   * The owner approves a doc (or takes it back to draft). The thread shows it, and agents see it
   * when they read the artifact, so the approved version is the one they build on.
   */
  setDocStatus(id: string, status: DocStatus): DocSummary {
    const before = this.store.artifact(id);
    if (!before?.shownAt) throw new Error('No such doc');
    const now = Date.now();
    // Approving a version settles the drafts made before it: they leave the Docs list (still under
    // Archived). An approved version is the one that counts, so approving one from the archive
    // brings it back. One transaction, and it runs on every approve, so a retry finishes the job.
    // Versions are ordered by when they were made: showing an old one again does not make it newer.
    const { a, archived } = this.store.transaction(() => {
      let a = this.store.setDocStatus(id, status, before.status === 'approved' && status === 'approved' ? (before.approvedAt ?? now) : now)!;
      const archived: string[] = [];
      if (status === 'approved') {
        if (a.archivedAt) a = this.store.setDocArchived(id, null)!;
        for (const old of this.store.docs(a.threadId)) {
          const older = old.createdAt < a.createdAt || (old.createdAt === a.createdAt && (old.shownAt ?? 0) < (a.shownAt ?? 0));
          if (old.id === a.id || old.archivedAt || (old.status ?? 'draft') !== 'draft' || !older) continue;
          this.store.setDocArchived(old.id, now);
          archived.push(old.id);
        }
      }
      return { a, archived };
    });
    for (const old of archived) this.broadcastDoc(old);
    const thread = this.store.thread(a.threadId);
    const root = thread && this.store.session(thread.rootSessionId);
    if (root && before.status !== status) {
      this.emit(root, null, { type: 'status', text: status === 'approved' ? `Owner approved "${a.title}" (artifact ${a.id}).` : `Owner moved "${a.title}" (artifact ${a.id}) back to draft.` });
    }
    const doc = this.docSummary(a);
    this.broadcast({ kind: 'doc', doc });
    this.refreshThread(a.threadId);
    return doc;
  }

  /**
   * The owner archives a doc (or brings it back). Only the Docs list changes; agents can still read it.
   * With `thread`, archiving takes every version in the doc's thread, in one transaction.
   */
  setDocArchived(id: string, archived: boolean, thread = false): DocSummary {
    const before = this.store.artifact(id);
    if (!before?.shownAt) throw new Error('No such doc');
    const now = Date.now();
    const changed = this.store.transaction(() => {
      const ids = archived && thread ? this.store.docs(before.threadId).filter((d) => !d.archivedAt || d.id === id).map((d) => d.id) : [id];
      for (const one of ids) {
        const cur = one === id ? before : this.store.artifact(one);
        this.store.setDocArchived(one, archived ? (cur?.archivedAt ?? now) : null);
      }
      return ids;
    });
    for (const one of changed) if (one !== id) this.broadcastDoc(one);
    const doc = this.docSummary(this.store.artifact(id)!);
    this.broadcast({ kind: 'doc', doc });
    return doc;
  }

  // -------------------------------------------------------------------------
  // Lifecycle

  /** After a restart: anything that was running is now interrupted. */
  recover(): number {
    // Approvals were waiting on turns that no longer exist. Draft items are from builds before
    // the Docs tab, where drafts now live.
    for (const item of this.store.openInbox().filter((i) => i.kind === 'approval' || (i.kind === 'draft' && this.store.docsBackfilled))) {
      this.store.resolveInbox(item.id);
    }
    const turns = this.store.turnsWithStatus('running');
    const threads = new Set<string>();
    for (const t of turns) {
      killOrphan(this.store.turnPid(t.id), t.sessionId);
      this.store.finishTurn(t.id, 'interrupted', null, 'Crew was restarted');
      const session = this.store.session(t.sessionId);
      if (!session) continue;
      // The card for this specialist in the caller's chat must not stay on "Working".
      const cardOwner = t.callerSessionId ?? session.parentSessionId;
      if (cardOwner) {
        this.store.insertEvent({
          type: 'subagent_done',
          childSessionId: session.id,
          childTurnId: t.id,
          role: session.role,
          status: 'interrupted',
          result: 'Crew was restarted',
          durationMs: Date.now() - t.startedAt,
          threadId: t.threadId,
          sessionId: cardOwner,
          turnId: null,
          ts: Date.now(),
        });
      }
      this.store.insertEvent({
        type: 'turn_done',
        status: 'interrupted',
        durationMs: Date.now() - t.startedAt,
        error: 'Crew was restarted',
        threadId: t.threadId,
        sessionId: t.sessionId,
        turnId: t.id,
        ts: Date.now(),
      });
      threads.add(t.threadId);
    }
    // Messages replayed on an earlier resume, before that marked them read: they still show as waiting.
    for (const t of this.store.turnsWithStatus('cancelled').filter((t) => t.error === REPLAYED)) {
      for (const messageId of this.store.messagesOfQueuedTurn(t.sessionId, t.id)) this.store.settleReplayedMessage(messageId);
    }
    for (const s of this.store.sessionsWithStatus('running', 'queued')) {
      this.store.updateSession(s.id, { status: 'interrupted' });
      threads.add(s.threadId);
    }
    for (const threadId of threads) {
      const thread = this.store.thread(threadId);
      if (!thread) continue;
      const root = this.store.session(thread.rootSessionId);
      if (root?.status === 'interrupted' && !this.store.openInboxOfThread(threadId, ['interrupted']).length) {
        this.addInbox(root, 'interrupted', `Interrupted: ${thread.title}`, 'Crew restarted while this thread was working. Resume to continue where it left off.');
      }
      this.refreshThread(threadId);
    }
    return turns.length;
  }

  /** The team folders running turns use (team-sync.ts never deletes them). */
  pinnedTeamRoots(): string[] {
    return [...this.running.values()].flatMap((r) => (r.crew ? [r.crew.root] : []));
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.activityTimer) clearTimeout(this.activityTimer);
    for (const c of this.titleJobs.values()) c.abort();
    const pending = [...this.running.values()];
    for (const r of pending) r.controller.abort('shutdown' satisfies AbortReason);
    const waiting = [...pending.map((r) => r.done), ...this.queues.values()];
    await Promise.race([Promise.allSettled(waiting), new Promise((r) => setTimeout(r, 8000))]);
    // Anything still marked running is picked up by recover() on the next start.
  }
}

function docFormat(v: unknown): DocFormat {
  return v === 'html' ? v : 'markdown';
}

/** The Crew environment values an agent's own tools ask for (ToolDefinition.env), where set. */
function toolEnv(agent: LoadedAgent): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of new Set(agent.tools.flatMap((t) => t.env))) {
    if (name.startsWith('CREW_')) continue;
    const v = process.env[name];
    if (v) out[name] = v;
  }
  return out;
}

/**
 * "@developer" (a specialist's folder name) anywhere in the text, as a word of its own. Not in
 * the quotes a reply starts with (a passage quoted from the chat): those name nobody.
 */
function mentionsSpecialist(text: string): boolean {
  text = text.replace(/^(?:[ \t]*>.*(?:\n|$)|[ \t]*\n)+/, '');
  let names: string[];
  try {
    names = readdirSync(join(TEAM_ROOT, 'agent', 'subagents'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return false;
  }
  return [...text.toLowerCase().matchAll(/(?:^|\s)@([\w-]+)(?=$|[\s.,;:!?)])/g)].some((m) => names.includes(m[1]!));
}

/** About 140 characters of `text` around the first `query`, on one line, with … where it was cut. */
export function matchSnippet(text: string, query: string, width = 140): string {
  // Markdown marks go, but a # inside a line stays ("PR #142").
  const flat = text
    .replace(/[*_`]+/g, '')
    .replace(/^[ \t]*(#{1,6}|>+)[ \t]*/gm, '')
    // Tables: the bars and the |---|---| line under the header.
    .replace(/:?-{3,}:?/g, ' ')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let at = flat.toLowerCase().indexOf(query.toLowerCase());
  // The words themselves have marks (ENV_TOKEN, *nix): find them in the text with its marks kept.
  if (at < 0) {
    const kept = text.replace(/\s+/g, ' ').trim();
    const i = kept.toLowerCase().indexOf(query.toLowerCase());
    if (i >= 0) return cutAround(kept, i, query.length, width);
    at = 0;
  }
  return cutAround(flat, at, query.length, width);
}

/** `width` characters of `flat` around position `at`, with … where it was cut. */
function cutAround(flat: string, at: number, length: number, width: number): string {
  if (flat.length <= width) return flat;
  const start = Math.max(0, Math.min(at - Math.floor((width - length) / 3), flat.length - width));
  const cut = flat.slice(start, start + width);
  return `${start > 0 ? '…' : ''}${cut}${start + width < flat.length ? '…' : ''}`;
}
