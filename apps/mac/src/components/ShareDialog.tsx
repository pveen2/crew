import { useEffect, useRef, useState } from 'react';
import { BlockStack, Button, IconButton, InlineStack, Spinner, Text } from '@crew/ui';
import type { DocShare, DocSummary } from '@crew/protocol';
import { loadDocShare, shareDoc, shareThread, unshareDoc, unshareThread, useApp } from '../store';
import { ago, useNow } from './common';

/**
 * Share a thread read-only. The link shows the thread as it was when shared (the
 * conversation with the lead, without tool calls); anyone with it can open it,
 * without signing in. Update takes a new snapshot, Stop sharing ends the link.
 * Only on a team server.
 */
export function ShareButton({ threadId }: { threadId: string }) {
  const sharing = useApp((s) => s.sharing);
  const shared = useApp((s) => Boolean(s.shares[threadId]));
  const [open, setOpen] = useState(false);
  if (!sharing) return null;
  return (
    <>
      <Button size="slim" icon="link" className="phone-hide" aria-pressed={shared} onClick={() => setOpen(true)}>
        {shared ? 'Shared' : 'Share'}
      </Button>
      <IconButton icon="link" label="Share" className="phone-only" onClick={() => setOpen(true)} />
      {open && <ShareDialog threadId={threadId} onClose={() => setOpen(false)} />}
    </>
  );
}

function ShareDialog({ threadId, onClose }: { threadId: string; onClose: () => void }) {
  const share = useApp((s) => s.shares[threadId]);
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const now = useNow(30_000);

  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);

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
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('Could not copy. Select the link and copy it.');
    }
  };

  return (
    <dialog ref={ref} className="server-login share-dialog" onCancel={(e) => (e.preventDefault(), onClose())} onClose={onClose}>
      <BlockStack gap="400">
        <Text variant="headingMd">Share this thread</Text>
        {share ? (
          <>
            <Text tone="secondary">
              Anyone with the link can read the thread as it was {ago(share.sharedAt, now)}, without signing in. They cannot reply.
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
            Makes a read-only link to the thread as it is now: your messages, the agent's answers and its Markdown drafts. Tool calls and
            approvals are left out. Anyone with the link can read it, without signing in.
          </Text>
        )}
        {error && <Text tone="critical">{error}</Text>}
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
          {share ? (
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
    </dialog>
  );
}

/**
 * Share a doc read-only (the Docs tab). One link per doc: it shows the version that was shared,
 * and the owner can point it at the version that is open. Markdown and HTML docs only; only on a
 * team server.
 */
export function DocShareButton({ summary }: { summary: DocSummary }) {
  const sharing = useApp((s) => s.sharing);
  const [open, setOpen] = useState(false);
  // undefined while loading; 'failed' when it could not be loaded. Until it is known, the dialog
  // offers no Create link: the doc may already have a link, and that would point it here.
  const [share, setShare] = useState<DocShare | null | undefined | 'failed'>(undefined);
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
  }, [sharing, summary.id]);
  if (!sharing || (summary.format !== 'markdown' && summary.format !== 'html')) return null;
  return (
    <>
      <Button icon="link" aria-pressed={typeof share === 'object' && share !== null} onClick={() => setOpen(true)}>
        {typeof share === 'object' && share !== null ? 'Shared' : 'Share'}
      </Button>
      {open && <DocShareDialog summary={summary} share={share} onShare={setShare} onClose={() => setOpen(false)} />}
    </>
  );
}

function DocShareDialog({
  summary,
  share,
  onShare,
  onClose,
}: {
  summary: DocSummary;
  share: DocShare | null | undefined | 'failed';
  onShare: (share: DocShare | null) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const now = useNow(30_000);
  const known = share !== undefined && share !== 'failed';
  const link = known ? share : null;
  const other = Boolean(link && link.docId !== summary.id);

  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal();
  }, []);

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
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
    <dialog ref={ref} className="server-login share-dialog" onCancel={(e) => (e.preventDefault(), onClose())} onClose={onClose}>
      <BlockStack gap="400">
        <Text variant="headingMd">Share this doc</Text>
        {share === undefined ? (
          <Spinner label="Loading" />
        ) : share === 'failed' ? (
          <Text tone="critical">Could not check whether this doc is shared. Close and try again.</Text>
        ) : link ? (
          <>
            <Text tone="secondary">
              {other
                ? `The link shows another version of this doc, shared ${ago(link.sharedAt, now)}. `
                : `Anyone with the link can read this version, shared ${ago(link.sharedAt, now)}, without signing in. `}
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
            Makes a read-only link to this version of the doc. Anyone with the link can read it, without signing in. The thread it came from
            is not shared.
          </Text>
        )}
        {error && <Text tone="critical">{error}</Text>}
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
    </dialog>
  );
}
