// node --test: the GA4 connection without real credentials. A throwaway RSA
// key signs the JWT; Google's token endpoint, Analytics Data API and Analytics
// Admin API are a mocked fetch answering with Google's response shapes. One
// run of the real stdio server lists its tools.

import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GA4_SCOPE, Ga4Auth, GOOGLE_TOKEN_URL, parseServiceAccountKey, signServiceAccountJwt } from './auth.ts';
import { ANALYTICS_ADMIN_API, ANALYTICS_DATA_API, normalizePropertyId } from './client.ts';
import { ga4Connection } from './connection.ts';
import { buildDimensionFilter, buildMetricFilter, createGa4Server } from './server.ts';
import { GA4_TOOLS } from './tools.ts';

const PROPERTY_ID = '123456789';
const EMAIL = 'crew-analytics@example-crew.iam.gserviceaccount.com';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyJson = JSON.stringify({
  type: 'service_account',
  project_id: 'example-crew',
  private_key_id: 'ga4key1',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  client_email: EMAIL,
  client_id: '9876543210',
  token_uri: GOOGLE_TOKEN_URL,
});

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

interface Call {
  url: string;
  method: string;
  body: any;
  auth?: string;
}

type Route = (call: Call) => { status?: number; json: unknown } | undefined;

function mockFetch(routes: Route[]) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const raw = init?.body;
    const body = raw instanceof URLSearchParams ? Object.fromEntries(raw) : typeof raw === 'string' ? JSON.parse(raw) : undefined;
    const call: Call = { url, method: init?.method ?? 'GET', body, auth: (init?.headers as Record<string, string> | undefined)?.authorization };
    calls.push(call);
    for (const route of routes) {
      const r = route(call);
      if (r) return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: { code: 404, message: `no mock for ${url}`, status: 'NOT_FOUND' } }), { status: 404 });
  }) as typeof fetch;
  return { impl, calls };
}

const tokenRoute: Route = (c) => (c.url === GOOGLE_TOKEN_URL ? { json: { access_token: 'ya29.ga4-token', expires_in: 3599, token_type: 'Bearer' } } : undefined);

async function connect(fetchImpl: typeof fetch, key: string | undefined | null = keyJson, propertyId = PROPERTY_ID, keyVar?: string) {
  const server = createGa4Server({
    propertyId,
    keyVar,
    readKey: () => key ?? undefined,
    fetch: fetchImpl,
    now: () => new Date('2026-12-06T12:00:00Z'),
  });
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = r.content[0]!.text;
  return { isError: Boolean(r.isError), text, json: r.isError ? undefined : JSON.parse(text) };
}

