import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useNavSwipe } from './swipe';
import { Banner, BlockStack, Button, IconButton, InlineStack, Spinner, Text, Toasts } from '@crew/ui';
import { askOpenUrl, closeOpenTab, getState, isPhone, loadThread, navigate, newTabHere, openExternal, openShareDialog, openUrl, setSidebarWidth, toggleNav, toggleSidebar, useApp, useIsPhone, webApp } from './store';
import { closeWithUndo, formatList, isModKey, reopen } from './components/common';
import type { ConnectionStatus } from '@crew/protocol';
import { Sidebar } from './components/Sidebar';
import { PaneResizer } from './components/PaneResizer';
import { ServerLoginDialog } from './components/ServerLoginDialog';
import { LinkPrompt } from './components/LinkPrompt';
import { PaneErrorBoundary } from './components/PaneErrorBoundary';
import { loadDesign, useDesigns } from './designs';
import { AllThreadsView, DoneView, NewThreadView, StartingThreadView } from './components/Screens';
import { CommandPalette } from './components/CommandPalette';

// Route-level code splitting so heavy secondary workspaces don't delay initial boot & first paint.
const ThreadView = lazy(() => import('./components/ThreadView').then((m) => ({ default: m.ThreadView })));
const TeamView = lazy(() => import('./components/TeamView').then((m) => ({ default: m.TeamView })));
const DocsView = lazy(() => import('./components/DocsView').then((m) => ({ default: m.DocsView })));
const BoardsView = lazy(() => import('./components/BoardsView').then((m) => ({ default: m.BoardsView })));
const DesignsView = lazy(() => import('./components/Designs').then((m) => ({ default: m.DesignsView })));
const DesignCanvas = lazy(() => import('./components/DesignCanvas').then((m) => ({ default: m.DesignCanvas })));
const DesignMissing = lazy(() => import('./components/DesignCanvas').then((m) => ({ default: m.DesignMissing })));
const CreateView = lazy(() => import('./components/Create').then((m) => ({ default: m.CreateView })));
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const ShareDialog = lazy(() => import('./components/ShareDialog').then((m) => ({ default: m.ShareDialog })));
const DmView = lazy(() => import('./components/MessagesView').then((m) => ({ default: m.DmView })));
const NewMessageView = lazy(() => import('./components/MessagesView').then((m) => ({ default: m.NewMessageView })));

/** --cr-width-sidebar-rail: the icon rail, which the sidebar's resize handle leaves as it is. */
const SIDEBAR_RAIL = 48;
/** --cr-width-sidebar: the panel's width until it is dragged. */
const SIDEBAR_DEFAULT = 256;
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 480;
/** What a dragged sidebar leaves the page at least. */
const SIDEBAR_MIN_PAGE = 480;

/**
 * The dragged sidebar width as it fits this window: a width kept from a wider window shrinks to
 * leave the page its room (never below the default, which always fits), and grows back with it.
 * `max` is the same cap for the drag handle.
 */
function useSidebarWidth(width: number | null, phone: boolean): { width: number | null; max: number } {
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const max = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_DEFAULT, windowWidth - SIDEBAR_RAIL - SIDEBAR_MIN_PAGE));
  // A phone's drawer keeps the default.
  if (width == null || phone) return { width: null, max };
  return { width: Math.round(Math.max(SIDEBAR_MIN, Math.min(max, width))), max };
}

