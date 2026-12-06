import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { Icon, SegmentedControl, Text, TextField } from '@crew/ui';

/**
 * Docs and Boards share one page: a title with its count and (Docs) search, then a bar
 * (tabs, and the grid / list switch), then the rows or the cards. Who they are from is picked in the
 * sidebar, as in a file browser.
 */

export type LibraryLayout = 'list' | 'grid';

/** List or grid, kept per page on this device. */
export function useLibraryLayout(page: 'docs' | 'boards' | 'designs'): [LibraryLayout, (next: LibraryLayout) => void] {
  const key = `crew.${page}.layout`;
  const [layout, setLayout] = useState<LibraryLayout>(() => {
    try {
      return localStorage.getItem(key) === 'grid' ? 'grid' : 'list';
    } catch {
      return 'list';
    }
  });
  const set = (next: LibraryLayout) => {
    setLayout(next);
    try {
      localStorage.setItem(key, next);
    } catch {
      /* kept for this session */
    }
  };
  return [layout, set];
}

export function LibraryHeader({
  title,
  count,
  query,
  onQuery,
  searchLabel,
  actions,
}: {
  title: string;
  count: number;
  /** Leave these out for a page without search. */
  query?: string;
  onQuery?: (q: string) => void;
  searchLabel?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="library-head cr-drag">
      <Text as="h1" variant="headingLg" className="library-head__title" tabIndex={-1}>
        {title}
      </Text>
      {count ? <span className="library-head__count numeric">{count}</span> : null}
      <span className="cr-spacer" />
      {onQuery && searchLabel ? (
        <TextField
          className="library-head__search"
          label={searchLabel}
          icon="search"
          placeholder={searchLabel}
          value={query ?? ''}
          onChange={onQuery}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query) {
              e.preventDefault();
              onQuery('');
            }
          }}
        />
      ) : null}
      {actions}
    </div>
  );
}

type LibraryLayoutProps = { layout: LibraryLayout; onLayout: (next: LibraryLayout) => void };

export function LibraryBar({ children, layout, onLayout }: LibraryLayoutProps & { children?: ReactNode }) {
  return (
    <div className="library-bar">
      {children}
      <span className="cr-spacer" />
      <LibraryLayoutControl layout={layout} onLayout={onLayout} />
    </div>
  );
}

export function LibraryLayoutControl({ layout, onLayout }: LibraryLayoutProps) {
  return (
    <SegmentedControl
      label="View"
      value={layout}
      onValueChange={onLayout}
      items={[
        { value: 'grid', label: <LayoutIcon icon="gallery" name="Grid" /> },
        { value: 'list', label: <LayoutIcon icon="list" name="List" /> },
      ]}
    />
  );
}

function LayoutIcon({ icon, name }: { icon: 'gallery' | 'list'; name: string }) {
  return (
    <span className="library-bar__view" title={name}>
      <Icon name={icon} size={14} />
      <span className="cr-visually-hidden">{name}</span>
    </span>
  );
}

/** The list's column names, over the rows. */
export function LibraryColumns({ who, when }: { who?: string; when: string }) {
  return (
    <div className="library-cols" aria-hidden>
      <span className="library-cols__name">Name</span>
      {who ? <span className="library-cols__who">{who}</span> : null}
      <span className="library-cols__when">{when}</span>
      <span className="library-cols__actions" />
    </div>
  );
}

/** Up and down (or left and right in the grid) move between the page's items, by where they sit. */
export function moveLibraryFocus(e: KeyboardEvent<HTMLElement>) {
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: 'up', ArrowDown: 'down' }[e.key];
  if (!step || e.metaKey || e.altKey || e.ctrlKey) return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-library-open]')];
  const at = items.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  let next: HTMLElement | undefined;
  if (typeof step === 'number') next = items[at + step];
  else {
    // The item above or below: the nearest one in the next row, by where it sits on screen.
    const from = items[at]!.getBoundingClientRect();
    const rows = items.filter((c) => {
      const r = c.getBoundingClientRect();
      return step === 'down' ? r.top > from.bottom - 1 : r.bottom < from.top + 1;
    });
    const tops = rows.map((c) => c.getBoundingClientRect().top);
    const rowTop = step === 'down' ? Math.min(...tops) : Math.max(...tops);
    next = rows
      .filter((c) => Math.abs(c.getBoundingClientRect().top - rowTop) < 4)
      .sort((a, b) => Math.abs(a.getBoundingClientRect().left - from.left) - Math.abs(b.getBoundingClientRect().left - from.left))[0];
  }
  if (!next) return;
  e.preventDefault();
  next.focus();
  next.scrollIntoView({ block: 'nearest' });
}

/** Does a title (or a second text) hold every word of the search? */
export function matchesQuery(query: string, ...texts: Array<string | null | undefined>): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = texts.filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}
