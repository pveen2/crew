import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { ActionMenu, Face, FaceStack, IconButton, Tip, toast, type FaceSize, type IconName } from '@crew/ui';
import type { Thread, Usage } from '@crew/protocol';
import { boardThreadChoice, chooseBoardThread, closeBoardLater, reopenBoard, shownBoardThread, closeThread, CLOSE_UNDO_MS, isPhone, followThread, getState, leaveThread, reopenThread, personName, sameEmail, useApp, UPDATE_FOUND_EVENT, type UpdateInfo } from '../store';

/** True on macOS/iOS, where shortcuts use ⌘ rather than Ctrl. */
export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

/** Primary shortcut modifier for this platform (⌘ on Mac, Ctrl elsewhere), without the other. */
export function isModKey(e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey'>): boolean {
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/** Natural English list: "GM", "GM and Web researcher", "Alice, Bob, and Carol". */
export function formatList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

marked.setOptions({ gfm: true, breaks: false });

/**
 * Agent-written Markdown is untrusted. Allow document formatting only: no inline
 * styles, classes, ids, forms, media or embeds, so an answer cannot restyle or
 * imitate the app's own controls. HTML documents go to the sandboxed preview iframe.
 */
const MARKDOWN_POLICY = {
  ALLOWED_TAGS: [
    'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'del', 's', 'code', 'pre',
    'blockquote', 'ul', 'ol', 'li', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'sup', 'sub', 'mark',
  ],
  ALLOWED_ATTR: ['href', 'title', 'start', 'align', 'colspan', 'rowspan'],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:)/i,
};

// Links in agent text always open in the system browser (main process), never in the app window.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

/**
 * Post-processes sanitized Markdown DOM:
 * - Puts each table in its own scroll box so a wide one never scrolls the pane.
 * - Wraps each fenced code block with a quiet Copy button.
 */
function enhanceMarkdownDom(html: string): string {
  if (!html.includes('<table') && !html.includes('<pre')) return html;
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  for (const table of tpl.content.querySelectorAll('table')) {
    const box = document.createElement('div');
    box.className = 'md-table';
    table.replaceWith(box);
    box.append(table);
  }
  for (const pre of tpl.content.querySelectorAll('pre')) {
    const box = document.createElement('div');
    box.className = 'md-code';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'md-code__copy cr-focusable';
    btn.setAttribute('aria-label', 'Copy code');
    btn.textContent = 'Copy';
    pre.replaceWith(box);
    box.append(btn, pre);
  }
  return tpl.innerHTML;
}

/**
 * Markdown already rendered, by its text: going back to a thread shows its messages without
 * parsing and sanitizing each one again (most of the time it takes to show a long thread).
 * Bounded by characters; the oldest go first (a Map keeps the order things were added in).
 */
const rendered = new Map<string, string>();
let renderedChars = 0;
const RENDERED_MAX_CHARS = 8_000_000;

/** `keep` false: a piece of a message still being written, which is never asked for again. */
function markdownHtml(text: string, keep = true): string {
  const cached = rendered.get(text);
  if (cached !== undefined) return cached;
  const html = enhanceMarkdownDom(DOMPurify.sanitize(marked.parse(text, { async: false }) as string, MARKDOWN_POLICY));
  if (!keep) return html;
  rendered.set(text, html);
  renderedChars += text.length + html.length;
  for (const [key, value] of rendered) {
    if (renderedChars <= RENDERED_MAX_CHARS) break;
    rendered.delete(key);
    renderedChars -= key.length + value.length;
  }
  return html;
}

function onMarkdownClick(e: MouseEvent<HTMLDivElement>): void {
  const btn = (e.target as Element | null)?.closest<HTMLButtonElement>('.md-code__copy');
  if (!btn) return;
  const code = btn.parentElement?.querySelector('pre code, pre')?.textContent ?? '';
  if (!code) return;
  void navigator.clipboard.writeText(code).then(
    () => {
      btn.textContent = 'Copied';
      btn.dataset.copied = '';
      window.setTimeout(() => {
        btn.textContent = 'Copy';
        delete btn.dataset.copied;
      }, 1600);
    },
    () => toast.error({ title: 'Could not copy code' }),
  );
}

