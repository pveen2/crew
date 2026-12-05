// Unified attachment popover: upload from computer, or pick images from Create and mood boards.
// Used in chat composers (New thread, Thread, DMs) and in Create's GenerateComposer.

import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { MediaItem, Pin, Thread } from '@crew/protocol';
import { Button, Icon, SegmentedControl, Spinner, Text, cx, toast } from '@crew/ui';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ui-sdk/react/popover';
import { attachmentUrl, boardList, loadThread, navigate, pinsOf, useApp } from '../store';
import { loadMedia, mediaOf, mediaThumb, posterOf, useMedia } from '../media';
import { BoardCover, pinCount } from './Boards';

type PickerTab = 'create' | 'boards';

export interface AttachMediaPickerProps {
  /** Trigger element rendered inside PopoverTrigger (e.g. paperclip or + button). */
  trigger: ReactElement;
  /** Opens the native file picker; the popover closes automatically. */
  onUploadClick: () => void;
  /** Label for the local file upload action. */
  uploadLabel?: string;
  /** Short hint shown beside the upload label (e.g. "Images & PDFs"). */
  uploadHint?: string;
  /** Source keys currently attached (`media:<id>`, `pin:<boardId>:<file>`). */
  selectedKeys: ReadonlySet<string>;
  /** Source keys already included elsewhere (cannot be toggled off from here). */
  lockedKeys?: ReadonlySet<string>;
  /** True when the composer reached its attachment limit; unselected tiles are disabled. */
  full?: boolean;
  /** Toggle a generated image from Create. */
  onToggleMedia: (item: MediaItem, currentlySelected: boolean) => Promise<void> | void;
  /** Toggle a pinned image from a mood board. */
  onTogglePin: (boardId: string, pin: Pin, currentlySelected: boolean) => Promise<void> | void;
  /** Preferred side of the popover relative to the trigger. */
  side?: 'top' | 'bottom';
  /** Allow picking videos from Create and Boards (chat composers); image generation stays images-only. */
  allowVideos?: boolean;
  disabled?: boolean;
}

