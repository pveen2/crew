// SQLite storage via Node's built-in node:sqlite. Threads, sessions, turns,
// events and inbox items.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type {
  Attachment,
  Board,
  Pin,
  CrewEvent,
  Dm,
  DmMessage,
  CrewEventBody,
  DocFormat,
  DocStatus,
  EventBase,
  InboxItem,
  InboxKind,
  Session,
  SessionStatus,
  Thread,
  ThreadStatus,
  Turn,
  TurnStatus,
  Usage,
  SpendDay,
  SpendResponse,
} from '@crew/protocol';

/** A message held for its agent (see heldMessages); also the WHERE of the index that finds them. */
const HELD = `type = 'message' AND json_extract(body, '$.delivery') = 'held'`;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -64000;
PRAGMA mmap_size = 268435456;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  root_session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  benched TEXT NOT NULL DEFAULT '[]',
  allowed_tools TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  role TEXT NOT NULL,
  engine TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  engine_session_id TEXT,
  engine_session_started INTEGER NOT NULL DEFAULT 0,
  parent_session_id TEXT,
  depth INTEGER NOT NULL,
  workdir TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_thread ON sessions(thread_id);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  thread_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  caller_session_id TEXT,
  result TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  pid INTEGER
);
CREATE INDEX IF NOT EXISTS turns_session ON turns(session_id);
CREATE INDEX IF NOT EXISTS turns_thread ON turns(thread_id);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT,
  type TEXT NOT NULL,
  body TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_thread ON events(thread_id, id);

CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_status ON inbox(status);

-- Long work handed between agents by id (save_artifact / read_artifact).
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  title TEXT NOT NULL,
  format TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS artifacts_thread ON artifacts(thread_id);

-- Agent memory, no longer used (preferences memory was removed); kept so old data stays.
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  memory TEXT NOT NULL,
  text TEXT NOT NULL,
  thread_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memories_agent ON memories(agent, memory);

-- Owner verdicts from the removed \`pnpm crew verdict\`; no longer used, kept so old data stays.
CREATE TABLE IF NOT EXISTS verdicts (
  thread_id TEXT PRIMARY KEY,
  quality INTEGER,
  app INTEGER,
  note TEXT,
  ts INTEGER NOT NULL
);

-- Team server: who is in which thread (started it, wrote in it, was tagged),
-- and everyone who has signed in.
CREATE TABLE IF NOT EXISTS thread_people (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  email TEXT NOT NULL,
  PRIMARY KEY (thread_id, email)
);
-- Who left a thread: out of their threads even if they started it, until they write,
-- are tagged or join again.
CREATE TABLE IF NOT EXISTS thread_left (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  email TEXT NOT NULL,
  PRIMARY KEY (thread_id, email)
);
CREATE TABLE IF NOT EXISTS people (
  email TEXT PRIMARY KEY,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

-- Read-only share links (team server): one per thread, a snapshot taken when
-- shared or updated. Stopping sharing deletes the row, so the link stops working.
CREATE TABLE IF NOT EXISTS shares (
  token TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id),
  snapshot TEXT NOT NULL,
  shared_at INTEGER NOT NULL,
  shared_by TEXT
);

-- A doc's read-only share link (team server): one per doc (its thread's versions),
-- pointing at the version shared, with a snapshot of it. Stopping deletes the row.
CREATE TABLE IF NOT EXISTS doc_shares (
  token TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL UNIQUE,
  doc_id TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  shared_at INTEGER NOT NULL,
  shared_by TEXT
);

-- Direct messages (team server): plain chats between people, apart from threads.
-- No agent takes part. key is the sorted, comma-joined emails: one DM per group.
CREATE TABLE IF NOT EXISTS dms (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dm_people (
  dm_id TEXT NOT NULL REFERENCES dms(id),
  email TEXT NOT NULL,
  PRIMARY KEY (dm_id, email)
);
CREATE INDEX IF NOT EXISTS dm_people_email ON dm_people(email);
CREATE TABLE IF NOT EXISTS dm_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dm_id TEXT NOT NULL REFERENCES dms(id),
  by_email TEXT NOT NULL,
  text TEXT NOT NULL,
  attachments TEXT,
  ts INTEGER NOT NULL,
  -- Set by the app per message: a send that is retried after a lost answer lands once.
  client_id TEXT
);
CREATE INDEX IF NOT EXISTS dm_messages_dm ON dm_messages(dm_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS dm_messages_client ON dm_messages(dm_id, by_email, client_id);

-- Boards: moodboards of pinned images and videos, objects of their own. Threads are started from a
-- board (threads.board_id); a board goes only with Close board (closed_at). Its pins' files are in
-- the attachments folder named by the board's id. Boards from before this were threads (board = 1):
-- they moved here with the same id, and that thread became the board's first thread.
CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS boards_closed_updated ON boards(closed_at, updated_at DESC);
-- A board's pins, oldest first (by rowid). Taking one off deletes the row; its file stays for the
-- messages that sent it.
CREATE TABLE IF NOT EXISTS board_pins (
  board_id TEXT NOT NULL REFERENCES boards(id),
  file TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  source TEXT,
  by_email TEXT,
  pinned_at INTEGER NOT NULL,
  PRIMARY KEY (board_id, file)
);

-- Designs (designs.ts): boards of fixed-size HTML frames. Each belongs to a thread, and whoever sees
-- the thread sees it. Threads are never deleted, so a design outlives a closed thread.
CREATE TABLE IF NOT EXISTS designs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  pushed_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS designs_thread ON designs(thread_id);
CREATE TABLE IF NOT EXISTS design_frames (
  design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  row_label TEXT NOT NULL,
  title TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  x INTEGER NOT NULL,
  y INTEGER NOT NULL,
  position INTEGER NOT NULL,
  html TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (design_id, key)
);
-- The html version of each frame a thread's agents last read or wrote: they may not overwrite
-- an owner's edit they have not seen.
CREATE TABLE IF NOT EXISTS design_seen (
  design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  key TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (design_id, thread_id, key)
);
`;

type Row = Record<string, SQLInputValue>;

function toThread(r: Row): Omit<Thread, 'roles' | 'statusText' | 'usage'> {
  return {
    id: r.id as string,
    title: r.title as string,
    status: r.status as ThreadStatus,
    rootSessionId: r.root_session_id as string,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    archived: Boolean(r.archived),
    benched: parseList(r.benched),
    createdBy: (r.created_by as string | null) ?? null,
    ...(r.board_id ? { boardId: r.board_id as string } : {}),
  };
}

/** A board row; its pins' count and cover come from boardCovers. */
export type BoardRow = Omit<Board, 'pins'>;

function toBoard(r: Row): BoardRow {
  return {
    id: r.id as string,
    title: r.title as string,
    createdBy: (r.created_by as string | null) ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    closedAt: r.closed_at == null ? null : Number(r.closed_at),
  };
}

function toPin(r: Row): Pin {
  let source: Pin['source'];
  try {
    source = r.source ? (JSON.parse(r.source as string) as Pin['source']) : undefined;
  } catch {
    source = undefined;
  }
  return {
    file: r.file as string,
    name: r.name as string,
    mime: r.mime as string,
    size: Number(r.size),
    ...(source ? { source } : {}),
    ...(r.by_email ? { by: r.by_email as string } : {}),
  };
}

function toDmMessage(r: Row): DmMessage {
  const attachments = r.attachments ? (JSON.parse(r.attachments as string) as Attachment[]) : [];
  return {
    id: Number(r.id),
    dmId: r.dm_id as string,
    by: r.by_email as string,
    text: r.text as string,
    ...(attachments.length ? { attachments } : {}),
    ts: Number(r.ts),
  };
}

/** An email as DMs take it: no spaces or commas (a DM's key joins emails with commas). */
export function isEmail(e: string): boolean {
  return /^[^@\s,]+@[^@\s,]+$/.test(e);
}

/** The key of a DM between these people: sorted, lower-case emails. */
export function dmKey(emails: string[]): string {
  return [...new Set(emails.map((e) => e.toLowerCase()))].sort().join(',');
}

