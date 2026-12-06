// Google sign-in for Search Console (scope webmasters.readonly), backed by the
// shared service-account JWT helper in ../google/auth.ts.

import {
  GOOGLE_TOKEN_URL,
  GoogleServiceAccountTokenClient,
  parseGoogleServiceAccountKey,
  signGoogleServiceAccountJwt,
  type ServiceAccountKey,
} from '../google/auth.ts';

export { GOOGLE_TOKEN_URL, type ServiceAccountKey };
export const SEARCH_CONSOLE_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
export const KEY_VAR = 'GOOGLE_SEARCH_CONSOLE_KEY';

/** Reads the JSON key, as it is or base64-encoded. Throws a message that never contains the key. */
export function parseServiceAccountKey(raw: string | undefined): ServiceAccountKey {
  return parseGoogleServiceAccountKey(raw, { service: 'Search Console', keyVar: KEY_VAR });
}

/** The signed assertion for Google's token endpoint (RS256, one hour). */
export function signServiceAccountJwt(key: ServiceAccountKey, nowSec = Math.floor(Date.now() / 1000), scope = SEARCH_CONSOLE_SCOPE): string {
  return signGoogleServiceAccountJwt(key, scope, nowSec);
}

/** Access tokens for one service account, cached in memory until a minute before they expire. */
export class GoogleServiceAccountAuth extends GoogleServiceAccountTokenClient {
  constructor(key: ServiceAccountKey, fetchImpl: typeof fetch = fetch, now: () => number = Date.now) {
    super(key, SEARCH_CONSOLE_SCOPE, fetchImpl, now);
  }
}