export function App() {
  const view = useApp((s) => s.view);
  const connection = useApp((s) => s.connection);
  const startError = useApp((s) => s.conductorStartError);
  const collapsed = useApp((s) => s.sidebarCollapsed);
  const keptSidebarWidth = useApp((s) => s.sidebarWidth);
  const shareDialog = useApp((s) => s.shareDialog);
  const navOpen = useApp((s) => s.navOpen);
  const phone = useIsPhone();
  const { width: sidebarWidth, max: sidebarMax } = useSidebarWidth(keptSidebarWidth, phone);
  const teamName = useApp((s) => s.teamName) || 'Crew';
  const signedOut = useApp((s) => s.signedOut);
  const [searching, setSearching] = useState(false);
  const workspace = useRef<HTMLDivElement>(null);
  const navToggleRef = useRef<HTMLButtonElement>(null);
  usePinWhileFolding(workspace, collapsed);
  // Warn when a connection the team uses is unavailable.
  const connections = useApp((s) => s.connections);
  const brokenAll = useMemo(() => connections.filter((c) => (c.status === 'signed_out' || c.status === 'missing') && c.usedBy.length > 0), [connections]);
  // "Not now" on that warning: that connection stays quiet until Crew opens again or it works again
  // (a later break warns anew). Another connection that breaks still shows.
  const [snoozed, setSnoozed] = useState<ReadonlySet<string>>(new Set());
  const keyOf = (c: { id: string; status: string }) => `${c.id}:${c.status}`;
  useEffect(() => {
    // Forgotten once that connection is seen working (or broken another way); a check that could not tell ('unknown') keeps it.
    const status = new Map(connections.map((c) => [c.id, c.status]));
    const keep = [...snoozed].filter((k) => {
      const [id, was] = k.split(':');
      const now = status.get(id as ConnectionStatus['id']);
      return now === undefined || now === 'unknown' || now === was;
    });
    if (keep.length !== snoozed.size) setSnoozed(new Set(keep));
  }, [connections]); // eslint-disable-line react-hooks/exhaustive-deps
  const broken = brokenAll.find((c) => !snoozed.has(keyOf(c)));

  useEffect(() => window.crewHost?.onOpenUrl?.(openUrl), []);
  useEffect(() => window.crewHost?.onAskUrl?.(askOpenUrl), []);
  // ⌘T (File → New Tab) opens a browser tab in the open thread.
  useEffect(() => window.crewHost?.onNewTab?.(newTabHere), []);
  // ⌘W closes the open doc or browser tab; with none open, the window.
  useEffect(
    () =>
      window.crewHost?.onCloseTab?.(() => {
        // Focus on a tab: it moves to the tab that takes its place.
        const inTabs = !!document.activeElement?.closest('.doc-tabs__strip');
        if (!closeOpenTab()) return void window.crewHost?.closeWindow?.();
        if (inTabs) requestAnimationFrame(() => document.querySelector<HTMLElement>('.doc-tab.is-active .doc-tab__main')?.focus());
      }),
    [],
  );
  // Search closes when the page changes under it (back/forward, a link, a notification).
  const viewKey = JSON.stringify(view);
  useEffect(() => setSearching(false), [viewKey]);
  useNavSwipe();

  // The web app: a web link would replace the app in its own window (on an iPhone
  // there is no way back); open it in a new tab instead.
  useEffect(() => {
    if (window.crewHost) return;
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a[href]');
      if (!(a instanceof HTMLAnchorElement) || e.defaultPrevented) return;
      if (!/^https?:$/.test(a.protocol) || a.origin === location.origin) return;
      e.preventDefault();
      openExternal(a.href);
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Signed out (web): the shortcuts would act on a Crew that is gone.
      if (getState().signedOut) return;
      // Escape closes the mobile navigation drawer when open and restores focus to its toggle.
      if (e.key === 'Escape' && !e.defaultPrevented && getState().navOpen && isPhone()) {
        e.preventDefault();
        toggleNav(false);
        requestAnimationFrame(() => navToggleRef.current?.focus());
        return;
      }
      const mod = isModKey(e) && !e.altKey;
      // ⌘N: a new thread. ⇧⌘N: a new message, when there are people to message (a team server).
      // Search closes too: on the same page, navigating changes nothing that would close it.
      if (mod && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        if (!e.shiftKey) {
          setSearching(false);
          navigate({ name: 'new' });
        } else if (getState().me) {
          setSearching(false);
          navigate({ name: 'message' });
        }
      }
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        if (e.repeat) return;
        // As the title-bar button: on a phone the sidebar opens over the page instead of folding.
        if (isPhone()) toggleNav();
        else toggleSidebar();
      }
      // ⌘,: Settings (standard macOS shortcut).
      if (mod && !e.shiftKey && e.key === ',') {
        e.preventDefault();
        setSearching(false);
        navigate({ name: 'settings' });
      }
      // ⌘⇧D: mark the open thread done (the same as its Mark done button, with Undo), or reopen a done one.
      // Not while a dialog (share, search…) is over the thread, nor while its Undo moment runs. Never a
      // board: it closes only with Close board, on purpose.
      if (mod && e.shiftKey && e.key.toLowerCase() === 'd') {
        const { view, threads, done, details, closing } = getState();
        const open = view.name === 'thread' ? (threads[view.threadId] ?? done[view.threadId] ?? details[view.threadId]?.thread) : undefined;
        if (view.name === 'thread' && !open?.board && !closing[view.threadId] && !document.querySelector('[role="dialog"], [role="alertdialog"]')) {
          const isDone = !threads[view.threadId] && (done[view.threadId] ?? details[view.threadId]?.thread)?.archived;
          if (threads[view.threadId] || isDone) {
            e.preventDefault();
            if (!e.repeat) (isDone ? reopen : closeWithUndo)(view.threadId);
          }
        }
      }
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!e.repeat) setSearching((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (signedOut) return <SignedOutPage team={teamName} leaving={signedOut === 'leaving'} />;

  return (
    <div className={`app cr-root ${window.crewHost ? 'in-electron' : 'in-browser'}${webApp ? ' web-app' : ''}${navOpen ? ' nav-open' : ''}${collapsed ? ' sidebar-folded' : ''}`}
      style={sidebarWidth ? ({ '--cr-width-sidebar': `${sidebarWidth}px` } as CSSProperties) : undefined}
    >
      {/* The window controls share the desktop pane headers' row. */}
      <header className="titlebar cr-drag">
        <span className="titlebar-lights" aria-hidden />
        <IconButton
          ref={navToggleRef}
          tone="dark"
          size="md"
          icon="sidebar"
          label={phone ? (navOpen ? 'Close navigation' : 'Open navigation') : collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-expanded={phone ? navOpen : !collapsed}
          shortcut="mod+b"
          // On a phone the sidebar opens over the page instead of folding.
          onClick={() => (isPhone() ? toggleNav() : toggleSidebar())}
        />
        <span className="titlebar-team">{teamName}</span>
        <span className="cr-spacer" />
        <IconButton tone="dark" size="md" icon="compose" label="New thread" shortcut="mod+n" className="titlebar-new" onClick={() => navigate({ name: 'new' })} />
      </header>
      <ServerLoginDialog />
      <LinkPrompt />
      <CommandPalette open={searching} onClose={() => setSearching(false)} />
      {shareDialog && (
        <Suspense fallback={null}>
          <ShareDialog threadId={shareDialog} onClose={() => openShareDialog(null)} />
        </Suspense>
      )}
      <Toasts />
      <div className="app-body">
      <Sidebar
        onSearch={() => {
          // On a phone the sidebar is a drawer: close it, so the search is not behind it.
          toggleNav(false);
          setSearching(true);
        }}
      />
      {!collapsed && !phone && (
        <PaneResizer
          target="before"
          className="pane-resizer--sidebar"
          label="Resize the sidebar"
          offset={SIDEBAR_RAIL}
          sized=".sidebar-panel"
          min={SIDEBAR_MIN}
          max={sidebarMax}
          minOther={0}
          onResize={setSidebarWidth}
          onReset={() => setSidebarWidth(null)}
        />
      )}
      {/* Always there on a phone so it can fade in, and follow a swipe (swipe.ts). */}
      <div className={`nav-backdrop${navOpen ? ' nav-backdrop--open' : ''}`} aria-hidden onClick={() => toggleNav(false)} />
      <div ref={workspace} className="workspace" inert={navOpen && phone}>
        {connection === 'offline' && (
          <Banner tone="caution" icon="wifiOff">
            {startError ?? (window.crewHost?.startConductor
              ? 'Crew is offline. You can start it from the sidebar.'
              : 'Crew is offline. It will reconnect automatically when available.')}
          </Banner>
        )}
        {connection === 'online' && broken && view.name !== 'settings' && (
          <Banner
            tone="caution"
            icon="alert"
            actions={
              <>
                <Button size="slim" onClick={() => navigate({ name: 'settings' })}>
                  Open Settings
                </Button>
                <Button size="slim" variant="plain" className="banner-dismiss" onClick={() => setSnoozed(new Set([...snoozed, keyOf(broken)]))}>
                  Not now
                </Button>
              </>
            }
          >
            {broken.label} is not {broken.status === 'missing' ? 'installed' : 'signed in'}.{' '}
            {formatList(broken.usedBy)} can’t use {broken.label}.
          </Banner>
        )}
        <div className="panes">
          {/* A fresh view per route: a thread's scroll position relies on it. */}
          <PaneErrorBoundary resetKey={viewKey}>
          <Suspense fallback={null}>
          {view.name === 'new' && <NewThreadView key={view.role ?? ''} initialRole={view.role} />}
          {view.name === 'starting' && <StartingThreadView />}
          {view.name === 'done' && <DoneView />}
          {view.name === 'docs' && <DocsView />}
          {view.name === 'boards' && <BoardsView />}
          {view.name === 'designs' && <DesignsView />}
          {view.name === 'design' && <DesignRoute key={view.designId} designId={view.designId} />}
          {view.name === 'create' && <CreateView filter={view.filter} item={view.item} />}
          {view.name === 'all' && <AllThreadsView />}
          {view.name === 'team' && <TeamView />}
          {view.name === 'settings' && <SettingsView />}
          {view.name === 'thread' && <ThreadView key={view.threadId} threadId={view.threadId} sessionId={view.sessionId} />}
          {view.name === 'dm' && <DmView key={view.dmId} dmId={view.dmId} />}
          {view.name === 'message' && <NewMessageView initialTo={view.to} />}
          </Suspense>
          </PaneErrorBoundary>
        </div>
      </div>
      </div>
    </div>
  );
}

/**
 * A design's page: the design loads, then its thread, whose chat can slide out beside the artboard.
 * A thread that cannot be loaded (gone, or not yours) leaves the artboard on its own.
 */
function DesignRoute({ designId }: { designId: string }) {
  const design = useDesigns((s) => s.open[designId]);
  const error = useDesigns((s) => s.errors[designId]);
  const online = useApp((s) => s.connection === 'online');
  useEffect(() => {
    if (online) void loadDesign(designId);
  }, [designId, online]);
  const threadId = design?.threadId;
  const threadError = useApp((s) => (threadId ? s.loadErrors[threadId] : undefined));
  useEffect(() => {
    if (threadId && online && !getState().details[threadId]) void loadThread(threadId);
  }, [threadId, online]);
  if (!design) return <DesignMissing error={error} />;
  if (threadError) return <DesignCanvas design={design} chatShown onToggleChat={() => undefined} threadTitle={design.threadTitle} />;
  return <ThreadView key={design.threadId} threadId={design.threadId} design={design} />;
}

/**
 * Folding the sidebar (⌘B) animates its width. Left alone, the page beside it would re-lay itself
 * out on every frame: text rewraps, the Docs grid changes its number of columns halfway and every
 * card rescales. Instead the page takes its final width at once: one layout, then only motion.
 * Folding, the page rides the sidebar's edge; opening, it stays put and the sidebar moves in.
 */
function usePinWhileFolding(ref: RefObject<HTMLDivElement | null>, collapsed: boolean) {
  // The fold state last laid out: only a change animates (not the first render, nor Strict Mode's replay).
  const was = useRef(collapsed);
  useLayoutEffect(() => {
    if (was.current === collapsed) return;
    was.current = collapsed;
    const el = ref.current;
    // On a phone the sidebar is a drawer over the page; with reduced motion nothing animates.
    if (!el || isPhone() || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const sidebar = el.parentElement?.querySelector<HTMLElement>('.sidebar');
    if (!sidebar) return;
    // Where the sidebar is now (mid-way, if ⌘B came again before it finished) and where it ends.
    const css = getComputedStyle(el);
    const rail = parseFloat(css.getPropertyValue('--cr-width-sidebar-rail')) || 48;
    const panel = parseFloat(css.getPropertyValue('--cr-width-sidebar')) || 256;
    const end = rail + (collapsed ? 0 : panel);
    const width = el.getBoundingClientRect().width + sidebar.getBoundingClientRect().width - end;
    el.style.setProperty('--workspace-pinned-width', `${width}px`);
    el.classList.add('workspace--pinned');
    el.classList.toggle('workspace--pinned-open', !collapsed);
    let timer = 0;
    const done = () => {
      clearTimeout(timer);
      sidebar.removeEventListener('transitionend', onEnd);
      sidebar.removeEventListener('transitioncancel', onCancel);
      window.removeEventListener('resize', done);
      el.classList.remove('workspace--pinned', 'workspace--pinned-open');
      el.style.removeProperty('--workspace-pinned-width');
    };
    const onEnd = (e: TransitionEvent) => {
      if (e.target === sidebar && (e.propertyName === 'flex-basis' || e.propertyName === 'width')) done();
    };
    sidebar.addEventListener('transitionend', onEnd);
    // Cut short by grabbing its edge to resize mid-way: the page follows again at once. (A fold
    // reversed by ⌘B also cancels, but the new fold's own transition still ends normally.)
    const onCancel = () => {
      if (sidebar.parentElement?.querySelector('.pane-resizer--sidebar.is-active')) done();
    };
    sidebar.addEventListener('transitioncancel', onCancel);
    // The window resized mid-way: the final width is no longer known, so the page just follows again.
    window.addEventListener('resize', done);
    // In case the transition never ends (interrupted, or the window was hidden): its longest duration, and a bit.
    const ms = Math.max(0, ...getComputedStyle(sidebar).transitionDuration.split(',').map((d) => parseFloat(d) * (d.trim().endsWith('ms') ? 1 : 1000)));
    timer = window.setTimeout(done, ms + 200);
    return done;
  }, [collapsed, ref]);
}

/** The web app after Sign out. Sign in goes through the login again, which can be another account. */
function SignedOutPage({ team, leaving }: { team: string; leaving: boolean }) {
  return (
    <div className="signed-out cr-root">
      <BlockStack gap="400" inlineAlign="center" className="signed-out__box">
        <span className="brand-tile signed-out__brand" aria-hidden>
          {team.slice(0, 1).toUpperCase()}
        </span>
        <BlockStack gap="150" inlineAlign="center">
          <InlineStack gap="200" blockAlign="center">
            {leaving ? <Spinner size={14} label="Signing out" /> : null}
            <Text variant="headingLg">{leaving ? 'Signing out…' : 'Signed out'}</Text>
          </InlineStack>
          <Text tone="secondary">{leaving ? `Signing you out of ${team}.` : `You are signed out of ${team}.`}</Text>
        </BlockStack>
        {/* Only once the logout went through: before that, the old login would still let you in. */}
        <Button variant="primary" disabled={leaving} onClick={() => location.replace('/')}>
          Sign in
        </Button>
      </BlockStack>
    </div>
  );
}
