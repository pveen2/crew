// References inside Create: Products (live Shopify lookup) and Models (saved turnaround sheets /
// model photos), plus the popover pickers and @mention builders shared by Create and chat.

import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { ModelReference, ProductReference } from '@crew/protocol';
import { Button, Icon, IconButton, Panel, PanelHeader, Spinner, Text, TextField, cx, toast, type MentionOption } from '@crew/ui';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ui-sdk/react/popover';
import { blobBase64, navigate, useApp } from '../store';
import {
  createModelReference,
  deleteModelReference,
  ensureReferences,
  loadModels,
  loadProducts,
  modelThumb,
  pickReferenceForCreate,
  productThumbUrl,
  useReferences,
} from '../references';
import { shrinkImage } from './attachments';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

function slugPreview(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

/** Cached preview URL for a saved model reference. */
export function useModelThumb(id: string | undefined): string {
  const [src, setSrc] = useState<{ id: string; url: string }>({ id: '', url: '' });
  useEffect(() => {
    if (!id) return;
    let live = true;
    modelThumb(id).then(
      (url) => live && setSrc({ id, url }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [id]);
  return id && src.id === id ? src.url : '';
}

function ModelThumbImg({ id, className }: { id: string; className?: string }) {
  const src = useModelThumb(id);
  if (!src) return <span className={cx(className, 'ref-thumb-placeholder')} aria-hidden />;
  return <img src={src} alt="" className={className} draggable={false} />;
}

/**
 * Shared @mention options for Products and Models, used in GenerateComposer, ThreadView, and NewThreadView.
 * Ensures references are loaded once the conductor is online.
 */
export function useReferenceMentions(): MentionOption[] {
  const online = useApp((s) => s.connection === 'online');
  const products = useReferences((s) => s.products);
  const models = useReferences((s) => s.models);

  useEffect(() => {
    if (!online) return;
    void ensureReferences();
    // Re-check product freshness (5m TTL inside loadProducts) when returning to the window.
    const refreshIfStale = () => {
      if (document.visibilityState === 'visible') void loadProducts();
    };
    window.addEventListener('focus', refreshIfStale);
    document.addEventListener('visibilitychange', refreshIfStale);
    return () => {
      window.removeEventListener('focus', refreshIfStale);
      document.removeEventListener('visibilitychange', refreshIfStale);
    };
  }, [online]);

  return useMemo<MentionOption[]>(() => {
    const out: MentionOption[] = [];
    for (const p of products) {
      const thumb = productThumbUrl(p.image?.url, 64);
      const meta = [`@${p.handle}`, p.size, p.format].filter(Boolean).join(' · ');
      out.push({
        value: p.handle,
        label: p.title,
        description: meta,
        group: 'Products',
        prefix: thumb ? <img src={thumb} alt="" className="cr-mention-menu__thumb" /> : <Icon name="bag" size={14} />,
      });
    }
    for (const m of models) {
      const meta = [`@${m.slug}`, m.notes].filter(Boolean).join(' · ');
      out.push({
        value: m.slug,
        label: m.name,
        description: meta,
        group: 'Models',
        prefix: <ModelThumbImg id={m.id} className="cr-mention-menu__thumb" />,
      });
    }
    return out;
  }, [products, models]);
}

// ---------------------------------------------------------------------------
// Products page (#create/products)

export function ProductsView() {
  const online = useApp((s) => s.connection === 'online');
  const products = useReferences((s) => s.products);
  const store = useReferences((s) => s.productsStore);
  const loaded = useReferences((s) => s.productsLoaded);
  const loading = useReferences((s) => s.productsLoading);
  const error = useReferences((s) => s.productsError);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (online) void loadProducts();
  }, [online]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return products;
    return products.filter(
      (p) => p.title.toLowerCase().includes(q) || p.handle.toLowerCase().includes(q) || (p.subtitle?.toLowerCase().includes(q) ?? false),
    );
  }, [products, query]);

  const useProduct = (p: ProductReference) => {
    pickReferenceForCreate({ kind: 'product', id: p.id });
    navigate({ name: 'create' });
  };

  return (
    <Panel as="main" className="pane-main create refs-page" aria-label="Products">
      <PanelHeader size="lg">
        <Text variant="headingMd" as="h1" leading="tight">
          Products
        </Text>
        {products.length ? <span className="board-head__count numeric">{products.length}</span> : null}
        <span className="cr-spacer" />
        {products.length > 0 ? (
          <TextField
            className="refs-search"
            label="Filter products"
            icon="search"
            placeholder="Filter products…"
            value={query}
            onChange={setQuery}
          />
        ) : null}
        {store || error ? (
          <Button
            size="slim"
            variant="secondary"
            icon="reload"
            disabled={!online || loading}
            onClick={() => void loadProducts({ refresh: true })}
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </Button>
        ) : null}
      </PanelHeader>

      <div className="pane-scroll refs-scroll">
        {error ? (
          <div className="refs-notice refs-notice--error">
            <Icon name="alert" size={14} />
            <Text variant="bodySm">{error}</Text>
          </div>
        ) : null}

        {loading && !loaded ? (
          <div className="refs-empty">
            <Spinner size={14} label="Loading products" />
            <Text variant="bodySm" tone="secondary">
              Loading products from Shopify…
            </Text>
          </div>
        ) : !store && error ? (
          <div className="refs-empty">
            <Icon name="alert" size={16} />
            <Text variant="bodyLg" weight="medium">
              Could not load products
            </Text>
            <Text variant="bodySm" tone="secondary">
              Check your connection and click Refresh to try again.
            </Text>
          </div>
        ) : !store ? (
          <div className="refs-empty">
            <Icon name="bag" size={16} />
            <Text variant="bodyLg" weight="medium">
              No Shopify store connected
            </Text>
            <Text variant="bodySm" tone="secondary">
              Set <code>shopify.store</code> in <code>crew.config.ts</code> (or <code>SHOPIFY_STORE</code>) and sign in to Shopify in Settings to browse products and tag them with <code>@</code>.
            </Text>
          </div>
        ) : !filtered.length ? (
          <div className="refs-empty">
            <Text variant="bodySm" tone="secondary">
              {query.trim() ? `No products match “${query.trim()}”.` : 'No active products found in Shopify.'}
            </Text>
          </div>
        ) : (
          <div className="refs-grid">
            {filtered.map((p) => (
              <ProductCard key={p.id} product={p} onUse={() => useProduct(p)} />
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}

function ProductCard({ product, onUse }: { product: ProductReference; onUse: () => void }) {
  const thumb = productThumbUrl(product.image?.url, 480);
  const details = [
    product.size,
    product.format,
    product.packDimensions ? `${product.packDimensions.containerHeightMm}×${product.packDimensions.containerDiameterMm} mm` : undefined,
  ].filter(Boolean);

  return (
    <article className="ref-card">
      <div className="ref-card__media">
        {thumb ? (
          <img src={thumb} alt={product.title} draggable={false} />
        ) : (
          <span className="ref-card__empty">
            <Icon name="bag" size={16} />
          </span>
        )}
        {product.packshots.length ? <UseInCreate name={product.title} onUse={onUse} /> : null}
        {product.packshots.length > 0 ? (
          <span className="ref-card__badge">
            {product.hasStudioPackshots
              ? `${product.packshots.length} packshot${product.packshots.length === 1 ? '' : 's'}`
              : 'Featured photo'}
          </span>
        ) : null}
      </div>
      <div className="ref-card__body">
        <Text variant="bodyMd" weight="medium" truncate>
          {product.title}
        </Text>
        <span className="ref-card__tag">@{product.handle}</span>
        {details.length ? (
          <Text variant="bodySm" tone="secondary" truncate>
            {details.join(' · ')}
          </Text>
        ) : null}
      </div>
    </article>
  );
}

/** The whole picture is the button; "Use in Create" shows on it while hovered or focused. */
function UseInCreate({ name, onUse }: { name: string; onUse: () => void }) {
  return (
    <button type="button" className="ref-card__use cr-focusable" aria-label={`Use ${name} in Create`} onClick={onUse}>
      <span className="ref-card__use-pill">
        <Icon name="sparkle" size={12} />
        Use in Create
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Models page (#create/models)

export function ModelsView() {
  const online = useApp((s) => s.connection === 'online');
  const models = useReferences((s) => s.models);
  const loaded = useReferences((s) => s.modelsLoaded);
  const loading = useReferences((s) => s.modelsLoading);

  useEffect(() => {
    if (online) void loadModels();
  }, [online]);

  const useModel = (m: ModelReference) => {
    pickReferenceForCreate({ kind: 'model', id: m.id });
    navigate({ name: 'create' });
  };

  return (
    <Panel as="main" className="pane-main create refs-page" aria-label="Models">
      <PanelHeader size="lg">
        <Text variant="headingMd" as="h1" leading="tight">
          Models
        </Text>
        {models.length ? <span className="board-head__count numeric">{models.length}</span> : null}
      </PanelHeader>

      <div className="pane-scroll refs-scroll">
        <ModelUploadCard disabled={!online} />

        {loading && !loaded ? (
          <div className="refs-empty">
            <Spinner size={14} label="Loading models" />
          </div>
        ) : !models.length ? (
          <div className="refs-empty">
            <Icon name="user" size={16} />
            <Text variant="bodyLg" weight="medium">
              No models saved yet
            </Text>
            <Text variant="bodySm" tone="secondary">
              Upload a portrait or multi-view turnaround sheet above. Once saved, you can select it in Create or tag it with <code>@</code> anywhere.
            </Text>
          </div>
        ) : (
          <div className="refs-grid">
            {models.map((m) => (
              <ModelCard key={m.id} model={m} onUse={() => useModel(m)} />
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}

function ModelUploadCard({ disabled }: { disabled: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [name, setName] = useState('');
  const [notes, setNotes] = useState('');
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const pickFile = (picked: File | undefined) => {
    if (!picked) return;
    setError('');
    if (!IMAGE_TYPES.includes(picked.type)) {
      setError('Use a PNG, JPEG or WebP image.');
      return;
    }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(picked);
    setPreviewUrl(URL.createObjectURL(picked));
    if (!name.trim()) {
      const base = picked.name
        .replace(/\.[^.]+$/, '')
        .replace(/[-_]+/g, ' ')
        .trim();
      if (base) setName(base.charAt(0).toUpperCase() + base.slice(1));
    }
  };

  const clear = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setFile(null);
    setPreviewUrl('');
    setName('');
    setNotes('');
    setError('');
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    pickFile(e.dataTransfer.files[0]);
  };

  const submit = async () => {
    if (!file || !name.trim() || busy || disabled) return;
    setBusy(true);
    setError('');
    try {
      const small = await shrinkImage(file);
      const data = await blobBase64(small);
      await createModelReference({
        name: name.trim(),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        photo: { name: small.name, mime: small.type, data },
      });
      toast({ title: `Saved ${name.trim()}` });
      clear();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const tag = slugPreview(name);

  return (
    <section
      className={cx('model-upload', dragging && 'is-dragging')}
      onDragOver={(e) => {
        if ([...e.dataTransfer.items].some((i) => i.kind === 'file')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <input
        ref={inputRef}
        type="file"
        accept={IMAGE_TYPES.join(',')}
        hidden
        onChange={(e) => {
          pickFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      {!file ? (
        <button type="button" className="model-upload__drop cr-focusable" disabled={disabled} onClick={() => inputRef.current?.click()}>
          <Icon name="plus" size={16} />
          <span className="model-upload__title">Add a model photo or turnaround sheet</span>
          <span className="model-upload__hint">Drop an image here or click to upload · PNG, JPEG, WebP</span>
        </button>
      ) : (
        <div className="model-upload__form">
          <div className="model-upload__preview">
            <img src={previewUrl} alt="" />
          </div>
          <div className="model-upload__fields">
            <TextField
              label="Model name"
              showLabel
              placeholder="e.g. Emma"
              value={name}
              onChange={setName}
              disabled={busy}
            />
            {tag ? (
              <Text variant="bodySm" tone="secondary">
                Tag with <code>@{tag}</code> in Create or chat
              </Text>
            ) : null}
            <TextField
              label="Notes (optional)"
              showLabel
              placeholder="e.g. 6-view turnaround sheet, warm blonde bob"
              value={notes}
              onChange={setNotes}
              disabled={busy}
            />
            {error ? (
              <Text variant="bodySm" tone="critical">
                {error}
              </Text>
            ) : null}
            <div className="model-upload__actions">
              <Button size="slim" variant="primary" disabled={disabled || busy || !name.trim()} onClick={() => void submit()}>
                {busy ? 'Saving…' : 'Save model'}
              </Button>
              <Button size="slim" variant="tertiary" disabled={busy} onClick={clear}>
                Cancel
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function ModelCard({ model, onUse }: { model: ModelReference; onUse: () => void }) {
  const thumb = useModelThumb(model.id);
  const [busy, setBusy] = useState(false);

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await deleteModelReference(model.id);
    } catch (err) {
      toast.error({ title: 'Could not delete model', description: (err as Error).message });
      setBusy(false);
    }
  };

  return (
    <article className="ref-card">
      <div className="ref-card__media">
        {thumb ? <img src={thumb} alt={model.name} draggable={false} /> : <span className="ref-card__empty"><Spinner size={14} label="Loading" /></span>}
        <UseInCreate name={model.name} onUse={onUse} />
        <IconButton icon="trash" iconSize={13} label={busy ? `Deleting ${model.name}…` : `Delete ${model.name}`} className="ref-card__delete" disabled={busy} onClick={() => void remove()} />
      </div>
      <div className="ref-card__body">
        <Text variant="bodyMd" weight="medium" truncate>
          {model.name}
        </Text>
        <span className="ref-card__tag">@{model.slug}</span>
        {model.notes ? (
          <Text variant="bodySm" tone="secondary" truncate>
            {model.notes}
          </Text>
        ) : null}
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Popover pickers for GenerateComposer (Create & Board Generate)

export function ProductPickerButton({
  selectedIds,
  onToggle,
  disabled,
}: {
  selectedIds: string[];
  onToggle: (product: ProductReference) => void;
  disabled?: boolean;
}) {
  const products = useReferences((s) => s.products);
  const store = useReferences((s) => s.productsStore);
  const loading = useReferences((s) => s.productsLoading);
  const error = useReferences((s) => s.productsError);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (open) void loadProducts();
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return products;
    return products.filter((p) => p.title.toLowerCase().includes(q) || p.handle.toLowerCase().includes(q));
  }, [products, query]);

  const count = selectedIds.length;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cx('cr-chip-select ref-picker-btn cr-focusable', count > 0 && 'is-active')}
            disabled={disabled}
            title="Select products to include"
          >
            <Icon name="bag" size={13} />
            <span>{count ? `Products (${count})` : 'Products'}</span>
          </button>
        }
      />
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={12}
        container={document.querySelector('.cr-root') ?? document.body}
        className="cr-pop ref-picker-pop"
      >
        <PopoverTitle className="cr-visually-hidden">Products</PopoverTitle>
        <div className="ref-picker-pop__head">
          <Text variant="bodySm" weight="semibold">
            Products
          </Text>
          {store ? (
            <button
              type="button"
              className="ref-picker-pop__link cr-focusable"
              onClick={() => {
                setOpen(false);
                navigate({ name: 'create', filter: 'products' });
              }}
            >
              Browse all
            </button>
          ) : null}
        </div>
        {products.length > 6 ? (
          <TextField label="Search products" icon="search" placeholder="Search products…" value={query} onChange={setQuery} />
        ) : null}
        {loading && !products.length ? (
          <div className="ref-picker-pop__empty">
            <Spinner size={12} label="Loading" /> Loading products…
          </div>
        ) : error && !products.length ? (
          <div className="ref-picker-pop__empty">{error}</div>
        ) : !store ? (
          <div className="ref-picker-pop__empty">No Shopify store configured.</div>
        ) : !filtered.length ? (
          <div className="ref-picker-pop__empty">No products found.</div>
        ) : (
          <div className="ref-picker-pop__grid">
            {filtered.map((p) => {
              const checked = selectedIds.includes(p.id);
              const thumb = productThumbUrl(p.image?.url, 160);
              return (
                <button
                  key={p.id}
                  type="button"
                  className={cx('ref-picker-tile cr-focusable', checked && 'is-selected')}
                  disabled={!p.packshots.length && !checked}
                  title={p.packshots.length ? `${p.title} (@${p.handle})` : `${p.title} has no product image`}
                  onClick={() => onToggle(p)}
                >
                  <span className="ref-picker-tile__img">
                    {thumb ? <img src={thumb} alt="" draggable={false} /> : <Icon name="bag" size={14} />}
                    {checked ? (
                      <span className="ref-picker-tile__check">
                        <Icon name="check" size={11} />
                      </span>
                    ) : null}
                  </span>
                  <span className="ref-picker-tile__name">{p.title}</span>
                </button>
              );
            })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function ModelPickerButton({
  selectedIds,
  onToggle,
  disabled,
}: {
  selectedIds: string[];
  onToggle: (model: ModelReference) => void;
  disabled?: boolean;
}) {
  const models = useReferences((s) => s.models);
  const loading = useReferences((s) => s.modelsLoading);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (open) void loadModels();
  }, [open]);

  const count = selectedIds.length;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cx('cr-chip-select ref-picker-btn cr-focusable', count > 0 && 'is-active')}
            disabled={disabled}
            title="Select model references"
          >
            <Icon name="user" size={13} />
            <span>{count ? `Models (${count})` : 'Models'}</span>
          </button>
        }
      />
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={12}
        container={document.querySelector('.cr-root') ?? document.body}
        className="cr-pop ref-picker-pop"
      >
        <PopoverTitle className="cr-visually-hidden">Models</PopoverTitle>
        <div className="ref-picker-pop__head">
          <Text variant="bodySm" weight="semibold">
            Models
          </Text>
          <button
            type="button"
            className="ref-picker-pop__link cr-focusable"
            onClick={() => {
              setOpen(false);
              navigate({ name: 'create', filter: 'models' });
            }}
          >
            Manage models
          </button>
        </div>
        {loading && !models.length ? (
          <div className="ref-picker-pop__empty">
            <Spinner size={12} label="Loading" /> Loading models…
          </div>
        ) : !models.length ? (
          <div className="ref-picker-pop__empty">
            No models saved yet.{' '}
            <button
              type="button"
              className="ref-picker-pop__link cr-focusable"
              onClick={() => {
                setOpen(false);
                navigate({ name: 'create', filter: 'models' });
              }}
            >
              Add one
            </button>
          </div>
        ) : (
          <div className="ref-picker-pop__grid">
            {models.map((m) => {
              const checked = selectedIds.includes(m.id);
              return (
                <button
                  key={m.id}
                  type="button"
                  className={cx('ref-picker-tile cr-focusable', checked && 'is-selected')}
                  title={`${m.name} (@${m.slug})`}
                  onClick={() => onToggle(m)}
                >
                  <span className="ref-picker-tile__img">
                    <ModelThumbImg id={m.id} />
                    {checked ? (
                      <span className="ref-picker-tile__check">
                        <Icon name="check" size={11} />
                      </span>
                    ) : null}
                  </span>
                  <span className="ref-picker-tile__name">{m.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function SelectedReferenceChips({
  models,
  products,
  onRemoveModel,
  onRemoveProduct,
}: {
  models: ModelReference[];
  products: ProductReference[];
  onRemoveModel: (model: ModelReference) => void;
  onRemoveProduct: (product: ProductReference) => void;
}) {
  return (
    <>
      {/* A pill with the whole name: a product or model is picked by name, not by how it looks. */}
      {models.map((m) => (
        <span key={`m:${m.id}`} className="ref-chip" title={`Model: ${m.name} (@${m.slug})`}>
          <span className="ref-chip__thumb">
            <ModelThumbImg id={m.id} />
          </span>
          <span className="ref-chip__name">{m.name}</span>
          <IconButton icon="close" iconSize={12} label={`Remove model ${m.name}`} className="ref-chip__remove" onClick={() => onRemoveModel(m)} />
        </span>
      ))}
      {products.map((p) => {
        const thumb = productThumbUrl(p.image?.url, 96);
        return (
          <span key={`p:${p.id}`} className="ref-chip" title={`Product: ${p.title} (@${p.handle})`}>
            <span className="ref-chip__thumb">{thumb ? <img src={thumb} alt="" draggable={false} /> : <Icon name="bag" size={12} />}</span>
            <span className="ref-chip__name">{p.title}</span>
            <IconButton icon="close" iconSize={12} label={`Remove product ${p.title}`} className="ref-chip__remove" onClick={() => onRemoveProduct(p)} />
          </span>
        );
      })}
    </>
  );
}