export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => markdownHtml(text), [text]);
  return <div className={`md ${className ?? ''}`} onClick={onMarkdownClick} dangerouslySetInnerHTML={{ __html: html }} />;
});

// ---------------------------------------------------------------------------
// Streaming: an agent message shows while it is being written, at an even pace.

/**
 * How far each streamed message is shown, by its key, so it goes on from there
 * when it is shown again (another thread and back) instead of starting over.
 */
const revealed = new Map<string, number>();

/** Characters a second at the least; a backlog is shown within about this many ms. */
const MIN_RATE = 90;
const CATCH_UP_MS = 300;
/** Re-render at most this often while revealing (Markdown is parsed on each one). */
const FRAME_MS = 32;

/**
 * The part of `target` to show now. Text comes in bursts; this lets it out at a
 * steady pace that speeds up when there is more waiting, so it never lags far behind.
 */
function useReveal(target: string, start: number, onProgress?: (shown: number) => void): number {
  const pos = useRef(Math.min(start, target.length));
  const [shown, setShown] = useState(pos.current);
  const targetRef = useRef(target);
  // What was being shown: when the text no longer starts with it (a retried message), start over.
  const prevRef = useRef(target);
  targetRef.current = target;
  const progress = useRef(onProgress);
  progress.current = onProgress;
  const raf = useRef(0);

  useEffect(() => {
    if (!target.startsWith(prevRef.current.slice(0, pos.current))) pos.current = 0;
    prevRef.current = target;
    if (pos.current > target.length) pos.current = target.length;
    if (pos.current !== shown) setShown(pos.current);
    if (raf.current || pos.current >= target.length) return;
    let last = performance.now();
    let painted = 0;
    let exact = pos.current;
    const tick = (now: number) => {
      const t = targetRef.current;
      const dt = Math.min(now - last, 100);
      last = now;
      if (pos.current < Math.floor(exact)) exact = pos.current; // started over
      const backlog = t.length - exact;
      exact = Math.min(t.length, exact + Math.max((backlog * dt) / CATCH_UP_MS, (MIN_RATE * dt) / 1000));
      pos.current = Math.floor(exact);
      const done = pos.current >= t.length;
      if (done || now - painted >= FRAME_MS) {
        painted = now;
        setShown(pos.current);
        progress.current?.(pos.current);
      }
      raf.current = done ? 0 : requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs on new text only
  }, [target]);
  useEffect(
    () => () => {
      cancelAnimationFrame(raf.current);
      // Strict Mode mounts twice: the next mount must be able to start the loop again.
      raf.current = 0;
    },
    [],
  );
  return shown;
}

/**
 * Markdown cut off mid-way, made to render as it will once finished: an open
 * code fence, bold, or inline code is closed for now, and a lone marker at the
 * very end is left out, so the formatting does not flicker as the text grows.
 */
export function closeOpenMarkdown(text: string): string {
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const f = FENCE.exec(line);
    if (!f) continue;
    if (!fence) fence = f[1]!;
    else if (f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) fence = null;
  }
  if (fence) return text + (text.endsWith('\n') ? '' : '\n') + fence;
  const lastLine = text.slice(text.lastIndexOf('\n') + 1);
  // A rule (*** or ___) is finished as it is.
  if (/^ {0,3}(?:>[ \t]*)*([*_-])(?:[ \t]*\1){2,}[ \t]*$/.test(lastLine)) return text;
  let t = text.replace(/[*_`~]+$/, '');
  const line = t.slice(t.lastIndexOf('\n') + 1);
  // Inline code: an open run of backticks is closed with a run as long.
  const runs = line.match(/`+/g) ?? [];
  const open: string[] = [];
  for (const r of runs) {
    if (open.length && open[0] === r) open.pop();
    else if (!open.length) open.push(r);
  }
  if (open.length) return t + open[0];
  if ((line.match(/\*\*/g)?.length ?? 0) % 2 === 1) t += '**';
  if ((line.match(/~~/g)?.length ?? 0) % 2 === 1) t += '~~';
  return t;
}

/**
 * An agent message. Streamed (`streamKey`): written out at an even pace, block
 * by block, with a caret while `streaming`; the finished message takes the
 * draft's key, so it is the same element on screen and nothing jumps or
 * remounts. Otherwise it shows at once.
 */
export function AgentMarkdown({ text, streamKey, streaming = false }: { text: string; streamKey?: string; streaming?: boolean }) {
  const [start] = useState(() => (streamKey === undefined ? text.length : Math.min(revealed.get(streamKey) ?? (streaming ? 0 : text.length), text.length)));
  const shown = useReveal(text, start, streamKey === undefined ? undefined : (n) => revealed.set(streamKey, n));
  const writing = streaming || shown < text.length;
  useEffect(() => {
    if (streamKey !== undefined && !writing) revealed.delete(streamKey);
  }, [streamKey, writing]);
  // Never streamed here: plain. Streamed: kept as blocks, so its DOM (and any sideways scroll) stays.
  if (streamKey === undefined || (start >= text.length && !streaming)) return <Markdown text={text} />;
  return <BlockMarkdown text={writing ? closeOpenMarkdown(text.slice(0, shown)) : text} seen={start} writing={writing} />;
}

// Lines that tie blocks together across blank lines (link definitions, footnotes, raw HTML).
// Also inside quotes and list items, nested any way.
const DOCUMENT_WIDE = /^(?:[ \t>]|(?:[-*+]|\d{1,9}[.)])[ \t])*(?:\[[^\]\n]+\]:|<[A-Za-z!?/])|\[\^/m;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;

/**
 * Cuts Markdown at blank lines that end a block, so each piece renders as it
 * would inside the whole text. Whole when the text uses syntax that spans blocks.
 */
export function splitMarkdownBlocks(text: string): string[] {
  if (DOCUMENT_WIDE.test(text)) return [text];
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  let afterBlank = false;
  let inList = false;
  for (const line of text.split('\n')) {
    const f = FENCE.exec(line);
    if (fence) {
      current.push(line);
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) fence = null;
      continue;
    }
    // After a blank line, indented content and the next item of a list still belong to the block before.
    const continues = /^[ \t]/.test(line) || (inList && LIST_ITEM.test(line));
    if (afterBlank && line.trim() && !continues && current.some((l) => l.trim())) {
      blocks.push(current.join('\n'));
      current = [];
      inList = false;
    }
    if (f) fence = f[1]!;
    if (LIST_ITEM.test(line)) inList = true;
    afterBlank = !line.trim();
    current.push(line);
  }
  blocks.push(current.join('\n'));
  return blocks;
}

