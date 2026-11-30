import { useEffect, useMemo } from 'react';
import type { InboxItem, Thread } from '@crew/protocol';
import { Button, Dot, IconButton, Icon, ListItem, Spinner, Text, cx } from '@crew/ui';
import { dmName, dmUnread, ensureThreads, forMe, isMine, navigate, personName, startConductor, togglePreview, useApp } from '../store';
import { OnlineFace, PersonFace, RoleFaces, age, usageLabel, usageTitle, useNow, useRoleLabels, useUpdateWaiting } from './common';

/** Threads the sidebar loaded once to learn their title and owner (see Sidebar). */
const askedForThread = new Set<string>();

/** What one waiting item asks of the owner, in a line. */
function waitingLine(item: InboxItem, roles: Record<string, string>, by: string): string {
  const who = roles[item.role] ?? item.role;
  switch (item.kind) {
    case 'approval':
      return who ? `${who}: ${item.title}` : item.title;
    case 'pull_request':
      return `Pull request to review: ${item.title}`;
    case 'mention':
      return by ? `${by} tagged you` : 'You were tagged';
    case 'interrupted':
      return who ? `${who} was interrupted` : 'Interrupted';
    case 'error':
      return who ? `${who} failed` : 'Failed';
    default:
      return who ? `${who} asks: ${item.title}` : item.title;
  }
}

/**
 * The whole app in one list: what waits on you first, then the other threads, then people.
 * Everything else (docs, closed threads, the agents) is found with search, ⌘K.
 */
