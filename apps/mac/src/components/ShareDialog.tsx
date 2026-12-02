import { useCallback, useEffect, useRef, useState } from 'react';
import { BlockStack, Button, InlineStack, Modal, Spinner, Text } from '@crew/ui';
import type { DocShare, DocSummary } from '@crew/protocol';
import { loadDocShare, loadThread, shareDoc, shareThread, unshareDoc, unshareThread, useApp } from '../store';
import { agoInSentence, useNow } from './common';

/**
 * Share a thread read-only. The link shows the thread as it was when shared (the
 * conversation with the lead, without tool calls); anyone with it can open it,
 * without signing in. Update takes a new snapshot, Stop sharing ends the link.
 * Only on a team server.
 */
export function ShareDialog({ threadId, onClose }: { threadId: string; onClose: () => void }) {
  const share = useApp((s) => s.shares[threadId]);
  const loadError = useApp((s) => s.loadErrors[threadId]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const now = useNow(30_000);

  // If opened (e.g. from ⌘K) before this thread's details loaded, load it so we don't spin forever.
  useEffect(() => {
    if (share !== undefined || loadError) return;
    void loadThread(threadId);
  }, [share, loadError, threadId]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const shownError = error || (share === undefined ? loadError : '');

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setError('Could not copy. Select the link and copy it.');
    }
  };

  return (
    <Modal open onClose={onClose} title="Share this thread" className="share-dialog">
      <BlockStack gap="400">
        {share === undefined ? (
          shownError ? null : <Spinner label="Loading" />
        ) : share ? (
          <>
            <Text tone="secondary">
              Anyone with the link can read the thread as it was {agoInSentence(share.sharedAt, now)}, without signing in. They cannot reply.
              New messages are not shared until you update the link.
            </Text>
            <InlineStack gap="200" blockAlign="center">
              <input className="share-url grow" readOnly value={share.url} onFocus={(e) => e.currentTarget.select()} aria-label="Share link" />
              <Button variant="primary" icon={copied ? 'check' : 'copy'} onClick={() => void copy(share.url)}>
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </InlineStack>
          </>
        ) : (
          <Text tone="secondary">
            Creates a read-only link to the thread as it is now: your messages, the agent’s answers, and its Markdown drafts. Tool calls and
            approvals are left out. Anyone with the link can read it without signing in.
          </Text>
        )}
        {shownError && (
          <Text tone="critical" role="alert">
            {shownError}
          </Text>
        )}
        <InlineStack gap="200" align="end">
          {share && (
            <Button variant="tertiary" className="share-stop" disabled={busy} onClick={() => void act(() => unshareThread(threadId))}>
              Stop sharing
            </Button>
          )}
          <span className="cr-spacer" />
          <Button variant="secondary" onClick={onClose}>
            Done
          </Button>
          {share === undefined && shownError ? (
            <Button variant="primary" onClick={() => void loadThread(threadId)}>
              Retry
            </Button>
          ) : null}
          {share === undefined ? null : share ? (
            <Button disabled={busy} icon="reload" onClick={() => void act(() => shareThread(threadId))}>
              Update to now
            </Button>
          ) : (
            <Button
              variant="primary"
              icon="link"
              disabled={busy}
              onClick={() => void act(async () => copy((await shareThread(threadId)).url))}
            >
              Create link
            </Button>
          )}
        </InlineStack>
      </BlockStack>
    </Modal>
  );
}

/**
 * Share a doc read-only (the doc's page in its thread). One link per doc: it shows the version that was shared,
 * and the owner can point it at the version that is open. Markdown and HTML docs only; only on a
 * team server.
 */
