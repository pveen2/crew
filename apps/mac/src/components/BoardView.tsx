// A board's page: its pins in a grid, with one of its threads beside them (or an empty composer
// that starts a new thread on the board). A board is its own object: marking a thread done
// finishes that thread only; the board goes only with Close board, in its ⋯.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Board, Thread } from '@crew/protocol';
import { ActionMenu, BlockStack, Composer, Icon, IconButton, Panel, PanelHeader, Shimmer, Text, Tip, cx, type ActionMenuItem } from '@crew/ui';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu';
import {
  BOARD_THREAD_EVENT,
  boardOf,
  boardThreadChoice,
  chooseBoardThread,
  clearPinPicks,
  getState,
  loadBoard,
  loadThread,
  navigate,
  setPreviewWidth,
  setShownBoardThread,
  startBoardThread,
  threadsOfBoard,
  useApp,
  waitingByThread,
} from '../store';
import { isPhoneTouch } from '../swipe';
import { setBoardMode, useMedia } from '../media';
import { AttachmentTray, afterSend, useAttachments } from './attachments';
import { BoardPage, PickedPins, useLivePicks } from './Boards';
import { BoardModeSwitch, GenerateComposer } from './Create';
import { ChatBeside } from './PreviewPanel';
import { PaneResizer } from './PaneResizer';
import { StatusLine, ThreadView } from './ThreadView';
import { age, closeWithUndo, isModKey, reopen, useNow } from './common';

/** Whether the side chat was left hidden, on this device (it is out by default). */
const CHAT_HIDDEN_KEY = 'crew.boards.chatHidden';
function chatWasHidden(): boolean {
  try {
    return localStorage.getItem(CHAT_HIDDEN_KEY) === '1';
  } catch {
    return false;
  }
}
function rememberChatHidden(hidden: boolean): void {
  try {
    if (hidden) localStorage.setItem(CHAT_HIDDEN_KEY, '1');
    else localStorage.removeItem(CHAT_HIDDEN_KEY);
  } catch {
    /* this session only */
  }
}

export function BoardView({ boardId }: { boardId: string }) {
  const board = useApp((s) => boardOf(s, boardId));
  const online = useApp((s) => s.connection === 'online');
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    if (!online) return;
    void loadBoard(boardId).then(
      () => setLoadError(''),
      (err: Error) => setLoadError(err.message),
    );
  }, [boardId, online]);

  if (!board) {
    return (
      <Panel as="main" className="pane-main">
        <PanelHeader size="lg" />
        <div className="pane-center">
          {loadError ? (
            <Text as="p" tone="secondary" role="alert">
              This board could not be opened: {loadError}
            </Text>
          ) : (
            <Shimmer>Loading</Shimmer>
          )}
        </div>
      </Panel>
    );
  }
  return <BoardWithChat key={boardId} board={board} />;
}

