import { useEffect, useState } from 'react';
import { BlockStack, Button, InlineStack, Modal, Switch, Text, toast } from '@crew/ui';
import { answerAskUrl, useApp } from '../store';

/**
 * Where a web link clicked in a thread opens: the owner's own browser (their password manager and
 * sign-ins) or Crew's browser tab. "Always" saves the choice; right-click still offers both.
 */
export function LinkPrompt() {
  const ask = useApp((s) => s.askUrl);
  const threadOnScreen = useApp((s) => (s.view.name === 'thread' ? s.view.threadId : null));
  const [always, setAlways] = useState(false);
  useEffect(() => setAlways(false), [ask]);
  // The link belongs to the thread it was clicked in: going elsewhere (a notification, ⌘N) drops it.
  useEffect(() => {
    if (ask && threadOnScreen !== ask.threadId) answerAskUrl(null);
  }, [ask, threadOnScreen]);
  if (!ask || threadOnScreen !== ask.threadId) return null;

  let host = ask.url;
  try {
    host = new URL(ask.url).hostname.replace(/^www\./, '');
  } catch {}

  const answer = (target: 'crew' | 'browser') => {
    if (always) {
      window.crewHost?.setLinkTarget?.(target).catch(() => toast.error('Could not save the choice. The next link asks again.'));
    }
    answerAskUrl(target);
  };

  return (
    <Modal open onClose={() => answerAskUrl(null)} title={`Open ${host}?`} description="Your own browser has your password manager and sign-ins." className="link-prompt">
      <BlockStack gap="400">
        <InlineStack gap="200" blockAlign="center">
          <Switch checked={always} onChange={setAlways} labelledBy="link-prompt-always" />
          <Text id="link-prompt-always" variant="caption" tone="secondary">
            Always open links this way
          </Text>
        </InlineStack>
        <InlineStack gap="200" align="end">
          <Button onClick={() => answer('crew')}>Open in Crew</Button>
          <Button variant="primary" autoFocus onClick={() => answer('browser')}>
            Open in Browser
          </Button>
        </InlineStack>
      </BlockStack>
    </Modal>
  );
}
