// Keeps a team from GitHub on its branch's latest commit, so agents always
// work from the latest docs without anyone clicking "Update team".
//
// On with CREW_TEAM_AUTO_UPDATE=1, CREW_TEAM_CLONE (a git clone nobody edits,
// used only to fetch) and CREW_TEAM_SNAPSHOTS (a folder of its own, apart from
// any clone). It follows CREW_TEAM_REMOTE (default origin) and
// CREW_TEAM_BRANCH (default main). At start (in the background once there is a
// team that loads) and every minute:
//
//   fetch → a new commit is exported whole into <snapshots>/<sha>/ (written
//   to a temp folder, renamed when complete, never changed after) → checked
//   in a child process (team-check.ts) → the symlink <snapshots>/current is
//   switched to it in one rename.
//
// CREW_TEAM_DIR points through the symlink (<snapshots>/current/crew). A turn
// loads the team once, from the real path, and keeps that snapshot to the end
// (runtime.ts pins it, so it is never pruned under the turn); the next turn
// gets the new one. No restart, nothing in use is ever changed. A failed fetch
// or export, or a commit whose team does not load, keeps the current snapshot.

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEAM_ROOT } from '@crew/sdk/load';

const EVERY_MS = 60_000;
const EXPORT_TIMEOUT_MS = 10 * 60_000;
/** A snapshot replaced this long ago, and not in use by a turn, is deleted. */
const KEEP_MS = 24 * 3600_000;
/** A temp folder this old is left over even if its pid is alive again. */
const STALE_TMP_MS = 6 * 3600_000;

export const teamAutoUpdate = process.env.CREW_TEAM_AUTO_UPDATE?.trim() === '1';
const clone = process.env.CREW_TEAM_CLONE?.trim() ? resolve(process.env.CREW_TEAM_CLONE.trim()) : '';
const remote = process.env.CREW_TEAM_REMOTE?.trim() || 'origin';
const branch = process.env.CREW_TEAM_BRANCH?.trim() || 'main';
const snapshots = process.env.CREW_TEAM_SNAPSHOTS?.trim() ? resolve(process.env.CREW_TEAM_SNAPSHOTS.trim()) : '';
const current = join(snapshots, 'current');
const CHECK = fileURLToPath(new URL('./team-check.ts', import.meta.url));
const CHECK_TIMEOUT_MS = Number(process.env.CREW_TEAM_CHECK_TIMEOUT_MS) || 2 * 60_000;
/** The team folder inside a snapshot, e.g. 'crew'. */
const sub = relative(current, TEAM_ROOT);

/**
 * The snapshot the team runs from (<snapshots>/<sha>, a real path), or undefined when the team does
 * not come from snapshots. It holds the whole commit but no .git, so the design kit takes it as the
 * repository its files may come from (design-kit.ts).
 */
export function teamSnapshotRoot(): string | undefined {
  if (!teamAutoUpdate || !snapshots) return undefined;
  try {
    const base = realpathSync(snapshots);
    const team = realpathSync(TEAM_ROOT);
    if (!team.startsWith(base + sep)) return undefined;
    return join(base, relative(base, team).split(sep)[0]!);
  } catch {
    return undefined;
  }
}

/** Crew's own copies of the team, for the agents' deny list. */
export const teamCopies = teamAutoUpdate && clone && snapshots ? [clone, snapshots] : [];

const git = (args: string[], timeout = 5 * 60_000) =>
  new Promise<string>((ok, fail) =>
    execFile('git', ['-C', clone, ...args], { timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, out, errOut) =>
      err ? fail(new Error((errOut || err.message).trim())) : ok(out.trim()),
    ),
  );

let lastProblem = '';
/** Logs a problem once, not every minute. */
function problem(text: string) {
  if (text !== lastProblem) console.log(`[team] ${text}; keeping the current team`);
  lastProblem = text;
}

