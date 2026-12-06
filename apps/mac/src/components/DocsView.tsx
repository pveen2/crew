import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { DocSummary } from '@crew/protocol';
import { BlockStack, Button, ContextMenu, Icon, NavItem, Panel, Spinner, Tabs, Text, cx, toast } from '@crew/ui';
import { isMyDoc, isNewDoc, loadDoc, loadDocs, navigate, openDoc, removeDocThread, restoreDocs, setDocsScope, useApp, type DocsScope } from '../store';
import { Markdown, MoreMenu, RoleFace, age, isModKey, useNow, useRoleLabels, roleLabel } from './common';
import { LibraryBar, LibraryColumns, LibraryHeader, matchesQuery, moveLibraryFocus, useLibraryLayout } from './Library';
import { prepareHtml } from './PreviewPanel';
import { DocShareButton } from './ShareDialog';

/** Docs pages (Markdown) or web pages (HTML), or both. */
type Kind = 'all' | 'markdown' | 'html';

interface DocGroup {
  /** The newest version: the one the row shows, opens and shares. */
  doc: DocSummary;
  versions: DocSummary[];
  shownAt: number;
}

/** One entry per thread (its newest version), newest shown first, in the scope picked in the sidebar. */
function useDocGroups(): DocGroup[] | null {
  const docs = useApp((s) => s.docs);
  const me = useApp((s) => s.me);
  const scope = useApp((s) => s.docsScope);
  return useMemo(() => (docs ? groupDocs(docs, me, scope) : null), [docs, me, scope]);
}

function groupDocs(docs: Record<string, DocSummary>, me: string | null, scope: DocsScope): DocGroup[] {
  const byThread = new Map<string, DocSummary[]>();
  for (const d of Object.values(docs)) {
    if (d.archivedAt || (me && scope === 'mine' && !isMyDoc(d, me))) continue;
    const g = byThread.get(d.threadId);
    if (g) g.push(d);
    else byThread.set(d.threadId, [d]);
  }
  return [...byThread.values()]
    .map((versions) => {
      // A thread's versions, newest made first (showing an old one again does not make it newer).
      versions.sort((a, b) => b.createdAt - a.createdAt || b.shownAt - a.shownAt);
      return { doc: versions[0]!, versions, shownAt: Math.max(...versions.map((v) => v.shownAt)) };
    })
    .sort((a, b) => b.shownAt - a.shownAt);
}

/**
 * Docs: everything agents made. One row (or card) per thread, its newest version, newest first.
 * Opening one reads the doc in its thread. Share and ⋯ are on the row; ⌘⌫ (or the menu) removes it
 * from the page, with Undo. Whose docs is picked in the sidebar; the tabs pick the kind.
 */
