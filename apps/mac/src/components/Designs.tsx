// Designs: every design in the app, as Boards lists boards. A rail tab with its sidebar list, a
// page of all designs (grid or list), New design, and the card a design gets in its thread's chat.
// A design itself opens on its own page (DesignCanvas.tsx) with its thread's chat beside it.

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { CrewEvent, DesignKit, DesignSummary } from '@crew/protocol';
import { Icon, IconButton, NavItem, Panel, Text, cx } from '@crew/ui';
import { navigate, personName, sameEmail, useApp } from '../store';
import { DESIGNS_NEED_UPDATE, coverSig, createDesign, designList, frameCount, holdDesignFiles, loadCover, loadDesigns, drawsWebImages, resolveDesignFiles, setDesignsScope, useDesigns, type DesignsScope } from '../designs';
import { canvasFrameDocument } from '../design-canvas';
import { BoardNamePopover } from './Boards';
import { PersonFace, age, useNow } from './common';
import { LibraryBar, LibraryColumns, LibraryHeader, moveLibraryFocus, useLibraryLayout } from './Library';

/** The list, loaded once the Designs tab, page or search needs it. */
export function useDesignList(): DesignSummary[] | null {
  const list = useDesigns((s) => s.list);
  const online = useApp((s) => s.connection === 'online');
  useEffect(() => {
    if (online && list === null) void loadDesigns();
  }, [online, list]);
  return useMemo(() => (list ? designList(list) : null), [list]);
}

/**
 * Designs: every open design, newest first. Whose designs is picked in the sidebar, and so is New
 * design (the + beside its title).
 */
