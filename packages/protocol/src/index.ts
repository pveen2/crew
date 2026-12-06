// Shared types between the conductor (apps/conductor) and its clients
// (the Mac app, the crew CLI and the try script). Keep this file free of
// runtime dependencies so it can be imported anywhere.

import { escapeHtmlAttr, isImagePlace, liftCrewBody, mapCssUrls, mapHtmlUrls, type HtmlUrlPlace } from './design-html.ts';
export * from './design-html.ts';

export type Engine = 'claude-code' | 'codex' | 'grok' | 'antigravity';
/**
 * 'read-only': reads its own folder. 'draft': also writes in drafts/. 'code': also works in its own
 * git checkout of the team's code repo (repo/), with a sandboxed shell, and can preview and open pull requests.
 */
export type Permissions = 'read-only' | 'draft' | 'code';

export type ThreadStatus = 'idle' | 'running' | 'needs_you' | 'interrupted' | 'error';
export type SessionStatus = 'idle' | 'running' | 'queued' | 'interrupted' | 'error';
export type TurnStatus = 'running' | 'done' | 'interrupted' | 'error' | 'cancelled';

/** A thread's newest message, short, for its sidebar row. */
export interface ThreadLastMessage {
  /** 'owner' for a person's message, else the agent's role ("gm", "web-researcher"). */
  from: string;
  /** Team server: who sent a person's message (their sign-in email). */
  by?: string;
  /** The start of the message as plain text, on one line (no Markdown). "Sent an image" for a message with only files. */
  text: string;
  at: number;
}

/** How much of a message the sidebar gets: more than a row shows, so the app cuts it, not the server. */
const PREVIEW_CHARS = 200;

/**
 * The start of a message as one line of plain text, for a thread's sidebar row: no Markdown marks,
 * no links' addresses, no code fences. "Sent an image" for a message that is only files.
 */
export function messagePreview(text: string, attachments: Attachment[] = []): string {
  const plain = text
    .replace(/```[^\n]*\n?/g, ' ')
    // Reference link definitions ("[1]: https://…") are addresses only.
    .replace(/^ {0,3}\[[^\]\n]+\]:\s+(?:<[^>\n]*>|(?:https?:|mailto:|www\.|\/|#)\S*)(?:\s+["'(].*)?$/gm, '')
    // Links read as their text (which may hold code); images as their description.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\](?:\([^)]*\)|\[[^\]]*\])/g, '$1')
    // Code spans and bare addresses keep their text as written (`List<T>`, `a | b`, a__b); the rest loses its marks.
    .split(/(`+[^`\n]+?`+|<(?:https?|mailto):[^>\s]+>)/)
    .map((part, i) =>
      i % 2
        ? (part.startsWith('`') ? part.replace(/^`+|`+$/g, '') : part.slice(1, -1)).replace(/\|/g, '\u2223')
        : part
            .replace(/<\/?[a-zA-Z][\w-]*(?:\s[^<>\n]*)?\/?>/g, ' ')
            .replace(/(\*\*|__|~~)/g, '')
            .replace(/(^|[\s(])[*_](\S(?:[^*_\n]*\S)?)[*_](?=[\s).,!?:;]|$)/gm, '$1$2'),
    )
    .join('')
    .split('\n')
    // Table rules and heading underlines say nothing.
    .filter((line) => !/^[\s|:=-]+$/.test(line) || !/[-=]/.test(line))
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, '').replace(/\|/g, ' '))
    .join(' ')
    .replace(/\u2223/g, '|')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain) return plain.length > PREVIEW_CHARS ? `${plain.slice(0, PREVIEW_CHARS).trimEnd()}…` : plain;
  if (!attachments.length) return '';
  const images = attachments.every((a) => a.mime.startsWith('image/'));
  const noun = images ? 'image' : 'file';
  return attachments.length === 1 ? `Sent ${images ? 'an' : 'a'} ${noun}` : `Sent ${attachments.length} ${noun}s`;
}

export interface Thread {
  id: string;
  title: string;
  status: ThreadStatus;
  /** The session that owns the thread (the GM by default). */
  rootSessionId: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  /** Roles with a session in this thread, owner first. */
  roles: string[];
  /** One line for the sidebar: what is happening now ("Needs you", "Store manager: using shopify_query", …). */
  statusText: string;
  /**
   * The newest message in the thread's own chat (its lead's session), for the sidebar's second line:
   * "Annie: Here are the four versions…". Missing on threads without one and from older conductors.
   */
  lastMessage?: ThreadLastMessage;
  /** Specialists switched off for this thread: the lead cannot call them. */
  benched: string[];
  /** What every turn in the thread used so far, all agents together. */
  usage: Usage;
  /** Team server: who started the thread (their sign-in email). Null on a Mac, and for threads from before. */
  createdBy?: string | null;
  /** Team server: everyone in the thread (started it, wrote in it, or was tagged), by email. */
  people?: string[];
  /** Team server: who left the thread. Not in their threads, even if they started it. */
  left?: string[];
  /**
   * A board: a moodboard of pinned images, with a chat about them. It lists under Boards,
   * not with the threads. Missing (false) on ordinary threads and from older conductors.
   */
  board?: boolean;
  /** A board's pins: how many, and the newest few (files in its attachments) for its cover. */
  pins?: { count: number; cover: Attachment[] };
}

/**
 * A direct message (team server): a plain chat between people, like Slack. No agent
 * is in it or reads it, and only its people see it. The same people always get the
 * same DM.
 */
export interface Dm {
  id: string;
  /** Everyone in it, me included, by email. */
  people: string[];
  createdAt: number;
  /** When the last message was sent. */
  updatedAt: number;
  last?: { by: string; text: string; ts: number };
}

