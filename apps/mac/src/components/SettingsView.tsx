import { useEffect, useRef, useState } from 'react';
import type { ConnectionStatus } from '@crew/protocol';
import { BlockStack, Button, Card, Icon, InlineStack, Panel, SegmentedControl, Spinner, Switch, Text, toast } from '@crew/ui';
import { MAC_INSTALL_COMMAND, MAC_RELEASES, latestMacDownloads, offerMacApp, type MacDownloads } from '../macApp';
import { askNotificationPermission, notificationPermission } from '../notify';
import { personName, setDefaultModel, setNotify, setShowSpend, setTheme, setTouchIcon, signInConnection, signOutOfWeb, useApp, UPDATE_FOUND_EVENT, type BrowserExtension, type Theme, type UpdateCheck } from '../store';
import { PersonFace, formatList } from './common';
import type { TouchIcon } from '../touchIcon';
import { SpendOverview } from './SpendOverview';
import { ModelPicker, TEAM_MODEL } from './ModelPicker';

/**
 * Notifications and the badge. In the Mac app macOS asks once, on the first one. On the web the
 * browser has to allow them, which it only asks from a click.
 */
function NotificationsCard() {
  const notify = useApp((s) => s.notify);
  const [permission, setPermission] = useState(notificationPermission);
  // Allowed or blocked from elsewhere (⌘K, the browser's site settings): show it here too.
  useEffect(() => {
    let status: PermissionStatus | undefined;
    let live = true;
    const update = () => setPermission(notificationPermission());
    void navigator.permissions
      ?.query({ name: 'notifications' })
      .then((s) => {
        if (!live) return;
        status = s;
        s.addEventListener('change', update);
        update();
      })
      .catch(() => undefined);
    return () => {
      live = false;
      status?.removeEventListener('change', update);
    };
  }, []);
  const blocked = permission === 'denied' || permission === 'unsupported';
  const ask = async () => {
    await askNotificationPermission();
    setPermission(notificationPermission());
  };
  const toggle = (on: boolean) => {
    if (blocked) return;
    setNotify(on);
    if (on && permission === 'default') void ask();
  };
  const where = window.crewHost ? 'the Dock icon' : 'the tab';
  let help = `When Crew is not in front: an approval, a question, a tag, a message, or a thread of yours that finished. The number on ${where} counts what waits on you.`;
  // On, but the browser has not said yes yet: say why the button is there next to a switch that is on.
  if (notify && permission === 'default') help = 'Enabled in Crew, but your browser still needs permission for this site.';
  if (permission === 'denied') help = 'Blocked by your browser for this site. Allow notifications in site settings to enable.';
  if (permission === 'unsupported') help = 'This browser does not support notifications.';
  return (
    <Card>
      <InlineStack gap="400" className="settings-row">
        <BlockStack className="settings-row__text">
          <Text id="setting-notify" variant="bodyLg" weight="medium">
            Notifications
          </Text>
          <Text id="setting-notify-help" variant="bodySm" tone="secondary">
            {help}
          </Text>
        </BlockStack>
        {notify && permission === 'default' ? (
          <Button size="slim" onClick={() => void ask()}>
            Allow in browser
          </Button>
        ) : null}
        <Switch checked={blocked ? false : notify} disabled={blocked} onChange={toggle} labelledBy="setting-notify" describedBy="setting-notify-help" />
      </InlineStack>
    </Card>
  );
}

