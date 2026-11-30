import { useEffect, useState } from 'react';
import { BlockStack, Button, Card, Icon, InlineStack, Panel, SegmentedControl, Spinner, Switch, Text } from '@crew/ui';
import { MAC_INSTALL_COMMAND, MAC_RELEASES, latestMacDownloads, offerMacApp, type MacDownloads } from '../macApp';
import { personName, setShowSpend, setSidebarTheme, setTouchIcon, useApp, UPDATE_FOUND_EVENT, type SidebarTheme, type UpdateCheck } from '../store';
import { PersonFace } from './common';
import type { TouchIcon } from '../touchIcon';
import { SpendOverview } from './SpendOverview';

const SIDEBAR_THEMES: Array<{ value: SidebarTheme; label: string }> = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Sand' },
];

/** App preferences. Kept on this Mac. */
export function SettingsView() {
  const showSpend = useApp((s) => s.showSpend);
  const sidebarTheme = useApp((s) => s.sidebarTheme);
  const touchIcon = useApp((s) => s.touchIcon);

  return (
    <Panel as="main" className="pane-main pane-page">
      <div className="page-drag cr-drag" />
      <div className="pane-scroll">
        <BlockStack gap="700" className="page">
          <BlockStack>
            <Text variant="headingLg">Settings</Text>
            <Text variant="bodyMd" tone="secondary">
              How Crew looks on this Mac.
            </Text>
          </BlockStack>

          <AccountCard />

          {offerMacApp && <MacAppCard />}

          {window.crewHost?.updateCheckNow && <UpdatesCard />}

          <Card>
            <InlineStack gap="400" className="settings-row">
              <BlockStack className="settings-row__text">
                <Text id="setting-sidebar" variant="bodyLg" weight="medium">
                  Sidebar
                </Text>
                <Text variant="bodySm" tone="secondary">
                  Dark, or a light sand colour next to the white page.
                </Text>
              </BlockStack>
              <SegmentedControl label="Sidebar" items={SIDEBAR_THEMES} value={sidebarTheme} onValueChange={setSidebarTheme} />
            </InlineStack>
          </Card>

          <Card>
            <InlineStack gap="400" className="settings-row">
              <BlockStack className="settings-row__text">
                <Text id="setting-spend" variant="bodyLg" weight="medium">
                  Show spend
                </Text>
                <Text id="setting-spend-help" variant="bodySm" tone="secondary">
                  What each thread and agent used, in the sidebar, the thread header and on specialist cards. Agents run on your
                  subscriptions, so this is what the work would cost at API prices, not what you are billed.
                </Text>
              </BlockStack>
              <Switch checked={showSpend} onChange={setShowSpend} labelledBy="setting-spend" describedBy="setting-spend-help" />
            </InlineStack>
          </Card>

          <SpendOverview />

          {!window.crewHost && (
            <Card>
              <InlineStack gap="400" className="settings-row">
                <BlockStack className="settings-row__text">
                  <Text variant="bodyLg" weight="medium">
                    Home screen icon
                  </Text>
                  <Text variant="bodySm" tone="secondary">
                    The icon your phone uses when you add Crew to the home screen. After changing it, remove Crew from the
                    home screen and add it again.
                  </Text>
                </BlockStack>
                <SegmentedControl<TouchIcon>
                  label="Home screen icon"
                  value={touchIcon}
                  onValueChange={setTouchIcon}
                  items={[
                    { value: 'orange', label: 'Orange' },
                    { value: 'brunette', label: 'Brunette' },
                  ]}
                />
              </InlineStack>
            </Card>
          )}
        </BlockStack>
      </div>
    </Panel>
  );
}

/** Team server: who is signed in, and Sign out. On a Mac's own conductor there is nobody to sign out. */
function AccountCard() {
  const me = useApp((s) => s.me);
  const name = useApp((s) => (s.me ? personName(s.me, s.people) : ''));
  const [busy, setBusy] = useState(false);
  if (!me) return null;
  const signOut = () => {
    setBusy(true);
    // The app: forget the login and start a new sign-in. The browser: Cloudflare Access's logout page.
    if (window.crewHost?.signOut) void window.crewHost.signOut();
    else location.href = '/cdn-cgi/access/logout';
  };
  return (
    <Card>
      <InlineStack gap="400" className="settings-row">
        <PersonFace email={me} size={32} />
        <BlockStack className="settings-row__text">
          <Text variant="bodyLg" weight="medium">
            {name}
          </Text>
          <Text variant="bodySm" tone="secondary">
            Signed in as {me}
          </Text>
        </BlockStack>
        <Button size="slim" icon="arrowUpRight" disabled={busy} onClick={signOut}>
          {busy ? 'Signing out…' : 'Sign out'}
        </Button>
      </InlineStack>
    </Card>
  );
}

