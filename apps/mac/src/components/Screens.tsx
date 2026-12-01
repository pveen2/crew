// New thread and Threads: no v5 design, composed from the system in the same style.

import { useEffect, useMemo, useState } from 'react';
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
import { clearFailedStart, createThread, getState, isMine, navigate, useApp } from '../store';
import { AttachmentTray, LocalMessageImages, useAttachments } from './attachments';
import { isPhoneTouch } from '../swipe';
import { Markdown, PersonFace, RoleFace, age, usageLabel, useNow, usePersonName, useRoleLabels } from './common';
import { ModelPicker, TEAM_MODEL, useLeadModelChoice } from './ModelPicker';

export function NewThreadView({ initialRole }: { initialRole?: string }) {
  const roles = useApp((s) => s.roles);
  const online = useApp((s) => s.connection === 'online');
  const [text, setText] = useState('');
  const images = useAttachments();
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

  // Opens the thread's page at once; this screen is left (and comes back if sending fails).
  const submit = () => {
    if ((!text.trim() && !images.files.length) || blocked || !online || images.processing || getState().view.name !== 'new') return;
    setError('');
    void createThread({
      text: text.trim(),
      files: images.files,
      role,
      viewRole: initialRole,
      benched: role === lead ? benched.filter((n) => specialists.some((s) => s.name === n)) : [],
      pickedModel,
      model: role === lead && model !== TEAM_MODEL ? model : undefined,
    });
  };

  // "@developer …" to the lead: the lead starts that specialist in the new thread.
  const mentions = useMemo<MentionOption[]>(
    () =>
      specialists
        .filter((r) => !benched.includes(r.name))
        .map((r) => ({ value: r.name, label: r.label, description: r.description, prefix: <RoleFace role={r.name} size="sm" decorative /> })),
    [specialists, benched],
  );

  const team = specialists.filter((r) => !benched.includes(r.name));

  return (
    <Panel as="main" className="pane-main pane-page">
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
              autoFocus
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
              <Text variant="bodySm" tone="critical">
                {signedOut} is not signed in, so this model can't start a thread. Pick another model.
              </Text>
            ) : null}
            {error || images.error ? (
              <Text variant="bodySm" tone="critical">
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
  const threads = useApp((s) => s.done);
  const me = useApp((s) => s.me);
  const showSpend = useApp((s) => s.showSpend);
  const now = useNow(30_000);
  const list = useMemo(
    () => Object.values(threads).filter((t) => isMine(t, me)).sort((a, b) => b.updatedAt - a.updatedAt),
    [threads, me],
  );
  return (
    <Panel as="main" className="pane-main">
      <PanelHeader>
        <Text as="h1" variant="headingSm" className="list-title">
          Done
        </Text>
      </PanelHeader>
      <div className="pane-scroll">
        <BlockStack gap="025" className="threads-list">
          {list.length === 0 && (
            <Text tone="secondary" className="list-empty">
              {Object.keys(threads).length ? 'None of yours. Search (⌘K) finds the team’s.' : 'No closed threads yet.'}
            </Text>
          )}
          {list.map((t) => (
            <ListItem
              key={t.id}
              title={t.title}
              tooltip={t.title}
              onClick={() => navigate({ name: 'thread', threadId: t.id })}
              meta={age(t.updatedAt, now)}
              // As in the sidebar: the status, else what it cost, so the faces keep their place on line two.
              subtitle={<ThreadSubtitle text={t.statusText || (showSpend ? usageLabel(t.usage) : '') || 'Closed'} createdBy={me && t.createdBy !== me ? t.createdBy : null} />}
              trailing={
                // The same pile as the thread's header: who started it first, then the agents (up to four), overlapping.
                (me && t.createdBy && t.createdBy !== me) || t.roles.length ? (
                  <span className="list-trailing face-pile row-faces">
                    {me && t.createdBy && t.createdBy !== me ? <PersonFace email={t.createdBy} size={20} /> : null}
                    {t.roles.slice(0, 4).map((r) => (
                      <RoleFace key={r} role={r} size="sm" />
                    ))}
                  </span>
                ) : undefined
              }
            />
          ))}
        </BlockStack>
      </div>
    </Panel>
  );
}

/** A thread's status, and whose thread it is when it is someone else's. */
function ThreadSubtitle({ text, createdBy }: { text: string; createdBy?: string | null }) {
  const name = usePersonName(createdBy);
  return <>{name ? `${name} · ${text}` : text}</>;
}