export interface DmMessage {
  id: number;
  dmId: string;
  /** Who wrote it (email). */
  by: string;
  text: string;
  attachments?: Attachment[];
  ts: number;
}

/** Someone on the team server, known from their sign-in. */
export interface Person {
  email: string;
  /** From the email: "juliette@…" is Juliette. */
  name: string;
}

/**
 * What a turn used. Engines run on the owner's subscriptions, so costUsd is what
 * the same work would cost at API prices: as the engine reports it (Claude Code,
 * Grok), or worked out by the conductor from tokens and the model's list price
 * (Antigravity). Null: no price known.
 */
export interface Usage {
  costUsd: number | null;
  /** All input tokens, cached ones included. */
  inputTokens: number;
  /** The part of inputTokens read from cache (priced lower). Per turn only, not stored. */
  cachedInputTokens?: number;
  outputTokens: number;
  /**
   * Thread totals only: tokens from turns without a cost (no known price for the model).
   * When this is above 0 and costUsd is set, costUsd covers only part of the work.
   */
  unpricedTokens?: number;
}

export interface Session {
  id: string;
  threadId: string;
  role: string;
  engine: Engine;
  model: string;
  /**
   * Reasoning effort picked for this session (low … max); '' for the engine's default.
   * Null: the agent definition's effort.
   */
  reasoning?: string | null;
  status: SessionStatus;
  /** Session id inside Claude Code or Codex, used to resume. */
  engineSessionId: string | null;
  parentSessionId: string | null;
  /** 0 = thread owner (the lead), 1 = a specialist the lead called. */
  depth: number;
  workdir: string;
  createdAt: number;
  updatedAt: number;
}

export interface Turn {
  id: string;
  sessionId: string;
  threadId: string;
  prompt: string;
  status: TurnStatus;
  /** Set when the lead started this turn by calling this specialist. */
  callerSessionId: string | null;
  result: string | null;
  error: string | null;
  startedAt: number;
  endedAt: number | null;
  /** Null while running, or when the engine reported nothing. */
  usage: Usage | null;
}

// ---------------------------------------------------------------------------
// Events. Everything that happens in a thread is an event. The app renders
// the thread purely from its events.

export interface EventBase {
  id: number;
  threadId: string;
  sessionId: string;
  turnId: string | null;
  ts: number;
}

/** An image the owner attached to a message. Stored per thread by the conductor. */
export interface Attachment {
  /** File name inside the thread's attachments folder (and agents' attachments/ folder). */
  file: string;
  /** Original name, for display. */
  name: string;
  mime: string;
  size: number;
}

/** An image as the app uploads it. */
export interface AttachmentUpload {
  name: string;
  mime: string;
  /** Base64, without a data: prefix. */
  data: string;
}

/** Where a pinned image was found, so the board can link back to it. */
export interface PinSource {
  /** The thread it was pinned from. */
  threadId?: string;
  threadTitle?: string;
  /** The doc (title) it was in. */
  docTitle?: string;
  /** The web address of the image, or of the page it was on. */
  url?: string;
  /** The file in that thread it was copied from. */
  file?: string;
  /** Made in Create: the image or video it is, and the prompt it was made with. */
  mediaId?: string;
  prompt?: string;
}

/** An image or video on a board: a file in the board's attachments, and where it came from. */
export interface Pin extends Attachment {
  source?: PinSource;
  /** Team server: who pinned it (email). */
  by?: string;
}

export type CrewEventBody =
  | {
      type: 'message';
      role: 'user' | 'assistant';
      text: string;
      from?: string;
      /** Team server: who sent it (their sign-in email). */
      by?: string;
      /** Team server: the people it tags (@Juliette), by email. */
      mentions?: string[];
      attachments?: Attachment[];
      /**
       * An owner message sent while the agent was working. 'steer': written into
       * the running turn (event turnId), read at the agent's next step. 'queue':
       * waits for the turn with this event's turnId to start.
       */
      delivery?: 'steer' | 'queue' | 'held';
      /** Owner message: the Inbox question (needs_you inboxId) it answers. */
      replyTo?: string;
    }
  /**
   * What became of an owner message sent while the agent worked: read (steered
   * and read), requeued (missed the turn, waits for nextTurnId), edited (new
   * text, before the agent had it) or removed (taken back by the owner).
   */
  | { type: 'message_delivery'; messageId: number; state: 'read' | 'requeued' | 'edited' | 'removed' | 'released' | 'rehold'; nextTurnId?: string; text?: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; callId: string; name: string; input: unknown }
  | { type: 'tool_result'; callId: string; output: string; isError: boolean }
  | {
      type: 'subagent_started';
      childSessionId: string;
      childTurnId: string;
      role: string;
      engine: Engine;
      model: string;
      brief: string;
    }
  | {
      type: 'subagent_done';
      childSessionId: string;
      childTurnId: string;
      role: string;
      status: TurnStatus;
      result: string;
      durationMs: number;
    }
  /** ask_owner: one question, optionally with answers the owner can click. */
  | { type: 'needs_you'; question: string; inboxId: string; options?: QuestionOption[]; recommended?: number; multiSelect?: boolean }
  /** A tool call waits for the owner (approve or deny in the Inbox). */
  | { type: 'approval'; inboxId: string; toolName: string; input: unknown }
  /** stopped: nobody decided; the turn was stopped or ended while it waited. */
  | { type: 'approval_done'; inboxId: string; toolName: string; approved: boolean; stopped?: boolean }
  | { type: 'preview'; previewId: string; title: string; format: DocFormat; content: string; /** The doc behind it (Docs tab). Missing on previews from older builds. */ artifactId?: string; /** Saved in the removed concepts format, shown as Markdown; share links leave its text out. */ fromConcepts?: boolean; /** An html visual (mock-up, chart, comparison) drawn in the thread itself, not a card that opens the panel. */ inline?: boolean }
  | {
      type: 'turn_started';
      prompt: string;
      resumed: boolean;
      /** Set when the lead started this turn by calling this specialist. */
      callerRole?: string;
    }
  | { type: 'turn_done'; status: TurnStatus; durationMs: number; error?: string; usage?: Usage }
  | { type: 'status'; text: string }
  /** An image pinned to this board. */
  | { type: 'pin'; pin: Pin }
  /** A pin taken off this board (its file stays, for messages that showed it). */
  | { type: 'unpin'; file: string }
  /** An agent made a design, or put frames on one: a card in the chat that opens it. `frames` are the keys it wrote. */
  | { type: 'design'; designId: string; title: string; frames: string[] };

