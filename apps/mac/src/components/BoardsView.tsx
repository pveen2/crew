import { useMemo } from 'react';
import type { Thread } from '@crew/protocol';
import { Icon, NavItem, Panel, Text } from '@crew/ui';
import { navigate, personName, sameEmail, setBoardsScope, useApp, type BoardsScope } from '../store';
import { BoardCover, BoardsPanel, pinCount } from './Boards';
import { PersonFace, age, useNow } from './common';
import { LibraryColumns, LibraryHeader, LibraryLayoutControl, moveLibraryFocus, useLibraryLayout } from './Library';

/** Open boards, newest first; with a team server, yours or the ones others made, as picked in the sidebar. */
function boardsOf(threads: Record<string, Thread>, me: string | null, scope: BoardsScope): Thread[] {
  return Object.values(threads)
    .filter((t) => t.board && (!me || scope === 'all' || (scope === 'mine') === sameEmail(t.createdBy, me)))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Boards: every open board, as Docs lists docs. A board opens on its own page. Whose boards is picked
 * in the sidebar, and so is New board (the + beside its title).
 */
export function BoardsView() {
  const threads = useApp((s) => s.threads);
  const me = useApp((s) => s.me);
  const scope = useApp((s) => s.boardsScope);
  const now = useNow(60_000);
  const [layout, setLayout] = useLibraryLayout('boards');
  const shown = useMemo(() => boardsOf(threads, me, me ? scope : 'all'), [threads, me, scope]);
  const empty =
    me && scope === 'mine'
      ? 'You haven’t made a board yet.'
      : me && scope === 'shared'
        ? 'No boards from others yet.'
        : 'No boards yet. Hover an image or video in a doc and press Pin, or make one with the + beside Boards.';
  return (
    <Panel as="main" className="pane-main library">
      <div className="pane-scroll">
        <LibraryHeader title="Boards" count={shown.length} actions={<LibraryLayoutControl layout={layout} onLayout={setLayout} />} />
        {shown.length === 0 ? (
          <div className="library-empty library-empty--center">
            <Icon name="pin" size={16} />
            <Text tone="secondary">{empty}</Text>
          </div>
        ) : layout === 'list' ? (
          <div className="library-list library-list--no-actions" onKeyDown={moveLibraryFocus}>
            <LibraryColumns who={me ? 'Owner' : undefined} when="Updated" />
            {shown.map((b) => (
              <button key={b.id} type="button" className="library-row library-row__open cr-focusable" data-library-open onClick={() => navigate({ name: 'thread', threadId: b.id })}>
                <span className="library-row__thumb">
                  <BoardCover board={b} size="lg" surface="surface" />
                </span>
                <span className="library-row__text">
                  <span className="library-row__title">
                    <span className="library-row__title-text">{b.title}</span>
                  </span>
                  <span className="library-row__sub numeric">{pins(b)}</span>
                </span>
                {me ? <Owner board={b} me={me} /> : null}
                <span className="library-row__when numeric">{age(b.updatedAt, now)}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="library-grid" onKeyDown={moveLibraryFocus}>
            {shown.map((b) => (
              <button key={b.id} type="button" className="board-card cr-focusable" data-library-open onClick={() => navigate({ name: 'thread', threadId: b.id })}>
                <BoardCover board={b} size="xl" surface="surface" />
                <span className="board-card__meta">
                  {me && b.createdBy ? <PersonFace email={b.createdBy} size={18} decorative /> : null}
                  <span className="board-card__text">
                    <span className="board-card__title">{b.title}</span>
                    <span className="board-card__sub numeric">
                      {pins(b)} · {age(b.updatedAt, now)}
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

const pins = (b: Thread) => (b.pins?.count ? pinCount(b.pins.count) : 'No pins yet');

function Owner({ board, me }: { board: Thread; me: string }) {
  const name = useApp((s) => (board.createdBy ? personName(board.createdBy, s.people) : ''));
  return (
    <span className="library-row__who">
      {board.createdBy ? (
        <>
          <PersonFace email={board.createdBy} size={18} decorative />
          <span>{sameEmail(board.createdBy, me) ? 'You' : name}</span>
        </>
      ) : null}
    </span>
  );
}

/** The sidebar beside Boards: whose boards the page shows (team server), then the boards themselves. */
export function BoardsSidebar({ onSelect }: { onSelect?: () => void }) {
  const view = useApp((s) => s.view);
  const me = useApp((s) => s.me);
  const scope = useApp((s) => s.boardsScope);
  const threads = useApp((s) => s.threads);
  const counts = useMemo(
    () => ({ all: boardsOf(threads, me, 'all').length, mine: boardsOf(threads, me, 'mine').length, shared: boardsOf(threads, me, 'shared').length }),
    [threads, me],
  );
  // The newest, in the scope the page shows (as Docs' Recent).
  const recent = useMemo(() => boardsOf(threads, me, me ? scope : 'all'), [threads, me, scope]);
  const onBoards = view.name === 'boards';
  const pick = (next: BoardsScope) => {
    onSelect?.();
    setBoardsScope(next);
    navigate({ name: 'boards' });
  };
  const count = (n: number) => (n ? <span className="sidebar-nav-count numeric">{n}</span> : null);
  return (
    <>
      <section className="sidebar-group" aria-label="Whose boards">
        <NavItem icon="board" label="All boards" selected={onBoards && (!me || scope === 'all')} suffix={count(counts.all)} onClick={() => pick('all')} />
        {me ? (
          <>
            <NavItem icon="user" label="Yours" selected={onBoards && scope === 'mine'} suffix={count(counts.mine)} onClick={() => pick('mine')} />
            <NavItem icon="agents" label="Shared with you" selected={onBoards && scope === 'shared'} suffix={count(counts.shared)} onClick={() => pick('shared')} />
          </>
        ) : null}
      </section>
      {recent.length ? (
        <>
          <div className="sidebar-section">
            <span>Recent</span>
          </div>
          <BoardsPanel
            boards={recent}
            selectedId={view.name === 'thread' ? view.threadId : undefined}
            onOpen={(id) => {
              onSelect?.();
              navigate({ name: 'thread', threadId: id });
            }}
          />
        </>
      ) : null}
    </>
  );
}
