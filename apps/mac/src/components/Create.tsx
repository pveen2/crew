// Create: make images (and videos from them) with the models the server has keys for. One grid of
// everything, newest first, with the composer floating at the bottom; an image opens in full with
// its actions written out. On a board the same composer makes images from the picked pins; they
// appear in the board's chat stream so you can review, iterate, or pin the ones you want.

import { displayBlob, blobDataUrl } from '../blob-url';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ui-sdk/react/popover';
import type { MediaImageSize, MediaItem, MediaRatio, MediaRef, MediaVideoResolution, Pin, Thread } from '@crew/protocol';
import { MEDIA_RATIOS } from '@crew/protocol';
import { Button, ChipSelect, Composer, Icon, IconButton, NavItem, Panel, PanelHeader, SegmentedControl, Spinner, Switch, Text, TextField, Tip, cx, toast } from '@crew/ui';
import { attachmentDataUrl, blobBase64, navigate, personName, pinImage, boardPinsOf, boardOf, unpin, useApp, type CreateTab } from '../store';
import {
  deleteMedia,
  deriveMedia,
  editInBoardComposer,
  editInComposer,
  generateImages,
  loadChoices,
  loadMedia,
  mediaBlob,
  mediaFile,
  mediaFull,
  mediaOf,
  mediaThumb,
  posterOf,
  saveChoices,
  saveMedia,
  useMedia,
  type ComposerChoices,
  type MediaBatch,
  type MediaFilter,
} from '../media';
import {
  ensureReferences,
  mentionedReferences,
  pickReferenceForCreate,
  stripReferenceMention,
  useReferences,
} from '../references';
import { PinButton, useLivePicks } from './Boards';
import { AttachMediaPicker } from './MediaPicker';
import {
  ModelPickerButton,
  ModelsView,
  ProductPickerButton,
  ProductsView,
  SelectedReferenceChips,
  useReferenceMentions,
} from './References';
import { addToDraft, mediaSourceKey, pinSourceKey, shrinkImage, tagFileSource } from './attachments';
import { ImageLightbox, ZoomableImageStage } from './ImageZoom';
import { age, useNow } from './common';

const FILTER_TITLES: Record<MediaFilter, string> = { all: 'All', saved: 'Saved', videos: 'Videos' };
const ratioCss = (r: MediaRatio) => r.replace(':', ' / ');
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

/** A short line for an item: its prompt, or what was done. */
export function mediaTitle(item: MediaItem): string {
  const p = item.prompt.trim().replace(/\s+/g, ' ');
  if (item.task === 'upscale') return p ? `Upscaled: ${p}` : 'Upscaled image';
  if (item.task === 'video-upscale') return `Video upscaled to ${item.resolution ?? 'HD'}`;
  if (item.kind === 'video') return p ? `Video: ${p}` : 'Video from an image';
  return p || 'Image';
}

// ---------------------------------------------------------------------------
// The page

export function CreateView({ filter = 'all', item }: { filter?: CreateTab; item?: string }) {
  if (filter === 'products') return <ProductsView />;
  if (filter === 'models') return <ModelsView />;
  return <CreateMediaView filter={filter} item={item} />;
}

function CreateMediaView({ filter = 'all', item }: { filter?: MediaFilter; item?: string }) {
  const items = useMedia((s) => s.items);
  const models = useMedia((s) => s.models);
  const page = useMedia((s) => s.pages[filter]);
  const loading = useMedia((s) => Boolean(s.loading[filter]));
  const error = useMedia((s) => s.error);
  const counts = useMedia((s) => s.counts);
  const online = useApp((s) => s.connection === 'online');
  useEffect(() => {
    if (online) void loadMedia(filter);
  }, [filter, online]);
  const list = useMemo(() => mediaOf(items, filter), [items, filter]);
  const open = item ? items[item] : undefined;

  // An item opened from a link that is not loaded yet (older than the first page): load it.
  useEffect(() => {
    if (item && !items[item] && page?.more && !loading) void loadMedia(filter, { more: true });
  }, [item, items, page, loading, filter]);

  if (item && open) return <MediaDetail item={open} list={list} filter={filter} />;

  const count = filter === 'all' ? counts.all : filter === 'saved' ? counts.saved : counts.videos;
  const off = models && !models.image.length;
  return (
    <Panel as="main" className="pane-main create" aria-label="Create">
      <PanelHeader size="lg">
        <Text variant="headingMd" as="h1" leading="tight">
          {filter === 'all' ? 'Create' : FILTER_TITLES[filter]}
        </Text>
        <span className="cr-spacer" />
        {count ? <span className="board-head__count numeric">{filter === 'all' && counts.videos ? `${count - counts.videos} images · ${counts.videos} videos` : count}</span> : null}
      </PanelHeader>
      <div className="pane-scroll create-scroll">
        {off ? (
          <div className="create-off">
            {/* Without keys nothing new can be made, but what was made stays to look at and download. */}
            <Icon name="sparkle" size={16} />
            <Text variant="bodyLg" weight="medium">
              Image generation is not set up
            </Text>
            <Text variant="bodySm" tone="secondary">
              Add GEMINI_API_KEY (Google, also for video) or OPENAI_API_KEY to the server’s .env.local, then restart Crew.
            </Text>
          </div>
        ) : null}
        {off && !list.length ? null : list.length === 0 && page ? (
          <div className="create-empty">
            <Text variant="bodySm" tone="secondary">
              {filter === 'saved' ? 'Nothing saved yet. Press ♡ on an image to keep it here.' : filter === 'videos' ? 'No videos yet. Open an image and press Make video.' : 'Describe an image below to make your first one.'}
            </Text>
          </div>
        ) : (
          <MediaGrid items={list} />
        )}
        {error ? <Text tone="critical" variant="bodySm" className="create-error">{error}</Text> : null}
        {page?.more ? <LoadMore loading={loading} onMore={() => void loadMedia(filter, { more: true })} /> : null}
      </div>
      {off ? null : (
        <div className="create-dock">
          <GenerateComposer />
        </div>
      )}
    </Panel>
  );
}