export type CrewEvent = EventBase & CrewEventBody;
export type CrewEventType = CrewEventBody['type'];

// ---------------------------------------------------------------------------
// Inbox: things that need the owner.

export type InboxKind = 'needs_you' | 'approval' | 'interrupted' | 'error' | 'draft' | 'pull_request' | 'mention';

/** A clickable answer to an ask_owner question. */
export interface QuestionOption {
  /** What the button says, and what is sent back as the answer. */
  label: string;
  /** One line under the label: a cost, a consequence. */
  detail?: string;
}

export interface InboxItem {
  id: string;
  threadId: string;
  sessionId: string;
  kind: InboxKind;
  /** Role of the agent the item is about. */
  role: string;
  /** For drafts: the preview event's previewId. */
  previewId?: string;
  title: string;
  body: string;
  /** needs_you: the answers the owner can click, and the asker's best guess (index). */
  options?: QuestionOption[];
  recommended?: number;
  /** The owner may pick more than one option. */
  multiSelect?: boolean;
  /** pull_request: the pull request on GitHub. */
  url?: string;
  /** approval: the tool asks every time (alwaysAsk); only "always allow this tool" covers it, not "approve all". */
  askEveryTime?: boolean;
  status: 'open' | 'resolved';
  createdAt: number;
  /** mention: the person it is for (their email). Only they see it. */
  for?: string;
  /** mention: who tagged them. */
  by?: string;
}

// ---------------------------------------------------------------------------
// Team overview.

export interface RoleSummary {
  name: string;
  label: string;
  description: string;
  engine: Engine;
  model: string;
  permissions: Permissions;
  /** The lead (agent/agent.ts). Every other agent is a specialist it can call. */
  isLead: boolean;
}

export interface AgentActivity {
  role: string;
  sessionId: string;
  threadId: string;
  threadTitle: string;
  status: SessionStatus;
  doing: string;
  since: number;
}

// ---------------------------------------------------------------------------
// HTTP API

/** A message that matches a search (GET /api/search?q=): the newest match per thread or DM. */
export interface SearchHit {
  kind: 'thread' | 'dm';
  /** The thread's or the DM's id. */
  id: string;
  /** A thread's title, so a hit in a closed thread the app has not loaded still shows. */
  title?: string;
  /** Who wrote it: a person's email, an agent's role ("gm"), or "you" for the owner's words on a Mac. */
  by: string;
  /** The words around the match, on one line. */
  snippet: string;
  ts: number;
}

export interface StateResponse {
  /** The team this conductor runs (crew.config.ts). */
  team: { name: string; suggestions: string[] };
  /** Open threads. */
  threads: Thread[];
  /** Closed (archived) threads, most recent first. */
  done: Thread[];
  inbox: InboxItem[];
  roles: RoleSummary[];
  activity: AgentActivity[];
  /** Threads can get a read-only share link (a team server behind Cloudflare Access). */
  sharing?: boolean;
  /** Team server: who is signed in. Null or missing on a Mac (one person). */
  me?: string | null;
  /** Team server: everyone who has signed in, for names and faces. */
  people?: Person[];
  /** Team server: my direct messages, most recent first. */
  dms?: Dm[];
}

/** POST /api/dms: send to these people, in their DM (made on the first message). */
export interface SendDmRequest {
  with: string[];
  text: string;
  attachments?: AttachmentUpload[];
  /** Made by the app per message: sending it again (after a lost answer) does not post it twice. */
  clientId?: string;
}

/** One day of work, in the owner's time zone. Cost is at API prices (see Usage). */
export interface SpendDay {
  /** YYYY-MM-DD. */
  date: string;
  costUsd: number;
  tokens: number;
  /** Tokens from turns without a cost (no known price for the model). */
  unpricedTokens: number;
  /** Agent turns that started this day, specialists included. */
  turns: number;
  /** Threads with at least one turn this day. */
  threads: number;
  /** Time the team worked on the owner's messages (specialist time runs inside it). */
  workMs: number;
}

export interface SpendByAgent {
  role: string;
  costUsd: number;
  tokens: number;
  unpricedTokens: number;
  turns: number;
}

/** GET /api/spend?days=30&tz=<Date#getTimezoneOffset()> */
export interface SpendResponse {
  /** Oldest first, one entry per day, empty days included. */
  days: SpendDay[];
  /** Most expensive first. */
  agents: SpendByAgent[];
  totals: Omit<SpendDay, 'date'> & { inputTokens: number; outputTokens: number };
}

export interface ThreadDetailResponse {
  thread: Thread;
  sessions: Session[];
  turns: Turn[];
  events: CrewEvent[];
  /** The thread's read-only share link, when it has one (team server only). */
  share?: ThreadShare | null;
}

// ---------------------------------------------------------------------------
// Share links: a read-only snapshot of a thread that anyone with the link can
// open, without signing in. Only on a team server (behind Cloudflare Access).

export interface ThreadShare {
  /** The public link, e.g. https://crew.example.com/s/<token>. */
  url: string;
  /** When the snapshot was taken (shared or last updated). */
  sharedAt: number;
}