export function DocsView() {
  const docs = useApp((s) => s.docs);
  const seen = useApp((s) => s.docsSeen);
  const me = useApp((s) => s.me);
  const scope = useApp((s) => s.docsScope);
  const groups = useDocGroups();
  const now = useNow(60_000);
  const [layout, setLayout] = useLibraryLayout('docs');
  const [kind, setKind] = useState<Kind>('all');
  const [query, setQuery] = useState('');

  const [loadError, setLoadError] = useState(false);
  const reload = useCallback(() => {
    setLoadError(false);
    loadDocs().catch(() => setLoadError(true));
  }, []);
  useEffect(reload, [reload]);

  const shown = useMemo(
    () => (groups ?? []).filter((g) => (kind === 'all' || g.doc.format === kind) && matchesQuery(query, g.doc.title, g.doc.threadTitle)),
    [groups, kind, query],
  );
  const sections = useMemo(() => {
    const out: Array<{ label: string; items: DocGroup[] }> = [];
    for (const g of shown) {
      const label = groupLabel(g.shownAt, now);
      const last = out.at(-1);
      if (last?.label === label) last.items.push(g);
      else out.push({ label, items: [g] });
    }
    return out;
  }, [shown, now]);

  const unread = (g: DocGroup) => g.versions.some((v) => isNewDoc(v, seen));
  const empty =
    groups && groups.length === 0
      ? me && scope === 'mine' && Object.keys(docs ?? {}).length
        ? 'None from your threads yet. All docs, in the sidebar, shows everyone’s.'
        : 'Docs and pages agents make show up here.'
      : 'No docs match.';

  return (
    <Panel as="main" className="pane-main library">
      <div className="pane-scroll">
        <LibraryHeader title="Docs" count={shown.length} query={query} onQuery={setQuery} searchLabel="Search docs" />
        <LibraryBar layout={layout} onLayout={setLayout}>
          <Tabs
            label="Kind of doc"
            value={kind}
            onValueChange={setKind}
            items={[
              { value: 'all', label: 'All' },
              { value: 'markdown', label: 'Docs' },
              { value: 'html', label: 'Pages' },
            ]}
          />
        </LibraryBar>
        {docs === null && loadError ? (
          <BlockStack gap="200" inlineAlign="start" className="library-empty">
            <Text tone="secondary" role="alert">Couldn’t load Docs.</Text>
            <Button onClick={reload}>Retry</Button>
          </BlockStack>
        ) : docs === null ? (
          <div className="library-empty">
            <Spinner label="Loading docs" />
          </div>
        ) : shown.length === 0 ? (
          <div className="library-empty library-empty--center">
            <Icon name="gallery" size={16} />
            <Text tone="secondary">{empty}</Text>
          </div>
        ) : layout === 'list' ? (
          <div className="library-list" onKeyDown={moveLibraryFocus}>
            <LibraryColumns who="Made by" when="Shown" />
            {shown.map((g) => (
              <DocRow key={g.doc.threadId} group={g} unread={unread(g)} now={now} />
            ))}
          </div>
        ) : (
          <div className="docs-page" onKeyDown={moveLibraryFocus}>
            {sections.map((s) => (
              <section key={s.label} className="docs-group" aria-label={s.label}>
                <h2 className="docs-group__label">{s.label}</h2>
                <div className="docs-grid">
                  {s.items.map((g) => (
                    <DocCard key={g.doc.threadId} group={g} unread={unread(g)} now={now} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}

const DAY = 86_400_000;
function groupLabel(ts: number, now: number): string {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  if (ts >= today.getTime()) return 'Today';
  if (ts >= today.getTime() - 6 * DAY) return 'Last 7 days';
  if (ts >= today.getTime() - 29 * DAY) return 'Last 30 days';
  return 'Older';
}

/** Off the Docs page, with a moment to take it back. The doc itself stays in its thread and in search. */
function removeFromDocs(doc: DocSummary) {
  removeDocThread(doc).then(
    (removed) =>
      toast({
        title: 'Removed from Docs',
        description: `${doc.title.replace(/\.+$/, '')}. It’s still in its thread and in search.`,
        action: {
          label: 'Undo',
          // Every version that went, so the row comes back as it was.
          onAction: () => void restoreDocs(removed).catch((err: Error) => toast.error({ title: 'Couldn’t bring it back', description: err.message })),
        },
      }),
    (err: Error) => toast.error({ title: 'Couldn’t remove the doc', description: err.message }),
  );
}

/** Where the focus goes when an item leaves the page: the next one, else the one before, else the page's heading. */
function nextFocus(item: HTMLElement | null): HTMLElement | null {
  const items = [...document.querySelectorAll<HTMLElement>('[data-library-open]')];
  const at = item ? items.indexOf(item) : -1;
  return (at >= 0 ? (items[at + 1] ?? items[at - 1]) : undefined) ?? document.querySelector<HTMLElement>('.library-head__title');
}

/** What opening, the menu and ⌘⌫ do, the same on a row and a card. */
function useDocActions(group: DocGroup) {
  const { doc, versions } = group;
  const openRef = useRef<HTMLButtonElement>(null);
  const open = () =>
    void openDoc(
      doc,
      versions.map((v) => v.id),
    );
  // Removed from a menu: as it closes, focus goes to the next item rather than back to the ⋯ (or the
  // item) that is about to go, as ⌘⌫ does. Taken once, so a later close goes back as usual.
  const focusAfter = useRef<HTMLElement | null>(null);
  const finalFocus = () => {
    const target = focusAfter.current;
    focusAfter.current = null;
    return target;
  };
  const removeFromMenu = () => {
    focusAfter.current = nextFocus(openRef.current);
    removeFromDocs(doc);
  };
  const menu = [
    { label: 'Open', onSelect: open },
    { label: 'Remove from Docs', shortcut: 'mod+backspace', destructive: true, separated: true, onSelect: removeFromMenu },
  ];
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Backspace' && isModKey(e) && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      // Held down, the key repeats on the item that takes the focus next: one per press.
      if (e.repeat) return;
      // The item goes: focus moves to the next one (else the one before), so the keys keep working.
      nextFocus(e.currentTarget)?.focus();
      removeFromDocs(doc);
    }
  };
  // Share asks the server whether the doc has a link, so it comes only once the item is hovered or focused.
  const [armed, setArmed] = useState(false);
  const arm = () => setArmed(true);
  return { open, openRef, menu, finalFocus, onKeyDown, armed, arm };
}

function DocRow({ group, unread, now }: { group: DocGroup; unread: boolean; now: number }) {
  const { doc, versions, shownAt } = group;
  const { open, openRef, menu, finalFocus, onKeyDown, armed, arm } = useDocActions(group);
  const labels = useRoleLabels();
  return (
    <ContextMenu label={doc.title} items={menu} finalFocus={finalFocus}>
      <div className={cx('library-row', unread && 'library-row--unread')} onPointerEnter={arm} onFocus={arm}>
        <button ref={openRef} type="button" className="library-row__open cr-focusable" data-library-open onClick={open} onKeyDown={onKeyDown}>
          <span className="library-row__thumb">
            <DocThumb doc={doc} className="docs-thumb--row" />
          </span>
          <span className="library-row__text">
            <span className="library-row__title">
              <span className="library-row__title-text">{doc.title}</span>
              {unread ? <span className="cr-dot" role="img" aria-label="New" /> : null}
            </span>
            <span className="library-row__sub">
              {[doc.threadTitle && doc.threadTitle.trim() !== doc.title.trim() ? doc.threadTitle : null, versions.length > 1 ? `${versions.length} versions` : null]
                .filter(Boolean)
                .join(' · ') || (doc.format === 'html' ? 'Page' : 'Doc')}
            </span>
          </span>
          <span className="library-row__who">
            {doc.agent ? (
              <>
                <RoleFace role={doc.agent} size="xs" decorative />
                <span>{roleLabel(labels, doc.agent)}</span>
              </>
            ) : null}
          </span>
          <span className="library-row__when numeric">{age(shownAt, now)}</span>
        </button>
        <span className="library-row__actions">
          {armed ? <DocShareButton summary={doc} /> : null}
          <MoreMenu label="More" items={menu} finalFocus={finalFocus} />
        </span>
      </div>
    </ContextMenu>
  );
}

function DocCard({ group, unread, now }: { group: DocGroup; unread: boolean; now: number }) {
  const { doc, versions, shownAt } = group;
  const { open, openRef, menu, finalFocus, onKeyDown, armed, arm } = useDocActions(group);
  return (
    <ContextMenu label={doc.title} items={menu} finalFocus={finalFocus}>
      <div className="docs-card" onPointerEnter={arm} onFocus={arm}>
        <button ref={openRef} type="button" className="docs-card__open cr-focusable" data-library-open onClick={open} onKeyDown={onKeyDown}>
          <DocThumb doc={doc} />
          <span className="docs-card__meta">
            {doc.agent ? <RoleFace role={doc.agent} size="xs" decorative /> : <Icon name="document" size={13} />}
            <span className="docs-card__text">
              <span className="docs-card__title">
                <span className="docs-card__title-text">{doc.title}</span>
                {unread ? <span className="cr-dot" role="img" aria-label="New" /> : null}
              </span>
              <span className="docs-card__sub">
                {[doc.threadTitle && doc.threadTitle.trim() !== doc.title.trim() ? doc.threadTitle : null, versions.length > 1 ? `${versions.length} versions` : null, age(shownAt, now)]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
          </span>
        </button>
        <span className="docs-card__share">
          {armed ? <DocShareButton summary={doc} /> : null}
          <MoreMenu label="More" items={menu} finalFocus={finalFocus} />
        </span>
      </div>
    </ContextMenu>
  );
}

/** Widths a doc is laid out at before it is scaled down into the card: a web page's, and a page of text's. */
const HTML_WIDTH = 800;
const MARKDOWN_WIDTH = 720;

/**
 * The doc itself, scaled down: an HTML doc in a sandboxed frame (no scripts), Markdown in the
 * app's reading style. Loads once it scrolls near the view, and fades in when it is ready.
 */
function DocThumb({ doc, className }: { doc: DocSummary; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [boxWidth, setBoxWidth] = useState(0);
  const [content, setContent] = useState<{
    id: string;
    html?: string;
    markdown?: string;
  } | null>(null);
  const [failed, setFailed] = useState(false);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setBoxWidth(el.clientWidth);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNear(true);
          io.disconnect();
        }
      },
      { rootMargin: '400px 0px' },
    );
    io.observe(el);
    return () => {
      ro.disconnect();
      io.disconnect();
    };
  }, []);

  const theme = useApp((s) => s.theme);
  useEffect(() => {
    if (!near) return;
    let live = true;
    setFailed(false);
    loadDoc(doc.id)
      .then(async (d) => {
        if (d.format === 'html') {
          const html = await prepareHtml(d.content, d.threadId);
          if (live) setContent({ id: d.id, html });
        } else if (live) setContent({ id: d.id, markdown: d.content });
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [near, doc.id, theme]);

  const ready = content?.id === doc.id ? content : null;
  const width = ready?.markdown !== undefined ? MARKDOWN_WIDTH : HTML_WIDTH;
  const scale = boxWidth / width;
  const [shown, setShown] = useState(false);
  useEffect(() => setShown(false), [doc.id]);
  return (
    // Inert: links in a Markdown preview can't take the focus (or Enter) from the item around them.
    <div className={cx('docs-thumb', className)} aria-hidden inert>
      <div ref={box} className="docs-thumb__sheet">
        {ready && scale > 0 ? (
          <div className={cx('docs-thumb__scaled', (shown || ready.markdown !== undefined) && 'docs-thumb__scaled--shown')} style={{ width, transform: `scale(${scale})` }}>
            {ready.html !== undefined ? (
              <iframe title="" tabIndex={-1} sandbox="" srcDoc={ready.html} loading="lazy" onLoad={() => setShown(true)} />
            ) : (
              <Markdown text={ready.markdown!} className="md--doc doc-page docs-thumb__md" />
            )}
          </div>
        ) : failed ? (
          <span className="docs-thumb__icon">
            <Icon name="document" size={16} />
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** How many recent docs the sidebar lists under its filters. */
const RECENT_DOCS = 6;

/**
 * The sidebar beside Docs: whose docs the page shows (team server), then the newest ones, which open
 * in their thread.
 */
export function DocsSidebar({ onSelect }: { onSelect?: () => void }) {
  const view = useApp((s) => s.view);
  const me = useApp((s) => s.me);
  const scope = useApp((s) => s.docsScope);
  const docs = useApp((s) => s.docs);
  const openThread = useApp((s) => (s.view.name === 'thread' && (s.previewOpen || s.activeDoc) ? s.view.threadId : null));
  // Load docs when the Docs panel opens (or peeks on hover) before the Docs page has ever mounted.
  useEffect(() => {
    if (docs === null) void loadDocs().catch(() => {});
  }, [docs]);
  const counts = useMemo(() => (docs ? { team: groupDocs(docs, me, 'team').length, mine: groupDocs(docs, me, 'mine').length } : null), [docs, me]);
  const groups = useDocGroups();
  const onDocs = view.name === 'docs';
  const pick = (next: DocsScope) => {
    onSelect?.();
    setDocsScope(next);
    navigate({ name: 'docs' });
  };
  const count = (n: number | undefined) => (n ? <span className="sidebar-nav-count numeric">{n}</span> : null);
  return (
    <>
      <section className="sidebar-group" aria-label="Whose docs">
        {me ? (
          <>
            <NavItem icon="gallery" label="All docs" selected={onDocs && scope === 'team'} suffix={count(counts?.team)} onClick={() => pick('team')} />
            <NavItem icon="user" label="From your threads" selected={onDocs && scope === 'mine'} suffix={count(counts?.mine)} onClick={() => pick('mine')} />
          </>
        ) : (
          <NavItem
            icon="gallery"
            label="All docs"
            selected={onDocs}
            suffix={count(counts?.team)}
            onClick={() => {
              onSelect?.();
              navigate({ name: 'docs' });
            }}
          />
        )}
      </section>
      {groups?.length ? (
        <section className="sidebar-group" aria-label="Recent docs" data-section="docs">
          <div className="sidebar-section">
            <span>Recent</span>
          </div>
          {groups.slice(0, RECENT_DOCS).map((g) => (
            <NavItem
              key={g.doc.threadId}
              icon="document"
              label={g.doc.title}
              title={g.doc.title}
              selected={openThread === g.doc.threadId}
              onClick={() => {
                onSelect?.();
                void openDoc(
                  g.doc,
                  g.versions.map((v) => v.id),
                );
              }}
            />
          ))}
        </section>
      ) : null}
    </>
  );
}