export function DesignsView() {
  useDesignList();
  const list = useDesigns((s) => s.list);
  const scope = useDesigns((s) => s.scope);
  const me = useApp((s) => s.me);
  const now = useNow(60_000);
  const [layout, setLayout] = useLibraryLayout('designs');
  const shown = useMemo(() => designList(list, me, me ? scope : 'all'), [list, me, scope]);
  const unsupported = useDesigns((s) => s.unsupported);
  const empty = unsupported
    ? DESIGNS_NEED_UPDATE
    : me && scope === 'mine'
      ? 'You haven’t made a design yet.'
      : me && scope === 'shared'
        ? 'No designs from others yet.'
        : 'No designs yet. Ask an agent to design ads or a page, or make one with the + beside Designs.';
  return (
    <Panel as="main" className="pane-main library">
      <div className="pane-scroll">
        <LibraryHeader title="Designs" count={shown.length} />
        <LibraryBar layout={layout} onLayout={setLayout} />
        {list === null ? null : shown.length === 0 ? (
          <div className="library-empty library-empty--center">
            <Icon name="frame" size={16} />
            <Text tone="secondary">{empty}</Text>
          </div>
        ) : layout === 'list' ? (
          <div className="library-list library-list--no-actions" onKeyDown={moveLibraryFocus}>
            <LibraryColumns who={me ? 'Owner' : undefined} when="Updated" />
            {shown.map((d) => (
              <button key={d.id} type="button" className="library-row library-row__open cr-focusable" data-library-open onClick={() => navigate({ name: 'design', designId: d.id })}>
                <span className="library-row__thumb">
                  <DesignCover design={d} size="lg" />
                </span>
                <span className="library-row__text">
                  <span className="library-row__title">
                    <span className="library-row__title-text">{d.title}</span>
                  </span>
                  <span className="library-row__sub numeric">{frames(d)}</span>
                </span>
                {me ? <Owner design={d} me={me} /> : null}
                <span className="library-row__when numeric">{age(d.updatedAt, now)}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="library-grid" onKeyDown={moveLibraryFocus}>
            {shown.map((d) => (
              <button key={d.id} type="button" className="board-card cr-focusable" data-library-open onClick={() => navigate({ name: 'design', designId: d.id })}>
                <DesignCover design={d} size="xl" />
                <span className="board-card__meta">
                  {me && d.threadCreatedBy ? <PersonFace email={d.threadCreatedBy} size={18} decorative /> : null}
                  <span className="board-card__text">
                    <span className="board-card__title">{d.title}</span>
                    <span className="board-card__sub numeric">
                      {frames(d)} · {age(d.updatedAt, now)}
                    </span>
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}

const frames = (d: DesignSummary) => (d.frameCount ? frameCount(d.frameCount) : 'No frames yet');

function Owner({ design, me }: { design: DesignSummary; me: string }) {
  const who = design.threadCreatedBy;
  const name = useApp((s) => (who ? personName(who, s.people) : ''));
  return (
    <span className="library-row__who">
      {who ? (
        <>
          <PersonFace email={who} size={18} decorative />
          <span>{sameEmail(who, me) ? 'You' : name}</span>
        </>
      ) : null}
    </span>
  );
}

/** The sidebar beside Designs: whose designs the page shows (team server), then the designs themselves. */
export function DesignsSidebar({ onSelect }: { onSelect?: () => void }) {
  useDesignList();
  const view = useApp((s) => s.view);
  const me = useApp((s) => s.me);
  const list = useDesigns((s) => s.list);
  const scope = useDesigns((s) => s.scope);
  const counts = useMemo(
    () => ({ all: designList(list, me, 'all').length, mine: designList(list, me, 'mine').length, shared: designList(list, me, 'shared').length }),
    [list, me],
  );
  const recent = useMemo(() => designList(list, me, me ? scope : 'all'), [list, me, scope]);
  const onPage = view.name === 'designs';
  const pick = (next: DesignsScope) => {
    onSelect?.();
    setDesignsScope(next);
    navigate({ name: 'designs' });
  };
  const count = (n: number) => (n ? <span className="sidebar-nav-count numeric">{n}</span> : null);
  const selectedId = view.name === 'design' ? view.designId : undefined;
  return (
    <>
      <section className="sidebar-group" aria-label="Whose designs">
        <NavItem icon="frame" label="All designs" selected={onPage && (!me || scope === 'all')} suffix={count(counts.all)} onClick={() => pick('all')} />
        {me ? (
          <>
            <NavItem icon="user" label="Yours" selected={onPage && scope === 'mine'} suffix={count(counts.mine)} onClick={() => pick('mine')} />
            <NavItem icon="agents" label="Shared with you" selected={onPage && scope === 'shared'} suffix={count(counts.shared)} onClick={() => pick('shared')} />
          </>
        ) : null}
      </section>
      {recent.length ? (
        <>
          <div className="sidebar-section">
            <span>Recent</span>
          </div>
          <section className="sidebar-group" aria-label="Designs" data-section="designs">
            {recent.map((d) => (
              <button
                key={d.id}
                type="button"
                className={cx('board-row cr-focusable', d.id === selectedId && 'is-selected')}
                aria-current={d.id === selectedId ? 'page' : undefined}
                onClick={() => {
                  onSelect?.();
                  navigate({ name: 'design', designId: d.id });
                }}
              >
                <DesignCover design={d} size="md" surface="sidebar" />
                <span className="board-row__text">
                  <span className="board-row__title">{d.title}</span>
                  <span className="board-row__sub numeric">{frameCount(d.frameCount)}</span>
                </span>
              </button>
            ))}
          </section>
        </>
      ) : list && !list.length ? null : null}
    </>
  );
}

/** The panel head's + on the Designs tab: a name, then the new design opens. */
export function NewDesignButton() {
  const [open, setOpen] = useState(false);
  // An older server cannot make one: the page says why instead.
  if (useDesigns((s) => s.unsupported)) return null;
  return (
    <BoardNamePopover
      open={open}
      onOpen={() => setOpen(true)}
      onClose={() => setOpen(false)}
      title="New design"
      placeholder="Design name"
      creating
      trigger={<IconButton tone="dark" icon="plus" iconSize={14} label="New design" pressed={open} />}
      onDone={async (name) => {
        const d = await createDesign(name);
        navigate({ name: 'design', designId: d.id });
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// Covers: the first frames, drawn small

/** Files resolved for a design's frames and kit (blob: URLs), or null while they load. */
export function useDesignFiles(designId: string, texts: string[], kit: DesignKit | undefined): Map<string, string> | null {
  const [files, setFiles] = useState<Map<string, string> | null>(null);
  const key = texts.join('\u0000') + (kit ? `\u0000${kit.version}\u0000${kit.css}` : '');
  // Its files stay while this view shows the design (designs.ts lets go of them after).
  useEffect(() => holdDesignFiles(designId), [designId]);
  useEffect(() => {
    if (!kit) return;
    let live = true;
    // The design's own files first, then (when frames draw any) its web images as well: one slow
    // or dead link does not keep every frame blank.
    const web = drawsWebImages(texts, kit);
    void resolveDesignFiles(designId, texts, kit, web ? 'stored' : 'all')
      .then((m) => {
        if (!live) return;
        setFiles(m);
        return web ? resolveDesignFiles(designId, texts, kit) : undefined;
      })
      .then((m) => {
        if (live && m) setFiles(m);
      });
    return () => {
      live = false;
    };
  }, [designId, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return files;
}

/** Up to this many frames on a cover. */
const COVER_FRAMES = 3;

/**
 * A design's first frames side by side, scaled to the tile: grey shapes of their size at once, the
 * frames themselves once their pages are loaded (only when the cover is on screen, and only those frames).
 */
export const DesignCover = memo(function DesignCover({
  design,
  size,
  surface = 'surface',
}: {
  design: Pick<DesignSummary, 'id' | 'cover' | 'frameCount'>;
  size: 'md' | 'lg' | 'xl';
  surface?: 'surface' | 'sidebar';
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(false);
  const [box, setBox] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setSeen(true);
    });
    io.observe(el);
    const ro = new ResizeObserver(() => setBox({ width: el.clientWidth, height: el.clientHeight }));
    ro.observe(el);
    return () => {
      io.disconnect();
      ro.disconnect();
    };
  }, []);
  // Small tiles (the sidebar's) show one frame; the page's cards a few.
  const cover = design.cover.slice(0, size === 'xl' ? COVER_FRAMES : 1);
  // The design itself when it is open anyway, else just the cover's frames.
  const open = useDesigns((s) => s.open[design.id]);
  const coverFrames = useDesigns((s) => s.covers[design.id]);
  const full = open ?? coverFrames;
  const sig = coverSig(design);
  useEffect(() => {
    if (seen && sig) void loadCover(design);
  }, [seen, sig]); // eslint-disable-line react-hooks/exhaustive-deps
  const pad = size === 'xl' ? 16 : 4;
  const gap = size === 'xl' ? 8 : 2;
  const totalW = cover.reduce((w, f) => w + f.width, 0);
  const tallest = Math.max(1, ...cover.map((f) => f.height));
  const scale = cover.length && box.width ? Math.min((box.width - pad * 2 - gap * (cover.length - 1)) / totalW, (box.height - pad * 2) / tallest) : 0;
  const frames = cover.map((c) => full?.frames.find((f) => f.key === c.key));
  const files = useDesignFiles(design.id, frames.map((f) => f?.html ?? ''), full?.kit);
  return (
    <span ref={ref} className={cx('board-cover design-cover', `board-cover--${size}`, surface === 'surface' && 'board-cover--surface')} aria-hidden>
      {cover.length && scale > 0 ? (
        <span className="design-cover__row" style={{ gap }}>
          {cover.map((c, i) => {
            const f = frames[i];
            return (
              <span key={c.key} className="design-cover__frame" style={{ width: c.width * scale, height: c.height * scale }}>
                {f && full && files ? (
                  <iframe
                    title=""
                    tabIndex={-1}
                    sandbox="allow-same-origin"
                    srcDoc={canvasFrameDocument(f, full.kit, (r) => files.get(r))}
                    width={c.width}
                    height={c.height}
                    style={{ transform: `scale(${scale})` }}
                  />
                ) : null}
              </span>
            );
          })}
        </span>
      ) : cover.length ? null : (
        <Icon name="frame" size={size === 'xl' ? 16 : 14} />
      )}
    </span>
  );
});

// ---------------------------------------------------------------------------
// The card a design gets in its thread's chat

type DesignEvent = Extract<CrewEvent, { type: 'design' }>;

/** An agent made a design or put frames on it: its title, how many frames, a small cover; opens it. */
export function DesignCard({ event }: { event: DesignEvent }) {
  useDesignList();
  const summary = useDesigns((s) => s.list?.[event.designId]);
  const wrote = event.frames.length;
  return (
    <button type="button" className="doc-card design-card cr-focusable" onClick={() => navigate({ name: 'design', designId: event.designId })}>
      <span className="design-card__text">
        <span className="doc-card__kicker">
          <Icon name="frame" size={12} />
          Design
          {summary ? ` · ${frameCount(summary.frameCount)}` : ''}
        </span>
        <span className="doc-card__title">{summary?.title ?? event.title}</span>
        {wrote ? <span className="doc-card__excerpt">{wrote === 1 ? '1 frame added or changed' : `${wrote} frames added or changed`}</span> : null}
        <span className="doc-card__read">Open</span>
      </span>
      {summary?.cover.length ? <DesignCover design={summary} size="lg" /> : null}
    </button>
  );
}