export type SharedItem =
  | {
      kind: 'message';
      from: 'person' | 'agent';
      /** Agent messages: which agent wrote it. */
      agent?: string;
      /** A person's message on a team server: their first name (not their email). */
      name?: string;
      text: string;
      attachments?: Attachment[];
      ts: number;
    }
  /** A Markdown draft the agent showed. HTML docs carry no content. */
  | { kind: 'doc'; agent: string; title: string; format: DocFormat; content?: string; ts: number };

/** What a share link shows: the conversation with the lead, without tool calls or internals. */
export interface SharedThread {
  kind?: 'thread';
  team: string;
  title: string;
  createdAt: number;
  sharedAt: number;
  items: SharedItem[];
}

export interface CreateThreadRequest {
  text: string;
  /** Images (png, jpeg, gif, webp). */
  attachments?: AttachmentUpload[];
  /** Agent that owns the thread. Defaults to the lead (agent/agent.ts). */
  role?: string;
  /** Specialists to switch off for this thread (agent names). */
  benched?: string[];
  /**
   * The thread owner's model for this thread, `<engine>/<model>[@effort]`, e.g.
   * 'claude-code/opus@high'. Defaults to the model in its agent.ts. Fixed for the thread.
   */
  model?: string;
  /** Tagged Shopify product GIDs (from @handle in the message). */
  products?: string[];
  /** Tagged model reference IDs (from @slug in the message). */
  models?: string[];
}

export interface SendMessageRequest {
  text: string;
  attachments?: AttachmentUpload[];
  /** Send to a specific session ("Step in"). Defaults to the thread owner. */
  sessionId?: string;
  /** The Inbox question this message answers. Only that item is resolved. */
  replyTo?: string;
  /** Team server: the people the message tags (@Juliette), by email. */
  mentions?: string[];
  /** The person also called on an agent (@GM): the agent answers even though people are tagged. */
  toAgent?: boolean;
  /** Not an answer to an open question (feedback on a passage in a doc): an open question stays open. */
  notAnAnswer?: boolean;
  /** A board: pins (their files) that go along with the message, as references. */
  pins?: string[];
  /** Tagged Shopify product GIDs (from @handle in the message). */
  products?: string[];
  /** Tagged model reference IDs (from @slug in the message). */
  models?: string[];
}

/** POST /api/boards: a new, empty board. */
export interface CreateBoardRequest {
  title: string;
}

/**
 * POST /api/pins: pin an image to a board (an existing one, or a new one by title). The image is
 * a file in a thread the person can see (`from`), or bytes the app fetched (`upload`: from a web page).
 */
export interface PinRequest {
  board?: string;
  newBoard?: string;
  from?: { threadId: string; file: string };
  upload?: AttachmentUpload;
  /** An image or video made in Create (its id). */
  media?: string;
  source?: PinSource;
}

export interface PinResponse {
  board: Thread;
  pin: Pin;
}

// ---------------------------------------------------------------------------
// Create: images and videos generated by the conductor (on a team server, the whole team's).

export const MEDIA_RATIOS = ['4:5', '1:1', '2:3', '9:16', '16:9'] as const;
export type MediaRatio = (typeof MEDIA_RATIOS)[number];
export type MediaImageSize = '1K' | '2K' | '4K';
export type MediaVideoResolution = '720p' | '1080p' | '4k';
/** How it was made: from a prompt, from another image (variations, upscale), or as a video. */
export type MediaTask = 'generate' | 'variations' | 'upscale' | 'video' | 'video-change' | 'video-upscale';

/** One image or video in Create. Pending while it is being made; one request makes one or more. */
export interface MediaItem {
  id: string;
  /** The request it came from: the images made together share it. */
  jobId: string;
  kind: 'image' | 'video';
  task: MediaTask;
  status: 'pending' | 'ready' | 'failed';
  error?: string;
  mime?: string;
  size?: number;
  /** What was asked (empty for a plain upscale). */
  prompt: string;
  model: string;
  aspectRatio: MediaRatio;
  imageSize?: MediaImageSize;
  durationSeconds?: number;
  sound?: boolean;
  resolution?: MediaVideoResolution;
  /** The image or video it was made from. */
  sourceId?: string;
  /** A video: the image it was first made from, to show on its tile. */
  posterId?: string;
  /** How many reference images went along. */
  references: number;
  /** Saved model references used to make this item (their names). */
  models?: string[];
  /** Shopify products used to make this item (their names). */
  products?: string[];
  /** The board this generation belongs to (shown in the board's chat feed, ready to pin). */
  boardId?: string;
  /** The chat thread this generation belongs to (shown inline in the thread's chat feed). */
  threadId?: string;
  /** Made by an agent: its session in the thread (that agent's chat shows it too). */
  sessionId?: string;
  saved: boolean;
  /** Team server: who asked for it. */
  by?: string;
  createdAt: number;
  endedAt?: number;
}

export interface MediaModels {
  image: Array<{ id: string; label: string; provider: string }>;
  defaultImage: string | null;
  /** Image to video is set up (Google's key). */
  video: boolean;
}

/** An image to work from: uploaded, a pin on a board, a thread attachment, or one made in Create. */
export type MediaRef =
  | { upload: AttachmentUpload }
  | { board: string; file: string }
  | { thread: string; file: string }
  | { media: string };

/** POST /api/media: make `count` images. */
export interface GenerateImagesRequest {
  prompt: string;
  model: string;
  aspectRatio: MediaRatio;
  imageSize?: MediaImageSize;
  count: number;
  /** The image to edit: the result keeps what the prompt does not change. */
  source?: MediaRef;
  /** Style / direction images to take after. */
  references?: MediaRef[];
  /** Saved model reference IDs (identities / turnaround sheets). */
  modelIds?: string[];
  /** Shopify product GIDs (packshots + verified facts). */
  productIds?: string[];
  /** Associate each image with this board's chat stream (user chooses which ones to pin). */
  board?: string;
  /** Associate each image with this chat thread's feed. */
  thread?: string;
}