export function DocShareButton({ summary }: { summary: DocSummary }) {
  const sharing = useApp((s) => s.sharing);
  const [open, setOpen] = useState(false);
  // undefined while loading; 'failed' when it could not be loaded. Until it is known, the dialog
  // offers no Create link: the doc may already have a link, and that would point it here.
  const [share, setShare] = useState<DocShare | null | undefined | 'failed'>(undefined);
  const [retryCount, setRetryCount] = useState(0);
  const retry = useCallback(() => setRetryCount((n) => n + 1), []);
  useEffect(() => {
    if (!sharing) return;
    let live = true;
    setShare(undefined);
    loadDocShare(summary.id).then(
      (s) => live && setShare(s),
      () => live && setShare('failed'),
    );
    return () => {
      live = false;
    };
  }, [sharing, summary.id, retryCount]);
  if (!sharing || (summary.format !== 'markdown' && summary.format !== 'html')) return null;
  return (
    <>
      <Button
        size="slim"
        icon="link"
        aria-pressed={typeof share === 'object' && share !== null}
        onClick={() => {
          if (share === 'failed') retry();
          setOpen(true);
        }}
      >
        {typeof share === 'object' && share !== null ? 'Shared' : 'Share'}
      </Button>
      {open && <DocShareDialog summary={summary} share={share} onShare={setShare} onRetry={retry} onClose={() => setOpen(false)} />}
    </>
  );
}

function DocShareDialog({
  summary,
  share,
  onShare,
  onRetry,
  onClose,
}: {
  summary: DocSummary;
  share: DocShare | null | undefined | 'failed';
  onShare: (share: DocShare | null) => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const now = useNow(30_000);
  const known = share !== undefined && share !== 'failed';
  const link = known ? share : null;
  const other = Boolean(link && link.docId !== summary.id);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setError('Could not copy. Select the link and copy it.');
    }
  };

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const shareThis = () =>
    act(async () => {
      const next = await shareDoc(summary.id);
      onShare(next);
      if (!link) await copy(next.url);
    });

  return (
    <Modal open onClose={onClose} title="Share this doc" className="share-dialog">
      <BlockStack gap="400">
        {share === undefined ? (
          <Spinner label="Loading" />
        ) : share === 'failed' ? (
          <InlineStack gap="200" blockAlign="center">
            <Text tone="critical" role="alert" className="grow">
              Could not check whether this doc is shared.
            </Text>
            <Button size="slim" onClick={onRetry}>
              Retry
            </Button>
          </InlineStack>
        ) : link ? (
          <>
            <Text tone="secondary">
              {other
                ? `The link shows another version of this doc, shared ${agoInSentence(link.sharedAt, now)}. `
                : `Anyone with the link can read this version, shared ${agoInSentence(link.sharedAt, now)}, without signing in. `}
              Newer versions are not shared until you share them here; the link stays the same.
            </Text>
            <InlineStack gap="200" blockAlign="center">
              <input className="share-url grow" readOnly value={link.url} onFocus={(e) => e.currentTarget.select()} aria-label="Share link" />
              <Button variant="primary" icon={copied ? 'check' : 'copy'} onClick={() => void copy(link.url)}>
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </InlineStack>
          </>
        ) : (
          <Text tone="secondary">
            Creates a read-only link to this version of the doc. Anyone with the link can read it without signing in. The thread it came from
            is not shared.
          </Text>
        )}
        {error && (
          <Text tone="critical" role="alert">
            {error}
          </Text>
        )}
        <InlineStack gap="200" align="end">
          {link && (
            <Button
              variant="tertiary"
              className="share-stop"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await unshareDoc(summary.id);
                  onShare(null);
                })
              }
            >
              Stop sharing
            </Button>
          )}
          <span className="cr-spacer" />
          <Button variant="secondary" onClick={onClose}>
            Done
          </Button>
          {!known ? null : !link ? (
            <Button variant="primary" icon="link" disabled={busy} onClick={() => void shareThis()}>
              Create link
            </Button>
          ) : other ? (
            <Button icon="reload" disabled={busy} onClick={() => void shareThis()}>
              Show this version
            </Button>
          ) : null}
        </InlineStack>
      </BlockStack>
    </Modal>
  );
}