function parseList(v: SQLInputValue | undefined): string[] {
  try {
    const list = JSON.parse(String(v ?? '[]')) as unknown;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export interface SessionRow extends Session {
  engineSessionStarted: boolean;
}

function toSession(r: Row): SessionRow {
  return {
    id: r.id as string,
    threadId: r.thread_id as string,
    role: r.role as string,
    engine: r.engine as Session['engine'],
    model: r.model as string,
    reasoning: (r.reasoning as string | null) ?? null,
    status: r.status as SessionStatus,
    engineSessionId: (r.engine_session_id as string | null) ?? null,
    engineSessionStarted: Boolean(r.engine_session_started),
    parentSessionId: (r.parent_session_id as string | null) ?? null,
    depth: Number(r.depth),
    workdir: r.workdir as string,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toTurn(r: Row): Turn {
  return {
    id: r.id as string,
    sessionId: r.session_id as string,
    threadId: r.thread_id as string,
    prompt: r.prompt as string,
    status: r.status as TurnStatus,
    callerSessionId: (r.caller_session_id as string | null) ?? null,
    result: (r.result as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    startedAt: Number(r.started_at),
    endedAt: r.ended_at == null ? null : Number(r.ended_at),
    usage:
      r.cost_usd == null && r.input_tokens == null && r.output_tokens == null
        ? null
        : {
            costUsd: r.cost_usd == null ? null : Number(r.cost_usd),
            inputTokens: Number(r.input_tokens ?? 0),
            outputTokens: Number(r.output_tokens ?? 0),
          },
  };
}

/**
 * Docs saved in the removed `concepts` format (ad concepts as JSON) read as Markdown: a heading
 * per concept with its fields and headlines (the starred one marked). When nothing converts,
 * the stored text is shown as it is.
 */
export function conceptsToMarkdown(json: string): string {
  let b: { intro?: unknown; concepts?: unknown };
  try {
    b = JSON.parse(json) as typeof b;
  } catch {
    return json;
  }
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : '');
  const out: string[] = [];
  let converted = false;
  const line = (...l: string[]) => {
    converted = true;
    out.push(...l);
  };
  if (str(b?.intro)) line(str(b.intro), '');
  const LABELS: Record<string, string> = {
    tells: 'Tells', stop: 'Stop', click: 'Click', audience: 'Audience', primaryText: 'Primary text', linkHeadline: 'Link headline', notes: 'Notes',
  };
  const concepts = Array.isArray(b?.concepts) ? b.concepts : [];
  concepts.forEach((raw, i) => {
    if (!raw || typeof raw !== 'object') return;
    const c = raw as Record<string, unknown>;
    out.push(`## ${i + 1}. ${str(c.name) || 'Concept'}`, '');
    if (str(c.name)) converted = true;
    if (str(c.angle)) line(str(c.angle), '');
    // Every other text field, known ones by their label, unknown ones by their key.
    for (const [k, v] of Object.entries(c)) {
      if (k !== 'name' && k !== 'angle' && str(v)) line(`- **${LABELS[k] ?? k}:** ${str(v)}`);
    }
    const image = (c.image && typeof c.image === 'object' ? c.image : {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(image)) {
      if (str(v)) line(`- **${k === 'description' ? 'Image' : k === 'file' ? 'Image file' : `Image ${k}`}:** ${str(v)}`);
    }
    const headlines = (Array.isArray(c.headlines) ? c.headlines : [])
      .map((h) => (typeof h === 'string' ? { text: h.trim(), star: false } : { text: str((h as { text?: unknown })?.text), star: (h as { star?: unknown })?.star === true }))
      .filter((h) => h.text);
    if (headlines.length) line('- **Headlines:**', ...headlines.map((h) => `  - ${h.text}${h.star ? ' ★' : ''}`));
    out.push('');
  });
  return converted ? out.join('\n').trim() : json;
}

/**
 * A stored doc as the owner sees it: the old `concepts` format becomes Markdown, marked
 * fromConcepts so share links keep leaving it out, as they did.
 */
function readableDoc<T extends { format?: string; content?: string }>(d: T): T {
  if (d.format !== 'concepts') return d;
  return { ...d, format: 'markdown', fromConcepts: true, ...(typeof d.content === 'string' ? { content: conceptsToMarkdown(d.content) } : {}) };
}

function toEvent(r: Row): CrewEvent {
  const body = readableDoc(JSON.parse(r.body as string) as CrewEventBody & { format?: string; content?: string });
  return {
    ...body,
    id: Number(r.id),
    threadId: r.thread_id as string,
    sessionId: r.session_id as string,
    turnId: (r.turn_id as string | null) ?? null,
    ts: Number(r.ts),
  } as CrewEvent;
}

function toInbox(r: Row): InboxItem {
  return {
    id: r.id as string,
    threadId: r.thread_id as string,
    sessionId: r.session_id as string,
    kind: r.kind as InboxKind,
    role: (r.role as string | null) ?? '',
    previewId: (r.preview_id as string | null) ?? undefined,
    url: (r.url as string | null) ?? undefined,
    ...(r.choices ? (JSON.parse(r.choices as string) as Pick<InboxItem, 'options' | 'recommended' | 'multiSelect' | 'askEveryTime'>) : {}),
    title: r.title as string,
    body: r.body as string,
    status: r.status as InboxItem['status'],
    createdAt: Number(r.created_at),
    ...(r.for_email ? { for: r.for_email as string } : {}),
    ...(r.by_email ? { by: r.by_email as string } : {}),
  };
}

export interface ArtifactRow {
  id: string;
  threadId: string;
  sessionId: string;
  agent: string;
  title: string;
  format: DocFormat;
  /** Saved in the removed concepts format, now served as Markdown. Never shared by link. */
  fromConcepts?: boolean;
  content: string;
  createdAt: number;
  status?: DocStatus;
  /** Set once the owner has seen it in the preview: it is then a doc in the Docs tab. */
  shownAt?: number | null;
  approvedAt?: number | null;
  archivedAt?: number | null;
}

export class Store {
  readonly db: DatabaseSync;

  /** Where attached images live (one folder per thread or DM); for moving old DMs' images. */
  private readonly attachmentsDir: string | undefined;

  constructor(file: string, opts: { attachments?: string } = {}) {
    this.attachmentsDir = opts.attachments;
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
    // Small forward-only migrations for databases created by earlier builds.
    for (const sql of [
      'ALTER TABLE turns ADD COLUMN pid INTEGER',
      "ALTER TABLE inbox ADD COLUMN role TEXT NOT NULL DEFAULT ''",
      'ALTER TABLE inbox ADD COLUMN preview_id TEXT',
      'ALTER TABLE inbox ADD COLUMN choices TEXT',
      'ALTER TABLE inbox ADD COLUMN url TEXT',
      "ALTER TABLE threads ADD COLUMN benched TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE threads ADD COLUMN allowed_tools TEXT NOT NULL DEFAULT '[]'",
    'ALTER TABLE turns ADD COLUMN cost_usd REAL',
    'ALTER TABLE turns ADD COLUMN input_tokens INTEGER',
    'ALTER TABLE turns ADD COLUMN output_tokens INTEGER',
    "ALTER TABLE artifacts ADD COLUMN status TEXT NOT NULL DEFAULT 'draft'",
    'ALTER TABLE artifacts ADD COLUMN approved_at INTEGER',
    'ALTER TABLE artifacts ADD COLUMN archived_at INTEGER',
    'ALTER TABLE threads ADD COLUMN created_by TEXT',
    'ALTER TABLE inbox ADD COLUMN for_email TEXT',
    'ALTER TABLE threads ADD COLUMN dm INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE inbox ADD COLUMN by_email TEXT',
    'ALTER TABLE turns ADD COLUMN cached_input_tokens INTEGER',
    'ALTER TABLE sessions ADD COLUMN reasoning TEXT',
    'ALTER TABLE threads ADD COLUMN board INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE threads ADD COLUMN board_id TEXT',
    ]) {
      try {
        this.db.exec(sql);
      } catch {
        // Column already exists.
      }
    }
    try {
      this.db.exec('ALTER TABLE artifacts ADD COLUMN shown_at INTEGER');
    } catch {
      // Column already exists.
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS artifacts_shown ON artifacts(thread_id, shown_at)');
    this.db.exec('CREATE INDEX IF NOT EXISTS threads_dm_archived_updated ON threads(dm, archived, updated_at DESC)');
    this.db.exec('CREATE INDEX IF NOT EXISTS sessions_status_updated ON sessions(status, updated_at DESC)');
    // A session's latest tool call or message (the "Using …" line of every working thread, on every
    // update) is read by session: without this it walks the whole events table backwards.
    this.db.exec('CREATE INDEX IF NOT EXISTS events_session ON events(session_id, id)');
    this.db.exec('CREATE INDEX IF NOT EXISTS events_thread_type ON events(thread_id, type, id)');
    // The messages an agent holds off on are few: found here instead of by reading every message of
    // the thread (once per thread, each time the app asks for its state). heldMessages() repeats this
    // WHERE word for word, which is what lets SQLite use it.
    try {
      this.db.exec(`CREATE INDEX IF NOT EXISTS events_held ON events(thread_id, session_id) WHERE ${HELD}`);
    } catch {
      // A body that is not JSON (never written by Crew): no index, and heldMessages reads the thread's messages as before.
    }
    this.db.exec('CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, done_at INTEGER NOT NULL)');
    this.docsBackfilled = this.runOnce('docs-backfill', () => this.backfillShownDocs());
    this.dmsReady = this.runOnce('dms-out-of-threads', () => this.moveDmThreads());
    this.db.exec('CREATE INDEX IF NOT EXISTS threads_board ON threads(board_id, updated_at DESC)');
    this.runOnce('boards-out-of-threads', () => this.moveBoardThreads());
  }

  /**
   * Boards used to be threads (threads.board = 1), their pins pin/unpin events in that thread. Each
   * becomes a board with the same id (links, the board Pin used last, and its pins' folder keep
   * working), with its pins as they stood; a closed one is a closed board. The thread stays, as the
   * board's first thread (its chat and history as they were), now an ordinary thread linked to it.
   * Safe to run again: a board already moved is left as it is.
   */
  moveBoardThreads(): number {
    let moved = 0;
    for (const r of this.all('SELECT * FROM threads WHERE board = 1 AND dm = 0 ORDER BY created_at')) {
      const id = r.id as string;
      const archived = Boolean(r.archived);
      const updatedAt = Number(r.updated_at);
      this.run(
        'INSERT OR IGNORE INTO boards (id, title, created_by, created_at, updated_at, closed_at) VALUES (?,?,?,?,?,?)',
        id, r.title as string, (r.created_by as string | null) ?? null, Number(r.created_at), updatedAt, archived ? updatedAt : null,
      );
      if (!this.get('SELECT 1 FROM board_pins WHERE board_id = ? LIMIT 1', id)) {
        const pins = new Map<string, { pin: Pin; ts: number }>();
        for (const e of this.all("SELECT * FROM events WHERE thread_id = ? AND type IN ('pin', 'unpin') ORDER BY id", id).map(toEvent)) {
          if (e.type === 'pin') {
            pins.delete(e.pin.file);
            pins.set(e.pin.file, { pin: e.pin, ts: e.ts });
          } else if (e.type === 'unpin') pins.delete(e.file);
        }
        for (const { pin, ts } of pins.values()) this.insertPin(id, pin, ts);
      }
      this.run('UPDATE threads SET board = 0, board_id = ? WHERE id = ?', id, id);
      moved++;
    }
    return moved;
  }

  /** False while old DM threads have not moved to the DM tables: no new DMs until they have. */
  readonly dmsReady: boolean;

  /**
   * DMs used to be threads with an agent waiting in them (threads.dm = 1). Their
   * people's messages move to new DMs with ids of their own (old DM threads with the
   * same people become one), their images are copied along, and the threads stay,
   * hidden: nobody can open them or anything in them again.
   */
  private moveDmThreads(): void {
    const groups = new Map<string, { people: string[]; createdAt: number; threads: string[] }>();
    for (const t of this.all('SELECT id, created_at FROM threads WHERE dm = 1 ORDER BY created_at')) {
      const people = this.peopleOfThread(t.id as string);
      if (people.length < 2 || people.some((e) => !isEmail(e))) continue;
      const key = dmKey(people);
      const g = groups.get(key) ?? { people, createdAt: Number(t.created_at), threads: [] };
      g.threads.push(t.id as string);
      groups.set(key, g);
    }
    for (const [key, g] of groups) {
      const dmId = `d_${randomBytes(6).toString('base64url')}`;
      const messages: Array<Omit<DmMessage, 'id' | 'dmId'> & { from: string }> = [];
      for (const threadId of g.threads) {
        const removed = new Set<number>();
        const edited = new Map<number, string>();
        for (const e of this.all("SELECT * FROM events WHERE thread_id = ? AND type = 'message_delivery' ORDER BY id", threadId).map(toEvent)) {
          if (e.type !== 'message_delivery') continue;
          if (e.state === 'removed') removed.add(e.messageId);
          if (e.state === 'edited' && e.text !== undefined) edited.set(e.messageId, e.text);
        }
        for (const e of this.all("SELECT * FROM events WHERE thread_id = ? AND type = 'message' ORDER BY id", threadId).map(toEvent)) {
          // People only: whatever an agent said in an old DM stays out, and so do taken-back messages.
          if (e.type !== 'message' || e.role !== 'user' || !e.by || removed.has(e.id)) continue;
          messages.push({ from: threadId, by: e.by, text: edited.get(e.id) ?? e.text, ...(e.attachments?.length ? { attachments: e.attachments } : {}), ts: e.ts });
        }
      }
      // Two old DMs merged: their messages in the order they were written.
      messages.sort((a, b) => a.ts - b.ts);
      const updatedAt = Math.max(g.createdAt, ...messages.map((m) => m.ts));
      this.run('INSERT INTO dms (id, key, created_at, updated_at) VALUES (?,?,?,?)', dmId, key, g.createdAt, updatedAt);
      for (const e of g.people) this.run('INSERT OR IGNORE INTO dm_people (dm_id, email) VALUES (?, ?)', dmId, e);
      for (const m of messages) {
        // Only the images of messages that moved are copied to the DM's folder.
        const attachments = (m.attachments ?? []).filter((a) => this.copyAttachment(m.from, dmId, a.file));
        this.run(
          'INSERT INTO dm_messages (dm_id, by_email, text, attachments, ts) VALUES (?,?,?,?,?)',
          dmId, m.by, m.text, attachments.length ? JSON.stringify(attachments) : null, m.ts,
        );
      }
    }
  }

  private copyAttachment(fromId: string, toId: string, file: string): boolean {
    if (!this.attachmentsDir || !/^[\w.-]+$/.test(file) || file.startsWith('.')) return false;
    const from = join(this.attachmentsDir, fromId, file);
    if (!existsSync(from)) return false;
    mkdirSync(join(this.attachmentsDir, toId), { recursive: true, mode: 0o700 });
    copyFileSync(from, join(this.attachmentsDir, toId, file));
    return true;
  }

  /** False while the Docs backfill has not completed: legacy draft Inbox items must stay. */
  readonly docsBackfilled: boolean;

  /** Runs fn in one transaction: all of its writes land, or none. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // No transaction left to roll back.
      }
      throw err;
    }
  }

  /**
   * Runs a data migration once, in one transaction, and records it only when it completed.
   * A failure rolls back and is retried on the next start.
   */
  private runOnce(name: string, fn: () => void): boolean {
    if (this.get('SELECT 1 FROM migrations WHERE name = ?', name)) return true;
    try {
      this.db.exec('BEGIN');
      fn();
      this.run('INSERT INTO migrations (name, done_at) VALUES (?, ?)', name, Date.now());
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // No transaction left to roll back.
      }
      console.error(`Migration ${name} failed; it runs again on the next start.`, err);
      return false;
    }
  }

  /**
   * For databases from before the Docs tab: every preview the owner was shown becomes a doc.
   * A preview links to an existing artifact only when exactly one artifact in its thread, made
   * before it, has the same content; otherwise it gets its own snapshot keyed by the event.
   */
  private backfillShownDocs(): void {
    const previews = this.all("SELECT e.id, e.thread_id, e.session_id, e.ts, e.body, s.role FROM events e LEFT JOIN sessions s ON s.id = e.session_id WHERE e.type = 'preview' ORDER BY e.id");
    for (const p of previews) {
      let body: { previewId?: string; title?: string; format?: DocFormat; content?: string; artifactId?: string };
      try {
        body = JSON.parse(String(p.body)) as typeof body;
      } catch {
        continue;
      }
      if (!body.content) continue;
      const threadId = p.thread_id as string;
      const ts = Number(p.ts);
      let artifactId: string | undefined;
      // Already linked (a build that recorded it): keep it when it really is in this thread.
      if (body.artifactId && this.get('SELECT 1 FROM artifacts WHERE id = ? AND thread_id = ?', body.artifactId, threadId)) {
        artifactId = body.artifactId;
      } else {
        // Only artifacts agents saved: never a snapshot this backfill made for another preview.
        const matches = this.all(
          "SELECT id FROM artifacts WHERE thread_id = ? AND content = ? AND created_at <= ? AND id NOT LIKE 'a-e%' LIMIT 2",
          threadId,
          body.content,
          ts,
        );
        if (matches.length === 1) artifactId = matches[0]!.id as string;
      }
      if (!artifactId) {
        // "a-": agents' artifacts are always "a_<random>", so a snapshot id can never clash.
        artifactId = `a-e${String(p.id)}`;
        this.run(
          'INSERT OR IGNORE INTO artifacts (id, thread_id, session_id, agent, title, format, content, created_at) VALUES (?,?,?,?,?,?,?,?)',
          artifactId,
          threadId,
          p.session_id as string,
          String(p.role ?? ''),
          body.title || 'Preview',
          body.format ?? 'markdown',
          body.content,
          ts,
        );
      }
      this.run('UPDATE artifacts SET shown_at = MAX(COALESCE(shown_at, 0), ?) WHERE id = ?', ts, artifactId);
      // The app links a preview to its doc by this id.
      if (body.artifactId !== artifactId) this.run('UPDATE events SET body = ? WHERE id = ?', JSON.stringify({ ...body, artifactId }), Number(p.id));
    }
  }

  /**
   * Compiled statements, by their SQL: the same few dozen queries run thousands of times (several
   * per thread for every state the app asks for), and compiling one costs more than running it.
   */
  private readonly statements = new Map<string, StatementSync>();
  private statement(sql: string): StatementSync {
    let st = this.statements.get(sql);
    if (!st) {
      // Bounded: a few queries are built per call (an IN list, a time zone), so their text varies.
      if (this.statements.size >= 400) this.statements.clear();
      st = this.db.prepare(sql);
      this.statements.set(sql, st);
    }
    return st;
  }
  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.statement(sql).all(...params) as Row[];
  }
  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.statement(sql).get(...params) as Row | undefined;
  }
  private run(sql: string, ...params: SQLInputValue[]): void {
    this.statement(sql).run(...params);
  }

  // Share links --------------------------------------------------------------

  shareOfThread(threadId: string): { token: string; sharedAt: number } | undefined {
    const r = this.get('SELECT token, shared_at FROM shares WHERE thread_id = ?', threadId);
    return r && { token: r.token as string, sharedAt: Number(r.shared_at) };
  }
  /** The snapshot behind a link, or undefined when there is no such link (any more). */
  shareByToken(token: string): { threadId: string; snapshot: string } | undefined {
    const r = this.get('SELECT thread_id, snapshot FROM shares WHERE token = ?', token);
    return r && { threadId: r.thread_id as string, snapshot: r.snapshot as string };
  }
  /** Creates the thread's link, or takes a new snapshot for the link it has (same token). */
  saveShare(threadId: string, newToken: string, snapshot: string, sharedAt: number, sharedBy: string | null): string {
    const token = this.shareOfThread(threadId)?.token ?? newToken;
    this.run(
      'INSERT INTO shares (token, thread_id, snapshot, shared_at, shared_by) VALUES (?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET snapshot = excluded.snapshot, shared_at = excluded.shared_at, shared_by = excluded.shared_by',
      token, threadId, snapshot, sharedAt, sharedBy,
    );
    return token;
  }
  deleteShare(threadId: string): void {
    this.run('DELETE FROM shares WHERE thread_id = ?', threadId);
  }

  /** The link of a doc (all versions in its thread share one), if it is shared. */
  docShareOfThread(threadId: string): { token: string; docId: string; sharedAt: number } | undefined {
    const r = this.get('SELECT token, doc_id, shared_at FROM doc_shares WHERE thread_id = ?', threadId);
    return r && { token: r.token as string, docId: r.doc_id as string, sharedAt: Number(r.shared_at) };
  }
  docShareByToken(token: string): { threadId: string; snapshot: string } | undefined {
    const r = this.get('SELECT thread_id, snapshot FROM doc_shares WHERE token = ?', token);
    return r && { threadId: r.thread_id as string, snapshot: r.snapshot as string };
  }
  /** Creates the doc's link, or points the link it has (same token) at this version. */
  saveDocShare(threadId: string, docId: string, newToken: string, snapshot: string, sharedAt: number, sharedBy: string | null): string {
    const token = this.docShareOfThread(threadId)?.token ?? newToken;
    this.run(
      'INSERT INTO doc_shares (token, thread_id, doc_id, snapshot, shared_at, shared_by) VALUES (?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET doc_id = excluded.doc_id, snapshot = excluded.snapshot, shared_at = excluded.shared_at, shared_by = excluded.shared_by',
      token, threadId, docId, snapshot, sharedAt, sharedBy,
    );
    return token;
  }
  deleteDocShare(threadId: string): void {
    this.run('DELETE FROM doc_shares WHERE thread_id = ?', threadId);
  }

  // People (team server) -----------------------------------------------------

  addThreadPerson(threadId: string, email: string): void {
    this.run('INSERT OR IGNORE INTO thread_people (thread_id, email) VALUES (?, ?)', threadId, email.toLowerCase());
    this.run('DELETE FROM thread_left WHERE thread_id = ? AND email = ?', threadId, email.toLowerCase());
  }
  /** Leave a thread: out of its people, and marked as left (which also outweighs having started it). */
  removeThreadPerson(threadId: string, email: string): void {
    this.transaction(() => {
      this.run('DELETE FROM thread_people WHERE thread_id = ? AND email = ?', threadId, email.toLowerCase());
      this.run('INSERT OR IGNORE INTO thread_left (thread_id, email) VALUES (?, ?)', threadId, email.toLowerCase());
    });
  }
  leftOfThread(threadId: string): string[] {
    return this.all('SELECT email FROM thread_left WHERE thread_id = ? ORDER BY rowid', threadId).map((r) => r.email as string);
  }
  /** An old DM thread (from before DMs were their own thing): hidden from everyone. */
  isDmThread(threadId: string): boolean {
    return Boolean(this.get('SELECT dm FROM threads WHERE id = ?', threadId)?.dm);
  }
  peopleOfThread(threadId: string): string[] {
    return this.all('SELECT email FROM thread_people WHERE thread_id = ? ORDER BY rowid', threadId).map((r) => r.email as string);
  }
  touchPerson(email: string, now = Date.now()): void {
    this.run(
      'INSERT INTO people (email, first_seen, last_seen) VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET last_seen = excluded.last_seen',
      email.toLowerCase(), now, now,
    );
  }
  /** Everyone who has signed in, most recently seen first. */
  people(): string[] {
    return this.all('SELECT email FROM people ORDER BY last_seen DESC').map((r) => r.email as string);
  }
  /**
   * Threads from before people were recorded belong to whoever ran Crew then:
   * the first admin. Returns how many were claimed.
   */
  claimUnownedThreads(email: string): number {
    const ids = this.all('SELECT id FROM threads WHERE created_by IS NULL').map((r) => r.id as string);
    if (!ids.length) return 0;
    this.transaction(() => {
      this.run('UPDATE threads SET created_by = ? WHERE created_by IS NULL', email.toLowerCase());
      for (const id of ids) this.addThreadPerson(id, email);
    });
    return ids.length;
  }

  // Direct messages ----------------------------------------------------------

  /** The DM between exactly these people, made if there is none. */
  dmFor(emails: string[], newId: () => string, now = Date.now()): Dm {
    const key = dmKey(emails);
    let id = this.get('SELECT id FROM dms WHERE key = ?', key)?.id as string | undefined;
    if (!id) {
      id = newId();
      this.run('INSERT INTO dms (id, key, created_at, updated_at) VALUES (?,?,?,?)', id, key, now, now);
      for (const e of new Set(emails.map((x) => x.toLowerCase()))) this.run('INSERT INTO dm_people (dm_id, email) VALUES (?, ?)', id, e);
    }
    return this.dm(id)!;
  }
  dm(id: string): Dm | undefined {
    const r = this.get('SELECT * FROM dms WHERE id = ?', id);
    if (!r) return undefined;
    const last = this.get('SELECT * FROM dm_messages WHERE dm_id = ? ORDER BY id DESC LIMIT 1', id);
    return {
      id,
      people: this.dmPeople(id),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      ...(last ? { last: { by: last.by_email as string, text: last.text as string, ts: Number(last.ts) } } : {}),
    };
  }
  dmPeople(id: string): string[] {
    return this.all('SELECT email FROM dm_people WHERE dm_id = ? ORDER BY email', id).map((r) => r.email as string);
  }
  /** Someone's DMs, most recent first. Ones without a message yet are left out. */
  dmsOf(email: string): Dm[] {
    const rows = this.all(
      `SELECT d.id, d.created_at, d.updated_at,
              m.by_email AS last_by, m.text AS last_text, m.ts AS last_ts
         FROM dms d
         JOIN dm_people p ON p.dm_id = d.id
         JOIN dm_messages m ON m.id = (SELECT MAX(id) FROM dm_messages WHERE dm_id = d.id)
        WHERE p.email = ?
        ORDER BY d.updated_at DESC`,
      email.toLowerCase(),
    );
    if (!rows.length) return [];
    const peopleByDm = new Map<string, string[]>();
    for (const r of this.all(
      'SELECT dm_id, email FROM dm_people WHERE dm_id IN (SELECT dm_id FROM dm_people WHERE email = ?) ORDER BY email',
      email.toLowerCase(),
    )) {
      const dmId = r.dm_id as string;
      const list = peopleByDm.get(dmId);
      if (list) list.push(r.email as string);
      else peopleByDm.set(dmId, [r.email as string]);
    }
    return rows.map((r) => {
      const id = r.id as string;
      return {
        id,
        people: peopleByDm.get(id) ?? [],
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
        last: { by: r.last_by as string, text: r.last_text as string, ts: Number(r.last_ts) },
      };
    });
  }
  /** A DM's messages, oldest first: the latest `limit`, or the ones before message `before`. */
  dmMessages(id: string, limit = 200, before = Number.MAX_SAFE_INTEGER): DmMessage[] {
    return this.all('SELECT * FROM dm_messages WHERE dm_id = ? AND id < ? ORDER BY id DESC LIMIT ?', id, before, limit).map(toDmMessage).reverse();
  }
  /** The message this person already sent with this client id (a retried send). */
  dmMessageByClientId(dmId: string, by: string, clientId: string): DmMessage | undefined {
    const r = this.get('SELECT * FROM dm_messages WHERE dm_id = ? AND by_email = ? AND client_id = ?', dmId, by, clientId);
    return r && toDmMessage(r);
  }
  insertDmMessage(m: Omit<DmMessage, 'id'>, clientId?: string): DmMessage {
    const r = this.statement('INSERT INTO dm_messages (dm_id, by_email, text, attachments, ts, client_id) VALUES (?,?,?,?,?,?)')
      .run(m.dmId, m.by, m.text, m.attachments?.length ? JSON.stringify(m.attachments) : null, m.ts, clientId ?? null);
    this.run('UPDATE dms SET updated_at = MAX(updated_at, ?) WHERE id = ?', m.ts, m.dmId);
    return { ...m, id: Number(r.lastInsertRowid) };
  }

  // Threads ------------------------------------------------------------------

  insertThread(t: Omit<Thread, 'roles' | 'statusText' | 'usage'>): void {
    this.run(
      'INSERT INTO threads (id, title, status, root_session_id, created_at, updated_at, archived, benched, created_by, board_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
      t.id, t.title, t.status, t.rootSessionId, t.createdAt, t.updatedAt, t.archived ? 1 : 0, JSON.stringify(t.benched), t.createdBy ?? null, t.boardId ?? null,
    );
    if (t.createdBy) this.addThreadPerson(t.id, t.createdBy);
  }
  thread(id: string): Omit<Thread, 'roles' | 'statusText' | 'usage'> | undefined {
    const r = this.get('SELECT * FROM threads WHERE id = ?', id);
    return r && toThread(r);
  }
  threads(): Omit<Thread, 'roles' | 'statusText' | 'usage'>[] {
    // Old DM threads are left out: their messages moved to the DM tables.
    return this.all('SELECT * FROM threads WHERE dm = 0 ORDER BY updated_at DESC').map(toThread);
  }
  activeThreads(): Omit<Thread, 'roles' | 'statusText' | 'usage'>[] {
    return this.all('SELECT * FROM threads WHERE dm = 0 AND archived = 0 ORDER BY updated_at DESC').map(toThread);
  }
  recentDoneThreads(limit = 200): Omit<Thread, 'roles' | 'statusText' | 'usage'>[] {
    return this.all('SELECT * FROM threads WHERE dm = 0 AND archived = 1 ORDER BY updated_at DESC LIMIT ?', limit).map(toThread);
  }
  /** The threads started from a board, open and done, the most recently changed first. */
  threadsOfBoard(boardId: string, limit = 200): Omit<Thread, 'roles' | 'statusText' | 'usage'>[] {
    return this.all('SELECT * FROM threads WHERE board_id = ? AND dm = 0 ORDER BY updated_at DESC LIMIT ?', boardId, limit).map(toThread);
  }

  // Boards -------------------------------------------------------------------

  insertBoard(b: BoardRow): void {
    this.run(
      'INSERT INTO boards (id, title, created_by, created_at, updated_at, closed_at) VALUES (?,?,?,?,?,?)',
      b.id, b.title, b.createdBy, b.createdAt, b.updatedAt, b.closedAt,
    );
  }
  board(id: string): BoardRow | undefined {
    const r = this.get('SELECT * FROM boards WHERE id = ?', id);
    return r && toBoard(r);
  }
  /** Open boards, or (closed) every closed one; the most recently changed first. */
  boards(opts: { closed?: boolean } = {}): BoardRow[] {
    return this.all(`SELECT * FROM boards WHERE closed_at IS ${opts.closed ? 'NOT ' : ''}NULL ORDER BY updated_at DESC`).map(toBoard);
  }
  updateBoard(id: string, patch: { title?: string; closedAt?: number | null }, ts = Date.now()): BoardRow {
    const b = this.board(id);
    if (!b) throw new Error(`No board ${id}`);
    const next = { ...b, ...patch, updatedAt: Math.max(b.updatedAt, ts) };
    this.run('UPDATE boards SET title = ?, closed_at = ?, updated_at = ? WHERE id = ?', next.title, next.closedAt, next.updatedAt, id);
    return next;
  }
  /** A board's pins as they stand, oldest first. */
  pinsOf(boardId: string): Pin[] {
    return this.all('SELECT * FROM board_pins WHERE board_id = ? ORDER BY rowid', boardId).map(toPin);
  }
  insertPin(boardId: string, pin: Pin, ts = Date.now()): void {
    this.run(
      'INSERT OR REPLACE INTO board_pins (board_id, file, name, mime, size, source, by_email, pinned_at) VALUES (?,?,?,?,?,?,?,?)',
      boardId, pin.file, pin.name, pin.mime, pin.size, pin.source ? JSON.stringify(pin.source) : null, pin.by ?? null, ts,
    );
  }
  /** Takes a pin off; false when it was not on the board. */
  deletePin(boardId: string, file: string): boolean {
    return Number(this.statement('DELETE FROM board_pins WHERE board_id = ? AND file = ?').run(boardId, file).changes) > 0;
  }
  /** Per board: how many pins, and the newest `cover` of them (newest first). */
  boardCovers(ids: string[], cover: number): Map<string, { count: number; cover: Attachment[] }> {
    const out = new Map<string, { count: number; cover: Attachment[] }>();
    const CHUNK = 400;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const ph = chunk.map(() => '?').join(',');
      for (const r of this.all(`SELECT board_id, COUNT(*) AS n FROM board_pins WHERE board_id IN (${ph}) GROUP BY board_id`, ...chunk)) {
        out.set(r.board_id as string, { count: Number(r.n), cover: [] });
      }
      for (const r of this.all(
        `SELECT * FROM (SELECT p.*, ROW_NUMBER() OVER (PARTITION BY board_id ORDER BY rowid DESC) AS k FROM board_pins p WHERE board_id IN (${ph})) WHERE k <= ? ORDER BY board_id, k`,
        ...chunk,
        cover,
      )) {
        const { file, name, mime, size } = toPin(r);
        out.get(r.board_id as string)?.cover.push({ file, name, mime, size });
      }
    }
    return out;
  }

  /**
   * Batched metadata lookup for a list of threads (used by GET /api/state): replaces
   * 6+ per-thread SQLite queries with a fixed handful of chunked IN queries.
   */
  batchThreadMeta(threads: Array<Omit<Thread, 'roles' | 'statusText' | 'usage'>>): {
    sessions: Map<string, SessionRow[]>;
    latestWork: Map<string, CrewEventBody>;
    usage: Map<string, Usage>;
    people: Map<string, string[]>;
    left: Map<string, string[]>;
    held: Map<string, CrewEvent[]>;
  } {
    const sessions = new Map<string, SessionRow[]>();
    const latestWork = new Map<string, CrewEventBody>();
    const usage = new Map<string, Usage>();
    const people = new Map<string, string[]>();
    const left = new Map<string, string[]>();
    const held = new Map<string, CrewEvent[]>();
    if (!threads.length) return { sessions, latestWork, usage, people, left, held };

    const CHUNK = 400;
    const allIds = threads.map((t) => t.id);
    const idleThreads = threads.filter((t) => t.status === 'idle');
    const idleRootByThread = new Map(idleThreads.map((t) => [t.id, t.rootSessionId]));

    for (let i = 0; i < allIds.length; i += CHUNK) {
      const chunk = allIds.slice(i, i + CHUNK);
      const ph = chunk.map(() => '?').join(',');
      for (const r of this.all(`SELECT s.*, CASE WHEN s.status = 'running' THEN
          (SELECT body FROM events WHERE session_id = s.id AND type IN ('tool_call','subagent_started') ORDER BY id DESC LIMIT 1)
          END AS last_work FROM sessions s WHERE thread_id IN (${ph}) ORDER BY created_at`, ...chunk)) {
        const s = toSession(r);
        if (r.last_work) latestWork.set(s.id, JSON.parse(r.last_work as string) as CrewEventBody);
        const list = sessions.get(s.threadId);
        if (list) list.push(s);
        else sessions.set(s.threadId, [s]);
      }
      for (const r of this.all(
        `SELECT thread_id, SUM(cost_usd) AS cost, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
          SUM(CASE WHEN cost_usd IS NULL THEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) ELSE 0 END) AS unpriced
         FROM turns WHERE thread_id IN (${ph}) GROUP BY thread_id`,
        ...chunk,
      )) {
        usage.set(r.thread_id as string, {
          costUsd: r.cost == null ? null : Number(r.cost),
          inputTokens: Number(r.input ?? 0),
          outputTokens: Number(r.output ?? 0),
          unpricedTokens: Number(r.unpriced ?? 0),
        });
      }
      for (const r of this.all(`SELECT thread_id, email FROM thread_people WHERE thread_id IN (${ph}) ORDER BY rowid`, ...chunk)) {
        const tid = r.thread_id as string;
        const list = people.get(tid);
        if (list) list.push(r.email as string);
        else people.set(tid, [r.email as string]);
      }
      for (const r of this.all(`SELECT thread_id, email FROM thread_left WHERE thread_id IN (${ph}) ORDER BY rowid`, ...chunk)) {
        const tid = r.thread_id as string;
        const list = left.get(tid);
        if (list) list.push(r.email as string);
        else left.set(tid, [r.email as string]);
      }
    }

    if (idleThreads.length) {
      const idleIds = idleThreads.map((t) => t.id);
      const rawHeld = new Map<string, CrewEvent[]>();
      for (let i = 0; i < idleIds.length; i += CHUNK) {
        const chunk = idleIds.slice(i, i + CHUNK);
        const ph = chunk.map(() => '?').join(',');
        for (const r of this.all(`SELECT * FROM events WHERE thread_id IN (${ph}) AND ${HELD} ORDER BY id`, ...chunk)) {
          const e = toEvent(r);
          if (e.sessionId !== idleRootByThread.get(e.threadId)) continue;
          const list = rawHeld.get(e.threadId);
          if (list) list.push(e);
          else rawHeld.set(e.threadId, [e]);
        }
      }
      if (rawHeld.size) {
        const heldThreadIds = [...rawHeld.keys()];
        for (let i = 0; i < heldThreadIds.length; i += CHUNK) {
          const chunk = heldThreadIds.slice(i, i + CHUNK);
          const ph = chunk.map(() => '?').join(',');
          const lastDelivery = new Map<number, string>();
          for (const r of this.all(`SELECT * FROM events WHERE thread_id IN (${ph}) AND type = 'message_delivery' ORDER BY id`, ...chunk)) {
            const e = toEvent(r);
            if (e.type === 'message_delivery' && e.sessionId === idleRootByThread.get(e.threadId)) {
              lastDelivery.set(e.messageId, e.state);
            }
          }
          for (const tid of chunk) {
            const kept = (rawHeld.get(tid) ?? []).filter((e) => {
              const st = lastDelivery.get(e.id);
              return st === undefined || st === 'rehold';
            });
            if (kept.length) held.set(tid, kept);
          }
        }
      }
    }

    return { sessions, latestWork, usage, people, left, held };
  }
  setThreadTitle(id: string, title: string): Omit<Thread, 'roles' | 'statusText' | 'usage'> {
    const t = this.thread(id);
    if (!t) throw new Error(`No thread ${id}`);
    this.run('UPDATE threads SET title = ? WHERE id = ?', title, id);
    return { ...t, title };
  }
  updateThread(id: string, patch: Partial<Pick<Thread, 'title' | 'status' | 'archived'>>): Omit<Thread, 'roles' | 'statusText' | 'usage'> {
    const t = this.thread(id);
    if (!t) throw new Error(`No thread ${id}`);
    const next = { ...t, ...patch, updatedAt: Date.now() };
    this.run(
      'UPDATE threads SET title = ?, status = ?, archived = ?, updated_at = ? WHERE id = ?',
      next.title, next.status, next.archived ? 1 : 0, next.updatedAt, id,
    );
    return next;
  }

  /** Tools the owner allowed for the rest of this thread, as `agent:tool`; `*` is every tool. */
  allowedTools(threadId: string): string[] {
    return parseList(this.get('SELECT allowed_tools FROM threads WHERE id = ?', threadId)?.allowed_tools);
  }
  allowTool(threadId: string, key: string): void {
    const list = this.allowedTools(threadId);
    if (list.includes(key)) return;
    this.run('UPDATE threads SET allowed_tools = ? WHERE id = ?', JSON.stringify([...list, key]), threadId);
  }

  // Sessions -----------------------------------------------------------------

  insertSession(s: SessionRow): void {
    this.run(
      `INSERT INTO sessions (id, thread_id, role, engine, model, reasoning, status, engine_session_id, engine_session_started,
        parent_session_id, depth, workdir, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      s.id, s.threadId, s.role, s.engine, s.model, s.reasoning ?? null, s.status, s.engineSessionId, s.engineSessionStarted ? 1 : 0,
      s.parentSessionId, s.depth, s.workdir, s.createdAt, s.updatedAt,
    );
  }
  session(id: string): SessionRow | undefined {
    const r = this.get('SELECT * FROM sessions WHERE id = ?', id);
    return r && toSession(r);
  }
  sessionsOfThread(threadId: string): SessionRow[] {
    return this.all('SELECT * FROM sessions WHERE thread_id = ? ORDER BY created_at', threadId).map(toSession);
  }
  activeSessionDetails() {
    return this.all(
      `SELECT s.*, t.title,
              (SELECT MAX(started_at) FROM turns WHERE session_id = s.id) AS since,
              (SELECT body FROM events WHERE session_id = s.id AND type IN ('tool_call','message','subagent_started') ORDER BY id DESC LIMIT 1) AS last_event
         FROM sessions s JOIN threads t ON t.id = s.thread_id
        WHERE s.status IN ('running','queued','interrupted') ORDER BY s.updated_at DESC`,
    ).map((r) => ({
      session: toSession(r),
      title: String(r.title),
      since: Number(r.since ?? r.updated_at),
      last: r.last_event ? JSON.parse(r.last_event as string) as CrewEventBody : undefined,
    }));
  }
  sessionsWithStatus(...statuses: SessionStatus[]): SessionRow[] {
    return this.all(
      `SELECT * FROM sessions WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY updated_at DESC`,
      ...statuses,
    ).map(toSession);
  }
  updateSession(
    id: string,
    patch: Partial<Pick<SessionRow, 'status' | 'engineSessionId' | 'engineSessionStarted' | 'model'>>,
  ): SessionRow {
    const s = this.session(id);
    if (!s) throw new Error(`No session ${id}`);
    const next = { ...s, ...patch, updatedAt: Date.now() };
    this.run(
      'UPDATE sessions SET status = ?, engine_session_id = ?, engine_session_started = ?, model = ?, updated_at = ? WHERE id = ?',
      next.status, next.engineSessionId, next.engineSessionStarted ? 1 : 0, next.model, next.updatedAt, id,
    );
    return next;
  }

  // Turns --------------------------------------------------------------------

  insertTurn(t: Turn): void {
    this.run(
      `INSERT INTO turns (id, session_id, thread_id, prompt, status, caller_session_id, result, error, started_at, ended_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      t.id, t.sessionId, t.threadId, t.prompt, t.status, t.callerSessionId, t.result, t.error, t.startedAt, t.endedAt,
    );
  }
  turn(id: string): Turn | undefined {
    const r = this.get('SELECT * FROM turns WHERE id = ?', id);
    return r && toTurn(r);
  }
  turnsOfThread(threadId: string): Turn[] {
    return this.all('SELECT * FROM turns WHERE thread_id = ? ORDER BY started_at', threadId).map(toTurn);
  }
  turnsWithStatus(status: TurnStatus): Turn[] {
    return this.all('SELECT * FROM turns WHERE status = ?', status).map(toTurn);
  }
  lastTurnOfSession(sessionId: string): Turn | undefined {
    const r = this.get('SELECT * FROM turns WHERE session_id = ? ORDER BY started_at DESC LIMIT 1', sessionId);
    return r && toTurn(r);
  }
  setTurnPid(id: string, pid: number): void {
    this.run('UPDATE turns SET pid = ? WHERE id = ?', pid, id);
  }
  turnPid(id: string): number | null {
    const r = this.get('SELECT pid FROM turns WHERE id = ?', id);
    return r?.pid == null ? null : Number(r.pid);
  }
  finishTurn(id: string, status: TurnStatus, result: string | null, error: string | null, usage?: Usage): Turn {
    this.run(
      'UPDATE turns SET status = ?, result = ?, error = ?, ended_at = ?, cost_usd = ?, input_tokens = ?, cached_input_tokens = ?, output_tokens = ? WHERE id = ?',
      status, result, error, Date.now(), usage?.costUsd ?? null, usage?.inputTokens ?? null, usage?.cachedInputTokens ?? null, usage?.outputTokens ?? null, id,
    );
    return this.turn(id)!;
  }
  /**
   * Prices Antigravity and Codex turns that have tokens but no cost because they finished
   * while no price list was in. Only turns with cached_input_tokens: older rows can hold a
   * resumed Antigravity conversation's whole usage and no cache reads, so they stay unpriced.
   */
  priceUnpricedTurns(costOf: (model: string, u: Pick<Usage, 'inputTokens' | 'cachedInputTokens' | 'outputTokens'>) => number | null): number {
    const rows = this.all(
      `SELECT t.id, t.input_tokens AS input, t.cached_input_tokens AS cached, t.output_tokens AS output, s.model FROM turns t JOIN sessions s ON s.id = t.session_id
       WHERE t.cost_usd IS NULL AND t.cached_input_tokens IS NOT NULL AND s.engine IN ('antigravity', 'codex') AND (COALESCE(t.input_tokens, 0) + COALESCE(t.output_tokens, 0)) > 0`,
    );
    let priced = 0;
    for (const r of rows) {
      const cost = costOf(String(r.model), { inputTokens: Number(r.input ?? 0), cachedInputTokens: Number(r.cached ?? 0), outputTokens: Number(r.output ?? 0) });
      if (cost === null) continue;
      this.run('UPDATE turns SET cost_usd = ? WHERE id = ? AND cost_usd IS NULL', cost, String(r.id));
      priced++;
    }
    return priced;
  }
  /** Everything the thread's turns used, all agents together. */
  usageOfThread(threadId: string): Usage {
    const r = this.get(
      `SELECT SUM(cost_usd) AS cost, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
        SUM(CASE WHEN cost_usd IS NULL THEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) ELSE 0 END) AS unpriced
       FROM turns WHERE thread_id = ?`,
      threadId,
    );
    return {
      costUsd: r?.cost == null ? null : Number(r.cost),
      inputTokens: Number(r?.input ?? 0),
      outputTokens: Number(r?.output ?? 0),
      unpricedTokens: Number(r?.unpriced ?? 0),
    };
  }

  /**
   * Spend and work per day for the last `days` days (today included), with days
   * in the owner's time zone: `tzOffsetMin` is their Date#getTimezoneOffset().
   */
  spend(days: number, tzOffsetMin: number, now = Date.now()): SpendResponse {
    const DAY = 86_400_000;
    const shift = -tzOffsetMin * 60_000;
    const todayStart = Math.floor((now + shift) / DAY) * DAY - shift;
    const since = todayStart - (days - 1) * DAY;
    const day = `date((t.started_at + ${shift}) / 1000, 'unixepoch')`;
    const sums = `COALESCE(SUM(t.cost_usd), 0) AS cost,
        COALESCE(SUM(t.input_tokens), 0) AS input, COALESCE(SUM(t.output_tokens), 0) AS output,
        COALESCE(SUM(CASE WHEN t.cost_usd IS NULL THEN COALESCE(t.input_tokens, 0) + COALESCE(t.output_tokens, 0) ELSE 0 END), 0) AS unpriced,
        COUNT(*) AS turns, COUNT(DISTINCT t.thread_id) AS threads,
        COALESCE(SUM(CASE WHEN t.caller_session_id IS NULL AND t.ended_at IS NOT NULL THEN t.ended_at - t.started_at ELSE 0 END), 0) AS work`;
    // Turns that never reached an agent (saved prompts, queued messages) did no work.
    const worked = `t.started_at >= ? AND (t.ended_at IS NULL OR t.ended_at > t.started_at OR t.cost_usd IS NOT NULL OR t.input_tokens IS NOT NULL)`;
    const totals = (r: Row | undefined) => ({
      costUsd: Number(r?.cost ?? 0),
      tokens: Number(r?.input ?? 0) + Number(r?.output ?? 0),
      unpricedTokens: Number(r?.unpriced ?? 0),
      turns: Number(r?.turns ?? 0),
      threads: Number(r?.threads ?? 0),
      workMs: Number(r?.work ?? 0),
    });
    const byDay = new Map(
      this.all(`SELECT ${day} AS day, ${sums} FROM turns t WHERE ${worked} GROUP BY day`, since).map((r) => [String(r.day), totals(r)]),
    );
    const out: SpendDay[] = [];
    for (let i = 0; i < days; i++) {
      const date = new Date(since + i * DAY + shift).toISOString().slice(0, 10);
      out.push({ date, ...(byDay.get(date) ?? totals(undefined)) });
    }
    const agents = this.all(
      `SELECT s.role AS role, ${sums} FROM turns t JOIN sessions s ON s.id = t.session_id WHERE ${worked}
       GROUP BY s.role ORDER BY cost DESC, input + output DESC`,
      since,
    ).map((r) => {
      const { costUsd, tokens, unpricedTokens, turns } = totals(r);
      return { role: String(r.role), costUsd, tokens, unpricedTokens, turns };
    });
    const all = this.get(`SELECT ${sums} FROM turns t WHERE ${worked}`, since);
    return {
      days: out,
      agents,
      totals: { ...totals(all), inputTokens: Number(all?.input ?? 0), outputTokens: Number(all?.output ?? 0) },
    };
  }

  // Events -------------------------------------------------------------------

  insertEvent(e: CrewEventBody & Omit<EventBase, 'id'>): CrewEvent {
    const { threadId, sessionId, turnId, ts, ...body } = e;
    const res = this.statement('INSERT INTO events (thread_id, session_id, turn_id, type, body, ts) VALUES (?,?,?,?,?,?)')
      .run(threadId, sessionId, turnId, body.type, JSON.stringify(body), ts);
    return { ...e, id: Number(res.lastInsertRowid) } as CrewEvent;
  }
  eventsOfThread(threadId: string): CrewEvent[] {
    return this.all('SELECT * FROM events WHERE thread_id = ? ORDER BY id', threadId).map(toEvent);
  }
  /** Moves a thread up its list (something happened in it), without changing anything else. */
  touchThread(id: string, ts = Date.now()): void {
    this.run('UPDATE threads SET updated_at = MAX(updated_at, ?) WHERE id = ?', ts, id);
  }
  /**
   * Messages containing `q`, newest first: in threads, and in the DMs `email` is in. At most one
   * per thread or DM, `limit` in all. A queued message counts with its edited text, and not once it
   * was taken back. LIKE folds case for ASCII only; the caller checks access to threads.
   */
  searchMessages(
    q: string,
    email: string | null,
    limit = 20,
  ): Array<{ kind: 'thread' | 'dm'; id: string; by: string; text: string; ts: number }> {
    const like = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    // Event bodies are JSON: a quote in the words is \" there.
    const inJson = like(JSON.stringify(q).slice(1, -1));
    const needle = q.toLowerCase();
    type Hit = { kind: 'thread' | 'dm'; id: string; by: string; text: string; ts: number };
    const hits = new Map<string, Hit>();

    // Messages, and edits of queued ones, that contain the words; newest first, a page at a time
    // until `limit` threads are found (old edits and taken-back messages are skipped below).
    const page = (before: number) =>
      this.all(
        `SELECT id, thread_id, session_id, type, body, ts FROM events
         WHERE id < ? AND (type = 'message' OR (type = 'message_delivery' AND body LIKE '%"state":"edited"%')) AND body LIKE ? ESCAPE '\\'
         ORDER BY id DESC LIMIT 500`,
        before,
        inJson,
      );
    // Up to 10 pages (5000 matching rows): enough for any real history, and a bound on the work.
    for (let before = Number.MAX_SAFE_INTEGER, pages = 0; pages < 10 && hits.size < limit; pages++) {
      const rows = page(before);
      if (!rows.length) break;
      before = rows[rows.length - 1]!.id as number;
      // What became of queued messages in those threads: the latest edit, or taken back.
      const threadIds = [...new Set(rows.map((r) => r.thread_id as string))].filter((id) => !hits.has(`thread:${id}`));
      const fate = new Map<number, { removed?: boolean; editId?: number; text?: string }>();
      if (threadIds.length) {
        const changes = this.all(
          `SELECT id, body FROM events WHERE type = 'message_delivery' AND thread_id IN (${threadIds.map(() => '?').join(',')})
           AND (body LIKE '%"state":"edited"%' OR body LIKE '%"state":"removed"%') ORDER BY id`,
          ...threadIds,
        );
        for (const c of changes) {
          const d = JSON.parse(c.body as string) as { messageId: number; state: string; text?: string };
          const f = fate.get(d.messageId) ?? {};
          fate.set(d.messageId, d.state === 'removed' ? { ...f, removed: true } : { ...f, editId: c.id as number, text: d.text });
        }
      }
      for (const r of rows) {
        const id = r.thread_id as string;
        if (hits.has(`thread:${id}`)) continue;
        const body = JSON.parse(r.body as string) as { role?: string; text?: string; from?: string; by?: string; messageId?: number };
        // The message this row is about, and its words now.
        const messageId = r.type === 'message' ? (r.id as number) : body.messageId!;
        const f = fate.get(messageId);
        if (f?.removed) continue;
        if (r.type === 'message_delivery' && f?.editId !== r.id) continue; // an older edit
        if (r.type === 'message' && f?.editId !== undefined) continue; // the words before an edit
        const text = r.type === 'message' ? body.text : f?.text;
        // The JSON can match on a key or an escape; the words themselves must.
        if (typeof text !== 'string' || !text.toLowerCase().includes(needle)) continue;
        type Author = { role?: string; from?: string; by?: string; sessionId?: string };
        const message: Author | undefined = r.type === 'message' ? { ...body, sessionId: r.session_id as string } : (this.event(messageId) as Author | undefined);
        if (!message) continue;
        const sessionId = message.sessionId ?? '';
        // Who wrote it: a person (email, or "you" on a Mac), or an agent (its role).
        const by =
          message.role === 'user'
            ? (message.by ?? (message.from && message.from !== 'owner' ? message.from : 'you'))
            : (this.session(sessionId)?.role ?? '');
        hits.set(`thread:${id}`, { kind: 'thread', id, by, text, ts: r.ts as number });
      }
    }

    // DMs: only the ones `email` is in, so other people's cannot crowd them out.
    const dms = email
      ? this.all(
          `SELECT m.dm_id, m.by_email, m.text, m.ts FROM dm_messages m
           JOIN dm_people p ON p.dm_id = m.dm_id AND p.email = ?
           WHERE m.text LIKE ? ESCAPE '\\' ORDER BY m.id DESC LIMIT 500`,
          email.toLowerCase(),
          like(q),
        )
      : [];
    for (const r of dms) {
      const id = r.dm_id as string;
      if (hits.has(`dm:${id}`)) continue;
      hits.set(`dm:${id}`, { kind: 'dm', id, by: r.by_email as string, text: r.text as string, ts: r.ts as number });
    }
    return [...hits.values()].sort((a, b) => b.ts - a.ts).slice(0, limit);
  }

  lastEventOfSession(sessionId: string, types: string[]): CrewEvent | undefined {
    const r = this.get(
      `SELECT * FROM events WHERE session_id = ? AND type IN (${types.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`,
      sessionId, ...types,
    );
    return r && toEvent(r);
  }

  // Inbox --------------------------------------------------------------------

  insertInbox(i: InboxItem): void {
    this.run(
      'INSERT INTO inbox (id, thread_id, session_id, kind, role, preview_id, url, choices, title, body, status, created_at, for_email, by_email) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      i.id, i.threadId, i.sessionId, i.kind, i.role, i.previewId ?? null, i.url ?? null,
      i.options?.length
        ? JSON.stringify({ options: i.options, recommended: i.recommended, multiSelect: i.multiSelect })
        : i.askEveryTime
          ? JSON.stringify({ askEveryTime: true })
          : null,
      i.title, i.body, i.status, i.createdAt, i.for ?? null, i.by ?? null,
    );
  }
  /** Open mentions of one person in one thread. */
  openMentions(threadId: string, email: string): InboxItem[] {
    return this.all("SELECT * FROM inbox WHERE thread_id = ? AND kind = 'mention' AND for_email = ? AND status = 'open'", threadId, email).map(toInbox);
  }
  /**
   * Messages held for a session: people tagged each other, so the agent waits.
   * Not yet released (by a reply, a message to the agent, or Go ahead) or taken back.
   */
  heldMessages(threadId: string, sessionId: string): CrewEvent[] {
    const held = this.all(
      `SELECT * FROM events WHERE thread_id = ? AND session_id = ? AND ${HELD} ORDER BY id`,
      threadId, sessionId,
    ).map(toEvent);
    if (!held.length) return [];
    // A held message is released (or taken back) by a later delivery event; 'rehold'
    // puts it back when the message that carried it to the agent was taken back.
    const last = new Map<number, string>();
    for (const e of this.all("SELECT * FROM events WHERE thread_id = ? AND session_id = ? AND type = 'message_delivery' ORDER BY id", threadId, sessionId).map(toEvent)) {
      if (e.type === 'message_delivery') last.set(e.messageId, e.state);
    }
    return held.filter((e) => {
      const state = last.get(e.id);
      return state === undefined || state === 'rehold';
    });
  }
  /**
   * Owner messages a queued turn was to deliver: sent with it, or requeued into it after
   * the turn they were steered into ended. Not the ones already read or taken back.
   */
  messagesOfQueuedTurn(sessionId: string, turnId: string): number[] {
    const ids = this.all(
      `SELECT id FROM events WHERE session_id = ? AND type = 'message' AND turn_id = ? AND json_extract(body, '$.delivery') = 'queue'
       UNION SELECT json_extract(body, '$.messageId') AS id FROM events
       WHERE session_id = ? AND type = 'message_delivery' AND json_extract(body, '$.state') = 'requeued' AND json_extract(body, '$.nextTurnId') = ?`,
      sessionId, turnId, sessionId, turnId,
    ).map((r) => Number(r.id));
    if (!ids.length) return [];
    const settled = new Set(
      this.all(
        `SELECT json_extract(body, '$.messageId') AS id FROM events WHERE session_id = ? AND type = 'message_delivery'
         AND json_extract(body, '$.state') IN ('read', 'removed') AND json_extract(body, '$.messageId') IN (${ids.map(() => '?').join(',')})`,
        sessionId, ...ids,
      ).map((r) => Number(r.id)),
    );
    return ids.filter((id) => !settled.has(id));
  }
  /**
   * Repairs a message replayed on a resume from before that marked it read: the app showed it
   * as waiting for good. It becomes a plain message where it was sent, with its last edit.
   */
  settleReplayedMessage(id: number): void {
    const r = this.get("SELECT body FROM events WHERE id = ? AND type = 'message'", id);
    if (!r) return;
    const { delivery, ...body } = JSON.parse(r.body as string) as Record<string, unknown>;
    if (!delivery) return;
    const edit = this.get(
      `SELECT json_extract(body, '$.text') AS text FROM events WHERE type = 'message_delivery'
       AND json_extract(body, '$.messageId') = ? AND json_extract(body, '$.state') = 'edited' ORDER BY id DESC LIMIT 1`,
      id,
    );
    if (typeof edit?.text === 'string') body.text = edit.text;
    this.run('UPDATE events SET body = ? WHERE id = ?', JSON.stringify(body), id);
  }
  /** The event a queued message is, to find its thread. */
  event(id: number): CrewEvent | undefined {
    const r = this.get('SELECT * FROM events WHERE id = ?', id);
    return r && toEvent(r);
  }
  inboxItem(id: string): InboxItem | undefined {
    const r = this.get('SELECT * FROM inbox WHERE id = ?', id);
    return r && toInbox(r);
  }
  openInbox(): InboxItem[] {
    return this.all("SELECT * FROM inbox WHERE status = 'open' ORDER BY created_at DESC").map(toInbox);
  }
  openInboxOfThread(threadId: string, kinds?: InboxKind[]): InboxItem[] {
    const rows = this.all("SELECT * FROM inbox WHERE status = 'open' AND thread_id = ? ORDER BY created_at", threadId).map(toInbox);
    return kinds ? rows.filter((r) => kinds.includes(r.kind)) : rows;
  }
  /** A session's questions asked after the given time, answered or not. */
  laterQuestions(sessionId: string, after: number): InboxItem[] {
    return this.all("SELECT * FROM inbox WHERE session_id = ? AND kind = 'needs_you' AND created_at > ? ORDER BY created_at", sessionId, after).map(toInbox);
  }
  reopenInbox(id: string): InboxItem | undefined {
    this.run("UPDATE inbox SET status = 'open' WHERE id = ?", id);
    return this.inboxItem(id);
  }
  resolveInbox(id: string): InboxItem | undefined {
    this.run("UPDATE inbox SET status = 'resolved' WHERE id = ?", id);
    return this.inboxItem(id);
  }

  // Artifacts ----------------------------------------------------------------

  insertArtifact(a: ArtifactRow): void {
    this.run(
      'INSERT INTO artifacts (id, thread_id, session_id, agent, title, format, content, created_at) VALUES (?,?,?,?,?,?,?,?)',
      a.id, a.threadId, a.sessionId, a.agent, a.title, a.format, a.content, a.createdAt,
    );
  }
  artifact(id: string): ArtifactRow | undefined {
    const r = this.get('SELECT * FROM artifacts WHERE id = ?', id);
    return r && toArtifact(r);
  }
  /** Docs: artifacts the owner has been shown, newest first. Without content. */
  docs(threadId?: string): Array<Omit<ArtifactRow, 'content'>> {
    const cols = "id, thread_id, session_id, agent, title, format, '' AS content, created_at, status, shown_at, approved_at, archived_at";
    return (
      threadId
        ? this.all(`SELECT ${cols} FROM artifacts WHERE shown_at IS NOT NULL AND thread_id = ? ORDER BY shown_at DESC`, threadId)
        : this.all(`SELECT ${cols} FROM artifacts WHERE shown_at IS NOT NULL ORDER BY shown_at DESC`)
    ).map(toArtifact);
  }
  /** Status of the doc the owner was shown last in a thread, if any. */
  latestDocStatusOfThread(threadId: string): DocStatus | undefined {
    const r = this.get('SELECT status FROM artifacts WHERE thread_id = ? AND shown_at IS NOT NULL ORDER BY shown_at DESC LIMIT 1', threadId);
    return r ? (r.status as DocStatus) : undefined;
  }
  /**
   * Marks a doc as shown now. Within a thread, shown_at strictly increases, so the doc shown
   * last is the latest even when two are shown in the same millisecond.
   */
  markShown(id: string, at: number): void {
    this.run(
      'UPDATE artifacts SET shown_at = MAX(?, (SELECT COALESCE(MAX(a.shown_at), 0) + 1 FROM artifacts a WHERE a.thread_id = artifacts.thread_id)) WHERE id = ?',
      at,
      id,
    );
  }
  setDocStatus(id: string, status: DocStatus, at: number): ArtifactRow | undefined {
    this.run('UPDATE artifacts SET status = ?, approved_at = ? WHERE id = ?', status, status === 'approved' ? at : null, id);
    return this.artifact(id);
  }
  setDocArchived(id: string, archivedAt: number | null): ArtifactRow | undefined {
    this.run('UPDATE artifacts SET archived_at = ? WHERE id = ?', archivedAt, id);
    return this.artifact(id);
  }
}

function toArtifact(r: Row): ArtifactRow {
  return readableDoc({
    id: r.id as string,
    threadId: r.thread_id as string,
    sessionId: r.session_id as string,
    agent: r.agent as string,
    title: r.title as string,
    format: r.format as ArtifactRow['format'],
    content: r.content as string,
    createdAt: Number(r.created_at),
    status: (r.status as DocStatus | undefined) ?? 'draft',
    shownAt: r.shown_at == null ? null : Number(r.shown_at),
    approvedAt: r.approved_at == null ? null : Number(r.approved_at),
    archivedAt: r.archived_at == null ? null : Number(r.archived_at),
  });
}