/** POST /api/media/<id>/derive: something new from an image or video in Create. */
export interface DeriveMediaRequest {
  task: Exclude<MediaTask, 'generate'>;
  prompt?: string;
  /** Variations and upscale: the model (default: the one that made it). */
  model?: string;
  /** Video: its shape, length and sound; upscale: the resolution. */
  aspectRatio?: '9:16' | '16:9';
  durationSeconds?: number;
  sound?: boolean;
  resolution?: MediaVideoResolution;
  board?: string;
  thread?: string;
}

/** GET /api/media?filter=all|saved|videos&before=<cursor>: newest first, a page of requests at a time. */
export interface MediaListResponse {
  items: MediaItem[];
  /** Older ones to load: pass `cursor` as `before`. */
  more: boolean;
  cursor: string | null;
  models: MediaModels;
  /** How many there are in all, saved, and videos. */
  counts: MediaCounts;
}

export interface MediaCounts {
  all: number;
  saved: number;
  videos: number;
}

// ---------------------------------------------------------------------------
// References: Shopify products (live lookup) and saved model sheets (identities).

export interface ProductPackDimensions {
  containerHeightMm: number;
  containerDiameterMm: number;
  sourceUrl: string;
}

export interface ProductRefImage {
  url: string;
  alt: string;
}

/** A Shopify product available to select in Create and tag with @ in chat. */
export interface ProductReference {
  /** Shopify product GID, e.g. 'gid://shopify/Product/123'. */
  id: string;
  /** Store handle, used for @tagging (e.g. 'natural-deodorant'). */
  handle: string;
  title: string;
  subtitle?: string;
  /** Primary preview image (first studio packshot, else featured image). */
  image?: ProductRefImage;
  /** Approved studio packshots (up to 4), falling back to featured image when none are set. */
  packshots: ProductRefImage[];
  /** True when packshots come from Shopify's studio_packshots metafield. */
  hasStudioPackshots?: boolean;
  size?: string;
  format?: string;
  labelText?: string;
  packDimensions?: ProductPackDimensions;
  price?: { amount: string; currency: string };
  url?: string;
}

export interface ProductsResponse {
  /** Configured Shopify store domain, or null when no store is configured. */
  store: string | null;
  products: ProductReference[];
  error?: string;
}

/** A saved model reference (portrait or multi-view turnaround sheet) for Create and chat. */
export interface ModelReference {
  id: string;
  /** Handle for @tagging (e.g. 'emma'). Unique among saved models. */
  slug: string;
  name: string;
  mime: string;
  size: number;
  /** Optional identity or appearance notes. */
  notes?: string;
  by?: string;
  createdAt: number;
}

export interface CreateModelReferenceRequest {
  name: string;
  slug?: string;
  notes?: string;
  photo: AttachmentUpload;
}

// ---------------------------------------------------------------------------
// Designs: boards of fixed-size HTML frames (ads, posters, page mockups) that agents draw and the
// owner arranges, edits and exports in the app.
//
// A frame's html is the body content of one page of exactly width x height pixels: a <style>
// block, then the markup. Never a whole document, and scripts never run. Every frame is drawn
// with the team's design kit (its fonts, colours and type sizes as CSS) in front of it.
// Files are named relative to the design: `assets/<file>` is an image stored with the design,
// `kit/<file>` a file of the team's kit (a font, a logo). Whoever draws the frame resolves those
// to real addresses (designFrameDocument).

export const DESIGN_LIMITS = {
  title: 120,
  key: 80,
  row: 80,
  /** Frames on one design. */
  frames: 120,
  /** Frames an agent writes in one call. */
  framesPerPush: 30,
  /** Characters of one frame's html. */
  html: 200_000,
  minSide: 64,
  maxSide: 4096,
  /** A website mockup is one long frame. */
  maxHeight: 10_000,
  /** Bytes of one image stored with a design. */
  asset: 20 * 1024 * 1024,
  /**
   * How far from the origin a frame's top-left corner may be, either way, on either axis. Every
   * place is checked against it: put, moved, duplicated and put back (Undo).
   */
  coord: 2_000_000,
} as const;

/** A frame's id inside its design, e.g. "smile-story". */
export const DESIGN_FRAME_KEY = /^[a-z0-9][a-z0-9-]*$/;
/** A file stored with a design or in the kit, e.g. "hero.jpg" or "fonts/brand-regular.woff2". */
export const DESIGN_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

export type DesignAuthor = 'agent' | 'owner';

export interface DesignFrame {
  key: string;
  /** The group it was made in, e.g. "Story 1080×1920". New frames line up with their row; the owner may drag them anywhere after. */
  row: string;
  title: string;
  width: number;
  height: number;
  /** Top-left corner on the artboard, in frame pixels. Set by the conductor for a new frame, then by whoever drags it. */
  x: number;
  y: number;
  html: string;
  /** Who last changed the html (moving or renaming a frame does not count). */
  updatedBy: DesignAuthor;
  /** When the html last changed. */
  updatedAt: number;
}

export type DesignFrameSummary = Omit<DesignFrame, 'html'>;

