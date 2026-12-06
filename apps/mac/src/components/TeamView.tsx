import { useEffect, useMemo, useState } from 'react';
import type { AgentActivity, Engine, RoleSummary } from '@crew/protocol';
import { Banner, BlockStack, Button, Card, CardRowButton, InlineStack, Panel, PanelHeader, SegmentedControl, Text, TextField } from '@crew/ui';
import { navigate, useApp, type TeamInfo, type TeamSource, type WhereInfo } from '../store';
import { RoleFace, engineName } from './common';
import { modelLabel } from '../models';

type Kind = TeamSource['kind'];

/** Where the team comes from: the example team, a GitHub repo Crew keeps up to date, or a folder. */
export function TeamView() {
  const teamName = useApp((s) => s.teamName);
  const roles = useApp((s) => s.roles);
  const host = window.crewHost;
  const [info, setInfo] = useState<TeamInfo | null>(null);
  const [kind, setKind] = useState<Kind>('example');
  const [repo, setRepo] = useState('');
  const [path, setPath] = useState('crew');
  const [branch, setBranch] = useState('main');
  const [dir, setDir] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = () =>
    host?.teamInfo?.().then((i) => {
      setInfo(i);
      setKind(i.kind);
      if (i.kind === 'github') {
        setRepo(i.repo);
        setPath(i.path);
        setBranch(i.branch);
      }
      if (i.kind === 'folder') setDir(i.dir);
    });
  useEffect(() => void load(), []);

  if (!host?.teamInfo) {
    return (
      <Page>
        <Text tone="secondary">This team is configured by the server or local app running Crew.</Text>
      </Page>
    );
  }

  const next: TeamSource =
    kind === 'github' ? { kind, repo, path, branch } : kind === 'folder' ? { kind, dir } : { kind: 'example' };

  const save = async () => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const err = await host.teamSet!(next);
      if (err) setError(err);
      else {
        setSaved(true);
        void load();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page>
      <BlockStack gap="200">
        <Text variant="bodyMd" tone="secondary">
          Now: <strong>{teamName || 'Crew'}</strong> · {roles.length} {roles.length === 1 ? 'agent' : 'agents'} · {describe(info)}
        </Text>
        {info && !info.supported && (
          <Banner tone="info">This Crew runs on a server (or from a checkout), so the team is chosen there.</Banner>
        )}
      </BlockStack>

      <WhereCard />

      {info?.supported !== false && (
      <Card>
        <BlockStack gap="400" className="team-form">
          <SegmentedControl<Kind>
            label="Team source"
            value={kind}
            onValueChange={(v) => {
              setKind(v);
              setError(null);
              setSaved(false);
            }}
            items={[
              { value: 'github', label: 'From GitHub' },
              { value: 'folder', label: 'Folder on this Mac' },
              { value: 'example', label: 'Example team' },
            ]}
          />

          {kind === 'github' && (
            <BlockStack gap="300">
              <TextField showLabel label="Repository" placeholder="owner/name" value={repo} onChange={setRepo} />
              <InlineStack gap="300" wrap>
                <TextField showLabel label="Team folder in the repo" value={path} onChange={setPath} className="grow" />
                <TextField showLabel label="Branch" value={branch} onChange={setBranch} className="grow" />
              </InlineStack>
              <Text variant="caption" tone="secondary">
                Crew keeps its own copy in ~/.crew/teams, made with your git sign-in, and follows this branch by itself: a new commit is
                in use within a minute, from the next turn on, without a restart. Your own checkouts are never touched.
              </Text>
            </BlockStack>
          )}

          {kind === 'folder' && (
            <BlockStack gap="300">
              <InlineStack gap="300" blockAlign="end" wrap>
                <TextField showLabel label="Team folder" placeholder="/Users/you/repo/crew" value={dir} onChange={setDir} className="grow" />
                <Button
                  onClick={async () => {
                    const picked = await host.teamChooseFolder?.();
                    if (picked) setDir(picked);
                  }}
                >
                  Choose…
                </Button>
              </InlineStack>
              <Text variant="caption" tone="secondary">
                Crew runs the folder as it is. You keep it up to date yourself, for example with git pull.
              </Text>
            </BlockStack>
          )}

          {kind === 'example' && (
            <Text variant="caption" tone="secondary">
              The small team that comes with Crew: a GM and a Web researcher.
            </Text>
          )}

          {error && <Banner tone="critical">{error}</Banner>}
          {saved && !error && <Banner tone="info">Team switched. The conductor restarted with it.</Banner>}

          <InlineStack gap="300">
            <Button variant="primary" onClick={() => void save()} disabled={busy || (info ? !info.supported : true) || (kind === 'github' && !repo.trim()) || (kind === 'folder' && !dir.trim())}>
              {busy ? (kind === 'github' ? 'Getting the team…' : 'Switching…') : 'Use this team'}
            </Button>
            <Text variant="caption" tone="tertiary">
              Switching restarts the conductor: agents that are working stop and can be resumed.
            </Text>
          </InlineStack>
        </BlockStack>
      </Card>
      )}
    </Page>
  );
}

