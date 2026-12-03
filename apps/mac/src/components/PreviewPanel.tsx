import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { DocSummary } from '@crew/protocol';
import { Button, Icon, IconButton, InlineStack, Panel, PanelHeader, Text, Tip, toast } from '@crew/ui';
import tokensCss from '@crew/ui/tokens.css?raw';
import documentCss from '@crew/ui/document.css?raw';
import { attachmentDataUrl, closePreview, ensureDoc, loadDocs, markDocSeen, openBlankTab, openExternal, openUrl, selectPreview, togglePreview, updateWebPreview, useApp, type BrowserExtension, type PreviewDoc } from '../store';
import { Markdown, RoleFace, ago, useRoleLabel } from './common';
import { DocShareButton } from './ShareDialog';
import { usePageNotes } from './PageNotes';
import { DocNotes } from './DocNotes';
import { FILE_ATTR, PinLayer } from './Boards';

/** What every HTML document gets first: the Crew tokens and the document look. */
const DOCUMENT_CSS = `${tokensCss}\n${documentCss}`;

/** show_preview documents plus subagent results opened from a card, oldest first. */
/** A thread's documents. With `openOnly`, the tabs the owner closed are left out. */
export function usePreviewDocs(threadId: string, openOnly = false): PreviewDoc[] {
  const data = useApp((s) => s.details[threadId]);
  const extra = useApp((s) => s.extraPreviews[threadId]);
  const closed = useApp((s) => (openOnly ? s.closedPreviews[threadId] : undefined));
  return useMemo(() => {
    const fromEvents: PreviewDoc[] = (data?.events ?? []).flatMap((e) =>
      e.type === 'preview'
        ? [{ id: e.previewId, title: e.title, format: e.format, content: e.content, artifactId: e.artifactId, from: data?.sessions[e.sessionId]?.role ?? '', ts: e.ts }]
        : [],
    );
    return [...fromEvents, ...(extra ?? [])].filter((d) => !closed?.[d.id]).sort((a, b) => a.ts - b.ts);
  }, [data, extra, closed]);
}

/** "GM · 46m ago" above a document, with a quick Copy Markdown action for Markdown docs. */
function DocSourceBar({ doc, children }: { doc: PreviewDoc; children?: ReactNode }) {
  const fromLabel = useRoleLabel(doc.from ?? '');
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current); }, []);
  useEffect(() => {
    setCopied(false);
  }, [doc.id]);

  const copyMarkdown = () => {
    void navigator.clipboard
      ?.writeText(doc.content)
      .then(() => {
        setCopied(true);
        if (timer.current !== null) clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => toast.error({ title: 'Could not copy document' }));
  };

  return (
    <InlineStack gap="250" paddingBlock="300" paddingInline="400" className="preview-bar">
      <InlineStack gap="150" grow className="preview-source">
        {doc.from ? <RoleFace role={doc.from} size="xs" /> : null}
        <Text as="span" variant="bodyLg" tone="secondary" truncate>
          {fromLabel ? `${fromLabel} · ` : ''}
          {ago(doc.ts)}
        </Text>
      </InlineStack>
      {doc.format === 'markdown' && doc.content ? (
        <Button size="slim" variant="tertiary" icon={copied ? 'check' : 'copy'} onClick={copyMarkdown}>
          {copied ? 'Copied' : 'Copy'}
        </Button>
      ) : null}
      {children}
    </InlineStack>
  );
}

/** The doc behind a page, loading the list of docs the first time it is needed (Share needs it). */
function useDocSummary(artifactId: string | undefined): DocSummary | undefined {
  const loaded = useApp((s) => s.docs !== null);
  const summary = useApp((s) => (artifactId ? s.docs?.[artifactId] : undefined));
  useEffect(() => {
    if (artifactId && !loaded) void loadDocs().catch(() => undefined);
  }, [artifactId, loaded]);
  // Not in the list (it changed since it loaded): fetch this one doc.
  useEffect(() => {
    if (artifactId && loaded && !summary) void ensureDoc(artifactId).catch(() => undefined);
  }, [artifactId, loaded, summary]);
  return summary;
}

/** Share, in the page's header: a read-only link for a team member. The only action on a doc. */
function DocShare({ doc }: { doc: PreviewDoc }) {
  const summary = useDocSummary(doc.artifactId);
  return summary ? <DocShareButton summary={summary} /> : null;
}

