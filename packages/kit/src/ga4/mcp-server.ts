// Read-only Google Analytics 4 MCP server (stdio). Started by the agent CLI
// through connection.ts (ga4Connection) for one property
// (CREW_GA4_PROPERTY_ID), signed in as a service account (GOOGLE_ANALYTICS_KEY
// by default, or CREW_GA4_KEY_VAR if configured). The tools live in server.ts.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { KEY_VAR } from './auth.ts';
import { createGa4Server } from './server.ts';

const propertyId = process.env.CREW_GA4_PROPERTY_ID?.trim();
if (!propertyId) {
  console.error('ga4: CREW_GA4_PROPERTY_ID is not set (ga4Connection sets it).');
  process.exit(1);
}

const keyVar = process.env.CREW_GA4_KEY_VAR?.trim() || KEY_VAR;
const server = createGa4Server({ propertyId, keyVar, readKey: () => process.env[keyVar] });
await server.connect(new StdioServerTransport());
