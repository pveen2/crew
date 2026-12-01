// `node team-check.ts <team folder>`: loads a team snapshot and writes every
// agent's files (AGENTS.md, skills, context/brand) into a temp folder, as a
// turn would. Prints "team ok" when all of it works. team-sync.ts runs this in
// its own process before switching to a snapshot, so a team module that
// throws, hangs or exits never touches the conductor.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveTeamImportsFrom } from '@crew/sdk/resolve';

resolveTeamImportsFrom(import.meta.url);
const { loadCrew } = await import('@crew/sdk/load');
const { translateAgent } = await import('./translate.ts');

const crew = await loadCrew(process.argv[2]);
const tmp = mkdtempSync(join(tmpdir(), 'crew-team-check-'));
try {
  for (const agent of Object.values(crew.agents)) {
    translateAgent({ crew, agent, engine: agent.engine, workdir: join(tmp, agent.name), canDelegate: agent.isLead });
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
// Last, so a team module that exits early never looks like a pass.
process.stdout.write('team ok\n');