function BoardWithChat({ board }: { board: Board }) {
  const boardId = board.id;
  const threadsMap = useApp((s) => s.threads);
  const done = useApp((s) => s.done);
  const boardThreads = useApp((s) => s.boardThreads);
  const closing = useApp((s) => s.closing);
  const threads = useMemo(() => threadsOfBoard({ threads: threadsMap, done, boardThreads, closing }, boardId), [threadsMap, done, boardThreads, closing, boardId]);

  // Which thread the side chat shows: the one picked last on this device, else the newest open one;
  // 'new' (after New thread, or Mark done) is the empty composer.
  const [choice, setChoice] = useState(() => boardThreadChoice(boardId));
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ boardId: string; threadId: string }>).detail;
      if (d.boardId === boardId) setChoice(d.threadId);
    };
    window.addEventListener(BOARD_THREAD_EVENT, on);
    return () => window.removeEventListener(BOARD_THREAD_EVENT, on);
  }, [boardId]);
  const shown: Thread | undefined =
    choice === 'new' ? undefined : (threads.find((t) => t.id === choice) ?? (choice ? threadsMap[choice] : undefined) ?? threads.find((t) => !t.archived));
  const shownId = shown?.id;
  useEffect(() => {
    setShownBoardThread(boardId, shownId);
    return () => setShownBoardThread(boardId, undefined);
  }, [boardId, shownId]);
  useEffect(() => {
    if (shownId && !getState().details[shownId]) void loadThread(shownId);
  }, [shownId]);

  // Out by default (and when a thread on it waits on you: that is where its question is).
  const [chat, setChatState] = useState(() => !chatWasHidden() || waitingByThread(getState()).waiting.some((w) => getState().threads[w.threadId]?.boardId === boardId));
  const setChat = useCallback((open: boolean) => {
    setChatState(open);
    rememberChatHidden(!open);
  }, []);
  // Opened by hand (Chat, ⌘J, New thread): its box takes focus. Until then the board has it, so a paste goes on the board.
  const [asked, setAsked] = useState(false);
  const [mounted, setMounted] = useState(chat);
  if (chat && !mounted) setMounted(true);
  useEffect(() => {
    if (chat || !mounted) return;
    const t = setTimeout(() => setMounted(false), 180);
    return () => clearTimeout(t);
  }, [chat, mounted]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isModKey(e) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'j') return;
      e.preventDefault();
      if (e.repeat) return;
      setAsked(true);
      setChatState((c) => (rememberChatHidden(c), !c));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const pick = (threadId: string | 'new') => {
    setAsked(true);
    chooseBoardThread(boardId, threadId);
    if (!chat) setChat(true);
  };

  return (
    <>
      {chat || mounted ? (
        <>
          <ChatBeside
            leaving={!chat}
            header={
              <>
                <ThreadSwitcher board={board} threads={threads} shown={shown} onPick={pick} />
                <span className="cr-spacer" />
                {shown ? <SideThreadMenu thread={shown} /> : null}
                <IconButton icon="close" label="Hide the chat" shortcut="mod+j" iconSize={14} onClick={() => setChat(false)} />
              </>
            }
          >
            {shown ? (
              <ThreadView key={shown.id} threadId={shown.id} besideBoard={{ shown: chat, focus: asked }} />
            ) : (
              <NewBoardThread board={board} focus={asked} />
            )}
          </ChatBeside>
          {chat ? <PaneResizer target="before" label="Resize the chat" min={320} minOther={380} onResize={setPreviewWidth} onReset={() => setPreviewWidth(null)} /> : null}
        </>
      ) : null}
      <BoardPage
        board={board}
        chatShown={chat}
        onToggleChat={() => {
          setAsked(true);
          setChat(true);
        }}
        onNewThread={() => pick('new')}
      />
    </>
  );
}

/** The side chat's title: the thread shown, and ▾ to switch to another of the board's threads, or start a new one. */
function ThreadSwitcher({ board, threads, shown, onPick }: { board: Board; threads: Thread[]; shown: Thread | undefined; onPick: (id: string) => void }) {
  const now = useNow(60_000);
  const closed = board.closedAt !== null;
  return (
    <Menu onAction={(v) => onPick(String(v))}>
      <MenuTrigger
        render={
          <button type="button" className="board-chat-switch cr-focusable" aria-label={`${shown ? shown.title : 'New thread'}: switch thread`}>
            <span className="board-chat-switch__title">{shown ? shown.title : 'New thread'}</span>
            <Icon name="chevronDown" size={12} />
          </button>
        }
      />
      <MenuContent side="bottom" align="start" sideOffset={6} className="cr-pop cr-menu board-chat-menu" aria-label="Threads on this board">
        {closed ? null : (
          <MenuItem value="new" label="New thread" className="cr-menu__item">
            <Icon name="compose" size={13} />
            <span className="cr-menu__label">New thread</span>
          </MenuItem>
        )}
        {threads.length && !closed ? <MenuSeparator className="cr-menu__separator" /> : null}
        {threads.map((t) => (
          <MenuItem key={t.id} value={t.id} label={t.title} className={cx('cr-menu__item board-chat-menu__item', t.archived && 'is-done')}>
            {t.archived ? <Icon name="checkCircle" size={13} /> : <Icon name="chats" size={13} />}
            <span className="cr-menu__label">{t.title}</span>
            <span className="board-chat-menu__meta numeric">{t.archived ? 'Done' : age(t.updatedAt, now)}</span>
          </MenuItem>
        ))}
        {!threads.length && closed ? (
          <Text as="p" variant="bodySm" tone="secondary" className="board-chat-menu__empty">
            No threads on this board.
          </Text>
        ) : null}
      </MenuContent>
    </Menu>
  );
}

