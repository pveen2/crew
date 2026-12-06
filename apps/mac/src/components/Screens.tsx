// New thread and Threads: no v5 design, composed from the system in the same style.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Thread } from '@crew/protocol';
import {
  BlockStack,
  Composer,
  FaceStack,
  Icon,
  IconButton,
  InlineStack,
  ListItem,
  Panel,
  PanelHeader,
  Shimmer,
  Text,
  type MentionOption,
} from '@crew/ui';
import { Menu, MenuCheckboxItem, MenuContent, MenuItemIndicator, MenuTrigger } from '@ui-sdk/react/menu';
import { clearFailedStart, createThread, getSelectedListRow, getState, isMine, isPhone, navigate, sameEmail, setSelectedListRow, threadUnread, useApp } from '../store';
import { mentionedReferences, useReferences } from '../references';
import { AttachmentTray, LocalMessageImages, useDraft } from './attachments';
import { useReferenceMentions } from './References';
import { isPhoneTouch } from '../swipe';
import { Markdown, PersonFace, RoleFace, age, isModKey, otherPeople, closeWithUndo, reopen, usageLabel, useHeldOrder, useNow, usePersonName, useRoleLabels, threadStatus } from './common';
import { ModelPicker, TEAM_MODEL, useLeadModelChoice } from './ModelPicker';

export function NewThreadView({ initialRole }: { initialRole?: string }) {
  const roles = useApp((s) => s.roles);
  const online = useApp((s) => s.connection === 'online');
  // Kept while you look elsewhere: back on New thread (or the same "Ask the …"), it is still there.
  const { text, setText, images, forget } = useDraft(`new:${initialRole ?? ''}`, { side: 'bottom' });
  const lead = roles.find((r) => r.isLead)?.name ?? 'gm';
  // Every new thread goes to the lead, who brings in the specialists (or @ one). From search,
  // "Ask the Developer" starts it with that agent instead.
  const role = initialRole ?? lead;
  const roleLabel = roles.find((r) => r.name === role)?.label ?? role;
  const [benched, setBenched] = useState<string[]>([]);
  // The lead's model for this thread: Settings' default until picked here. Fixed once the thread starts.
  const defaultModel = useApp((s) => s.defaultModel);
  const [pickedModel, setPickedModel] = useState<string | null>(null);
  const model = pickedModel ?? (defaultModel || TEAM_MODEL);
  const { signedOut } = useLeadModelChoice(model);
  // A model whose engine is signed out stays picked, and the thread waits for another pick.
  const blocked = role === lead && signedOut !== null;
  // Only the lead calls specialists, so the team row is for threads it owns.
  const specialists = role === lead ? roles.filter((r) => !r.isLead) : [];
  const toggle = (name: string) => setBenched((b) => (b.includes(name) ? b.filter((n) => n !== name) : [...b, name]));
  // A thread that could not be sent comes back here (also when this screen is already open):
  // its message, images, team and model, and why. Not over something being written.
  const failed = useApp((s) => s.startFailed.find((d) => (d.viewRole ?? '') === (initialRole ?? '')));
  const [error, setError] = useState('');
  const empty = !text.trim() && !images.files.length && !images.processing;
  useEffect(() => {
    if (!failed || !empty) return;
    setText(failed.text);
    images.replace(failed.files);
    setBenched(failed.benched);
    setPickedModel(failed.pickedModel);
    setError(`The thread could not be started: ${failed.error}`);
    clearFailedStart(failed);
  }, [failed, empty]);

  const allProducts = useReferences((s) => s.products);
  const allModels = useReferences((s) => s.models);
  const refMentions = useReferenceMentions();

  // Opens the thread's page at once; this screen is left (and comes back if sending fails).
  const submit = () => {
    if ((!text.trim() && !images.files.length) || blocked || !online || images.processing || getState().view.name !== 'new') return;
    setError('');
    const body = text.trim();
    const reservedTokens = new Set<string>(
      specialists
        .filter((r) => !benched.includes(r.name))
        .flatMap((r) => [r.name.toLowerCase(), r.label.toLowerCase(), r.label.toLowerCase().replace(/\s+/g, '-')]),
    );
    const taggedRefs = mentionedReferences(body, allProducts, allModels, reservedTokens);
    // Sent: a failed start comes back through startFailed, not as a draft.
    forget();
    void createThread({
      text: body,
      files: images.files,
      role,
      viewRole: initialRole,
      benched: role === lead ? benched.filter((n) => specialists.some((s) => s.name === n)) : [],
      pickedModel,
      model: role === lead && model !== TEAM_MODEL ? model : undefined,
      ...(taggedRefs.productIds.length ? { products: taggedRefs.productIds } : {}),
      ...(taggedRefs.modelIds.length ? { models: taggedRefs.modelIds } : {}),
    });
  };

  // "@developer …" to the lead, plus @product / @model references.
  const mentions = useMemo<MentionOption[]>(
    () => [
      ...specialists
        .filter((r) => !benched.includes(r.name))
        .map((r) => ({ value: r.name, label: r.label, description: r.description, group: 'Agents', prefix: <RoleFace role={r.name} size="sm" decorative /> })),
      ...refMentions,
    ],
    [specialists, benched, refMentions],
  );

  const team = specialists.filter((r) => !benched.includes(r.name));

  return (
    <Panel as="main" className="pane-main pane-page">
      <PanelHeader className="desktop-page-header">
        <Text variant="headingMd">New thread</Text>
      </PanelHeader>
      <div className="page-drag cr-drag" />
      <div className="pane-scroll new-thread-scroll">
        <BlockStack gap="400" className="new-thread">
          <Text as="h1" variant="headingMd" className="new-thread__title">
            {role === lead ? 'What should the team work on?' : `What should the ${roleLabel} work on?`}
          </Text>
          <BlockStack gap="200" {...images.dropProps}>
            <AttachmentTray files={images.files} onRemove={images.remove} />
            <Composer
              enterSends={!isPhoneTouch()}
              size="tall"
              label="New thread"
              autoFocus={!isPhone()}
              value={text}
              onChange={setText}
              onSubmit={submit}
              onPaste={images.onPaste}
              mentions={mentions}
              disabled={!online}
              placeholder={role === lead ? 'Ask the team anything, or @ an agent…' : `Ask the ${roleLabel}…`}
              leading={
                <>
                  {images.button}
                  {role === lead ? <ModelPicker label="Model for this thread" value={model} onChange={setPickedModel} /> : null}
                  {specialists.length > 0 && (
                    <TeamMenu specialists={specialists} benched={benched} team={team.map((r) => r.name)} onToggle={toggle} />
                  )}
                </>
              }
              trailing={
                <IconButton tone="primary" icon="arrowUp" label="Start thread" disabled={(!text.trim() && !images.files.length) || !online || blocked || images.processing} onClick={submit} />
              }
            />
            {blocked ? (
              <Text variant="bodySm" tone="critical" role="alert">
                {signedOut} is not signed in, so this model can't start a thread. Pick another model.
              </Text>
            ) : null}
            {error || images.error ? (
              <Text variant="bodySm" tone="critical" role="alert">
                {error || images.error}
              </Text>
            ) : null}
          </BlockStack>
        </BlockStack>
      </div>
    </Panel>
  );
}

