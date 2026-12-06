// Google Analytics 4 for Crew teams: a read-only connection for one GA4
// property (reports, realtime, metadata), signed in as a service account.

export { ga4Connection, GA4_TOOLS } from './connection.ts';
export { parseServiceAccountKey, signServiceAccountJwt, Ga4Auth, GA4_SCOPE, KEY_VAR } from './auth.ts';
export { Ga4Client, Ga4ApiError, normalizePropertyId } from './client.ts';
export { createGa4Server, buildDimensionFilter, buildMetricFilter } from './server.ts';