/** `git archive <sha> | tar -x -C dir`, with a time limit; never throws past its promise. */
function exportCommit(sha: string, dir: string): Promise<void> {
  return new Promise((ok, fail) => {
    const archive = spawn('git', ['-C', clone, 'archive', '--format=tar', sha], { stdio: ['ignore', 'pipe', 'pipe'] });
    const tar = spawn('tar', ['-x', '-C', dir], { stdio: ['pipe', 'ignore', 'pipe'] });
    let errors = '';
    let failed = false;
    let left = 2;
    const timer = setTimeout(() => {
      errors += 'export timed out';
      archive.kill();
      tar.kill();
    }, EXPORT_TIMEOUT_MS);
    const done = (code: number | null) => {
      if (code !== 0) {
        failed = true;
        // The other side would wait on the pipe forever.
        archive.kill();
        tar.kill();
      }
      if (--left > 0) return;
      clearTimeout(timer);
      failed ? fail(new Error(errors.trim() || 'git archive failed')) : ok();
    };
    // A side that dies early breaks the pipe: an error here, never a crash.
    for (const s of [archive.stdout, archive.stderr, tar.stdin, tar.stderr]) s.on('error', () => (failed = true));
    archive.stderr.on('data', (d) => (errors += d));
    tar.stderr.on('data', (d) => (errors += d));
    archive.stdout.pipe(tar.stdin);
    archive.on('error', (e) => ((errors += e.message), done(1)));
    tar.on('error', (e) => ((errors += e.message), done(1)));
    archive.on('close', done);
    tar.on('close', done);
  });
}

const currentSha = () => {
  try {
    return basename(readlinkSync(current));
  } catch {
    return '';
  }
};

/** Points <snapshots>/current at a snapshot in one rename. */
function switchTo(sha: string) {
  const was = currentSha();
  const link = `${current}.tmp-${process.pid}`;
  rmSync(link, { force: true });
  symlinkSync(sha, link);
  renameSync(link, current);
  // Stamp when the old one was replaced, for prune().
  if (was && was !== sha && existsSync(join(snapshots, was))) utimesSync(join(snapshots, was), new Date(), new Date());
}

/**
 * The error a snapshot's team gives, or '' when it is fine: loaded, and every
 * agent's files written to a temp folder, in a child process with a time
 * limit. Only a clean exit that printed "team ok" passes.
 */
async function loadError(sha: string): Promise<string> {
  const dir = join(snapshots, sha, sub);
  if (!sha || !existsSync(join(dir, 'agent', 'agent.ts'))) return `it has no team at ${sub || '.'}`;
  return new Promise((done) => {
    let timedOut = false;
    const child = execFile(process.execPath, ['--disable-warning=ExperimentalWarning', CHECK, dir], { maxBuffer: 8 * 1024 * 1024 }, (err, out, errOut) => {
      clearTimeout(timer);
      if (timedOut) return done('the check timed out');
      if (!err && /^team ok$/m.test(out)) return done('');
      const lines = String(errOut).trim().split('\n').filter((l) => /error/i.test(l));
      done(lines[0]?.trim() || (!err ? 'a team module ended the check early' : `the check exited with ${err.code}`));
    });
    // Asked to stop first; a team that ignores that (or hangs in its shutdown) is killed 2 s later.
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    }, CHECK_TIMEOUT_MS);
  });
}

/** True when CREW_TEAM_DIR (through the symlink) has a team. */
const teamThere = () => existsSync(join(TEAM_ROOT, 'agent', 'agent.ts'));

let badSha = '';
let pinned: () => string[] = () => [];

