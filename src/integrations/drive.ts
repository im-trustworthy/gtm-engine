// Google Drive integration — READ-ONLY. The AE reads the team's recurring sales-meeting notes (Google Docs
// matched by title, e.g. a weekly sales meeting) for week-over-week context.
//
// STRUCTURAL GUARANTEE: search + export only. No write/create/delete/update function exists here — do not
// add one. The granted scope is drive.readonly, which CANNOT mutate Drive, by design. Direct Drive v3 REST,
// like gmail.ts / sheet-generator.ts (no SDK, no live MCP).
//
// Auth: the shared OAuth refresh token (google-auth.ts). Until the OAuth env is set, googleConfigured() is
// false and the entry points throw GoogleNotConfigured; loadMeetingTranscripts() swallows that (and any
// Drive error) and returns null, so a missing scope / Drive outage never aborts a qualify run (Phase-A-safe,
// mirrors Gmail reconciliation).

import { GoogleNotConfigured, googleConfigured } from './gmail';
import { getGoogleAccessToken, googleFetch } from './google-auth';
import { resilientFetch } from './http';

const DRIVE = 'https://www.googleapis.com/drive/v3/files';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
}

/** Escape backslashes + single quotes for a Drive `q` string literal (`name contains 'X'`). */
function escapeQ(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Search Drive Google-Docs whose title contains BOTH phrases, newest first (read-only/idempotent). One page
 * (pageSize 25) — a meeting series is usually weekly, so the most-recent few are always on page one. Throws
 * GoogleNotConfigured if the OAuth env is unset.
 */
export async function searchDocsByTitle(phrase1: string, phrase2: string, limit = 25): Promise<DriveFile[]> {
  if (!googleConfigured()) throw new GoogleNotConfigured('searchDocsByTitle');
  const q =
    `name contains '${escapeQ(phrase1)}' and name contains '${escapeQ(phrase2)}' ` +
    `and mimeType = 'application/vnd.google-apps.document' and trashed = false`;
  const url =
    `${DRIVE}?q=${encodeURIComponent(q)}` +
    `&fields=${encodeURIComponent('files(id,name,mimeType,modifiedTime)')}` +
    `&orderBy=${encodeURIComponent('modifiedTime desc')}` +
    `&pageSize=${Math.max(1, Math.min(100, limit))}` +
    `&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const json = await googleFetch(url, {}, 'idempotent'); // read-only — safe to retry
  const files = (json?.files ?? []) as DriveFile[];
  return files.slice(0, limit);
}

/**
 * Authenticated GET of a Drive endpoint whose body is text (export text/plain or text/csv, or alt=media for a
 * text file). Bypasses googleFetch — which always res.json()s (google-auth.ts) and would throw on a raw-text
 * body — and uses getGoogleAccessToken + resilientFetch + res.text() directly, the same primitive
 * google-auth.ts wraps. Read-only/idempotent.
 */
async function driveFetchText(url: string, label: string): Promise<string> {
  const token = await getGoogleAccessToken();
  let res: Response;
  try {
    res = await resilientFetch(url, { headers: { Authorization: `Bearer ${token}` } }, { label, timeoutMs: 60_000, mode: 'idempotent' });
  } catch (e) {
    throw new Error(`${label} request failed/timed out: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${label} ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.text();
}

/**
 * Export a Google Doc to plain text (read-only/idempotent). The export body is text/plain, not JSON, so this
 * goes through driveFetchText rather than googleFetch. Throws GoogleNotConfigured if the OAuth env is unset.
 */
export async function exportDocAsText(fileId: string): Promise<string> {
  if (!googleConfigured()) throw new GoogleNotConfigured('exportDocAsText');
  return driveFetchText(`${DRIVE}/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent('text/plain')}`, `Drive export ${fileId}`);
}

/** A Drive file whose type cannot be extracted to text here (e.g. a PDF/binary) — surfaced as a graceful note. */
export class UnsupportedDriveType extends Error {
  constructor(mimeType: string) {
    super(`Drive file type not extractable as text: ${mimeType || 'unknown'}`);
    this.name = 'UnsupportedDriveType';
  }
}

/** Parse a Drive / Docs / Sheets / Slides share URL (or a bare file id) into a fileId. Null if none found. */
export function parseDriveFileId(urlOrId: string): string | null {
  const s = (urlOrId ?? '').trim();
  if (!s) return null;
  const dPath = s.match(/\/d\/([a-zA-Z0-9_-]+)/); // /document/d/<id>, /spreadsheets/d/<id>, /file/d/<id>, /presentation/d/<id>
  if (dPath) return dPath[1]!;
  const idParam = s.match(/[?&]id=([a-zA-Z0-9_-]+)/); // open?id=<id>, uc?id=<id>
  if (idParam) return idParam[1]!;
  if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) return s; // a bare file id (no URL chrome)
  return null;
}

