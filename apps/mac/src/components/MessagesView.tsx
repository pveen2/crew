// Direct messages (team server): plain chats between people, like Slack. No agent
// is in them. New message picks who it goes to (To:), then you write.

import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DmMessage, Person } from '@crew/protocol';
import { BlockStack, Button, Composer, Icon, IconButton, Panel, PanelHeader, Shimmer, Text, cx } from '@crew/ui';
import { dmName, dmWith, isPhone, loadDm, loadOlderDm, markDmSeen, setPreviewDm, navigate, personName, sameEmail, sendDm, sendDmTo, sendTyping, useApp } from '../store';
import { isPhoneTouch } from '../swipe';
import {
  Combobox,
  ComboboxChip,
  ComboboxChipRemove,
  ComboboxChips,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxValue,
} from '@ui-sdk/react/combobox';
import { AttachmentTray, MessageImages, afterSend, useDraft } from './attachments';
import { Markdown, OnlineFace, PersonFace, clock, formatList } from './common';
import { TypingLine } from './ThreadView';

/** Messages from one person this close together share one name and face. */
const GROUP_MS = 5 * 60_000;

export function DmView({ dmId }: { dmId: string }) {
  const [sent, setSent] = useState(0);
  const dm = useApp((s) => s.dms[dmId]);
  const messages = useApp((s) => s.dmMessages[dmId]);
  const loadError = useApp((s) => s.loadErrors[dmId]);
  const me = useApp((s) => s.me);
  const people = useApp((s) => s.people);
  const viewing = useApp((s) => s.presence[dmId]?.viewing);
  const online = useApp((s) => s.online);

  // Looking at a DM reads it, including what arrives while it is open; not while another app is
  // in front (visible but not focused counts as away, as for notifications and the badge).
  useEffect(() => {
    const look = () => {
      if (document.visibilityState === 'visible' && document.hasFocus() && messages) markDmSeen(dmId);
    };
    look();
    document.addEventListener('visibilitychange', look);
    window.addEventListener('focus', look);
    return () => {
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('focus', look);
    };
  }, [dmId, dm?.updatedAt, Boolean(messages)]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!dm || loadError) {
    return (
      <Panel as="main" className="pane-main pane-main--chat">
        <PanelHeader size="lg" />
        <div className="pane-center">
          {loadError || (messages && !dm) ? (
            <BlockStack gap="300" inlineAlign="center">
              <Text as="p" tone="secondary" role="alert">
                This conversation could not be opened.
              </Text>
              <Button variant="secondary" onClick={() => void loadDm(dmId)}>
                Retry
              </Button>
            </BlockStack>
          ) : (
            <Shimmer>Loading</Shimmer>
          )}
        </div>
      </Panel>
    );
  }

  const others = dm.people.filter((p) => !sameEmail(p, me));
  const name = dmName(dm, me, people);
  const here = others.filter((p) => viewing?.some((v) => sameEmail(v, p)));
  const on = others.filter((p) => online.some((o) => sameEmail(o, p)));
  const caption =
    others.length === 1
      ? here.length
        ? 'Online · in this chat'
        : on.length
          ? 'Online'
          : 'Offline'
      : on.length
        ? `${formatList(on.map((e) => personName(e, people)))} online`
        : 'Nobody else online';

  return (
    <Panel as="main" className="pane-main pane-main--chat">
      {/* The same header as a thread: the title on the left; who is in it, and whether they are on, on the right. */}
      <PanelHeader size="lg">
        <div className="thread-title thread-title__text">
          <Text variant="headingMd" as="h1" leading="tight" truncate>
            {name}
          </Text>
        </div>
        <span className="cr-spacer" />
        <span className="header-meta phone-hide">{caption}</span>
        <span className="header-faces face-pile" role="group" aria-label="In this conversation">
          {others.map((p) => (
            <OnlineFace key={p} email={p} size={24} />
          ))}
        </span>
      </PanelHeader>
      <Conversation
        key={dmId}
        dmId={dmId}
        messages={messages}
        sent={sent}
        dock={
          <>
            <TypingLine threadId={dmId} />
            <DmComposer
              key={dmId}
              draftKey={`dm:${dmId}`}
              placeholder={`Message ${name}`}
              onSend={(text, files, clientId) => {
                setSent((n) => n + 1);
                return sendDm(dmId, text, files, clientId);
              }}
            />
          </>
        }
      />
    </Panel>
  );
}

