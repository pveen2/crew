// The GA4 tools, on an McpServer that mcp-server.ts connects to stdio (and the
// tests to an in-memory transport). Three reading tools for the one GA4
// property the connection names; the agent cannot pick another. Answers are
// flattened and trimmed for an agent's context.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Ga4Auth, KEY_VAR, parseServiceAccountKey } from './auth.ts';
import { Ga4Client, normalizePropertyId, type Ga4MetadataField, type Ga4ReportResponse } from './client.ts';

export { GA4_TOOLS } from './tools.ts';

const FRESHNESS =
  'GA4 standard properties take 24-48 hours to finish processing recent data (today and yesterday can still change). Dates use the property time zone.';
const MAX_REPORT_ROWS = 1000;
const MAX_REALTIME_ROWS = 500;
const MAX_METADATA_ITEMS = 200;

const API_NAME = z.string().regex(/^[A-Za-z][A-Za-z0-9_:]*$/, 'GA4 dimension or metric API name (e.g. pagePath, screenPageViews, customEvent:cta_name)');
const GA4_DATE = z
  .string()
  .regex(/^(?:\d{4}-\d{2}-\d{2}|today|yesterday|\d+daysAgo)$/, 'YYYY-MM-DD, today, yesterday, or NdaysAgo (e.g. 28daysAgo)');

const DIM_FILTER_SCHEMA = z.object({
  dimension: API_NAME.describe('GA4 dimension API name, e.g. pagePath, landingPagePlusQueryString, eventName, sessionSource'),
  operator: z
    .enum(['equals', 'beginsWith', 'endsWith', 'contains', 'regex', 'partialRegex', 'notEquals', 'notContains', 'notRegex'])
    .default('equals'),
  value: z.string().min(1).max(4096),
  caseSensitive: z.boolean().optional().describe('Default false.'),
});

const METRIC_FILTER_SCHEMA = z.object({
  metric: API_NAME.describe('GA4 metric API name, e.g. sessions, screenPageViews, eventCount'),
  operator: z.enum(['equals', 'lessThan', 'lessThanOrEqual', 'greaterThan', 'greaterThanOrEqual']),
  value: z.number(),
});

type DimFilter = z.infer<typeof DIM_FILTER_SCHEMA>;
type MetricFilter = z.infer<typeof METRIC_FILTER_SCHEMA>;

const STRING_MATCH: Record<DimFilter['operator'], { matchType: string; negate?: boolean }> = {
  equals: { matchType: 'EXACT' },
  beginsWith: { matchType: 'BEGINS_WITH' },
  endsWith: { matchType: 'ENDS_WITH' },
  contains: { matchType: 'CONTAINS' },
  regex: { matchType: 'FULL_REGEXP' },
  partialRegex: { matchType: 'PARTIAL_REGEXP' },
  notEquals: { matchType: 'EXACT', negate: true },
  notContains: { matchType: 'CONTAINS', negate: true },
  notRegex: { matchType: 'FULL_REGEXP', negate: true },
};

const NUMERIC_OP: Record<MetricFilter['operator'], string> = {
  equals: 'EQUAL',
  lessThan: 'LESS_THAN',
  lessThanOrEqual: 'LESS_THAN_OR_EQUAL',
  greaterThan: 'GREATER_THAN',
  greaterThanOrEqual: 'GREATER_THAN_OR_EQUAL',
};

function asText(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 1) }] };
}

function asError(err: unknown) {
  return { isError: true, content: [{ type: 'text' as const, text: String((err as Error)?.message ?? err) }] };
}

export function buildDimensionFilter(filters: DimFilter[] | undefined): Record<string, unknown> | undefined {
  if (!filters?.length) return undefined;
  const expressions = filters.map((f) => {
    const spec = STRING_MATCH[f.operator];
    const base = {
      filter: {
        fieldName: f.dimension,
        stringFilter: {
          matchType: spec.matchType,
          value: f.value,
          caseSensitive: f.caseSensitive ?? false,
        },
      },
    };
    return spec.negate ? { notExpression: base } : base;
  });
  return expressions.length === 1 ? expressions[0] : { andGroup: { expressions } };
}

export function buildMetricFilter(filters: MetricFilter[] | undefined): Record<string, unknown> | undefined {
  if (!filters?.length) return undefined;
  const expressions = filters.map((f) => ({
    filter: {
      fieldName: f.metric,
      numericFilter: {
        operation: NUMERIC_OP[f.operator],
        value: Number.isInteger(f.value) ? { int64Value: String(f.value) } : { doubleValue: f.value },
      },
    },
  }));
  return expressions.length === 1 ? expressions[0] : { andGroup: { expressions } };
}

function parseMetricValue(raw: string | undefined, type?: string): number | string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  if (type === 'TYPE_INTEGER' || Number.isInteger(n)) return n;
  return Number(n.toFixed(4));
}