/** The Electron <webview> methods the browser tab uses. */
interface WebviewElement extends HTMLWebViewElement {
  getURL(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  stop(): void;
  loadURL(url: string): Promise<void>;
  getWebContentsId(): number;
  getTitle(): string;
}

/** "ads.meta.com", "https://…" or "glossier ads" → a URL to load. */
function toUrl(input: string): string {
  const text = input.trim();
  const valid = (url: string) => {
    try {
      return Boolean(new URL(url).hostname);
    } catch {
      return false;
    }
  };
  if (/^https?:\/\//i.test(text) && valid(text)) return text;
  if (/^[^\s]+\.[a-z]{2,}(\/|$)/i.test(text) && valid(`https://${text}`)) return `https://${text}`;
  // Anything else (also a half-typed "https://") is a search.
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

/** A badge colour from an extension: a CSS colour, or [r, g, b, a] as chrome.action takes it. */
function badgeColor(color: unknown) {
  if (Array.isArray(color) && color.length >= 3) return `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${(color[3] ?? 255) / 255})`;
  return typeof color === 'string' ? color : undefined;
}

/**
 * The buttons of the extensions added in Settings → Browser tab (1Password), after the address. A click
 * opens the extension's popup under its button, for this tab. Nothing until one is added.
 */
function ExtensionButtons({ view, active }: { view: RefObject<WebviewElement | null>; active: boolean }) {
  const host = window.crewHost;
  const [tabId, setTabId] = useState<number | null>(null);
  const [items, setItems] = useState<BrowserExtension[]>([]);
  // The tab's id, once its page is attached.
  useEffect(() => {
    const el = view.current;
    if (!el) return;
    const ready = () => {
      try {
        setTabId(el.getWebContentsId());
      } catch {}
    };
    ready();
    el.addEventListener('dom-ready', ready);
    return () => el.removeEventListener('dom-ready', ready);
  }, [view]);
  useEffect(() => {
    if (!host?.browserExtensions || tabId == null) return;
    let live = true;
    const load = () =>
      void host.browserExtensions!(tabId)
        .then((list) => live && setItems(list.filter((e) => e.action)))
        .catch(() => undefined);
    load();
    const off = host.onBrowserExtensionsChanged?.(load);
    return () => {
      live = false;
      off?.();
    };
  }, [host, tabId]);
  // The tab on screen is the one an extension's popup reads and fills.
  useEffect(() => {
    if (active && tabId != null) void host?.browserTabActive?.(tabId);
  }, [host, active, tabId]);
  if (tabId == null) return null;
  return (
    <>
      {items.map((e) => {
        const action = e.action!;
        return (
          <Tip key={e.id} content={action.title}>
            <button
              type="button"
              aria-label={action.title}
              className="cr-icon-button web-extension"
              onClick={(ev) => {
                const r = ev.currentTarget.getBoundingClientRect();
                void host?.openBrowserExtensionPopup?.(e.id, tabId, { x: r.x, y: r.y, width: r.width, height: r.height });
              }}
            >
              {action.icon ? <img src={action.icon} alt="" width={16} height={16} /> : <Icon name="more" size={14} />}
              {action.badge ? (
                <span className="web-extension__badge" style={{ background: badgeColor(action.badgeColor) }}>
                  {action.badge}
                </span>
              ) : null}
            </button>
          </Tip>
        );
      })}
    </>
  );
}

/**
 * A browser tab: back, forward, reload, the address, Comment and "open in browser", above the page.
 * Comment (C) pins notes on the page and sends them to the thread (PageNotes.tsx).
 */
function WebDoc({
  doc,
  threadId,
  hidden = false,
  askSessionId,
  onAsked,
}: {
  doc: PreviewDoc;
  threadId: string;
  hidden?: boolean;
  askSessionId?: string;
  onAsked?: () => void;
}) {
  const ref = useRef<WebviewElement>(null);
  const notes = usePageNotes({ view: ref, threadId, tabId: doc.id, sessionId: askSessionId, active: !hidden, onSent: onAsked });
  // Load the first URL once; later navigation is the page's own, and `content` only remembers it.
  const [src] = useState(doc.content);
  const [address, setAddress] = useState(doc.content);
  // Typed in the address field and not gone yet: a page changing its own URL does not overwrite it.
  const editing = useRef(false);
  const pageUrl = () => {
    try {
      return ref.current?.getURL() || address;
    } catch {
      return address;
    }
  };
  const [nav, setNav] = useState({ back: false, forward: false, loading: true });

  useEffect(() => {
    const view = ref.current;
    if (!view) return;
    const sync = () => {
      const url = view.getURL();
      if (!editing.current) setAddress(url);
      setNav((n) => ({ ...n, back: view.canGoBack(), forward: view.canGoForward() }));
      if (/^https?:/.test(url)) updateWebPreview(threadId, doc.id, { content: url });
    };
    // A new page: the old page's favicon goes until this one reports its own.
    const navigated = (e: Event) => {
      sync();
      if ((e as Event & { isMainFrame?: boolean }).isMainFrame !== false) updateWebPreview(threadId, doc.id, { icon: undefined });
    };
    const title = (e: Event) => updateWebPreview(threadId, doc.id, { title: (e as Event & { title: string }).title });
    const icon = (e: Event) => {
      const url = (e as Event & { favicons: string[] }).favicons.find((f) => /^https:/i.test(f));
      if (url) updateWebPreview(threadId, doc.id, { icon: url });
    };
    const start = () => setNav((n) => ({ ...n, loading: true }));
    const stop = () => setNav((n) => ({ ...n, loading: false }));
    view.addEventListener('did-navigate', navigated);
    view.addEventListener('did-navigate-in-page', sync);
    view.addEventListener('page-title-updated', title);
    view.addEventListener('page-favicon-updated', icon);
    view.addEventListener('did-start-loading', start);
    view.addEventListener('did-stop-loading', stop);
    return () => {
      view.removeEventListener('did-navigate', navigated);
      view.removeEventListener('did-navigate-in-page', sync);
      view.removeEventListener('page-title-updated', title);
      view.removeEventListener('page-favicon-updated', icon);
      view.removeEventListener('did-start-loading', start);
      view.removeEventListener('did-stop-loading', stop);
    };
  }, [threadId, doc.id]);

  return (
    <div className="web-tab" hidden={hidden}>
      <InlineStack gap="100" paddingBlock="200" paddingInline="400" className="preview-bar">
        <IconButton icon="chevronLeft" label="Back" iconSize={14} disabled={!nav.back} onClick={() => ref.current?.goBack()} />
        <IconButton icon="chevronRight" label="Forward" iconSize={14} disabled={!nav.forward} onClick={() => ref.current?.goForward()} />
        <IconButton
          icon={nav.loading ? 'close' : 'reload'}
          label={nav.loading ? 'Stop loading' : 'Reload'}
          iconSize={14}
          onClick={() => (nav.loading ? ref.current?.stop() : ref.current?.reload())}
        />
        <form
          className="web-address"
          onSubmit={(e) => {
            e.preventDefault();
            const url = toUrl(address);
            editing.current = false;
            setAddress(url);
            void ref.current?.loadURL(url);
          }}
        >
          <input
            aria-label="Address"
            value={address}
            spellCheck={false}
            onChange={(e) => {
              editing.current = true;
              setAddress(e.target.value);
            }}
            onFocus={(e) => e.target.select()}
            onKeyDown={(e) => {
              // Esc: what was typed goes, the page's address comes back.
              if (e.key !== 'Escape' || !editing.current) return;
              e.preventDefault();
              editing.current = false;
              setAddress(pageUrl());
            }}
            onBlur={() => {
              // Left without going: the field shows where the page is again.
              if (!editing.current) return;
              editing.current = false;
              setAddress(pageUrl());
            }}
          />
        </form>
        <ExtensionButtons view={ref} active={!hidden} />
        {notes.button}
        <IconButton
          icon="arrowUpRight"
          label="Open in browser"
          iconSize={14}
          onClick={() => void window.crewHost?.openExternal?.(pageUrl() || doc.content)}
        />
      </InlineStack>
      <div className={`doc-frame web-frame${notes.commenting ? ' is-commenting' : ''}`}>
        {/* allowpopups as a string: React drops `true` on an attribute it does not know. Popups become new tabs (main.cjs). */}
        <webview ref={ref} src={src} partition="persist:crew-browser" {...({ allowpopups: 'true' } as object)} />
        {notes.layer}
      </div>
    </div>
  );
}

/** A new browser tab: just the address field. Once a URL is in, the tab becomes a WebDoc. */
function BlankTab({ doc, threadId, hidden = false }: { doc: PreviewDoc; threadId: string; hidden?: boolean }) {
  const [address, setAddress] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!hidden) input.current?.focus();
  }, [hidden]);
  return (
    <div className="web-tab" hidden={hidden}>
      <InlineStack gap="100" paddingBlock="200" paddingInline="400" className="preview-bar">
        <form
          className="web-address"
          onSubmit={(e) => {
            e.preventDefault();
            if (!address.trim()) return;
            const url = toUrl(address);
            let title = url;
            try {
              title = new URL(url).hostname.replace(/^www\./, '');
            } catch {}
            updateWebPreview(threadId, doc.id, { content: url, title });
          }}
        >
          <input
            ref={input}
            aria-label="Address"
            placeholder="Search or type a URL"
            value={address}
            spellCheck={false}
            onChange={(e) => setAddress(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Escape') return;
              if (address) {
                e.preventDefault();
                setAddress('');
              } else {
                e.currentTarget.blur();
              }
            }}
          />
        </form>
      </InlineStack>
      <div className="doc-frame web-frame web-frame--blank">
        <Text as="p" variant="bodySm" tone="tertiary">
          Type a URL or search query above to browse alongside this thread.
        </Text>
      </div>
    </div>
  );
}

