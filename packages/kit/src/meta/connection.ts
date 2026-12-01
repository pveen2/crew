import { fileURLToPath } from 'node:url';
import { defineConnection, fromEnv } from '@crew/sdk/define';
import { checkAdAccounts, isEnvRef, type MetaAdAccounts } from './accounts.ts';
import { META_ACCOUNTS_VAR } from './guard.ts';
import { META_READ_TOOLS, META_WRITE_TOOLS } from './tools.ts';

// Read access to Meta ads (Facebook and Instagram) through Meta's hosted Ads
// MCP server: campaigns, performance, creatives, audiences, catalogs, pixels,
// tests. Changes are not part of the connection: they go through the
// meta_ads_change tool (tool.ts), which waits for the owner on every call.
//
// Lazy: the agent gets meta_find and meta_call instead of some 60 schemas.
// meta_find also shows the change tools' schemas, so an agent can write a
// meta_ads_change call; meta_call never runs them. The names follow the file:
// use connections/meta.ts, as meta_ads_change's description says meta_find.
//
// `adAccounts` are the only ad accounts the agent may read or change (ids, with
// or without act_), or fromEnv('NAME') for a comma-separated list in the Crew
// environment: a token often sees more businesses than the team's own.
//
// The token comes from META_ACCESS_TOKEN in the conductor's environment (the
// app's settings env, or .env.local). It is never written to disk.
export const metaAdsConnection = (opts: { adAccounts: MetaAdAccounts; name?: string }) => {
  checkAdAccounts(opts.adAccounts, 'metaAdsConnection');
  return defineConnection({
    description: `${opts.name ? `${opts.name}'s ` : ''}Meta ads (Facebook and Instagram): campaigns, ad sets, ads, performance, creatives, audiences, catalogs, pixels and tests (reading; change with meta_ads_change)`,
    command: process.execPath,
    args: [fileURLToPath(new URL('./mcp-server.ts', import.meta.url))],
    env: {
      // In the installed Mac app process.execPath is the Crew binary (Electron).
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      ...(process.env.META_ADS_MCP_URL?.trim() ? { META_ADS_MCP_URL: process.env.META_ADS_MCP_URL.trim() } : {}),
      [META_ACCOUNTS_VAR]: isEnvRef(opts.adAccounts) ? fromEnv(opts.adAccounts.fromEnv) : opts.adAccounts.join(','),
      META_ACCESS_TOKEN: fromEnv('META_ACCESS_TOKEN'),
      // List the change tools too (marked, never run here), for meta_find.
      META_LIST_CHANGES: '1',
    },
    toolTimeoutSec: 120,
    tools: { allow: [...META_READ_TOOLS] },
    lazy: { reference: [...META_WRITE_TOOLS], note: 'A change: make it with meta_ads_change (tool and these arguments); it waits for the owner.' },
  });
};