/** The app: checks for a new version each time Settings opens, and installs it. */
function UpdatesCard() {
  const working = useApp((s) => s.activity.filter((a) => a.status === 'running').length);
  const [result, setResult] = useState<UpdateCheck | null>(null);
  const [checking, setChecking] = useState(true);
  const [installing, setInstalling] = useState(false);

  const check = async () => {
    setChecking(true);
    const next = await window.crewHost!.updateCheckNow!().catch(
      (err: unknown): UpdateCheck => ({ version: result?.version ?? '', update: null, note: String(err) }),
    );
    setResult(next);
    setChecking(false);
    // The sidebar button checks again too, to show a new update or drop a withdrawn one.
    window.dispatchEvent(new Event(UPDATE_FOUND_EVENT));
  };
  useEffect(() => void check(), []);

  const install = async () => {
    const update = result?.update;
    if (!update) return;
    if (update.stopsAgents && working && !window.confirm(`${working} agent${working === 1 ? ' is' : 's are'} working. Updating restarts the conductor and stops them. Update now?`)) return;
    setInstalling(true);
    // On success Crew quits and opens the new version.
    const error = await window.crewHost!.updateApply();
    setInstalling(false);
    if (error) window.alert(`Could not update:\n${error}`);
  };

  const update = result?.update;
  let status: string;
  if (checking) status = 'Checking for updates…';
  else if (installing) status = 'Downloading and installing. Crew restarts when it is done.';
  else if (update) status = update.title;
  else if (result?.note) status = result.note;
  else status = 'Crew is up to date.';

  return (
    <Card>
      <InlineStack gap="400" className="settings-row">
        <BlockStack className="settings-row__text">
          <Text variant="bodyLg" weight="medium">
            Updates
          </Text>
          <Text variant="bodySm" tone="secondary" role="status">
            {result?.version ? `Version ${result.version}. ` : ''}
            {status}
          </Text>
        </BlockStack>
        {update ? (
          <Button size="slim" variant="primary" icon={installing ? undefined : 'download'} disabled={installing} onClick={() => void install()}>
            {installing ? <Spinner size={11} label="Installing" /> : `Download ${update.badge}`}
          </Button>
        ) : (
          <Button size="slim" icon="reload" disabled={checking} onClick={() => void check()}>
            {checking ? 'Checking…' : 'Check again'}
          </Button>
        )}
      </InlineStack>
    </Card>
  );
}

/** In the browser on a Mac: get the app, the easy way or the download. */
function MacAppCard() {
  const [copied, setCopied] = useState(false);
  const [downloads, setDownloads] = useState<MacDownloads | null>(null);
  useEffect(() => void latestMacDownloads().then(setDownloads), []);
  const copy = () =>
    void navigator.clipboard.writeText(MAC_INSTALL_COMMAND).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });

  return (
    <Card>
      <BlockStack gap="300" className="settings-row">
        <BlockStack>
          <Text variant="bodyLg" weight="medium">
            Crew for Mac
          </Text>
          <Text variant="bodySm" tone="secondary">
            The easiest way: paste this in Terminal. It installs the latest version in Applications and opens it, with no
            security prompts. Run it again to update.
          </Text>
        </BlockStack>
        <InlineStack gap="200" className="mac-install">
          <code className="mac-install__command">{MAC_INSTALL_COMMAND}</code>
          <Button size="slim" icon={copied ? 'checkCircle' : 'copy'} onClick={copy}>
            {copied ? 'Copied' : 'Copy'}
          </Button>
        </InlineStack>
        <Text variant="bodySm" tone="secondary">
          Or download it. macOS then asks once: open Crew, click Done, and allow it in System Settings → Privacy & Security
          → Open Anyway.
        </Text>
        <InlineStack gap="200">
          {/* Until GitHub answers (or if it can't be reached), both go to the release page. */}
          <a className="cr-button cr-button--secondary cr-button--slim" href={downloads?.arm64 ?? MAC_RELEASES}>
            <Icon name="download" size={13} />
            Apple silicon (M1 and later)
          </a>
          <a className="cr-button cr-button--secondary cr-button--slim" href={downloads?.x64 ?? MAC_RELEASES}>
            <Icon name="download" size={13} />
            Intel
          </a>
          <a className="cr-button cr-button--plain cr-button--slim" href={MAC_RELEASES} target="_blank" rel="noreferrer">
            {downloads ? `Version ${downloads.version} · all versions` : 'All versions'}
          </a>
        </InlineStack>
      </BlockStack>
    </Card>
  );
}