/** One block of a message being written. Unchanged blocks are not parsed again. */
const MarkdownBlock = memo(function MarkdownBlock({ text, fresh }: { text: string; fresh: boolean }) {
  const html = useMemo(() => markdownHtml(text, false), [text]);
  return <div className={fresh ? 'md-block md-block--new' : 'md-block'} dangerouslySetInnerHTML={{ __html: html }} />;
});

/**
 * A message being written, block by block: only the last block is parsed again
 * as it grows, and each new block fades in once (as in T3 Code). Blocks already
 * on screen before this mounted (`seen` characters) do not fade again.
 */
function BlockMarkdown({ text, seen, writing }: { text: string; seen: number; writing: boolean }) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text]);
  const [seenBlocks] = useState(() => (seen > 0 ? splitMarkdownBlocks(text.slice(0, seen)).length : 0));
  return (
    <div className={writing ? 'md md--streaming' : 'md'} onClick={onMarkdownClick}>
      {blocks.map((block, i) => (
        // Blocks only change at the end.
        <MarkdownBlock key={i} text={block} fresh={i >= seenBlocks} />
      ))}
    </div>
  );
}

export function useRoleLabel(role: string): string {
  return useApp((s) => s.roles.find((r) => r.name === role)?.label ?? humanize(role));
}

export function useRoleLabels(): Record<string, string> {
  const roles = useApp((s) => s.roles);
  return useMemo(() => Object.fromEntries(roles.map((r) => [r.name, r.label])), [roles]);
}

/**
 * An agent's label, also for one no longer on the team (an old thread's Copywriter): its name in
 * words ("Store manager"), never its id ("store-manager").
 */
export function roleLabel(labels: Record<string, string>, role: string): string {
  return Object.hasOwn(labels, role) ? labels[role]! : humanize(role);
}

