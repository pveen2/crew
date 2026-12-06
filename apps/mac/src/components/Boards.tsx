// Boards: moodboards of pinned images. Pin on any image (a doc's, a browser tab's, a message's),
// a Boards tab in the rail, and a board itself: its pins in a grid, with its chat beside it.

import { displayBlob } from '../blob-url';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { AttachmentUpload, Pin, PinRequest, PinResponse, PinSource, Thread } from '@crew/protocol';
import { ActionMenu, Button, Icon, IconButton, Modal, Panel, PanelHeader, Text, Tip, cx, toast, type ActionMenuItem } from '@crew/ui';
import { Field, FieldError, FieldLabel } from '@ui-sdk/react/field';
import { Input, InputGroup } from '@ui-sdk/react/input';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ui-sdk/react/popover';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu';
import {
  attachmentBlob,
  base64Blob,
  blobBase64,
  boardList,
  clearPinPicks,
  createBoard,
  fetchWebMediaBlob,
  lastBoardId,
  mayCloseBoard,
  navigate,
  normalizeMediaMime,
  openUrl,
  pinBlob,
  pinFile,
  pinImage,
  pinsOf,
  renameThread,
  togglePinPick,
  togglePreview,
  unpin,
  useApp,
  type PagePinEvent,
} from '../store';
import { addToDraft, pinSourceKey, shrinkImage, tagFileSource } from './attachments';
import { ImageLightbox } from './ImageZoom';
import { loadMedia, mediaState, setBoardMode, useMedia } from '../media';
import { closeWithUndo, reopen } from './common';
import { TITLE_MAX } from './ThreadTitle';

/** What gets pinned, without the board: a thread's file, a Create item, or raw bytes, and where it was. */
export type PinWhat =
  | Omit<PinRequest, 'board' | 'newBoard'>
  | { blob: { blob: Blob; name: string; mime: string }; source?: PinSource };

function sendPin(target: { board: string } | { newBoard: string }, what: PinWhat): Promise<PinResponse> {
  if ('blob' in what) {
    return pinBlob({ ...target, ...what.blob, source: what.source });
  }
  return pinImage({ ...what, ...target });
}

// ---------------------------------------------------------------------------
// Images

/** A thread file's blob: URL, once loaded. */
function useAttachmentSrc(threadId: string, file: string | undefined): { src: string; failed: boolean } {
  const [state, setState] = useState<{ key: string; src: string; failed: boolean }>({ key: '', src: '', failed: false });
  const key = file ? `${threadId}:${file}` : '';
  useEffect(() => {
    if (!file) return;
    return displayBlob(
      attachmentBlob(threadId, file),
      (u) => setState({ key, src: u, failed: false }),
      () => setState({ key, src: '', failed: true }),
    );
  }, [threadId, file, key]);
  if (!file || state.key !== key) return { src: '', failed: false };
  return { src: state.src, failed: state.failed };
}

function PinMedia({
  threadId,
  pin,
  className,
  autoPlay = true,
}: {
  threadId: string;
  pin: Pick<Pin, 'file' | 'mime' | 'name'>;
  className?: string;
  autoPlay?: boolean;
}) {
  const { src, failed } = useAttachmentSrc(threadId, pin.file);
  const videoRef = useRef<HTMLVideoElement>(null);
  const isVideo = pin.mime.startsWith('video/');
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !isVideo || !autoPlay) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((e) => e.isIntersecting);
        if (visible) void v.play().catch(() => undefined);
        else v.pause();
      },
      { rootMargin: '100px' },
    );
    io.observe(v);
    return () => io.disconnect();
  }, [isVideo, autoPlay, src]);
  if (failed) {
    return (
      <span className={cx('pin-media pin-media--missing', className)} role="img" aria-label={`${pin.name} could not be loaded`}>
        <Icon name="alert" size={14} />
      </span>
    );
  }
  if (!src) return <span className={cx('pin-media pin-media--loading', className)} />;
  if (isVideo) {
    return (
      <video
        ref={videoRef}
        className={cx('pin-media', className)}
        src={src}
        muted
        loop={autoPlay}
        playsInline
        autoPlay={autoPlay}
        preload="metadata"
        aria-label={pin.name}
      />
    );
  }
  return <img className={cx('pin-media', className)} src={src} alt={pin.name} loading="lazy" decoding="async" draggable={false} />;
}

