import { useEffect, useRef, useState } from 'react';
import { Banner, BlockStack, Button, InlineStack, Modal, Spinner, Text, TextField, toast } from '@crew/ui';
import { closeServerLogin, openExternal, sendLoginCode, useApp } from '../store';

/**
 * A tool signing in on the team's server. The sign-in page opens in the
 * browser; here the person sees the code to enter, pastes a code back, or just
 * waits while the browser's return is passed on to the server.
 */
export function ServerLoginDialog() {
  const login = useApp((s) => s.serverLogin);
  const error = useApp((s) => s.serverLoginError);
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!login) {
      setCode('');
      setSent(false);
      setCopied(false);
    }
  }, [login]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  // Re-enable Send if the server returns an error after submitting.
  useEffect(() => {
    if (error) setSent(false);
  }, [error]);

  // Close a little after it worked.
  useEffect(() => {
    if (login?.done && login.ok) {
      const t = window.setTimeout(closeServerLogin, 1500);
      return () => window.clearTimeout(t);
    }
  }, [login?.done, login?.ok]);

  if (!login) return null;

  const copyCode = () => {
    if (!login.code) return;
    void navigator.clipboard
      ?.writeText(login.code)
      .then(() => {
        setCopied(true);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => toast.error({ title: 'Could not copy code' }));
  };

  const status = login.done
    ? login.ok
      ? `${login.label} is signed in on the server.`
      : `Could not sign in to ${login.label}.`
    : !login.url
      ? 'Starting the sign-in on the server…'
      : login.code
        ? 'Enter this code on the page that opened in your browser:'
        : login.needsInput
          ? 'Sign in on the page that opened in your browser, then paste the code it shows:'
          : 'Sign in on the page that opened in your browser. This closes when it is done.';

  return (
    <Modal open onClose={closeServerLogin} title={`Sign in to ${login.label} for the team`} className="server-login">
      <BlockStack gap="400">
        <InlineStack gap="200" blockAlign="center">
          {!login.done && <Spinner size={12} label="Waiting" />}
          <Text tone={login.done && !login.ok ? 'critical' : undefined}>{status}</Text>
        </InlineStack>

        {login.code && !login.done && (
          <InlineStack gap="200" blockAlign="center">
            <div className="server-login-code grow">{login.code}</div>
            <Button size="slim" icon={copied ? 'check' : 'copy'} onClick={copyCode}>
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </InlineStack>
        )}

        {login.needsInput && !login.done && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!code.trim() || sent) return;
              setSent(true);
              void sendLoginCode(code);
            }}
          >
            <InlineStack gap="200" blockAlign="end">
              <TextField
                label="Code"
                showLabel
                value={code}
                onChange={(v) => {
                  setCode(v);
                  if (sent) setSent(false);
                }}
                autoFocus
                className="grow"
                placeholder="Paste the code"
              />
              <Button type="submit" variant="primary" disabled={!code.trim() || sent}>
                {sent ? 'Sent' : 'Send'}
              </Button>
            </InlineStack>
          </form>
        )}

        {login.url && !login.done && (
          <Text variant="caption" tone="secondary">
            Page didn’t open?{' '}
            <a href={login.url} onClick={(e) => (e.preventDefault(), openExternal(login.url!))}>
              Open the sign-in page
            </a>
            . It signs the tool in on the server for everyone on the team.
          </Text>
        )}

        {error && <Banner tone="critical">{error}</Banner>}
        {login.done && !login.ok && login.output && <pre className="server-login-output">{login.output}</pre>}

        <InlineStack gap="200" align="end">
          <Button onClick={closeServerLogin}>{login.done ? 'Close' : 'Cancel'}</Button>
        </InlineStack>
      </BlockStack>
    </Modal>
  );
}