function flattenRows(r: Ga4ReportResponse): Record<string, unknown>[] {
  const dimHeaders = r.dimensionHeaders ?? [];
  const metHeaders = r.metricHeaders ?? [];
  return (r.rows ?? []).map((row) => {
    const out: Record<string, unknown> = {};
    dimHeaders.forEach((h, i) => {
      out[h.name] = row.dimensionValues?.[i]?.value ?? null;
    });
    metHeaders.forEach((h, i) => {
      out[h.name] = parseMetricValue(row.metricValues?.[i]?.value, h.type);
    });
    return out;
  });
}

function trimMetadata(items: Ga4MetadataField[], search: string | undefined, category: string | undefined, customOnly: boolean, limit: number) {
  const q = search?.trim().toLowerCase();
  const cat = category?.trim().toLowerCase();
  const filtered = items.filter((it) => {
    if (customOnly && !it.customDefinition) return false;
    if (cat && (it.category ?? '').toLowerCase() !== cat) return false;
    if (q) {
      const hay = `${it.apiName} ${it.uiName ?? ''} ${it.category ?? ''} ${it.description ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return {
    matched: filtered.length,
    truncated: filtered.length > limit,
    items: filtered.slice(0, limit).map((it) => ({
      api_name: it.apiName,
      ui_name: it.uiName ?? null,
      category: it.category ?? null,
      custom: Boolean(it.customDefinition),
      ...(it.type ? { type: it.type } : {}),
      description: it.description ?? null,
    })),
  };
}

export interface Ga4ServerOptions {
  propertyId: string | number;
  /** Environment variable name shown in setup/error hints. Default GOOGLE_ANALYTICS_KEY. */
  keyVar?: string;
  /** The service account's JSON key (or base64 of it); read on the first call. */
  readKey: () => string | undefined;
  fetch?: typeof fetch;
  now?: () => Date;
}

export function createGa4Server(opts: Ga4ServerOptions): McpServer {
  const propertyId = normalizePropertyId(opts.propertyId);
  const keyVar = opts.keyVar?.trim() || KEY_VAR;
  const fetchImpl = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());

  let client: Ga4Client | undefined;
  const ga4 = () => {
    if (!client) {
      const raw = opts.readKey();
      if (!raw?.trim()) {
        throw new Error(
          `Google Analytics 4 is not set up: add ${keyVar} (the service account's JSON key, or base64 of it) to the Crew environment (Settings, or .env.local).`,
        );
      }
      client = new Ga4Client(propertyId, new Ga4Auth(parseServiceAccountKey(raw, keyVar), fetchImpl), fetchImpl, keyVar);
    }
    return client;
  };

  const server = new McpServer({ name: 'ga4', version: '0.1.0' });
  const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

  server.registerTool(
    'ga4_run_report',
    {
      description:
        `Run a Google Analytics 4 report on property ${propertyId}: traffic, page paths, landing pages, UTMs/channels, engagement time, bounce/engagement rate, scroll events, and custom CTA/click events. ` +
        'Useful dimensions: pagePath, landingPagePlusQueryString, eventName, sessionSource, sessionMedium, sessionCampaignName, sessionDefaultChannelGroup, deviceCategory, country, date. ' +
        'Useful metrics: sessions, activeUsers, totalUsers, screenPageViews, engagementRate, bounceRate, userEngagementDuration, averageSessionDuration, eventCount, keyEvents, conversions, purchaseRevenue. ' +
        'Call ga4_get_metadata to discover custom event parameters or custom dimensions on this property. ' +
        FRESHNESS,
      inputSchema: {
        metrics: z
          .array(API_NAME)
          .min(1)
          .max(10)
          .optional()
          .describe('Metric API names (1-10). Default ["sessions", "activeUsers", "screenPageViews", "engagementRate", "userEngagementDuration"].'),
        dimensions: z
          .array(API_NAME)
          .max(9)
          .optional()
          .describe('Dimension API names (0-9). Default [] (one property total row).'),
        startDate: GA4_DATE.optional().describe('First day: YYYY-MM-DD, today, yesterday, or NdaysAgo. Default "28daysAgo".'),
        endDate: GA4_DATE.optional().describe('Last day: YYYY-MM-DD, today, yesterday, or NdaysAgo. Default "yesterday".'),
        dimensionFilters: z.array(DIM_FILTER_SCHEMA).max(10).optional().describe('Dimension filters; all must match.'),
        metricFilters: z.array(METRIC_FILTER_SCHEMA).max(10).optional().describe('Metric filters; all must match.'),
        orderBy: z
          .object({
            field: API_NAME.describe('A metric or dimension API name from this query.'),
            type: z.enum(['metric', 'dimension']).optional().describe('Inferred from metrics/dimensions if omitted.'),
            desc: z.boolean().optional().describe('Default true for metrics, false for dimensions.'),
          })
          .optional(),
        limit: z.number().int().min(1).max(MAX_REPORT_ROWS).optional().describe(`Rows to return (1-${MAX_REPORT_ROWS}). Default 100.`),
        offset: z.number().int().min(0).optional().describe('Skip this many rows (paging). Default 0.'),
      },
      annotations: READ,
    },
    async ({ metrics, dimensions, startDate, endDate, dimensionFilters, metricFilters, orderBy, limit, offset }) => {
      try {
        const mets = metrics ?? ['sessions', 'activeUsers', 'screenPageViews', 'engagementRate', 'userEngagementDuration'];
        const dims = dimensions ?? [];
        if (new Set(mets).size !== mets.length) return asError('Each metric may appear only once.');
        if (new Set(dims).size !== dims.length) return asError('Each dimension may appear only once.');
        const start = startDate ?? '28daysAgo';
        const end = endDate ?? 'yesterday';
        if (/^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end) && start > end) {
          return asError(`startDate ${start} is after endDate ${end}.`);
        }

        let orderBys: Record<string, unknown>[] | undefined;
        if (orderBy) {
          const inferredType = orderBy.type ?? (mets.includes(orderBy.field) ? 'metric' : dims.includes(orderBy.field) ? 'dimension' : undefined);
          if (!inferredType) {
            return asError(`orderBy.field "${orderBy.field}" must be listed in metrics or dimensions.`);
          }
          if (inferredType === 'metric' && !mets.includes(orderBy.field)) {
            return asError(`orderBy metric "${orderBy.field}" must also be included in metrics.`);
          }
          if (inferredType === 'dimension' && !dims.includes(orderBy.field)) {
            return asError(`orderBy dimension "${orderBy.field}" must also be included in dimensions.`);
          }
          orderBys = [
            inferredType === 'metric'
              ? { metric: { metricName: orderBy.field }, desc: orderBy.desc ?? true }
              : { dimension: { dimensionName: orderBy.field }, desc: orderBy.desc ?? false },
          ];
        }

        const rowLimit = limit ?? 100;
        const rowOffset = offset ?? 0;
        const dimFilter = buildDimensionFilter(dimensionFilters);
        const metFilter = buildMetricFilter(metricFilters);

        const body: Record<string, unknown> = {
          dateRanges: [{ startDate: start, endDate: end }],
          metrics: mets.map((name) => ({ name })),
          ...(dims.length ? { dimensions: dims.map((name) => ({ name })) } : {}),
          ...(dimFilter ? { dimensionFilter: dimFilter } : {}),
          ...(metFilter ? { metricFilter: metFilter } : {}),
          ...(orderBys ? { orderBys } : {}),
          limit: String(rowLimit),
          ...(rowOffset ? { offset: String(rowOffset) } : {}),
        };

        const r = await ga4().runReport(body);
        const rows = flattenRows(r);
        const totalRows = r.rowCount ?? rows.length;
        const hasMore = rowOffset + rows.length < totalRows;
        return asText({
          property_id: propertyId,
          date_range: { start, end, time_zone: r.metadata?.timeZone ?? null },
          ...(r.metadata?.currencyCode ? { currency_code: r.metadata.currencyCode } : {}),
          data_freshness: FRESHNESS,
          dimensions: dims,
          metrics: mets,
          ...(dimensionFilters?.length ? { dimension_filters: dimensionFilters } : {}),
          ...(metricFilters?.length ? { metric_filters: metricFilters } : {}),
          ...(r.metadata?.dataLossFromOtherRow ? { data_loss_from_other_row: true } : {}),
          ...(r.metadata?.samplingMetadatas?.length ? { sampled: r.metadata.samplingMetadatas } : {}),
          row_count: rows.length,
          total_rows: totalRows,
          more_rows: hasMore ? `yes: ask again with offset ${rowOffset + rows.length}` : false,
          rows,
        });
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'ga4_run_realtime_report',
    {
      description:
        `Run a Google Analytics 4 realtime report on property ${propertyId} covering the last 30 minutes. ` +
        'Useful for verifying whether page_view, scroll, or custom CTA events are currently firing. ' +
        'Realtime supports a smaller set of dimensions (e.g. unifiedScreenName, eventName, country, city, deviceCategory, minutesAgo) and metrics (activeUsers, eventCount, screenPageViews, keyEvents).',
      inputSchema: {
        metrics: z.array(API_NAME).min(1).max(5).optional().describe('Realtime metric API names (1-5). Default ["activeUsers", "eventCount"].'),
        dimensions: z.array(API_NAME).max(5).optional().describe('Realtime dimension API names (0-5). Default ["eventName"].'),
        startMinutesAgo: z.number().int().min(0).max(29).optional().describe('Window start in minutes ago (0-29). Default 29.'),
        endMinutesAgo: z.number().int().min(0).max(29).optional().describe('Window end in minutes ago (0-29). Default 0.'),
        dimensionFilters: z.array(DIM_FILTER_SCHEMA).max(10).optional().describe('Dimension filters; all must match.'),
        limit: z.number().int().min(1).max(MAX_REALTIME_ROWS).optional().describe(`Rows to return (1-${MAX_REALTIME_ROWS}). Default 100.`),
      },
      annotations: READ,
    },
    async ({ metrics, dimensions, startMinutesAgo, endMinutesAgo, dimensionFilters, limit }) => {
      try {
        const mets = metrics ?? ['activeUsers', 'eventCount'];
        const dims = dimensions ?? ['eventName'];
        if (new Set(mets).size !== mets.length) return asError('Each metric may appear only once.');
        if (new Set(dims).size !== dims.length) return asError('Each dimension may appear only once.');
        const startMin = startMinutesAgo ?? 29;
        const endMin = endMinutesAgo ?? 0;
        if (startMin < endMin) return asError(`startMinutesAgo (${startMin}) must be greater than or equal to endMinutesAgo (${endMin}).`);

        const dimFilter = buildDimensionFilter(dimensionFilters);
        const body: Record<string, unknown> = {
          metrics: mets.map((name) => ({ name })),
          ...(dims.length ? { dimensions: dims.map((name) => ({ name })) } : {}),
          minuteRanges: [{ startMinutesAgo: startMin, endMinutesAgo: endMin }],
          ...(dimFilter ? { dimensionFilter: dimFilter } : {}),
          limit: String(limit ?? 100),
        };

        const r = await ga4().runRealtimeReport(body);
        const rows = flattenRows(r);
        return asText({
          property_id: propertyId,
          checked_at: now().toISOString(),
          window: { start_minutes_ago: startMin, end_minutes_ago: endMin },
          dimensions: dims,
          metrics: mets,
          row_count: rows.length,
          total_rows: r.rowCount ?? rows.length,
          rows,
        });
      } catch (err) {
        return asError(err);
      }
    },
  );

  server.registerTool(
    'ga4_get_metadata',
    {
      description:
        `List available dimensions and metrics for GA4 property ${propertyId}, including custom dimensions and custom metrics (customEvent:*, customUser:*, customItem:*). ` +
        'Filter with search, category or customOnly to keep results compact.',
      inputSchema: {
        kind: z.enum(['all', 'dimensions', 'metrics']).optional().describe('Default "all".'),
        customOnly: z.boolean().optional().describe('Only return custom definitions configured on this property. Default false.'),
        search: z.string().max(200).optional().describe('Case-insensitive substring filter on apiName, uiName, category or description (e.g. "scroll", "page", "utm").'),
        category: z.string().max(100).optional().describe('Exact category name (case-insensitive), e.g. "Page / screen", "Event", "Traffic source".'),
        limit: z.number().int().min(1).max(MAX_METADATA_ITEMS).optional().describe(`Max items per list (1-${MAX_METADATA_ITEMS}). Default 50.`),
      },
      annotations: READ,
    },
    async ({ kind, customOnly, search, category, limit }) => {
      try {
        const r = await ga4().getMetadata();
        const allDims = r.dimensions ?? [];
        const allMets = r.metrics ?? [];
        const lim = limit ?? 50;
        const onlyCustom = customOnly ?? false;
        const k = kind ?? 'all';
        const categories = [...new Set([...allDims, ...allMets].map((x) => x.category).filter((c): c is string => Boolean(c)))].sort();

        const out: Record<string, unknown> = {
          property_id: propertyId,
          total_dimensions: allDims.length,
          total_metrics: allMets.length,
          custom_dimensions_count: allDims.filter((d) => d.customDefinition).length,
          custom_metrics_count: allMets.filter((m) => m.customDefinition).length,
          categories,
        };
        if (k === 'all' || k === 'dimensions') {
          const d = trimMetadata(allDims, search, category, onlyCustom, lim);
          out.dimensions_matched = d.matched;
          if (d.truncated) out.more_dimensions = `showing ${lim} of ${d.matched}: narrow with search, category or customOnly`;
          out.dimensions = d.items;
        }
        if (k === 'all' || k === 'metrics') {
          const m = trimMetadata(allMets, search, category, onlyCustom, lim);
          out.metrics_matched = m.matched;
          if (m.truncated) out.more_metrics = `showing ${lim} of ${m.matched}: narrow with search, category or customOnly`;
          out.metrics = m.items;
        }
        return asText(out);
      } catch (err) {
        return asError(err);
      }
    },
  );

  return server;
}