describe('GA4 auth and property handling', () => {
  it('signs a verifiable RS256 JWT with analytics.readonly scope', () => {
    const parsed = parseServiceAccountKey(Buffer.from(keyJson).toString('base64'));
    assert.equal(parsed.clientEmail, EMAIL);
    const jwt = signServiceAccountJwt(parsed, 1_800_000_000);
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);
    assert.deepEqual(decode(parts[0]!), { alg: 'RS256', typ: 'JWT', kid: 'ga4key1' });
    assert.deepEqual(decode(parts[1]!), { iss: EMAIL, scope: GA4_SCOPE, aud: GOOGLE_TOKEN_URL, iat: 1_800_000_000, exp: 1_800_003_600 });
    const ok = createVerify('RSA-SHA256').update(`${parts[0]}.${parts[1]}`).verify(publicKey, Buffer.from(parts[2]!, 'base64url'));
    assert.ok(ok);
  });

  it('caches the GA4 access token', async () => {
    let t = 1_800_000_000_000;
    const { impl, calls } = mockFetch([tokenRoute]);
    const auth = new Ga4Auth(parseServiceAccountKey(keyJson), impl, () => t);
    const [a, b] = await Promise.all([auth.accessToken(), auth.accessToken()]);
    assert.equal(a, 'ya29.ga4-token');
    assert.equal(b, a);
    assert.equal(calls.length, 1);
    t += 61 * 60_000;
    await auth.accessToken();
    assert.equal(calls.length, 2);
  });

  it('normalizes property IDs and catches Measurement IDs', () => {
    assert.equal(normalizePropertyId('123456789'), '123456789');
    assert.equal(normalizePropertyId(123456789), '123456789');
    assert.equal(normalizePropertyId('properties/123456789'), '123456789');
    assert.throws(() => normalizePropertyId('G-ABCDEF1234'), /Measurement ID, not a Property ID/);
    assert.throws(() => normalizePropertyId('wakey.care'), /numeric Property ID/);
  });

  it('configures the connection env and allow-list, including custom keyEnv', () => {
    const c1 = ga4Connection({ propertyId: 'properties/123456789' }) as any;
    assert.equal(c1.env.CREW_GA4_PROPERTY_ID, '123456789');
    assert.equal(c1.env.CREW_GA4_KEY_VAR, undefined);
    assert.deepEqual(c1.env.GOOGLE_ANALYTICS_KEY, { fromEnv: 'GOOGLE_ANALYTICS_KEY' });
    assert.deepEqual(c1.tools.allow, [...GA4_TOOLS]);

    const c2 = ga4Connection({ propertyId: 123456789, keyEnv: 'GOOGLE_SEARCH_CONSOLE_KEY' }) as any;
    assert.equal(c2.env.CREW_GA4_KEY_VAR, 'GOOGLE_SEARCH_CONSOLE_KEY');
    assert.deepEqual(c2.env.GOOGLE_SEARCH_CONSOLE_KEY, { fromEnv: 'GOOGLE_SEARCH_CONSOLE_KEY' });

    assert.throws(() => ga4Connection({ propertyId: '123', keyEnv: 'CREW_SECRET' }), /CREW_ names/);
    assert.throws(() => ga4Connection({ propertyId: '123', keyEnv: 'lowercase' }), /UPPER_SNAKE_CASE/);
  });

  it('builds single, negated, and compound dimension and metric filters', () => {
    assert.deepEqual(buildDimensionFilter([{ dimension: 'pagePath', operator: 'beginsWith', value: '/pages/intro' }]), {
      filter: { fieldName: 'pagePath', stringFilter: { matchType: 'BEGINS_WITH', value: '/pages/intro', caseSensitive: false } },
    });
    assert.deepEqual(
      buildDimensionFilter([
        { dimension: 'pagePath', operator: 'equals', value: '/pages/intro', caseSensitive: true },
        { dimension: 'eventName', operator: 'notEquals', value: 'session_start' },
      ]),
      {
        andGroup: {
          expressions: [
            { filter: { fieldName: 'pagePath', stringFilter: { matchType: 'EXACT', value: '/pages/intro', caseSensitive: true } } },
            { notExpression: { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'session_start', caseSensitive: false } } } },
          ],
        },
      },
    );
    assert.deepEqual(buildMetricFilter([{ metric: 'sessions', operator: 'greaterThanOrEqual', value: 10 }]), {
      filter: { fieldName: 'sessions', numericFilter: { operation: 'GREATER_THAN_OR_EQUAL', value: { int64Value: '10' } } },
    });
    assert.deepEqual(buildMetricFilter([{ metric: 'engagementRate', operator: 'greaterThan', value: 0.5 }]), {
      filter: { fieldName: 'engagementRate', numericFilter: { operation: 'GREATER_THAN', value: { doubleValue: 0.5 } } },
    });
  });
});

