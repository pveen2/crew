// Where the installed app's team comes from, and its updates.
//
// settings.team in ~/.crew/app.json is one of:
//   undefined                                      the example team inside the app
//   { kind: 'github', repo: 'owner/name', path: 'crew', branch: 'main' }
//   { kind: 'folder', dir: '/path/to/team' }       a folder the owner manages
//
// A GitHub team: Crew's own clone in ~/.crew/teams/<owner>__<name>, made with
// the owner's normal git sign-in and used only to fetch. The conductor runs
// ~/.crew/team-snapshots/<owner>__<name>__<branch>/current, a symlink to a read-only
// snapshot of the branch's latest commit that it moves itself
// (apps/conductor/src/team-sync.ts), so updates need no click and no restart.
// Snapshots sit apart from the clones, so no repo name can land on them. The
// owner's own checkouts of the repo are never touched.

const { execFile } = require('node:child_process');
const { existsSync, mkdirSync, readlinkSync, rmSync } = require('node:fs');
const { basename, join, sep } = require('node:path');

const REPO_RE = /^(?:https?:\/\/github\.com\/|git@github\.com:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/;

/** 'owner/name' from 'owner/name', a github.com URL or an SSH remote; null otherwise. */
function parseRepo(input) {
  const m = REPO_RE.exec(String(input || '').trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

function createTeams({ crewHome, readSettings, writeSettings, env, exampleDir }) {
  const teamsDir = join(crewHome, 'teams');
  const snapshotsRoot = join(crewHome, 'team-snapshots');

  const git = async (cwd, args, timeout = 120_000) => {
    const gitEnv = await env();
    return new Promise((resolvePromise, reject) =>
      execFile(
        'git',
        args,
        // No prompts: a missing sign-in fails with a message instead of hanging.
        { cwd, timeout, env: { ...gitEnv, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 8 * 1024 * 1024 },
        (err, out, errOut) => (err ? reject(new Error((errOut || err.message).trim())) : resolvePromise(out.trim())),
      ),
    );
  };

  function config() {
    const t = readSettings().team;
    if (t && t.kind === 'github' && parseRepo(t.repo)) return { kind: 'github', repo: parseRepo(t.repo), path: t.path || 'crew', branch: t.branch || 'main' };
    if (t && t.kind === 'folder' && t.dir) return { kind: 'folder', dir: t.dir };
    // Older setting: teamDir.
    const legacy = readSettings().teamDir;
    if (legacy) return { kind: 'folder', dir: legacy };
    return { kind: 'example' };
  }

  const cloneDir = (repo) => join(teamsDir, repo.replace('/', '__'));
  // One per repo and branch: a branch switch gets its own snapshots and link.
  const snapshotsDir = (repo, branch) => join(snapshotsRoot, `${repo.replace('/', '__')}__${String(branch).replace(/[^\w.-]/g, '_')}`);

  /** The folder the conductor should run, for the current settings. */
  function teamDir(c = config()) {
    if (c.kind === 'github') return join(snapshotsDir(c.repo, c.branch), 'current', c.path);
    if (c.kind === 'folder') return c.dir;
    return exampleDir;
  }

  /** Clones (first time) a GitHub team into Crew's own folder. */
  async function ensureClone(c) {
    const dir = cloneDir(c.repo);
    if (existsSync(join(dir, '.git'))) return dir;
    mkdirSync(teamsDir, { recursive: true });
    // Never clear a folder that is or holds the snapshots a conductor runs.
    if (snapshotsRoot === dir || snapshotsRoot.startsWith(dir + sep)) throw new Error(`Refusing to replace ${dir}.`);
    rmSync(dir, { recursive: true, force: true });
    try {
      await git(teamsDir, ['clone', '--quiet', '--filter=blob:none', '--branch', c.branch, `https://github.com/${c.repo}.git`, dir], 10 * 60_000);
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(
        `Could not get ${c.repo} (${c.branch}) from GitHub. Is the name right, and are you signed in to GitHub with git ` +
          `(for example with \`gh auth login\`)?\n\n${err.message}`,
      );
    }
    return dir;
  }

  /** Where to check that a team is a team: Crew's clone, which set() moves to the branch. */
  const checkDir = (c) => (c.kind === 'github' ? join(cloneDir(c.repo), c.path) : teamDir(c));

  async function info() {
    const c = config();
    const out = { ...c, teamDir: teamDir(c), ready: existsSync(join(checkDir(c), 'agent', 'agent.ts')) };
    if (c.kind === 'github') {
      try {
        // The snapshot the conductor runs now.
        const sha = basename(readlinkSync(join(snapshotsDir(c.repo, c.branch), 'current')));
        out.revision = await git(cloneDir(c.repo), ['log', '-1', '--format=%h %s', sha]);
      } catch {
        // Shown without a revision.
      }
    }
    return out;
  }

  /**
   * Changes the team. Gets a GitHub team first and checks that the folder is a
   * team (agent/agent.ts) before saving, so a typo never leaves Crew without one.
   */
  async function set(next) {
    let team;
    if (!next || next.kind === 'example') team = undefined;
    else if (next.kind === 'github') {
      const repo = parseRepo(next.repo);
      if (!repo) throw new Error('Enter the repository as owner/name, for example your-org/your-repo.');
      team = { kind: 'github', repo, path: String(next.path || 'crew').replace(/^\/+|\/+$/g, ''), branch: String(next.branch || 'main').trim() };
      const dir = await ensureClone(team);
      await git(dir, ['fetch', '--quiet', 'origin', `+refs/heads/${team.branch}:refs/remotes/origin/${team.branch}`]);
      await git(dir, ['checkout', '--quiet', '--force', '-B', team.branch, `origin/${team.branch}`]);
    } else if (next.kind === 'folder') {
      if (!next.dir) throw new Error('Choose a folder.');
      team = { kind: 'folder', dir: String(next.dir) };
    } else throw new Error(`Unknown team source: ${next.kind}`);

    const dir = checkDir(team ?? { kind: 'example' });
    if (!existsSync(join(dir, 'agent', 'agent.ts'))) {
      throw new Error(`${dir} is not a Crew team: it has no agent/agent.ts. Check the folder${team?.kind === 'github' ? ' and branch' : ''}.`);
    }
    const settings = readSettings();
    delete settings.teamDir;
    if (team) settings.team = team;
    else delete settings.team;
    writeSettings(settings);
  }

  return { config, teamDir, cloneDir, snapshotsDir, ensureClone, info, set, parseRepo };
}

module.exports = { createTeams, parseRepo };
