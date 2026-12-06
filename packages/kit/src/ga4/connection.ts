import { fileURLToPath } from 'node:url';
import { defineConnection, fromEnv } from '@crew/sdk/define';
import { KEY_VAR } from './auth.ts';
import { normalizePropertyId } from './client.ts';
import { GA4_TOOLS } from './tools.ts';

export { GA4_TOOLS };

// Google Analytics 4 for one property, reading only: standard reports
// (traffic, page paths, UTMs, engagement time, scroll/CTA events), realtime
// reports (last 30 minutes) and property metadata (standard + custom
// dimensions/metrics). No tool waits for the owner.
//
// `propertyId` is the numeric GA4 Property ID from Admin → Property → Property
// details (e.g. '123456789' or 'properties/123456789'), NOT the G-...
// Measurement ID. The agent can only query that property.
//
// Signed in as a Google Cloud service account: its JSON key (as it is, or
// base64 of it) in GOOGLE_ANALYTICS_KEY in the conductor's environment (or
// another UPPER_SNAKE_CASE variable via `keyEnv`, e.g. GOOGLE_SEARCH_CONSOLE_KEY
// when sharing one service account). Never written to disk. The service
// account must be added to the property with role Viewer (see .env.example).
export const ga4Connection = (opts: { propertyId: string | number; keyEnv?: string }) => {
  const propertyId = normalizePropertyId(opts.propertyId);
  const keyVar = opts.keyEnv?.trim() || KEY_VAR;
  if (!/^[A-Z][A-Z0-9_]*$/.test(keyVar)) throw new Error(`ga4Connection: keyEnv "${keyVar}" must be an UPPER_SNAKE_CASE variable name.`);
  if (keyVar.startsWith('CREW_')) throw new Error(`ga4Connection: CREW_ names are Crew's own; name keyEnv something else.`);
  return defineConnection({
    description: `Google Analytics 4 for property ${propertyId}: traffic, page paths, landing pages, UTMs, engagement time, scroll and custom CTA events, realtime activity, and custom dimension/metric metadata`,
    command: process.execPath,
    args: [fileURLToPath(new URL('./mcp-server.ts', import.meta.url))],
    env: {
      // In the installed Mac app process.execPath is the Crew binary (Electron).
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      CREW_GA4_PROPERTY_ID: propertyId,
      ...(keyVar !== KEY_VAR ? { CREW_GA4_KEY_VAR: keyVar } : {}),
      [keyVar]: fromEnv(keyVar),
    },
    toolTimeoutSec: 120,
    tools: { allow: [...GA4_TOOLS] },
  });
};
