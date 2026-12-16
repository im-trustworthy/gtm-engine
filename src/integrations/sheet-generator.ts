// Google Sheet generator — an optional ONE-WAY mirror, written from Supabase data (not a sync).
//
// Privacy: work_email only; never personal email/phone on the Sheet — the caller builds the
// snapshot and is responsible for that filtering.
//
// Auth via the shared OAuth token (google-auth.ts). Until the OAuth env + GTM_CRM_SHEET_ID are set,
// regenerateSheet throws GoogleNotConfigured and the Stage phase logs a gap (degrade gracefully).

import { GoogleNotConfigured, googleConfigured } from './gmail';
import { googleFetch } from './google-auth';

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';

export type SheetTab = 'Master' | 'Send Queue' | 'Email Drafts Log' | 'AB Log' | 'Dashboard' | 'Run Log';

export interface SheetSnapshot {
  master: Record<string, unknown>[];
  sendQueue: Record<string, unknown>[];
  emailDraftsLog: Record<string, unknown>[];
  abLog: Record<string, unknown>[];
  dashboard: Record<string, unknown>[];
  runLog: Record<string, unknown>[];
}

/** Rows of objects → a 2D values grid (header row from the union of keys, then one row each). */
function toValues(rows: Record<string, unknown>[]): unknown[][] {
  if (rows.length === 0) return [['(empty)']];
  const headers = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  const cell = (v: unknown): unknown => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : v);
  return [headers, ...rows.map((r) => headers.map((h) => cell(r[h])))];
}

/** Regenerate every tab one-way from a Supabase snapshot (clear + rewrite). */
export async function regenerateSheet(snapshot: SheetSnapshot): Promise<void> {
  if (!googleConfigured()) throw new GoogleNotConfigured('regenerateSheet');
  const sheetId = process.env.GTM_CRM_SHEET_ID;
  if (!sheetId) throw new GoogleNotConfigured('regenerateSheet (GTM_CRM_SHEET_ID not set)');

  const tabs: Array<[SheetTab, Record<string, unknown>[]]> = [
    ['Master', snapshot.master],
    ['Send Queue', snapshot.sendQueue],
    ['Email Drafts Log', snapshot.emailDraftsLog],
    ['AB Log', snapshot.abLog],
    ['Dashboard', snapshot.dashboard],
    ['Run Log', snapshot.runLog],
  ];

  // Ensure every tab exists (add any missing in one batchUpdate).
  const meta = await googleFetch(`${SHEETS}/${sheetId}?fields=sheets.properties.title`, {}, 'idempotent'); // read
  const existing = new Set(((meta.sheets ?? []) as Array<{ properties?: { title?: string } }>).map((s) => s.properties?.title));
  const addRequests = tabs.filter(([t]) => !existing.has(t)).map(([t]) => ({ addSheet: { properties: { title: t } } }));
  if (addRequests.length) {
    // addSheet is NOT idempotent (re-adding an existing tab errors) → safe default (at-most-once).
    await googleFetch(`${SHEETS}/${sheetId}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests: addRequests }) });
  }

  // Clear then rewrite each tab from A1. Both clear and a RAW values overwrite are idempotent (the final
  // state is the same whether applied once or twice) → safe to retry transient failures.
  for (const [tab, rows] of tabs) {
    await googleFetch(`${SHEETS}/${sheetId}/values/${encodeURIComponent(tab)}:clear`, { method: 'POST', body: '{}' }, 'idempotent');
    await googleFetch(
      `${SHEETS}/${sheetId}/values/${encodeURIComponent(`${tab}!A1`)}?valueInputOption=RAW`,
      { method: 'PUT', body: JSON.stringify({ values: toValues(rows) }) },
      'idempotent',
    );
  }
}