describe('GA4 tools against mocked Analytics APIs', () => {
  it('ga4_run_report sends the report request and flattens rows', async () => {
    const { impl, calls } = mockFetch([
      tokenRoute,
      (c) =>
        c.url === `${ANALYTICS_DATA_API}/properties/${PROPERTY_ID}:runReport`
          ? {
              json: {
                dimensionHeaders: [{ name: 'pagePath' }, { name: 'eventName' }],
                metricHeaders: [
                  { name: 'eventCount', type: 'TYPE_INTEGER' },
                  { name: 'engagementRate', type: 'TYPE_FLOAT' },
                  { name: 'userEngagementDuration', type: 'TYPE_SECONDS' },
                ],
                rows: [
                  {
                    dimensionValues: [{ value: '/pages/intro' }, { value: 'scroll' }],
                    metricValues: [{ value: '142' }, { value: '0.623456' }, { value: '4512.5' }],
                  },
                ],
                rowCount: 3,
                metadata: { timeZone: 'Europe/Amsterdam', currencyCode: 'EUR' },
              },
            }
          : undefined,
    ]);
    const client = await connect(impl);
    const r = await call(client, 'ga4_run_report', {
      dimensions: ['pagePath', 'eventName'],
      metrics: ['eventCount', 'engagementRate', 'userEngagementDuration'],
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      dimensionFilters: [{ dimension: 'pagePath', operator: 'equals', value: '/pages/intro' }],
      orderBy: { field: 'eventCount' },
      limit: 1,
    });
    assert.equal(r.isError, false);
    assert.equal(r.json.property_id, PROPERTY_ID);
    assert.equal(r.json.date_range.time_zone, 'Europe/Amsterdam');
    assert.equal(r.json.currency_code, 'EUR');
    assert.equal(r.json.total_rows, 3);
    assert.equal(r.json.more_rows, 'yes: ask again with offset 1');
    assert.deepEqual(r.json.rows, [
      { pagePath: '/pages/intro', eventName: 'scroll', eventCount: 142, engagementRate: 0.6235, userEngagementDuration: 4512.5 },
    ]);

    const req = calls.find((c) => c.url.endsWith(':runReport'))!;
    assert.equal(req.auth, 'Bearer ya29.ga4-token');
    assert.deepEqual(req.body.orderBys, [{ metric: { metricName: 'eventCount' }, desc: true }]);
    assert.equal(req.body.limit, '1');
  });

  it('ga4_run_report validates date order and orderBy fields', async () => {
    const { impl } = mockFetch([tokenRoute]);
    const client = await connect(impl);
    const badDate = await call(client, 'ga4_run_report', { startDate: '2026-12-05', endDate: '2026-12-01' });
    assert.equal(badDate.isError, true);
    assert.match(badDate.text, /after endDate/);

    const badOrder = await call(client, 'ga4_run_report', { dimensions: ['pagePath'], metrics: ['sessions'], orderBy: { field: 'eventCount' } });
    assert.equal(badOrder.isError, true);
    assert.match(badOrder.text, /must be listed in metrics or dimensions/);
  });

  it('ga4_run_realtime_report queries the realtime endpoint', async () => {
    const { impl, calls } = mockFetch([
      tokenRoute,
      (c) =>
        c.url === `${ANALYTICS_DATA_API}/properties/${PROPERTY_ID}:runRealtimeReport`
          ? {
              json: {
                dimensionHeaders: [{ name: 'eventName' }],
                metricHeaders: [{ name: 'activeUsers', type: 'TYPE_INTEGER' }, { name: 'eventCount', type: 'TYPE_INTEGER' }],
                rows: [{ dimensionValues: [{ value: 'page_view' }], metricValues: [{ value: '7' }, { value: '14' }] }],
                rowCount: 1,
              },
            }
          : undefined,
    ]);
    const client = await connect(impl);
    const r = await call(client, 'ga4_run_realtime_report', { startMinutesAgo: 15, endMinutesAgo: 0 });
    assert.equal(r.isError, false);
    assert.deepEqual(r.json.window, { start_minutes_ago: 15, end_minutes_ago: 0 });
    assert.deepEqual(r.json.rows, [{ eventName: 'page_view', activeUsers: 7, eventCount: 14 }]);
    const req = calls.find((c) => c.url.endsWith(':runRealtimeReport'))!;
    assert.deepEqual(req.body.minuteRanges, [{ startMinutesAgo: 15, endMinutesAgo: 0 }]);
  });

  it('ga4_get_metadata filters custom definitions and searches by keyword', async () => {
    const { impl } = mockFetch([
      tokenRoute,
      (c) =>
        c.url === `${ANALYTICS_DATA_API}/properties/${PROPERTY_ID}/metadata`
          ? {
              json: {
                dimensions: [
                  { apiName: 'pagePath', uiName: 'Page path', category: 'Page / screen', description: 'URL path' },
                  { apiName: 'customEvent:cta_label', uiName: 'CTA Label', category: 'Event', customDefinition: true, description: 'Clicked button label' },
                  { apiName: 'customEvent:scroll_depth', uiName: 'Scroll depth', category: 'Event', customDefinition: true, description: 'Max scroll percentage' },
                ],
                metrics: [
                  { apiName: 'sessions', uiName: 'Sessions', category: 'Session', type: 'TYPE_INTEGER' },
                  { apiName: 'customEvent:cta_clicks', uiName: 'CTA Clicks', category: 'Event', customDefinition: true, type: 'TYPE_INTEGER' },
                ],
              },
            }
          : undefined,
    ]);
    const client = await connect(impl);
    const custom = await call(client, 'ga4_get_metadata', { customOnly: true });
    assert.equal(custom.isError, false);
    assert.equal(custom.json.custom_dimensions_count, 2);
    assert.equal(custom.json.custom_metrics_count, 1);
    assert.equal(custom.json.dimensions.length, 2);
    assert.equal(custom.json.metrics.length, 1);

    const search = await call(client, 'ga4_get_metadata', { kind: 'dimensions', search: 'scroll' });
    assert.equal(search.isError, false);
    assert.deepEqual(search.json.dimensions.map((d: any) => d.api_name), ['customEvent:scroll_depth']);
    assert.equal(search.json.metrics, undefined);
  });

  it('explains missing key, disabled API, and missing property access with available properties', async () => {
    const { impl: noop } = mockFetch([]);
    const missingKeyClient = await connect(noop, null, PROPERTY_ID, 'GOOGLE_SEARCH_CONSOLE_KEY');
    const missingRes = await call(missingKeyClient, 'ga4_run_report', {});
    assert.equal(missingRes.isError, true);
    assert.match(missingRes.text, /add GOOGLE_SEARCH_CONSOLE_KEY/);

    const { impl: disabledFetch } = mockFetch([
      tokenRoute,
      (c) =>
        c.url.endsWith(':runReport')
          ? {
              status: 403,
              json: {
                error: {
                  code: 403,
                  message: 'Google Analytics Data API has not been used in project 123 before or it is disabled.',
                  details: [{ reason: 'SERVICE_DISABLED' }],
                },
              },
            }
          : undefined,
    ]);
    const disabledClient = await connect(disabledFetch);
    const disabledRes = await call(disabledClient, 'ga4_run_report', {});
    assert.equal(disabledRes.isError, true);
    assert.match(disabledRes.text, /Google Analytics Data API.*Enable/);

    const { impl: noAccessFetch } = mockFetch([
      tokenRoute,
      (c) => (c.url.endsWith(':runReport') ? { status: 403, json: { error: { code: 403, message: 'User does not have sufficient permissions for this property.' } } } : undefined),
      (c) =>
        c.url.startsWith(`${ANALYTICS_ADMIN_API}/accountSummaries`)
          ? {
              json: {
                accountSummaries: [
                  { displayName: 'Wakey', propertySummaries: [{ property: 'properties/999888777', displayName: 'wakey.care GA4' }] },
                ],
              },
            }
          : undefined,
    ]);
    const noAccessClient = await connect(noAccessFetch);
    const noAccessRes = await call(noAccessClient, 'ga4_run_report', {});
    assert.equal(noAccessRes.isError, true);
    assert.match(noAccessRes.text, /999888777 \(wakey\.care GA4\)/);
  });

  it('stdio server starts, lists the three tools, and reports a missing key cleanly', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('./mcp-server.ts', import.meta.url))],
      env: { PATH: process.env.PATH ?? '', CREW_GA4_PROPERTY_ID: PROPERTY_ID },
    });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), [...GA4_TOOLS].sort());
      const r = (await client.callTool({ name: 'ga4_run_report', arguments: {} })) as { isError?: boolean; content: { text: string }[] };
      assert.equal(r.isError, true);
      assert.match(r.content[0]!.text, /GOOGLE_ANALYTICS_KEY/);
    } finally {
      await client.close();
    }
  });
});
