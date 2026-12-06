// Google sign-in for Google Analytics 4 (scope analytics.readonly), backed by
// the shared service-account JWT helper in ../google/auth.ts.

import {
  GOOGLE_TOKEN_URL,
  GoogleServiceAccountTokenClient,
  parseGoogleServiceAccountKey,
  signGoogleServiceAccountJwt,
  type ServiceAccountKey,
} from '../google/auth.ts';

export { GOOGLE_TOKEN_URL, type ServiceAccountKey };
export const GA4_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
export const KEY_VAR = 'GOOGLE_ANALYTICS_KEY';

/** Reads the JSON key, as it is or base64-encoded. Throws a message that never contains the key. */
export function parseServiceAccountKey(raw: string | undefined, keyVar = KEY_VAR): ServiceAccountKey {
  return parseGoogleServiceAccountKey(raw, { service: 'Google Analytics 4', keyVar });
}

/** The signed assertion for Google's token endpoint (RS256, one hour). */
export function signServiceAccountJwt(key: ServiceAccountKey, nowSec = Math.floor(Date.now() / 1000), scope = GA4_SCOPE): string {
  return signGoogleServiceAccountJwt(key, scope, nowSec);
}

/** Access tokens for one GA4 service account, cached in memory until a minute before they expire. */
export class Ga4Auth extends GoogleServiceAccountTokenClient {
  constructor(key: ServiceAccountKey, fetchImpl: typeof fetch = fetch, now: () => number = Date.now) {
    super(key, GA4_SCOPE, fetchImpl, now);
  }
}