/** What a tool call is doing, in plain words for a status line: "Looking through files", not "Using Glob". */
export function plainToolStatus(tool: string): string {
  const name = tool.replace(/^mcp__\w+?__/, '');
  return knownToolStatus(name) ?? `Using ${name.replace(/[_-]+/g, ' ')}`;
}

/** Plain words for the tools the engines (Claude Code, Codex, Grok, Antigravity) and Crew itself have; undefined for others. */
function knownToolStatus(tool: string): string | undefined {
  const n = tool.toLowerCase();
  if (/^(read|read_file|read_many_files|notebookread|view_image)$/.test(n)) return 'Reading';
  if (/^(glob|grep|ls|list_dir|list_directory|find|search_files|grep_search|file_search)$/.test(n)) return 'Looking through files';
  if (/^(bash|bashoutput|shell|exec_command|command_execution|run_command|run_shell_command|local_shell|killshell)$/.test(n)) return 'Running a command';
  if (/^(edit|edit_file|write|write_file|multiedit|notebookedit|apply_patch|file_change|replace)$/.test(n)) return 'Writing';
  if (/^(websearch|web_search|google_web_search|x_search)$/.test(n)) return 'Searching the web';
  if (/^(webfetch|web_fetch|fetch)$/.test(n)) return 'Reading a web page';
  if (n === 'ask_owner') return 'Asking you a question';
  if (/^(task|agent)$/.test(n)) return 'Asking a colleague';
  if (/^(todowrite|todo_write|update_plan)$/.test(n)) return 'Planning';
  if (n === 'skill') return 'Using a skill';
  if (n === 'save_artifact') return 'Saving the work';
  if (n === 'show_preview') return 'Putting a draft in the preview';
  if (/^(browser|agent[_-]?browser)$/.test(n) || /^browser_(navigate|click|type|snapshot|screenshot|open)/.test(n)) return 'Using the browser';
  return undefined;
}

/**
 * A thread's status line in plain words, from the server's: "Working", "Needs you", "Waiting for
 * Web researcher", "Reading". A thread that is only resting (the agent answered, nothing waits)
 * says nothing: "Done" is what a closed thread is.
 */
export function threadStatus(t: Thread, labels: Record<string, string>): string {
  const text = t.statusText ?? '';
  if (text === 'Done') return '';
  const using = /^Using (.+)$/.exec(text);
  if (using) {
    const tool = using[1]!;
    // A tool every engine has reads as what it does. Otherwise the lead may be asking a specialist,
    // through a tool named after it (web_researcher).
    const known = knownToolStatus(tool);
    if (known) return known;
    const role = Object.keys(labels).find((r) => r.replace(/-/g, '_') === tool);
    return role ? `Asking ${labels[role]}` : plainToolStatus(tool);
  }
  // "Waiting for web-researcher" (an agent's id) reads as its name; people's names ("Jo") stay as they are.
  const waiting = /^Waiting for ([a-z0-9]+(?:[-_][a-z0-9]+)*)$/.exec(text);
  if (waiting) return `Waiting for ${roleLabel(labels, waiting[1]!)}`;
  return text;
}

export function humanize(role: string): string {
  if (!role) return '';
  const s = role.replace(/[-_]+/g, ' ');
  return s.length <= 3 ? s.toUpperCase() : s[0]!.toUpperCase() + s.slice(1);
}

/** An agent face with its label from the team definition. */
export function RoleFace({ role, size = 'lg', decorative }: { role: string; size?: FaceSize; decorative?: boolean }) {
  const label = useRoleLabel(role);
  return <Face role={role} label={label} size={size} decorative={decorative} />;
}

export function RoleFaces({ roles, size = 'xs' }: { roles: string[]; size?: FaceSize }) {
  const team = useRoleLabels();
  const labels = useMemo(() => Object.fromEntries(roles.map((r) => [r, roleLabel(team, r)])), [roles, team]);
  return <FaceStack roles={roles} labels={labels} size={size} />;
}

/** Shared interval clocks so many mounted timestamps share a single setInterval per cadence. */
const clocks = new Map<number, { now: number; timer: number | null; listeners: Set<() => void> }>();
function clockFor(intervalMs: number) {
  let c = clocks.get(intervalMs);
  if (!c) {
    c = { now: Date.now(), timer: null, listeners: new Set() };
    clocks.set(intervalMs, c);
  }
  return c;
}
const NOOP_SUBSCRIBE = () => () => {};

