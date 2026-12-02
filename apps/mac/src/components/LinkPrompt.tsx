import { useEffect, useState } from 'react';
import { BlockStack, Button, InlineStack, Modal, Switch, Text } from '@crew/ui';
import { answerAskUrl, useApp } from '../store';

/**
 * Where a web link clicked in a thread opens: the owner's own browser (their password manager and
 * sign-ins) or Crew's browser tab. "Always" saves the choice; right-click still offers both.
 */
export function LinkPrompt() {
  const url = useApp((s) => s.askUrl);
  const [always, setAlways] = useState(false);
  useEffect(() => setAlways(false), [url]);
  if (!url) return null;

  let host = url;
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {}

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
          <Button onClick={() => answerAskUrl('crew', always)}>Open in Crew</Button>
          <Button variant="primary" autoFocus onClick={() => answerAskUrl('browser', always)}>
            Open in Browser
          </Button>
        </InlineStack>
      </BlockStack>
    </Modal>
  );
}