export function Sidebar({ onSearch }: { onSearch: () => void }) {
  const view = useApp((s) => s.view);
  const teamName = useApp((s) => s.teamName) || 'Crew';
  const threads = useApp((s) => s.threads);
  const details = useApp((s) => s.details);
  const me = useApp((s) => s.me);
  const people = useApp((s) => s.people);
  const showSpend = useApp((s) => s.showSpend);
  const done = useApp((s) => s.done);
  const doneCount = Object.keys(done).length;
  const inbox = useApp((s) => s.inbox);
  const inboxRead = useApp((s) => s.inboxRead);
  const activity = useApp((s) => s.activity);
  const connection = useApp((s) => s.connection);
  const starting = useApp((s) => s.conductorStarting);
  const canStart = connection === 'offline' && Boolean(window.crewHost?.startConductor);
  const collapsed = useApp((s) => s.sidebarCollapsed);
  const unreadDms = useApp((s) => Object.values(s.dms).filter((d) => dmUnread(d, s.dmSeen, s.me) && !(s.view.name === 'dm' && s.view.dmId === d.id)).length);
  const labels = useRoleLabels();
  const now = useNow(1000);
  const appUpdate = useUpdateWaiting(window.crewHost?.updateCheck);
  const teamUpdate = useUpdateWaiting(window.crewHost?.teamCheck);
  const update = appUpdate ?? teamUpdate;

  /**
   * What waits on me, newest first, by thread. A closed thread still counts. On a team server a
   * thread we know nothing about yet waits until it is loaded (it may be someone else's); a tag is
   * always for me.
   */
  const { waiting, unknown } = useMemo(() => {
    const byThread = new Map<string, InboxItem[]>();
    const unknown = new Set<string>();
    for (const i of Object.values(inbox)) {
      if (!forMe(i, me)) continue;
      const t = threads[i.threadId] ?? done[i.threadId] ?? details[i.threadId]?.thread;
      if (!t) unknown.add(i.threadId);
      if (t ? !isMine(t, me) : me && i.kind !== 'mention') continue;
      byThread.set(i.threadId, [...(byThread.get(i.threadId) ?? []), i]);
    }
    const waiting = [...byThread.entries()]
      .map(([threadId, items]) => ({ threadId, items: items.sort((a, b) => b.createdAt - a.createdAt) }))
      .sort((a, b) => b.items[0]!.createdAt - a.items[0]!.createdAt);
    return { waiting, unknown: [...unknown] };
  }, [inbox, threads, done, details, me]);
  const waitingIds = useMemo(() => new Set(waiting.map((w) => w.threadId)), [waiting]);
  // A thread we know nothing about (closed, older than the Done list) is loaded once, for its
  // title and whose it is. Once only: the thread cache is small, so asking again whenever it was
  // dropped would load the same histories over and over.
  useEffect(() => {
    const ids = unknown.filter((id) => !askedForThread.has(id));
    for (const id of ids) askedForThread.add(id);
    if (ids.length) ensureThreads(ids);
  }, [unknown.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  const rest = useMemo(
    () =>
      Object.values(threads)
        .filter((t) => isMine(t, me) && !waitingIds.has(t.id))
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [threads, me, waitingIds],
  );

  /** Earliest start of running work per thread, for the "↻ 40s" meta. */
  const runningSince = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of activity) if (a.status === 'running') m.set(a.threadId, Math.min(m.get(a.threadId) ?? Infinity, a.since));
    return m;
  }, [activity]);

  // From the list you land in the thread's chat, also when a doc of it was open: that is where it waits on you.
  const openThread = (threadId: string) => {
    navigate({ name: 'thread', threadId });
    togglePreview(false);
  };
  const selected = (threadId: string) => view.name === 'thread' && view.threadId === threadId;
  const settingsLabel = me ? personName(me, people) : 'Settings';
  const settingsTitle = update ? `${update.title.replace(/ Click to.*$/, '')} Open Settings to update.` : 'Settings';

  return (
    <nav className={cx('sidebar', collapsed && 'sidebar--collapsed')} aria-label="Main">
      {/* Folded: an icon rail with the same few actions. */}
      <div className="sidebar-rail" inert={!collapsed}>
        <IconButton tone="dark" size="md" icon="plus" label="New thread" shortcut="mod+n" pressed={view.name === 'new'} onClick={() => navigate({ name: 'new' })} />
        <IconButton tone="dark" size="md" icon="search" label="Search" shortcut="mod+k" onClick={onSearch} />
        {waiting[0] ? (
          <span className="sidebar-rail-item">
            <IconButton tone="dark" size="md" icon="inbox" label={`${waiting.length} waiting on you`} onClick={() => openThread(waiting[0]!.threadId)} />
            <span className="cr-dot cr-dot--notification" aria-hidden />
          </span>
        ) : null}
        {me ? (
          <span className="sidebar-rail-item">
            <IconButton tone="dark" size="md" icon="chats" label="New message" pressed={view.name === 'message' || view.name === 'dm'} onClick={() => navigate({ name: 'message' })} />
            {unreadDms > 0 && <span className="cr-dot cr-dot--notification" aria-hidden />}
          </span>
        ) : null}
        <span className="cr-spacer" />
        <span className="sidebar-rail-item">
          <IconButton tone="dark" size="md" icon="settings" label={settingsTitle} pressed={view.name === 'settings'} onClick={() => navigate({ name: 'settings' })} />
          {update ? <span className="cr-dot cr-dot--notification" aria-hidden /> : null}
        </span>
        {canStart ? (
          <IconButton tone="dark" size="md" icon={starting ? 'clock' : 'play'} label={starting ? 'Starting conductor…' : 'Start conductor'} disabled={starting} onClick={() => void startConductor()} />
        ) : connection !== 'online' && (
          // Only shown when something is off; being connected is the normal state.
          <span className={`sidebar-conn--${connection} sidebar-rail-conn`} role="status" title={connection === 'connecting' ? 'Connecting…' : 'Conductor offline'}>
            <Icon name={connection === 'offline' ? 'wifiOff' : 'clock'} size={14} />
          </span>
        )}
      </div>

      <div className="sidebar-full" inert={collapsed}>
        <div className="sidebar-top">
          <button type="button" className="sidebar-brand" title="Team: your agents, and where they come from" onClick={() => navigate({ name: 'team' })}>
            <span className="brand-tile" aria-hidden>
              {teamName.slice(0, 1).toUpperCase()}
            </span>
            <Text as="span" variant="bodyLg" weight="semibold" tone="sidebar" truncate>
              {teamName}
            </Text>
          </button>
          <span className="cr-spacer" />
          <IconButton tone="dark" size="md" icon="search" label="Search" shortcut="mod+k" onClick={onSearch} />
          <IconButton tone="dark" size="md" icon="plus" label="New thread" shortcut="mod+n" pressed={view.name === 'new'} onClick={() => navigate({ name: 'new' })} />
        </div>

        <div className="sidebar-threads">
          {waiting.length > 0 && (
            <>
              <div className="sidebar-section sidebar-section--first">
                <span>Needs you</span>
                <span className="numeric">{waiting.length}</span>
              </div>
              {waiting.map(({ threadId, items }) => {
                const first = items[0]!;
                const thread = threads[threadId] ?? details[threadId]?.thread;
                const line = waitingLine(first, labels, first.by ? personName(first.by, people) : '');
                return (
                  <ThreadRow
                    key={threadId}
                    title={thread?.title ?? first.title}
                    thread={thread}
                    status={items.length > 1 ? `${line} · and ${items.length - 1} more` : line}
                    strong
                    unread={items.some((i) => !inboxRead[i.id])}
                    since={runningSince.get(threadId)}
                    ts={first.createdAt}
                    now={now}
                    me={me}
                    showSpend={showSpend}
                    selected={selected(threadId)}
                    onClick={() => openThread(threadId)}
                  />
                );
              })}
            </>
          )}

          <div className={cx('sidebar-section', waiting.length === 0 && 'sidebar-section--first')}>
            <span>Threads</span>
          </div>
          {rest.length === 0 && (
            <Text variant="caption" tone="sidebarSecondary" className="sidebar-empty">
              {waiting.length
                ? 'Nothing else is open.'
                : me && Object.keys(threads).length
                  ? 'None of yours. Search (⌘K) finds the team’s.'
                  : 'No threads yet. Start one with +.'}
            </Text>
          )}
          {rest.map((t) => (
            <ThreadRow
              key={t.id}
              title={t.title}
              thread={t}
              status={t.statusText}
              since={runningSince.get(t.id)}
              ts={t.updatedAt}
              now={now}
              me={me}
              showSpend={showSpend}
              selected={selected(t.id)}
              onClick={() => openThread(t.id)}
            />
          ))}
          {doneCount > 0 && (
            <button type="button" className="sidebar-more cr-focusable" aria-current={view.name === 'done' ? 'page' : undefined} onClick={() => navigate({ name: 'done' })}>
              Show done · {doneCount}
            </button>
          )}

          {me ? <People /> : null}
        </div>

        <div className="sidebar-footer">
          <button
            type="button"
            className="sidebar-account cr-focusable"
            aria-current={view.name === 'settings' ? 'page' : undefined}
            title={settingsTitle}
            onClick={() => navigate({ name: 'settings' })}
          >
            {me ? <PersonFace email={me} size={18} /> : <Icon name="settings" size={16} />}
            <span className="sidebar-account__name">{settingsLabel}</span>
            {update ? <Dot tone="notification" label="An update is waiting" /> : null}
          </button>
          {/* Only shown when something is off; being connected is the normal state. */}
          {connection !== 'online' && (
            <div className={`sidebar-conn sidebar-conn--${connection}`}>
              <Icon name={connection === 'offline' ? 'wifiOff' : 'clock'} size={14} />
              <span role="status">{connection === 'connecting' ? 'Connecting…' : 'Conductor offline'}</span>
              {canStart && (
                <Button size="slim" icon="play" disabled={starting} aria-label="Start conductor" onClick={() => void startConductor()}>
                  {starting ? 'Starting…' : 'Start'}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </nav>
  );
}

/**
 * A thread in the list: its title and when; under it what is happening (or what it asks of you)
 * and what it spent; on the right the agents in it, and who started it when that is someone else.
 */
function ThreadRow({
  title,
  thread,
  status,
  strong,
  unread,
  since,
  ts,
  now,
  me,
  showSpend,
  selected,
  onClick,
}: {
  title: string;
  thread?: Thread;
  status: string;
  /** What waits on you: the status line in full ink. */
  strong?: boolean;
  unread?: boolean;
  since?: number;
  ts: number;
  now: number;
  me: string | null;
  showSpend: boolean;
  selected: boolean;
  onClick: () => void;
}) {
  const theirs = me && thread?.createdBy && thread.createdBy !== me ? thread.createdBy : null;
  const spent = showSpend && thread ? usageLabel(thread.usage) : '';
  return (
    <ListItem
      surface="dark"
      className={strong ? 'sidebar-waiting' : undefined}
      title={title}
      tooltip={title}
      unread={unread}
      selected={selected}
      onClick={onClick}
      meta={
        since !== undefined ? (
          <>
            <Spinner size={11} label="Working" />
            <span>{age(since, now)}</span>
          </>
        ) : (
          age(ts, now)
        )
      }
      subtitle={
        <>
          <span className={strong ? 'sidebar-status-strong' : undefined}>{status}</span>
          {spent ? (
            <span className="sidebar-cost numeric" title={usageTitle(thread!.usage)}>
              {status ? ' · ' : ''}
              {spent}
            </span>
          ) : null}
        </>
      }
      trailing={
        thread ? (
          <span className="list-trailing">
            {theirs ? <PersonFace email={theirs} size={14} /> : null}
            <RoleFaces roles={thread.roles} size="xs" />
          </span>
        ) : undefined
      }
    />
  );
}

/** Direct messages (team server): one row per conversation, laid out like a thread, bold while unread. */
function People() {
  const view = useApp((s) => s.view);
  const dms = useApp((s) => s.dms);
  const me = useApp((s) => s.me);
  const people = useApp((s) => s.people);
  const seen = useApp((s) => s.dmSeen);
  const now = useNow(30_000);
  const list = useMemo(() => Object.values(dms).sort((a, b) => b.updatedAt - a.updatedAt), [dms]);

  return (
    <>
      <div className="sidebar-section">
        <span>People</span>
        <IconButton tone="dark" size="sm" icon="edit" label="New message" pressed={view.name === 'message'} onClick={() => navigate({ name: 'message' })} />
      </div>
      {list.map((d) => {
        const open = view.name === 'dm' && view.dmId === d.id;
        // "You: …" for mine; a name only in a group, where it is not obvious who wrote.
        const others = d.people.filter((p) => p !== me);
        const who = d.last?.by === me ? 'You: ' : others.length > 1 && d.last ? `${personName(d.last.by, people)}: ` : '';
        return (
          <ListItem
            key={d.id}
            surface="dark"
            title={dmName(d, me, people)}
            tooltip={dmName(d, me, people)}
            unread={!open && dmUnread(d, seen, me)}
            selected={open}
            onClick={() => navigate({ name: 'dm', dmId: d.id })}
            meta={age(d.updatedAt, now)}
            // The same two lines as a thread: the last message under the name, the faces on the right.
            subtitle={d.last ? `${who}${d.last.text || 'Image'}` : 'No messages yet'}
            trailing={
              <span className="list-trailing face-pile">
                {others.slice(0, 3).map((p) => (
                  <OnlineFace key={p} email={p} size={18} />
                ))}
              </span>
            }
          />
        );
      })}
    </>
  );
}
