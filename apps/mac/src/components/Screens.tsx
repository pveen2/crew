// New thread and Threads: no v5 design, composed from the system in the same style.

import { useMemo, useRef, useState } from 'react';
import {
  BlockStack,
  ChipSelect,
  Composer,
  IconButton,
  InlineStack,
  ListItem,
  Panel,
  PanelHeader,
  Text,
  Tip,
  type MentionOption,
} from '@crew/ui';
import { Toggle } from '@ui-sdk/react/toggle';
import { createThread, isMine, navigate, useApp } from '../store';
import { AttachmentTray, useAttachments } from './attachments';
import { isPhoneTouch } from '../swipe';
import { PersonFace, RoleFace, RoleFaces, age, engineName, useNow, usePersonName } from './common';
import { engineReady, modelLabel, refEngine, refLabel, signedInModels } from '../models';

/** The model picker's value for "the model in the team's agent.ts". */
export const TEAM_MODEL = 'team';

/**
 * The lead's model choices for `value` (a ref or `TEAM_MODEL`), grouped by engine: the team's
 * own first, then each model on a signed-in engine. A value that is not among them stays, so a
 * choice is never swapped for another; `signedOut` says when its engine is not signed in.
 */
export function useLeadModelChoice(value: string): { options: Array<{ value: string; label: string; group?: string }>; signedOut: string | null } {
  const roles = useApp((s) => s.roles);
  const connections = useApp((s) => s.connections);
  const lead = roles.find((r) => r.isLead);
  return useMemo(() => {
    const options: Array<{ value: string; label: string; group?: string }> = [
      { value: TEAM_MODEL, label: lead ? `Team default (${modelLabel(lead.engine, lead.model)})` : 'Team default' },
      ...signedInModels(connections).map((m) => ({ value: m.ref, label: m.label, group: engineName(m.engine) })),
    ];
    const engine = value === TEAM_MODEL ? null : refEngine(value);
    const signedOut = engine && !engineReady(connections, engine) ? engineName(engine) : null;
    if (!options.some((o) => o.value === value)) {
      options.push({ value, label: signedOut ? `${refLabel(value)} (not signed in)` : refLabel(value), group: engine ? engineName(engine) : undefined });
    }
    return { options, signedOut };
  }, [lead, connections, value]);
}

export function NewThreadView({ initialRole }: { initialRole?: string }) {
  const roles = useApp((s) => s.roles);
  // Example questions come from the team (suggestions in crew.config.ts).
  const suggestions = useApp((s) => s.suggestions);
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
  const { options: modelOptions, signedOut } = useLeadModelChoice(model);
  // A model whose engine is signed out stays picked, and the thread waits for another pick.
  const blocked = role === lead && signedOut !== null;
  // Only the lead calls specialists, so the team row is for threads it owns.
  const specialists = role === lead ? roles.filter((r) => !r.isLead) : [];
  const toggle = (name: string) => setBenched((b) => (b.includes(name) ? b.filter((n) => n !== name) : [...b, name]));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);

  const submit = async () => {
    if ((!text.trim() && !images.files.length) || busy || blocked) return;
    setBusy(true);
    setError('');
    try {
      await createThread(
        text.trim(),
        role,
        images.files,
        role === lead ? benched.filter((n) => specialists.some((s) => s.name === n)) : [],
        role === lead && model !== TEAM_MODEL ? model : undefined,
      );
      setText('');
      images.clear();
      setBenched([]);
      setPickedModel(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // "@developer …" to the lead: the lead starts that specialist in the new thread.
  const mentions = useMemo<MentionOption[]>(
    () =>
      specialists
        .filter((r) => !benched.includes(r.name))
        .map((r) => ({ value: r.name, label: r.label, description: r.description, prefix: <RoleFace role={r.name} size="sm" decorative /> })),
    [specialists, benched],
  );

  return (
    <Panel as="main" className="pane-main pane-page">
      <div className="page-drag cr-drag" />
      <div className="pane-scroll">
        <BlockStack gap="600" className="new-thread">
          <BlockStack gap="200" {...images.dropProps}>
            <AttachmentTray files={images.files} onRemove={images.remove} />
            <Composer
              ref={ref}
              enterSends={!isPhoneTouch()}
              size="tall"
              label="New thread"
              autoFocus
              value={text}
              onChange={setText}
              onSubmit={() => void submit()}
              onPaste={images.onPaste}
              mentions={mentions}
              disabled={!online}
              placeholder={role === lead ? 'Ask the team anything, or @ an agent…' : `Ask the ${roleLabel}…`}
              leading={
                <>
                  {images.button}
                  {role === lead ? <ChipSelect label="Model for this thread" value={model} options={modelOptions} onChange={setPickedModel} disabled={busy} /> : null}
                </>
              }
              trailing={
                <IconButton tone="primary" icon="arrowUp" label="Start thread" disabled={(!text.trim() && !images.files.length) || busy || !online || blocked} onClick={() => void submit()} />
              }
            />
            {specialists.length > 0 && (
              <InlineStack gap="100" wrap className="team-toggles" role="group" aria-label="Specialists in this thread">
                <Text as="span" variant="bodySm" tone="secondary" className="to-label">
                  Team
                </Text>
                {specialists.map((r) => {
                  const off = benched.includes(r.name);
                  return (
                    <Tip key={r.name} content={off ? `${r.label} is off for this thread` : `Switch ${r.label} off for this thread`}>
                      <Toggle className={`team-toggle${off ? ' team-toggle--off' : ''}`} pressed={!off} onPressedChange={() => toggle(r.name)}>
                        <RoleFace role={r.name} size="xs" decorative />
                        {r.label}
                      </Toggle>
                    </Tip>
                  );
                })}
              </InlineStack>
            )}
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
          {suggestions.length > 0 && (
            <div className="suggestions" role="group" aria-label="Suggestions">
              {suggestions.map((s) => (
                <button
                  key={s}
                  type="button"
                  className="suggestion cr-focusable"
                  onClick={() => {
                    setText(s);
                    ref.current?.focus();
                  }}
                >
                  {s}
                </button>
              ))}
            </div>
          )}
        </BlockStack>
      </div>
    </Panel>
  );
}

/** The closed threads. Open ones are the sidebar's list. */
export function DoneView() {
  const threads = useApp((s) => s.done);
  const me = useApp((s) => s.me);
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
              subtitle={<ThreadSubtitle text={t.statusText} createdBy={me && t.createdBy !== me ? t.createdBy : null} />}
              trailing={
                me && t.createdBy && t.createdBy !== me ? (
                  <span className="list-trailing">
                    <PersonFace email={t.createdBy} size={18} />
                    <RoleFaces roles={t.roles} size="sm" />
                  </span>
                ) : (
                  <RoleFaces roles={t.roles} size="sm" />
                )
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
