// Conductor entry point: `pnpm conductor` (or `pnpm dev` from the root).

import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { resolveTeamImportsFrom } from '@crew/sdk/resolve';
import type { ConductorInfo } from '@crew/protocol';
import { loadCrew } from '@crew/sdk/load';
import { ensureDirs, paths, port, sharedEngineHome } from './config.ts';
import { Store } from './db.ts';
import { Runtime } from './runtime.ts';
import { costOf, loadPrices, onPrices } from './pricing.ts';
import { startServer } from './server.ts';
import { accessEnabled } from './access.ts';
import { startTeamSync } from './team-sync.ts';
import { installRenderSafetyNet, sweepRenderProfiles } from './design-render.ts';

// The team may sit in another repo without Crew's packages installed.
resolveTeamImportsFrom(import.meta.url);

// A promise rejection nobody handled still ends the conductor, as Node does by default: a bug that
// leaves turns or the database in a state no one checked should not run on. The exception is a
// design render, whose failures belong to the request that asked for it (design-render.ts).
installRenderSafetyNet();
// Chrome profiles an earlier run could not delete (design-render.ts removeProfile).
sweepRenderProfiles();

ensureDirs();

// A team from GitHub: its first snapshot, then a check every minute.
let pinnedTeamRoots = (): string[] => [];
await startTeamSync(() => pinnedTeamRoots());

// Fail early if the team definition is broken.
const crew = await loadCrew();

const store = new Store(paths.db, { attachments: paths.attachments });
const runtime = new Runtime(store);
pinnedTeamRoots = () => runtime.pinnedTeamRoots();
const interrupted = runtime.recover();
const unfinishedMedia = runtime.media.recover();

// Pull requests merged or closed on GitHub itself: their Inbox items close too.
const syncPullRequests = () => void runtime.syncPullRequests().catch((err) => console.warn(`Pull request check failed: ${(err as Error).message}`));
syncPullRequests();
setInterval(syncPullRequests, 5 * 60_000).unref();

// List prices for engines that report only tokens. Unpriced turns get priced from the kept
// copy now, and again after every fresh list (turns that finished while none was in).
const priceOldTurns = () => {
  const n = store.priceUnpricedTurns(costOf);
  if (n) console.log(`Priced ${n} earlier turn(s) at API list prices`);
};
onPrices(priceOldTurns);
void loadPrices().then(priceOldTurns);

// A server keeps one token across restarts (CREW_TOKEN); on a Mac it is new every start.
const fixedToken = process.env.CREW_TOKEN?.trim();
if (fixedToken !== undefined && fixedToken.length < 32) throw new Error('CREW_TOKEN must be at least 32 characters.');
const token = fixedToken || randomBytes(24).toString('base64url');
const server = await startServer(runtime, { port, token });

const info: ConductorInfo = { port, token, pid: process.pid, startedAt: Date.now() };
writeFileSync(paths.info, JSON.stringify(info, null, 2), { mode: 0o600 });

console.log(`Crew conductor on http://127.0.0.1:${port}`);
console.log(`  data:   ${paths.home}`);
if (accessEnabled) console.log('  access: Cloudflare Access login required on every request');
console.log(`  agents: ${Object.values(crew.agents).map((a) => `${a.name}${a.isLead ? ' (lead)' : ''} ${a.engine}/${a.model}`).join(', ')}`);
console.log(`  engine sign-in: ${sharedEngineHome ? 'SHARED with your personal ~/.claude and ~/.codex (dev mode)' : 'Crew\'s own (pnpm crew login claude|codex)'}`);
if (interrupted) console.log(`  marked ${interrupted} running turn(s) as interrupted after the restart`);
if (unfinishedMedia) console.log(`  marked ${unfinishedMedia} image(s) or video(s) being made as failed after the restart`);
const media = runtime.media.models();
console.log(`  create: ${media.image.length ? `${media.image.length} image model(s)${media.video ? ', video' : ''}${process.env.CREW_MEDIA_FAKE === '1' ? ' (fake)' : ''}` : 'off (no GEMINI_API_KEY or OPENAI_API_KEY)'}`);

let stopping = false;
async function stop(signal: string) {
  if (stopping) process.exit(1);
  stopping = true;
  console.log(`\n${signal}: stopping running turns…`);
  // Never outlive whoever stopped us (the Mac app quits right after): turns get
  // 8 seconds in shutdown(), and anything that hangs after that is cut off.
  setTimeout(() => process.exit(0), 12_000).unref();
  await runtime.shutdown();
  server.close();
  rmSync(paths.info, { force: true });
  store.db.close();
  process.exit(0);
}
process.on('SIGINT', () => void stop('SIGINT'));
process.on('SIGTERM', () => void stop('SIGTERM'));