/** The side chat's ⋯: Mark done (only this thread; the board stays) or Reopen, and Open full. */
function SideThreadMenu({ thread }: { thread: Thread }) {
  const closing = useApp((s) => Boolean(s.closing[thread.id]));
  const items: ActionMenuItem[] = [];
  if (!closing) {
    items.push(
      thread.archived
        ? { label: 'Reopen', shortcut: 'mod+shift+d', onSelect: () => reopen(thread.id) }
        : { label: 'Mark done', shortcut: 'mod+shift+d', onSelect: () => closeWithUndo(thread.id) },
    );
  }
  items.push({ label: 'Open full', onSelect: () => navigate({ name: 'thread', threadId: thread.id }) });
  return <ActionMenu label="Thread actions" items={items} trigger={<IconButton icon="more" size="md" label="Thread actions" />} />;
}

/**
 * No thread beside the board yet (or after New thread, or Mark done): a composer that starts one on
 * the board with the first message, the picked pins going along. Generate starts one too, named by
 * its prompt, and makes the images in it.
 */
function NewBoardThread({ board, focus }: { board: Board; focus: boolean }) {
  const closed = board.closedAt !== null;
  const online = useApp((s) => s.connection === 'online');
  const picks = useLivePicks(board.id);
  const canGenerate = useMedia((s) => Boolean(s.models?.image.length)) && !closed;
  const mode = useMedia((s) => s.boardMode[board.id] ?? 'chat');
  const [text, setText] = useState('');
  const images = useAttachments();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focus && mode === 'chat') requestAnimationFrame(() => ref.current?.focus());
  }, [focus, mode]);

  const submit = async () => {
    const body = text.trim();
    if ((!body && !images.files.length && !picks.length) || busy || images.processing) return;
    const sentText = text;
    const sentFiles = images.files;
    const sentPins = picks;
    setBusy(true);
    setError('');
    try {
      const t = await startBoardThread(board.id, { text: body, files: sentFiles, pins: sentPins });
      if (sentPins.length) clearPinPicks(board.id, sentPins);
      setText((x) => afterSend(x, sentText));
      images.clearSent(sentFiles);
      chooseBoardThread(board.id, t.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const ready = (text.trim() || images.files.length || picks.length) && !busy && online && !images.processing;
  return (
    <div className="pane-scroll" {...(mode === 'chat' ? images.dropProps : {})}>
      <div className="chat">
        <Text tone="secondary">
          {closed
            ? 'This board is closed. Reopen it from its ⋯ to start a thread on it.'
            : 'Ask about this board: what you write starts a new thread on it, and its agent sees every pin. Pick pins to send them along, or switch to Generate.'}
        </Text>
      </div>
      {closed ? null : (
        <div className="composer-dock">
          {canGenerate && mode === 'generate' ? (
            <BlockStack gap="200">
              <PickedPins board={board.id} imagesOnly />
              <BoardModeSwitch value={mode} onChange={(m) => setBoardMode(board.id, m)} />
              <GenerateComposer
                board={board.id}
                autoFocus={focus}
                ensureThread={async (prompt) => {
                  const t = await startBoardThread(board.id, { title: prompt });
                  chooseBoardThread(board.id, t.id);
                  return t.id;
                }}
              />
            </BlockStack>
          ) : (
            <BlockStack gap="200">
              {error || images.error ? (
                <StatusLine tone="critical" icon="alert">
                  {error || images.error}
                </StatusLine>
              ) : null}
              <PickedPins board={board.id} />
              <AttachmentTray files={images.files} onRemove={images.remove} />
              {canGenerate ? <BoardModeSwitch value={mode} onChange={(m) => setBoardMode(board.id, m)} /> : null}
              <Composer
                ref={ref}
                enterSends={!isPhoneTouch()}
                label="Ask about this board"
                value={text}
                onChange={setText}
                onSubmit={() => void submit()}
                onPaste={images.onPaste}
                leading={images.button}
                disabled={!online}
                placeholder="Ask about this board…"
                trailing={
                  <Tip content="Start a thread">
                    <IconButton tone="primary" icon="arrowUp" label="Send" disabled={!ready} onClick={() => void submit()} />
                  </Tip>
                }
              />
            </BlockStack>
          )}
        </div>
      )}
    </div>
  );
}
