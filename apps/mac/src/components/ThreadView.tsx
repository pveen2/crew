import { lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { CrewEvent, DesignResponse, InboxItem, MediaItem, Session, TurnStatus, Usage } from '@crew/protocol';
import {
  BlockStack,
  Button,
  Card,
  Composer,
  Disclosure,
  Icon,
  ActionMenu,
  type ActionMenuItem,
  IconButton,
  InlineStack,
  Panel,
  PanelHeader,
  Shimmer,
  Text,
  TextField,
  Tip,
  cx,
  toast,
  type BadgeTone,
  type IconName,
  type MentionOption,
} from '@crew/ui';
import {
  editQueuedMessage,
  forMe,
  isPhone,
  leadingPerson,
  loadThread,
  mentionedPeople,
  mergePullRequest,
  navigate,
  openAsPreview,
  openExternal,
  personName,
  pinsOf,
  followThread,
  isMine,
  releaseThread,
  sameEmail,
  sendTyping,
  removeQueuedMessage,
  resolveInbox,
  resumeSession,
  resumeThread,
  selectPreview,
  sendMessage,
  forgetPreview,
  getState,
  markThreadSeen,
  waitingByThread,
  setChatBeside,
  setPreviewWidth,
  stopSession,
  openShareDialog,
  togglePreview,
  clearPinPicks,
  threadIndex,
  useApp,
  useDraftKey,
  useDraftText,
  type ThreadData,
} from '../store';
import { isPhoneTouch } from '../swipe';
import { AttachmentTray, MessageImages, afterSend, mediaSourceKey, tagFileSource, useAttachments } from './attachments';
import { PaneResizer } from './PaneResizer';
import {
  closeWithUndo,
  leave,
  reopen,
  Elapsed,
  Markdown,
  AgentMarkdown,
  money,
  PersonFace,
  markMentions,
  RoleFace,
  RoleFaces,
  ago,
  clock,
  duration,
  engineName,
  formatList,
  isModKey,
  oneLine,
  usageLabel,
  usageTitle,
  useNow,
  usePersonName,
  useRoleLabel,
  useRoleLabels,
  roleLabel,
} from './common';
import { ApprovalCard } from './ApprovalCard';
import { ChatBeside, DocPage, InlineVisual, usePreviewDocs } from './PreviewPanel';
import { BoardPage, PickedPins, useLivePicks } from './Boards';
import { DesignCard } from './Designs';
import { BoardModeSwitch, GenerateComposer, GenerationBatch } from './Create';
import { editInBoardComposer, loadThreadMedia, mediaFile, setBoardMode, threadMediaBatches, useMedia, type MediaBatch } from '../media';
import { mentionedReferences, startsWithReference, useReferences } from '../references';
import { useReferenceMentions } from './References';
import { ThreadTitle } from './ThreadTitle';
import { FOCUS_COMPOSER, QuestionAnswer } from './QuestionAnswer';
import { QUOTE_SELECTION, QuoteCards, SelectionReply, splitQuotes, withQuotes } from './SelectionReply';
import { modelLabel } from '../models';

const DesignCanvas = lazy(() => import('./DesignCanvas').then((m) => ({ default: m.DesignCanvas })));

type Ev<T extends CrewEvent['type']> = Extract<CrewEvent, { type: T }>;

type Item =
  /**
   * answer: for a needs_you card, the owner's reply to it (shown in the card, not as a bubble).
   * dropped: an owner message the agent never got (the work was stopped).
   */
  | { kind: 'event'; event: CrewEvent; answer?: string; dropped?: boolean }
  /** results: the results of this group's own tool calls, by call id. */
  | { kind: 'work'; id: string; events: Array<Ev<'tool_call'> | Ev<'thinking'>>; results: Map<string, Ev<'tool_result'>> }
  | { kind: 'subagents'; id: string; starts: Ev<'subagent_started'>[]; infos: SubagentInfo[] };

type SubStatus = TurnStatus | 'queued';

/**
 * What a specialist's line shows, taken from the thread when its rows are built. A row is given
 * this and not the thread's data: a row that does not render again keeps what it was last given,
 * and each would keep its own copy of a long thread's history.
 */
interface SubagentInfo {
  start: Ev<'subagent_started'>;
  done?: Ev<'subagent_done'>;
  status: SubStatus;
  /** The agent that asked it. */
  askedBy?: string;
  /** The last thing its turn did: a tool call, a message, or asking another agent. */
  last?: CrewEvent;
  /** The agents it asked in turn. */
  nested: Ev<'subagent_started'>[];
  usage?: Usage | null;
}

const itemKey = (i: Item) => (i.kind === 'event' ? `e${i.event.id}` : i.id);

function sameItem(a: Item, b: Item): boolean {
  if (a.kind === 'event' && b.kind === 'event') {
    if (a.answer !== b.answer || a.dropped !== b.dropped) return false;
    if (a.event === b.event) return true;
    // A message sent while the agent worked is a copy with the text the agent got: the same while that text is.
    return a.event.id === b.event.id && a.event.type === 'message' && b.event.type === 'message' && a.event.text === b.event.text;
  }
  if (a.kind === 'work' && b.kind === 'work') {
    return sameList(a.events, b.events) && a.results.size === b.results.size && [...a.results].every(([id, r]) => b.results.get(id) === r);
  }
  if (a.kind === 'subagents' && b.kind === 'subagents') {
    return (
      sameList(a.starts, b.starts) &&
      a.infos.every((x, i) => {
        const y = b.infos[i]!;
        return x.done === y.done && x.status === y.status && x.askedBy === y.askedBy && x.last === y.last && x.usage === y.usage && sameList(x.nested, y.nested);
      })
    );
  }
  return false;
}

const sameList = <T,>(a: T[], b: T[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The new list, with every row that did not change kept as the object it was. A thread's rows
 * are built again for each event that comes in; this way only the rows it touched render again
 * (they are memo components), however long the thread is.
 */
function keepItems(prev: Item[], next: Item[]): Item[] {
  if (!prev.length) return next;
  const old = new Map(prev.map((i) => [itemKey(i), i]));
  return next.map((n) => {
    const p = old.get(itemKey(n));
    return p && sameItem(p, n) ? p : n;
  });
}

const NO_EVENTS: CrewEvent[] = [];

/** Crew's own tools show up as cards, not as tool calls. */
const HIDDEN_TOOLS = /(^|__)(show_preview|ask_owner|save_artifact)$/;

/** The lead calls a specialist through a tool named after it (store-manager → store_manager). */
function isSubagentTool(name: string, agents: Record<string, string>): boolean {
  const tool = name.replace(/^mcp__crew__/, '');
  return Object.keys(agents).some((a) => a.replace(/-/g, '_') === tool);
}

function buildItems(events: CrewEvent[], session: Session, team: Record<string, string>, sessions: ThreadData['sessions']): Item[] {
  const items: Item[] = [];
  const index = threadIndex(events);
  // Who the lead asked in this thread counts too: an agent since taken off the team is still a
  // colleague here, not a raw "crew.store_manager" tool call next to its own row. Only through
  // Crew's own tools (mcp__crew__…), so an engine's built-in web_search is never taken for one.
  const pastAgents = new Set(events.flatMap((e) => (e.type === 'subagent_started' && !Object.hasOwn(team, e.role) ? [e.role.replace(/-/g, '_')] : [])));
  const isAsk = (name: string) => isSubagentTool(name, team) || (name.startsWith('mcp__crew__') && pastAgents.has(name.slice('mcp__crew__'.length)));
  const droppedIds = new Set<number>();
  const chat = chatEvents(events, session, droppedIds);
  // A reply to a question card shows inside that card. Not when it carries
  // images or was never delivered: then it stays a bubble of its own.
  const asked = new Set(chat.flatMap((e) => (e.type === 'needs_you' ? [e.inboxId] : [])));
  const answers = new Map<string, { eventId: number; text: string }>();
  for (const e of chat) {
    if (e.type !== 'message' || !e.replyTo || !asked.has(e.replyTo) || answers.has(e.replyTo) || e.attachments?.length) continue;
    if (droppedIds.has(e.id)) continue;
    answers.set(e.replyTo, { eventId: e.id, text: e.text });
  }
  const inCard = new Set([...answers.values()].map((a) => a.eventId));
  // Turns the owner wrote into (a steered message), whatever order the chat shows them in.
  const steered = new Set(events.flatMap((e) => (e.type === 'message' && e.role === 'user' && e.delivery === 'steer' && e.turnId ? [e.turnId] : [])));
  // The turn that just asked a question, until the agent uses a tool.
  let askedIn: string | null = null;
  for (const e of chat) {
    // The agent was told to stop after asking: its text straight after the
    // card, in the same turn, only restates the question. Not in a turn the
    // owner wrote into (the text may answer them) and not after a tool call.
    const restates =
      e.type === 'message' && e.role === 'assistant' && askedIn !== null && e.turnId === askedIn && !steered.has(askedIn);
    if (e.type === 'needs_you') askedIn = e.turnId ?? null;
    else if (e.type === 'tool_call' || (e.type === 'message' && e.role === 'user')) askedIn = null;
    if (restates) continue;
    if (e.type === 'message' && inCard.has(e.id)) continue; // shown in its card
    if (e.type === 'needs_you') {
      items.push({ kind: 'event', event: e, answer: answers.get(e.inboxId)?.text });
      continue;
    }
    if (e.type === 'tool_result' || e.type === 'subagent_done') continue; // shown inside their call / card
    if (e.type === 'message_delivery') continue; // shown as the owner message's label
    if (e.type === 'pin' || e.type === 'unpin') continue; // shown in the board's grid
    if (e.type === 'tool_call' && (HIDDEN_TOOLS.test(e.name) || isAsk(e.name))) continue;
    if (e.type === 'turn_done' && e.status === 'done') continue;
    if (e.type === 'turn_started' && !e.callerRole && !e.resumed) continue;
    const last = items.at(-1);
    if (e.type === 'tool_call' || e.type === 'thinking') {
      const work = last?.kind === 'work' ? last : { kind: 'work' as const, id: `work-${e.id}`, events: [], results: new Map<string, Ev<'tool_result'>>() };
      if (work !== last) items.push(work);
      work.events.push(e);
      const result = e.type === 'tool_call' ? index.results.get(e.callId) : undefined;
      if (result) work.results.set(result.callId, result);
      continue;
    }
    if (e.type === 'subagent_started') {
      const group = last?.kind === 'subagents' ? last : { kind: 'subagents' as const, id: `sub-${e.id}`, starts: [], infos: [] };
      if (group !== last) items.push(group);
      group.starts.push(e);
      group.infos.push(subagentInfo(e, events, sessions));
      continue;
    }
    items.push(droppedIds.has(e.id) ? { kind: 'event', event: e, dropped: true } : { kind: 'event', event: e });
  }
  return items;
}

function toolLabel(name: string, input: unknown): string {
  const short = name.replace(/^mcp__/, '').replace(/__/g, '.');
  const i = (input ?? {}) as Record<string, unknown>;
  const arg = i.file_path ?? i.pattern ?? i.query ?? i.command ?? i.url ?? i.skill ?? i.description;
  return arg ? `${short} ${oneLine(String(arg).replace(/^\/bin\/zsh -lc /, ''), 80)}` : short;
}

// ---------------------------------------------------------------------------
// "Worked 6s ›": the agent's own tool calls and thinking, collapsed.

const WorkGroup = memo(function WorkGroup({
  events,
  results,
  live,
}: {
  events: Array<Ev<'tool_call'> | Ev<'thinking'>>;
  /** The results of these tool calls, by call id. */
  results: Map<string, Ev<'tool_result'>>;
  /** The agent is working and this is the last thing in the chat. */
  live: boolean;
}) {
  const calls = events.filter((e): e is Ev<'tool_call'> => e.type === 'tool_call');
  const pending = calls.some((c) => !results.has(c.callId));
  const running = live && pending;
  const end = Math.max(...events.map((e) => e.ts), ...calls.map((c) => results.get(c.callId)?.ts ?? 0));
  const failed = calls.filter((c) => results.get(c.callId)?.isError).length;

  const summary = running ? (
    <>
      Working{calls.length ? ` · ${calls.length} ${calls.length === 1 ? 'step' : 'steps'}` : ''}
    </>
  ) : (
    <>
      Worked {duration(Math.max(1000, end - events[0]!.ts))}
      {calls.length ? ` · ${calls.length} ${calls.length === 1 ? 'step' : 'steps'}` : ''}
      {failed ? <Text as="span" variant="bodySm" tone="critical">{` · ${failed} failed`}</Text> : null}
    </>
  );

  return (
    <Disclosure summary={summary}>
      <BlockStack gap="200" className="work-details">
        {events.map((e) =>
          e.type === 'thinking' ? (
            <div key={e.id} className="work-thinking">
              <Markdown text={e.text} />
            </div>
          ) : (
            <div key={e.id} className="work-step">
              <Text variant="caption" tone="emphasis" className="mono" truncate>
                {toolLabel(e.name, e.input)}
              </Text>
              {results.get(e.callId)?.output ? (
                <pre className={results.get(e.callId)!.isError ? 'work-output work-output--error' : 'work-output'}>
                  {results.get(e.callId)!.output.slice(0, 2000)}
                </pre>
              ) : null}
            </div>
          ),
        )}
      </BlockStack>
    </Disclosure>
  );
});

// ---------------------------------------------------------------------------
// The agents the lead asked: one line each.

function subagentInfo(start: Ev<'subagent_started'>, events: CrewEvent[], sessions: ThreadData['sessions']): SubagentInfo {
  const index = threadIndex(events);
  const done = index.subagentDone.get(start.childTurnId);
  const session = sessions[start.childSessionId];
  const status: SubStatus = done
    ? done.status
    : session?.status === 'interrupted'
      ? 'interrupted'
      : session?.status === 'error'
        ? 'error'
        : session?.status === 'queued'
          ? 'queued'
          : 'running';
  const childEvents = index.byTurn.get(start.childTurnId) ?? NO_EVENTS;
  return {
    start,
    done,
    status,
    askedBy: sessions[start.sessionId]?.role,
    last: childEvents.findLast((e) => e.type === 'tool_call' || e.type === 'message' || e.type === 'subagent_started'),
    nested: childEvents.filter((e): e is Ev<'subagent_started'> => e.type === 'subagent_started'),
    usage: index.turnDone.get(start.childTurnId)?.usage,
  };
}

const STATUS_BADGE: Record<SubStatus, { tone: BadgeTone; label: string }> = {
  running: { tone: 'neutral', label: 'Working' },
  queued: { tone: 'subtle', label: 'Queued' },
  done: { tone: 'subtle', label: 'Done' },
  interrupted: { tone: 'caution', label: 'Interrupted' },
  error: { tone: 'critical', label: 'Failed' },
  cancelled: { tone: 'subtle', label: 'Stopped' },
};

/** What a Crew tool call means, in words, for the live line on a card. */
function crewToolLine(name: string, agents: Record<string, string>): string | undefined {
  if (isSubagentTool(name, agents)) return 'Asking a colleague';
  if (/(^|__)save_artifact$/.test(name)) return 'Saving the work';
  if (/(^|__)show_preview$/.test(name)) return 'Putting a draft in the preview';
  if (/(^|__)ask_owner$/.test(name)) return 'Asking you a question';
  return undefined;
}

function SubagentRow({ threadId, info }: { threadId: string; info: SubagentInfo }) {
  const { start, done, status, last, nested, usage: childUsage } = info;
  const label = useRoleLabel(start.role);
  const labels = useRoleLabels();
  const [open, setOpen] = useState(false);
  const now = useNow(1000, status === 'running');
  const showSpend = useApp((s) => s.showSpend);
  const waiting = useApp((s) => Object.values(s.inbox).some((i) => i.kind === 'approval' && i.sessionId === start.childSessionId));

  let line: string;
  if (waiting && (status === 'running' || status === 'queued')) line = 'Waiting for your approval';
  else if (status === 'running' || status === 'queued') {
    if (last?.type === 'tool_call') line = crewToolLine(last.name, labels) ?? `Using ${toolLabel(last.name, last.input)}`;
    else if (last?.type === 'message') line = oneLine(last.text, 120);
    else if (last?.type === 'subagent_started') line = `Asked ${roleLabel(labels, last.role)}`;
    else line = oneLine(start.brief, 120);
  } else if (done?.result) line = oneLine(done.result, 160);
  else line = oneLine(start.brief, 120);

  const badge = STATUS_BADGE[status];
  const time = status === 'running' ? duration(now - start.ts) : done && status === 'done' ? duration(done.durationMs) : '';
  const spent = showSpend ? usageLabel(childUsage) : '';
  const detailsId = `sub-${start.childTurnId}`;

  const openResult = () =>
    openAsPreview(threadId, {
      id: `result-${start.childTurnId}`,
      title: `${label}: result`,
      format: 'markdown',
      content: done!.result,
      from: start.role,
      ts: done!.ts,
    });
  const stepIn = () => navigate({ name: 'thread', threadId, sessionId: start.childSessionId });

  const live = status === 'running' || status === 'queued';
  return (
    <div className={`sub-line sub-line--${status}`}>
      <div className="sub-line__row">
        <span className="sub-line__face" aria-hidden="true">
          {/* Waiting on you is not working: a clock. Otherwise the agent's face, so you see who it is. */}
          {live && waiting ? <Icon name="clock" size={14} /> : <RoleFace role={start.role} size="xs" decorative />}
        </span>
        <button type="button" className="sub-line__toggle cr-focusable" aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(!open)}>
          <span className="sub-line__name">{label}</span>
          {/* While it works, a light sweeps over what it is doing, as with "Thinking". */}
          <span className={status === 'running' && !waiting ? 'sub-line__what cr-shimmer' : 'sub-line__what'}>{line}</span>
        </button>
        <span className={`sub-line__meta sub-line__meta--${badge.tone}`} title={showSpend ? usageTitle(childUsage) || undefined : undefined}>
          {status === 'running' ? time : [badge.label === 'Done' ? '' : badge.label, time, spent].filter(Boolean).join(' · ')}
        </span>
        <span className="sub-line__actions">
          {live ? (
            <IconButton
              icon="stop"
              label={`Stop ${label}`}
              iconSize={13}
              onClick={() => void stopSession(start.childSessionId).catch((err: Error) => toast.error({ title: `Could not stop ${label}`, description: err.message }))}
            />
          ) : null}
          {status === 'interrupted' || status === 'error' ? (
            <Button
              size="slim"
              variant="tertiary"
              icon="play"
              onClick={() =>
                void resumeSession(start.childSessionId).catch((err: Error) => toast.error({ title: `Could not resume ${label}`, description: err.message }))
              }
            >
              {status === 'interrupted' ? 'Resume' : 'Retry'}
            </Button>
          ) : null}
          {/* While it waits on an approval, the approval card has Step in. */}
          {waiting && live ? null : (
            <Button size="slim" variant="tertiary" onClick={stepIn}>
              Step in
            </Button>
          )}
          {done?.result && status === 'done' ? (
            <Button size="slim" variant="tertiary" onClick={openResult}>
              Open
            </Button>
          ) : null}
        </span>
      </div>
      {open ? (
        <div className="sub-line__details" id={detailsId}>
          <BlockStack gap="200">
            <Text variant="label" tone="secondary">
              Brief from {labels[info.askedBy ?? ''] ?? 'the GM'} · {engineName(start.engine)} · {start.model}
            </Text>
            <Markdown text={start.brief} className="md--small" />
            {nested.length ? (
              <InlineStack gap="150" wrap>
                <Text variant="caption" tone="secondary">
                  Asked
                </Text>
                {nested.map((n) => (
                  <InlineStack key={n.id} gap="100">
                    <RoleFace role={n.role} size="xs" decorative />
                    <Text variant="caption">{roleLabel(labels, n.role)}</Text>
                  </InlineStack>
                ))}
              </InlineStack>
            ) : null}
            {done && done.status !== 'done' && done.result ? (
              <Text variant="bodySm" tone="critical">
                {oneLine(done.result, 400)}
              </Text>
            ) : null}
          </BlockStack>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The agents the lead asked, one quiet line each, as Linear lists sub-issues. Those still working
 * (or stopped) show; the ones that finished fold into one line you can open.
 */
const SubagentGroup = memo(function SubagentGroup({ threadId, infos }: { threadId: string; infos: SubagentInfo[] }) {
  const states = infos;
  const active = states.filter((s) => s.status === 'running' || s.status === 'queued' || s.status === 'interrupted' || s.status === 'error');
  const finished = states.filter((s) => !active.includes(s));
  const labels = useRoleLabels();
  const showSpend = useApp((s) => s.showSpend);
  const [open, setOpen] = useState(false);

  let summary: ReactNode = null;
  if (finished.length) {
    const roles = [...new Set(finished.map((s) => s.start.role))];
    const names = roles.map((r) => roleLabel(labels, r));
    const who =
      names.length <= 3 ? names.join(', ').replace(/, ([^,]*)$/, ' and $1') : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
    const first = Math.min(...finished.map((s) => s.start.ts));
    const lastEnd = Math.max(...finished.map((s) => s.done?.ts ?? s.start.ts));
    const costs = finished.map((s) => s.usage?.costUsd ?? null);
    const spent = showSpend && costs.some((c) => c !== null) ? money(costs.reduce<number>((sum, c) => sum + (c ?? 0), 0)) : '';
    const id = `subs-${finished[0]!.start.id}`;
    summary = (
      <div className="sub-summary">
        <button type="button" className="sub-summary__toggle cr-focusable" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          <span aria-hidden="true">
            <RoleFaces roles={roles} size="xs" />
          </span>
          <Text as="span" variant="bodySm" tone="secondary" truncate>
            {who} worked {duration(lastEnd - first)}
            {spent ? ` · ${spent}` : ''}
          </Text>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        </button>
        {open ? (
          <div id={id} className="sub-list">
            {finished.map((s) => (
              <SubagentRow key={s.start.id} threadId={threadId} info={s} />
            ))}
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div className="sub-group">
      {active.length ? (
        <div className="sub-list">
          {active.map((s) => (
            <SubagentRow key={s.start.id} threadId={threadId} info={s} />
          ))}
        </div>
      ) : null}
      {summary}
    </div>
  );
});

// ---------------------------------------------------------------------------
// "Needs you": the approval card, used for ask_owner questions.

function NeedsYouCard({ threadId, event, role, answer }: { threadId: string; event: Ev<'needs_you'>; role: string; answer?: string }) {
  const open = useApp((s) => Boolean(s.inbox[event.inboxId]));
  const label = useRoleLabel(role);
  return (
    <Card variant={open ? 'elevated' : 'subtle'} padded={!open}>
      <BlockStack gap="250">
        <Text variant="label" tone="secondary">
          {open ? `${label} asks` : `${label} asked`}
        </Text>
        <Markdown text={event.question} className="md--question" />
        {!open && answer ? (
          <div className="answer-given">
            <Icon name="check" size={13} />
            <Markdown text={answer} />
          </div>
        ) : null}
        {open ? (
          <QuestionAnswer
            threadId={threadId}
            sessionId={event.sessionId}
            inboxId={event.inboxId}
            options={event.options}
            recommended={event.recommended}
            multiSelect={event.multiSelect}
            actions={
              <Button
                variant="tertiary"
                onClick={() => void resolveInbox(event.inboxId).catch((err: Error) => toast.error({ title: 'Could not dismiss', description: err.message }))}
              >
                Dismiss
              </Button>
            }
          />
        ) : null}
      </BlockStack>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// What waits on the owner in this thread. The sidebar lists the thread under "Needs you";
// this is where each item is handled.

/** Where the agent asked: the card while it waits; afterwards the approval_done line says how it went. */
function InlineApproval({ inboxId }: { inboxId: string }) {
  const item = useApp((s) => s.inbox[inboxId]);
  return item?.kind === 'approval' ? <ApprovalCard item={item} /> : null;
}

/**
 * Above the composer: everything in this thread that waits on you and is not already a card in
 * the chat on screen. An approval or a question from another agent (a specialist the lead asked,
 * like the Developer), a pull request to merge, a run that stopped. So nothing needs stepping in
 * to be found.
 */
function ThreadWaiting({ threadId, session, rootId }: { threadId: string; session: Session; rootId: string }) {
  const inbox = useApp((s) => s.inbox);
  const me = useApp((s) => s.me);
  const items = useMemo(
    () =>
      Object.values(inbox)
        .filter((i) => i.threadId === threadId && forMe(i, me))
        // This agent's own approvals and questions are cards in its chat, and its own stop is the line under the composer.
        .filter((i) => i.kind === 'pull_request' || i.kind === 'mention' || i.kind === 'draft' || i.sessionId !== session.id)
        .sort((a, b) => a.createdAt - b.createdAt),
    [inbox, threadId, session.id, me],
  );
  // Being tagged asks you to look at the thread: seeing it is the answer. Only while you can see it
  // (the window in front, not in the background), so a tag that comes in meanwhile still waits.
  const mentions = items.filter((i) => i.kind === 'mention');
  const mentionIds = mentions.map((m) => m.id).join();
  useEffect(() => {
    if (!mentionIds) return;
    const seen = () => {
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      for (const id of mentionIds.split(',')) void resolveInbox(id).catch(() => undefined);
    };
    seen();
    window.addEventListener('focus', seen);
    document.addEventListener('visibilitychange', seen);
    return () => {
      window.removeEventListener('focus', seen);
      document.removeEventListener('visibilitychange', seen);
    };
  }, [mentionIds]);

  const shown = items.filter((i) => i.kind !== 'mention');
  // The cards scroll in a capped box: fade the edge that has more, so a cut-off card reads as scrollable.
  const boxRef = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ above: false, below: false });
  const hasShown = shown.length > 0;
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => {
      const above = el.scrollTop > 1;
      const below = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      setMore((m) => (m.above === above && m.below === below ? m : { above, below }));
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    ro?.observe(el);
    if (el.firstElementChild) ro?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener('scroll', measure);
      ro?.disconnect();
    };
  }, [hasShown]);
  if (!hasShown) return null;
  const stepIn = (item: InboxItem) => (
    <Button variant="tertiary" onClick={() => navigate({ name: 'thread', threadId, sessionId: item.sessionId === rootId ? undefined : item.sessionId })}>
      Step in
    </Button>
  );
  return (
    <div ref={boxRef} className={cx('thread-approvals', more.above && 'thread-approvals--more-above', more.below && 'thread-approvals--more-below')}>
      <BlockStack gap="200">
        {shown.map((item) =>
          item.kind === 'approval' ? <ApprovalCard key={item.id} item={item} extra={stepIn(item)} /> : <WaitingCard key={item.id} item={item} stepIn={item.sessionId !== session.id ? stepIn(item) : null} />,
        )}
      </BlockStack>
    </div>
  );
}

const WAITING_LABEL: Partial<Record<InboxItem['kind'], (who: string) => string>> = {
  needs_you: (who) => (who ? `${who} asks` : 'A question for you'),
  pull_request: (who) => (who ? `${who} opened a pull request` : 'A pull request to review'),
  interrupted: (who) => (who ? `${who} was interrupted by a restart` : 'Interrupted by a restart'),
  error: (who) => (who ? `${who}’s last turn failed` : 'Failed'),
};

/** One waiting item that is not an approval: a question from another agent, a pull request, a run that stopped. */
function WaitingCard({ item, stepIn }: { item: InboxItem; stepIn: ReactNode }) {
  const who = useRoleLabel(item.role);
  // A question's title is its first line, cut at 140 characters: drop that line from the body
  // only when the title shows all of it.
  const [firstLine, ...rest] = item.body.split('\n');
  const body = item.kind === 'needs_you' && firstLine?.trim() === item.title.trim() ? rest.join('\n').trim() : item.body;
  const close = () => void resolveInbox(item.id).catch((err: Error) => toast.error({ title: 'Could not dismiss', description: err.message }));
  const hasActions = stepIn || (item.kind === 'pull_request' && item.url) || item.kind === 'interrupted';
  return (
    <Card variant="elevated">
      <BlockStack gap="250">
        <InlineStack gap="150">
          {item.role ? <RoleFace role={item.role} size="xs" decorative /> : null}
          <Text variant="label" tone="secondary">
            {WAITING_LABEL[item.kind]?.(who) ?? 'Waiting on you'}
          </Text>
          <span className="cr-spacer" />
          <IconButton icon="close" iconSize={12} label={item.kind === 'pull_request' ? 'Dismiss pull request notification' : 'Dismiss notification'} onClick={close} />
        </InlineStack>
        <Text variant="bodyLg" weight="medium">
          {item.title}
        </Text>
        {body && item.kind !== 'pull_request' ? <Markdown text={body} /> : null}
        {item.kind === 'needs_you' ? (
          <QuestionAnswer
            threadId={item.threadId}
            sessionId={item.sessionId}
            inboxId={item.id}
            options={item.options}
            recommended={item.recommended}
            multiSelect={item.multiSelect}
            actions={stepIn}
          />
        ) : hasActions ? (
          <InlineStack gap="200" wrap className="inbox-card-actions">
            {stepIn}
            <span className="cr-spacer" />
            {item.kind === 'pull_request' ? (
              <PullRequestActions item={item} />
            ) : item.kind === 'interrupted' ? (
              <Button
                variant="primary"
                icon="play"
                onClick={() => void resumeThread(item.threadId).catch((err: Error) => toast.error({ title: 'Could not resume', description: err.message }))}
              >
                Resume
              </Button>
            ) : null}
          </InlineStack>
        ) : null}
      </BlockStack>
    </Card>
  );
}

/** Review on GitHub and merge the pull request. Merging requires a second click to confirm. */
function PullRequestActions({ item }: { item: InboxItem }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!confirming) return;
    const t = window.setTimeout(() => setConfirming(false), 5000);
    return () => window.clearTimeout(t);
  }, [confirming]);
  const merge = async () => {
    if (!confirming) return setConfirming(true);
    setBusy(true);
    setError('');
    try {
      await mergePullRequest(item.id);
    } catch (err) {
      setError((err as Error).message || 'Could not merge.');
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {item.url ? (
        <>
          <Button icon="arrowUpRight" onClick={() => openExternal(item.url!)}>
            Review on GitHub
          </Button>
          <Button variant="primary" icon="check" disabled={busy} onClick={() => void merge()}>
            {busy ? 'Merging…' : confirming ? 'Confirm merge' : 'Merge'}
          </Button>
        </>
      ) : null}
      {error ? (
        <Text variant="bodySm" tone="critical" role="alert" className="inbox-card-error">
          {error}
        </Text>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------

function StatusLine({ tone = 'secondary', icon, children }: { tone?: 'secondary' | 'caution' | 'critical'; icon?: IconName; children: ReactNode }) {
  return (
    <InlineStack gap="150" className={`status-line status-line--${tone}`}>
      {icon ? <Icon name={icon} size={13} /> : null}
      <Text as="span" variant="bodySm" tone={tone}>
        {children}
      </Text>
    </InlineStack>
  );
}

type Delivery = 'steering' | 'queued' | 'on_resume' | 'dropped' | 'removed' | null;

interface DeliveryInfo {
  state: Delivery;
  /** The text as the agent gets it (the owner may have edited it while it waited). */
  text: string;
  /** Where the agent picked it up: the turn that started with it, or the moment it read it. */
  landedAt: number | null;
}

/**
 * Where an owner message sent while the agent was working stands. Steered: it
 * went into the running turn and waits for the agent's next step. Queued: it
 * waits for the turn it is tagged with to start. Null once the agent has it.
 */
function deliveryOf(event: Ev<'message'>, events: CrewEvent[], session: Session | undefined): DeliveryInfo {
  const info: DeliveryInfo = { state: null, text: event.text, landedAt: null };
  // Held (people tagged each other): part of the conversation, never a waiting chip.
  if (event.delivery === 'held') return info;
  if (event.role !== 'user' || !event.turnId || !event.delivery) return info;
  let mode = event.delivery;
  let turnId = event.turnId;
  let turnDone: TurnStatus | null = null;
  const index = threadIndex(events);
  const updates = index.deliveries.get(event.id) ?? [];
  const turns = new Set([turnId]);
  for (const update of updates) if (update.nextTurnId) turns.add(update.nextTurnId);
  const relevant: CrewEvent[] = [...updates];
  for (const id of turns) relevant.push(...(index.deliveryTurns.get(id) ?? []));
  for (const e of relevant.sort((a, b) => a.id - b.id)) {
    if (e.id <= event.id || e.sessionId !== event.sessionId) continue;
    if (e.type === 'message_delivery' && e.messageId === event.id) {
      if (e.state === 'read') return { ...info, landedAt: e.id };
      if (e.state === 'removed') return { ...info, state: 'removed' };
      if (e.state === 'edited') info.text = e.text ?? info.text;
      if (e.state === 'requeued') {
        mode = 'queue';
        turnId = e.nextTurnId ?? turnId;
      }
      continue;
    }
    if (e.turnId !== turnId) continue;
    if (mode === 'queue' && e.type === 'turn_started') return { ...info, landedAt: e.id };
    if (mode === 'queue' && e.type === 'status') return { ...info, state: 'dropped' };
    if (e.type === 'turn_done') turnDone = e.status;
  }
  if (mode === 'steer') {
    // Stopped before the agent read it; otherwise its fate is still being settled.
    if (turnDone === 'cancelled') return { ...info, state: 'dropped' };
    return { ...info, state: turnDone ? null : 'steering' };
  }
  const status = session?.status;
  return { ...info, state: status === 'interrupted' ? 'on_resume' : status === 'running' || status === 'queued' ? 'queued' : 'dropped' };
}

/** Owner messages the agent does not have yet: shown above the composer. */
function waitingMessages(events: CrewEvent[], session: Session): Array<{ event: Ev<'message'>; info: DeliveryInfo }> {
  const out: Array<{ event: Ev<'message'>; info: DeliveryInfo }> = [];
  for (const e of events) {
    if (e.type !== 'message' || e.sessionId !== session.id || !e.delivery) continue;
    const info = deliveryOf(e, events, session);
    if (info.state === 'steering' || info.state === 'queued' || info.state === 'on_resume') out.push({ event: e, info });
  }
  return out;
}

/**
 * The chat's events in display order. A message sent while the agent worked
 * is left out while it waits (it is a chip above the composer), and then shows
 * where the agent picked it up, with the text it got.
 */
function chatEvents(events: CrewEvent[], session: Session, dropped?: Set<number>): CrewEvent[] {
  const placed: Array<{ key: number; event: CrewEvent }> = [];
  for (const e of events) {
    if (e.sessionId !== session.id) continue;
    if (e.type === 'message' && e.delivery) {
      const info = deliveryOf(e, events, session);
      if (info.state === 'dropped') {
        dropped?.add(e.id);
        placed.push({ key: e.id, event: { ...e, text: info.text } });
      }
      else if (info.state === null) placed.push({ key: (info.landedAt ?? e.id) - 0.5, event: { ...e, text: info.text } });
      continue;
    }
    placed.push({ key: e.id, event: e });
  }
  // Mostly in order already (only a message that waited moves): sort only then.
  const sorted = placed.every((p, i) => i === 0 || placed[i - 1]!.key <= p.key);
  return (sorted ? placed : placed.sort((a, b) => a.key - b.key)).map((p) => p.event);
}

function OwnerMessage({ threadId, event, dropped }: { threadId: string; event: Ev<'message'>; dropped: boolean }) {
  const me = useApp((s) => s.me);
  const colleague = me && event.by && !sameEmail(event.by, me) ? event.by : null;
  const name = usePersonName(colleague);
  const people = useApp((s) => s.people);
  const names = useMemo(() => people.map((p) => p.name), [people]);
  const { quotes, rest } = splitQuotes(event.text, Boolean(event.attachments?.length));
  return (
    <div className={colleague ? 'person-message' : 'owner-message'}>
      {colleague ? (
        <span className="person-message__who">
          <PersonFace email={colleague} size={16} decorative />
          <Text as="span" variant="caption" weight="medium" tone="secondary">
            {name} · {clock(event.ts)}
          </Text>
        </span>
      ) : null}
      <QuoteCards quotes={quotes} />
      <div className="bubble">
        {event.attachments?.length ? <MessageImages threadId={threadId} attachments={event.attachments} /> : null}
        <Markdown text={markMentions(rest, names)} />
      </div>
      {dropped ? (
        <InlineStack gap="100" className="delivery-note">
          <Icon name="alert" size={12} />
          <Text as="span" variant="caption" tone="secondary">
            Not delivered · the work was stopped
          </Text>
        </InlineStack>
      ) : null}
    </div>
  );
}

/** Messages waiting for the agent, above the composer. Until it has one, it can still be edited or taken back. */
function WaitingMessages({ threadId, session }: { threadId: string; session: Session }) {
  const label = useRoleLabel(session.role);
  const events = useApp((s) => s.details[threadId]?.events);
  const waiting = useMemo(() => (events ? waitingMessages(events, session) : []), [events, session]);
  if (!waiting.length) return null;
  return (
    <BlockStack gap="100" className="waiting-list">
      {waiting.map(({ event, info }) => (
        <WaitingChip key={event.id} event={event} info={info} label={label} />
      ))}
    </BlockStack>
  );
}

function WaitingChip({ event, info, label }: { event: Ev<'message'>; info: DeliveryInfo; label: string }) {
  const online = useApp((s) => s.connection === 'online');
  const me = useApp((s) => s.me);
  const [editing, setEditing] = useState(false);
  // Only the typed text is edited (a one-line field): the quotes it starts with stay as they are.
  const { quotes } = splitQuotes(info.text);
  const [draft, setDraft] = useState(() => splitQuotes(info.text).rest);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      setEditing(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const status =
    info.state === 'steering'
      ? `Sending · ${label} reads this at the next step`
      : info.state === 'queued'
        ? `Queued · ${label} gets this when the current turn ends`
        : `Waiting · ${label} gets this on Resume`;
  // Sending: the agent has not read it yet, so a change still goes in before it does.
  // Only by whoever wrote it.
  const mine = !event.by || !me || sameEmail(event.by, me);
  const canChange = (info.state === 'queued' || info.state === 'steering') && online && mine;
  return (
    <div className="waiting-chip">
      <Icon name="clock" size={13} />
      <BlockStack gap="050" className="grow">
        {editing ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (draft.trim()) void act(() => editQueuedMessage(event.id, withQuotes(quotes, draft.trim())));
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !busy) {
                e.preventDefault();
                setEditing(false);
                setError('');
              }
            }}
          >
            <TextField variant="message" label="Edit message" autoFocus value={draft} onChange={setDraft} disabled={busy} />
          </form>
        ) : (
          <Text as="span" variant="bodySm" truncate>
            {splitQuotes(info.text).rest}
          </Text>
        )}
        <Text as="span" variant="caption" tone={error ? 'critical' : 'secondary'} role={error ? 'alert' : undefined}>
          {error || status}
        </Text>
      </BlockStack>
      {canChange ? (
        editing ? (
          <InlineStack gap="100">
            <Button
              size="slim"
              variant="tertiary"
              onClick={() => {
                setEditing(false);
                setError('');
              }}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button size="slim" variant="primary" onClick={() => void act(() => editQueuedMessage(event.id, withQuotes(quotes, draft.trim())))} disabled={busy || !draft.trim()}>
              Save
            </Button>
          </InlineStack>
        ) : (
          <InlineStack gap="100">
            <Button
              size="slim"
              variant="tertiary"
              onClick={() => {
                setDraft(splitQuotes(info.text).rest);
                setEditing(true);
              }}
            >
              Edit
            </Button>
            <Button size="slim" variant="tertiary" onClick={() => void act(() => removeQueuedMessage(event.id))} disabled={busy}>
              Remove
            </Button>
          </InlineStack>
        )
      ) : null}
    </div>
  );
}

const EventRow = memo(function EventRow({
  threadId,
  event,
  role,
  answer,
  dropped = false,
}: {
  threadId: string;
  event: CrewEvent;
  /** The agent whose chat this is. */
  role: string;
  answer?: string;
  dropped?: boolean;
}) {
  const callerLabel = useRoleLabel(event.type === 'turn_started' ? (event.callerRole ?? '') : '');
  switch (event.type) {
    case 'message':
      if (event.role === 'user') return <OwnerMessage threadId={threadId} event={event} dropped={dropped} />;
      return <AgentMarkdown text={event.text} />;
    case 'needs_you':
      return <NeedsYouCard threadId={threadId} event={event} role={role} answer={answer} />;
    case 'approval':
      return <InlineApproval inboxId={event.inboxId} />;
    case 'approval_done': {
      const tool = event.toolName.replace(/^mcp__[^_]+__/, '').replace(/[_-]+/g, ' ').trim();
      return (
        <StatusLine tone={event.approved ? 'secondary' : 'caution'} icon={event.approved ? 'check' : 'alert'}>
          {event.approved ? 'Approved' : event.stopped ? 'Not decided, the work was stopped' : 'Denied'}: {tool || event.toolName}
        </StatusLine>
      );
    }
    case 'design':
      return <DesignCard event={event} />;
    case 'preview':
      return event.inline && event.format === 'html' ? (
        <InlineVisual threadId={threadId} previewId={event.previewId} title={event.title} content={event.content} />
      ) : (
        <DocCard threadId={threadId} event={event} />
      );
    case 'turn_started':
      if (event.callerRole) {
        return (
          <InlineStack gap="250" blockAlign="start">
            <RoleFace role={event.callerRole} size="xl" />
            <BlockStack gap="050" className="grow">
              <Text variant="caption" tone="secondary">
                <strong className="author">Brief from {callerLabel}</strong> · {clock(event.ts)}
              </Text>
              <Markdown
                text={event.prompt
                  .replace(/^\(.*?\)\n\n/, '')
                  .replace(/^Brief from [^\n]*\n\n/, '')
                  .replace(/\n\nYour final message is returned[^\n]*$/, '')}
              />
            </BlockStack>
          </InlineStack>
        );
      }
      return (
        <StatusLine icon="play">
          Resumed after a restart
        </StatusLine>
      );
    case 'turn_done':
      return (
        <StatusLine tone={event.status === 'interrupted' || event.status === 'cancelled' ? 'caution' : 'critical'} icon="alert">
          {event.status === 'interrupted' ? 'Interrupted' : event.status === 'cancelled' ? 'Stopped' : 'Failed'}
          {event.error ? `: ${oneLine(event.error, 300)}` : ''}
        </StatusLine>
      );
    case 'status':
      return <StatusLine>{event.text}</StatusLine>;
    default:
      return null;
  }
});

/**
 * An agent's message in the chat. While it is being written (`draftOf`: its session) the text comes
 * straight from the store, so each piece renders this message alone, not the thread. The finished
 * message takes the draft's place under the same key: one element, nothing jumps or remounts.
 */
const AgentMessage = memo(function AgentMessage({ text, streamKey, draftOf }: { text?: string; streamKey?: string; draftOf?: string }) {
  const live = useDraftText(draftOf);
  return <AgentMarkdown text={live ?? text ?? ''} streamKey={streamKey} streaming={draftOf !== undefined} />;
});

// ---------------------------------------------------------------------------
// Composer: "Reply, or @ an agent", with the agent chip that also does Step in.

function sessionOptions(sessions: ThreadData['sessions'], rootId: string, labels: Record<string, string>) {
  const list = Object.values(sessions).sort((a, b) => a.depth - b.depth || a.createdAt - b.createdAt);
  const seen = new Map<string, number>();
  return list.map((s) => {
    const n = (seen.get(s.role) ?? 0) + 1;
    seen.set(s.role, n);
    const base = roleLabel(labels, s.role);
    return { value: s.id, label: s.id === rootId ? base : `${n > 1 ? `${base} ${n}` : base}`, role: s.role };
  });
}

type SessionOption = ReturnType<typeof sessionOptions>[number];

/**
 * Exact match of a known agent name right after "@", ending at a space or the
 * end of the text. The longest name wins ("@store manager" over "@store").
 * Several sessions of one role: the one whose label it is ("@developer-2"),
 * else the one you are talking to, otherwise ask.
 */
export function resolveMention(
  body: string,
  options: SessionOption[],
  currentSessionId: string,
): { sessionId: string; rest: string } | { error: string } {
  const lower = body.toLowerCase();
  let best: { key: string; matches: SessionOption[] } | undefined;
  for (const o of options) {
    const keys = new Set([o.role, o.label.toLowerCase(), o.label.toLowerCase().replace(/\s+/g, '-')]);
    for (const key of keys) {
      const end = 1 + key.length;
      if (!lower.startsWith('@' + key) || (lower.length > end && !/\s/.test(lower[end]!))) continue;
      if (!best || key.length > best.key.length) best = { key, matches: [o] };
      else if (key === best.key && !best.matches.includes(o)) best.matches.push(o);
    }
  }
  if (!best) {
    const name = /^@(\S+)/.exec(body)?.[1] ?? '';
    return { error: `No agent called @${name} in this thread.` };
  }
  const rest = body.slice(1 + best.key.length).trim();
  if (!rest) return { error: 'Write a message after the @ name.' };
  const byLabel = best.matches.filter((m) => [m.label.toLowerCase(), m.label.toLowerCase().replace(/\s+/g, '-')].includes(best!.key));
  const pick =
    best.matches.length === 1 ? best.matches[0] : byLabel.length === 1 ? byLabel[0] : best.matches.find((m) => m.value === currentSessionId);
  if (!pick) return { error: `There are several ${best.matches[0]!.label} sessions here. Use Step in on the one you mean.` };
  return { sessionId: pick.value, rest };
}

/**
 * "@developer …" in a thread the lead owns: which agent it names. The message
 * itself stays with the lead, who calls that specialist. Names (what the menu
 * writes) first, labels only when no name fits; the longest wins.
 */
export function mentionedRole(body: string, roles: Array<{ name: string; label: string }>): { role: string; rest: string } | { error: string } {
  const lower = body.toLowerCase();
  let best: { key: string; role: string } | undefined;
  for (const byName of [true, false]) {
    for (const r of roles) {
      const keys = byName ? [r.name.toLowerCase()] : [r.label.toLowerCase(), r.label.toLowerCase().replace(/\s+/g, '-')];
      for (const key of keys) {
        const end = 1 + key.length;
        if (!lower.startsWith('@' + key) || (lower.length > end && !/\s/.test(lower[end]!))) continue;
        if (!best || key.length > best.key.length) best = { key, role: r.name };
      }
    }
    if (best) break;
  }
  if (!best) {
    const name = /^@(\S+)/.exec(body)?.[1] ?? '';
    return { error: `No agent called @${name} on this thread's team.` };
  }
  const rest = body.slice(1 + best.key.length).trim();
  if (!rest) return { error: 'Write a message after the @ name.' };
  return { role: best.role, rest };
}

/** An "@specialist" anywhere in the text (after a space), by name or dashed label. */
/** "@<name>" as a word of its own, for any of these names (spaces allowed). */
function mentionsAny(body: string, names: string[]): boolean {
  return names.some((n) => n && new RegExp(`(^|[^\\w@])@${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'i').test(body));
}

function mentionsSpecialist(body: string, roles: Array<{ name: string; label: string; isLead: boolean }>): boolean {
  const keys = new Set(roles.filter((r) => !r.isLead).flatMap((r) => [r.name.toLowerCase(), r.label.toLowerCase().replace(/\s+/g, '-')]));
  // A word of its own: "@developer," counts, "@developer/tools" (a package) does not.
  return [...body.toLowerCase().matchAll(/(?:^|\s)@([\w-]+)(?=$|[\s.,;:!?)])/g)].some((m) => keys.has(m[1]!));
}

const ATTACH_MEDIA_TO_CHAT = 'crew:attach-media-to-chat';

const itemTimestamp = (item: Item): number =>
  item.kind === 'event' ? item.event.ts : item.kind === 'work' ? (item.events[0]?.ts ?? 0) : (item.starts[0]?.ts ?? 0);

/**
 * What was typed but not sent, per agent. The composer moves between the thread and the chat beside
 * a doc (a new element each time), so the draft lives here rather than in its state.
 */
const composerDrafts = new Map<string, { text: string; files: File[]; quotes?: string[] }>();

/**
 * Not given the thread's events (the lines above the box read those themselves): the box does
 * not render again for every step an agent takes while you type.
 */
const ThreadComposer = memo(function ThreadComposer({
  threadId,
  session,
  sessions,
  rootId,
  onSending,
  focusOnOpen = true,
}: {
  threadId: string;
  session: Session;
  /** The thread's agents, by session id. */
  sessions: ThreadData['sessions'];
  rootId: string;
  onSending?: () => void;
  /** Takes focus when it opens: not beside a board that just opened, whose paste is for the board. */
  focusOnOpen?: boolean;
}) {
  const [text, setText] = useState(() => composerDrafts.get(session.id)?.text ?? '');
  const images = useAttachments(composerDrafts.get(session.id)?.files);
  // Passages picked with Reply in the chat: quote cards above the box, sent ahead of the text.
  const [quotes, setQuotes] = useState<string[]>(() => composerDrafts.get(session.id)?.quotes ?? []);
  useEffect(() => {
    if (text || images.files.length || quotes.length) composerDrafts.set(session.id, { text, files: images.files, quotes });
    else composerDrafts.delete(session.id);
  }, [session.id, text, images.files, quotes]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // On a board, the pins picked in its grid go along with the message (to the lead).
  const onBoard = useApp((s) => Boolean((s.threads[threadId] ?? s.details[threadId]?.thread)?.board)) && session.depth === 0;
  const picks = useLivePicks(threadId, onBoard);
  // A board's chat can also make images (Create), with the picked pins as references.
  const canGenerate = useMedia((s) => Boolean(s.models?.image.length)) && onBoard;
  const boardMode = useMedia((s) => s.boardMode[threadId] ?? 'chat');
  const labels = useRoleLabels();
  const label = roleLabel(labels, session.role);
  const online = useApp((s) => s.connection === 'online');
  const working = session.status === 'running' || session.status === 'queued';
  const ref = useRef<HTMLTextAreaElement>(null);
  const options = useMemo(() => sessionOptions(sessions, rootId, labels), [sessions, rootId, labels]);
  // In a thread the lead owns, @ lists the whole team: the question stays here
  // and the lead starts that specialist. Otherwise @ talks to an agent in the thread.
  const roles = useApp((s) => s.roles);
  const benched = useApp((s) => (s.threads[threadId] ?? s.details[threadId]?.thread)?.benched);
  const root = sessions[rootId];
  const leadOwns = !!root && roles.some((r) => r.isLead && r.name === root.role);
  const team = useMemo(
    () => (leadOwns ? roles.filter((r) => r.isLead || !benched?.includes(r.name)).sort((a, b) => Number(b.isLead) - Number(a.isLead)) : []),
    [leadOwns, roles, benched],
  );
  // Typed by hand, a switched-off specialist still goes to the lead, who says it is off.
  const allNames = useMemo(() => (leadOwns ? roles : []), [leadOwns, roles]);
  const me = useApp((s) => s.me);
  const people = useApp((s) => s.people);
  // Team server: on an open thread someone else started that you are not in, Join thread
  // takes the composer's place (the status lines above it stay). Joined here counts at once,
  // so a late state refresh, or a conductor without /follow, cannot lock you out.
  const [joinedHere, setJoinedHere] = useState(false);
  const joined = useApp((s) => {
    const t = s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread;
    if (!me || !t) return true;
    // Left: Join thread again, also on a done thread (so writing there does not quietly rejoin).
    if (t.left?.includes(me)) return false;
    return t.archived || t.createdBy === me || Boolean(t.people?.includes(me));
  });
  // Leaving (here, or in another window) undoes a Join from earlier in this view.
  const leftNow = useApp((s) => {
    const t = s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread;
    return Boolean(me && t?.left?.includes(me));
  });
  useEffect(() => {
    if (leftNow) setJoinedHere(false);
  }, [leftNow]);
  const allProducts = useReferences((s) => s.products);
  const allModels = useReferences((s) => s.models);
  const refMentions = useReferenceMentions();
  const mentions = useMemo<MentionOption[]>(
    () => [
      ...(leadOwns
        ? team.map((r) => ({ value: r.name, label: r.label, description: r.isLead ? 'Keep it with the lead' : r.description, group: 'Agents', prefix: <RoleFace role={r.name} size="sm" decorative /> }))
        : options.map((o) => ({ value: o.label.toLowerCase().replace(/\s+/g, '-'), label: o.label, group: 'Agents', prefix: <RoleFace role={o.role} size="sm" decorative /> }))),
      // Team server: colleagues too. Tagging one makes the agent wait for them.
      ...(me
        ? people
            .filter((p) => p.email !== me)
            .map((p) => ({ value: p.name, label: p.name, description: p.email, group: 'People', prefix: <PersonFace email={p.email} size={20} decorative /> }))
        : []),
      ...refMentions,
    ],
    [leadOwns, team, options, me, people, refMentions],
  );

  // Not on a phone: the keyboard would come up over the conversation you just opened.
  useEffect(() => {
    if (!isPhone() && focusOnOpen) ref.current?.focus();
  }, [session.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // A question answered in a card above: typing goes on here.
  useEffect(() => {
    const onFocus = (e: Event) => {
      if ((e as CustomEvent<string>).detail === threadId && !isPhone()) ref.current?.focus();
    };
    window.addEventListener(FOCUS_COMPOSER, onFocus);
    return () => window.removeEventListener(FOCUS_COMPOSER, onFocus);
  }, [threadId]);
  useEffect(() => {
    const onQuote = (e: Event) => {
      const { threadId: id, text: quote } = (e as CustomEvent<{ threadId: string; text: string }>).detail;
      if (id !== threadId) return;
      setQuotes((q) => (q.includes(quote) ? q : [...q, quote]));
      ref.current?.focus();
    };
    window.addEventListener(QUOTE_SELECTION, onQuote);
    return () => window.removeEventListener(QUOTE_SELECTION, onQuote);
  }, [threadId]);
  const addChatImages = useRef(images.add);
  addChatImages.current = images.add;
  useEffect(() => {
    const onAttachMedia = (e: Event) => {
      const { threadId: id, item } = (e as CustomEvent<{ threadId: string; item: MediaItem }>).detail;
      if (id !== threadId) return;
      setBoardMode(threadId, 'chat');
      void mediaFile(item)
        .then((file) => addChatImages.current([tagFileSource(file, mediaSourceKey(item.id))]))
        .then(() => requestAnimationFrame(() => ref.current?.focus()))
        .catch((err: Error) => toast.error({ title: 'Could not attach generated image', description: err.message }));
    };
    window.addEventListener(ATTACH_MEDIA_TO_CHAT, onAttachMedia);
    return () => window.removeEventListener(ATTACH_MEDIA_TO_CHAT, onAttachMedia);
  }, [threadId]);

  const go = (sessionId: string) => navigate({ name: 'thread', threadId, sessionId: sessionId === rootId ? undefined : sessionId });

  const submit = async () => {
    let body = text.trim();
    if ((!body && !images.files.length && !picks.length) || busy || images.processing) return;
    let target = session;
    // People tagged (@Juliette): with no agent called on as well, the agent waits for them.
    const tagged = me ? mentionedPeople(body, people, me) : [];
    // Tokens already claimed by agents or teammates never attach a shadowed product/model.
    const reservedTokens = new Set<string>([
      ...allNames.flatMap((r) => [r.name.toLowerCase(), r.label.toLowerCase(), r.label.toLowerCase().replace(/\s+/g, '-')]),
      ...options.map((o) => o.label.toLowerCase().replace(/\s+/g, '-')),
      ...(me ? people.filter((p) => p.email !== me).map((p) => p.name.toLowerCase()) : []),
    ]);
    // Products (@handle) and models (@slug) tagged anywhere in the message.
    const taggedRefs = mentionedReferences(body, allProducts, allModels, reservedTokens);
    // "@Juliette, …" or "@Paul Veen, …" starts with a colleague, not an agent.
    const toPerson = Boolean(me && leadingPerson(body, people, me));
    // "@deodorant-original …" starts with a product or model reference, not an agent.
    const toReference = startsWithReference(body, allProducts, allModels);
    // Called on an agent as well (@GM, @developer): it answers, even with people tagged.
    let toAgent =
      mentionsSpecialist(body, roles) ||
      mentionsAny(body, [
        ...roles.filter((r) => r.isLead).flatMap((r) => [r.name, r.label]),
        // An agent in the thread, by its label; not one that reads like a colleague's name ("@Paul Veen" is Paul).
        ...options.map((o) => o.label).filter((l) => !people.some((p) => personName(p.email, people).toLowerCase() === l.toLowerCase())),
      ]);
    if (body.startsWith('@') && !toPerson && leadOwns) {
      // "@developer …" goes to the lead in the main thread, word for word; the lead calls the developer.
      const named = mentionedRole(body, allNames);
      if ('error' in named) {
        if (!toReference) {
          setError(named.error);
          return;
        }
      } else {
        target = root;
        toAgent = true;
        if (roles.find((r) => r.name === named.role)?.isLead) body = named.rest;
      }
    } else if (leadOwns && session.id !== rootId && mentionsSpecialist(body, roles)) {
      // "Please ask @developer …" from a stepped-in session also goes to the lead.
      target = root;
    } else if (body.startsWith('@') && !toPerson) {
      // "@store-manager …" or "@Store manager …" sends to that agent's session in this thread.
      const resolved = resolveMention(body, options, session.id);
      if ('error' in resolved) {
        if (!toReference) {
          setError(resolved.error);
          return;
        }
      } else {
        target = sessions[resolved.sessionId]!;
        body = resolved.rest;
        toAgent = true;
      }
    }
    onSending?.();
    const sentText = text;
    const sentFiles = images.files;
    const sentQuotes = quotes;
    const sentPins = target.depth === 0 ? picks : [];
    setBusy(true);
    setError('');
    try {
      await sendMessage(threadId, withQuotes(sentQuotes, body), target.depth === 0 ? undefined : target.id, undefined, sentFiles, {
        mentions: tagged,
        toAgent,
        ...(sentPins.length ? { pins: sentPins } : {}),
        ...(taggedRefs.productIds.length ? { products: taggedRefs.productIds } : {}),
        ...(taggedRefs.modelIds.length ? { models: taggedRefs.modelIds } : {}),
      });
      if (sentPins.length) clearPinPicks(threadId, sentPins);
      // Sent: the kept draft goes too, also when the composer was closed meanwhile (unless a new one was typed).
      // A closed composer gets no setText: what was sent goes from its kept draft here.
      const kept = composerDrafts.get(session.id);
      if (kept) {
        const left = {
          text: afterSend(kept.text, sentText),
          files: kept.files.filter((f) => !sentFiles.includes(f)),
          quotes: (kept.quotes ?? []).filter((q) => !sentQuotes.includes(q)),
        };
        if (left.text || left.files.length || left.quotes.length) composerDrafts.set(session.id, left);
        else composerDrafts.delete(session.id);
      }
      // Only what was sent goes: anything typed or attached while it was sending stays.
      setText((t) => afterSend(t, sentText));
      images.clearSent(sentFiles);
      setQuotes((q) => q.filter((x) => !sentQuotes.includes(x)));
      if (target.id !== session.id) go(target.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const modeSwitch = canGenerate ? <BoardModeSwitch value={boardMode} onChange={(m) => setBoardMode(threadId, m)} /> : null;
  if (canGenerate && boardMode === 'generate') {
    return (
      <BlockStack gap="200">
        {/* The switch where Chat has it: under the picked pins, right above the composer. */}
        <PickedPins board={threadId} imagesOnly />
        {modeSwitch}
        <GenerateComposer board={threadId} onGenerated={onSending} />
      </BlockStack>
    );
  }

  return (
    <BlockStack gap="200" {...images.dropProps}>
      <TypingLine threadId={threadId} />
      <WaitingMessages threadId={threadId} session={session} />
      <SessionStatus session={session} />
      {session.depth === 0 ? <HeldLine threadId={threadId} session={session} label={label} /> : null}
      {error || images.error ? <StatusLine tone="critical" icon="alert">{error || images.error}</StatusLine> : null}
      {onBoard ? <PickedPins board={threadId} /> : null}
      <QuoteCards quotes={quotes} onRemove={(i) => setQuotes((q) => q.filter((_, j) => j !== i))} />
      <AttachmentTray files={images.files} onRemove={images.remove} />
      {modeSwitch}
      {!joined && !joinedHere ? (
        <JoinThread threadId={threadId} onJoined={() => setJoinedHere(true)} />
      ) : (
      <Composer
        ref={ref}
        // On a phone Return adds a line and the send button sends, as in the ChatGPT and Claude apps.
        enterSends={!isPhoneTouch()}
        label={`Message ${label}`}
        value={text}
        onChange={(t) => {
          setText(t);
          if (me && t.trim()) sendTyping();
        }}
        onSubmit={() => void submit()}
        onPaste={images.onPaste}
        mentions={mentions}
        leading={images.button}
        disabled={!online}
        placeholder={
          session.depth > 0
            ? `Message ${label} directly, or @ an agent`
            : me && people.length > 1
              ? 'Reply, or @ an agent or a colleague'
              : 'Reply, or @ an agent'
        }
        trailing={
          <>
            {working && !text.trim() && !images.files.length && !picks.length ? (
              <IconButton
                tone="primary"
                icon="stop"
                label={`Stop ${label}`}
                disabled={!online}
                onClick={() => void stopSession(session.id).catch((err: Error) => toast.error({ title: `Could not stop ${label}`, description: err.message }))}
              />
            ) : (
              <IconButton tone="primary" icon="arrowUp" label="Send" disabled={(!text.trim() && !images.files.length && !picks.length) || busy || !online || images.processing} onClick={() => void submit()} />
            )}
          </>
        }
      />
      )}
    </BlockStack>
  );
});

/** A colleague's face, with a green dot while they have this thread (or DM) open. */
export function LiveFace({ threadId, email, size }: { threadId: string; email: string; size: number }) {
  const me = useApp((s) => s.me);
  const live = useApp((s) => email !== me && Boolean(s.presence[threadId]?.viewing.includes(email)));
  const name = usePersonName(email);
  return (
    <span className={cx('live-face', live && 'live-face--on')}>
      <PersonFace email={email} size={size} title={live ? `${name} · looking at this now` : name} />
    </span>
  );
}

/**
 * The people in the thread's header: those who took part, then anyone else who has it
 * open right now (a colleague looking into it), with the green dot. Opening a thread
 * does not join it; writing, approving or merging does. Just you: no faces.
 */
function ThreadPeople({ threadId, people }: { threadId: string; people: string[] }) {
  const me = useApp((s) => s.me);
  const viewing = useApp((s) => s.presence[threadId]?.viewing);
  const shown = useMemo(() => {
    const extra = (viewing ?? []).filter((e) => e !== me && !people.includes(e));
    return [...people, ...extra];
  }, [people, viewing, me]);
  if (!shown.some((e) => e !== me)) return null;
  return (
    <>
      {shown.map((p) => (
        <LiveFace key={p} threadId={threadId} email={p} size={24} />
      ))}
    </>
  );
}

/** "Juliette is typing…" above the composer. */
export function TypingLine({ threadId }: { threadId: string }) {
  const me = useApp((s) => s.me);
  const typing = useApp((s) => s.presence[threadId]?.typing);
  const people = useApp((s) => s.people);
  const others = (typing ?? []).filter((e) => !sameEmail(e, me));
  if (!others.length) return null;
  const names = others.map((e) => personName(e, people));
  return (
    <Text as="p" variant="caption" tone="secondary" className="typing-line" aria-live="polite">
      {names.length === 1 ? `${names[0]} is typing…` : `${formatList(names)} are typing…`}
    </Text>
  );
}

/** The agent holds off because people tagged each other: who it waits for, and Go ahead. */
function HeldLine({ threadId, session, label }: { threadId: string; session: Session; label: string }) {
  const people = useApp((s) => s.people);
  const online = useApp((s) => s.connection === 'online');
  const [busy, setBusy] = useState(false);
  const events = useApp((s) => s.details[threadId]?.events);
  const waiting = useMemo(() => {
    if (!events) return [];
    // Released or taken back by the last delivery event, unless that put it back ('rehold').
    const last = new Map<number, string>();
    for (const e of events) if (e.type === 'message_delivery' && e.sessionId === session.id) last.set(e.messageId, e.state);
    const held = events.filter(
      (e): e is Ev<'message'> =>
        e.type === 'message' && e.sessionId === session.id && e.delivery === 'held' && (!last.has(e.id) || last.get(e.id) === 'rehold'),
    );
    return [...new Set(held.flatMap((e) => e.mentions ?? []))];
  }, [events, session.id]);
  if (!waiting.length) return null;
  return (
    <InlineStack gap="150" blockAlign="center" className="session-status held-line">
      <Icon name="clock" size={13} />
      <Text as="span" variant="bodySm" tone="secondary" className="grow">
        {label} is waiting for {formatList(waiting.map((e) => personName(e, people)))}
      </Text>
      <Button
        size="slim"
        variant="secondary"
        icon="play"
        disabled={busy || !online}
        onClick={() => {
          setBusy(true);
          void releaseThread(threadId)
            .catch((err: Error) => toast.error({ title: 'Could not continue', description: err.message }))
            .finally(() => setBusy(false));
        }}
      >
        Go ahead
      </Button>
    </InlineStack>
  );
}

/** "Thinking · 12s" under the last message while the agent works. */
/**
 * The agent message being written right now in this session, if it shows. Not
 * when it restates a question just asked: buildItems leaves that out once
 * finished, so it is not shown while written either.
 */
function useVisibleDraft(session: Session | undefined, events: CrewEvent[] | undefined): string | null {
  // Its key only (the same for as long as it is written): the text is read by the message itself.
  const draft = useDraftKey(session?.id);
  const restates = useMemo(() => {
    if (!draft || !events || !session) return false;
    // The same events and rule as buildItems: the last of these decides.
    const chat = chatEvents(events, session);
    const currentTurn = threadIndex(events).lastTurnStarted.get(session.id)?.turnId;
    for (let i = chat.length - 1; i >= 0; i--) {
      const e = chat[i]!;
      // Only a question from the turn being written, and not in a turn the owner wrote into (the text may answer them).
      if (e.type === 'needs_you')
        return e.turnId === currentTurn && !events.some((x) => x.type === 'message' && x.role === 'user' && x.delivery === 'steer' && x.turnId === e.turnId);
      if (e.type === 'tool_call' || (e.type === 'message' && e.role === 'user')) return false;
    }
    return false;
  }, [draft, events, session]);
  return draft && !restates ? draft : null;
}

function WorkingLine({ session, data, writing }: { session: Session; data: ThreadData; writing: boolean }) {
  const label = useRoleLabel(session.role);
  // writing: the answer shows as it is written; the caret at its end says the agent is busy.
  const startedAt = threadIndex(data.events).lastTurnStarted.get(session.id)?.ts ?? session.updatedAt;
  // Waiting on an agent it asked: that agent's line already shows a spinner.
  const waitingOnAgent = useMemo(() => {
    const done = threadIndex(data.events).subagentDone;
    return data.events.some((e) => e.type === 'subagent_started' && e.sessionId === session.id && !done.has(e.childTurnId));
  }, [data.events, session.id]);
  if (writing || waitingOnAgent || (session.status !== 'running' && session.status !== 'queued')) return null;
  return (
    <InlineStack gap="150" className="working-line">
      <Shimmer>{session.status === 'queued' ? `${label} is queued` : 'Thinking'}</Shimmer>
      <Text as="span" variant="bodySm" tone="tertiary">
        <Elapsed since={startedAt} />
      </Text>
    </InlineStack>
  );
}

function SessionStatus({ session }: { session: Session }) {
  const label = useRoleLabel(session.role);
  // The stop also waits on the owner (the thread is under "Needs you") until it is resumed or dismissed.
  const waiting = useApp((s) => Object.values(s.inbox).find((i) => i.sessionId === session.id && (i.kind === 'interrupted' || i.kind === 'error')));
  const stopped = session.status === 'interrupted' || session.status === 'error';
  if (!stopped && !waiting) return null;
  const failed = stopped ? session.status === 'error' : waiting!.kind === 'error';
  return (
    <InlineStack gap="150" className={`session-status session-status--${failed ? 'error' : 'interrupted'}`}>
      <Icon name="alert" size={13} />
      <Text as="span" variant="bodySm" tone={failed ? 'critical' : 'caution'}>
        {failed ? `${label}’s last turn failed.` : `${label} was interrupted by a restart.`}
      </Text>
      {stopped ? (
        <Button
          size="slim"
          variant="secondary"
          icon="play"
          onClick={() => void resumeSession(session.id).catch((err: Error) => toast.error({ title: `Could not resume ${label}`, description: err.message }))}
        >
          {failed ? 'Retry' : 'Resume'}
        </Button>
      ) : null}
      {waiting ? (
        <Button
          size="slim"
          variant="tertiary"
          onClick={() => void resolveInbox(waiting.id).catch((err: Error) => toast.error({ title: 'Could not dismiss', description: err.message }))}
        >
          Dismiss
        </Button>
      ) : null}
    </InlineStack>
  );
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// A document in the chat: a page preview with its title and first lines. Click to read it.

/** The first real paragraph of a document, as plain text: what it is about, in a line or two. */
export function docExcerpt(content: string, format: string): string {
  let text = '';
  if (format === 'markdown') {
    const blocks = content.replace(/```[\s\S]*?```/g, '').split(/\n\s*\n/);
    text =
      blocks.find((b) => {
        const t = b.trim();
        return t && !/^(#|[-*+] |\d+[.)] |\||>|<|!\[|---|===)/.test(t);
      }) ?? '';
    text = text
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_`~]+/g, '');
  } else if (format === 'html') {
    const doc = new DOMParser().parseFromString(content, 'text/html');
    text = [...doc.querySelectorAll('p')].map((p) => p.textContent ?? '').find((t) => t.trim().length > 40) ?? '';
  }
  return oneLine(text, 240);
}

function readMinutes(content: string, format: string): number {
  const text = format === 'html' ? (new DOMParser().parseFromString(content, 'text/html').body.textContent ?? '') : content;
  return Math.max(1, Math.round(text.split(/\s+/).filter(Boolean).length / 220));
}

function DocCard({ threadId, event }: { threadId: string; event: Ev<'preview'> }) {
  const prose = event.format === 'markdown' || event.format === 'html';
  const excerpt = useMemo(() => (prose ? docExcerpt(event.content, event.format) : ''), [prose, event.content, event.format]);
  const minutes = useMemo(() => (prose ? readMinutes(event.content, event.format) : 0), [prose, event.content, event.format]);
  return (
    <button type="button" className="doc-card cr-focusable" onClick={() => selectPreview(threadId, event.previewId)}>
      <span className="doc-card__kicker">
        <Icon name="document" size={12} />
        Doc
        {minutes ? ` · ${minutes} min read` : ''}
      </span>
      <span className="doc-card__title">{event.title}</span>
      {excerpt ? <span className="doc-card__excerpt">{excerpt}</span> : null}
      <span className="doc-card__read">Read</span>
    </button>
  );
}

/** Share, as an icon button of its own next to Mark done. Highlighted while the thread has a link; either way it opens the share dialog (shown by the app, so ⌘K can open it too). */
/**
 * In place of the composer on a thread you are not in (team server): Join thread puts it
 * in your threads and brings the composer back. In it: you started it, wrote, or joined.
 */
function JoinThread({ threadId, onJoined }: { threadId: string; onJoined: () => void }) {
  const online = useApp((s) => s.connection === 'online');
  const createdBy = useApp((s) => (s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread)?.createdBy);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const starter = usePersonName(createdBy ?? null);
  return (
    <BlockStack gap="200">
      {error ? <StatusLine tone="critical" icon="alert">{error}</StatusLine> : null}
      <div className="cr-composer join-thread">
        <Text as="span" variant="bodySm" tone="secondary" className="grow" truncate>
          {starter ? `${starter}’s thread. Join to reply and keep it in your threads.` : 'Join to reply and keep it in your threads.'}
        </Text>
        <Button
          variant="primary"
          icon="plus"
          disabled={busy || !online}
          onClick={() => {
            setBusy(true);
            setError('');
            void followThread(threadId)
              .then(onJoined, (e: Error) => {
                // A conductor from before Join thread: writing joins the thread there, so just let them write.
                if (/not found/i.test(e.message)) onJoined();
                else setError(e.message);
              })
              .finally(() => setBusy(false));
          }}
        >
          Join thread
        </Button>
      </div>
    </BlockStack>
  );
}

/**
 * The thread's actions behind one outlined ··· button: Mark done (Reopen for a done thread; neither
 * while being marked done), Share (when sharing is on, top level only) and Leave (a team-server
 * thread you are in). The doc keeps its own button beside it.
 */
function ThreadMenu({
  threadId,
  canShare,
  archived,
  closing,
  canLeave,
  board,
}: {
  threadId: string;
  canShare: boolean;
  archived: boolean;
  closing: boolean;
  canLeave: boolean;
  /** A board's chat: no Mark done here, it would close the board (that is Close board, on the board). */
  board: boolean;
}) {
  const sharing = useApp((s) => s.sharing);
  const shared = useApp((s) => Boolean(s.shares[threadId]));
  const items: ActionMenuItem[] = [];
  if (!closing && !board) {
    items.push(
      archived
        ? { label: 'Reopen', shortcut: 'mod+shift+d', onSelect: () => reopen(threadId) }
        : { label: 'Mark done', shortcut: 'mod+shift+d', onSelect: () => closeWithUndo(threadId) },
    );
  }
  if (canShare && sharing) items.push({ label: shared ? 'Sharing…' : 'Share…', onSelect: () => openShareDialog(threadId) });
  if (canLeave && !closing) items.push({ label: 'Leave thread', separated: true, onSelect: () => leave(threadId) });
  if (!items.length) return null;
  // Shared with a link: said on the button too, and marked with a subtle dot so it shows without opening the menu.
  const isShared = canShare && sharing && shared;
  const label = isShared ? 'Thread actions · shared with a link' : 'Thread actions';
  return (
    <ActionMenu
      label="Thread actions"
      items={items}
      trigger={<IconButton icon="more" tone="outline" size="md" label={label} className={isShared ? 'thread-menu-trigger--shared' : undefined} />}
    />
  );
}

// Where each agent's chat was when a doc opened over it: back from the doc, it opens there again.
// Kept outside the view, which is made fresh when you switch agents with the doc open. The place is
// the first message whose top is in view and how far it sits from the top, so a section that opens or
// closes above does not move it. Its first words find it again if a row above it went away meanwhile.
type ChatPlace = { index: number; offset: number; text: string; stick: boolean };
const chatPlaces = new Map<string, ChatPlace>();

function chatPlace(el: HTMLElement, stick: boolean): ChatPlace {
  const kids = el.firstElementChild?.children;
  const box = el.getBoundingClientRect();
  if (!kids?.length) return { index: 0, offset: 0, text: '', stick };
  // The first one whose bottom is below the top edge (they are in order, so a binary search).
  let lo = 0;
  let hi = kids.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (kids[mid]!.getBoundingClientRect().bottom > box.top) hi = mid;
    else lo = mid + 1;
  }
  // Cut off at the top: the next one, if it starts in view (the cut one may open or close).
  const next = kids[lo + 1];
  if (kids[lo]!.getBoundingClientRect().top < box.top && next && next.getBoundingClientRect().top < box.bottom) lo += 1;
  const kid = kids[lo]!;
  return { index: lo, offset: kid.getBoundingClientRect().top - box.top, text: (kid.textContent ?? '').slice(0, 80), stick };
}

/** The row a place points at: the same first words near where it was, else the same position. */
function placeRow(el: HTMLElement, p: ChatPlace): Element | undefined {
  const kids = el.firstElementChild?.children;
  if (!kids) return undefined;
  for (let d = 0; d <= 5 && p.text; d++) {
    for (const i of d ? [p.index - d, p.index + d] : [p.index]) {
      if ((kids[i]?.textContent ?? '').slice(0, 80) === p.text) return kids[i];
    }
  }
  return kids[p.index];
}

/** Isolated 30s relative timestamp so ThreadView itself does not re-render every 30s. */
function ThreadMetaBadge({
  createdAt,
  starter,
  benched,
  labels,
  showSpend,
  usage,
}: {
  createdAt: number;
  starter: string | null;
  benched?: string[];
  labels: Record<string, string>;
  showSpend: boolean;
  usage: Usage;
}) {
  const now = useNow(30_000);
  const spent = showSpend ? usageLabel(usage) : '';
  return (
    <Tip
      content={[
        starter ? `Started by ${starter}` : '',
        `Started ${ago(createdAt, now)}`,
        benched?.length ? `Without ${formatList(benched.map((r) => roleLabel(labels, r)))}` : '',
        spent ? usageTitle(usage) : '',
      ]
        .filter(Boolean)
        .join(' · ')}
    >
      <span className="header-meta phone-hide numeric">{spent || ago(createdAt, now)}</span>
    </Tip>
  );
}

export function ThreadView({ threadId, sessionId, design }: { threadId: string; sessionId?: string; /** Open on this design (its artboard), the chat beside it when asked. */ design?: DesignResponse }) {
  const thread = useApp((s) => s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread);
  /** Marked done, its Undo moment still running. */
  const closing = useApp((s) => Boolean(s.closing[threadId]));
  const loadError = useApp((s) => s.loadErrors[threadId]);
  const data = useApp((s) => s.details[threadId]);
  const previewOpen = useApp((s) => s.previewOpen);
  const showSpend = useApp((s) => s.showSpend);
  const docs = usePreviewDocs(threadId, true);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const jumping = useRef(false);
  const placeSaveTimer = useRef<number | undefined>(undefined);
  const [showJump, setShowJump] = useState(false);
  // The lead's chat is the same with or without its id in the route.
  const placeKey = `${threadId}:${sessionId && sessionId !== thread?.rootSessionId ? sessionId : ''}`;
  const labels = useRoleLabels();
  const me = useApp((s) => s.me);
  const starter = usePersonName(me && thread?.createdBy && !sameEmail(thread.createdBy, me) ? thread.createdBy : null);
  useEffect(() => () => window.clearTimeout(placeSaveTimer.current), []);

  const rootId = thread?.rootSessionId ?? '';
  const session = data?.sessions[sessionId ?? rootId];
  // Rows that did not change stay the objects they were (keepItems), so they do not render again.
  const events = data?.events;
  const shownItems = useRef<Item[]>([]);
  const sessions = data?.sessions;
  const items = useMemo(
    () => (shownItems.current = keepItems(shownItems.current, events && session && sessions ? buildItems(events, session, labels, sessions) : [])),
    [events, session, labels, sessions],
  );
  const mediaItems = useMedia((s) => s.items);
  // The lead's chat shows what was made in Create for this thread: on a board from its Generate
  // composer or its agent, in a chat by its agents (asked to make images, they make them here).
  // A specialist's chat shows what that specialist made.
  const onLead = session?.depth === 0;
  const isBoard = Boolean(thread?.board);
  const onBoardLead = isBoard && onLead;
  const mediaSession = session && !onLead ? session.id : undefined;
  const hasSession = Boolean(session);
  useEffect(() => {
    if (hasSession) void loadThreadMedia(threadId, { board: isBoard });
  }, [hasSession, isBoard, threadId]);
  const boardPins = useMemo(() => (isBoard ? pinsOf(events) : []), [isBoard, events]);
  const boardBatches = useMemo(
    () => (onLead || mediaSession ? threadMediaBatches(mediaItems, threadId, mediaSession) : []),
    [onLead, mediaSession, mediaItems, threadId],
  );
  const timeline = useMemo(() => {
    const entries: Array<
      | { kind: 'item'; item: Item; itemIndex: number; ts: number }
      | { kind: 'batch'; batch: MediaBatch; ts: number }
    > = items.map((item, itemIndex) => ({ kind: 'item', item, itemIndex, ts: itemTimestamp(item) }));
    for (const batch of boardBatches) entries.push({ kind: 'batch', batch, ts: batch.createdAt });
    if (boardBatches.length) entries.sort((a, b) => a.ts - b.ts);
    return entries;
  }, [items, boardBatches]);
  const handleEditBoardMedia = useCallback(
    (item: MediaItem) => {
      editInBoardComposer(threadId, item);
      setBoardMode(threadId, 'generate');
    },
    [threadId],
  );
  const handleChatBoardMedia = useCallback(
    (item: MediaItem) => {
      window.dispatchEvent(new CustomEvent(ATTACH_MEDIA_TO_CHAT, { detail: { threadId, item } }));
    },
    [threadId],
  );
  const streamKeys = useApp((s) => s.streamKeys);
  const draft = useVisibleDraft(session, events);
  const parent = session?.parentSessionId ? data?.sessions[session.parentSessionId] : undefined;
  // A doc opens full size in place of the chat. The chat can slide out on its left (⌘J).
  const reading = !design && previewOpen && docs.length > 0;
  // A board (its lead's chat): the grid of pins. A board opens full width; its chat slides in beside
  // it only when asked (Chat, ⌘J), and stays open while the board does (clicking it again keeps it).
  // A board that waits on you opens with its chat: that is where its question is.
  const boardMode = Boolean(thread?.board) && !design && Boolean(data) && (!sessionId || sessionId === thread?.rootSessionId) && !reading;
  // A design: its artboard full size, its thread's chat beside it when asked (Chat, ⌘J), opened
  // the way it was left on this device.
  const designMode = Boolean(design) && Boolean(data);
  const [designChat, setDesignChatState] = useState(() => (design ? designChatWas(design.id) : false));
  const setDesignChat = useCallback(
    (open: boolean) => {
      setDesignChatState(open);
      if (design) rememberDesignChat(design.id, open);
    },
    [design],
  );
  const [designChatMounted, setDesignChatMounted] = useState(designChat);
  if (designChat && !designChatMounted) setDesignChatMounted(true);
  useEffect(() => {
    if (designChat || !designChatMounted) return;
    const t = setTimeout(() => setDesignChatMounted(false), 180);
    return () => clearTimeout(t);
  }, [designChat, designChatMounted]);
  useEffect(() => {
    if (!designMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isModKey(e) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'j') return;
      e.preventDefault();
      if (!e.repeat) setDesignChatState((c) => (design && rememberDesignChat(design.id, !c), !c));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [designMode, design]);
  const [boardChat, setBoardChat] = useState(() => waitingByThread(getState()).waiting.some((w) => w.threadId === threadId));
  // The board's chat opened by hand (⌘J, Chat): its message box takes focus. Until then the board
  // has it, so an image pasted there goes on the board.
  const [boardChatAsked, setBoardChatAsked] = useState(false);
  useEffect(() => setBoardChatAsked(false), [threadId]);
  const [boardChatMounted, setBoardChatMounted] = useState(boardChat);
  if (boardChat && !boardChatMounted) setBoardChatMounted(true);
  useEffect(() => {
    if (boardChat || !boardChatMounted) return;
    const t = setTimeout(() => setBoardChatMounted(false), 180);
    return () => clearTimeout(t);
  }, [boardChat, boardChatMounted]);
  const chatBeside = useApp((s) => s.chatBeside);
  const chatShown = designMode ? designChat : boardMode ? boardChat : !reading || chatBeside;

  // Looking at a thread's chat reads it, including a turn that finishes while it is open; not while
  // another app is in front, or while reading a full-screen doc/design with the chat closed. Before
  // paint, so the open thread does not flash unread in the sidebar when its turn ends.
  useLayoutEffect(() => {
    if (!chatShown) return;
    const look = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) markThreadSeen(threadId);
    };
    look();
    document.addEventListener('visibilitychange', look);
    window.addEventListener('focus', look);
    return () => {
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('focus', look);
    };
  }, [threadId, thread?.updatedAt, chatShown]);

  // The chat slides out from the left; on hide it stays mounted while it slides back.
  const [chatMounted, setChatMounted] = useState(false);
  if (chatBeside && !chatMounted) setChatMounted(true);
  useEffect(() => {
    if (chatBeside || !chatMounted) return;
    const t = setTimeout(() => setChatMounted(false), 180);
    return () => clearTimeout(t);
  }, [chatBeside, chatMounted]);

  useEffect(() => {
    if (reading) return;
    // Leaving the doc: no chat sliding out, so a doc opened right after starts full size.
    // (Closing the doc clears the chat beside it in the store; a thread still loading keeps the one it reopens with.)
    setChatMounted(false);
  }, [reading]);
  // Reopened on a doc that is gone (a browser tab does not outlive the app): the chat instead.
  // Not another doc of the thread either: the chat it was left beside belongs to that one.
  const loaded = Boolean(data);
  const allDocs = usePreviewDocs(threadId);
  const selectedDoc = useApp((s) => s.preview[threadId]);
  const selectedGone = Boolean(selectedDoc) && !allDocs.some((d) => d.id === selectedDoc);
  useEffect(() => {
    if (!loaded || !previewOpen) return;
    if (selectedGone) forgetPreview(threadId);
    else if (docs.length === 0) togglePreview(false);
  }, [loaded, previewOpen, docs.length, selectedGone, threadId]);
  // The doc comes back as it was hidden: beside the chat, or full width (also the first time).
  const besideWhenHidden = useRef(false);
  useEffect(() => {
    if (reading) besideWhenHidden.current = chatBeside;
  }, [reading, chatBeside]);
  const showDoc = () => {
    togglePreview(true);
    if (besideWhenHidden.current) setChatBeside(true);
    // Focus follows the toggle to the doc's header, unless the chat's message box took it.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) document.querySelector<HTMLElement>('.pane-doc [data-doc-toggle]')?.focus();
    });
  };
  // ⌘J in the chat: the thread's doc (the one last open, else the newest).
  const hasDocs = docs.length > 0;
  useEffect(() => {
    if (!boardMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isModKey(e) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'j') return;
      e.preventDefault();
      if (e.repeat) return;
      setBoardChatAsked(true);
      setBoardChat((c) => !c);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [boardMode]);
  useEffect(() => {
    if (reading || !hasDocs || boardMode || designMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isModKey(e) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'j') return;
      e.preventDefault();
      // A held key opens the doc once, and does not go on to toggle the chat beside it.
      if (!e.repeat) showDoc();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [reading, hasDocs, boardMode, designMode]);
  // ⌘J: the chat beside the page. Esc: back to the thread, also when the chat is beside it.
  useEffect(() => {
    if (!reading) return;
    const onKey = (e: KeyboardEvent) => {
      if (isModKey(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        if (!e.repeat) setChatBeside(!getState().chatBeside);
        return;
      }
      if (e.key !== 'Escape' || e.defaultPrevented || e.metaKey || e.altKey || e.ctrlKey) return;
      // In a field, Esc only leaves when there is nothing typed to lose.
      const t = e.target as HTMLElement | null;
      // Only the composer: an empty field in a question card still has picked answers to lose.
      const field = t?.closest<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
      if (t?.closest('[contenteditable="true"]') || (field && (field.value || !field.closest('.composer-dock')))) return;
      // An open dialog, menu, list, popover, mobile nav drawer, or the ask-about-this bar handles its own Escape.
      if (
        document.querySelector(
          '.app.nav-open, [role="dialog"], [role="alertdialog"], [data-slot="dialog-content"][data-open], [data-slot="menu-content"][data-open], [data-slot="popover-content"][data-open], [data-slot="select-content"][data-open], [data-slot="combobox-content"][data-open], .cr-peek, .note-bar, .web-frame.is-commenting',
        )
      )
        return;
      e.preventDefault();
      togglePreview(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [reading]);

  // Back from a doc: the chat at its place. Before the effects below, so they follow the restored stick.
  const wasReading = useRef(reading);
  // Opened fresh (not from a doc): places from an earlier visit do not count, for any agent.
  useLayoutEffect(() => {
    if (!wasReading.current) chatPlaces.clear();
  }, [placeKey]);
  useLayoutEffect(() => {
    const left = wasReading.current && !reading;
    wasReading.current = reading;
    const el = scroller.current;
    if (!left || !el) return;
    const p = chatPlaces.get(placeKey);
    // Never scrolled: it was at the bottom, following along.
    stick.current = p?.stick ?? true;
    const kid = p && !p.stick ? placeRow(el, p) : undefined;
    if (kid) el.scrollTop += kid.getBoundingClientRect().top - el.getBoundingClientRect().top - p!.offset;
  }, [reading, placeKey]);
  // The chat beside a doc or board starts fresh, scrolled to its top: open it where the chat was, else at the bottom.
  const wasShown = useRef(false);
  useLayoutEffect(() => {
    const opened = !wasShown.current && chatShown;
    wasShown.current = chatShown;
    const el = scroller.current;
    if (!opened || (!reading && !boardMode && !designMode) || !el) return;
    const p = chatPlaces.get(placeKey);
    const kid = p && !p.stick ? placeRow(el, p) : undefined;
    stick.current = !kid;
    if (kid) el.scrollTop += kid.getBoundingClientRect().top - el.getBoundingClientRect().top - p!.offset;
    else el.scrollTop = el.scrollHeight;
  }, [chatShown, reading, boardMode, designMode, placeKey]);
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items.length, boardBatches.length, data?.events.length, chatShown, reading]);
  // A message that grows while it is written: stay at the bottom, unless scrolled up.
  const hasData = Boolean(data && session);
  useEffect(() => {
    const el = scroller.current;
    const content = el?.firstElementChild;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [hasData, chatShown, reading]);
  useEffect(() => {
    stick.current = true;
    jumping.current = false;
    setShowJump(false);
  }, [sessionId]);
  // Sending: back down to the answer, also when scrolled up.
  // The composer keeps the one function, whatever render it came from: it does not render again for it.
  const sending = useRef<() => void>(() => undefined);
  const onSending = useCallback(() => sending.current(), []);
  const toBottom = (smooth = false) => {
    stick.current = true;
    setShowJump(false);
    // Also from the chat beside a doc: closing the doc lands at the bottom, still following.
    chatPlaces.delete(placeKey);
    const el = scroller.current;
    if (!el) return;
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (smooth && !reduced) {
      jumping.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      jumping.current = false;
      el.scrollTop = el.scrollHeight;
    }
  };

  sending.current = () => toBottom();

  if (!thread || !data || !session) {
    const missing = loadError || (data && !session);
    return (
      <Panel as="main" className="pane-main pane-main--chat">
        <PanelHeader size="lg" />
        <div className="pane-center">
          {missing ? (
            <BlockStack gap="300" inlineAlign="center">
              <Text as="p" tone="secondary" role="alert">
                {loadError ? `This thread could not be opened: ${loadError}` : 'That agent is not part of this thread.'}
              </Text>
              <InlineStack gap="200">
                {loadError ? (
                  <Button variant="primary" onClick={() => void loadThread(threadId)}>
                    Retry
                  </Button>
                ) : null}
                <Button variant="secondary" onClick={() => navigate(loadError ? { name: 'new' } : { name: 'thread', threadId })}>
                  {loadError ? 'Start a new thread' : 'Open the thread'}
                </Button>
              </InlineStack>
            </BlockStack>
          ) : (
            <Shimmer>Loading</Shimmer>
          )}
        </div>
      </Panel>
    );
  }

  const label = roleLabel(labels, session.role);
  const lastIndex = items.length - 1;
  const sessionRunning = session.status === 'running';

  const conversation = (
    <>
      <div
        className="pane-scroll"
        ref={scroller}
        onWheel={() => {
          jumping.current = false;
        }}
        onTouchStart={() => {
          jumping.current = false;
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          if (jumping.current) {
            if (dist < 80) jumping.current = false;
            else return;
          }
          stick.current = dist < 80;
          setShowJump(dist > 180);
          // The chat beside a doc is narrower: only the full chat's place counts.
          // When stuck at the bottom, restore already scrolls to bottom without measuring rows;
          // when scrolled up, debounce chatPlace() so scrolling never thrashes layout or textContent.
          if (!reading) {
            window.clearTimeout(placeSaveTimer.current);
            if (stick.current) {
              chatPlaces.delete(placeKey);
            } else {
              placeSaveTimer.current = window.setTimeout(() => {
                if (scroller.current && !stick.current) chatPlaces.set(placeKey, chatPlace(scroller.current, false));
              }, 150);
            }
          }
        }}
      >
        <SelectionReply threadId={threadId} scroller={scroller} />
        <div className="chat">
          {timeline.length === 0 && !draft ? (
            <Text tone="secondary">
              {session.depth > 0
                ? `Nothing from ${label} yet.`
                : thread.board
                  ? `Ask ${label} about this board, or switch to Generate below. Generated images land here first so you can review, edit, or pin the ones you want.`
                  : 'Nothing here yet.'}
            </Text>
          ) : (
            [
              ...timeline.map((entry) => {
                if (entry.kind === 'batch') {
                  return (
                    <GenerationBatch
                      key={`gen:${entry.batch.jobId}`}
                      thread={thread}
                      batch={entry.batch}
                      pins={boardPins}
                      onEdit={onBoardLead ? handleEditBoardMedia : undefined}
                      onChat={handleChatBoardMedia}
                    />
                  );
                }
                const { item, itemIndex: i } = entry;
                return item.kind === 'event' && item.event.type === 'message' && item.event.role === 'assistant' ? (
                  // A streamed message keeps its draft's key: the same element, so nothing jumps.
                  <AgentMessage
                    key={streamKeys[item.event.id] ?? item.event.id}
                    text={item.event.text}
                    streamKey={streamKeys[item.event.id]}
                  />
                ) : item.kind === 'work' ? (
                  <WorkGroup key={item.id} events={item.events} results={item.results} live={sessionRunning && i === lastIndex} />
                ) : item.kind === 'subagents' ? (
                  <SubagentGroup key={item.id} threadId={threadId} infos={item.infos} />
                ) : (
                  <EventRow key={item.event.id} threadId={threadId} event={item.event} role={session.role} answer={item.answer} dropped={item.dropped} />
                );
              }),
              // The message being written, in the same list, so the finished one takes its place.
              draft ? <AgentMessage key={draft} streamKey={draft} draftOf={session.id} /> : null,
            ]
          )}
          <WorkingLine session={session} data={data} writing={Boolean(draft)} />
        </div>
        {/* Inside the scroller and sticky at its foot: the chat scrolls on right under the box, not cut off above it. */}
        <div className="composer-dock">
          {showJump ? (
            <button type="button" className="jump-bottom cr-focusable" onClick={() => toBottom(true)}>
              <Icon name="chevronDown" size={13} />
              Jump to latest
            </button>
          ) : null}
          <ThreadWaiting threadId={threadId} session={session} rootId={rootId} />
          {/* Keyed by session: a draft never follows you to another agent. */}
          <ThreadComposer
            key={session.id}
            threadId={threadId}
            session={session}
            sessions={data.sessions}
            rootId={rootId}
            onSending={onSending}
            focusOnOpen={designMode ? designChat : !boardMode || boardChatAsked}
          />
        </div>
      </div>
    </>
  );

  if (designMode && design) {
    return (
      <>
        {designChat || designChatMounted ? (
          <>
            <ChatBeside title={thread.title} leaving={!designChat} onClose={() => setDesignChat(false)}>
              {conversation}
            </ChatBeside>
            {designChat ? (
              <PaneResizer target="before" label="Resize the chat" min={320} minOther={380} onResize={setPreviewWidth} onReset={() => setPreviewWidth(null)} />
            ) : null}
          </>
        ) : null}
        <DesignCanvas design={design} chatShown={designChat} threadTitle={thread.title} onToggleChat={() => setDesignChat(!designChat)} />
      </>
    );
  }

  // One header for the full chat and the chat beside a doc: the doc toggle differs.
  const headerItems = (beside: boolean) => (
    <>
      {session.depth > 0 ? (
        <InlineStack gap="200" className="thread-title">
          <IconButton
            icon="chevronLeft"
            label={`Back to ${labels[parent?.role ?? ''] ?? 'the thread'}`}
            onClick={() => navigate({ name: 'thread', threadId, sessionId: !parent || parent.depth === 0 ? undefined : parent.id })}
          />
          <RoleFace role={session.role} size="md" />
          <BlockStack className="thread-title__text">
            <Text variant="headingMd" as="h1" leading="tight" truncate>
              {label}
            </Text>
            <Text variant="caption" tone="secondary" leading="tight" truncate>
              Stepped in · {engineName(session.engine)} · {modelLabel(session.engine, session.model, session.reasoning)} · {thread.title}
            </Text>
          </BlockStack>
        </InlineStack>
      ) : (
        <div className="thread-title thread-title__text">
          {/* Just the title, as Linear: who is in it shows as faces, the rest is on hover. */}
          <ThreadTitle threadId={threadId} title={thread.title} />
        </div>
      )}
      <span className="cr-spacer" />
      {/* The model the thread owner runs on in this thread, picked when it started. */}
      {session.depth === 0 ? (
        <Tip content={`${engineName(session.engine)} · ${modelLabel(session.engine, session.model, session.reasoning)}`}>
          <span className="header-meta header-meta--model phone-hide">
            {modelLabel(session.engine, session.model, session.reasoning)}
          </span>
        </Tip>
      ) : null}
      <ThreadMetaBadge
        createdAt={thread.createdAt}
        starter={starter}
        benched={thread.benched}
        labels={labels}
        showSpend={showSpend}
        usage={thread.usage}
      />
      {/* Everyone in the thread in one overlapping pile: the people first, then the agents. */}
      <span className="header-faces face-pile phone-hide" role="group" aria-label="In this thread">
        {me ? <ThreadPeople threadId={threadId} people={thread.people ?? []} /> : null}
        {thread.roles.map((r) => (
          <RoleFace key={r} role={r} size="md" />
        ))}
      </span>
      <ThreadMenu threadId={threadId} canShare={session.depth === 0} archived={Boolean(thread.archived)} closing={closing} canLeave={Boolean(me) && isMine(thread, me)} board={Boolean(thread.board)} />
      {/* The side-panel toggle where the doc's own is: the thread's doc (the one last open, else the newest),
          shown as it was hidden. Beside a doc the pane controls are the doc's, unless the window is too
          narrow for both and the chat covers the doc: then it looks like the full chat, and has its toggle. */}
      {beside ? (
        <IconButton icon="panelRight" size="md" label="Show doc" shortcut="mod+j" onClick={() => setChatBeside(false)} className="chat-beside__doc-toggle" />
      ) : docs.length ? (
        <IconButton icon="panelRight" size="md" label="Show doc" shortcut="mod+j" onClick={showDoc} data-doc-toggle="" />
      ) : null}
    </>
  );
  if (boardMode) {
    return (
      <>
        {boardChat || boardChatMounted ? (
          <>
            <ChatBeside title="Chat" leaving={!boardChat} onClose={() => setBoardChat(false)}>
              {conversation}
            </ChatBeside>
            {boardChat ? (
              <PaneResizer target="before" label="Resize the chat" min={320} minOther={380} onResize={setPreviewWidth} onReset={() => setPreviewWidth(null)} />
            ) : null}
          </>
        ) : null}
        <BoardPage board={thread} chatShown={boardChat} onToggleChat={() => {
            setBoardChatAsked(true);
            setBoardChat(true);
          }}
        />
      </>
    );
  }

  if (reading) {
    return (
      <>
        {chatBeside || chatMounted ? (
          <>
            <ChatBeside header={headerItems(true)} leaving={!chatBeside}>
              {conversation}
            </ChatBeside>
            {/* Not while it slides out: a drag would outlive the handle. */}
            {chatBeside ? (
              <PaneResizer target="before" label="Resize the chat" min={320} minOther={380} onResize={setPreviewWidth} onReset={() => setPreviewWidth(null)} />
            ) : null}
          </>
        ) : null}
        <DocPage
          threadId={threadId}
          threadTitle={thread.title}
          docs={docs}
          chatShown={chatBeside}
          onToggleChat={() => setChatBeside(!chatBeside)}
          askLabel={label}
          askSessionId={session.depth > 0 ? session.id : undefined}
          onAsked={() => {
            // A note sent is a message sent: the chat opens at the bottom, on its answer.
            toBottom();
            setChatBeside(true);
          }}
        />
      </>
    );
  }

  return (
    <Panel as="main" className="pane-main pane-main--chat">
      <PanelHeader size="lg">{headerItems(false)}</PanelHeader>

      {conversation}
    </Panel>
  );
}

/** Designs whose chat was left open beside them, on this device. */
const DESIGN_CHAT_KEY = 'crew.designs.chat';
function designChatWas(id: string): boolean {
  try {
    return Boolean((JSON.parse(localStorage.getItem(DESIGN_CHAT_KEY) ?? '{}') as Record<string, true>)[id]);
  } catch {
    return false;
  }
}
function rememberDesignChat(id: string, open: boolean): void {
  try {
    const kept = JSON.parse(localStorage.getItem(DESIGN_CHAT_KEY) ?? '{}') as Record<string, true>;
    if (open) kept[id] = true;
    else delete kept[id];
    localStorage.setItem(DESIGN_CHAT_KEY, JSON.stringify(kept));
  } catch {
    /* remembered for this session only */
  }
}