/**
 * Where Crew runs: this Mac's own conductor, or the team's server at an address
 * the owner enters (remembered for next time). Connecting switches at once; for
 * the server the sign-in then opens in the browser.
 */
function WhereCard() {
  const host = window.crewHost;
  const [where, setWhere] = useState<WhereInfo | null>(null);
  // Showing the address field: Server is picked but not connected yet.
  const [askServer, setAskServer] = useState(false);
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () =>
      void host?.whereInfo?.().then((w) => {
        setWhere(w);
        setAddress(bare(w.lastServer ?? ''));
      }),
    [],
  );
  if (!host?.whereInfo || !where) return null;

  const connect = async (mode: WhereInfo['mode'], url?: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    // On success the window reloads and connects (the server asks you to sign in first).
    try {
      const err = await host.whereSet!({ mode, url });
      if (err) setError(err);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const pick = (mode: WhereInfo['mode']) => {
    if (where.fixed) return;
    setError(null);
    if (mode === 'server') setAskServer(where.mode !== 'server');
    else {
      setAskServer(false);
      if (where.mode !== 'local') void connect('local');
    }
  };

  const shown: WhereInfo['mode'] = askServer ? 'server' : where.mode;

  return (
    <Card>
      <BlockStack gap="300" className="team-form">
        <SegmentedControl<WhereInfo['mode']>
          label="Where Crew runs"
          value={shown}
          onValueChange={pick}
          items={[
            { value: 'local', label: 'This Mac' },
            { value: 'server', label: 'Server' },
          ]}
        />
        {askServer && !where.fixed && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void connect('server', address);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !busy) {
                e.preventDefault();
                setAskServer(false);
                setError(null);
              }
            }}
          >
            <InlineStack gap="200" blockAlign="end" wrap>
              <TextField showLabel label="Server address" placeholder="crew.example.com" value={address} onChange={setAddress} className="grow" autoFocus />
              <Button type="submit" variant="primary" disabled={busy || !address.trim()}>
                Connect
              </Button>
              <Button
                type="button"
                variant="tertiary"
                disabled={busy}
                onClick={() => {
                  setAskServer(false);
                  setError(null);
                }}
              >
                Cancel
              </Button>
            </InlineStack>
          </form>
        )}
        <Text variant="caption" tone="secondary">
          {busy
            ? 'Switching…'
            : askServer
              ? "Your team's Crew server. You sign in with Google in your browser."
              : where.mode === 'server'
                ? `On the team's server (${bare(where.url ?? '')}): the same agents and threads for everyone. You sign in with Google in your browser.`
                : 'Here, on your own engine sign-ins. Choose the team below.'}
        </Text>
        {where.mode === 'server' && !askServer && !where.fixed && !busy && (
          <InlineStack>
            <Button size="slim" onClick={() => setAskServer(true)}>
              Change server
            </Button>
          </InlineStack>
        )}
        {where.fixed && <Banner tone="info">Set outside the app (a checkout or CREW_CONDUCTOR_URL), so it can't be changed here.</Banner>}
        {error && <Banner tone="critical">{error}</Banner>}
      </BlockStack>
    </Card>
  );
}