/** `attachments/<file>` (or `./attachments/<file>`): a thread image an agent put in a document. */
const ATTACHMENT_SRC = /^(?:\.\/)?attachments\/([\w][\w.-]*)$/;

/** A shared doc's image or video as a data: URL, from the link's own files (no sign-in). */
async function sharedDataUrl(token: string, file: string): Promise<string> {
  const res = await fetch(`/s/${token}/files/${encodeURIComponent(file)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the image'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Get an agent's HTML document ready for the sandboxed frame:
 * - Crew's tokens and document styles go first in <head>, so it looks like the app unless the
 *   agent styled it itself (the defaults have no specificity; see @crew/ui document.css).
 * - Thread images and videos (`attachments/<file>`: the owner's uploads, and screenshots and media
 *   files agents kept) become data: URLs. The frame has no origin and cannot fetch from the conductor itself.
 *   A shared doc (shareToken) gets them from its link instead: its reader is not signed in.
 * - Web links open as new tabs (the browser tab in the panel), never inside the frame: most sites
 *   refuse to be framed and the preview would go blank. Links within the report (#section) stay.
 */
export async function prepareHtml(html: string, threadId: string | undefined, shareToken?: string, followApp = false): Promise<string> {
  const offline = shareToken !== undefined;
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  // An agent's page keeps the light look it was made with, also when Crew is dark. A visual in the
  // thread follows the app instead: its theme when one is picked, else the system's (tokens.css).
  const appTheme = document.documentElement.getAttribute('data-theme');
  if (!followApp) parsed.documentElement.setAttribute('data-theme', 'light');
  else if (appTheme) parsed.documentElement.setAttribute('data-theme', appTheme);
  else parsed.documentElement.removeAttribute('data-theme');
  // The page sends no referrer: the app's own URL can carry its token (development in a browser),
  // and a page could otherwise ask for it to go along with an image request.
  for (const el of parsed.querySelectorAll('meta[name="referrer" i]')) el.remove();
  for (const el of parsed.querySelectorAll('[referrerpolicy]')) el.removeAttribute('referrerpolicy');
  const noReferrer = parsed.createElement('meta');
  noReferrer.setAttribute('name', 'referrer');
  noReferrer.setAttribute('content', 'no-referrer');
  parsed.head.prepend(noReferrer);
  if (followApp) {
    // In the thread the page has no margin of its own and no background: the frame gives both.
    const fit = parsed.createElement('style');
    // Chat-sized text: a page's reading size (document.css) is for the doc view. In :where() and
    // before the page's own styles (Crew's go first, below), so the page's html rule still wins.
    fit.textContent =
      ':where(html){font-size:var(--cr-font-size-350);line-height:var(--cr-line-height-normal)}html,body{background:transparent!important;margin:0!important}body{padding:16px!important;max-width:none!important}';
    parsed.head.prepend(fit);
  }
  if (offline) {
    // A shared doc on the public page: it loads nothing from the network (no tracking pixels, and
    // no Crew URLs a signed-in reader's browser would fetch with their login). Its thread images are
    // inlined below, and inline images still show.
    const csp = parsed.createElement('meta');
    csp.setAttribute('http-equiv', 'Content-Security-Policy');
    csp.setAttribute('content', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:");
    parsed.head.prepend(csp);
  }
  // In the Mac app a named target (not _blank) lets main.cjs open preview links in the browser tab
  // without asking. Elsewhere (the web app, shared pages) they stay new tabs. noopener either way:
  // a named target would otherwise give the page a window.opener and reuse one tab for every link.
  // The URL is resolved as the browser would (URL parsing), against the page's <base> if any;
  // getAttribute also covers SVG links.
  const baseHref = parsed.querySelector('base[href]')?.getAttribute('href') ?? undefined;
  const resolve = (raw: string) => {
    try {
      return new URL(raw, baseHref && /^https?:/i.test(baseHref.trim()) ? baseHref.trim() : undefined).protocol;
    } catch {
      return '';
    }
  };
  for (const a of parsed.querySelectorAll('a[href], area[href]')) {
    if (!/^https?:$/.test(resolve(a.getAttribute('href') ?? ''))) continue;
    a.setAttribute('target', window.crewHost ? 'crew-preview' : '_blank');
    const rel = new Set((a.getAttribute('rel') ?? '').split(/\s+/).filter(Boolean));
    rel.add('noopener');
    a.setAttribute('rel', [...rel].join(' '));
  }
  const style = parsed.createElement('style');
  style.setAttribute('data-crew', '');
  style.textContent = DOCUMENT_CSS;
  parsed.head.prepend(style);

  // Pin trusts this marker (the thread file an element shows): only Crew sets it, never the page.
  for (const el of parsed.querySelectorAll(`[${FILE_ATTR}]`)) el.removeAttribute(FILE_ATTR);
  // Every place a thread image or video can go: <img src>, <video src/poster>, <source src/srcset>.
  const slots = (
    [
      ['img[src]', 'src'],
      ['video[src]', 'src'],
      ['video[poster]', 'poster'],
      ['source[src]', 'src'],
      ['source[srcset]', 'srcset'],
    ] as const
  ).flatMap(([sel, attr]) => [...parsed.querySelectorAll(sel)].map((el) => [el, attr] as const));
  await Promise.all(
    slots.map(async ([el, attr]) => {
      const file = ATTACHMENT_SRC.exec((el.getAttribute(attr) ?? '').trim())?.[1];
      if (!file) return;
      const missing = (why: string) => {
        if (el.tagName === 'IMG') el.setAttribute('alt', `${el.getAttribute('alt') ?? ''} (${why})`.trim());
        else el.setAttribute('title', why);
      };
      if (!threadId && !offline) return missing('image not available here');
      try {
        el.setAttribute(attr, offline ? await sharedDataUrl(shareToken, file) : await attachmentDataUrl(threadId!, file));
        // Pin (Boards.tsx) pins the thread's own file, not a copy of its bytes.
        if (!offline && attr !== 'poster') el.setAttribute(FILE_ATTR, file);
      } catch {
        missing(`image ${file} not found`);
      }
    }),
  );

  const dt = parsed.doctype;
  const doctype = dt
    ? `<!DOCTYPE ${dt.name}${dt.publicId ? ` PUBLIC "${dt.publicId}"` : ''}${dt.systemId ? `${dt.publicId ? '' : ' SYSTEM'} "${dt.systemId}"` : ''}>`
    : '<!DOCTYPE html>';
  return doctype + parsed.documentElement.outerHTML;
}

/**
 * An html visual drawn in the thread (show_preview with display "inline"): the page at full width,
 * as tall as it is, no scrolling of its own. The frame may be read by the app (to measure it) but
 * runs no scripts. Open shows it in the panel, with Share.
 */
export function InlineVisual({ threadId, previewId, title, content }: { threadId: string; previewId: string; title: string; content: string }) {
  const [ready, setReady] = useState<string | null>(null);
  const [height, setHeight] = useState(240);
  const frame = useRef<HTMLIFrameElement>(null);
  const theme = useApp((s) => s.theme);
  useEffect(() => {
    let live = true;
    void prepareHtml(content, threadId, undefined, true).then((html) => live && setReady(html));
    return () => {
      live = false;
    };
  }, [content, threadId, theme]);
  const observer = useRef<ResizeObserver | null>(null);
  // The body's own height, not the document's: that is never less than the frame, so it could only grow.
  const measure = () => {
    const body = frame.current?.contentDocument?.body;
    if (body) setHeight(Math.min(4000, Math.max(80, Math.ceil(body.getBoundingClientRect().height))));
  };
  // Once loaded, follow the page's size: a narrower thread wraps it taller, an opened <details> grows it.
  const onLoad = () => {
    measure();
    observer.current?.disconnect();
    const body = frame.current?.contentDocument?.body;
    if (!body || typeof ResizeObserver === 'undefined') return;
    observer.current = new ResizeObserver(measure);
    observer.current.observe(body);
  };
  useEffect(() => () => observer.current?.disconnect(), []);
  return (
    <figure className="inline-visual">
      <figcaption className="inline-visual__bar">
        <Text as="span" variant="bodySm" tone="secondary" truncate>
          {title}
        </Text>
        <IconButton icon="arrowUpRight" label="Open" size="sm" iconSize={14} onClick={() => selectPreview(threadId, previewId)} />
      </figcaption>
      {ready ? (
        <iframe
          ref={frame}
          title={title}
          className="inline-visual__frame"
          // Same origin only so the app can measure the page; without allow-scripts nothing in it runs.
          sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          srcDoc={ready}
          style={{ height }}
          onLoad={onLoad}
        />
      ) : (
        <div className="inline-visual__frame" style={{ height }} />
      )}
    </figure>
  );
}

// How far down each Markdown doc was read: back from the chat or another tab, it opens there again.
const docScrolls = new Map<string, number>();

/** Renders one document: Markdown, HTML in a sandboxed frame, or a web page. */
export function DocView({ doc, threadId, shareToken }: { doc: PreviewDoc; threadId?: string; /** On the public share page: the link's token. */ shareToken?: string }) {
  const [html, setHtml] = useState<{ id: string; source: string; ready: string } | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const frameBox = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const threadTitle = useApp((s) => (threadId ? (s.threads[threadId] ?? s.done[threadId] ?? s.details[threadId]?.thread)?.title : undefined));
  // In the app, a doc's images get Pin on hover; not on a public share page.
  const pinnable = Boolean(threadId) && shareToken === undefined;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = docScrolls.get(doc.id) ?? 0;
  }, [doc.id]);
  useEffect(() => {
    if (doc.format !== 'html') return;
    let live = true;
    void prepareHtml(doc.content, threadId, shareToken).then((ready) => live && setHtml({ id: doc.id, source: doc.content, ready }));
    return () => {
      live = false;
    };
  }, [doc.id, doc.format, doc.content, threadId, shareToken]);

  if (doc.format === 'web' && threadId) return <WebDoc key={doc.id} doc={doc} threadId={threadId} />;
  return (
    // Markdown reads as a page: no frame around it, one column at a comfortable line length.
    <div ref={frameBox} className={`doc-frame${doc.format === 'markdown' ? ' doc-frame--page' : ''}`}>
      {doc.format === 'html' ? (
        // Popups are allowed only so target="_blank" links reach the window-open handler, which opens them in the browser.
        // Rendered once its images are in, so the frame loads one time. In the app the frame is readable
        // (same origin, still no scripts), so Pin can find the image under the pointer.
        html?.id === doc.id && html.source === doc.content ? (
          <iframe
            ref={frame}
            title={doc.title}
            sandbox={pinnable ? 'allow-same-origin allow-popups allow-popups-to-escape-sandbox' : 'allow-popups allow-popups-to-escape-sandbox'}
            srcDoc={html.ready}
          />
        ) : null
      ) : (
        // A doc's web links open in the browser tab without the link prompt (as an HTML preview's do);
        // ⌘-click goes to the system browser.
        <div
          className="doc-scroll"
          ref={scroller}
          onScroll={(e) => docScrolls.set(doc.id, e.currentTarget.scrollTop)}
          onClick={(e) => {
            const a = (e.target as Element).closest?.('a[href]');
            if (!(a instanceof HTMLAnchorElement) || !/^https?:$/.test(a.protocol) || !window.crewHost) return;
            e.preventDefault();
            if (e.metaKey) openExternal(a.href);
            else openUrl(a.href);
          }}
        >
          <Markdown text={doc.content} className="md--doc doc-page" />
        </div>
      )}
      {pinnable && doc.format === 'html' ? (
        <PinLayer
          key={`${doc.id}:${html?.id ?? ''}`}
          frame={frame}
          layer={frameBox}
          source={{ threadId, threadTitle, docTitle: doc.title }}
        />
      ) : null}
    </div>
  );
}

/**
 * A document from the thread, read as a page in place of the chat: back to the thread, its name,
 * then a tab for every doc and browser page open in it, and Share. ⌘J slides the chat out on its left.
 */
export function DocPage({
  threadId,
  threadTitle,
  docs,
  chatShown,
  onToggleChat,
  askLabel,
  askSessionId,
  onAsked,
}: {
  threadId: string;
  threadTitle: string;
  docs: PreviewDoc[];
  chatShown: boolean;
  onToggleChat: () => void;
  /** Who a question about a passage goes to: the agent whose chat is on screen. */
  askLabel: string;
  /** That agent's session when it is not the lead's. */
  askSessionId?: string;
  /** A question was sent: show the chat, where the answer comes. */
  onAsked: () => void;
}) {
  const selected = useApp((s) => s.preview[threadId]);
  const doc = docs.find((d) => d.id === selected) ?? docs.at(-1);
  // A doc read here is no longer new on the Docs page.
  const readId = doc?.artifactId;
  useEffect(() => {
    if (readId) markDocSeen(readId);
  }, [readId]);
  // The chat hid with focus in it (its panel goes inert): focus comes back to the Chat button.
  const wasShown = useRef(chatShown);
  useEffect(() => {
    const hid = wasShown.current && !chatShown;
    wasShown.current = chatShown;
    if (!hid) return;
    const lost = document.activeElement === document.body || !!document.activeElement?.closest('.pane-chat-beside');
    if (lost) document.querySelector<HTMLElement>('.pane-doc [data-chat-toggle]')?.focus();
  }, [chatShown]);

  return (
    <Panel as="main" className="pane-main pane-doc" aria-label="Document">
      <PanelHeader size="lg">
        {/* In words, at the side the chat comes from. While it is out, its own ✕ hides it. */}
        {chatShown ? null : (
          <Tip content="Show the chat beside the doc" shortcut="mod+j">
            <Button size="slim" icon="chats" onClick={onToggleChat} data-chat-toggle="">
              Chat
            </Button>
          </Tip>
        )}
        <IconButton icon="chevronLeft" label="Back to the thread" shortcut="escape" onClick={() => togglePreview(false)} />
        <button type="button" className="doc-crumbs__thread cr-focusable" onClick={() => togglePreview(false)}>
          {threadTitle}
        </button>
        <DocTabs threadId={threadId} docs={docs} shownId={doc?.id} />
        {doc ? <DocShare doc={doc} /> : null}
      </PanelHeader>
      {/* Every browser tab stays mounted, hidden when another doc is shown, so its page and history survive. */}
      {docs
        .filter((d) => d.format === 'web')
        .map((d) =>
          d.content ? (
            <WebDoc key={d.id} doc={d} threadId={threadId} hidden={d.id !== doc?.id} askSessionId={askSessionId} onAsked={onAsked} />
          ) : (
            <BlankTab key={d.id} doc={d} threadId={threadId} hidden={d.id !== doc?.id} />
          ),
        )}
      {doc && doc.format !== 'web' ? (
        <>
          {/* A Markdown doc's source line sits in the page column, above the title. */}
          <div className={doc.format === 'markdown' ? 'doc-page-meta' : undefined}>
            <DocSourceBar doc={doc} />
          </div>
          {doc.format === 'html' ? (
            <DocView doc={doc} threadId={threadId} />
          ) : (
            // Passages can be selected and noted, like pins on a page (an HTML doc is in a sandboxed frame).
            <DocNotes key={doc.id} threadId={threadId} docId={doc.id} sessionId={askSessionId} docTitle={doc.title} lead={askLabel} onAsked={onAsked}>
              <DocView doc={doc} threadId={threadId} />
            </DocNotes>
          )}
        </>
      ) : null}
    </Panel>
  );
}

/** A tab's icon: the page's favicon, a link for a browser tab without one, else a document. */
function TabIcon({ doc }: { doc: PreviewDoc }) {
  // The icon that failed to load, not the tab: the next page's icon still shows.
  const [broken, setBroken] = useState<string | null>(null);
  // A new page (the icon cleared first) tries again, also an icon that failed before.
  if (!doc.icon && broken) setBroken(null);
  if (doc.icon && doc.icon !== broken) return <img className="doc-tab__favicon" src={doc.icon} alt="" referrerPolicy="no-referrer" onError={() => setBroken(doc.icon ?? null)} />;
  return <Icon name={doc.format === 'web' ? 'link' : 'document'} size={13} />;
}

/**
 * The doc page's tabs, oldest on the left like a browser: every doc and browser tab open in the
 * thread. Click shows one, × (or a middle click) closes it, + opens an empty browser tab.
 */
function DocTabs({ threadId, docs, shownId }: { threadId: string; docs: PreviewDoc[]; shownId?: string }) {
  const strip = useRef<HTMLDivElement>(null);
  // The tab on screen is never scrolled out of sight.
  useEffect(() => {
    strip.current?.querySelector<HTMLElement>('.doc-tab.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [shownId, docs.length]);
  const tabButtons = () => [...(strip.current?.querySelectorAll<HTMLButtonElement>('.doc-tab__main') ?? [])];
  const close = (id: string, byKeyboard = false) => {
    const at = docs.findIndex((d) => d.id === id);
    const next = docs[at + 1] ?? docs[at - 1];
    closePreview(threadId, id, id === shownId, next?.id);
    // Closed from the keyboard: focus goes to the tab that took its place, not to the page.
    if (byKeyboard && next) requestAnimationFrame(() => tabButtons()[docs.indexOf(next) - (docs.indexOf(next) > at ? 1 : 0)]?.focus());
  };
  // ← and → move between tabs, Home and End to the ends.
  const onKeyDown = (e: KeyboardEvent) => {
    const list = tabButtons();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const to = e.key === 'ArrowRight' ? at + 1 : e.key === 'ArrowLeft' ? at - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : null;
    if (to == null || !list[to]) return;
    e.preventDefault();
    list[to].focus();
  };
  return (
    <div className="doc-tabs">
      <div ref={strip} className="doc-tabs__strip" role="tablist" aria-label="Open tabs" onKeyDown={onKeyDown}>
        {docs.map((d) => {
          const active = d.id === shownId;
          return (
            <div key={d.id} className={`doc-tab${active ? ' is-active' : ''}`} title={d.format === 'web' && d.content ? `${d.title}\n${d.content}` : d.title}>
              <button
                type="button"
                role="tab"
                aria-selected={active}
                className="doc-tab__main cr-focusable"
                onClick={() => selectPreview(threadId, d.id)}
                onAuxClick={(e) => {
                  if (e.button === 1) close(d.id);
                }}
              >
                <TabIcon doc={d} />
                <span className="doc-tab__title">{d.title}</span>
              </button>
              <button type="button" className="doc-tab__close cr-focusable" aria-label={`Close ${d.title}`} onClick={(e) => close(d.id, e.detail === 0)}>
                <Icon name="close" size={11} />
              </button>
            </div>
          );
        })}
      </div>
      {/* Browser tabs are the Mac app's (Electron's <webview>). */}
      {window.crewHost ? (
        <IconButton icon="plus" label="New browser tab" shortcut="mod+t" iconSize={14} className="doc-tabs__new" onClick={() => openBlankTab(threadId)} />
      ) : null}
    </div>
  );
}

/** The thread's chat, slid out on the left of a document page. */
export function ChatBeside({ title, leaving, onClose, children }: { title: string; leaving?: boolean; onClose: () => void; children: ReactNode }) {
  const width = useApp((s) => s.previewWidth);
  return (
    <Panel
      as="aside"
      className={`pane-preview pane-chat-beside${leaving ? ' is-leaving' : ''}`}
      aria-label="Chat"
      // Sliding out: no focus or clicks inside it any more.
      inert={leaving || undefined}
      style={width ? { flex: `0 1 ${width}px` } : undefined}
    >
      <PanelHeader size="lg">
        {/* The thread's name: the doc's header has no room for it while the chat is out. */}
        <Text as="span" variant="bodyLg" weight="semibold" className="pane-chat-beside__title">
          {title}
        </Text>
        <span className="cr-spacer" />
        <IconButton icon="close" label="Hide the chat" shortcut="mod+j" iconSize={14} onClick={onClose} />
      </PanelHeader>
      {children}
    </Panel>
  );
}