/** One check: fetch, and switch to a snapshot of a new commit that loads. Never throws. */
export async function syncTeam(): Promise<void> {
  try {
    await git(['fetch', '--quiet', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]).catch((err: Error) => {
      // Offline with no team to run: make one from what was fetched before.
      if (teamThere()) throw err;
    });
    const sha = await git(['rev-parse', '--verify', `refs/remotes/${remote}/${branch}^{commit}`]);
    if (sha === currentSha() || sha === badSha) return;

    const snap = join(snapshots, sha);
    if (!existsSync(snap)) {
      const tmp = join(snapshots, `.tmp-${sha}-${process.pid}`);
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(tmp, { recursive: true });
      try {
        await exportCommit(sha, tmp);
      } catch (err) {
        rmSync(tmp, { recursive: true, force: true });
        throw err;
      }
      renameSync(tmp, snap);
    }
    const error = await loadError(sha);
    if (error) {
      badSha = sha;
      return problem(`${sha.slice(0, 7)} on ${remote}/${branch} does not load (${error})`);
    }
    switchTo(sha);
    lastProblem = '';
    console.log(`[team] now on ${sha.slice(0, 7)} (${remote}/${branch})`);
  } catch (err) {
    problem((err as Error).message.split('\n')[0]!);
  } finally {
    try {
      prune();
    } catch (err) {
      console.log(`[team] cleanup: ${(err as Error).message}`);
    }
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A temp folder or link (…tmp-[<sha>-]<pid>) left by a run that is gone, or very old. */
function leftover(path: string): boolean {
  const pid = Number(/-(\d+)$/.exec(path)?.[1]);
  if (pid === process.pid) return false;
  return !pid || !pidAlive(pid) || Date.now() - statSync(path).mtimeMs > STALE_TMP_MS;
}

/** Deletes snapshots replaced over a day ago that no turn uses, and leftover temp folders. */
function prune() {
  const keep = currentSha();
  const inUse = pinned();
  const real = realpathSync(snapshots); // turns pin real paths
  for (const name of readdirSync(snapshots)) {
    const dir = join(snapshots, name);
    if (name === 'current') continue;
    if (name.startsWith('.tmp-') || name.startsWith('current.tmp-')) {
      if (leftover(dir)) rmSync(dir, { recursive: true, force: true });
      continue;
    }
    const realDir = join(real, name);
    if (name === keep || inUse.some((root) => root === realDir || root.startsWith(realDir + sep))) continue;
    if (Date.now() - statSync(dir).mtimeMs > KEEP_MS) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Makes sure there is a team to load, then checks every minute in the
 * background. pinnedRoots() lists the team folders running turns use.
 */
export async function startTeamSync(pinnedRoots: () => string[]): Promise<void> {
  if (!teamAutoUpdate) return;
  if (!clone || !snapshots || sub.startsWith('..')) {
    throw new Error('CREW_TEAM_AUTO_UPDATE=1 needs CREW_TEAM_CLONE, CREW_TEAM_SNAPSHOTS, and CREW_TEAM_DIR inside <snapshots>/current');
  }
  pinned = pinnedRoots;
  mkdirSync(snapshots, { recursive: true });
  prune(); // leftovers of an earlier run

  // No snapshot yet, or one without this team folder (another folder of the
  // same repo was chosen) or that does not load: fetch and export now.
  const first = Boolean(await loadError(currentSha()));
  if (first) await syncTeam();
  if (first && (await loadError(currentSha()))) {
    // Still nothing that works: fall back to the snapshot of the newest commit that does.
    const others = readdirSync(snapshots).filter((n) => /^[0-9a-f]{40,64}$/.test(n) && n !== currentSha());
    const when = new Map(await Promise.all(others.map(async (n) => [n, Number(await git(['show', '-s', '--format=%ct', n]).catch(() => 0))] as const)));
    for (const sha of others.sort((a, b) => when.get(b)! - when.get(a)!)) {
      if (await loadError(sha)) continue;
      console.log(`[team] ${currentSha().slice(0, 7) || 'current'} does not load; back on ${sha.slice(0, 7)}`);
      switchTo(sha);
      break;
    }
  }
  console.log(`  team:   follows ${remote}/${branch} of ${clone} (now ${currentSha().slice(0, 7) || 'none'}, in ${snapshots})`);
  const loop = () => setTimeout(() => void syncTeam().finally(loop), EVERY_MS).unref();
  // With a team to run, the conductor starts at once and fetches in the background.
  if (first) loop();
  else void syncTeam().finally(loop);
}