/** A design in a list (the Designs tab, the socket). */
export interface DesignSummary {
  id: string;
  title: string;
  /** The thread it belongs to: its chat sits beside the design, and whoever sees the thread sees the design. */
  threadId: string;
  threadTitle: string;
  frameCount: number;
  /** The first few frames (no html), for a cover. */
  cover: Pick<DesignFrame, 'key' | 'width' | 'height' | 'updatedAt'>[];
  createdAt: number;
  /** Any change: frames, places, title. */
  updatedAt: number;
  /** The last time an agent wrote frames. */
  pushedAt: number;
  /** Closed by the owner: out of the list, can be brought back. Null while open. */
  archivedAt: number | null;
  /** Who started the design's thread, and who else is in it (team server), for Mine / Team. */
  threadCreatedBy?: string | null;
  threadPeople?: string[];
  threadLeft?: string[];
}

/** One choice in the text toolbar. `value` is what goes in the CSS, e.g. "var(--type-48)". */
export interface DesignKitChoice {
  label: string;
  value: string;
  /** Colours: the hex it stands for, to show a swatch and to recognise the colour of a text. */
  hex?: string;
  /**
   * Fonts: the face's style and weight, set together with the family (a serif whose only face is an
   * italic at 300 is "italic", 300), so switching a font never asks for a face the kit does not have.
   * Left out: the text keeps whatever style and weight it has.
   */
  style?: 'normal' | 'italic';
  weight?: number;
}

/** The grid at one frame width and up: `columns` across, `gutter` between them, `margin` at each side (frame pixels). */
export interface DesignKitGridBreakpoint {
  minWidth: number;
  columns: number;
  gutter?: number;
  margin?: number;
}

/**
 * The team's column grid, which the owner can show over every frame (never part of a frame, an
 * export or a render). The breakpoint for a frame is the last whose minWidth its width reaches.
 */
export interface DesignKitGrid {
  /** The lines' colour, "#rrggbb". */
  color?: string;
  /** Narrowest first. */
  breakpoints: DesignKitGridBreakpoint[];
}

/** The grid of a frame `width` wide: its columns' left edges and width, in frame pixels. */
export interface DesignGridColumns {
  columns: number;
  gutter: number;
  margin: number;
  /** One column's width. */
  column: number;
  /** Each column's left edge, column 1 first. */
  lefts: number[];
}

/** The grid over a frame `width` wide, or null without one (or none that fits: no room for its columns). */
export function designGridAt(grid: DesignKitGrid | undefined, width: number): DesignGridColumns | null {
  if (!grid?.breakpoints.length) return null;
  const sorted = [...grid.breakpoints].sort((a, b) => a.minWidth - b.minWidth);
  // Narrower than every breakpoint: the narrowest still applies.
  const bp = [...sorted].reverse().find((b) => width >= b.minWidth) ?? sorted[0]!;
  const gutter = Math.max(0, bp.gutter ?? 0);
  const margin = Math.max(0, bp.margin ?? 0);
  const columns = Math.max(1, Math.floor(bp.columns));
  const column = (width - 2 * margin - (columns - 1) * gutter) / columns;
  if (!(column > 0)) return null;
  return { columns, gutter, margin, column, lefts: Array.from({ length: columns }, (_, i) => margin + i * (column + gutter)) };
}

/**
 * The team's design kit: the CSS every frame starts with (its @font-face rules, custom properties
 * and base styles, with files named `kit/<file>`), and what the text toolbar offers. From the
 * team folder's design/ folder; Crew's plain default when the team has none.
 */
export interface DesignKit {
  /** Changes when the kit does, so frames and caches refresh. */
  version: string;
  css: string;
  fonts: DesignKitChoice[];
  sizes: DesignKitChoice[];
  colors: DesignKitChoice[];
  /** The column grid the owner can show over frames. Absent: the kit has none (an older conductor too). */
  grid?: DesignKitGrid;
}

/** GET /api/designs: the designs this person can see, newest first. `archived=1` lists the closed ones. */
export interface DesignListResponse {
  designs: DesignSummary[];
}

/**
 * GET /api/designs/<id>: the design, every frame with its html, and the kit to draw them with.
 * `?frames=<key>,<key>` sends only those frames (a cover). An older conductor sends them all.
 */
export interface DesignResponse extends DesignSummary {
  frames: DesignFrame[];
  kit: DesignKit;
}

/** POST /api/designs: a new, empty design. Without a thread it gets a new one of its own. Answers DesignSummary. */
export interface CreateDesignRequest {
  title: string;
  threadId?: string;
}

/** PATCH /api/designs/<id>: rename, close (archived: true) or bring back. Answers DesignSummary. */
export interface UpdateDesignRequest {
  title?: string;
  archived?: boolean;
}

/**
 * PATCH /api/designs/<id>/frames: the owner's changes to frames, all or nothing. Answers DesignResponse.
 * A change with `html`, or one taking a frame off (`deleted`), is refused (409, with the frame as it
 * stands) when `baseUpdatedAt` is given and is not the frame's updatedAt: someone wrote it meanwhile.
 * The design's updatedAt grows with every change, so of two answers the one with the larger
 * updatedAt is the newer state.
 */
export interface UpdateDesignFramesRequest {
  frames: {
    key: string;
    html?: string;
    title?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    baseUpdatedAt?: number;
    /** Take the frame off the design. */
    deleted?: true;
    /** Put back a frame that was taken off (the owner's Undo): the whole frame as it was. Only for a key the design does not have. */
    restore?: Omit<DesignFrame, 'updatedBy' | 'updatedAt'>;
  }[];
}

/** POST /api/designs/<id>/frames/<key>/duplicate: a copy beside it. Answers DesignResponse. */
export interface DuplicateDesignFrameResponse extends DesignResponse {
  /** The copy's key. */
  key: string;
}

/** POST /api/designs/<id>/assets?name=<file name> (the image as the body): store an image with the design. */
export interface DesignAssetResponse {
  /** How frames name it: `assets/<file>`. */
  ref: string;
  file: string;
}