/** File metadata (mimeType drives the export-vs-download decision). Read-only/idempotent. */
export async function getDriveFileMeta(fileId: string): Promise<DriveFile> {
  if (!googleConfigured()) throw new GoogleNotConfigured('getDriveFileMeta');
  const url = `${DRIVE}/${encodeURIComponent(fileId)}?fields=${encodeURIComponent('id,name,mimeType,modifiedTime')}&supportsAllDrives=true`;
  return (await googleFetch(url, {}, 'idempotent')) as DriveFile; // read-only — safe to retry
}

/** Export a Google Sheet (first tab) to CSV. Read-only/idempotent. */
export async function exportSheetAsCsv(fileId: string): Promise<string> {
  if (!googleConfigured()) throw new GoogleNotConfigured('exportSheetAsCsv');
  return driveFetchText(`${DRIVE}/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent('text/csv')}`, `Drive export csv ${fileId}`);
}

/** Download a non-Google-native text file's bytes (alt=media). Read-only/idempotent. */
async function downloadFileText(fileId: string): Promise<string> {
  return driveFetchText(`${DRIVE}/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, `Drive download ${fileId}`);
}

/**
 * Read a Drive SHARE LINK (or bare id) as text. Resolves the id → mimeType, then dispatches:
 *   Google Doc / Slides  → exportDocAsText (text/plain)
 *   Google Sheet         → exportSheetAsCsv (first tab as CSV)
 *   text/* file          → alt=media
 *   anything else (PDF / binary) → throws UnsupportedDriveType (extraction is out of scope here).
 * Read-only/idempotent; throws GoogleNotConfigured if the OAuth env is unset.
 */
export async function readDriveLinkAsText(urlOrId: string): Promise<string> {
  if (!googleConfigured()) throw new GoogleNotConfigured('readDriveLinkAsText');
  const fileId = parseDriveFileId(urlOrId);
  if (!fileId) throw new Error(`Not a recognizable Drive link or id: ${(urlOrId ?? '').slice(0, 80)}`);
  const meta = await getDriveFileMeta(fileId);
  const mime = meta.mimeType ?? '';
  if (mime === 'application/vnd.google-apps.document' || mime === 'application/vnd.google-apps.presentation') return exportDocAsText(fileId);
  if (mime === 'application/vnd.google-apps.spreadsheet') return exportSheetAsCsv(fileId);
  if (mime.startsWith('text/')) return downloadFileText(fileId);
  throw new UnsupportedDriveType(mime);
}

export interface MeetingTranscriptOpts {
  phrase1: string;
  phrase2: string;
  maxDocs: number;
  maxCharsPerDoc: number;
  maxCharsTotal: number;
}

/**
 * Orchestrate search → export → cap into a single labeled context string for the AE input. Best-effort: returns
 * null when there are no transcripts, the OAuth env is unconfigured, or ANY Drive error occurs — this is
 * supplemental CONTEXT, never required, so it NEVER throws. Volume is capped here (not downstream — qualify.ts
 * does no truncation) so nothing oversized reaches the timeout-sensitive AE: most-recent maxDocs documents,
 * each head-truncated to maxCharsPerDoc, with maxCharsTotal capping the total transcript BODY text
 * concatenated. The per-doc "=== name ===" label headers + blank-line separators add a small bounded overhead
 * on top of that budget (≈ maxDocs × title length), so the returned string is body-budget + labels, not a
 * literal byte ceiling — fine for an AE prompt where the candidate-pool size, not this, is the real bound.
 */
export async function loadMeetingTranscripts(opts: MeetingTranscriptOpts): Promise<string | null> {
  try {
    const files = await searchDocsByTitle(opts.phrase1, opts.phrase2, opts.maxDocs);
    if (files.length === 0) return null;

    const blocks: string[] = [];
    let total = 0;
    for (const file of files) {
      if (total >= opts.maxCharsTotal) break;
      let text: string;
      try {
        text = await exportDocAsText(file.id);
      } catch {
        continue; // one bad doc must not kill the batch
      }
      const perDoc = text.slice(0, opts.maxCharsPerDoc);
      const remaining = opts.maxCharsTotal - total;
      const capped = perDoc.slice(0, remaining);
      if (capped.trim().length === 0) continue;
      const label = `=== ${file.name}${file.modifiedTime ? ` (modified ${file.modifiedTime})` : ''} ===`;
      blocks.push(`${label}\n${capped}`);
      total += capped.length;
    }
    return blocks.length > 0 ? blocks.join('\n\n') : null;
  } catch {
    return null; // GoogleNotConfigured, Drive 4xx/5xx, network — degrade to no context
  }
}
