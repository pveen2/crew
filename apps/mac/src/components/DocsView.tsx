import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import type { DocSummary } from "@crew/protocol";
import {
  BlockStack,
  Button,
  ContextMenu,
  Icon,
  Panel,
  PanelHeader,
  SegmentedControl,
  Spinner,
  Text,
  cx,
  toast,
} from "@crew/ui";
import {
  isMyDoc,
  isNewDoc,
  loadDoc,
  loadDocs,
  openDoc,
  setDocThreadArchived,
  setDocsScope,
  useApp,
} from "../store";
import { Markdown, RoleFace, age, useNow } from "./common";
import { prepareHtml } from "./PreviewPanel";
import { DocShareButton } from "./ShareDialog";

/**
 * Docs: everything agents made, as a shelf of previews. One card per thread (its newest version),
 * newest first, under Today / This week / This month / Earlier. Opening a card reads the doc in its
 * thread. Share is on the card; a right-click (or ⌘⌫) removes it from the page, with Undo. Mine /
 * Team shows on a team server only.
 */
export function DocsView() {
  const docs = useApp((s) => s.docs);
  const seen = useApp((s) => s.docsSeen);
  const me = useApp((s) => s.me);
  const scope = useApp((s) => s.docsScope);
  const now = useNow(60_000);

  const [loadError, setLoadError] = useState(false);
  const reload = useCallback(() => {
    setLoadError(false);
    loadDocs().catch(() => setLoadError(true));
  }, []);
  useEffect(reload, [reload]);

  const cards = useMemo(() => {
    const byThread = new Map<string, DocSummary[]>();
    for (const d of Object.values(docs ?? {})) {
      if (d.archivedAt || (me && scope === "mine" && !isMyDoc(d, me))) continue;
      const g = byThread.get(d.threadId);
      if (g) g.push(d);
      else byThread.set(d.threadId, [d]);
    }
    return [...byThread.values()]
      .map((versions) => {
        // A thread's versions, newest made first (showing an old one again does not make it newer).
        versions.sort(
          (a, b) => b.createdAt - a.createdAt || b.shownAt - a.shownAt,
        );
        return {
          doc: versions[0]!,
          versions,
          shownAt: Math.max(...versions.map((v) => v.shownAt)),
        };
      })
      .sort((a, b) => b.shownAt - a.shownAt);
  }, [docs, me, scope]);

  const groups = useMemo(() => {
    const out: Array<{ label: string; cards: typeof cards }> = [];
    for (const c of cards) {
      const label = groupLabel(c.shownAt, now);
      const last = out.at(-1);
      if (last?.label === label) last.cards.push(c);
      else out.push({ label, cards: [c] });
    }
    return out;
  }, [cards, now]);

  return (
    <Panel as="main" className="pane-main">
      <PanelHeader>
        <Text as="h1" variant="headingSm" className="list-title">
          Docs
        </Text>
        {cards.length ? (
          <span className="docs-count numeric">{cards.length}</span>
        ) : null}
        <span className="cr-spacer" />
        {me ? (
          <SegmentedControl
            label="Whose docs"
            value={scope}
            onValueChange={setDocsScope}
            items={[
              { value: "mine", label: "Mine" },
              { value: "team", label: "Team" },
            ]}
          />
        ) : null}
      </PanelHeader>
      <div className="pane-scroll">
        {docs === null && loadError ? (
          <BlockStack gap="200" inlineAlign="start" className="list-empty">
            <Text tone="secondary">Couldn’t load Docs.</Text>
            <Button onClick={reload}>Retry</Button>
          </BlockStack>
        ) : docs === null ? (
          <div className="list-empty">
            <Spinner label="Loading docs" />
          </div>
        ) : cards.length === 0 ? (
          <div className="docs-empty">
            <Icon name="gallery" size={16} />
            <Text tone="secondary">
              {me && scope === "mine" && Object.keys(docs).length
                ? "None from your threads yet. Team shows everyone’s."
                : "Docs and pages agents make show up here."}
            </Text>
          </div>
        ) : (
          <div className="docs-page" onKeyDown={moveFocus}>
            {groups.map((g) => (
              <section
                key={g.label}
                className="docs-group"
                aria-label={g.label}
              >
                <h2 className="docs-group__label">{g.label}</h2>
                <div className="docs-grid">
                  {g.cards.map((c) => {
                    const unread = c.versions.find((v) => isNewDoc(v, seen));
                    return (
                      <DocCard
                        key={c.doc.threadId}
                        doc={c.doc}
                        open={unread ?? c.doc}
                        unread={Boolean(unread)}
                        versions={c.versions.length}
                        shownAt={c.shownAt}
                        now={now}
                      />
                    );
                  })}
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
  if (ts >= today.getTime()) return "Today";
  if (ts >= today.getTime() - 6 * DAY) return "This week";
  if (ts >= today.getTime() - 29 * DAY) return "This month";
  return "Earlier";
}

/** Arrow keys move between cards, row by row as the grid lays them out. */
function moveFocus(e: KeyboardEvent<HTMLDivElement>) {
  const step = {
    ArrowLeft: -1,
    ArrowRight: 1,
    ArrowUp: "up",
    ArrowDown: "down",
  }[e.key];
  if (!step || e.metaKey || e.altKey || e.ctrlKey) return;
  const cards = [
    ...e.currentTarget.querySelectorAll<HTMLElement>(".docs-card__open"),
  ];
  const at = cards.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  let next: HTMLElement | undefined;
  if (typeof step === "number") next = cards[at + step];
  else {
    // The card above or below: the nearest one in the next row, by where it sits on screen.
    const from = cards[at]!.getBoundingClientRect();
    const rows = cards.filter((c) => {
      const r = c.getBoundingClientRect();
      return step === "down"
        ? r.top > from.bottom - 1
        : r.bottom < from.top + 1;
    });
    const rowTop =
      step === "down"
        ? Math.min(...rows.map((c) => c.getBoundingClientRect().top))
        : Math.max(...rows.map((c) => c.getBoundingClientRect().top));
    next = rows
      .filter((c) => c.getBoundingClientRect().top === rowTop)
      .sort(
        (a, b) =>
          Math.abs(a.getBoundingClientRect().left - from.left) -
          Math.abs(b.getBoundingClientRect().left - from.left),
      )[0];
  }
  if (!next) return;
  e.preventDefault();
  next.focus();
  next.scrollIntoView({ block: "nearest" });
}

/** Off the Docs page, with a moment to take it back. The doc itself stays in its thread and in search. */
function removeFromDocs(doc: DocSummary) {
  const failed = (err: Error) =>
    toast.error({ title: "Couldn’t remove the doc", description: err.message });
  setDocThreadArchived(doc, true).then(
    () =>
      toast({
        title: "Removed from Docs",
        description: `${doc.title}. It’s still in its thread and in search.`,
        action: {
          label: "Undo",
          onAction: () =>
            void setDocThreadArchived(doc, false).catch((err: Error) =>
              toast.error({
                title: "Couldn’t bring it back",
                description: err.message,
              }),
            ),
        },
      }),
    failed,
  );
}

function DocCard({
  doc,
  open,
  unread,
  versions,
  shownAt,
  now,
}: {
  doc: DocSummary;
  open: DocSummary;
  unread: boolean;
  versions: number;
  shownAt: number;
  now: number;
}) {
  // Share asks the server whether the doc has a link, so it comes only once the card is hovered or focused.
  const [armed, setArmed] = useState(false);
  const arm = () => setArmed(true);
  return (
    <ContextMenu
      label={doc.title}
      items={[
        { label: "Open", onSelect: () => void openDoc(open) },
        {
          label: "Remove from Docs",
          shortcut: "mod+backspace",
          destructive: true,
          separated: true,
          onSelect: () => removeFromDocs(doc),
        },
      ]}
    >
      <div className="docs-card" onPointerEnter={arm} onFocus={arm}>
        <button
          type="button"
          className="docs-card__open cr-focusable"
          onClick={() => void openDoc(open)}
          onKeyDown={(e) => {
            if (e.key === "Backspace" && e.metaKey && !e.altKey && !e.ctrlKey) {
              e.preventDefault();
              // The card goes: focus moves to the next one (else the one before), so the keys keep working.
              const cards = [
                ...document.querySelectorAll<HTMLElement>(".docs-card__open"),
              ];
              const at = cards.indexOf(e.currentTarget);
              (cards[at + 1] ?? cards[at - 1])?.focus();
              removeFromDocs(doc);
            }
          }}
          title={doc.title}
        >
          <DocThumb doc={doc} />
          <span className="docs-card__meta">
            {doc.agent ? (
              <RoleFace role={doc.agent} size="xs" decorative />
            ) : (
              <Icon name="document" size={13} />
            )}
            <span className="docs-card__text">
              <span className="docs-card__title">
                <span className="docs-card__title-text">{doc.title}</span>
                {unread ? <span className="cr-dot" aria-label="New" /> : null}
              </span>
              <span className="docs-card__sub">
                {doc.threadTitle || "Untitled thread"}
                {versions > 1 ? ` · ${versions} versions` : ""} ·{" "}
                {age(shownAt, now)}
              </span>
            </span>
          </span>
        </button>
        {armed ? (
          <span className="docs-card__share">
            <DocShareButton summary={doc} />
          </span>
        ) : null}
      </div>
    </ContextMenu>
  );
}

/** Widths a doc is laid out at before it is scaled down into the card: a web page's, and a page of text's. */
const HTML_WIDTH = 800;
const MARKDOWN_WIDTH = 720;

/**
 * The doc itself, scaled down: an HTML doc in a sandboxed frame (no scripts), Markdown in the
 * app's reading style. Loads once the card scrolls near the view, and fades in when it is ready.
 */
function DocThumb({ doc }: { doc: DocSummary }) {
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
      (entries) => entries.some((e) => e.isIntersecting) && setNear(true),
      { rootMargin: "400px 0px" },
    );
    io.observe(el);
    return () => {
      ro.disconnect();
      io.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!near) return;
    let live = true;
    setFailed(false);
    loadDoc(doc.id)
      .then(async (d) => {
        if (d.format === "html") {
          const html = await prepareHtml(d.content, d.threadId);
          if (live) setContent({ id: d.id, html });
        } else if (live) setContent({ id: d.id, markdown: d.content });
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [near, doc.id]);

  const ready = content?.id === doc.id ? content : null;
  const width = ready?.markdown !== undefined ? MARKDOWN_WIDTH : HTML_WIDTH;
  const scale = boxWidth / width;
  const [shown, setShown] = useState(false);
  useEffect(() => setShown(false), [doc.id]);
  return (
    <div className="docs-thumb" aria-hidden>
      <div ref={box} className="docs-thumb__sheet">
        {ready && scale > 0 ? (
          <div
            className={cx(
              "docs-thumb__scaled",
              (shown || ready.markdown !== undefined) &&
                "docs-thumb__scaled--shown",
            )}
            style={{ width, transform: `scale(${scale})` }}
          >
            {ready.html !== undefined ? (
              <iframe
                title=""
                tabIndex={-1}
                sandbox=""
                srcDoc={ready.html}
                loading="lazy"
                onLoad={() => setShown(true)}
              />
            ) : (
              <Markdown
                text={ready.markdown!}
                className="md--doc doc-page docs-thumb__md"
              />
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