/** New message: To: picks the people (as in Slack), and the DM you already have with them shows below. */
export function NewMessageView({ initialTo }: { initialTo?: string }) {
  const me = useApp((s) => s.me);
  const people = useApp((s) => s.people);
  const dms = useApp((s) => s.dms);
  const [to, setTo] = useState<string[]>(initialTo ? [initialTo] : []);
  const [query, setQuery] = useState('');
  const [sent, setSent] = useState(0);
  const composer = useRef<HTMLTextAreaElement>(null);
  // Someone picked (or opened with them): on to the message. Clicking To: adds more people.
  const picked = useRef(0);
  useEffect(() => {
    if (to.length <= picked.current || isPhone()) {
      picked.current = to.length;
      return;
    }
    // After the list has closed, which puts focus back in To: first. Counted once it ran (a cancelled one runs again).
    const t = setTimeout(() => {
      picked.current = to.length;
      composer.current?.focus();
    });
    return () => clearTimeout(t);
  }, [to.length]);

  const online = useApp((s) => s.online);
  // Everyone but me, those online first. The list itself is UI SDK's Combobox: typing filters it,
  // arrows and Enter pick, Backspace in the empty field removes the last person.
  const everyone = useMemo(() => matchPeople(people, '', me ? [me] : [], online), [people, me, online]);
  const existing = to.length ? dmWith(to, dms, me) : undefined;
  const messages = useApp((s) => (existing ? s.dmMessages[existing.id] : undefined));
  // Also after a reconnect, which drops loaded DMs.
  useEffect(() => {
    if (existing && !messages) void loadDm(existing.id);
  }, [existing?.id, Boolean(messages)]); // eslint-disable-line react-hooks/exhaustive-deps
  // Typing here shows in that DM.
  useEffect(() => {
    setPreviewDm(existing?.id ?? null);
    return () => setPreviewDm(null);
  }, [existing?.id]);

  const send = async (text: string, files: File[], clientId: string) => {
    setSent((n) => n + 1);
    if (existing) {
      await sendDm(existing.id, text, files, clientId);
      navigate({ name: 'dm', dmId: existing.id });
    } else {
      await sendDmTo(to, text, files, clientId);
    }
  };

  return (
    <Panel as="main" className="pane-main pane-main--chat">
      <PanelHeader size="lg">
        <Text variant="headingMd" as="h1" leading="tight" className="thread-title">
          New message
        </Text>
      </PanelHeader>

      <Combobox<string>
        multiple
        value={to}
        onValueChange={(v) => setTo((v as string[] | null) ?? [])}
        query={query}
        onQueryChange={setQuery}
        itemToLabel={(email) => personName(email, people)}
        autoHighlight
        filter={(item, q) => {
          const p = everyone.find((x) => x.email === item.value);
          const t = q.trim().toLowerCase();
          if (!p || !t) return true;
          const name = p.name.toLowerCase();
          return name.startsWith(t) || name.split(/\s+/).some((w) => w.startsWith(t)) ? 2 : name.includes(t) || p.email.includes(t) ? 1 : 0;
        }}
      >
        <div className="dm-to">
          <ComboboxChips className="dm-to__field">
            <span className="dm-to__label">To:</span>
            <ComboboxValue>
              {(state) =>
                (state.value as string[]).map((email) => (
                  <ComboboxChip key={email} value={email} className="dm-chip">
                    <OnlineFace email={email} size={18} decorative />
                    {personName(email, people)}
                    <ComboboxChipRemove className="dm-chip__remove" aria-label={`Remove ${personName(email, people)}`}>
                      ×
                    </ComboboxChipRemove>
                  </ComboboxChip>
                ))
              }
            </ComboboxValue>
            <ComboboxInput className="dm-to__input" aria-label="To" autoFocus={!isPhone() && !initialTo} placeholder={to.length ? '' : 'Name or email of a colleague'} />
          </ComboboxChips>
        </div>
        <ComboboxContent sideOffset={2} align="start" className="cr-pop cr-menu dm-to__list">
          <ComboboxEmpty className="dm-to__empty">
            {people.length <= 1 ? 'Nobody else has signed in yet. Colleagues show up here once they have opened Crew.' : 'Nobody by that name.'}
          </ComboboxEmpty>
          <ComboboxList>
            {everyone.map((p) => (
              <ComboboxItem key={p.email} value={p.email} label={p.name} className="cr-menu__item dm-to__option">
                <OnlineFace email={p.email} size={22} decorative />
                <span className="dm-to__name">{p.name}</span>
                <span className="dm-to__email">{p.email}</span>
                <span className={cx('dm-to__status', online.includes(p.email) && 'dm-to__status--on')}>{online.includes(p.email) ? 'Online' : 'Offline'}</span>
              </ComboboxItem>
            ))}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>

      {existing ? (
        <Conversation
          key={existing.id}
          dmId={existing.id}
          messages={messages}
          sent={sent}
          dock={
            <DmComposer
              ref={composer}
              // Not kept: a draft for one person must not turn up addressed to another.
              draftKey={null}
              placeholder={to.length ? `Message ${to.map((e) => personName(e, people)).join(', ')}` : 'Start a new message'}
              disabled={!to.length}
              autoFocus={false}
              onSend={send}
            />
          }
        />
      ) : (
        <div className="pane-scroll">
          <div className="chat dm-chat">{to.length ? <Intro with={to} /> : null}</div>
          <div className="composer-dock">
            <DmComposer
              ref={composer}
              // Not kept: a draft for one person must not turn up addressed to another.
              draftKey={null}
              placeholder={to.length ? `Message ${to.map((e) => personName(e, people)).join(', ')}` : 'Start a new message'}
              disabled={!to.length}
              autoFocus={false}
              onSend={send}
            />
          </div>
        </div>
      )}
    </Panel>
  );
}