export function AttachMediaPicker({
  trigger,
  onUploadClick,
  uploadLabel = 'Upload from computer…',
  uploadHint,
  selectedKeys,
  lockedKeys,
  full = false,
  onToggleMedia,
  onTogglePin,
  side = 'top',
  allowVideos = false,
  disabled = false,
}: AttachMediaPickerProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<PickerTab>('create');
  const [createFilter, setCreateFilter] = useState<'all' | 'saved'>('all');
  const [activeBoardId, setActiveBoardId] = useState<string | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const busyRef = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const online = useApp((s) => s.connection === 'online');
  const threads = useApp((s) => s.threads);
  const items = useMedia((s) => s.items);
  const counts = useMedia((s) => s.counts);
  const page = useMedia((s) => s.pages[createFilter]);
  const mediaLoading = useMedia((s) => Boolean(s.loading[createFilter]));
  const mediaError = useMedia((s) => s.error);

  useEffect(() => {
    if (open && online && tab === 'create') void loadMedia(createFilter);
  }, [open, online, tab, createFilter]);

  // Ready items only; image-generation composers exclude videos, while chat composers allow them.
  const images = useMemo(
    () => mediaOf(items, createFilter).filter((i) => i.status === 'ready' && (allowVideos || i.kind === 'image')),
    [items, createFilter, allowVideos],
  );

  const boards = useMemo(() => boardList(threads), [threads]);
  const activeBoard = useMemo(
    () => (activeBoardId ? boards.find((b) => b.id === activeBoardId) ?? null : null),
    [boards, activeBoardId],
  );

  useEffect(() => {
    if (activeBoardId && !activeBoard) setActiveBoardId(null);
  }, [activeBoardId, activeBoard]);

  const runToggle = async (key: string, fn: () => Promise<void> | void) => {
    if (busyRef.current.has(key)) return;
    busyRef.current.add(key);
    setBusyKeys(new Set(busyRef.current));
    try {
      await fn();
    } catch (err) {
      toast.error({ title: 'Could not attach image', description: (err as Error).message });
    } finally {
      busyRef.current.delete(key);
      if (mounted.current) setBusyKeys(new Set(busyRef.current));
    }
  };

  return (
    <Popover open={open && !disabled} onOpenChange={(next) => !disabled && setOpen(next)}>
      <PopoverTrigger render={trigger} />
      <PopoverContent
        side={side}
        align="start"
        sideOffset={8}
        collisionPadding={12}
        container={document.querySelector('.cr-root') ?? document.body}
        className="cr-pop media-picker-pop"
      >
        <PopoverTitle className="cr-visually-hidden">Attach image</PopoverTitle>
        <button
          type="button"
          className="media-picker-upload cr-focusable"
          onClick={() => {
            setOpen(false);
            onUploadClick();
          }}
        >
          <Icon name="attach" size={14} />
          <span className="media-picker-upload__label">{uploadLabel}</span>
          {uploadHint ? <span className="media-picker-upload__hint">{uploadHint}</span> : null}
        </button>

        <div className="media-picker-sep" />

        <div className="media-picker-bar">
          <SegmentedControl<PickerTab>
            label="Image source"
            value={tab}
            onValueChange={setTab}
            items={[
              { value: 'create', label: 'Create' },
              { value: 'boards', label: 'Boards' },
            ]}
          />
          {tab === 'create' && (counts.saved > 0 || createFilter === 'saved') ? (
            <button
              type="button"
              className={cx('media-picker-filter cr-focusable', createFilter === 'saved' && 'is-active')}
              aria-pressed={createFilter === 'saved'}
              onClick={() => setCreateFilter((f) => (f === 'saved' ? 'all' : 'saved'))}
            >
              <Icon name="heart" size={11} />
              <span>Saved</span>
            </button>
          ) : null}
        </div>

        {tab === 'create' ? (
          !online && !images.length ? (
            <div className="ref-picker-pop__empty">Offline — connect to browse generated images.</div>
          ) : mediaLoading && !images.length ? (
            <div className="ref-picker-pop__empty">
              <Spinner size={12} label="Loading" /> Loading images…
            </div>
          ) : mediaError && !images.length ? (
            <div className="ref-picker-pop__empty">{mediaError}</div>
          ) : !images.length ? (
            <div className="ref-picker-pop__empty">
              {page?.more ? (
                <Button
                  size="slim"
                  variant="tertiary"
                  disabled={mediaLoading || !online}
                  onClick={() => void loadMedia(createFilter, { more: true })}
                >
                  {mediaLoading ? 'Loading…' : 'Show older'}
                </Button>
              ) : (
                <span>
                  {createFilter === 'saved' ? 'No saved images yet.' : 'No generated images yet.'}{' '}
                  <button
                    type="button"
                    className="ref-picker-pop__link cr-focusable"
                    onClick={() => {
                      setOpen(false);
                      navigate({ name: 'create' });
                    }}
                  >
                    Open Create
                  </button>
                </span>
              )}
            </div>
          ) : (
            <div className="media-picker-body">
              <div className="ref-picker-pop__grid media-picker-grid">
                {images.map((item) => {
                  const key = `media:${item.id}`;
                  const selected = selectedKeys.has(key);
                  const locked = Boolean(lockedKeys?.has(key));
                  const busy = busyKeys.has(key);
                  const tileDisabled = locked || busy || (!selected && full);
                  return (
                    <MediaPickerTile
                      key={item.id}
                      item={item}
                      selected={selected || locked}
                      busy={busy}
                      disabled={tileDisabled}
                      onClick={() => void runToggle(key, () => onToggleMedia(item, selected))}
                    />
                  );
                })}
              </div>
              {page?.more ? (
                <div className="media-picker-more">
                  <Button
                    size="slim"
                    variant="tertiary"
                    disabled={mediaLoading || !online}
                    onClick={() => void loadMedia(createFilter, { more: true })}
                  >
                    {mediaLoading ? 'Loading…' : 'Show older'}
                  </Button>
                </div>
              ) : null}
            </div>
          )
        ) : activeBoard ? (
          <BoardPinsPanel
            board={activeBoard}
            online={online}
            allowVideos={allowVideos}
            selectedKeys={selectedKeys}
            lockedKeys={lockedKeys}
            busyKeys={busyKeys}
            full={full}
            onBack={() => setActiveBoardId(null)}
            onTogglePin={(pin, selected) => {
              const key = `pin:${activeBoard.id}:${pin.file}`;
              void runToggle(key, () => onTogglePin(activeBoard.id, pin, selected));
            }}
          />
        ) : !boards.length ? (
          <div className="ref-picker-pop__empty">
            <span>
              No mood boards yet.{' '}
              <button
                type="button"
                className="ref-picker-pop__link cr-focusable"
                onClick={() => {
                  setOpen(false);
                  navigate({ name: 'boards' });
                }}
              >
                Open Boards
              </button>
            </span>
          </div>
        ) : (
          <div className="media-picker-boards">
            {boards.map((b) => {
              const count = b.pins?.count ?? 0;
              return (
                <button
                  key={b.id}
                  type="button"
                  className="media-picker-board-row cr-focusable"
                  onClick={() => setActiveBoardId(b.id)}
                >
                  <BoardCover board={b} size="sm" surface="surface" />
                  <span className="media-picker-board-row__text">
                    <span className="media-picker-board-row__title">{b.title}</span>
                    <span className="media-picker-board-row__sub numeric">
                      {count ? pinCount(count) : 'No pins yet'}
                    </span>
                  </span>
                  <Icon name="chevronRight" size={13} />
                </button>
              );
            })}
          </div>
        )}

        {full ? (
          <Text variant="caption" tone="secondary" className="media-picker-limit">
            Attachment limit reached — click a selected image to remove it.
          </Text>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function MediaPickerTile({
  item,
  selected,
  busy,
  disabled,
  onClick,
}: {
  item: MediaItem;
  selected: boolean;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const isVideo = item.kind === 'video';
  const thumbId = useMedia((s) => (isVideo ? posterOf(item, s.items) : item.id));
  const [thumb, setThumb] = useState<{ id: string; url: string; failed?: boolean }>({ id: '', url: '' });
  useEffect(() => {
    if (!thumbId) return;
    let live = true;
    mediaThumb(thumbId).then(
      (url) => live && setThumb({ id: thumbId, url }),
      () => live && setThumb({ id: thumbId, url: '', failed: true }),
    );
    return () => {
      live = false;
    };
  }, [thumbId]);
  const src = thumbId && thumb.id === thumbId ? thumb.url : '';
  const failed = Boolean(thumbId && thumb.id === thumbId && thumb.failed);

  const title = item.prompt.trim().replace(/\s+/g, ' ') || (isVideo ? 'Generated video' : 'Generated image');
  return (
    <button
      type="button"
      className={cx('ref-picker-tile media-picker-tile cr-focusable', selected && 'is-selected')}
      aria-pressed={selected}
      aria-label={title}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="ref-picker-tile__img">
        {src ? (
          <img src={src} alt="" draggable={false} />
        ) : isVideo && !thumbId ? (
          <Icon name="play" size={16} />
        ) : failed ? (
          <Icon name="alert" size={14} />
        ) : (
          <span className="ref-thumb-placeholder" />
        )}
        {isVideo && src ? (
          <span className="attach-video-badge" aria-hidden>
            <Icon name="play" size={11} />
          </span>
        ) : null}
        {busy ? (
          <span className="media-picker-tile__busy">
            <Spinner size={12} label="Attaching" />
          </span>
        ) : selected ? (
          <span className="ref-picker-tile__check">
            <Icon name="check" size={11} />
          </span>
        ) : null}
      </span>
    </button>
  );
}

function BoardPinsPanel({
  board,
  online,
  allowVideos,
  selectedKeys,
  lockedKeys,
  busyKeys,
  full,
  onBack,
  onTogglePin,
}: {
  board: Thread;
  online: boolean;
  allowVideos: boolean;
  selectedKeys: ReadonlySet<string>;
  lockedKeys?: ReadonlySet<string>;
  busyKeys: ReadonlySet<string>;
  full: boolean;
  onBack: () => void;
  onTogglePin: (pin: Pin, currentlySelected: boolean) => void;
}) {
  const detail = useApp((s) => s.details[board.id]);
  const loadError = useApp((s) => s.loadErrors[board.id]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (detail || !online) return;
    let live = true;
    setLoading(true);
    void loadThread(board.id).finally(() => {
      if (live) setLoading(false);
    });
    return () => {
      live = false;
    };
  }, [board.id, detail, online]);

  const pins = useMemo(
    () => pinsOf(detail?.events).filter((p) => allowVideos || !p.mime.startsWith('video/')),
    [detail?.events, allowVideos],
  );

  return (
    <div className="media-picker-body">
      <div className="media-picker-board-head">
        <button type="button" className="media-picker-back cr-focusable" onClick={onBack}>
          <Icon name="chevronLeft" size={13} />
          <span>Boards</span>
        </button>
        <span className="media-picker-board-head__title">{board.title}</span>
      </div>
      {!detail && loading ? (
        <div className="ref-picker-pop__empty">
          <Spinner size={12} label="Loading" /> Loading pins…
        </div>
      ) : !detail && loadError ? (
        <div className="ref-picker-pop__empty">
          <span>
            {loadError}{' '}
            <button
              type="button"
              className="ref-picker-pop__link cr-focusable"
              onClick={() => {
                setLoading(true);
                void loadThread(board.id).finally(() => setLoading(false));
              }}
            >
              Retry
            </button>
          </span>
        </div>
      ) : !detail && !online ? (
        <div className="ref-picker-pop__empty">Offline — connect to load board pins.</div>
      ) : !pins.length ? (
        <div className="ref-picker-pop__empty">{allowVideos ? 'No pins on this board yet.' : 'No images on this board yet.'}</div>
      ) : (
        <div className="ref-picker-pop__grid media-picker-grid">
          {pins.map((pin) => {
            const key = `pin:${board.id}:${pin.file}`;
            const selected = selectedKeys.has(key);
            const locked = Boolean(lockedKeys?.has(key));
            const busy = busyKeys.has(key);
            const tileDisabled = locked || busy || (!selected && full);
            return (
              <PinPickerTile
                key={pin.file}
                boardId={board.id}
                pin={pin}
                selected={selected || locked}
                busy={busy}
                disabled={tileDisabled}
                onClick={() => onTogglePin(pin, selected)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function PinPickerTile({
  boardId,
  pin,
  selected,
  busy,
  disabled,
  onClick,
}: {
  boardId: string;
  pin: Pin;
  selected: boolean;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const key = `${boardId}:${pin.file}`;
  const [thumb, setThumb] = useState<{ key: string; url: string; failed?: boolean }>({ key: '', url: '' });
  useEffect(() => {
    let live = true;
    attachmentUrl(boardId, pin.file).then(
      (url) => live && setThumb({ key, url }),
      () => live && setThumb({ key, url: '', failed: true }),
    );
    return () => {
      live = false;
    };
  }, [boardId, pin.file, key]);
  const src = thumb.key === key ? thumb.url : '';
  const failed = thumb.key === key && Boolean(thumb.failed);

  const title = pin.name || pin.file;
  return (
    <button
      type="button"
      className={cx('ref-picker-tile media-picker-tile cr-focusable', selected && 'is-selected')}
      aria-pressed={selected}
      aria-label={title}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="ref-picker-tile__img">
        {src ? (
          pin.mime.startsWith('video/') ? (
            <video src={src} muted playsInline preload="metadata" />
          ) : (
            <img src={src} alt="" draggable={false} />
          )
        ) : failed ? (
          <Icon name="alert" size={14} />
        ) : (
          <span className="ref-thumb-placeholder" />
        )}
        {pin.mime.startsWith('video/') ? (
          <span className="attach-video-badge" aria-hidden>
            <Icon name="play" size={11} />
          </span>
        ) : null}
        {busy ? (
          <span className="media-picker-tile__busy">
            <Spinner size={12} label="Attaching" />
          </span>
        ) : selected ? (
          <span className="ref-picker-tile__check">
            <Icon name="check" size={11} />
          </span>
        ) : null}
      </span>
    </button>
  );
}