/**
 * A new thread while it is sent: its page with the message, so Enter shows the thread at once.
 * The thread itself takes its place when the conductor has made it.
 */
export function StartingThreadView() {
  const draft = useApp((s) => s.starting);
  // Nothing on its way: start one. Not when a link is opening from here (the hash moved on).
  useEffect(() => {
    if (!draft && location.hash === '#starting') navigate({ name: 'new' });
  }, [draft]);
  if (!draft) return null;
  const title = draft.text.split('\n')[0]!.replace(/\s+/g, ' ').trim() || 'New thread';
  return (
    <Panel as="main" className="pane-main pane-main--chat">
      <PanelHeader size="lg">
        <div className="thread-title thread-title__text">
          <Text variant="headingMd" as="h1" leading="tight" truncate>
            {title}
          </Text>
        </div>
      </PanelHeader>
      <div className="pane-scroll">
        <div className="chat">
          <div className="owner-message">
            <div className="bubble">
              <LocalMessageImages files={draft.files} />
              {draft.text ? <Markdown text={draft.text} /> : null}
            </div>
          </div>
          <InlineStack gap="150" className="working-line">
            <Shimmer>{draft.files.length ? 'Sending' : 'Starting'}</Shimmer>
          </InlineStack>
        </div>
      </div>
    </Panel>
  );
}

