// Google OAuth (headless) — refresh-token → access-token, for Gmail + Sheets + Drive read.
//
// The outreach inbox is a Google account; we authenticate with a stored OAuth refresh token (a one-time
// consent the operator runs via scripts/google-oauth-setup.mjs; scopes gmail.modify + spreadsheets +
// drive.readonly). gmail.modify is broad enough to send mail, so the scope is NOT what prevents sending:
// the never-send guarantee is enforced in code (gmail.ts has no send function) and by
// src/safety/never-send.test.ts. Direct REST, like apollo.ts (no SDK, no live MCP). The access token is
// cached until just before expiry.
//
// Env: GOOGLE_OAUTH_CLIENT_ID + GOOGLE_OAUTH_CLIENT_SECRET + GOOGLE_OAUTH_REFRESH_TOKEN.

import { resilientFetch, type RetryMode } from './http';

let cached: { token: string; expiresAt: number } | null = null;

/** A valid Google access token (refreshed + cached). Throws if the OAuth env is missing/invalid. */
export async function getGoogleAccessToken(): Promise<string> {
  if (cached && Date.now() < cached.expiresAt - 60_000) return cached.token; // 60s safety margin
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_OAUTH_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Google OAuth env not set (GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET / GOOGLE_OAUTH_REFRESH_TOKEN)');
  }
  let res: Response;
  try {
    // Token refresh is idempotent (refresh_token grant) → safe to retry transient 429/5xx/timeout.
    res = await resilientFetch(
      'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
      },
      { label: 'Google token refresh', timeoutMs: 30_000, mode: 'idempotent' },
    );
  } catch (e) {
    throw new Error(`Google token refresh failed/timed out: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Google token refresh ${res.status}: ${text.slice(0, 300)}`);
  }
  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new Error('Google token refresh returned no access_token');
  cached = { token: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
  return cached.token;
}

/**
 * Authenticated fetch against a Google API. Injects the bearer token; throws on non-2xx. The retry `mode`
 * defaults to 'at-most-once' (safe for writes — a Gmail draft create must never be re-issued on a
 * 5xx/timeout); read/idempotent callers (message list/get, Sheets clear/overwrite) pass 'idempotent'.
 */
export async function googleFetch(url: string, init: RequestInit = {}, mode: RetryMode = 'at-most-once'): Promise<any> {
  const token = await getGoogleAccessToken();
  let res: Response;
  try {
    res = await resilientFetch(
      url,
      { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } },
      { label: `Google ${url}`, timeoutMs: 60_000, mode },
    );
  } catch (e) {
    throw new Error(`Google ${url} request failed/timed out: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Google ${url} ${res.status}: ${text.slice(0, 300)}`);
  }
  if (res.status === 204) return null;
  return res.json();
}