/** People matching what was typed in To: names starting with it first, then names or emails containing it. With nothing typed, who is online first. */
function matchPeople(people: Person[], query: string, skip: string[], online: string[]): Person[] {
  const q = query.trim().toLowerCase();
  const left = people.filter((p) => !skip.some((s) => sameEmail(s, p.email)));
  if (!q) return [...left].sort((a, b) => Number(online.some((o) => sameEmail(o, b.email))) - Number(online.some((o) => sameEmail(o, a.email))) || a.name.localeCompare(b.name));
  const starts = left.filter((p) => p.name.toLowerCase().startsWith(q) || p.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q)));
  const within = left.filter((p) => !starts.includes(p) && (p.name.toLowerCase().includes(q) || p.email.includes(q)));
  return [...starts, ...within];
}

/** The top of a conversation: who it is with. */
function Intro({ with: others }: { with: string[] }) {
  const people = useApp((s) => s.people);
  const names = others.map((e) => personName(e, people));
  return (
    <div className="dm-intro">
      <span className="dm-intro__faces">
        {others.slice(0, 3).map((e) => (
          <PersonFace key={e} email={e} size={56} />
        ))}
      </span>
      <Text as="p" variant="headingMd">
        {names.join(', ')}
      </Text>
      <Text as="p" tone="secondary">
        This is the start of your conversation with {formatList(names)}.{' '}
        {names.length > 1 ? 'Only people in this conversation can see it.' : 'Only you two can see it.'}
      </Text>
    </div>
  );
}

/** A DM's messages as chat bubbles: mine on the right, theirs on the left with a face and name. */
function Conversation({ dmId, messages, sent = 0, dock }: { dmId: string; messages: DmMessage[] | undefined; sent?: number; dock?: ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const jumping = useRef(false);
  const [showJump, setShowJump] = useState(false);
  const hasMore = useApp((s) => s.dmHasMore[dmId]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState('');
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages?.length]);
  // Sending: back down to the answer, also when scrolled up.
  useEffect(() => {
    const el = scroller.current;
    if (!sent || !el) return;
    stick.current = true;
    setShowJump(false);
    el.scrollTop = el.scrollHeight;
  }, [sent]);
  // An image that loads after it is in: stay at the bottom, unless scrolled up.
  const hasMessages = Boolean(messages);
  useEffect(() => {
    const el = scroller.current;
    const content = el?.firstElementChild;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [hasMessages]);
  // Earlier messages go on top; what you were reading stays where it was.
  const older = async () => {
    const el = scroller.current;
    const before = el?.scrollHeight ?? 0;
    setLoadingOlder(true);
    setOlderError('');
    try {
      await loadOlderDm(dmId);
      requestAnimationFrame(() => {
        if (el) el.scrollTop += el.scrollHeight - before;
      });
    } catch (err) {
      setOlderError((err as Error).message || 'Could not load earlier messages.');
    } finally {
      setLoadingOlder(false);
    }
  };
  const jumpToLatest = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    setShowJump(false);
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      jumping.current = false;
      el.scrollTop = el.scrollHeight;
    } else {
      jumping.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  };

  return (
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
      }}
    >
      {!messages ? (
        <div className="pane-center">
          <Shimmer>Loading</Shimmer>
        </div>
      ) : (
        <div className="chat dm-chat">
          {hasMore ? (
            <Button variant="plain" size="slim" className="dm-older" disabled={loadingOlder} onClick={() => void older()}>
              {loadingOlder ? 'Loading…' : olderError ? 'Try again' : 'Load earlier messages'}
            </Button>
          ) : null}
          {olderError ? (
            <Text as="p" variant="bodySm" tone="critical" role="alert" className="dm-older">
              Earlier messages could not be loaded: {olderError}
            </Text>
          ) : null}
          {messages.map((m, i) => {
            const prev = messages[i - 1];
            // A name and face where someone starts talking; not on every line of a quick run.
            const grouped = Boolean(prev && sameEmail(prev.by, m.by) && m.ts - prev.ts < GROUP_MS);
            return <Bubble key={m.id} message={m} grouped={grouped} />;
          })}
        </div>
      )}
      {dock ? (
        <div className="composer-dock">
          {showJump ? (
            <button type="button" className="jump-bottom cr-focusable" onClick={jumpToLatest}>
              <Icon name="chevronDown" size={13} />
              Jump to latest
            </button>
          ) : null}
          {dock}
        </div>
      ) : null}
    </div>
  );
}