/** A board's newest pins as a small collage (up to four), or an empty tile. */
export function BoardCover({ board, size = 'md', surface = 'sidebar' }: { board: Thread; size?: 'sm' | 'md' | 'lg' | 'xl'; surface?: 'sidebar' | 'surface' }) {
  const cover = (board.pins?.cover ?? []).slice(0, 4);
  const countClass = cover.length > 0 ? `board-cover--n${cover.length}` : undefined;
  return (
    <span className={cx('board-cover', `board-cover--${size}`, surface === 'surface' && 'board-cover--surface', countClass)} aria-hidden>
      {cover.length ? cover.map((p) => <PinMedia key={p.file} threadId={board.id} pin={p} autoPlay={false} />) : <Icon name="pin" size={size === 'sm' ? 12 : size === 'xl' ? 16 : 14} />}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Pin: the button on an image, and its board menu

/**
 * A board's name, in a small popover under what opened it (the +, the Pin button, the board's title):
 * no backdrop, Enter saves, Esc cancels. `suggest` is filled in, selected, to keep or type over.
 * Making a board and renaming one look the same.
 */
export function BoardNamePopover({
  open,
  onOpen,
  onClose,
  onDone,
  anchor,
  trigger,
  action = 'Create',
  suggest = '',
  title = 'New board',
  placeholder = 'Board name',
  creating = title === 'New board',
}: {
  open: boolean;
  /** With a `trigger`: it was pressed. */
  onOpen?: () => void;
  onClose: () => void;
  onDone: (name: string) => Promise<unknown>;
  /** What it sits under, and gets focus back after a cancel. Not needed with a `trigger`. */
  anchor?: RefObject<HTMLElement | null>;
  /** The button that opens it (the +): pressing it while open closes it, without reopening it. */
  trigger?: ReactElement;
  action?: string;
  suggest?: string;
  /** For screen readers: "New board", "Rename board". */
  title?: string;
  /** The field's placeholder and label ("Board name", "Design name"). */
  placeholder?: string;
  /** Making one, not renaming: an unchanged name is still saved. */
  creating?: boolean;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The name as it was shown: renamed by a teammate meanwhile, an untouched field writes nothing back.
  const shown = useRef('');
  useEffect(() => {
    if (open) {
      shown.current = Array.from(suggest.replace(/\s+/g, ' ').trim()).slice(0, TITLE_MAX).join('');
      setName(shown.current);
      setError('');
    }
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = async () => {
    if (!name.trim() || busy) return;
    // Renaming, and the name is as it was shown: nothing to save.
    if (!creating && name.trim() === shown.current) return onClose();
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
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) onOpen?.();
        else if (!busy) onClose();
      }}
      // Closed without a save (Esc, a click away): focus back on what opened it, the Pin button or the
      // title. After the close is complete: the popover puts focus back itself first. (A trigger does this.)
      onOpenChangeComplete={(isOpen) => {
        const el = anchor?.current;
        const at = document.activeElement;
        if (isOpen || !el?.isConnected || (at && at !== document.body)) return;
        (el.querySelector<HTMLElement>('button') ?? el).focus();
      }}
    >
      {trigger ? <PopoverTrigger render={trigger} /> : null}
      <PopoverContent
        anchor={anchor?.current}
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={12}
        // In the app's root: opened from the sidebar's head or a hover Pin, it would take their styles.
        container={document.querySelector('.cr-root') ?? document.body}
        className="cr-pop new-board"
      >
        <PopoverTitle className="cr-visually-hidden">{title}</PopoverTitle>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field invalid={error ? true : undefined}>
            <FieldLabel className="cr-visually-hidden">{placeholder}</FieldLabel>
            <InputGroup className="cr-text-field">
              <Input
                value={name}
                onValueChange={(v) => {
                  // At most TITLE_MAX characters, counted as the server does (an emoji is one).
                  setName(Array.from(v).slice(0, TITLE_MAX).join(''));
                  if (error) setError('');
                }}
                placeholder={placeholder}
                autoFocus
                autoComplete="off"
                readOnly={busy}
                onFocus={(e) => e.currentTarget.select()}
              />
            </InputGroup>
            <div className="new-board__hint">
              {/* What went wrong takes the place of the hint; the button stays, to try again. */}
              {error ? (
                <FieldError match className="new-board__hint--error">
                  {error}
                </FieldError>
              ) : (
                <span aria-hidden>Esc to cancel</span>
              )}
              <button type="submit" className="new-board__submit cr-focusable" disabled={busy || !name.trim()}>
                {busy ? 'Saving…' : `↵ ${action}`}
              </button>
            </div>
          </Field>
        </form>
      </PopoverContent>
    </Popover>
  );
}

/** The menu value for "New board…" (board ids are thread ids, t_…). */
const NEW_BOARD = 'new';

/**
 * Pin, as on Pinterest: one click pins to the board used last, ▾ picks another or makes a new one.
 * `what` is asked only when pinning (a web image is fetched then). `onBusy` keeps a hover overlay up.
 */
export function PinButton({
  what,
  suggest,
  className,
  style,
  onBusy,
  showTarget,
  defaultBoard,
  initialMenuOpen,
}: {
  what: () => Promise<PinWhat>;
  /** A name for a new board: where the image is (the doc's or thread's title). */
  suggest?: string;
  className?: string;
  style?: CSSProperties;
  onBusy?: (busy: boolean) => void;
  /** Write out where it pins ("Pin to Launch") instead of just "Pin": where there is room for it. */
  showTarget?: boolean;
  /** Prefer this board for one-click Pin (e.g. when browsing from inside an open board). */
  defaultBoard?: string;
  /** Open the board picker menu right away (e.g. triggered from the browser right-click menu). */
  initialMenuOpen?: boolean;
}) {
  const threads = useApp((s) => s.threads);
  const lastId = lastBoardId();
  const boards = useMemo(() => {
    const list = boardList(threads);
    if (!defaultBoard) return list;
    return [...list].sort((a, b) => Number(b.id === defaultBoard) - Number(a.id === defaultBoard));
  }, [threads, defaultBoard]);
  const primary = (defaultBoard ? boards.find((b) => b.id === defaultBoard) : undefined) ?? boards.find((b) => b.id === lastId);
  const [menuOpen, setMenuOpen] = useState(Boolean(initialMenuOpen));
  const [naming, setNaming] = useState(false);
  const [busy, setBusy] = useState(false);
  const self = useRef<HTMLSpanElement>(null);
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
      const r = await sendPin(target, await what());
      toast({
        title: `Pinned to ${r.board.title}`,
        action: {
          label: 'Open',
          onAction: () => {
            navigate({ name: 'thread', threadId: r.board.id });
            togglePreview(false);
          },
        },
      });
    } catch (err) {
      toast.error({ title: 'Could not pin this', description: (err as Error).message });
      // Naming a new board: the popover shows why, and stays.
      if ('newBoard' in target) throw err;
    } finally {
      setBusy(false);
    }
  };

  const mainLabel = primary ? `Pin to ${primary.title}` : 'Pin to a board';

  return (
    <span ref={self} className={cx('pin-button', engaged && 'is-busy', className)} style={style} onClick={(e) => e.stopPropagation()}>
      <Tip content={mainLabel}>
        <button
          type="button"
          className="pin-button__main cr-focusable"
          aria-label={mainLabel}
          disabled={busy}
          onClick={() => (primary ? void pinTo({ board: primary.id }) : setMenuOpen(true))}
        >
          <Icon name="pin" size={13} />
          <span className="pin-button__label">{busy ? 'Pinning…' : showTarget ? mainLabel : 'Pin'}</span>
        </button>
      </Tip>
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
              <BoardCover board={b} size="sm" surface="surface" />
              <span className="cr-menu__label">{b.title}</span>
              {b.id === defaultBoard ? (
                <span className="pin-menu__hint">This board</span>
              ) : b.id === lastId ? (
                <span className="pin-menu__hint">Last used</span>
              ) : null}
            </MenuItem>
          ))}
          {boards.length ? <MenuSeparator className="cr-menu__separator" /> : null}
          <MenuItem value={NEW_BOARD} label="New board…" className="cr-menu__item pin-menu__item">
            <Icon name="plus" size={13} />
            <span className="cr-menu__label">New board…</span>
          </MenuItem>
        </MenuContent>
      </Menu>
      <BoardNamePopover open={naming} onClose={() => setNaming(false)} anchor={self} action="Create and pin" suggest={suggest} onDone={(name) => pinTo({ newBoard: name })} />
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