/** Loads older ones as the end of the grid comes into view, or on a click. */
function LoadMore({ loading, onMore }: { loading: boolean; onMore: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const onMoreRef = useRef(onMore);
  onMoreRef.current = onMore;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((e) => e[0]?.isIntersecting && onMoreRef.current(), { rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    <div ref={ref} className="create-more">
      <Button size="slim" variant="tertiary" disabled={loading} onClick={onMore}>
        {loading ? 'Loading…' : 'Show older'}
      </Button>
    </div>
  );
}

/**
 * A masonry grid that fills row by row: each tile goes to the shortest column (the ratios are
 * known), so the newest are at the top.
 */
function MediaGrid({ items, tile }: { items: MediaItem[]; tile?: (i: MediaItem) => ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [cols, setCols] = useState(4);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => setCols(Math.max(2, Math.min(6, Math.floor((el.clientWidth + 12) / 182))));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const columns = useMemo(() => {
    const out: MediaItem[][] = Array.from({ length: cols }, () => []);
    const heights = new Array<number>(cols).fill(0);
    for (const i of items) {
      const [w, h] = i.aspectRatio.split(':').map(Number) as [number, number];
      const c = heights.indexOf(Math.min(...heights));
      out[c]!.push(i);
      heights[c]! += h / w + 0.06;
    }
    return out;
  }, [items, cols]);
  return (
    <div ref={ref} className="create-grid" style={{ '--create-cols': cols } as CSSProperties}>
      {columns.map((col, c) => (
        <div key={c} className="create-grid__col">
          {col.map((i) => (tile ? <div key={i.id}>{tile(i)}</div> : <MediaTile key={i.id} item={i} />))}
        </div>
      ))}
    </div>
  );
}

/** A preview from the cache (or made now). For a video: its source image. */
function useThumb(id: string | undefined): string {
  const [src, setSrc] = useState<{ id: string; url: string }>({ id: '', url: '' });
  useEffect(() => {
    if (!id) return;
    return displayBlob(mediaThumb(id), (url) => setSrc({ id, url }));
  }, [id]);
  return id && src.id === id ? src.url : '';
}

function useFull(id: string | undefined): string {
  const [src, setSrc] = useState<{ id: string; url: string }>({ id: '', url: '' });
  useEffect(() => {
    if (!id) return;
    return displayBlob(mediaFull(id), (url) => setSrc({ id, url }));
  }, [id]);
  return id && src.id === id ? src.url : '';
}

function MediaTile({ item, onOpen }: { item: MediaItem; onOpen?: () => void }) {
  const ready = item.status === 'ready';
  const video = item.kind === 'video';
  // A video's tile shows the image it was made from; the video plays when it is opened.
  const poster = useMedia((s) => posterOf(item, s.items));
  const thumb = useThumb(ready ? poster : undefined);
  const open = onOpen ?? (() => navigate({ name: 'create', filter: currentFilter(), item: item.id }));
  return (
    <div className={cx('create-tile', `create-tile--${item.status}`)} style={{ aspectRatio: ratioCss(item.aspectRatio) }}>
      {item.status === 'pending' ? (
        <span className="create-tile__making">
          <Spinner size={12} label="Making" />
          {video ? 'Making video, about a minute…' : 'Making…'}
          <Button size="slim" variant="plain" className="create-tile__cancel" onClick={() => void deleteMedia(item.id).catch((err: Error) => toast.error({ title: 'Could not cancel it', description: err.message }))}>
            Cancel
          </Button>
        </span>
      ) : item.status === 'failed' ? (
        <span className="create-tile__failed">
          <Icon name="alert" size={14} />
          <span>{item.error ?? 'This one failed.'}</span>
          <Button size="slim" variant="plain" onClick={() => void deleteMedia(item.id).catch((err: Error) => toast.error({ title: 'Could not remove it', description: err.message }))}>
            Remove
          </Button>
        </span>
      ) : (
        <button type="button" className="create-tile__open cr-focusable" aria-label={`Open ${mediaTitle(item)}`} onClick={open}>
          {thumb ? <img src={thumb} alt="" draggable={false} /> : <span className="create-tile__loading" />}
          {video ? (
            <span className="create-tile__badge">
              <Icon name="play" size={11} />
              {item.durationSeconds ? `${item.durationSeconds}s` : 'Video'}
            </span>
          ) : null}
        </button>
      )}
      {ready ? (
        <>
          <SaveButton item={item} />
          <PinButton className="create-tile__pin" suggest={mediaTitle(item).slice(0, 40)} what={async () => pinWhat(item)} />
        </>
      ) : null}
    </div>
  );
}

const pinWhat = (item: MediaItem) => ({ media: item.id, source: { mediaId: item.id, ...(item.prompt ? { prompt: item.prompt.slice(0, 200) } : {}) } });

function currentFilter(): MediaFilter | undefined {
  const m = /^#create\/(saved|videos)/.exec(location.hash);
  return (m?.[1] as MediaFilter | undefined) ?? undefined;
}

function SaveButton({ item }: { item: MediaItem }) {
  const toggle = () => void saveMedia(item.id, !item.saved).catch((err: Error) => toast.error({ title: 'Could not save it', description: err.message }));
  return (
    <Tip content={item.saved ? 'Saved: press to unsave' : 'Save'}>
      <button type="button" className={cx('create-save cr-focusable', item.saved && 'is-saved')} aria-pressed={item.saved} aria-label={item.saved ? 'Unsave' : 'Save'} onClick={toggle}>
        <Icon name="heart" size={13} />
      </button>
    </Tip>
  );
}

// ---------------------------------------------------------------------------
// The sidebar beside Create

export function CreateSidebar({ onSelect }: { onSelect?: () => void }) {
  const view = useApp((s) => s.view);
  const counts = useMedia((s) => s.counts);
  const items = useMedia((s) => s.items);
  const productCount = useReferences((s) => s.products.length);
  const modelCount = useReferences((s) => s.models.length);
  const online = useApp((s) => s.connection === 'online');
  useEffect(() => {
    if (online) {
      void loadMedia('all');
      void ensureReferences();
    }
  }, [online]);
  const filter = view.name === 'create' ? (view.filter ?? 'all') : null;
  const pick = (f: CreateTab) => {
    onSelect?.();
    navigate({ name: 'create', ...(f === 'all' ? {} : { filter: f }) });
  };
  // What is being made: one row per request.
  const making = useMemo(() => {
    const jobs = new Map<string, MediaItem[]>();
    for (const i of Object.values(items)) if (i.status === 'pending') jobs.set(i.jobId, [...(jobs.get(i.jobId) ?? []), i]);
    return [...jobs.values()].sort((a, b) => b[0]!.createdAt - a[0]!.createdAt);
  }, [items]);
  const count = (n: number) => (n ? <span className="sidebar-nav-count numeric">{n}</span> : null);
  return (
    <>
      <section className="sidebar-group" aria-label="What Create shows">
        <NavItem icon="gallery" label="All" selected={filter === 'all'} suffix={count(counts.all)} onClick={() => pick('all')} />
        <NavItem icon="heart" label="Saved" selected={filter === 'saved'} suffix={count(counts.saved)} onClick={() => pick('saved')} />
        <NavItem icon="play" label="Videos" selected={filter === 'videos'} suffix={count(counts.videos)} onClick={() => pick('videos')} />
      </section>
      <div className="sidebar-section">
        <span>References</span>
      </div>
      <section className="sidebar-group" aria-label="References">
        <NavItem icon="bag" label="Products" selected={filter === 'products'} suffix={count(productCount)} onClick={() => pick('products')} />
        <NavItem icon="user" label="Models" selected={filter === 'models'} suffix={count(modelCount)} onClick={() => pick('models')} />
      </section>
      {making.length ? (
        <>
          <div className="sidebar-section">
            <span>Making now</span>
          </div>
          <section className="sidebar-group" aria-label="Making now">
            {making.map((job) => (
              <button
                key={job[0]!.jobId}
                type="button"
                className="create-making-row cr-focusable"
                onClick={() => {
                  onSelect?.();
                  navigate({ name: 'create' });
                }}
              >
                <Spinner size={11} label="Making" />
                <span className="create-making-row__text">{mediaTitle(job[0]!)}</span>
                {job.length > 1 ? <span className="sidebar-nav-count numeric">{job.length}</span> : null}
              </button>
            ))}
          </section>
        </>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// The composer: here at the bottom of Create, and in a board's chat (Generate)

interface ComposerRef {
  key: string;
  ref: MediaRef;
  /** Preview. */
  url: string;
  name: string;
  /** A blob: URL this composer made (revoked when it goes). */
  own?: boolean;
}

let refKeys = 0;

export function GenerateComposer({
  board,
  thread,
  ensureThread,
  autoFocus,
  onGenerated,
}: {
  /** On a board: its id (picked pins go along, results are ready to pin to it). */
  board?: string;
  /** The board's thread the results show in. */
  thread?: string;
  /** No thread beside the board yet: makes one (named by the prompt) and gives its id. */
  ensureThread?: (prompt: string) => Promise<string>;
  autoFocus?: boolean;
  onGenerated?: () => void;
}) {
  const models = useMedia((s) => s.models);
  const editing = useMedia((s) => (board ? s.boardEditing[board] ?? null : s.editing));
  const online = useApp((s) => s.connection === 'online');
  const allProducts = useReferences((s) => s.products);
  const allModels = useReferences((s) => s.models);
  const modelsLoaded = useReferences((s) => s.modelsLoaded);
  const pendingPick = useReferences((s) => s.pendingPick);
  const refMentions = useReferenceMentions();
  const [text, setText] = useState('');
  const [choices, setChoices] = useState<ComposerChoices>(() => loadChoices(models));
  const [source, setSource] = useState<ComposerRef | null>(null);
  const [refs, setRefs] = useState<ComposerRef[]>([]);
  const [pickedProductIds, setPickedProductIds] = useState<string[]>([]);
  const [pickedModelIds, setPickedModelIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  // On a board, the picked image pins go along as references (image models cannot take videos).
  const picks = useLivePicks(board ?? '');
  const boardPins = useApp((s) => boardPinsOf(s, board));
  const boardRefs = useMemo(() => {
    if (!board || !picks.length) return [];
    const byFile = new Map(boardPins.map((p) => [p.file, p]));
    return picks.filter((f) => !byFile.get(f)?.mime.startsWith('video/'));
  }, [board, picks, boardPins]);

  // Combine manually picked products/models with any @handle / @slug tagged directly in the prompt.
  const tagged = useMemo(() => mentionedReferences(text, allProducts, allModels), [text, allProducts, allModels]);
  const selectedProductIds = useMemo(
    () => [...new Set([...pickedProductIds, ...tagged.productIds])].filter((id) => allProducts.some((p) => p.id === id)),
    [pickedProductIds, tagged.productIds, allProducts],
  );
  const selectedModelIds = useMemo(
    () => [...new Set([...pickedModelIds, ...tagged.modelIds])].filter((id) => allModels.some((m) => m.id === id)),
    [pickedModelIds, tagged.modelIds, allModels],
  );
  const selectedProducts = useMemo(
    () => selectedProductIds.map((id) => allProducts.find((p) => p.id === id)).filter((p): p is NonNullable<typeof p> => Boolean(p)),
    [selectedProductIds, allProducts],
  );
  const selectedModels = useMemo(
    () => selectedModelIds.map((id) => allModels.find((m) => m.id === id)).filter((m): m is NonNullable<typeof m> => Boolean(m)),
    [selectedModelIds, allModels],
  );

  // If a teammate deletes a model the user had picked, warn explicitly instead of silently dropping it.
  useEffect(() => {
    if (!modelsLoaded || !pickedModelIds.length) return;
    const valid = pickedModelIds.filter((id) => allModels.some((m) => m.id === id));
    if (valid.length < pickedModelIds.length) {
      setPickedModelIds(valid);
      setError('A selected model was deleted. Pick another model or review your prompt before generating.');
    }
  }, [modelsLoaded, allModels, pickedModelIds]);

  // "Use in Create" from the Products or Models page pre-selects that reference.
  useEffect(() => {
    if (!pendingPick || board) return;
    pickReferenceForCreate(null);
    if (pendingPick.kind === 'product') {
      setPickedProductIds((ids) => (ids.includes(pendingPick.id) ? ids : [...ids, pendingPick.id]));
    } else {
      setPickedModelIds((ids) => (ids.includes(pendingPick.id) ? ids : [...ids, pendingPick.id]));
    }
    requestAnimationFrame(() => area.current?.focus());
  }, [pendingPick, board]);

  const toggleProduct = (product: { id: string; handle: string }) => {
    if (selectedProductIds.includes(product.id)) {
      setPickedProductIds((ids) => ids.filter((id) => id !== product.id));
      if (tagged.productIds.includes(product.id)) setText((t) => stripReferenceMention(t, product.handle));
    } else {
      setPickedProductIds((ids) => [...ids, product.id]);
    }
  };
  const toggleModel = (model: { id: string; slug: string }) => {
    if (selectedModelIds.includes(model.id)) {
      setPickedModelIds((ids) => ids.filter((id) => id !== model.id));
      if (tagged.modelIds.includes(model.id)) setText((t) => stripReferenceMention(t, model.slug));
    } else {
      setPickedModelIds((ids) => [...ids, model.id]);
    }
  };

  useEffect(() => {
    if (!models) void loadMedia('all');
  }, [models]);
  // The models arrived (or changed): a kept choice the server no longer offers falls back.
  useEffect(() => {
    if (models && !models.image.some((m) => m.id === choices.model)) setChoices((c) => ({ ...c, model: models.defaultImage ?? '' }));
  }, [models]); // eslint-disable-line react-hooks/exhaustive-deps
  const choose = (patch: Partial<ComposerChoices>) =>
    setChoices((c) => {
      const next = { ...c, ...patch };
      saveChoices(next);
      return next;
    });

  // Change… in Create's detail view, or Edit on a board generation: this image becomes the one to edit.
  useEffect(() => {
    if (!editing) return;
    let live = true;
    void mediaThumb(editing.id).then(blobDataUrl).then((url) => {
      if (!live) return;
      // Taken only once it is in the composer (an effect that ran twice must not lose it).
      if (board) editInBoardComposer(board, null);
      else editInComposer(null);
      setSource((prev) => {
        drop(prev);
        return { key: `r${++refKeys}`, ref: { media: editing.id }, url, name: mediaTitle(editing) };
      });
      choose({ aspectRatio: editing.aspectRatio });
      requestAnimationFrame(() => area.current?.focus());
    });
    return () => {
      live = false;
    };
  }, [editing, board]); // eslint-disable-line react-hooks/exhaustive-deps

  // Previews made here go when they are removed, or when the composer goes.
  const ownUrls = useRef(new Set<string>());
  useEffect(() => () => ownUrls.current.forEach((u) => URL.revokeObjectURL(u)), []);
  const drop = (r: ComposerRef | null) => {
    if (r?.own) {
      URL.revokeObjectURL(r.url);
      ownUrls.current.delete(r.url);
    }
  };

  const total = refs.length + (source ? 1 : 0) + boardRefs.length + selectedModels.length + selectedProducts.length;
  const fixedCount = (source ? 1 : 0) + boardRefs.length + selectedModels.length + selectedProducts.length;

  const selectedRefKeys = useMemo(() => {
    const set = new Set<string>();
    for (const r of refs) {
      if ('media' in r.ref) set.add(mediaSourceKey(r.ref.media));
      else if ('board' in r.ref) set.add(pinSourceKey(r.ref.board, r.ref.file));
    }
    return set;
  }, [refs]);

  const lockedRefKeys = useMemo(() => {
    const set = new Set<string>();
    if (source && 'media' in source.ref) set.add(mediaSourceKey(source.ref.media));
    if (board) {
      for (const file of boardRefs) set.add(pinSourceKey(board, file));
    }
    return set;
  }, [source, board, boardRefs]);

  const toggleMediaRef = async (item: MediaItem, selected: boolean) => {
    setError('');
    if (selected) {
      setRefs((list) => list.filter((r) => !('media' in r.ref && r.ref.media === item.id)));
      return;
    }
    if (total >= 10) {
      setError('Use at most 10 images to work from.');
      return;
    }
    const url = await mediaThumb(item.id).then(blobDataUrl);
    setRefs((list) => {
      if (list.some((r) => 'media' in r.ref && r.ref.media === item.id)) return list;
      if (list.length + fixedCount >= 10) return list;
      return [...list, { key: `r${++refKeys}`, ref: { media: item.id }, url, name: mediaTitle(item) }];
    });
  };

  const togglePinRef = async (boardId: string, pin: Pin, selected: boolean) => {
    setError('');
    if (selected) {
      setRefs((list) => list.filter((r) => !('board' in r.ref && r.ref.board === boardId && r.ref.file === pin.file)));
      return;
    }
    if (total >= 10) {
      setError('Use at most 10 images to work from.');
      return;
    }
    const url = await attachmentDataUrl(boardId, pin.file);
    setRefs((list) => {
      if (list.some((r) => 'board' in r.ref && r.ref.board === boardId && r.ref.file === pin.file)) return list;
      if (list.length + fixedCount >= 10) return list;
      return [...list, { key: `r${++refKeys}`, ref: { board: boardId, file: pin.file }, url, name: pin.name || pin.file }];
    });
  };

  const addFiles = async (files: File[]) => {
    setError('');
    const images = files.filter((f) => IMAGE_TYPES.includes(f.type));
    if (images.length < files.length) setError('Only PNG, JPEG and WebP images can be used here.');
    const room = Math.max(0, 10 - total);
    if (images.length > room) setError('Use at most 10 images to work from.');
    const added: ComposerRef[] = [];
    for (const f of images.slice(0, room)) {
      const small = await shrinkImage(f);
      const url = URL.createObjectURL(small);
      ownUrls.current.add(url);
      added.push({ key: `r${++refKeys}`, ref: { upload: { name: small.name, mime: small.type, data: await blobBase64(small) } }, url, name: f.name, own: true });
    }
    setRefs((r) => [...r, ...added]);
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files];
    if (!files.length) return;
    e.preventDefault();
    void addFiles(files);
  };
  const dropProps = {
    onDragOver: (e: DragEvent) => {
      if ([...e.dataTransfer.items].some((i) => i.kind === 'file')) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    onDrop: (e: DragEvent) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      e.stopPropagation();
      void addFiles([...e.dataTransfer.files]);
    },
  };

  const submit = async () => {
    const prompt = text.trim();
    if (!prompt || busy || !choices.model) return;
    setBusy(true);
    setError('');
    try {
      const threadId = board ? (thread ?? (await ensureThread?.(prompt))) : undefined;
      await generateImages({
        prompt,
        model: choices.model,
        aspectRatio: choices.aspectRatio,
        imageSize: choices.imageSize,
        count: choices.count,
        ...(source ? { source: source.ref } : {}),
        references: [...refs.map((r) => r.ref), ...boardRefs.map((file) => ({ board: board!, file }))],
        ...(selectedModelIds.length ? { modelIds: selectedModelIds } : {}),
        ...(selectedProductIds.length ? { productIds: selectedProductIds } : {}),
        ...(board ? { board } : {}),
        ...(threadId ? { thread: threadId } : {}),
      });
      setText('');
      if (board) onGenerated?.();
      else navigate({ name: 'create' });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const modelOptions = (models?.image ?? []).map((m) => ({ value: m.id, label: m.label, group: m.provider === 'openai' ? 'OpenAI' : 'Google' }));
  const disabled = !online || !models?.image.length;
  const hasTray = Boolean(source || refs.length || selectedModels.length || selectedProducts.length);
  return (
    <div className="create-composer" {...dropProps}>
      {hasTray ? (
        <div className="attach-tray create-refs" role="group" aria-label="Images to work from">
          {source ? (
            <span className="attach-thumb create-ref create-ref--source" title={source.name}>
              <img src={source.url} alt="" />
              <span className="create-ref__label">Editing</span>
              <IconButton
                icon="close"
                iconSize={12}
                label="Stop editing this image"
                className="attach-remove"
                onClick={() => {
                  drop(source);
                  setSource(null);
                }}
              />
            </span>
          ) : null}
          <SelectedReferenceChips
            models={selectedModels}
            products={selectedProducts}
            onRemoveModel={toggleModel}
            onRemoveProduct={toggleProduct}
          />
          {refs.map((r) => (
            <span key={r.key} className="attach-thumb create-ref" title={r.name}>
              <img src={r.url} alt="" />
              <IconButton
                icon="close"
                iconSize={12}
                label={`Leave out ${r.name}`}
                className="attach-remove"
                onClick={() => {
                  drop(r);
                  setRefs((list) => list.filter((x) => x.key !== r.key));
                }}
              />
            </span>
          ))}
        </div>
      ) : null}
      {error ? (
        <Text tone="critical" variant="bodySm" className="create-composer__error">
          {error}
        </Text>
      ) : null}
      <Composer
        ref={area}
        size="tall"
        autoFocus={autoFocus}
        label="Describe the image"
        value={text}
        onChange={setText}
        onSubmit={() => void submit()}
        onPaste={onPaste}
        mentions={refMentions.length ? refMentions : undefined}
        disabled={disabled}
        placeholder={
          source
            ? 'What should change in this image?'
            : board && boardRefs.length
              ? 'Describe the image to make from the picked pins, or @ a product or model…'
              : 'Describe the image, camera feel and background, or @ a product or model…'
        }
        leading={
          <>
            <input
              ref={input}
              type="file"
              accept={IMAGE_TYPES.join(',')}
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files) void addFiles([...e.target.files]);
                e.target.value = '';
              }}
            />
            <AttachMediaPicker
              side="top"
              disabled={disabled}
              uploadLabel="Upload from computer…"
              uploadHint="PNG, JPG, WebP"
              selectedKeys={selectedRefKeys}
              lockedKeys={lockedRefKeys}
              full={total >= 10}
              onUploadClick={() => input.current?.click()}
              onToggleMedia={toggleMediaRef}
              onTogglePin={togglePinRef}
              trigger={
                <IconButton
                  icon="plus"
                  label="Add images to work from"
                  title="Add from computer, Create, or Boards (or paste / drop images)"
                  disabled={disabled}
                />
              }
            />
            <ProductPickerButton selectedIds={selectedProductIds} onToggle={toggleProduct} disabled={disabled} />
            <ModelPickerButton selectedIds={selectedModelIds} onToggle={toggleModel} disabled={disabled} />
          </>
        }
        trailing={
          <span className="create-settings">
            {modelOptions.length > 1 ? (
              <ChipSelect label="Model" value={choices.model} options={modelOptions} onChange={(model) => choose({ model })} disabled={disabled} />
            ) : null}
            <OutputChip choices={choices} onChange={choose} disabled={disabled} />
            <Button variant="primary" size="slim" icon="sparkle" disabled={disabled || busy || !text.trim()} onClick={() => void submit()}>
              {busy ? 'Starting…' : `Generate ${choices.count}`}
            </Button>
          </span>
        }
      />
    </div>
  );
}

/** Shape, how many and size in one chip ("9:16 · 2× · 2K"): one popover instead of three menus. */
function OutputChip({ choices, onChange, disabled }: { choices: ComposerChoices; onChange: (patch: Partial<ComposerChoices>) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button type="button" className={cx('cr-chip-select cr-focusable', disabled && 'cr-chip-select--disabled')} disabled={disabled} aria-label="Shape, how many and size">
            <span className="numeric">
              {choices.aspectRatio} · {choices.count}× · {choices.imageSize}
            </span>
            <Icon name="chevronDown" size={12} />
          </button>
        }
      />
      <PopoverContent side="top" align="end" sideOffset={8} collisionPadding={12} container={document.querySelector('.cr-root') ?? document.body} className="cr-pop create-output-pop">
        <PopoverTitle className="cr-visually-hidden">Shape, how many and size</PopoverTitle>
        <div className="create-output-pop__row">
          <span className="create-side-label">Shape</span>
          <SegmentedControl<MediaRatio> label="Shape" value={choices.aspectRatio} onValueChange={(aspectRatio) => onChange({ aspectRatio })} items={MEDIA_RATIOS.map((r) => ({ value: r, label: r }))} />
        </div>
        <div className="create-output-pop__row">
          <span className="create-side-label">How many</span>
          <SegmentedControl<'1' | '2' | '3' | '4'>
            label="How many"
            value={String(choices.count) as '1' | '2' | '3' | '4'}
            onValueChange={(n) => onChange({ count: Number(n) })}
            items={(['1', '2', '3', '4'] as const).map((n) => ({ value: n, label: n }))}
          />
        </div>
        <div className="create-output-pop__row">
          <span className="create-side-label">Size</span>
          <SegmentedControl<MediaImageSize>
            label="Size"
            value={choices.imageSize}
            onValueChange={(imageSize) => onChange({ imageSize })}
            items={[
              { value: '1K', label: '1K' },
              { value: '2K', label: '2K' },
              { value: '4K', label: '4K' },
            ]}
          />
          {choices.imageSize === '4K' ? (
            <Text variant="caption" tone="secondary">
              4K takes longer to make.
            </Text>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// One image or video, in full

function MediaDetail({ item, list, filter }: { item: MediaItem; list: MediaItem[]; filter: MediaFilter }) {
  const items = useMedia((s) => s.items);
  const models = useMedia((s) => s.models);
  const people = useApp((s) => s.people);
  const me = useApp((s) => s.me);
  const board = useApp((s) => boardOf(s, item.boardId));
  const now = useNow(60_000);
  const video = item.kind === 'video';
  const full = useFull(item.status === 'ready' ? item.id : undefined);
  const [making, setMaking] = useState<'video' | 'change' | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const expandBtn = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState('');
  const back = () => navigate({ name: 'create', ...(filter === 'all' ? {} : { filter }) });
  const go = (to: MediaItem | undefined) => to && navigate({ name: 'create', ...(filter === 'all' ? {} : { filter }), item: to.id });
  const ready = useMemo(() => list.filter((i) => i.status === 'ready'), [list]);
  const at = ready.findIndex((i) => i.id === item.id);
  const closeFullscreen = () => {
    setFullscreen(false);
    requestAnimationFrame(() => expandBtn.current?.focus());
  };

  // Close fullscreen if stepping onto a video or non-ready item.
  useEffect(() => {
    if (fullscreen && (video || item.status !== 'ready')) setFullscreen(false);
  }, [fullscreen, video, item.status]);

  // ← and → step through the grid, Esc goes back to it.
  const navRef = useRef({ ready, at, filter });
  navRef.current = { ready, at, filter };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || (e.target as HTMLElement | null)?.closest?.('input, textarea, [contenteditable], [role="dialog"], [role="menu"], [role="listbox"]')) return;
      const cur = navRef.current;
      const step = (to: MediaItem | undefined) => to && navigate({ name: 'create', ...(cur.filter === 'all' ? {} : { filter: cur.filter }), item: to.id });
      if (e.key === 'ArrowLeft') step(cur.ready[cur.at - 1]);
      else if (e.key === 'ArrowRight') step(cur.ready[cur.at + 1]);
      else if (e.key === 'Escape') navigate({ name: 'create', ...(cur.filter === 'all' ? {} : { filter: cur.filter }) });
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Its versions: what it was made from, what was made with it, and those made alongside it.
  const versions = useMemo(() => {
    const all = Object.values(items).filter((i) => i.status !== 'failed');
    const root = item.sourceId ? items[item.sourceId] : undefined;
    const set = new Map<string, MediaItem>();
    if (root) set.set(root.id, root);
    for (const i of all) if (i.jobId === item.jobId || i.sourceId === item.id || (item.sourceId && i.sourceId === item.sourceId)) set.set(i.id, i);
    set.set(item.id, item);
    return [...set.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }, [items, item]);

  const run = async (label: string, f: () => Promise<unknown>, done?: string) => {
    setBusy(label);
    try {
      await f();
      if (done) toast({ title: done });
    } catch (err) {
      toast.error({ title: `Could not ${label.toLowerCase()}`, description: (err as Error).message });
    } finally {
      setBusy('');
    }
  };
  const derived = (title: string) => (made: MediaItem[]) => {
    toast({ title, action: { label: 'Show', onAction: () => navigate({ name: 'create' }) } });
    return made;
  };

  const download = () =>
    run('Download', async () => {
      const blob = await mediaBlob(item.id);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${mediaTitle(item).slice(0, 60).replace(/[^\w -]+/g, '').trim() || 'image'}.${item.mime?.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    });
  const copy = () =>
    run(
      'Copy',
      async () => {
        const blob = await mediaBlob(item.id);
        // The clipboard takes PNG: anything else is drawn into one first.
        const png =
          blob.type === 'image/png'
            ? blob
            : await (async () => {
                const bmp = await createImageBitmap(blob);
                const c = new OffscreenCanvas(bmp.width, bmp.height);
                c.getContext('2d')!.drawImage(bmp, 0, 0);
                bmp.close();
                return c.convertToBlob({ type: 'image/png' });
              })();
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      },
      'Image copied',
    );
  const remove = () =>
    run('Delete', async () => {
      const next = ready[at + 1] ?? ready[at - 1];
      await deleteMedia(item.id);
      if (next) go(next);
      else back();
    });
  const startThread = () =>
    run('Start thread', async () => {
      const file = tagFileSource(await mediaFile(item), mediaSourceKey(item.id));
      const left = await addToDraft('new:', [file]);
      if (left) toast({ title: `Could not attach ${video ? 'video' : 'image'}`, description: left });
      navigate({ name: 'new' });
    });

  const by = item.by && me ? (item.by === me.toLowerCase() ? 'You' : personName(item.by, people)) : null;
  const modelLabel = models?.image.find((m) => m.id === item.model)?.label ?? (video ? 'Gemini Omni' : item.model);
  return (
    <Panel as="main" className="pane-main create create--detail" aria-label={mediaTitle(item)}>
      <PanelHeader size="lg">
        {/* Back as in a thread: a chevron, then where it goes back to and this image's name. */}
        <div className="create-crumbs">
          <IconButton icon="chevronLeft" label={`Back to ${FILTER_TITLES[filter]}`} shortcut="escape" onClick={back} />
          <button type="button" className="create-crumbs__parent cr-focusable" onClick={back}>
            {FILTER_TITLES[filter]}
          </button>
          <span className="create-crumbs__sep" aria-hidden>
            /
          </span>
          <Text variant="headingMd" as="h1" leading="tight" truncate>
            {mediaTitle(item)}
          </Text>
        </div>
        <span className="cr-spacer" />
        <div className="create-step" role="group" aria-label="Step through">
          <IconButton icon="chevronLeft" label="Previous" disabled={at <= 0} onClick={() => go(ready[at - 1])} />
          {at >= 0 ? (
            <span className="create-step__count numeric">
              {at + 1} of {ready.length}
            </span>
          ) : null}
          <IconButton icon="chevronRight" label="Next" disabled={at < 0 || at >= ready.length - 1} onClick={() => go(ready[at + 1])} />
        </div>
      </PanelHeader>
      <div className="create-detail">
        {item.status === 'ready' && !video && full ? (
          <ZoomableImageStage
            src={full}
            alt={mediaTitle(item)}
            resetKey={item.id}
            aspectRatio={ratioCss(item.aspectRatio)}
            className="create-detail__stage"
            keyboard={!fullscreen}
            onExpand={() => setFullscreen(true)}
            expandRef={expandBtn}
          />
        ) : (
          <div className="create-detail__stage">
            {item.status === 'pending' ? (
              <span className="create-tile__making">
                <Spinner size={14} label="Making" />
                {video ? 'Making video, about a minute…' : 'Making…'}
              </span>
            ) : item.status === 'failed' ? (
              <span className="create-tile__failed">
                <Icon name="alert" size={14} />
                {item.error}
              </span>
            ) : !full ? (
              <Spinner size={14} label="Loading" />
            ) : (
              <video key={full} src={full} controls autoPlay loop playsInline style={{ aspectRatio: ratioCss(item.aspectRatio) }} />
            )}
          </div>
        )}
        {fullscreen && !video ? (
          <ImageLightbox
            src={full || undefined}
            alt={mediaTitle(item)}
            resetKey={item.id}
            onClose={closeFullscreen}
            onPrev={at > 0 ? () => go(ready[at - 1]) : undefined}
            onNext={at >= 0 && at < ready.length - 1 ? () => go(ready[at + 1]) : undefined}
          />
        ) : null}
        <aside className="create-detail__side">
          {item.status === 'ready' ? (
            <div className="create-detail__primary">
              <PinButton className="create-pin" showTarget suggest={mediaTitle(item).slice(0, 40)} what={async () => pinWhat(item)} />
              <SaveButton item={item} />
            </div>
          ) : null}
          {item.status === 'ready' ? (
            <section className="create-actions" aria-labelledby="create-make-label">
              <span id="create-make-label" className="create-side-label">
                Make
              </span>
              {video ? (
                <>
                  <Action icon="compose" label="Start thread" busy={busy === 'Start thread'} onClick={() => void startThread()} />
                  <Action icon="edit" label="Change…" pressed={making === 'change'} onClick={() => setMaking(making === 'change' ? null : 'change')} />
                  {making === 'change' ? <ChangeVideo item={item} onDone={() => setMaking(null)} /> : null}
                  {item.resolution !== '4k' ? (
                    <>
                      {item.resolution !== '1080p' ? (
                        <Action
                          icon="expand"
                          label="Upscale to 1080p"
                          busy={busy === 'Upscale'}
                          onClick={() => void run('Upscale', () => deriveMedia(item.id, { task: 'video-upscale', resolution: '1080p' }).then(derived('Upscaling to 1080p…')))}
                        />
                      ) : null}
                      <Action
                        icon="expand"
                        label="Upscale to 4K"
                        busy={busy === 'Upscale 4K'}
                        onClick={() => void run('Upscale 4K', () => deriveMedia(item.id, { task: 'video-upscale', resolution: '4k' }).then(derived('Upscaling to 4K…')))}
                      />
                    </>
                  ) : null}
                </>
              ) : (
                <>
                  <Action icon="compose" label="Start thread" busy={busy === 'Start thread'} onClick={() => void startThread()} />
                  <Action
                    icon="edit"
                    label="Change…"
                    onClick={() => {
                      editInComposer(item);
                      back();
                    }}
                  />
                  <Action
                    icon="gallery"
                    label="4 variations"
                    busy={busy === 'Make variations'}
                    onClick={() => void run('Make variations', () => deriveMedia(item.id, { task: 'variations' }).then(derived('Making 4 variations…')))}
                  />
                  {item.imageSize !== '4K' ? (
                    <Action
                      icon="expand"
                      label="Upscale to 4K"
                      busy={busy === 'Upscale'}
                      onClick={() => void run('Upscale', () => deriveMedia(item.id, { task: 'upscale' }).then(derived('Upscaling to 4K…')))}
                    />
                  ) : null}
                  {models?.video ? <Action icon="play" label="Video…" pressed={making === 'video'} onClick={() => setMaking(making === 'video' ? null : 'video')} /> : null}
                  {making === 'video' ? <MakeVideo item={item} onDone={() => setMaking(null)} /> : null}
                </>
              )}
            </section>
          ) : (
            <div className="create-actions">
              <Action icon="trash" label={item.status === 'pending' ? 'Cancel' : 'Remove'} tone="critical" onClick={() => void remove()} />
            </div>
          )}
          {item.prompt ? <p className="create-prompt">{item.prompt}</p> : null}
          <dl className="create-meta">
            <dt>Model</dt>
            <dd>{modelLabel}</dd>
            <dt>Shape</dt>
            <dd>
              {item.aspectRatio}
              {video ? ` · ${item.durationSeconds ?? 6}s · ${item.resolution ?? '720p'}${item.sound ? ' · sound' : ''}` : item.imageSize ? ` · ${item.imageSize}` : ''}
            </dd>
            {item.products?.length ? (
              <>
                <dt>Products</dt>
                <dd>{item.products.join(', ')}</dd>
              </>
            ) : null}
            {item.models?.length ? (
              <>
                <dt>Models</dt>
                <dd>{item.models.join(', ')}</dd>
              </>
            ) : null}
            {item.references ? (
              <>
                <dt>From</dt>
                <dd>
                  {item.references} reference image{item.references === 1 ? '' : 's'}
                </dd>
              </>
            ) : null}
            {board ? (
              <>
                <dt>Board</dt>
                <dd>
                  <button type="button" className="create-link cr-focusable" onClick={() => navigate({ name: 'board', boardId: board.id })}>
                    {board.title}
                  </button>
                </dd>
              </>
            ) : null}
            <dt>Made</dt>
            <dd>
              {age(item.createdAt, now)}
              {by ? ` by ${by}` : ''}
            </dd>
          </dl>
          {versions.length > 1 ? (
            <div className="create-versions">
              <span className="create-side-label">Versions · {versions.length}</span>
              <div className="create-versions__row">
                {versions.map((v) => (
                  <VersionThumb key={v.id} item={v} current={v.id === item.id} onOpen={() => go(v)} />
                ))}
              </div>
            </div>
          ) : null}
          {item.status === 'ready' ? (
            // What is done with the file itself, apart from making more: at the foot, Delete on its own.
            <div className="create-detail__utils">
              {!video ? <IconButton icon="copy" label="Copy image" disabled={busy === 'Copy'} onClick={() => void copy()} /> : null}
              <IconButton icon="download" label="Download" disabled={busy === 'Download'} onClick={() => void download()} />
              <span className="cr-spacer" />
              <IconButton icon="trash" label={video ? 'Delete video' : 'Delete image'} className="create-delete" disabled={busy === 'Delete'} onClick={() => void remove()} />
            </div>
          ) : null}
        </aside>
      </div>
    </Panel>
  );
}

function VersionThumb({ item, current, onOpen }: { item: MediaItem; current: boolean; onOpen: () => void }) {
  const poster = useMedia((s) => posterOf(item, s.items));
  const thumb = useThumb(item.status === 'ready' ? poster : undefined);
  // The filmstrip scrolls sideways: the one open is brought into it.
  const self = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const el = self.current;
    const strip = el?.parentElement;
    if (!current || !el || !strip) return;
    // Sideways only: scrollIntoView would also move the side panel up or down.
    const left = el.getBoundingClientRect().left - strip.getBoundingClientRect().left + strip.scrollLeft;
    if (left < strip.scrollLeft || left + el.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = left - (strip.clientWidth - el.offsetWidth) / 2;
  }, [current]);
  return (
    <button ref={self} type="button" className={cx('create-version cr-focusable', current && 'is-current')} aria-label={mediaTitle(item)} aria-current={current || undefined} onClick={onOpen} style={{ aspectRatio: ratioCss(item.aspectRatio) }}>
      {item.status === 'pending' ? <Spinner size={11} label="Making" /> : thumb ? <img src={thumb} alt="" /> : null}
      {item.kind === 'video' ? (
        <span className="create-version__badge">
          <Icon name="play" size={11} />
        </span>
      ) : null}
    </button>
  );
}

function Action({ icon, label, onClick, busy, pressed, tone }: { icon: Parameters<typeof Icon>[0]['name']; label: string; onClick: () => void; busy?: boolean; pressed?: boolean; tone?: 'critical' }) {
  return (
    <button type="button" className={cx('create-action cr-focusable', tone === 'critical' && 'create-action--critical', pressed && 'is-pressed')} aria-expanded={pressed} disabled={busy} onClick={onClick}>
      {busy ? <Spinner size={12} label="Working" /> : <Icon name={icon} size={14} />}
      {label}
    </button>
  );
}

function MakeVideo({ item, onDone }: { item: MediaItem; onDone: () => void }) {
  const [ratio, setRatio] = useState<'9:16' | '16:9'>(item.aspectRatio === '16:9' ? '16:9' : '9:16');
  const [seconds, setSeconds] = useState<'4' | '6' | '8' | '10'>('6');
  const [sound, setSound] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      await deriveMedia(item.id, { task: 'video', prompt, aspectRatio: ratio, durationSeconds: Number(seconds), sound });
      toast({ title: 'Making the video, about a minute…', action: { label: 'Show', onAction: () => navigate({ name: 'create', filter: 'videos' }) } });
      onDone();
    } catch (err) {
      toast.error({ title: 'Could not make the video', description: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="create-subform"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <TextField label="Direction (optional)" showLabel value={prompt} onChange={setPrompt} placeholder="Slow push in, steam rising" autoFocus />
      <div className="create-subform__row">
        <SegmentedControl<'9:16' | '16:9'>
          label="Format"
          value={ratio}
          onValueChange={setRatio}
          items={[
            { value: '9:16', label: '9:16' },
            { value: '16:9', label: '16:9' },
          ]}
        />
        <ChipSelect<'4' | '6' | '8' | '10'> label="Length" value={seconds} options={(['4', '6', '8', '10'] as const).map((s) => ({ value: s, label: `${s} seconds` }))} display={`${seconds}s`} onChange={setSeconds} />
      </div>
      <label className="create-subform__switch">
        <Switch checked={sound} onChange={setSound} label="Sound" />
        <span>Sound</span>
      </label>
      <Button type="submit" variant="primary" size="slim" disabled={busy}>
        {busy ? 'Starting…' : 'Make video'}
      </Button>
    </form>
  );
}

function ChangeVideo({ item, onDone }: { item: MediaItem; onDone: () => void }) {
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!prompt.trim()) return;
    setBusy(true);
    try {
      await deriveMedia(item.id, { task: 'video-change', prompt });
      toast({ title: 'Changing the video, about a minute…' });
      onDone();
    } catch (err) {
      toast.error({ title: 'Could not change the video', description: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="create-subform"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <TextField label="What should change" showLabel value={prompt} onChange={setPrompt} placeholder="Slower, and no camera shake" autoFocus />
      <Button type="submit" variant="primary" size="slim" disabled={busy || !prompt.trim()}>
        {busy ? 'Starting…' : 'Change video'}
      </Button>
    </form>
  );
}

// ---------------------------------------------------------------------------
// On a board

/**
 * One generation request in a thread's chat stream, to review, iterate on, or pin: on a board (its
 * Generate composer, or its agent) with Pin to this board; in a chat (made by its agent) with Pin
 * to any board.
 */
export function GenerationBatch({
  thread,
  batch,
  pins,
  onEdit,
  onChat,
}: {
  thread: Thread;
  batch: MediaBatch;
  /** On a board: its pins (which of these are pinned already). */
  pins: Pin[];
  /** Change it in the board's Generate composer (boards only). */
  onEdit?: (item: MediaItem) => void;
  onChat: (item: MediaItem) => void;
}) {
  const board = useApp((s) => boardOf(s, thread.boardId));
  const models = useMedia((s) => s.models);
  const [pinningAll, setPinningAll] = useState(false);
  const first = batch.items[0]!;
  const pinnedByMedia = useMemo(() => {
    const map = new Map<string, Pin>();
    for (const p of pins) {
      if (p.source?.mediaId) map.set(p.source.mediaId, p);
    }
    return map;
  }, [pins]);
  const ready = batch.items.filter((i) => i.status === 'ready');
  const pendingCount = batch.items.filter((i) => i.status === 'pending').length;
  const unpinnedReady = ready.filter((i) => !pinnedByMedia.has(i.id));
  const pinnedCount = ready.length - unpinnedReady.length;
  const modelLabel = models?.image.find((m) => m.id === first.model)?.label ?? (first.kind === 'video' ? 'Gemini Omni' : first.model);
  const canPin = Boolean(board && board.closedAt === null);
  const made = first.kind === 'video' ? 'video' : 'image';

  const pinAll = async () => {
    if (!board || !canPin || pinningAll || !unpinnedReady.length) return;
    setPinningAll(true);
    try {
      for (const item of unpinnedReady) {
        await pinImage({ board: board.id, ...pinWhat(item) });
      }
    } catch (err) {
      toast.error({ title: 'Could not pin all images', description: (err as Error).message });
    } finally {
      setPinningAll(false);
    }
  };

  const summary =
    pendingCount > 0
      ? ready.length > 0
        ? `Making ${pendingCount} more…${board ? ` · ${pinnedCount} pinned` : ''}`
        : `Making ${pendingCount === 1 ? `1 ${made}` : `${pendingCount} ${made}s`}…`
      : ready.length === 0
        ? batch.items.some((i) => i.status === 'failed')
          ? 'Generation failed'
          : 'Cancelled'
        : !board
          ? `Made in Create · ${ready.length === 1 ? `1 ${made}` : `${ready.length} ${made}s`}`
          : pinnedCount === 0
            ? 'Not pinned to board yet'
            : `${pinnedCount} of ${ready.length} pinned to board`;

  return (
    <div className="board-gen" role="group" aria-label={mediaTitle(first)}>
      <div className="board-gen__head">
        <div className="board-gen__head-text">
          <div className="board-gen__prompt">{mediaTitle(first)}</div>
          <div className="board-gen__meta">
            <span>
              {modelLabel} · {first.aspectRatio}
              {first.imageSize ? ` · ${first.imageSize}` : ''}
            </span>
            {first.products?.map((name) => (
              <span key={`p:${name}`} className="board-gen__tag">
                <Icon name="bag" size={11} />
                {name}
              </span>
            ))}
            {first.models?.map((name) => (
              <span key={`m:${name}`} className="board-gen__tag">
                <Icon name="user" size={11} />
                {name}
              </span>
            ))}
          </div>
        </div>
        {canPin && ready.length > 1 && unpinnedReady.length > 0 ? (
          <Button size="slim" variant="secondary" disabled={pinningAll} onClick={() => void pinAll()}>
            {pinningAll ? 'Pinning…' : 'Pin all'}
          </Button>
        ) : null}
      </div>

      <div className={cx('board-gen__grid', batch.items.length === 1 && 'board-gen__grid--one')}>
        {batch.items.map((item) => (
          <GenTile
            key={item.id}
            thread={thread}
            item={item}
            pin={pinnedByMedia.get(item.id)}
            canPin={canPin}
            onEdit={onEdit}
            onChat={onChat}
          />
        ))}
      </div>

      <div className="board-gen__foot">
        <span>{summary}</span>
        {ready[0] ? (
          <button
            type="button"
            className="board-gen__link cr-focusable"
            onClick={() => navigate({ name: 'create', item: ready[0]!.id })}
          >
            Open in Create
          </button>
        ) : null}
      </div>
    </div>
  );
}

function GenTile({
  thread,
  item,
  pin,
  canPin,
  onEdit,
  onChat,
}: {
  thread: Thread;
  item: MediaItem;
  pin: Pin | undefined;
  canPin: boolean;
  onEdit?: (item: MediaItem) => void;
  onChat: (item: MediaItem) => void;
}) {
  const board = useApp((s) => boardOf(s, thread.boardId));
  const ready = item.status === 'ready';
  const video = item.kind === 'video';
  const poster = useMedia((s) => posterOf(item, s.items));
  const thumb = useThumb(ready ? poster : undefined);
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState(false);
  const full = useFull(ready && viewing ? item.id : undefined);
  const previewBtn = useRef<HTMLButtonElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const pinned = Boolean(pin);
  const dismissPreview = () => {
    setViewing(false);
    requestAnimationFrame(() => previewBtn.current?.focus());
  };

  const togglePin = async () => {
    if (!board || !canPin || busy || !ready) return;
    setBusy(true);
    try {
      if (pin) await unpin(board.id, pin.file);
      else await pinImage({ board: board.id, ...pinWhat(item) });
    } catch (err) {
      toast.error({
        title: pin ? 'Could not remove the pin' : 'Could not pin to the board',
        description: (err as Error).message,
      });
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!viewing || !video) return;
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dismissPreview();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [viewing, video]);

  return (
    <div
      className={cx('board-gen-tile', `board-gen-tile--${item.status}`, pinned && 'is-pinned', busy && 'is-busy')}
      style={{ aspectRatio: ratioCss(item.aspectRatio) }}
    >
      {item.status === 'pending' ? (
        <span className="create-tile__making">
          <Spinner size={12} label="Making" />
          <span>{video ? 'Making video…' : 'Making…'}</span>
          <Button
            size="slim"
            variant="plain"
            className="create-tile__cancel"
            onClick={() => void deleteMedia(item.id).catch((err: Error) => toast.error({ title: 'Could not cancel it', description: err.message }))}
          >
            Cancel
          </Button>
        </span>
      ) : item.status === 'failed' ? (
        <span className="create-tile__failed">
          <Icon name="alert" size={14} />
          <span>{item.error ?? 'This one failed.'}</span>
          <Button
            size="slim"
            variant="plain"
            onClick={() => void deleteMedia(item.id).catch((err: Error) => toast.error({ title: 'Could not remove it', description: err.message }))}
          >
            Remove
          </Button>
        </span>
      ) : (
        <>
          <button
            ref={previewBtn}
            type="button"
            className="board-gen-tile__preview cr-focusable"
            aria-label={`Preview ${mediaTitle(item)}`}
            onClick={() => setViewing(true)}
          >
            {thumb ? <img src={thumb} alt="" draggable={false} /> : <span className="create-tile__loading" />}
            {video ? (
              <span className="create-tile__badge">
                <Icon name="play" size={11} />
                {item.durationSeconds ? `${item.durationSeconds}s` : 'Video'}
              </span>
            ) : null}
          </button>

          {!board ? (
            <PinButton className="gen-tile__pinto" suggest={thread.title.slice(0, 40)} what={async () => pinWhat(item)} />
          ) : canPin || pinned ? (
            <Tip content={!canPin ? 'Pinned to board' : pinned ? 'Pinned to board — click to remove' : 'Pin to board'}>
              <button
                type="button"
                className={cx('board-gen-tile__pin cr-focusable', pinned && 'is-pinned')}
                aria-pressed={pinned}
                disabled={busy || !canPin}
                onClick={() => void togglePin()}
              >
                {busy ? <Spinner size={11} label="Working" /> : <Icon name={pinned ? 'check' : 'pin'} size={11} />}
                <span>{pinned ? 'Pinned' : 'Pin'}</span>
              </button>
            </Tip>
          ) : null}

          {!video ? (
            <div className="board-gen-tile__bar">
              {onEdit && !thread.archived ? (
                <button
                  type="button"
                  className="board-gen-tile__act cr-focusable"
                  onClick={() => onEdit(item)}
                >
                  Edit
                </button>
              ) : null}
              <button
                type="button"
                className="board-gen-tile__act cr-focusable"
                onClick={() => onChat(item)}
              >
                Chat
              </button>
            </div>
          ) : null}

          {viewing && !video ? (
            <ImageLightbox
              src={full || thumb || undefined}
              alt={mediaTitle(item)}
              resetKey={item.id}
              className="board-gen-lightbox"
              onClose={dismissPreview}
              footer={
                <div className="board-gen-lightbox__actions">
                  {!board ? (
                    <PinButton suggest={thread.title.slice(0, 40)} what={async () => pinWhat(item)} showTarget />
                  ) : canPin ? (
                    <Button
                      size="slim"
                      variant={pinned ? 'secondary' : 'primary'}
                      icon={pinned ? 'check' : 'pin'}
                      disabled={busy}
                      onClick={() => void togglePin()}
                    >
                      {pinned ? 'Pinned to board' : 'Pin to board'}
                    </Button>
                  ) : null}
                  {onEdit && !thread.archived ? (
                    <Button
                      size="slim"
                      variant="secondary"
                      icon="edit"
                      onClick={() => {
                        setViewing(false);
                        onEdit(item);
                      }}
                    >
                      Edit
                    </Button>
                  ) : null}
                  <Button
                    size="slim"
                    variant="secondary"
                    icon="chats"
                    onClick={() => {
                      setViewing(false);
                      onChat(item);
                    }}
                  >
                    Chat about this
                  </Button>
                  <Button
                    size="slim"
                    variant="tertiary"
                    icon="arrowUpRight"
                    onClick={() => {
                      setViewing(false);
                      navigate({ name: 'create', item: item.id });
                    }}
                  >
                    Open in Create
                  </Button>
                </div>
              }
            />
          ) : viewing
            ? createPortal(
                <div className="image-lightbox board-gen-lightbox" role="dialog" aria-modal="true" aria-label={mediaTitle(item)} onClick={dismissPreview}>
                  <IconButton
                    ref={closeBtn}
                    icon="close"
                    label="Close preview"
                    className="image-lightbox__close"
                    onClick={(e) => {
                      e.stopPropagation();
                      dismissPreview();
                    }}
                  />
                  <div className="board-gen-lightbox__stage" onClick={(e) => e.stopPropagation()}>
                    {video && full ? <video src={full} controls autoPlay loop playsInline /> : <Spinner size={14} label="Loading" />}
                    <div className="board-gen-lightbox__actions">
                      {!board ? (
                        <PinButton suggest={thread.title.slice(0, 40)} what={async () => pinWhat(item)} showTarget />
                      ) : canPin ? (
                        <Button
                          size="slim"
                          variant={pinned ? 'secondary' : 'primary'}
                          icon={pinned ? 'check' : 'pin'}
                          disabled={busy}
                          onClick={() => void togglePin()}
                        >
                          {pinned ? 'Pinned to board' : 'Pin to board'}
                        </Button>
                      ) : null}
                      <Button
                        size="slim"
                        variant="tertiary"
                        icon="arrowUpRight"
                        onClick={() => {
                          setViewing(false);
                          navigate({ name: 'create', item: item.id });
                        }}
                      >
                        Open in Create
                      </Button>
                    </div>
                  </div>
                </div>,
                document.body,
              )
            : null}
        </>
      )}
    </div>
  );
}

/** A board's chat: write to the lead, or make images (with the picked pins). */
export function BoardModeSwitch({ value, onChange }: { value: 'chat' | 'generate'; onChange: (v: 'chat' | 'generate') => void }) {
  return (
    <div className="create-mode-switch">
    <SegmentedControl<'chat' | 'generate'>
      label="Chat or generate"
      value={value}
      onValueChange={onChange}
      items={[
        { value: 'chat', label: 'Chat' },
        {
          value: 'generate',
          label: (
            <span className="create-mode-label">
              <Icon name="sparkle" size={12} />
              Generate
            </span>
          ),
        },
      ]}
    />
    </div>
  );
}


