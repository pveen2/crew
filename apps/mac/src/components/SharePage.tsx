import { useEffect, useState } from 'react';
import { marked } from 'marked';
import type { SharedDoc, SharedItem, SharedThread } from '@crew/protocol';
import { BlockStack, Card, Icon, InlineStack, Shimmer, Text } from '@crew/ui';
import { Markdown } from './common';
import { DocView } from './PreviewPanel';

/**
 * A shared thread or doc (/s/<token>): read-only, without signing in. The conductor
 * serves this page outside Cloudflare Access; it only ever reads the snapshot
 * the link points at, never the API.
 */
export function SharePage({ token }: { token: string }) {
  const [thread, setThread] = useState<SharedThread | null>(null);
  const [doc, setDoc] = useState<SharedDoc | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    fetch(`/s/${token}/data`, { cache: 'no-store' })
      .then(async (res) => {
        const body = (await res.json()) as (SharedThread | SharedDoc) & { error?: string };
        if (!res.ok || body.error) throw new Error(body.error ?? 'This link does not work any more.');
        if (body.kind === 'doc') setDoc(body);
        else setThread(body);
        document.title = `${body.title} · ${body.team}`;
      })
      .catch((err: Error) => setError(err.message === 'Failed to fetch' ? 'Could not load this page.' : err.message));
  }, [token]);

  if (doc) return <SharedDocPage token={token} doc={doc} />;
  return (
    <div className="share-page cr-root">
      <header className="share-header">
        <div className="share-header__inner">
          {thread ? (
            <BlockStack gap="050">
              <Text variant="caption" tone="secondary">
                {thread.team} · shared {longDate(thread.sharedAt)} · read-only
              </Text>
              <Text as="h1" variant="headingLg" leading="tight">
                {thread.title}
              </Text>
            </BlockStack>
          ) : (
            <Text as="h1" variant="headingLg">
              {error ? 'Shared thread' : <Shimmer>Loading</Shimmer>}
            </Text>
          )}
        </div>
      </header>
      <main className="chat share-chat">
        {error ? (
          <InlineStack gap="200" blockAlign="center">
            <Icon name="alert" size={14} />
            <Text tone="secondary">{error}</Text>
          </InlineStack>
        ) : (
          thread?.items.map((item, i) => <SharedRow key={i} token={token} item={item} previous={thread.items[i - 1]} />)
        )}
      </main>
    </div>
  );
}

const longDate = (ts: number) => new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

/** A Markdown doc that opens with a top heading, after any blank lines or comments, read as Markdown renders it. */
function opensWithTitle(md: string): boolean {
  // Blank lines, comments and link definitions render nothing.
  const first = marked.lexer(md).find((t) => t.type !== 'space' && t.type !== 'def' && !(t.type === 'html' && /^\s*<!--[\s\S]*-->\s*$/.test(t.raw)));
  return first?.type === 'heading' && first.depth === 1 && first.text.trim() !== '';
}

/** An HTML doc that shows an h1 (not one in a <template>, hidden, in a closed <dialog>, or folded away in a closed <details>). */
const hasHeading = (html: string) =>
  [...new DOMParser().parseFromString(html, 'text/html').body.querySelectorAll('h1')].some(
    (h) => h.textContent?.trim() && !h.closest('[hidden], dialog:not([open]), details:not([open]) > :not(summary)'),
  );

/** A shared doc: the one version the link points at. */
function SharedDocPage({ token, doc }: { token: string; doc: SharedDoc }) {
  // Most docs open with their own title: then the header is one quiet line, not a second title.
  const ownTitle = doc.format === 'markdown' ? opensWithTitle(doc.content) : hasHeading(doc.content);
  return (
    <div className="share-page share-page--doc cr-root">
      <header className={`share-header${ownTitle ? ' share-header--slim' : ''}${ownTitle && doc.format !== 'markdown' ? ' share-header--page' : ''}`}>
        <div className="share-header__inner">
          <BlockStack gap="050">
            <Text variant="caption" tone="secondary">
              {doc.team} · {doc.agent} · shared {longDate(doc.sharedAt)} · read-only
            </Text>
            {ownTitle ? null : (
              <Text as="h1" variant="headingLg" leading="tight">
                {doc.title}
              </Text>
            )}
          </BlockStack>
        </div>
      </header>
      {doc.format === 'markdown' ? (
        <main className="chat share-chat">
          <Markdown text={doc.content} className="md--doc" />
        </main>
      ) : (
        <main className="share-doc-frame">
          <DocView doc={{ id: 'shared', title: doc.title, format: 'html', content: doc.content, from: doc.agent, ts: doc.sharedAt }} shareToken={token} />
        </main>
      )}
    </div>
  );
}

function SharedRow({ token, item, previous }: { token: string; item: SharedItem; previous?: SharedItem }) {
  // Name the agent where its part of the conversation starts.
  const byAgent = (i?: SharedItem) => Boolean(i && (i.kind === 'doc' || i.from === 'agent'));
  const agentStarts = byAgent(item) && !byAgent(previous);
  const name = agentStarts && item.agent ? (
    <Text variant="caption" weight="medium" tone="secondary">
      {item.agent}
    </Text>
  ) : null;

  if (item.kind === 'doc') {
    return (
      <BlockStack gap="100">
        {name}
        <Card padded className="share-doc">
          <BlockStack gap="200">
            <InlineStack gap="200" blockAlign="center">
              <Icon name="document" size={14} />
              <Text as="span" variant="bodyLg" weight="medium">
                {item.title}
              </Text>
            </InlineStack>
            {item.content ? (
              <Markdown text={item.content} />
            ) : (
              <Text variant="bodySm" tone="secondary">
                {item.format === 'html' ? 'A page' : 'A document'}, not included in the link.
              </Text>
            )}
          </BlockStack>
        </Card>
      </BlockStack>
    );
  }
  if (item.from === 'person') {
    // Name a person where their messages start, once more than one person wrote.
    const named = item.name && !(previous?.kind === 'message' && previous.from === 'person' && previous.name === item.name);
    return (
      <div className="owner-message">
        {named ? (
          <Text variant="caption" weight="medium" tone="secondary">
            {item.name}
          </Text>
        ) : null}
        <div className="bubble">
          {item.attachments?.length ? (
            <div className="share-images">
              {item.attachments.map((a) =>
                a.mime === 'application/pdf' ? (
                  <a key={a.file} className="share-file" href={`/s/${token}/files/${encodeURIComponent(a.file)}`} download={a.name}>
                    PDF · {a.name}
                  </a>
                ) : a.mime.startsWith('video/') ? (
                  <video key={a.file} src={`/s/${token}/files/${encodeURIComponent(a.file)}`} controls playsInline preload="metadata" aria-label={a.name} />
                ) : (
                  <img key={a.file} src={`/s/${token}/files/${encodeURIComponent(a.file)}`} alt={a.name} loading="lazy" />
                ),
              )}
            </div>
          ) : null}
          <Markdown text={item.text} />
        </div>
      </div>
    );
  }
  return (
    <BlockStack gap="100">
      {name}
      <Markdown text={item.text} />
    </BlockStack>
  );
}
