// A small client for the Google Analytics Data API (v1beta), bound to one GA4
// property. Reading only (scope analytics.readonly). Setup problems come back
// as messages that say what the owner has to do, including which properties
// the service account can see when the Analytics Admin API is also enabled.

import { Ga4Auth, KEY_VAR } from './auth.ts';

export const ANALYTICS_DATA_API = 'https://analyticsdata.googleapis.com/v1beta';
export const ANALYTICS_ADMIN_API = 'https://analyticsadmin.googleapis.com/v1beta';

/**
 * The GA4 numeric property id: accepts "123456789", 123456789, or
 * "properties/123456789" and returns "123456789". Rejects Measurement IDs
 * ("G-...") with a message pointing at Property details.
 */
export function normalizePropertyId(propertyId: string | number): string {
  const raw = String(propertyId).trim();
  const id = raw.replace(/^properties\//i, '');
  if (/^G-/i.test(id)) {
    throw new Error(
      `GA4 propertyId "${propertyId}" is a Measurement ID, not a Property ID. Find the numeric Property ID in Google Analytics → Admin → Property → Property details.`,
    );
  }
  if (!/^\d+$/.test(id)) {
    throw new Error(`GA4 propertyId "${propertyId}" must be a numeric Property ID (e.g. "123456789" or "properties/123456789").`);
  }
  return id;
}

export class Ga4Client {
  readonly propertyId: string;
  readonly auth: Ga4Auth;
  readonly keyVar: string;
  private readonly fetchImpl: typeof fetch;

  constructor(propertyId: string, auth: Ga4Auth, fetchImpl: typeof fetch = fetch, keyVar = KEY_VAR) {
    this.propertyId = normalizePropertyId(propertyId);
    this.auth = auth;
    this.fetchImpl = fetchImpl;
    this.keyVar = keyVar;
  }

  /** POST /properties/{propertyId}:runReport */
  runReport(body: Record<string, unknown>) {
    return this.propertyCall<Ga4ReportResponse>(`${ANALYTICS_DATA_API}/properties/${this.propertyId}:runReport`, { method: 'POST', body });
  }

  /** POST /properties/{propertyId}:runRealtimeReport */
  runRealtimeReport(body: Record<string, unknown>) {
    return this.propertyCall<Ga4ReportResponse>(`${ANALYTICS_DATA_API}/properties/${this.propertyId}:runRealtimeReport`, { method: 'POST', body });
  }

  /** GET /properties/{propertyId}/metadata */
  getMetadata() {
    return this.propertyCall<Ga4MetadataResponse>(`${ANALYTICS_DATA_API}/properties/${this.propertyId}/metadata`, { method: 'GET' });
  }

  /** GET accountSummaries: properties this service account can see (requires Analytics Admin API). */
  async listProperties(): Promise<{ propertyId: string; displayName: string; account?: string }[]> {
    const r = await this.request<{
      accountSummaries?: { displayName?: string; propertySummaries?: { property?: string; displayName?: string }[] }[];
    }>(`${ANALYTICS_ADMIN_API}/accountSummaries?pageSize=200`, { method: 'GET' });
    const out: { propertyId: string; displayName: string; account?: string }[] = [];
    for (const acc of r.accountSummaries ?? []) {
      for (const p of acc.propertySummaries ?? []) {
        const id = p.property?.replace(/^properties\//, '');
        if (id) out.push({ propertyId: id, displayName: p.displayName ?? id, account: acc.displayName });
      }
    }
    return out;
  }

  private async propertyCall<T>(url: string, init: { method: string; body?: unknown }): Promise<T> {
    try {
      return await this.request<T>(url, init);
    } catch (err) {
      if (err instanceof Ga4ApiError && (err.status === 403 || err.status === 404) && !err.serviceDisabled) {
        throw new Error(await this.explainNoAccess(err));
      }
      throw err;
    }
  }

  private async explainNoAccess(err: Ga4ApiError): Promise<string> {
    const email = this.auth.key.clientEmail;
    const addUser = `In Google Analytics, open Admin → Property → Property access management → Add users, enter ${email} with role Viewer.`;
    let props: { propertyId: string; displayName: string; account?: string }[];
    try {
      props = await this.listProperties();
    } catch {
      return `No access to GA4 property ${this.propertyId} (${err.message}). ${addUser}`;
    }
    const match = props.find((p) => p.propertyId === this.propertyId);
    if (match) return `GA4 refused the call for property ${this.propertyId} (${match.displayName}): ${err.message}.`;
    if (!props.length) return `The service account ${email} has no access to any GA4 property, so not to ${this.propertyId}. ${addUser}`;
    return (
      `The service account ${email} has no access to GA4 property ${this.propertyId}. It can see: ` +
      `${props.map((p) => `${p.propertyId} (${p.displayName})`).join(', ')}. ` +
      `If one of these is the right property, set propertyId in ga4Connection to it. Otherwise: ${addUser}`
    );
  }

  private async request<T>(url: string, init: { method: string; body?: unknown }, retried = false): Promise<T> {
    const token = await this.auth.accessToken();
    const res = await this.fetchImpl(url, {
      method: init.method,
      headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status === 401 && !retried) {
      this.auth.invalidate();
      return this.request<T>(url, init, true);
    }
    const body = (await res.json().catch(() => null)) as (T & { error?: GoogleErrorBody }) | null;
    if (!res.ok) throw new Ga4ApiError(res.status, body?.error, this.keyVar);
    if (!body) throw new Error(`GA4: HTTP ${res.status} with no JSON body`);
    return body;
  }
}

interface GoogleErrorBody {
  code?: number;
  message?: string;
  status?: string;
  details?: { reason?: string }[];
  errors?: { reason?: string }[];
}

export class Ga4ApiError extends Error {
  readonly status: number;
  readonly serviceDisabled: boolean;
  constructor(status: number, error?: GoogleErrorBody, keyVar = KEY_VAR) {
    const raw = error?.message ?? `HTTP ${status}`;
    const reasons = [...(error?.details ?? []), ...(error?.errors ?? [])].map((d) => d.reason);
    const serviceDisabled =
      reasons.includes('SERVICE_DISABLED') || reasons.includes('accessNotConfigured') || /has not been used in project|is disabled/i.test(raw);
    let message = `GA4: ${raw}`;
    if (serviceDisabled) {
      message =
        `The Google Analytics Data API is not enabled in the service account's Google Cloud project. ` +
        `Enable it (Google Cloud console → APIs & Services → Library → "Google Analytics Data API" → Enable), wait a few minutes and try again. Google said: ${raw}`;
    } else if (status === 429) {
      message = `GA4 API quota reached (${raw}). Wait a moment or request fewer dimensions/rows and try again.`;
    } else if (status === 401) {
      message = `GA4 refused the access token (${raw}). Check that ${keyVar} holds a current key.`;
    }
    super(message);
    this.status = status;
    this.serviceDisabled = serviceDisabled;
  }
}

export interface Ga4ReportResponse {
  dimensionHeaders?: { name: string }[];
  metricHeaders?: { name: string; type?: string }[];
  rows?: { dimensionValues?: { value?: string }[]; metricValues?: { value?: string }[] }[];
  rowCount?: number;
  metadata?: {
    currencyCode?: string;
    timeZone?: string;
    dataLossFromOtherRow?: boolean;
    samplingMetadatas?: { samplesReadCount?: string; samplingSpaceSize?: string }[];
  };
}

export interface Ga4MetadataField {
  apiName: string;
  uiName?: string;
  description?: string;
  category?: string;
  customDefinition?: boolean;
  deprecatedApiNames?: string[];
  type?: string;
}

export interface Ga4MetadataResponse {
  name?: string;
  dimensions?: Ga4MetadataField[];
  metrics?: Ga4MetadataField[];
}