function Bubble({ message: m, grouped }: { message: DmMessage; grouped: boolean }) {
  const me = useApp((s) => s.me);
  const name = useApp((s) => personName(m.by, s.people));
  const mine = sameEmail(m.by, me);
  return (
    <div className={cx(mine ? 'owner-message' : 'person-message', grouped && 'dm-grouped')} title={clock(m.ts)}>
      {!mine && !grouped ? (
        <span className="person-message__who">
          <PersonFace email={m.by} size={16} decorative />
          <Text as="span" variant="caption" weight="medium" tone="secondary">
            {name} · {clock(m.ts)}
          </Text>
        </span>
      ) : null}
      <div className="bubble">
        {m.attachments?.length ? <MessageImages threadId={m.dmId} attachments={m.attachments} /> : null}
        {m.text ? <Markdown text={m.text} /> : null}
      </div>
    </div>
  );
}

/** Write a message: Enter sends (on a phone, the button), images by paste, drop or the clip. */
const DmComposer = forwardRef<
  HTMLTextAreaElement,
  {
    /** Where the half-written message is kept while you are elsewhere (null: not kept). */
    draftKey: string | null;
    placeholder: string;
    disabled?: boolean;
    autoFocus?: boolean;
    onSend: (text: string, files: File[], clientId: string) => Promise<void>;
  }
>(function DmComposer({ draftKey, placeholder, disabled, autoFocus = true, onSend }, outer) {
  const online = useApp((s) => s.connection === 'online');
  const { text, setText, images, sent } = useDraft(draftKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(outer, () => ref.current!, []);
  // Not on a phone: the keyboard would come up over the conversation you just opened.
  useEffect(() => {
    if (autoFocus && !isPhone()) ref.current?.focus();
  }, [autoFocus]);

  // One id per message written: a retry after a lost answer is the same message, not a second one.
  const clientId = useRef(newClientId());
  const canSend = (text.trim() !== '' || images.files.length > 0) && !busy && online && !disabled && !images.processing;
  const submit = async () => {
    if (!canSend) return;
    const sentText = text;
    const sentFiles = images.files;
    setBusy(true);
    setError('');
    try {
      await onSend(sentText.trim(), sentFiles, clientId.current);
      clientId.current = newClientId();
      sent(sentText, sentFiles);
      // Only what was sent goes: anything written while it was sending stays.
      setText((t) => afterSend(t, sentText));
      images.clearSent(sentFiles);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <BlockStack gap="200" {...images.dropProps}>
      {error || images.error ? (
        <Text as="p" variant="bodySm" tone="critical" role="alert" className="typing-line">
          {error || images.error}
        </Text>
      ) : null}
      <AttachmentTray files={images.files} onRemove={images.remove} />
      <Composer
        ref={ref}
        enterSends={!isPhoneTouch()}
        label={placeholder}
        value={text}
        onChange={(t) => {
          setText(t);
          if (t.trim()) sendTyping();
        }}
        onSubmit={() => void submit()}
        onPaste={images.onPaste}
        leading={images.button}
        disabled={!online || disabled}
        placeholder={placeholder}
        trailing={<IconButton tone="primary" icon="arrowUp" label="Send" disabled={!canSend} onClick={() => void submit()} />}
      />
    </BlockStack>
  );
});

function newClientId(): string {
  return crypto.randomUUID();
}
