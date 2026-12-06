import { useEffect, useMemo, useState } from 'react';
import type { Thread } from '@crew/protocol';
import { Button, Icon, NavItem, Panel, Text } from '@crew/ui';
import { closedBoardList, loadClosedBoards, navigate, personName, sameEmail, setBoardsScope, useApp, type BoardsScope } from '../store';
import { BoardCover, BoardsPanel, pinCount } from './Boards';
import { PersonFace, age, reopen, useNow } from './common';
import { LibraryColumns, LibraryHeader, LibraryLayoutControl, moveLibraryFocus, useLibraryLayout } from './Library';

/** Open boards, newest first; with a team server, yours or the ones others made, as picked in the sidebar. */
function boardsOf(threads: Record<string, Thread>, me: string | null, scope: Exclude<BoardsScope, 'closed'>): Thread[] {
  return Object.values(threads)
    .filter((t) => t.board && (!me || scope === 'all' || (scope === 'mine') === sameEmail(t.createdBy, me)))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Boards: every open board, as Docs lists docs. A board opens on its own page. Whose boards is picked
 * in the sidebar, and so is New board (the + beside its title).
 */
export function BoardsView() {
  const scope = useApp((s) => s.boardsScope);
  return scope === 'closed' ? <ClosedBoardsView /> : <OpenBoardsView scope={scope} />;
}

function OpenBoardsView({ scope }: { scope: Exclude<BoardsScope, 'closed'> }) {
  const threads = useApp((s) => s.threads);
  const me = useApp((s) => s.me);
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

/**
 * Boards › Closed: every closed board (asked of the server, so none is lost past the newest done
 * threads), each with Reopen. A closed board still opens, to look at; its ⋯ reopens it too.
 */
function ClosedBoardsView() {
  const me = useApp((s) => s.me);
  const threads = useApp((s) => s.threads);
  const done = useApp((s) => s.done);
  const closedBoards = useApp((s) => s.closedBoards);
  const closing = useApp((s) => s.closing);
  const now = useNow(60_000);
  const [error, setError] = useState('');
  useEffect(() => {
    void loadClosedBoards().then(
      () => setError(''),
      (err: Error) => setError(err.message),
    );
  }, []);
  // One being closed (its Undo still showing) is not closed yet.
  const shown = useMemo(() => closedBoardList({ threads, done, closedBoards }).filter((b) => !closing[b.id]), [threads, done, closedBoards, closing]);
  return (
    <Panel as="main" className="pane-main library">
      <div className="pane-scroll">
        <LibraryHeader title="Closed boards" count={shown.length} />
        {error ? (
          <div className="library-empty library-empty--center">
            <Text tone="secondary" role="alert">
              Closed boards could not be loaded: {error}
            </Text>
          </div>
        ) : shown.length === 0 ? (
          <div className="library-empty library-empty--center">
            <Icon name="pin" size={16} />
            <Text tone="secondary">{closedBoards ? 'No closed boards. A board you close from its ⋯ menu waits here, ready to reopen.' : 'Loading…'}</Text>
          </div>
        ) : (
          <div className="library-list" onKeyDown={moveLibraryFocus}>
            <LibraryColumns who={me ? 'Owner' : undefined} when="Closed" />
            {shown.map((b) => (
              <div key={b.id} className="library-row">
                <button type="button" className="library-row__open cr-focusable" data-library-open onClick={() => navigate({ name: 'thread', threadId: b.id })}>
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
                <span className="library-row__actions">
                  <Button size="slim" onClick={() => reopen(b.id)}>
                    Reopen
                  </Button>
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}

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
  // The newest, in the scope the page shows (as Docs' Recent); the newest of all beside Closed.
  const recent = useMemo(() => boardsOf(threads, me, me && scope !== 'closed' ? scope : 'all'), [threads, me, scope]);
  const onBoards = view.name === 'boards';
  const onOpen = onBoards && scope !== 'closed';
  const pick = (next: BoardsScope) => {
    onSelect?.();
    setBoardsScope(next);
    navigate({ name: 'boards' });
  };
  const count = (n: number) => (n ? <span className="sidebar-nav-count numeric">{n}</span> : null);
  return (
    <>
      <section className="sidebar-group" aria-label="Whose boards">
        <NavItem icon="board" label="All boards" selected={onOpen && (!me || scope === 'all')} suffix={count(counts.all)} onClick={() => pick('all')} />
        {me ? (
          <>
            <NavItem icon="user" label="Yours" selected={onOpen && scope === 'mine'} suffix={count(counts.mine)} onClick={() => pick('mine')} />
            <NavItem icon="agents" label="Shared with you" selected={onOpen && scope === 'shared'} suffix={count(counts.shared)} onClick={() => pick('shared')} />
          </>
        ) : null}
        <NavItem icon="checkCircle" label="Closed" selected={onBoards && scope === 'closed'} onClick={() => pick('closed')} />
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
