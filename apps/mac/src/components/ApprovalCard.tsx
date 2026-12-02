import { useState, type ReactNode } from 'react';
import type { InboxItem } from '@crew/protocol';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible';
import { Button, Card, Icon, Text, Tip } from '@crew/ui';
import { decideApproval } from '../store';
import { Markdown, MoreMenu, RoleFace, useRoleLabel } from './common';

/** Deny and Approve. Approve covers this tool for the rest of the thread, except for a tool that asks every time. Used wherever an approval shows in a thread. */
export function ApprovalActions({ item }: { item: InboxItem }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const decide = async (approved: boolean, always?: 'tool' | 'all') => {
    setBusy(true);
    setError('');
    try {
      await decideApproval(item.id, approved, always);
    } catch (err) {
      setError((err as Error).message || 'Could not send your decision. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {error ? (
        <Text as="span" variant="bodySm" tone="critical" role="alert">
          {error}
        </Text>
      ) : null}
      <Button disabled={busy} onClick={() => void decide(false)}>
        Deny
      </Button>
      {/* The usual choice is a button; the rarer ones sit behind the chevron, so the row never wraps. */}
      {item.askEveryTime ? (
        <>
          <Button variant="primary" disabled={busy} onClick={() => void decide(true)}>
            Approve
          </Button>
          <MoreMenu
            label="More ways to approve"
            icon="chevronDown"
            disabled={busy}
            items={[{ label: 'Always allow in this thread', onSelect: () => void decide(true, 'tool') }]}
          />
        </>
      ) : (
        <>
          {/* Approve covers this tool's next calls in the thread too, so a task asks once. */}
          <Tip content="Approve this and similar actions in this thread">
            <Button variant="primary" disabled={busy} onClick={() => void decide(true, 'tool')}>
              Approve for this thread
            </Button>
          </Tip>
          <MoreMenu
            label="More ways to approve"
            icon="chevronDown"
            disabled={busy}
            items={[
              { label: 'Only this once', onSelect: () => void decide(true) },
              { label: 'Approve everything in this thread', onSelect: () => void decide(true, 'all') },
            ]}
          />
        </>
      )}
    </>
  );
}

/**
 * An approval waiting on the owner, in the thread it belongs to.
 * `extra`: a button before the actions, e.g. Step in.
 */
export function ApprovalCard({ item, extra }: { item: InboxItem; extra?: ReactNode }) {
  const label = useRoleLabel(item.role);
  // Two lines: who asks what, then Details, Step in and the decision on one row. What it wants
  // to run slides open under that row (UI SDK Collapsible).
  return (
    <Card variant="elevated" className="approval">
      <Collapsible>
        <div className="approval__ask">
          {item.role ? <RoleFace role={item.role} size="xs" decorative /> : null}
          <Text as="span" variant="bodyMd" weight="medium" className="grow">
            {label ? <span className="approval__who">{label} wants to </span> : null}
            {/* "Open a pull request" reads on after "wants to"; camelCase/acronym names like "GitHub" or "API" keep their capital. */}
            {label && /^[A-Z][a-z]+(?:\s|$)/.test(item.title) ? item.title.charAt(0).toLowerCase() + item.title.slice(1) : item.title}
          </Text>
        </div>
        <div className="approval__row inbox-card-actions">
          <CollapsibleTrigger className="cr-disclosure__trigger approval__details">
            Details
            <span className="cr-disclosure__chevron">
              <Icon name="chevronRight" size={12} />
            </span>
          </CollapsibleTrigger>
          {extra}
          <span className="cr-spacer" />
          <ApprovalActions item={item} />
        </div>
        <CollapsiblePanel className="cr-disclosure__panel">
          <div className="approval__body">
            <Markdown text={item.body} />
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </Card>
  );
}