const DESIGN_BASE_CSS = `*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0}
body{position:relative;overflow:hidden;-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision}
img{display:block;max-width:none}
[data-crew-body]{position:relative;width:100%;height:100%}`;

/** `assets/<file>` or `kit/<file>` (optionally after "./"), and what follows it (a query or fragment). */
const DESIGN_REF = /^(?:\.\/)?((?:assets|kit)\/[A-Za-z0-9][A-Za-z0-9._\/-]*)([?#].*)?$/;

/**
 * Every `assets/…` and `kit/…` file a piece of html (or, with kind 'css', a stylesheet) names, where
 * a browser would load it: url attributes in any case (src, href, xlink:href, poster, …), every
 * srcset candidate, inline styles and <style> blocks (url(), image-set()). Read with one tokenising
 * pass (design-html.ts), so a name in a comment, a script or the text of the frame is not one.
 */
export function designRefs(text: string, kind: 'html' | 'css' = 'html'): string[] {
  const refs = new Set<string>();
  const visit = (url: string) => {
    const m = DESIGN_REF.exec(url);
    if (m) refs.add(m[1]!);
    return undefined;
  };
  if (kind === 'css') mapCssUrls(text, visit);
  else mapHtmlUrls(text, visit);
  return [...refs];
}

/** Swap each `assets/…` and `kit/…` name for the address `resolve` gives it (unchanged when it gives none). */
export function resolveDesignRefs(text: string, resolve: (ref: string) => string | undefined, kind: 'html' | 'css' = 'html'): string {
  const swap = (url: string) => {
    const m = DESIGN_REF.exec(url);
    if (!m) return undefined;
    const to = resolve(m[1]!);
    // A fragment (an icon in an svg sprite) still means something; a query does not, once resolved.
    return to === undefined ? undefined : `${to}${m[2]?.startsWith('#') ? m[2] : ''}`;
  };
  return kind === 'css' ? mapCssUrls(text, swap) : mapHtmlUrls(text, swap);
}

/** The https images a frame's html (or, with kind 'css', the kit) draws: what an export or a render has to fetch. */
export function designOutsideImages(text: string, kind: 'html' | 'css' = 'html'): string[] {
  const urls = new Set<string>();
  const visit = (url: string, place: HtmlUrlPlace) => {
    if (/^https:\/\//i.test(url) && isImagePlace(place)) urls.add(url);
    return undefined;
  };
  if (kind === 'css') mapCssUrls(text, (url, css) => visit(url, { tag: 'style', attr: 'style-element', css }));
  else mapHtmlUrls(text, visit);
  return [...urls];
}

/** Swap each https image for what `resolve` gives it (an export's data: URL); unchanged when it gives none. */
export function resolveOutsideImages(text: string, resolve: (url: string) => string | undefined, kind: 'html' | 'css' = 'html'): string {
  const swap = (url: string, place: HtmlUrlPlace) => (/^https:\/\//i.test(url) && isImagePlace(place) ? resolve(url) : undefined);
  return kind === 'css' ? mapCssUrls(text, (url, css) => swap(url, { tag: 'style', attr: 'style-element', css })) : mapHtmlUrls(text, swap);
}

/**
 * The whole page a frame is drawn as, the same in the app, in an export and for an agent's check:
 * the kit's CSS, Crew's base rules, the frame's size, then its own html. `resolve` turns the
 * `assets/…` and `kit/…` names into addresses that load where the page is shown.
 */
export function designFrameDocument(
  frame: Pick<DesignFrame, 'width' | 'height' | 'html'>,
  kit: Pick<DesignKit, 'css'>,
  resolve: (ref: string) => string | undefined = () => undefined,
): string {
  const css = resolveDesignRefs(kit.css, resolve, 'css');
  let html = resolveDesignRefs(frame.html, resolve);
  // A frame made from a page keeps its body's class and style on a wrapper: drawn, they are the
  // body's again, so the page's own `body.dark h1` rules and its body padding and background apply
  // as they did in the page. The app's editor wraps them back when it saves (data-crew-body).
  let body = '<body>';
  const lifted = liftCrewBody(html);
  if (lifted) {
    body = `<body data-crew-body${lifted.attrs.map((a) => ` ${a.name}="${escapeHtmlAttr(a.value)}"`).join('')}>`;
    html = `${lifted.styles}\n${lifted.inner.trim()}`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><style>${DESIGN_BASE_CSS}
${css}
html,body{width:${frame.width}px;height:${frame.height}px}</style></head>${body}${html}</body></html>`;
}

// ---------------------------------------------------------------------------
// WebSocket messages from the conductor to clients.

export type ServerMessage =
  | { kind: 'hello'; version: 1 }
  | { kind: 'event'; event: CrewEvent }
  | { kind: 'thread'; thread: Thread }
  | { kind: 'session'; session: Session }
  | { kind: 'turn'; turn: Turn }
  /** An image or video in Create changed (made, failed, saved, deleted). */
  | { kind: 'media'; item: MediaItem; deleted?: boolean }
  /** A saved model reference changed (added or deleted). */
  | { kind: 'model_ref'; model: ModelReference; deleted?: boolean }
  | { kind: 'inbox'; item: InboxItem }
  | { kind: 'doc'; doc: DocSummary }
  /** A design changed (made, renamed, frames put, moved, edited or deleted). `frames`: the keys whose html an agent just wrote. */
  | { kind: 'design'; design: DesignSummary; deleted?: boolean; frames?: string[] }
  /** Team server: who has a thread open right now, and who is typing in it (emails). */
  | { kind: 'presence'; threadId: string; viewing: string[]; typing: string[] }
  /**
   * The agent message being written right now, so far (the whole text, not a piece).
   * Not stored: the finished text comes as a 'message' event, which replaces it.
   * Empty text: the draft is gone (the turn ended without that message).
   */
  | { kind: 'draft'; threadId: string; sessionId: string; text: string }
  /**
   * Incremental draft chunk for clients that opt in via `/ws?deltas=1`: appends `delta` to the
   * current draft (or replaces it when `reset` is true; empty `delta` with `reset: true` clears it).
   */
  | { kind: 'draft_delta'; threadId: string; sessionId: string; delta: string; reset?: boolean }
  /** Live agent activity snapshot (pushed on session/tool/turn changes so clients don't refetch /api/state). */
  | { kind: 'activity'; activity: AgentActivity[] }
  /** A DM changed (made, or a new message): only to its people. */
  | { kind: 'dm'; dm: Dm }
  | { kind: 'dm_message'; message: DmMessage }
  /** Team server: who has Crew open right now (emails). Sent on connect and whenever it changes. */
  | { kind: 'online'; people: string[] };

/** From the app to the conductor over the socket (team server). */
export type ClientMessage =
  /** The thread or DM I have open (null: none, or the app is in the background); typing: I am typing in it. */
  { kind: 'presence'; threadId: string | null; typing?: boolean };

// ---------------------------------------------------------------------------
// Where the conductor advertises itself on this machine.

export interface ConductorInfo {
  port: number;
  token: string;
  pid: number;
  startedAt: number;
}

export const DEFAULT_PORT = 4317;

/** An outside tool Crew depends on: an engine CLI or a service the agents reach. */
export type ConnectionId = 'claude' | 'codex' | 'grok' | 'antigravity' | 'shopify' | 'browser';

/** A sign-in running on a server, started from the app (admins only). */
export interface ServerLogin {
  id: string;
  connection: string;
  label: string;
  /** The page to open in the browser. */
  url?: string;
  /** A one-time code to enter on that page (device sign-in). */
  code?: string;
  /** The CLI waits for a code the person copies from the page. */
  needsInput: boolean;
  /** The page sends the browser back to 127.0.0.1 on this port; the app passes it on. */
  callbackPort?: number;
  /** The last lines the CLI printed, for when something goes wrong. */
  output?: string;
  done: boolean;
  ok?: boolean;
}

export interface ConnectionStatus {
  id: ConnectionId;
  label: string;
  /**
   * connected: signed in and working. signed_out: installed, not signed in.
   * limited: signed in with some requested permissions missing.
   * missing: the CLI is not installed. unknown: the check failed or timed out.
   */
  status: 'connected' | 'limited' | 'signed_out' | 'missing' | 'unknown';
  /** Account, store or reason, for the tooltip. */
  detail?: string;
  /** Agents that rely on it. Empty: the team does not use it right now. */
  usedBy: string[];
  /** The app can open a sign-in for it. */
  canSignIn: boolean;
  /** The conductor runs on a server: sign-ins happen there, not from the app. */
  onServer?: boolean;
  checkedAt: number;
}

// ---------------------------------------------------------------------------
// Documents

/** Where a doc stands. Agents make drafts; the owner approves the version that counts. */
export type DocStatus = 'draft' | 'approved';

/** A doc the owner has been shown (the Docs tab): an artifact plus where it stands. */
export interface DocSummary {
  id: string;
  threadId: string;
  threadTitle: string;
  /** The agent that made it. */
  agent: string;
  title: string;
  format: DocFormat;
  status: DocStatus;
  createdAt: number;
  /** When it was last put in the preview. */
  shownAt: number;
  approvedAt: number | null;
  /** When the owner archived it: out of the Docs list, still readable. Null while it is not. */
  archivedAt: number | null;
  /** Who started the doc's thread, and who else is in it (team server), for Docs' Mine / Team. Missing from older conductors. */
  threadCreatedBy?: string | null;
  threadPeople?: string[];
  threadLeft?: string[];
}

export interface DocResponse extends DocSummary {
  content: string;
}

/**
 * A doc's share link (team server). One link per doc: it shows one version, and the owner
 * can point it at another version later. Only Markdown and HTML docs can be shared.
 */
export interface DocShare {
  url: string;
  sharedAt: number;
  /** The version the link shows. */
  docId: string;
}

/** What a doc's share link shows: that one version, read-only. */
export interface SharedDoc {
  kind: 'doc';
  team: string;
  title: string;
  agent: string;
  format: 'markdown' | 'html';
  content: string;
  status: DocStatus;
  sharedAt: number;
}

/** How an artifact or preview is written. */
export type DocFormat = 'markdown' | 'html';

// ---------------------------------------------------------------------------
// People's names, from their sign-in emails.

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Names for everyone on a team server. "juliette@…" is Juliette. When two people
 * share a first name both get their last name too ("paul.veen@…" is Paul Veen);
 * when that is not enough (or there is none), their email's domain.
 */
export function namePeople(emails: Iterable<string>): Map<string, string> {
  const list = [...new Set([...emails].map((e) => e.toLowerCase()))];
  const parts = (email: string) => (email.split('@')[0] ?? email).split(/[._+-]+/).filter(Boolean);
  const first = (email: string) => capital(parts(email)[0] ?? email);
  const full = (email: string) => parts(email).map(capital).join(' ') || email;
  const count = (names: string[], n: string) => names.filter((x) => x === n).length;
  const firsts = list.map(first);
  const out = new Map<string, string>();
  list.forEach((email, i) => {
    out.set(email, count(firsts, firsts[i]!) > 1 ? full(email) : firsts[i]!);
  });
  // Still the same (paul@a.com and paul@b.com): add the domain.
  const names = list.map((e) => out.get(e)!);
  list.forEach((email, i) => {
    if (count(names, names[i]!) > 1) out.set(email, `${names[i]} (${email.split('@')[1] ?? email})`);
  });
  return out;
}