/** The team in the composer's bar: their faces, and a menu to switch one off for this thread. */
function TeamMenu({
  specialists,
  benched,
  team,
  onToggle,
}: {
  specialists: { name: string; label: string }[];
  benched: string[];
  team: string[];
  onToggle: (name: string) => void;
}) {
  const labels = useRoleLabels();
  const summary = benched.length === 0 ? 'Whole team' : team.length === 0 ? 'Just the lead' : `${team.length} of ${specialists.length}`;
  return (
    <Menu>
      <MenuTrigger
        render={
          <button type="button" className="team-trigger cr-focusable" aria-label={`Team: ${summary}`}>
            {team.length ? <FaceStack roles={team} labels={labels} size="xs" max={5} /> : null}
            <span>{summary}</span>
          </button>
        }
      />
      <MenuContent side="bottom" align="start" sideOffset={6} className="cr-pop cr-menu" aria-label="Specialists in this thread">
        {specialists.map((r) => (
          <MenuCheckboxItem
            key={r.name}
            value={r.name}
            label={r.label}
            checked={!benched.includes(r.name)}
            onCheckedChange={() => onToggle(r.name)}
            closeOnSelect={false}
            className="cr-menu__item team-menu__item"
          >
            <RoleFace role={r.name} size="xs" decorative />
            <span className="cr-menu__label">{r.label}</span>
            <MenuItemIndicator className="cr-menu__check">
              <Icon name="check" size={14} />
            </MenuItemIndicator>
          </MenuCheckboxItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/** The closed threads. Open ones are the sidebar's list. */
export function DoneView() {
  return <ThreadListView which="done" />;
}

/** Every thread on the server, the team's too, open and done, newest first (⌘K → All threads). */
export function AllThreadsView() {
  return <ThreadListView which="all" />;
}

/** Arrow keys (or J/K) move between rows, Enter opens one, ⌘⇧D marks the row done or reopens it. */
function ThreadListView({ which }: { which: 'done' | 'all' }) {
  const open = useApp((s) => s.threads);
  const done = useApp((s) => s.done);
  const closing = useApp((s) => s.closing);
  const me = useApp((s) => s.me);
  const threadSeen = useApp((s) => s.threadSeen);
  const showSpend = useApp((s) => s.showSpend);
  const labels = useRoleLabels();
  const now = useNow(30_000);
  const listRef = useRef<HTMLDivElement>(null);
  /** The row keys last went to: when it leaves the list (reopened from Done), the next one takes its place. */
  const lastRow = useRef(-1);
  const sorted = useMemo(() => {
    // A board's threads list on their board.
    if (which === 'done') return Object.values(done).filter((t) => !t.boardId && isMine(t, me)).sort((a, b) => b.updatedAt - a.updatedAt);
    // A thread in both maps for a moment (a late load of it after it closed): once, the newer copy, else the done one.
    const byId = new Map<string, Thread>();
    for (const t of [...Object.values(done), ...Object.values(open)]) {
      // A board's threads list on their board (⌘K finds them too).
      if (t.boardId) continue;
      const seen = byId.get(t.id);
      if (!seen || t.updatedAt > seen.updatedAt) byId.set(t.id, t);
    }
    return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }, [which, open, done, me]);
  // Not re-sorted under the pointer: a status change would move another thread into the row you click.
  const { list, holdProps } = useHeldOrder(sorted);
  const rows = () => [...(listRef.current?.querySelectorAll<HTMLButtonElement>('.thread-row > .cr-list-item') ?? [])];
  const focusRow = (i: number) => {
    const all = rows();
    const row = all[Math.max(0, Math.min(i, all.length - 1))];
    row?.focus();
    row?.scrollIntoView({ block: 'nearest' });
  };
  // Leaving the screen: no row is selected any more (⌘K then acts on nothing here).
  useEffect(() => {
    const i = rows().indexOf(document.activeElement as HTMLButtonElement);
    if (i >= 0 && list[i]) setSelectedListRow(list[i].id); // mounted again with a row focused (Strict Mode)
    return () => setSelectedListRow(null);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  /** Whether the first row got focus yet: once, when the list first has rows (they can arrive after it opens). */
  const focusedOnce = useRef(false);
  const prevLen = useRef(list.length);
  useEffect(() => {
    const active = document.activeElement as HTMLElement | null;
    const nothingFocused = !active || active === document.body;
    const shrank = list.length < prevLen.current;
    prevLen.current = list.length;
    // The row that was selected left the list (reopened from Done): ⌘K must not act on it any more.
    if (!list.some((t) => t.id === getSelectedListRow())) setSelectedListRow(null);
    // Keys work at once: the first row has focus when the list opens (also when the button that opened
    // it, like Show done, kept focus), unless you are typing somewhere or a dialog is open.
    const typing = Boolean(active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)));
    if (!focusedOnce.current && list.length) {
      focusedOnce.current = true;
      if (!typing && !document.querySelector('[role="dialog"], [role="alertdialog"]')) focusRow(0);
    } else if (shrank && lastRow.current >= 0 && nothingFocused && list.length) {
      // A row that left (reopened from Done) took focus with it: the one now in its place gets it.
      focusRow(lastRow.current);
    }
  }, [list]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Being closed: its Undo is the way back, or the close is on its way (in Done, not archived yet). */
  const settling = (t: Thread) => Boolean(closing[t.id]) || (Boolean(done[t.id]) && !t.archived);
  const toggleDone = (t: Thread) => {
    if (settling(t)) return;
    if (t.archived) reopen(t.id);
    else closeWithUndo(t.id);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const all = rows();
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    const key = e.key.toLowerCase();
    if (i < 0) {
      if ((key === 'arrowdown' || key === 'j') && !e.metaKey && !e.ctrlKey && !e.altKey && all.length) {
        e.preventDefault();
        focusRow(0);
        lastRow.current = 0;
      }
      return;
    }
    lastRow.current = i;
    if (e.metaKey || e.ctrlKey || e.altKey) {
      if (isModKey(e) && e.shiftKey && !e.altKey && key === 'd' && list[i]) {
        e.preventDefault();
        if (!e.repeat) toggleDone(list[i]);
      }
      return;
    }
    const step = key === 'arrowdown' || key === 'j' ? 1 : key === 'arrowup' || key === 'k' ? -1 : 0;
    if (step) {
      e.preventDefault();
      focusRow(i + step);
      lastRow.current = Math.max(0, Math.min(i + step, all.length - 1));
    } else if (key === 'home' || key === 'end') {
      e.preventDefault();
      focusRow(key === 'home' ? 0 : all.length - 1);
    }
  };

  const empty =
    which === 'all'
      ? 'No threads yet.'
      : Object.keys(done).length
        ? isPhone()
          ? 'None of yours yet.'
          : 'None of yours. Search (⌘K) finds the team’s.'
        : 'No closed threads yet.';
  return (
    <Panel as="main" className="pane-main">
      <PanelHeader>
        <Text as="h1" variant="headingSm" className="list-title">
          {which === 'all' ? 'All threads' : 'Done'}
        </Text>
      </PanelHeader>
      <div className="pane-scroll">
        <div ref={listRef} onKeyDown={onKeyDown} {...holdProps}>
        <BlockStack gap="025" className="threads-list">
          {list.length === 0 && (
            <Text tone="secondary" className="list-empty">
              {empty}
            </Text>
          )}
          {list.map((t, i) => {
            const theirs = me && t.createdBy && !sameEmail(t.createdBy, me) ? t.createdBy : null;
            const others = otherPeople(t, me);
            const detail = threadStatus(t, labels) || (showSpend ? usageLabel(t.usage) : '');
            // In All threads a closed one says so first, once ("Done", or "Done · $2.10"). In Done, every row is done: no word for it.
            const status = which === 'all' && t.archived ? (detail ? `Done · ${detail}` : 'Done') : detail;
            return (
              <div key={t.id} className="thread-row">
                <ListItem
                  title={t.title}
                  tooltip={t.title}
                  unread={which === 'all' && threadUnread(t, threadSeen, me)}
                  onClick={() => navigate({ name: 'thread', threadId: t.id })}
                  onFocus={() => {
                    lastRow.current = i;
                    setSelectedListRow(t.id);
                  }}
                  meta={age(t.updatedAt, now)}
                  subtitle={<ThreadSubtitle text={status} createdBy={theirs} />}
                  trailing={
                    // The same pile as the thread's header: the other people in it (up to three), then the agents (up to four), overlapping.
                    others.length || t.roles.length ? (
                      <span className="list-trailing face-pile row-faces">
                        {others.slice(0, 3).map((p) => (
                          <PersonFace key={p} email={p} size={20} />
                        ))}
                        {t.roles.slice(0, 4).map((r) => (
                          <RoleFace key={r} role={r} size="sm" />
                        ))}
                      </span>
                    ) : undefined
                  }
                />
                {/* On hover or focus, over the row's date: done, or back open. Out of the Tab order: ⌘⇧D does it from the keys. */}
                {settling(t) ? null : (
                  <IconButton
                    className="thread-row__action"
                    icon={t.archived ? 'reload' : 'check'}
                    label={t.archived ? 'Reopen' : 'Mark done'}
                    shortcut="mod+shift+d"
                    tabIndex={-1}
                    onClick={() => {
                      // Its row becomes the selected one (⌘K, the keys and focus follow it).
                      rows()[i]?.focus();
                      toggleDone(t);
                    }}
                  />
                )}
              </div>
            );
          })}
        </BlockStack>
        </div>
      </div>
    </Panel>
  );
}

/** A thread's status, and whose thread it is when it is someone else's. */
function ThreadSubtitle({ text, createdBy }: { text: string; createdBy?: string | null }) {
  const name = usePersonName(createdBy);
  return <>{[name, text].filter(Boolean).join(' · ')}</>;
}