/** What Pin sends for an image or video in a doc: the thread's file, its inline bytes, or its web address. */
async function whatOf(el: HTMLImageElement | HTMLVideoElement, source: { threadId?: string; threadTitle?: string; docTitle?: string }): Promise<PinWhat> {
  const isVideo = el instanceof HTMLVideoElement;
  const sources = isVideo ? [...el.querySelectorAll('source')] : [];
  const activeSource = isVideo ? (sources.find((s) => s.src && s.src === el.currentSrc) ?? sources.find((s) => s.src)) : undefined;
  const src = (isVideo ? el.currentSrc || el.src || activeSource?.src : el.currentSrc || el.src) ?? '';
  // The thread's own file (for <video><source>, prepareHtml puts FILE_ATTR on the <source> element).
  const directFile = el.getAttribute(FILE_ATTR);
  const sourceFile = activeSource?.getAttribute(FILE_ATTR) ?? sources.find((s) => s.hasAttribute(FILE_ATTR))?.getAttribute(FILE_ATTR);
  const file = isVideo ? (directFile || sourceFile) : directFile && (!el.currentSrc || el.currentSrc === el.src) ? directFile : null;
  if (file && source.threadId) return { from: { threadId: source.threadId, file }, source: { ...source, file } };
  const data = /^data:([\w/+.-]+);base64,(.*)$/s.exec(src);
  if (data) {
    const mime = normalizeMediaMime(data[1]!);
    const name = el.getAttribute('alt') || (isVideo ? 'video' : 'image');
    return { blob: { blob: base64Blob(data[2]!, mime), name, mime }, source };
  }
  if (/^https?:/i.test(src)) return { blob: await fetchWebMediaBlob(src), source: { ...source, url: src } };
  throw new Error(`This ${isVideo ? 'video' : 'image'} cannot be pinned from here.`);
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
  /** The Pin is in use (pinning, its menu or the name popover open): the image under it stays the one. */
  const engaged = useRef(false);
  const hide = useRef<number | undefined>(undefined);
  const box_ = useRef<HTMLDivElement>(null);
  /** True only when focus inside the overlay came from the keyboard (a mouse click must not pin it open). */
  const hasKeyboardFocus = () => Boolean(box_.current?.contains(document.activeElement) && document.activeElement?.matches(':focus-visible'));
  /** Hides the Pin after `ms`, unless the pointer is on it, it is in use, or it has keyboard focus. */
  const hideSoon = (ms: number) => {
    window.clearTimeout(hide.current);
    hide.current = window.setTimeout(() => {
      if (held.current || engaged.current || hasKeyboardFocus()) return;
      setTarget(null);
    }, ms);
  };
  useEffect(() => () => window.clearTimeout(hide.current), []);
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
      // In use, or focused from the keyboard: Enter or Space must pin the image it was shown on.
      if (engaged.current || hasKeyboardFocus()) return;
      const m = mediaOf(e.target);
      if (!m) return;
      window.clearTimeout(hide.current);
      setTarget(m);
      place(m);
    };
    const out = (e: Event) => {
      const to = (e as MouseEvent).relatedTarget as Node | null;
      if (target && to && target.contains(to)) return;
      // A moment to reach the button, which sits outside the frame.
      hideSoon(220);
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
      ref={box_}
      className="pin-hover"
      style={{ top: Math.max(box.top, 0) + 10, left: box.left + box.width - 10 }}
      onPointerEnter={() => {
        held.current = true;
        window.clearTimeout(hide.current);
      }}
      onPointerLeave={() => {
        held.current = false;
        hideSoon(220);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) hideSoon(220);
      }}
    >
      <PinButton
        what={() => whatOf(target, source)}
        suggest={source.docTitle ?? source.threadTitle}
        onBusy={(b) => {
          engaged.current = b;
          if (b) window.clearTimeout(hide.current);
          else hideSoon(600);
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pin on hover (and right-click) over images in a browser tab (<webview>)

/** The Electron <webview> surface WebPinLayer needs. */
export interface PinWebView extends HTMLElement {
  getWebContentsId(): number;
  getURL(): string;
  getTitle(): string;
}

interface WebPinTarget {
  /** Stable for hover updates on the same image; unique per context-menu open so PinButton opens its menu. */
  key: string;
  id: string;
  kind: 'img' | 'video' | 'bg';
  src: string;
  alt: string;
  pageUrl: string;
  pageTitle: string;
  fromContext: boolean;
}

function replaceExt(name: string, ext: string): string {
  const stem = name.replace(/\.[^.]{1,8}$/, '') || 'image';
  return `${stem}.${ext}`;
}

async function loadImageElement(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Could not decode this image.'));
      img.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Ensures fetched browser media is in a format boards store natively (PNG, JPEG, GIF, WebP, MP4,
 * WebM). Modern CDNs often serve AVIF (or BMP/ICO/SVG); those are rasterized to PNG (or JPEG if
 * PNG exceeds the 25 MB pin limit) while native formats pass through untouched.
 */
async function normalizePinUpload(upload: AttachmentUpload): Promise<AttachmentUpload> {
  if (PIN_ACCEPT.includes(upload.mime)) return upload;
  if (!upload.mime.startsWith('image/')) throw new Error(PIN_ONLY);
  const blob = base64Blob(upload.data, upload.mime);
  let width = 0;
  let height = 0;
  let draw: (ctx: OffscreenCanvasRenderingContext2D, w: number, h: number) => void;
  let cleanup: () => void = () => undefined;

  try {
    if (upload.mime === 'image/svg+xml') {
      const img = await loadImageElement(blob);
      width = img.naturalWidth || 1024;
      height = img.naturalHeight || 1024;
      draw = (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h);
    } else {
      const bitmap = await createImageBitmap(blob);
      width = bitmap.width;
      height = bitmap.height;
      draw = (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h);
      cleanup = () => bitmap.close();
    }
  } catch {
    const img = await loadImageElement(blob);
    width = img.naturalWidth || 1024;
    height = img.naturalHeight || 1024;
    draw = (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h);
  }

  try {
    if (!width || !height) throw new Error('That image could not be decoded.');
    const maxSide = 4096;
    const scale = Math.min(1, maxSide / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not convert this image.');
    draw(ctx, w, h);
    let out = await canvas.convertToBlob({ type: 'image/png' });
    if (out.size > MAX_PIN_BYTES) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      draw(ctx, w, h);
      out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
    }
    if (out.size > MAX_PIN_BYTES) {
      const shrunk = await shrinkImage(new File([out], replaceExt(upload.name, 'jpg'), { type: out.type }));
      if (shrunk.size > MAX_PIN_BYTES) throw new Error('That file is larger than 25 MB.');
      out = shrunk;
    }
    const ext = out.type === 'image/jpeg' ? 'jpg' : 'png';
    return { name: replaceExt(upload.name, ext), mime: out.type, data: await blobBase64(out) };
  } finally {
    cleanup();
  }
}

/**
 * Pin over images and videos in a browser tab (<webview>). Coordinates come from electron/page-pins.cjs
 * (isolated world) while the Pin button and board menu render here in Crew's own DOM.
 */
export function WebPinLayer({
  view,
  layer,
  active,
  defaultBoard,
}: {
  view: RefObject<PinWebView | null>;
  layer: RefObject<HTMLElement | null>;
  /** True while the tab is visible and Comment mode is off. */
  active: boolean;
  /** When browsing from an open board, one-click Pin goes to that board. */
  defaultBoard?: string;
}) {
  const supported = Boolean(window.crewHost?.pagePins);
  const [guestId, setGuestId] = useState<number | null>(null);
  const [target, setTargetState] = useState<WebPinTarget | null>(null);
  const [box, setBox] = useState<{ top: number; left: number } | null>(null);
  const targetRef = useRef<WebPinTarget | null>(null);
  const setTarget = useCallback((next: WebPinTarget | null) => {
    targetRef.current = next;
    setTargetState(next);
  }, []);
  const held = useRef(false);
  const engaged = useRef(false);
  const lockedRef = useRef(false);
  const hide = useRef<number | undefined>(undefined);
  const box_ = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  const hasKeyboardFocus = () => Boolean(box_.current?.contains(document.activeElement) && document.activeElement?.matches(':focus-visible'));

  const syncLock = useCallback(
    (gid: number | null) => {
      const next = held.current || engaged.current;
      if (lockedRef.current === next) return;
      lockedRef.current = next;
      if (gid != null) void window.crewHost?.pagePins?.(gid, 'lock', next)?.catch(() => undefined);
    },
    [],
  );

  const hideSoon = useCallback(
    (ms: number) => {
      window.clearTimeout(hide.current);
      hide.current = window.setTimeout(() => {
        if (held.current || engaged.current || hasKeyboardFocus()) return;
        setTarget(null);
        setBox(null);
      }, ms);
    },
    [setTarget],
  );
  useEffect(() => () => window.clearTimeout(hide.current), []);

  const placeRect = useCallback(
    (rect: { x: number; y: number; width: number; height: number }) => {
      const off = view.current?.getBoundingClientRect();
      const h = layer.current?.getBoundingClientRect();
      if (!off || !h || !h.width || !h.height) return null;
      const rx = rect.x + off.left - h.left;
      const ry = rect.y + off.top - h.top;
      const visTop = Math.max(ry, 0);
      const visBottom = Math.min(ry + rect.height, h.height);
      const visLeft = Math.max(rx, 0);
      const visRight = Math.min(rx + rect.width, h.width);
      if (visBottom - visTop < 36 || visRight - visLeft < 36) return null;
      const top = Math.min(visTop + 10, Math.max(10, h.height - 42));
      const left = Math.max(Math.min(visRight - 10, h.width - 10), Math.min(h.width - 10, 96));
      return { top, left };
    },
    [view, layer],
  );

  const placeContext = useCallback(
    (point: { x: number; y: number } | null, windowPoint: { x: number; y: number }) => {
      const off = view.current?.getBoundingClientRect();
      const h = layer.current?.getBoundingClientRect();
      if (!h || !h.width || !h.height) return { top: 16, left: 110 };
      const px = point && off ? point.x + off.left - h.left : windowPoint.x - h.left;
      const py = point && off ? point.y + off.top - h.top : windowPoint.y - h.top;
      const top = Math.min(Math.max(py, 10), Math.max(10, h.height - 42));
      const left = Math.min(Math.max(px + 44, 96), Math.max(96, h.width - 10));
      return { top, left };
    },
    [view, layer],
  );

  // Obtain the webview's guest WebContents id once attached.
  useEffect(() => {
    const el = view.current;
    if (!el || !supported) return;
    const ready = () => {
      try {
        setGuestId(el.getWebContentsId());
      } catch {}
    };
    ready();
    el.addEventListener('dom-ready', ready);
    return () => el.removeEventListener('dom-ready', ready);
  }, [view, supported]);

  // Turn page-pins on while the tab is visible and not commenting, and re-arm after navigations.
  useEffect(() => {
    if (guestId == null || !supported) return;
    const host = window.crewHost;
    if (!active) {
      lockedRef.current = false;
      held.current = false;
      engaged.current = false;
      setTarget(null);
      setBox(null);
      void host?.pagePins?.(guestId, 'stop')?.catch(() => undefined);
      return;
    }
    void host?.pagePins?.(guestId, 'start')?.catch(() => undefined);
    const el = view.current;
    const onDomReady = () => {
      lockedRef.current = false;
      void host?.pagePins?.(guestId, 'start')?.catch(() => undefined);
    };
    const onNav = (e: Event) => {
      if ((e as Event & { isMainFrame?: boolean }).isMainFrame === false) return;
      if (!engaged.current) {
        held.current = false;
        setTarget(null);
        setBox(null);
      }
    };
    el?.addEventListener('dom-ready', onDomReady);
    el?.addEventListener('did-navigate', onNav);
    return () => {
      el?.removeEventListener('dom-ready', onDomReady);
      el?.removeEventListener('did-navigate', onNav);
      lockedRef.current = false;
      void host?.pagePins?.(guestId, 'stop')?.catch(() => undefined);
    };
  }, [active, guestId, supported, view, setTarget]);

  // Listen to hover, scroll-rect, leave, and right-click context events from the guest page.
  useEffect(() => {
    if (guestId == null || !supported) return;
    return window.crewHost?.onPagePins?.((id, events: PagePinEvent[]) => {
      if (id !== guestId) return;
      for (const ev of events) {
        if (ev.type === 'context') {
          if (!activeRef.current) continue;
          window.clearTimeout(hide.current);
          held.current = false;
          engaged.current = false;
          setBox(placeContext(ev.point, ev.windowPoint));
          setTarget({
            key: `ctx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            id: ev.id,
            kind: ev.kind,
            src: ev.src,
            alt: ev.alt,
            pageUrl: ev.pageUrl,
            pageTitle: ev.pageTitle,
            fromContext: true,
          });
        } else if (ev.type === 'hover') {
          if (!activeRef.current) continue;
          if (held.current || engaged.current || hasKeyboardFocus()) {
            if (targetRef.current?.id === ev.id) {
              const next = placeRect(ev.rect);
              if (next) setBox(next);
            }
            continue;
          }
          window.clearTimeout(hide.current);
          const next = placeRect(ev.rect);
          if (!next) {
            setTarget(null);
            setBox(null);
            continue;
          }
          setBox(next);
          setTarget({
            key: 'hover',
            id: ev.id,
            kind: ev.kind,
            src: ev.src,
            alt: ev.alt,
            pageUrl: ev.pageUrl,
            pageTitle: ev.pageTitle,
            fromContext: false,
          });
        } else if (ev.type === 'rect') {
          if (targetRef.current?.id !== ev.id) continue;
          if (!ev.rect) {
            if (!held.current && !engaged.current) {
              setTarget(null);
              setBox(null);
            }
          } else {
            const next = placeRect(ev.rect);
            if (next) setBox(next);
            else if (!held.current && !engaged.current) {
              setTarget(null);
              setBox(null);
            }
          }
        } else if (ev.type === 'leave') {
          if (!targetRef.current?.fromContext) hideSoon(220);
        }
      }
    });
  }, [guestId, supported, placeRect, placeContext, setTarget, hideSoon]);

  if (!supported || !active || guestId == null || !target || !box) return null;

  const snap = target;
  const gid = guestId;
  const what = async (): Promise<PinWhat> => {
    const raw = (await window.crewHost!.pagePins!(gid, 'fetch', {
      targetId: snap.id,
      src: snap.src,
      pageUrl: snap.pageUrl,
      alt: snap.alt,
      kind: snap.kind,
    })) as AttachmentUpload;
    const upload = await normalizePinUpload(raw);
    const mime = normalizeMediaMime(upload.mime, upload.name);
    const url = /^https?:/i.test(snap.pageUrl) ? snap.pageUrl : /^https?:/i.test(snap.src) ? snap.src : undefined;
    // Raw bytes, as for a doc's media: videos up to 100 MB upload without base64 JSON.
    return { blob: { blob: base64Blob(upload.data, mime), name: upload.name, mime }, ...(url ? { source: { url } } : {}) };
  };

  return (
    <div
      ref={box_}
      className="pin-hover"
      style={{ top: box.top, left: box.left }}
      onPointerEnter={() => {
        held.current = true;
        window.clearTimeout(hide.current);
        syncLock(gid);
      }}
      onPointerLeave={() => {
        held.current = false;
        syncLock(gid);
        hideSoon(220);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) hideSoon(220);
      }}
    >
      <PinButton
        key={snap.key}
        what={what}
        suggest={snap.pageTitle || (snap.pageUrl ? hostOf(snap.pageUrl) : undefined)}
        defaultBoard={defaultBoard}
        initialMenuOpen={snap.fromContext}
        onBusy={(b) => {
          engaged.current = b;
          syncLock(gid);
          if (b) window.clearTimeout(hide.current);
          else if (targetRef.current?.fromContext) hideSoon(80);
          else hideSoon(600);
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// The Boards tab in the sidebar (and folded rail peek)

export function BoardsPanel({ boards, selectedId, onOpen }: { boards: Thread[]; selectedId?: string; onOpen: (id: string) => void }) {
  return (
    <section className="sidebar-group" aria-label="Boards" data-section="boards">
      {boards.length === 0 ? (
        <Text variant="caption" tone="sidebarSecondary" className="sidebar-empty">
          No boards yet. Hover an image or video in a doc or browser tab and press Pin, or make one with +.
        </Text>
      ) : (
        boards.map((b) => (
          <button
            key={b.id}
            type="button"
            data-thread-id={b.id}
            className={cx('board-row cr-focusable', b.id === selectedId && 'is-selected')}
            aria-current={b.id === selectedId ? 'page' : undefined}
            onClick={() => onOpen(b.id)}
          >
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

/** A single board row inside the folded rail's light-surface HoverPeek card. */
export function BoardPeekRow({ board, selected, onOpen }: { board: Thread; selected: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      className={cx('board-row board-row--surface cr-focusable', selected && 'is-selected')}
      aria-current={selected ? 'page' : undefined}
      onClick={onOpen}
    >
      <BoardCover board={board} size="sm" surface="surface" />
      <span className="board-row__text">
        <span className="board-row__title">{board.title}</span>
        <span className="board-row__sub numeric">{pinCount(board.pins?.count ?? 0)}</span>
      </span>
    </button>
  );
}

/** The panel head's + on the Boards tab. */
export function NewBoardButton() {
  const [open, setOpen] = useState(false);
  return (
    <BoardNamePopover
      open={open}
      onOpen={() => setOpen(true)}
      onClose={() => setOpen(false)}
      trigger={<IconButton tone="dark" icon="plus" iconSize={14} label="New board" pressed={open} />}
      onDone={async (name) => {
        const b = await createBoard(name);
        navigate({ name: 'thread', threadId: b.id });
      }}
    />
  );
}

export const pinCount = (n: number) => (n === 1 ? '1 pin' : `${n} pins`);

/** A board's picks that are still on it: one a teammate took off meanwhile is no longer picked. */
export function useLivePicks(boardId: string, active = true): string[] {
  const picks = useApp((s) => (active ? s.pinPicks[boardId] : undefined));
  const hasPicks = Boolean(picks?.length);
  const events = useApp((s) => (hasPicks ? s.details[boardId]?.events : undefined));
  return useMemo(() => {
    if (!picks?.length) return NO_PICKS;
    const on = new Set(pinsOf(events).map((p) => p.file));
    return picks.filter((f) => on.has(f));
  }, [picks, events]);
}
const NO_PICKS: string[] = [];

// ---------------------------------------------------------------------------
// Adding to a board from the computer: the + in its head, or a drop on it

/** What a board takes, as the conductor checks it. */
const PIN_ACCEPT = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime'];
const PIN_FILE_ACCEPT = [...PIN_ACCEPT, '.mp4', '.m4v', '.webm', '.mov'].join(',');
const MAX_PIN_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_PIN_BYTES = 100 * 1024 * 1024;
/** Larger images are not even decoded to be made smaller. */
const MAX_SHRINK_BYTES = 50 * 1024 * 1024;
const PIN_ONLY = 'Only images (PNG, JPEG, GIF, WebP) and videos (MP4, MOV, WebM) can go on a board.';

/** Infer or normalize the MIME type of a local file (e.g. .mov/.m4v or empty File.type from Finder drag). */
function typedBoardFile(f: File): File {
  const mime = normalizeMediaMime(f.type, f.name);
  if (!mime || mime === f.type) return f;
  return new File([f], f.name, { type: mime, lastModified: f.lastModified });
}

/** A drag that carries files, or a media web address (dragged from a browser). */
const carriesMedia = (dt: DataTransfer | null) => {
  const types = [...(dt?.types ?? [])];
  return types.includes('Files') || types.includes('text/uri-list');
};

/**
 * Files and dropped web media pinned to a board, one after another (large images made smaller
 * first, as in a message). `adding` counts what is still on its way; a toast says how it went.
 */
function useBoardUpload(board: Thread) {
  const [adding, setAdding] = useState(0);

  const pinAll = async (items: { name: string; get: () => Promise<PinWhat> }[], problems: string[]) => {
    setAdding((n) => n + items.length);
    let added = 0;
    for (const item of items) {
      try {
        await sendPin({ board: board.id }, await item.get());
        added++;
      } catch (err) {
        problems.push(`${item.name}: ${(err as Error).message}`);
      } finally {
        setAdding((n) => n - 1);
      }
    }
    if (added) toast({ title: added === 1 ? `Added to ${board.title}` : `Added ${added} to ${board.title}`, ...(problems.length ? { description: problems.join(' ') } : {}) });
    else if (problems.length) toast.error({ title: 'Could not add to the board', description: problems.join(' ') });
  };

  const addFiles = (list: File[]) => {
    const normalized = list.map(typedBoardFile);
    const ok = normalized.filter((f) => PIN_ACCEPT.includes(f.type));
    const problems = ok.length < normalized.length ? [PIN_ONLY] : [];
    return pinAll(
      ok.map((f) => ({
        name: f.name,
        get: async () => {
          if (!f.size) throw new Error('The file is empty.');
          const isVideo = f.type.startsWith('video/');
          // A board keeps the original (its full size, its transparency); only an oversized image is made smaller.
          const file = !isVideo && f.size > MAX_PIN_BYTES && f.size <= MAX_SHRINK_BYTES ? await shrinkImage(f) : f;
          const limit = isVideo ? MAX_VIDEO_PIN_BYTES : MAX_PIN_BYTES;
          if (file.size > limit) throw new Error(`Larger than ${Math.round(limit / (1024 * 1024))} MB.`);
          return { blob: { blob: file, name: file.name, mime: file.type } };
        },
      })),
      problems,
    );
  };

  /** A drop: files from the computer, else an image or video dragged out of a web page. */
  const addDrop = (dt: DataTransfer) => {
    if (dt.files.length) return addFiles([...dt.files]);
    // A linked image or embedded video carries its media URL in its HTML (and/or text/uri-list).
    const doc = new DOMParser().parseFromString(dt.getData('text/html') || '', 'text/html');
    const htmlUrls = [
      doc.querySelector('video[src]')?.getAttribute('src') ?? '',
      doc.querySelector('video source[src]')?.getAttribute('src') ?? '',
      doc.querySelector('img[src]')?.getAttribute('src') ?? '',
    ];
    const plain = (dt.getData('text/plain') || '').trim();
    const url = [...htmlUrls, ...dt.getData('text/uri-list').split(/\r?\n/), /^https?:\/\/\S+$/i.test(plain) ? plain : '']
      .map((l) => l.trim())
      .find((l) => /^https?:/i.test(l));
    if (!url) return pinAll([], [PIN_ONLY]);
    return pinAll([{ name: hostOf(url), get: async () => ({ blob: await fetchWebMediaBlob(url), source: { url } }) }], []);
  };

  return { adding, addFiles, addDrop };
}

/** The board's + : pick images or videos from the computer. */
function AddToBoard({ onPick, disabled }: { onPick: (files: File[]) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={PIN_FILE_ACCEPT}
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) onPick([...e.target.files]);
          e.target.value = '';
        }}
      />
      <IconButton
        icon="plus"
        tone="outline"
        size="md"
        label="Add images or videos"
        title={disabled ? 'This board is closed' : 'Add images or videos (or drop or paste them on the board)'}
        disabled={disabled}
        onClick={() => input.current?.click()}
      />
    </>
  );
}

/** Typing goes there: a paste is for that field, not for the board. */
const isEditable = (t: EventTarget | null) => Boolean((t as Element | null)?.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])'));

/**
 * Images pasted on a board (⌘V, not in a text field), shown before they go on it: Add to board, or
 * Cancel. Enter adds.
 */
function PasteToBoard({
  board,
  files,
  skipped,
  onAdd,
  onClose,
}: {
  board: Thread;
  files: File[];
  /** Pasted files a board cannot take (a HEIC, a PDF): said, not shown. */
  skipped: number;
  onAdd: (files: File[]) => void;
  onClose: () => void;
}) {
  const [kept, setKept] = useState(files);
  // Made and let go in one effect: a URL made during render would be let go by an effect run twice.
  const [urls, setUrls] = useState<Map<File, string>>(() => new Map());
  useEffect(() => {
    const made = new Map(files.map((f) => [f, URL.createObjectURL(f)] as const));
    setUrls(made);
    return () => made.forEach((u) => URL.revokeObjectURL(u));
  }, [files]);
  const n = kept.length;
  return (
    <Modal open onClose={onClose} title={`Add to ${board.title}`} className="paste-to-board" initialFocus="[data-paste-add]">
      <div className={cx('paste-to-board__previews', n === 1 && 'paste-to-board__previews--one')}>
        {kept.map((f, i) => (
          <span key={i + f.name} className="paste-to-board__preview">
            {!urls.get(f) ? null : f.type.startsWith('video/') ? (
              <video src={urls.get(f)} muted loop playsInline autoPlay aria-label={f.name} />
            ) : (
              <img src={urls.get(f)} alt={f.name} />
            )}
            {n > 1 ? (
              <IconButton icon="close" iconSize={12} label={`Leave out ${f.name}`} className="paste-to-board__remove" onClick={() => {
                  setKept((k) => k.filter((x) => x !== f));
                  // Its × goes with it (and with one left, every ×): focus on Add, so Enter still adds.
                  requestAnimationFrame(() => document.querySelector<HTMLElement>('.paste-to-board [data-paste-add]')?.focus());
                }}
              />
            ) : null}
          </span>
        ))}
      </div>
      {skipped ? (
        <Text as="p" variant="bodySm" tone="secondary" className="paste-to-board__note">
          {skipped === 1 ? '1 file was left out' : `${skipped} files were left out`}: only images (PNG, JPEG, GIF, WebP) and videos (MP4, MOV, WebM) go on a board.
        </Text>
      ) : null}
      <div className="paste-to-board__foot">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          data-paste-add=""
          disabled={!n}
          onClick={() => {
            onAdd(kept);
            onClose();
          }}
        >
          {n > 1 ? `Add ${n} to board` : 'Add to board'}
        </Button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// A board: its pins in a grid

export function BoardPage({ board, chatShown, onToggleChat }: { board: Thread; chatShown: boolean; onToggleChat: () => void }) {
  const events = useApp((s) => s.details[board.id]?.events);
  const pins = pinsOf(events);
  const picks = useLivePicks(board.id);
  const [starting, setStarting] = useState(false);
  const canGenerate = useMedia((s) => Boolean(s.models?.image.length));
  useEffect(() => {
    if (!mediaState().models) void loadMedia('all');
  }, []);
  const titleButton = useRef<HTMLButtonElement>(null);
  const [renaming, setRenaming] = useState(false);
  const { adding, addFiles, addDrop } = useBoardUpload(board);
  const canAdd = !board.archived;
  // Files dragged over the board: it shows where they go. (Over the chat beside it, they go to its message.)
  const [dragOver, setDragOver] = useState(false);
  // Images pasted with ⌘V while the board (not a text field) has focus: previewed before they go on it.
  const [pasted, setPasted] = useState<{ files: File[]; skipped: number } | null>(null);
  useEffect(() => {
    if (!canAdd) return;
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || isEditable(e.target) || document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      const all = [...(e.clipboardData?.files ?? [])].map(typedBoardFile);
      if (!all.length) return;
      e.preventDefault();
      const files = all.filter((f) => PIN_ACCEPT.includes(f.type));
      if (files.length) setPasted({ files, skipped: all.length - files.length });
      else toast.error({ title: 'Could not add to the board', description: PIN_ONLY });
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [canAdd]);
  const wasChatShown = useRef(chatShown);
  // Hiding the chat makes it inert; if focus was inside it (or dropped to body), move focus to the Chat toggle.
  useEffect(() => {
    const closed = wasChatShown.current && !chatShown;
    wasChatShown.current = chatShown;
    if (!closed) return;
    const active = document.activeElement;
    const lost = !active || active === document.body || Boolean(active.closest('.pane-chat-beside'));
    if (!lost) return;
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane-board [data-chat-toggle]')?.focus());
  }, [chatShown]);

  /**
   * A new thread with the picked pins in New thread's message box, with the checks a pick there
   * gets (too large is made smaller, at most 8 files), done before it opens.
   */
  const startThread = async () => {
    const picked = pins.filter((p) => picks.includes(p.file));
    if (!picked.length) return;
    setStarting(true);
    try {
      const left = await addToDraft(
        'new:',
        await Promise.all(picked.map(async (p) => tagFileSource(await pinFile(board.id, p), pinSourceKey(board.id, p.file)))),
      );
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
    <Panel
      as="main"
      className="pane-main pane-board"
      aria-label="Board"
      // Only drags over the board itself: not over a dialog it opened (a portal, whose events reach it too).
      onDragEnter={(e) => {
        if (canAdd && e.currentTarget.contains(e.target as Node) && carriesMedia(e.dataTransfer)) setDragOver(true);
      }}
      onDragOver={(e) => {
        if (!e.currentTarget.contains(e.target as Node) || !carriesMedia(e.dataTransfer)) return;
        // Claimed even when closed, so it does not land in the chat's message: there it is just not allowed.
        e.preventDefault();
        e.dataTransfer.dropEffect = canAdd ? 'copy' : 'none';
        if (canAdd && !dragOver) setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={(e) => {
        setDragOver(false);
        if (!e.currentTarget.contains(e.target as Node) || !carriesMedia(e.dataTransfer)) return;
        // Handled here: the window's drop handler would put it in the chat's message instead.
        e.preventDefault();
        if (canAdd) void addDrop(e.dataTransfer);
      }}
    >
      <PanelHeader size="lg">
        {chatShown ? null : (
          <Tip content="Show the board's chat" shortcut="mod+j">
            <Button size="slim" icon="chats" data-chat-toggle="" onClick={onToggleChat}>
              Chat
            </Button>
          </Tip>
        )}
        <span className="board-head">
          <Text variant="headingMd" as="h1" leading="tight" truncate>
            <Tip content="Rename board">
              <button ref={titleButton} type="button" className="thread-title__rename cr-focusable" aria-expanded={renaming} onClick={() => setRenaming(true)}>
                {board.title}
              </button>
            </Tip>
          </Text>
          <BoardNamePopover
            open={renaming}
            onClose={() => setRenaming(false)}
            anchor={titleButton}
            title="Rename board"
            action="Save"
            suggest={board.title}
            onDone={(name) => renameThread(board.id, name)}
          />
          <span className="board-head__count numeric">{adding ? `Adding ${adding}…` : pinCount(pins.length)}</span>
        </span>
        <span className="cr-spacer" />
        <AddToBoard onPick={(files) => void addFiles(files)} disabled={!canAdd} />
        <BoardMenu board={board} onRename={() => setRenaming(true)} />
      </PanelHeader>
      <div className={cx('pane-scroll board-scroll', picks.length > 0 && 'board-scroll--with-bar')}>
        {pins.length === 0 ? (
          <div className="board-empty">
            <Icon name="pin" size={16} />
            <Text variant="bodyLg" weight="medium">
              Nothing pinned yet
            </Text>
            <Text variant="bodySm" tone="secondary">
              {canAdd
                ? 'Drop or paste images or videos here, or press + to add them. You can also hover an image or video in a doc, browser tab, or message and press Pin.'
                : 'This board is closed. Reopen it from ⋯ to add images or videos.'}
            </Text>
          </div>
        ) : (
          <div className="board-grid">
            {pins.map((p) => (
              <PinCard key={p.file} board={board} pin={p} picked={picks.includes(p.file)} />
            ))}
          </div>
        )}
      </div>
      {picks.length > 0 ? (
        <div className="board-selection-bar" role="region" aria-label="Selected pins">
          <span className="board-selection-bar__count numeric">{picks.length} selected</span>
          <Button size="slim" variant="tertiary" onClick={() => clearPinPicks(board.id)}>
            Clear
          </Button>
          {canGenerate && !board.archived && pins.some((p) => picks.includes(p.file) && !p.mime.startsWith('video/')) ? (
            <Button
              size="slim"
              icon="sparkle"
              onClick={() => {
                setBoardMode(board.id, 'generate');
                if (!chatShown) onToggleChat();
                requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.pane-chat-beside .create-composer textarea')?.focus());
              }}
            >
              Generate from these
            </Button>
          ) : null}
          <Button size="slim" variant="primary" disabled={starting} onClick={() => void startThread()}>
            {starting ? 'Opening…' : `Start thread with ${picks.length}`}
          </Button>
        </div>
      ) : null}
      {pasted ? <PasteToBoard board={board} files={pasted.files} skipped={pasted.skipped} onAdd={(files) => void addFiles(files)} onClose={() => setPasted(null)} /> : null}
      {dragOver ? (
        <div className="board-drop" aria-hidden>
          <span className="board-drop__label">
            <Icon name="plus" size={14} />
            Drop to add to {board.title}
          </span>
        </div>
      ) : null}
    </Panel>
  );
}

/** The board's ⋯: rename it, close it (with Undo), or open a closed one again. */
function BoardMenu({ board, onRename }: { board: Thread; onRename: () => void }) {
  const closing = useApp((s) => Boolean(s.closing[board.id]));
  // On a team server only whoever made the board closes it.
  const mayClose = useApp((s) => mayCloseBoard(board, s.me));
  const items: ActionMenuItem[] = [{ label: 'Rename', onSelect: onRename }];
  if (!closing) {
    if (board.archived) items.push({ label: 'Reopen board', onSelect: () => reopen(board.id) });
    else if (mayClose) items.push({ label: 'Close board', separated: true, onSelect: () => closeWithUndo(board.id) });
  }
  return <ActionMenu label="Board actions" items={items} trigger={<IconButton icon="more" tone="outline" size="md" label="Board actions" />} />;
}

function PinCard({ board, pin, picked }: { board: Thread; pin: Pin; picked: boolean }) {
  const video = pin.mime.startsWith('video/');
  const { src: fullSrc } = useAttachmentSrc(board.id, pin.file);
  const [viewing, setViewing] = useState(false);
  const zoomBtn = useRef<HTMLButtonElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const videoEl = useRef<HTMLVideoElement>(null);
  const src = pin.source;
  const generated = Boolean(src?.mediaId);
  const from = generated ? 'Generated' : (src?.docTitle ?? src?.threadTitle ?? (src?.url ? hostOf(src.url) : ''));
  const openSource = () => {
    if (src?.mediaId) navigate({ name: 'create', item: src.mediaId });
    else if (src?.threadId) navigate({ name: 'thread', threadId: src.threadId });
    else if (src?.url) openUrl(src.url);
  };

  const dismiss = () => {
    setViewing(false);
    requestAnimationFrame(() => zoomBtn.current?.focus());
  };

  // Images open in the zoomable ImageLightbox, which handles its own keys; videos play in a plain dialog.
  useEffect(() => {
    if (!viewing || !video) return;
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      } else if (e.key === 'Tab') {
        if (!videoEl.current) {
          e.preventDefault();
          closeBtn.current?.focus();
        } else {
          const active = document.activeElement;
          const inside = active === closeBtn.current || active === videoEl.current;
          if (!inside) {
            e.preventDefault();
            closeBtn.current?.focus();
          } else if (active === closeBtn.current && e.shiftKey) {
            e.preventDefault();
            videoEl.current.focus();
          } else if (active === videoEl.current && !e.shiftKey) {
            e.preventDefault();
            closeBtn.current?.focus();
          }
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [viewing, video]);

  return (
    <div className={cx('pin-card', picked && 'is-picked')}>
      <button
        type="button"
        className="pin-card__pick cr-focusable"
        aria-pressed={picked}
        aria-label={`${picked ? 'Unselect' : 'Select'} ${pin.name}`}
        onClick={() => togglePinPick(board.id, pin.file)}
        onDoubleClick={() => fullSrc && setViewing(true)}
      >
        <PinMedia threadId={board.id} pin={pin} />
        <span className="pin-card__check" aria-hidden>
          {picked ? <Icon name="check" size={12} /> : null}
        </span>
        {video ? (
          <span className="pin-card__video-badge" aria-hidden>
            <Icon name="play" size={11} />
            Video
          </span>
        ) : null}
      </button>
      {from ? (
        <Tip content={generated ? (src?.prompt ? `Made in Create: ${src.prompt}` : 'Made in Create') : (src?.url ?? from)}>
          <button type="button" className="pin-card__source cr-focusable" onClick={openSource}>
            {generated ? <Icon name="sparkle" size={11} /> : src?.url && !src.threadId ? <Icon name="link" size={11} /> : <Icon name="document" size={11} />}
            <span>{from}</span>
          </button>
        </Tip>
      ) : null}
      <div className="pin-card__actions">
        {fullSrc ? (
          <Tip content={video ? 'Play video' : 'View full size'}>
            <button
              ref={zoomBtn}
              type="button"
              className="pin-card__action cr-focusable"
              aria-label={video ? `Play ${pin.name}` : `View ${pin.name} full size`}
              onClick={() => setViewing(true)}
            >
              <Icon name={video ? 'play' : 'expand'} size={12} />
            </button>
          </Tip>
        ) : null}
        <Tip content="Remove from board">
          <button
            type="button"
            className="pin-card__action cr-focusable"
            aria-label="Remove from board"
            onClick={() => void unpin(board.id, pin.file).catch((err: Error) => toast.error({ title: 'Could not remove the pin', description: err.message }))}
          >
            <Icon name="close" size={12} />
          </button>
        </Tip>
      </div>
      {viewing && fullSrc && !video ? <ImageLightbox src={fullSrc} alt={pin.name} onClose={dismiss} /> : null}
      {viewing && fullSrc && video
        ? createPortal(
            <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={pin.name} onClick={dismiss}>
              <IconButton
                ref={closeBtn}
                icon="close"
                label="Close video"
                className="image-lightbox__close"
                onClick={(e) => {
                  e.stopPropagation();
                  dismiss();
                }}
              />
              <video ref={videoEl} src={fullSrc} controls autoPlay loop playsInline onClick={(e) => e.stopPropagation()} />
            </div>,
            document.body,
          )
        : null}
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
export function PickedPins({ board, imagesOnly = false }: { board: string; imagesOnly?: boolean }) {
  const events = useApp((s) => s.details[board]?.events);
  const picks = useLivePicks(board);
  if (!picks.length) return null;
  const pins = pinsOf(events).filter((p) => picks.includes(p.file) && (!imagesOnly || !p.mime.startsWith('video/')));
  if (!pins.length) return null;
  return (
    <div className="attach-tray picked-pins" role="group" aria-label="Pins going along">
      {pins.map((p) => (
        <span key={p.file} className="attach-thumb" title={p.name}>
          <PinMedia threadId={board} pin={p} />
          {p.mime.startsWith('video/') ? (
            <span className="attach-video-badge" aria-hidden>
              <Icon name="play" size={11} />
            </span>
          ) : null}
          <IconButton icon="close" iconSize={12} label={`Leave out ${p.name}`} className="attach-remove" onClick={() => togglePinPick(board, p.file)} />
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
      <PinButton className="pinnable__pin" suggest={title} what={async () => ({ from: { threadId, file }, source: { threadId, threadTitle: title, file } })} />
    </span>
  );
}