/** App preferences. Kept on this Mac. */
export function SettingsView() {
  const showSpend = useApp((s) => s.showSpend);
  const theme = useApp((s) => s.theme);
  const touchIcon = useApp((s) => s.touchIcon);

  return (
    <Panel as="main" className="pane-main pane-page">
      <div className="page-drag cr-drag" />
      <div className="pane-scroll">
        <BlockStack gap="700" className="page">
          <BlockStack>
            <Text variant="headingLg">Settings</Text>
            <Text variant="bodyMd" tone="secondary">
              Your account, updates and what the agents are signed in to.
            </Text>
          </BlockStack>

          <AccountCard />

          {offerMacApp && <MacAppCard />}

          {window.crewHost?.updateCheckNow && <UpdatesCard />}

          <Card>
            <InlineStack gap="400" className="settings-row">
              <BlockStack className="settings-row__text">
                <Text variant="bodyLg" weight="medium">
                  Appearance
                </Text>
                <Text variant="bodySm" tone="secondary">
                  Light or dark. System follows {window.crewHost ? 'your Mac' : 'your device'}.
                </Text>
              </BlockStack>
              <SegmentedControl<Theme>
                label="Appearance"
                value={theme}
                onValueChange={setTheme}
                items={[
                  { value: 'system', label: 'System' },
                  { value: 'light', label: 'Light' },
                  { value: 'dark', label: 'Dark' },
                ]}
              />
            </InlineStack>
          </Card>

          <NotificationsCard />

          <DefaultModelCard />

          <ConnectionsCard />

          {window.crewHost?.browserExtensions && <BrowserExtensionsCard />}

          <Card>
            <InlineStack gap="400" className="settings-row">
              <BlockStack className="settings-row__text">
                <Text id="setting-spend" variant="bodyLg" weight="medium">
                  Show spend
                </Text>
                <Text id="setting-spend-help" variant="bodySm" tone="secondary">
                  What each thread and agent used: in the thread list, the thread header and on each agent's line. Agents run on your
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

/** The lead's model for new threads; each new thread can still pick another one. */
function DefaultModelCard() {
  const defaultModel = useApp((s) => s.defaultModel);
  const lead = useApp((s) => s.roles.find((r) => r.isLead));
  const value = defaultModel || TEAM_MODEL;
  return (
    <Card>
      <InlineStack gap="400" className="settings-row">
        <BlockStack className="settings-row__text">
          <Text variant="bodyLg" weight="medium">
            Default model
          </Text>
          <Text variant="bodySm" tone="secondary">
            The model {lead?.label ?? 'the lead'} starts new threads on. You can pick another one when you start a thread.
            Specialists keep their own.
          </Text>
        </BlockStack>
        {/* A default on an engine that is signed out stays, and shows as it is. */}
        <ModelPicker label="Default model" value={value} onChange={(v) => setDefaultModel(v === TEAM_MODEL ? '' : v)} />
      </InlineStack>
    </Card>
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
    // The app: forget the login and start a new sign-in. The browser: end the Access session, then the signed-out page.
    if (window.crewHost?.signOut) void window.crewHost.signOut();
    else void signOutOfWeb();
  };
  return (
    <Card>
      <InlineStack gap="400" className="settings-row">
        <PersonFace email={me} size={32} decorative />
        <BlockStack className="settings-row__text">
          <Text variant="bodyLg" weight="medium">
            {name}
          </Text>
          <Text variant="bodySm" tone="secondary">
            Signed in as {me}
          </Text>
        </BlockStack>
        <Button size="slim" icon={window.crewHost ? 'arrowUpRight' : undefined} disabled={busy} onClick={signOut}>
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
    try {
      // On success Crew quits and opens the new version.
      const error = await window.crewHost!.updateApply();
      if (error) toast.error({ title: 'Could not update', description: error });
    } catch (err) {
      toast.error({ title: 'Could not update', description: err instanceof Error ? err.message : String(err) });
    } finally {
      setInstalling(false);
    }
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

const STATUS_TEXT: Record<ConnectionStatus['status'], string> = {
  connected: 'Connected',
  signed_out: 'Not signed in',
  missing: 'Not installed',
  unknown: 'Could not check',
};

/** The engine CLIs and services the team uses, and whether each is signed in. */
function ConnectionsCard() {
  const connections = useApp((s) => s.connections);
  const signingIn = useApp((s) => s.signingIn);
  // Only what the team uses, plus anything that is connected anyway.
  const shown = connections.filter((c) => c.usedBy.length > 0 || c.status === 'connected');
  if (!shown.length) return null;
  return (
    <Card>
      <div className="settings-head">
        <Text variant="bodyLg" weight="medium">
          Connections
        </Text>
        <Text variant="bodySm" tone="secondary">
          What your agents are signed in to. An agent can't work while its connection isn't signed in.
        </Text>
      </div>
      {shown.map((c) => {
        const waiting = Boolean(signingIn[c.id]);
        const ok = c.status === 'connected';
        return (
          <div key={c.id} className="connection-row">
            <span className={`connection-row__dot connection-row__dot--${ok ? 'ok' : waiting ? 'waiting' : 'off'}`} aria-hidden="true" />
            <div className="connection-row__text">
              <Text as="span" variant="bodyMd" weight="medium">
                {c.label}
              </Text>
              <Text as="span" variant="bodySm" tone="secondary" truncate>
                {waiting
                  ? 'Finish in Terminal. This updates when it is done.'
                  : [
                      c.detail,
                      c.usedBy.length ? `Used by ${formatList(c.usedBy)}` : 'Not used by the team right now',
                      !ok && c.onServer ? 'The server admin signs it in once for the whole team.' : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
              </Text>
            </div>
            {!ok && c.canSignIn && !c.onServer ? (
              <Button size="slim" disabled={waiting} onClick={() => void signInConnection(c.id)}>
                {waiting ? <Spinner size={11} label="Waiting for sign-in" /> : c.status === 'missing' ? 'Install' : 'Sign in'}
              </Button>
            ) : (
              <Text as="span" variant="bodySm" tone={ok ? 'secondary' : 'caution'} className="no-shrink">
                {STATUS_TEXT[c.status]}
                {c.onServer ? ' on the server' : ''}
              </Text>
            )}
          </div>
        );
      })}
    </Card>
  );
}

/**
 * Extensions for the browser tab in a thread: 1Password, so the owner signs in to sites there as in
 * their own browser. Only the owner's browser tab has it; agents' browsers never do.
 */
function BrowserExtensionsCard() {
  const host = window.crewHost!;
  const [list, setList] = useState<BrowserExtension[] | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      void host.browserExtensions!()
        .then((l) => live && setList(l))
        .catch(() => undefined);
    load();
    const off = host.onBrowserExtensionsChanged?.(load);
    return () => {
      live = false;
      off?.();
    };
  }, [host]);
  if (!list?.length) return null;

  const act = async (e: BrowserExtension) => {
    const adding = !e.version;
    if (!adding && !window.confirm(`Remove ${e.name} from the browser tab? You sign in to it again when you add it back.`)) return;
    const error = await (adding ? host.installBrowserExtension : host.removeBrowserExtension)?.(e.id).catch((err: unknown) => String(err));
    if (error) toast.error({ title: adding ? `Could not add ${e.name}` : `Could not remove ${e.name}`, description: error });
    else if (adding) toast.success({ title: `${e.name} is in the browser tab`, description: 'Its button is next to the address.' });
  };

  return (
    <Card>
      <div className="settings-head">
        <Text variant="bodyLg" weight="medium">
          Browser tab
        </Text>
        <Text variant="bodySm" tone="secondary">
          Sign in to sites in a thread's browser tab with your password manager. It sees the pages you open there, as in Chrome. Agents
          never use this browser.
        </Text>
      </div>
      {list.map((e) => {
        let status: string;
        if (e.busy) status = e.version ? 'Working…' : 'Downloading from the Chrome Web Store…';
        else if (!e.version) status = 'Not added. Crew downloads it from the Chrome Web Store.';
        else {
          status = `Version ${e.version}. `;
          status += e.appSigned
            ? e.setup
            : 'This copy of Crew is not a signed release, so the 1Password app does not connect to it: sign in with your account in the extension itself.';
          if (e.nextVersion) status += ` Version ${e.nextVersion} is used after Crew restarts.`;
        }
        return (
          <div key={e.id} className="connection-row">
            <span className={`connection-row__dot connection-row__dot--${e.version ? 'ok' : 'off'}`} aria-hidden="true" />
            <div className="connection-row__text">
              <Text as="span" variant="bodyMd" weight="medium">
                {e.name}
              </Text>
              <Text as="span" variant="bodySm" tone="secondary">
                {status}
              </Text>
            </div>
            <Button size="slim" variant={e.version ? undefined : 'primary'} disabled={e.busy} onClick={() => void act(e)}>
              {e.busy ? <Spinner size={11} label="Working" /> : e.version ? 'Remove' : 'Add'}
            </Button>
          </div>
        );
      })}
    </Card>
  );
}

/** In the browser on a Mac: get the app, the easy way or the download. */
function MacAppCard() {
  const [copied, setCopied] = useState(false);
  const [downloads, setDownloads] = useState<MacDownloads | null>(null);
  const copyTimer = useRef<number | null>(null);
  useEffect(() => {
    let live = true;
    void latestMacDownloads()
      .then((d) => live && setDownloads(d))
      .catch(() => undefined);
    return () => {
      live = false;
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    };
  }, []);
  const copy = () =>
    void navigator.clipboard
      ?.writeText(MAC_INSTALL_COMMAND)
      .then(() => {
        setCopied(true);
        if (copyTimer.current !== null) clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => toast.error({ title: 'Could not copy command' }));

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
        <InlineStack gap="200" wrap>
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