/** "crew.example.com" from "https://crew.example.com". */
const bare = (url: string) => url.replace(/^https:\/\//, '');

function describe(info: TeamInfo | null): string {
  if (!info) return '…';
  if (info.kind === 'github') return `${info.repo} · ${info.path} · ${info.branch}${info.revision ? ` · ${info.revision}` : ''}`;
  if (info.kind === 'folder') return info.dir;
  return 'example team';
}

function Page({ children }: { children: React.ReactNode }) {
  return (
    <Panel as="main" className="pane-main pane-page">
      <PanelHeader className="desktop-page-header">
        <Text as="h1" variant="headingMd">Team</Text>
      </PanelHeader>
      <div className="page-drag cr-drag" />
      <div className="pane-scroll">
        <BlockStack gap="700" className="page">
          <BlockStack>
            <Text as="h1" variant="headingLg" className="page-title--mobile">Team</Text>
            <Text variant="bodyMd" tone="secondary">
              Your agents and team settings.
            </Text>
          </BlockStack>
          <Agents />
          <BlockStack as="section" gap="200" aria-label="Team source">
            <Text variant="headingMd">Team source</Text>
            {children}
          </BlockStack>
        </BlockStack>
      </div>
    </Panel>
  );
}

/** Everyone on the team, and what each is doing right now. A card opens the thread they work in, or a new one to them. */
function Agents() {
  const roles = useApp((s) => s.roles);
  const all = useApp((s) => s.activity);
  const open = useApp((s) => s.threads);
  // An agent at work shows as working, wherever. One stopped in a thread that is no longer open (marked
  // done) is finished business: its card does not say "Interrupted" for it.
  const activity = useMemo(() => all.filter((a) => a.status === 'running' || a.status === 'queued' || Boolean(open[a.threadId])), [all, open]);
  const byRole = useMemo(() => {
    const m = new Map<string, AgentActivity[]>();
    for (const a of activity) m.set(a.role, [...(m.get(a.role) ?? []), a]);
    return m;
  }, [activity]);
  const working = new Set(activity.filter((a) => a.status === 'running' || a.status === 'queued').map((a) => a.role)).size;
  if (!roles.length) return null;
  return (
    <BlockStack as="section" gap="200" aria-label="Agents">
      <InlineStack gap="200">
        <Text variant="headingMd">Agents</Text>
        <Text variant="bodySm" tone="secondary">
          {roles.length} · {working ? `${working} working now` : 'nobody working right now'}
        </Text>
      </InlineStack>
      <div className="role-grid">
        {roles.map((r) => (
          <RoleCard key={r.name} role={r} activity={byRole.get(r.name) ?? []} />
        ))}
      </div>
    </BlockStack>
  );
}

function RoleCard({ role, activity }: { role: RoleSummary; activity: AgentActivity[] }) {
  const working = activity.find((a) => a.status === 'running') ?? activity.find((a) => a.status === 'queued');
  const attention = activity.find((a) => a.status === 'interrupted' || a.status === 'error');
  const state = working
    ? { label: working.status === 'queued' ? 'Queued' : 'Working', tone: 'info' as const }
    : attention
      ? { label: attention.status === 'error' ? 'Failed' : 'Interrupted', tone: 'caution' as const }
      : { label: 'Idle', tone: 'secondary' as const };
  const target = working ?? attention;
  return (
    <Card>
      <CardRowButton
        spacious
        className="role-card"
        title={target ? `${role.description}\nIn: ${target.threadTitle}` : role.description}
        onClick={() =>
          target ? navigate({ name: 'thread', threadId: target.threadId, sessionId: target.sessionId }) : navigate({ name: 'new', role: role.name })
        }
      >
        <RoleFace role={role.name} size="2xl" decorative />
        <BlockStack className="grow">
          <Text as="span" variant="bodyLg" weight="semibold" leading="snug" truncate>
            {role.label}
          </Text>
          <Text as="span" variant="caption" tone="secondary" leading="snug" className="role-card__about">
            {working ? working.threadTitle : role.description}
          </Text>
          <Text as="span" variant="micro" tone="tertiary" leading="snug" truncate>
            {engineName(role.engine)} · {modelLabel(role.engine as Engine, role.model)} · {role.permissions === 'draft' ? 'drafts' : role.permissions === 'code' ? 'code, pull requests' : 'read-only'}
          </Text>
        </BlockStack>
        <Text as="span" variant="caption" tone={state.tone} className="no-shrink">
          {state.label}
        </Text>
      </CardRowButton>
    </Card>
  );
}
