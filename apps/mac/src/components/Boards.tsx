// Boards: moodboards of pinned images. Pin on any image (a doc's, a message's), a Boards tab in
// the rail, and a board itself: its pins in a grid, with its chat beside it.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import type { Pin, PinRequest, Thread } from '@crew/protocol';
import { Button, Icon, IconButton, Modal, Panel, PanelHeader, Text, TextField, Tip, cx, toast } from '@crew/ui';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu';
import {
  attachmentUrl,
  boardList,
  clearPinPicks,
  createBoard,
  fetchWebMedia,
  lastBoardId,
  navigate,
  openUrl,
  pinFile,
  pinImage,
  pinsOf,
  togglePinPick,
  unpin,
  useApp,
} from '../store';
import { addToDraft } from './attachments';

/** What gets pinned, without the board: a thread's file, or bytes from the web, and where it was. */
export type PinWhat = Omit<PinRequest, 'board' | 'newBoard'>;

// ---------------------------------------------------------------------------
// Images

/** A thread file's blob: URL, once loaded. */
function useAttachmentSrc(threadId: string, file: string | undefined): string {
  const [src, setSrc] = useState('');
  useEffect(() => {
    if (!file) return;
    let live = true;
    attachmentUrl(threadId, file).then(
      (u) => live && setSrc(u),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [threadId, file]);
  return src;
}

function PinMedia({ threadId, pin, className }: { threadId: string; pin: Pick<Pin, 'file' | 'mime' | 'name'>; className?: string }) {
  const src = useAttachmentSrc(threadId, pin.file);
  if (!src) return <span className={cx('pin-media pin-media--loading', className)} />;
  if (pin.mime.startsWith('video/')) return <video className={cx('pin-media', className)} src={src} muted loop playsInline autoPlay aria-label={pin.name} />;
  return <img className={cx('pin-media', className)} src={src} alt={pin.name} draggable={false} />;
}

/** A board's newest pins as a small collage (up to four), or an empty tile. */
export function BoardCover({ board, size = 'md' }: { board: Thread; size?: 'sm' | 'md' }) {
  const cover = board.pins?.cover ?? [];
  return (
    <span className={cx('board-cover', `board-cover--${size}`, cover.length === 1 && 'board-cover--one')} aria-hidden>
      {cover.length ? cover.slice(0, 4).map((p) => <PinMedia key={p.file} threadId={board.id} pin={p} />) : <Icon name="pin" size={size === 'sm' ? 12 : 14} />}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Pin: the button on an image, and its board menu

/** A new board's name, then `onDone` with it. */
function NewBoardDialog({ open, onClose, onDone, action = 'Create' }: { open: boolean; onClose: () => void; onDone: (name: string) => Promise<unknown>; action?: string }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (open) {
      setName('');
      setError('');
    }
  }, [open]);
  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await onDone(name.trim());
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="New board" className="board-dialog">
      <form
        className="board-dialog__form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <TextField label="Board name" value={name} onChange={setName} placeholder="App ID: moodboard" autoFocus maxLength={80} />
        {error ? (
          <Text variant="bodySm" tone="critical" role="alert">
            {error}
          </Text>
        ) : null}
        <div className="board-dialog__actions">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={!name.trim() || busy}>
            {busy ? 'Saving…' : action}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** The menu value for "New board…" (board ids are thread ids, t_…). */
const NEW_BOARD = 'new';

/**
 * Pin, as on Pinterest: one click pins to the board used last, ▾ picks another or makes a new one.
 * `what` is asked only when pinning (a web image is fetched then). `onBusy` keeps a hover overlay up.
 */
export function PinButton({ what, className, style, onBusy }: { what: () => Promise<PinWhat>; className?: string; style?: CSSProperties; onBusy?: (busy: boolean) => void }) {
  const threads = useApp((s) => s.threads);
  const boards = boardList(threads);
  const last = boards.find((b) => b.id === lastBoardId());
  const [menuOpen, setMenuOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const [busy, setBusy] = useState(false);
  // Told only when it changes: a hover overlay hides a moment after the button stops being busy.
  const engaged = busy || menuOpen || naming;
  const reported = useRef(false);
  const onBusyRef = useRef(onBusy);
  onBusyRef.current = onBusy;
  useEffect(() => {
    if (reported.current === engaged) return;
    reported.current = engaged;
    onBusyRef.current?.(engaged);
  }, [engaged]);

  const pinTo = async (target: { board: string } | { newBoard: string }) => {
    setBusy(true);
    try {
      const r = await pinImage({ ...(await what()), ...target });
      toast({
        title: `Pinned to ${r.board.title}`,
        action: { label: 'Open', onAction: () => navigate({ name: 'thread', threadId: r.board.id }) },
      });
    } catch (err) {
      toast.error({ title: 'Could not pin this', description: (err as Error).message });
      // Naming a new board: the dialog shows why, and stays.
      if ('newBoard' in target) throw err;
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className={cx('pin-button', busy && 'is-busy', className)} style={style} onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className="pin-button__main cr-focusable"
        aria-label={last ? `Pin to ${last.title}` : 'Pin to a board'}
        title={last ? `Pin to ${last.title}` : 'Pin to a board'}
        disabled={busy}
        onClick={() => (last ? void pinTo({ board: last.id }) : setMenuOpen(true))}
      >
        <Icon name="pin" size={13} />
        {busy ? 'Pinning…' : 'Pin'}
      </button>
      <Menu open={menuOpen} onOpenChange={setMenuOpen} onAction={(v) => (v === NEW_BOARD ? setNaming(true) : void pinTo({ board: String(v) }))}>
        <MenuTrigger
          render={
            <button type="button" className="pin-button__more cr-focusable" aria-label="Pin to another board" disabled={busy}>
              <Icon name="chevronDown" size={12} />
            </button>
          }
        />
        <MenuContent side="bottom" align="end" sideOffset={6} className="cr-pop cr-menu pin-menu" aria-label="Pin to">
          <div className="pin-menu__heading">Pin to</div>
          {boards.map((b) => (
            <MenuItem key={b.id} value={b.id} label={b.title} className="cr-menu__item pin-menu__item">
              <BoardCover board={b} size="sm" />
              <span className="cr-menu__label">{b.title}</span>
              {b.id === last?.id ? <span className="pin-menu__hint">Last used</span> : null}
            </MenuItem>
          ))}
          {boards.length ? <MenuSeparator className="cr-menu__separator" /> : null}
          <MenuItem value={NEW_BOARD} label="New board…" className="cr-menu__item pin-menu__item">
            <Icon name="plus" size={13} />
            <span className="cr-menu__label">New board…</span>
          </MenuItem>
        </MenuContent>
      </Menu>
      <NewBoardDialog open={naming} onClose={() => setNaming(false)} action="Create and pin" onDone={(name) => pinTo({ newBoard: name })} />
    </span>
  );
}

// ---------------------------------------------------------------------------
// Pin on hover, over a document's images

/** Images and videos smaller than this are icons and logos: no Pin on them. */
const MIN_PIN_SIZE = 96;
/** `attachments/<file>` in a doc: prepareHtml keeps the file name on the element it filled in. */
export const FILE_ATTR = 'data-crew-file';

function mediaOf(target: EventTarget | null): HTMLImageElement | HTMLVideoElement | null {
  const el = (target as Element | null)?.closest?.('img, video');
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width >= MIN_PIN_SIZE && r.height >= MIN_PIN_SIZE ? (el as HTMLImageElement | HTMLVideoElement) : null;
}

/** What Pin sends for an image in a doc: the thread's file, its inline bytes, or its web address. */
async function whatOf(el: HTMLImageElement | HTMLVideoElement, source: { threadId?: string; threadTitle?: string; docTitle?: string }): Promise<PinWhat> {
  const src = (el instanceof HTMLImageElement ? el.currentSrc || el.src : el.currentSrc || el.src || el.querySelector('source')?.src) ?? '';
  // The thread's own file, unless srcset or <picture> shows another image than the src it belongs to.
  const file = el.getAttribute(FILE_ATTR);
  if (file && source.threadId && (!el.currentSrc || el.currentSrc === el.src)) return { from: { threadId: source.threadId, file }, source: { ...source, file } };
  const data = /^data:([\w/+.-]+);base64,(.*)$/s.exec(src);
  if (data) return { upload: { name: el.getAttribute('alt') || 'image', mime: data[1]!, data: data[2]! }, source };
  if (/^https?:/i.test(src)) return { upload: await fetchWebMedia(src), source: { ...source, url: src } };
  throw new Error('This image cannot be pinned from here.');
}

/**
 * Pin over the image under the pointer in an HTML doc: a sandboxed frame the app can read. Sits in
 * `layer`, a positioned box around it. (Markdown docs show no images: the sanitizer removes them.)
 */
export function PinLayer({
  frame,
  layer,
  source,
}: {
  frame: RefObject<HTMLIFrameElement | null>;
  layer: RefObject<HTMLElement | null>;
  source: { threadId?: string; threadTitle?: string; docTitle?: string };
}) {
  const [target, setTarget] = useState<HTMLImageElement | HTMLVideoElement | null>(null);
  const [box, setBox] = useState<{ top: number; left: number; width: number } | null>(null);
  const held = useRef(false);
  const hide = useRef<number | undefined>(undefined);
  // A frame's document changes when it loads again: listen to the one it has now.
  const [doc, setDoc] = useState<Document | null>(null);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const attach = () => setDoc(el.contentDocument);
    attach();
    el.addEventListener('load', attach);
    return () => el.removeEventListener('load', attach);
  }, [frame]);

  const place = (t: Element | null) => {
    const host = layer.current;
    if (!t || !host || !t.isConnected) return setBox(null);
    const r = t.getBoundingClientRect();
    const off = frame.current?.getBoundingClientRect();
    const h = host.getBoundingClientRect();
    const top = r.top + (off?.top ?? 0) - h.top;
    const left = r.left + (off?.left ?? 0) - h.left;
    setBox({ top, left, width: r.width });
  };

  useEffect(() => {
    if (!doc) return;
    const over = (e: Event) => {
      const m = mediaOf(e.target);
      if (!m) return;
      window.clearTimeout(hide.current);
      setTarget(m);
      place(m);
    };
    const out = (e: Event) => {
      const to = (e as MouseEvent).relatedTarget as Node | null;
      if (target && to && target.contains(to)) return;
      window.clearTimeout(hide.current);
      // A moment to reach the button, which sits outside the frame.
      hide.current = window.setTimeout(() => !held.current && setTarget(null), 220);
    };
    const moved = () => target && place(target);
    doc.addEventListener('mouseover', over);
    doc.addEventListener('mouseout', out);
    doc.addEventListener('scroll', moved, { capture: true, passive: true });
    window.addEventListener('resize', moved);
    return () => {
      doc.removeEventListener('mouseover', over);
      doc.removeEventListener('mouseout', out);
      doc.removeEventListener('scroll', moved, { capture: true });
      window.removeEventListener('resize', moved);
    };
  }, [doc, target]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (!target) setBox(null);
  }, [target]);

  if (!target || !box) return null;
  return (
    <div
      className="pin-hover"
      style={{ top: Math.max(box.top, 0) + 10, left: box.left + box.width - 10 }}
      onPointerEnter={() => {
        held.current = true;
        window.clearTimeout(hide.current);
      }}
      onPointerLeave={() => {
        held.current = false;
        hide.current = window.setTimeout(() => !held.current && setTarget(null), 220);
      }}
    >
      <PinButton
        what={() => whatOf(target, source)}
        onBusy={(b) => {
          held.current = b;
          if (!b) hide.current = window.setTimeout(() => !held.current && setTarget(null), 600);
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// The Boards tab in the sidebar

export function BoardsPanel({ selectedId, onOpen }: { selectedId?: string; onOpen: (id: string) => void }) {
  const threads = useApp((s) => s.threads);
  const boards = Object.values(threads)
    .filter((t) => t.board)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return (
    <section className="sidebar-group" aria-label="Boards">
      {boards.length === 0 ? (
        <Text variant="caption" tone="sidebarSecondary" className="sidebar-empty">
          No boards yet. Hover an image in a doc and press Pin, or make one with +.
        </Text>
      ) : (
        boards.map((b) => (
          <button key={b.id} type="button" className={cx('board-row cr-focusable', b.id === selectedId && 'is-selected')} aria-current={b.id === selectedId ? 'page' : undefined} onClick={() => onOpen(b.id)}>
            <BoardCover board={b} />
            <span className="board-row__text">
              <span className="board-row__title">{b.title}</span>
              <span className="board-row__sub numeric">{pinCount(b.pins?.count ?? 0)}</span>
            </span>
          </button>
        ))
      )}
    </section>
  );
}

/** The panel head's + on the Boards tab. */
export function NewBoardButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton tone="dark" icon="plus" iconSize={14} label="New board" onClick={() => setOpen(true)} />
      <NewBoardDialog
        open={open}
        onClose={() => setOpen(false)}
        onDone={async (name) => {
          const b = await createBoard(name);
          navigate({ name: 'thread', threadId: b.id });
        }}
      />
    </>
  );
}

const pinCount = (n: number) => (n === 1 ? '1 pin' : `${n} pins`);

/** A board's picks that are still on it: one a teammate took off meanwhile is no longer picked. */
export function useLivePicks(boardId: string): string[] {
  const picks = useApp((s) => s.pinPicks[boardId]);
  const events = useApp((s) => s.details[boardId]?.events);
  return useMemo(() => {
    if (!picks?.length) return NO_PICKS;
    const on = new Set(pinsOf(events).map((p) => p.file));
    return picks.filter((f) => on.has(f));
  }, [picks, events]);
}
const NO_PICKS: string[] = [];

// ---------------------------------------------------------------------------
// A board: its pins in a grid

export function BoardPage({ board, chatShown, onToggleChat }: { board: Thread; chatShown: boolean; onToggleChat: () => void }) {
  const events = useApp((s) => s.details[board.id]?.events);
  const pins = pinsOf(events);
  const picks = useLivePicks(board.id);
  const [starting, setStarting] = useState(false);

  /**
   * A new thread with the picked pins in New thread's message box, with the checks a pick there
   * gets (too large is made smaller, at most 8 files), done before it opens.
   */
  const startThread = async () => {
    const picked = pins.filter((p) => picks.includes(p.file));
    if (!picked.length) return;
    setStarting(true);
    try {
      const left = await addToDraft('new:', await Promise.all(picked.map((p) => pinFile(board.id, p))));
      if (left) toast({ title: 'Not every pin came along', description: left });
      clearPinPicks(board.id);
      navigate({ name: 'new' });
    } catch (err) {
      toast.error({ title: 'Could not start a thread with these pins', description: (err as Error).message });
    } finally {
      setStarting(false);
    }
  };

  return (
    <Panel as="main" className="pane-main pane-board" aria-label="Board">
      <PanelHeader size="lg">
        {chatShown ? null : (
          <Tip content="Show the board's chat" shortcut="mod+j">
            <Button size="slim" icon="chats" onClick={onToggleChat}>
              Chat
            </Button>
          </Tip>
        )}
        <span className="board-head">
          <Text as="h1" variant="headingSm" truncate>
            {board.title}
          </Text>
          <span className="board-head__count numeric">{pinCount(pins.length)}</span>
        </span>
        <span className="cr-spacer" />
        {picks.length ? (
          <>
            <span className="board-head__picked numeric">{picks.length} selected</span>
            <Button size="slim" onClick={() => clearPinPicks(board.id)}>
              Clear
            </Button>
            <Button size="slim" variant="primary" disabled={starting} onClick={() => void startThread()}>
              {starting ? 'Opening…' : `Start thread with ${picks.length}`}
            </Button>
          </>
        ) : null}
      </PanelHeader>
      <div className="pane-scroll board-scroll">
        {pins.length === 0 ? (
          <div className="board-empty">
            <Icon name="pin" size={16} />
            <Text tone="secondary">Nothing pinned yet. Hover an image in a doc or a message and press Pin.</Text>
          </div>
        ) : (
          <div className="board-grid">
            {pins.map((p) => (
              <PinCard key={p.file} board={board} pin={p} picked={picks.includes(p.file)} />
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}

function PinCard({ board, pin, picked }: { board: Thread; pin: Pin; picked: boolean }) {
  // A message carries images: a video is for the board (the lead sees it there), not for picking.
  const video = pin.mime.startsWith('video/');
  const src = pin.source;
  const from = src?.docTitle ?? src?.threadTitle ?? (src?.url ? hostOf(src.url) : '');
  const openSource = () => {
    if (src?.threadId) navigate({ name: 'thread', threadId: src.threadId });
    else if (src?.url) openUrl(src.url);
  };
  return (
    <div className={cx('pin-card', picked && 'is-picked')}>
      {video ? (
        <span className="pin-card__pick pin-card__pick--video" title="Videos stay on the board: the lead sees them there.">
          <PinMedia threadId={board.id} pin={pin} />
        </span>
      ) : (
        <button
          type="button"
          className="pin-card__pick cr-focusable"
          aria-pressed={picked}
          aria-label={`${picked ? 'Unselect' : 'Select'} ${pin.name}`}
          onClick={() => togglePinPick(board.id, pin.file)}
        >
          <PinMedia threadId={board.id} pin={pin} />
          <span className="pin-card__check" aria-hidden>
            {picked ? <Icon name="check" size={12} /> : null}
          </span>
        </button>
      )}
      {from ? (
        <button type="button" className="pin-card__source cr-focusable" title={src?.url ?? from} onClick={openSource}>
          {src?.url && !src.threadId ? <Icon name="link" size={11} /> : <Icon name="document" size={11} />}
          <span>{from}</span>
        </button>
      ) : null}
      <IconButton
        icon="close"
        iconSize={12}
        label="Remove from board"
        className="pin-card__remove"
        onClick={() => void unpin(board.id, pin.file).catch((err: Error) => toast.error({ title: 'Could not remove the pin', description: err.message }))}
      />
    </div>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** The pins picked on a board, above its composer: they go along with the next message. */
export function PickedPins({ board }: { board: string }) {
  const events = useApp((s) => s.details[board]?.events);
  const picks = useLivePicks(board);
  if (!picks.length) return null;
  const pins = pinsOf(events).filter((p) => picks.includes(p.file));
  return (
    <div className="attach-tray picked-pins" aria-label="Pins going along">
      {pins.map((p) => (
        <span key={p.file} className="attach-thumb" title={p.name}>
          <PinMedia threadId={board} pin={p} />
          <IconButton icon="close" label={`Leave out ${p.name}`} className="attach-remove" onClick={() => togglePinPick(board, p.file)} />
        </span>
      ))}
    </div>
  );
}

/** A thread image in a message, with Pin on hover. */
export function PinnableImage({ threadId, file, children }: { threadId: string; file: string; children: ReactNode }) {
  const title = useApp((s) => (s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread)?.title);
  // Not in a DM: one click would copy a private image onto a board the whole team sees.
  const inDm = useApp((s) => Boolean(s.dms[threadId]) || s.view.name === 'dm');
  // On a board, its pins (and images pinned from its own chat) are already there; a new upload can be pinned.
  const pinned = useApp(
    (s) =>
      Boolean((s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread)?.board) &&
      pinsOf(s.details[threadId]?.events).some((p) => p.file === file || (p.source?.threadId === threadId && p.source.file === file)),
  );
  if (inDm || pinned) return <>{children}</>;
  return (
    <span className="pinnable">
      {children}
      <PinButton className="pinnable__pin" what={async () => ({ from: { threadId, file }, source: { threadId, threadTitle: title, file } })} />
    </span>
  );
}