export function useNow(intervalMs = 1000, active = true): number {
  const subscribe = useMemo(() => {
    if (!active) return NOOP_SUBSCRIBE;
    const c = clockFor(intervalMs);
    return (l: () => void) => {
      c.listeners.add(l);
      if (c.timer === null) {
        c.now = Date.now();
        c.timer = window.setInterval(() => {
          c.now = Date.now();
          for (const fn of c.listeners) fn();
        }, intervalMs);
      }
      return () => {
        c.listeners.delete(l);
        if (c.listeners.size === 0 && c.timer !== null) {
          window.clearInterval(c.timer);
          c.timer = null;
        }
      };
    };
  }, [intervalMs, active]);
  const frozen = useRef(Date.now());
  return useSyncExternalStore(subscribe, () => {
    if (!active) return frozen.current;
    const c = clockFor(intervalMs);
    frozen.current = c.now;
    return c.now;
  });
}

/** "45s", "3m", "1h 20m": durations in running text. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

/** Compact age for list meta, as in the designs: "40s", "6m", "1h", "12 Nov". */
export function age(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** "35m ago", "just now", or "12 Nov". */
export function ago(ts: number, now = Date.now()): string {
  const s = Math.round((now - ts) / 1000);
  if (s < 45) return 'just now';
  if (s < 86400) return `${age(ts, now)} ago`;
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** "35m ago", "just now", or "on 12 Nov" — safe inside a sentence ("shared …"). */
export function agoInSentence(ts: number, now = Date.now()): string {
  const s = Math.round((now - ts) / 1000);
  if (s < 45) return 'just now';
  if (s < 86400) return `${age(ts, now)} ago`;
  return `on ${new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
}

export function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export function Elapsed({ since }: { since: number }) {
  const now = useNow();
  return <span className="numeric">{duration(now - since)}</span>;
}

export function oneLine(s: string, max = 140): string {
  const t = s
    .replace(/[*_`]+/g, '')
    // Markdown headings and quotes at the start of a line, and table bars. A # elsewhere
    // stays: "PR #142", "C#", a colour.
    .replace(/^[ \t]*(#{1,6}|>+)[ \t]*/gm, '')
    .replace(/\|+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

export function engineName(engine: string): string {
  return engine === 'codex' ? 'Codex' : engine === 'grok' ? 'Grok' : engine === 'antigravity' ? 'Antigravity' : 'Claude Code';
}

/** "$0.42", "$12", "<$0.01". */
export function money(usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(usd >= 10 ? 0 : 2)}`;
}

/** "950", "12k", "1.2M". */
export function tokenCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/**
 * Short spend label: the API-price cost when an engine reported one, else the
 * token count. Empty when nothing was used yet.
 */
export function usageLabel(u: Usage | null | undefined): string {
  if (!u) return '';
  if (u.costUsd !== null) return u.unpricedTokens ? `${money(u.costUsd)} + ${tokenCount(u.unpricedTokens)} tok` : money(u.costUsd);
  const total = u.inputTokens + u.outputTokens;
  return total ? `${tokenCount(total)} tok` : '';
}

/** Tooltip for a spend label. */
export function usageTitle(u: Usage | null | undefined): string {
  if (!u) return '';
  const lines = [];
  if (u.costUsd !== null) lines.push(`${money(u.costUsd)} at API prices`);
  if (u.costUsd !== null && u.unpricedTokens) lines.push(`Plus ${tokenCount(u.unpricedTokens)} tokens from models without a known price`);
  lines.push(`${tokenCount(u.inputTokens)} tokens in, ${tokenCount(u.outputTokens)} out`);
  lines.push('Runs on your subscriptions, so this is what it would cost per token, not what is billed.');
  return lines.join('\n');
}

/**
 * A thread row's people: everyone else in the thread (started it, wrote in it, or was tagged),
 * the one who started it first. Without a team server, or for threads from before people were
 * recorded, only who started it. Never you.
 */
export function otherPeople(thread: Pick<Thread, 'createdBy' | 'people' | 'left'>, me: string | null): string[] {
  if (!me) return [];
  const all = [thread.createdBy, ...(thread.people ?? [])].filter((e): e is string => Boolean(e));
  const mine = me.toLowerCase();
  // Someone who left (the starter too) is no longer shown.
  const left = new Set((thread.left ?? []).map((e) => e.toLowerCase()));
  return [...new Set(all.map((e) => e.toLowerCase()))].filter((e) => e !== mine && !left.has(e));
}

const PERSON_COLORS = ['#2f5bea', '#c93877', '#0f7a5c', '#b45309', '#7c4dff', '#0b7a91', '#c93c30', '#4b6b88'];

/** A colleague on the team server: a round face with their initial, coloured by email. */
export function PersonFace({ email, size = 16, title, decorative }: { email: string; size?: number; title?: string; decorative?: boolean }) {
  const name = useApp((s) => personName(email, s.people));
  // FNV-1a: spreads similar emails over the colours.
  let h = 2166136261;
  for (const c of email) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const face = (
    <span
      className="person-face"
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : name}
      aria-hidden={decorative ? true : undefined}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.55), background: PERSON_COLORS[h % PERSON_COLORS.length] }}
    >
      {name.charAt(0).toUpperCase()}
    </span>
  );
  // Hover shows the name, with the same tooltip as the agents' faces (the webview shows no native title).
  return decorative ? face : <Tip content={title ?? name}>{face}</Tip>;
}

/** A colleague's face with a green dot while they have Crew open. */
export function OnlineFace({ email, size = 16, decorative }: { email: string; size?: number; decorative?: boolean }) {
  const on = useApp((s) => s.online.some((e) => sameEmail(e, email)));
  const name = useApp((s) => personName(email, s.people));
  return (
    <span className={`live-face${on ? ' live-face--on' : ''}`}>
      <PersonFace email={email} size={size} title={on ? `${name} · online` : `${name} · offline`} decorative={decorative} />
    </span>
  );
}

/** A colleague's name, from the people the conductor knows. */
export function usePersonName(email: string | null | undefined): string {
  return useApp((s) => (email ? personName(email, s.people) : ''));
}


/**
 * An update that is waiting, or null. "Update Crew": new commits on main, or a new release of
 * the installed app. Checked every ten minutes, and again when Settings finds one.
 */
export function useUpdateWaiting(check: (() => Promise<UpdateInfo | null>) | undefined): UpdateInfo | null {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  useEffect(() => {
    if (!check) return;
    const run = () => void check().then(setInfo, () => {});
    run();
    const timer = setInterval(run, 10 * 60_000);
    window.addEventListener(UPDATE_FOUND_EVENT, run);
    return () => {
      clearInterval(timer);
      window.removeEventListener(UPDATE_FOUND_EVENT, run);
    };
  }, [check]);
  return info;
}

/** "@Juliette" in a message, marked, for colleagues the conductor knows. */
export function markMentions(text: string, names: string[]): string {
  if (!names.length || !text.includes('@')) return text;
  // Longest first: "@Paul Veen" is marked whole, not as "@Paul".
  const alt = [...names]
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return text.replace(new RegExp(`(^|[^\\w@])@(${alt})(?![\\w])`, 'gi'), '$1<mark>@$2</mark>');
}

export interface MenuItem {
  label: string;
  onSelect: () => void;
  shortcut?: string;
  destructive?: boolean;
  separated?: boolean;
}

/** A ··· button with a small menu (UI SDK), for actions that don't need to be on screen all the time. */
export function MoreMenu({
  label,
  items,
  icon = 'more',
  disabled,
  finalFocus,
}: {
  label: string;
  items: MenuItem[];
  icon?: IconName;
  disabled?: boolean;
  /** Where focus goes as the menu closes, when not back to the ··· (see ActionMenu). */
  finalFocus?: () => HTMLElement | null | undefined;
}) {
  return <ActionMenu label={label} items={items} finalFocus={finalFocus} trigger={<IconButton icon={icon} label={label} className="more-menu__button" disabled={disabled} />} />;
}

/** Take a done thread back into the list. */
export function reopen(threadId: string): void {
  void reopenThread(threadId).catch((err: Error) => toast.error({ title: 'Could not reopen the thread', description: err.message }));
}

/** Reopen board: back in Boards. */
export function reopenBoardNow(boardId: string): void {
  void reopenBoard(boardId).catch((err: Error) => toast.error({ title: 'Could not reopen the board', description: err.message }));
}

/** Close board, with "Board closed · Undo" at the bottom while the close waits to be sent. */
export function closeBoardWithUndo(boardId: string): void {
  const failed = (err: Error) => toast.error({ title: 'Could not close the board', description: err.message });
  let toastId = '';
  const { undo, commit } = closeBoardLater(boardId, { onError: failed, onSent: () => toastId && toast.dismiss(toastId) });
  toastId = toast({
    title: 'Board closed',
    description: 'Boards › Closed has it',
    duration: CLOSE_UNDO_MS,
    action: { label: 'Undo', onAction: undo },
    onDismiss: (d) => {
      if (d.reason !== 'action') void commit().catch(failed);
    },
  });
}

/** Leave a thread, with "Left the thread · Undo" (Undo joins it again). */
export function leave(threadId: string): void {
  const s = getState();
  const title = (s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread)?.title;
  void leaveThread(threadId).then(
    () =>
      toast({
        title: 'Left the thread',
        description: title,
        action: {
          label: 'Undo',
          onAction: () => void followThread(threadId).catch((err: Error) => toast.error({ title: 'Could not join the thread again', description: err.message })),
        },
      }),
    (err: Error) => toast.error({ title: 'Could not leave the thread', description: err.message }),
  );
}

/**
 * Mark a thread done, with "Marked done · Undo" at the bottom while the close waits to be sent. On a
 * board that finishes only the thread: the board stays (Close board is on the board).
 */
export function closeWithUndo(threadId: string): void {
  const s = getState();
  const boardId = (s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread)?.boardId;
  const onBoard = Boolean(boardId);
  // Shown beside its board: the board goes back to its empty composer (Undo puts it back there).
  const wasShown = Boolean(boardId && shownBoardThread(boardId) === threadId);
  if (boardId && wasShown) chooseBoardThread(boardId, 'new');
  const failed = (err: Error) => toast.error({ title: 'Could not mark the thread done', description: err.message });
  let toastId = '';
  // Once the close is sent (the moment ran out, or the page went), Undo goes with it.
  const closing = closeThread(threadId, { onError: failed, onSent: () => toastId && toast.dismiss(toastId) });
  const commit = closing.commit;
  const undo = () => {
    closing.undo();
    if (boardId && wasShown && boardThreadChoice(boardId) === 'new') chooseBoardThread(boardId, threadId);
  };
  toastId = toast({
    title: 'Marked done',
    // The sidebar shows open threads only: say where a done one is found again.
    description: onBoard ? 'Its board still lists it' : isPhone() ? 'Search finds it again' : '⌘K finds it again',
    duration: CLOSE_UNDO_MS,
    action: { label: 'Undo', onAction: undo },
    // Timed out (it pauses while hovered), or dismissed early with ×, Escape or a swipe: send the close.
    onDismiss: (d) => {
      if (d.reason !== 'action') void commit().catch(failed);
    },
  });
}


/**
 * A list sorted live (newest first), held in the order it had while the pointer is over it: a row
 * never moves under a click. Rows that leave go; new ones join at the end until the pointer leaves.
 */
export function useHeldOrder<T extends { id: string }>(list: T[]) {
  const [held, setHeld] = useState(false);
  const order = useRef<string[]>([]);
  const shown = useMemo(() => {
    if (!held) return list;
    const byId = new Map(list.map((t) => [t.id, t]));
    const kept = order.current.filter((id) => byId.has(id));
    const seen = new Set(kept);
    return [...kept.map((id) => byId.get(id)!), ...list.filter((t) => !seen.has(t.id))];
  }, [list, held]);
  order.current = shown.map((t) => t.id);
  // The window left with the pointer still over the list (no pointerleave comes): let go.
  useEffect(() => {
    if (!held) return;
    const release = () => setHeld(false);
    window.addEventListener('blur', release);
    return () => window.removeEventListener('blur', release);
  }, [held]);
  return { list: shown, holdProps: { onPointerEnter: () => setHeld(true), onPointerLeave: () => setHeld(false) } };
}
