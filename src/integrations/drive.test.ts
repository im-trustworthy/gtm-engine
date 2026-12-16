// Drive integration — read-only contract + the search/export/cap behavior the AE grounding depends on.
//
// drive.ts uses BOTH the google-auth seam (googleFetch for the JSON search) AND getGoogleAccessToken +
// resilientFetch for the text/plain export (which must bypass googleFetch — that helper always res.json()s).
// We mock all of it so nothing hits the network. './gmail' is left REAL so googleConfigured()/GoogleNotConfigured
// behave for real (they read env / are plain classes — they never call the mocked googleFetch on this path).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';

vi.mock('./google-auth', () => ({ googleFetch: vi.fn(), getGoogleAccessToken: vi.fn() }));
vi.mock('./http', () => ({ resilientFetch: vi.fn() }));

import * as drive from './drive';
import { searchDocsByTitle, exportDocAsText, loadMeetingTranscripts, parseDriveFileId, readDriveLinkAsText, UnsupportedDriveType } from './drive';
import { googleFetch, getGoogleAccessToken } from './google-auth';
import { resilientFetch } from './http';
import { GoogleNotConfigured } from './gmail';

const mockGoogleFetch = googleFetch as unknown as Mock;
const mockGetToken = getGoogleAccessToken as unknown as Mock;
const mockResilient = resilientFetch as unknown as Mock;

const DOC = 'application/vnd.google-apps.document';
const OAUTH_ENV = ['GOOGLE_OAUTH_REFRESH_TOKEN', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'] as const;
const saved: Record<string, string | undefined> = {};

function configureGoogle(): void {
  for (const k of OAUTH_ENV) process.env[k] = 'test-value';
}
/** A minimal text/plain Response stand-in for the export endpoint. */
function textRes(body: string, ok = true, status = 200): Response {
  return { ok, status, text: () => Promise.resolve(body) } as unknown as Response;
}

beforeEach(() => {
  mockGoogleFetch.mockReset();
  mockGetToken.mockReset();
  mockResilient.mockReset();
  mockGetToken.mockResolvedValue('tok-default');
  for (const k of OAUTH_ENV) saved[k] = process.env[k];
  configureGoogle();
});
afterEach(() => {
  for (const k of OAUTH_ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('drive.ts structural read-only contract', () => {
  it('exposes search/export/load only — NO write/create/delete/update/send/insert/trash export', () => {
    const keys = Object.keys(drive);
    expect(keys).toContain('searchDocsByTitle');
    expect(keys).toContain('exportDocAsText');
    expect(keys).toContain('loadMeetingTranscripts');
    expect(keys.filter((k) => /write|create|delete|update|send|insert|trash|remove|patch|mutate|move|put|post|copy/i.test(k))).toEqual([]);
  });
});

describe('parseDriveFileId (pure)', () => {
  it.each([
    ['https://docs.google.com/document/d/1AbC_dEf-12345/edit?usp=sharing', '1AbC_dEf-12345'],
    ['https://docs.google.com/spreadsheets/d/SHEET_id-9/edit#gid=0', 'SHEET_id-9'],
    ['https://drive.google.com/file/d/FILE123abc/view', 'FILE123abc'],
    ['https://docs.google.com/presentation/d/SLIDES_7/edit', 'SLIDES_7'],
    ['https://drive.google.com/open?id=OPEN_id-7', 'OPEN_id-7'],
    ['https://drive.google.com/uc?id=UC_id-3&export=download', 'UC_id-3'],
    ['1aBcDeFgHiJkLmNoPqRsTuVwXyZ012345', '1aBcDeFgHiJkLmNoPqRsTuVwXyZ012345'], // bare id ≥20 chars
  ])('parses %s', (url, id) => {
    expect(parseDriveFileId(url)).toBe(id);
  });

  it.each(['', '   ', 'not a link', 'short', 'https://example.com/no-id'])('returns null for %s', (s) => {
    expect(parseDriveFileId(s)).toBeNull();
  });
});

describe('readDriveLinkAsText dispatch', () => {
  const docId = '1aBcDeFgHiJkLmNoPqRsTuVwXyZ012345';
  const metaWith = (mimeType: string) => mockGoogleFetch.mockResolvedValueOnce({ id: docId, name: 'X', mimeType, modifiedTime: 't' });

  it('Google Doc → export text/plain', async () => {
    metaWith('application/vnd.google-apps.document');
    mockResilient.mockResolvedValue(textRes('doc text'));
    const out = await readDriveLinkAsText(`https://docs.google.com/document/d/${docId}/edit`);
    expect(out).toBe('doc text');
    expect(mockResilient.mock.calls[0]![0] as string).toContain('export?mimeType=text%2Fplain');
  });

  it('Google Sheet → export text/csv', async () => {
    metaWith('application/vnd.google-apps.spreadsheet');
    mockResilient.mockResolvedValue(textRes('a,b,c'));
    const out = await readDriveLinkAsText(`https://docs.google.com/spreadsheets/d/${docId}/edit`);
    expect(out).toBe('a,b,c');
    expect(mockResilient.mock.calls[0]![0] as string).toContain('export?mimeType=text%2Fcsv');
  });

  it('text/* file → alt=media download', async () => {
    metaWith('text/plain');
    mockResilient.mockResolvedValue(textRes('raw text'));
    const out = await readDriveLinkAsText(`https://drive.google.com/file/d/${docId}/view`);
    expect(out).toBe('raw text');
    expect(mockResilient.mock.calls[0]![0] as string).toContain('alt=media');
  });

  it('PDF/binary → throws UnsupportedDriveType (not naively read as text)', async () => {
    metaWith('application/pdf');
    await expect(readDriveLinkAsText(`https://drive.google.com/file/d/${docId}/view`)).rejects.toBeInstanceOf(UnsupportedDriveType);
    expect(mockResilient).not.toHaveBeenCalled();
  });

  it('unparseable link → throws before any fetch', async () => {
    await expect(readDriveLinkAsText('https://example.com/nope')).rejects.toThrow(/recognizable Drive/);
    expect(mockGoogleFetch).not.toHaveBeenCalled();
  });

  it('throws GoogleNotConfigured when the OAuth env is unset', async () => {
    for (const k of OAUTH_ENV) delete process.env[k];
    await expect(readDriveLinkAsText(`https://docs.google.com/document/d/${docId}/edit`)).rejects.toBeInstanceOf(GoogleNotConfigured);
  });
});

describe('searchDocsByTitle', () => {
  it('AND-s both title phrases + Doc mimeType + trashed=false, orders newest-first, reads idempotently', async () => {
    mockGoogleFetch.mockResolvedValue({
      files: [{ id: 'd1', name: 'Weekly Pipeline Review - 6/25 - Notes by Gemini', mimeType: DOC, modifiedTime: '2026-06-25T00:00:00Z' }],
    });
    const files = await searchDocsByTitle('Weekly Pipeline Review', 'Notes by Gemini', 3);
    expect(files).toHaveLength(1);
    expect(mockGoogleFetch).toHaveBeenCalledTimes(1);
    const [url, , mode] = mockGoogleFetch.mock.calls[0]!;
    expect(mode).toBe('idempotent');
    const decoded = decodeURIComponent(url as string);
    expect(decoded).toContain("name contains 'Weekly Pipeline Review'");
    expect(decoded).toContain("name contains 'Notes by Gemini'");
    expect(decoded).toContain(`mimeType = '${DOC}'`);
    expect(decoded).toContain('trashed = false');
    expect(decoded).toContain('orderBy=modifiedTime desc');
    // shared-drive coverage — meeting-notes docs are often owned by a teammate or a shared drive, so these flags must survive refactors.
    expect(decoded).toContain('supportsAllDrives=true');
    expect(decoded).toContain('includeItemsFromAllDrives=true');
  });

  it('caps the returned set to the requested limit', async () => {
    mockGoogleFetch.mockResolvedValue({
      files: Array.from({ length: 5 }, (_, i) => ({ id: `d${i}`, name: `R${i}`, mimeType: DOC, modifiedTime: `t${i}` })),
    });
    const files = await searchDocsByTitle('a', 'b', 3);
    expect(files).toHaveLength(3);
  });

  it('clamps pageSize to 100 for an oversized limit', async () => {
    mockGoogleFetch.mockResolvedValue({ files: [] });
    await searchDocsByTitle('a', 'b', 999);
    expect(mockGoogleFetch.mock.calls[0]![0] as string).toContain('pageSize=100');
  });
});

describe('exportDocAsText', () => {
  it('hits /export?mimeType=text/plain via resilientFetch (NOT googleFetch) with a Bearer header, idempotent', async () => {
    mockGetToken.mockResolvedValue('tok-123');
    mockResilient.mockResolvedValue(textRes('SUMMARY: things landed'));
    const text = await exportDocAsText('doc-9');
    expect(text).toBe('SUMMARY: things landed');
    expect(mockGoogleFetch).not.toHaveBeenCalled();
    expect(mockResilient).toHaveBeenCalledTimes(1);
    const [url, init, opts] = mockResilient.mock.calls[0]!;
    expect(url).toContain('/doc-9/export?mimeType=text%2Fplain');
    expect((init as { headers: Record<string, string> }).headers.Authorization).toBe('Bearer tok-123');
    expect((opts as { mode: string }).mode).toBe('idempotent');
  });

  it('throws with status + body slice on a non-2xx (e.g. a missing-scope 403)', async () => {
    mockResilient.mockResolvedValue(textRes('forbidden: insufficient scope', false, 403));
    await expect(exportDocAsText('doc-x')).rejects.toThrow(/403/);
  });

  it('wraps a resilientFetch rejection (network/timeout) as a request-failed error', async () => {
    mockResilient.mockRejectedValue(new Error('socket hangup'));
    await expect(exportDocAsText('d1')).rejects.toThrow(/request failed\/timed out/);
    await expect(exportDocAsText('d1')).rejects.toThrow(/socket hangup/);
  });
});

describe('loadMeetingTranscripts', () => {
  function files(n: number) {
    return { files: Array.from({ length: n }, (_, i) => ({ id: `d${i + 1}`, name: `Meeting ${i + 1}`, mimeType: DOC, modifiedTime: `t${i + 1}` })) };
  }

  it('exports the most-recent maxDocs, labels each with name+modifiedTime, and joins them', async () => {
    mockGoogleFetch.mockResolvedValue(files(4)); // searchDocsByTitle slices to maxDocs=3
    mockResilient
      .mockResolvedValueOnce(textRes('AAA'))
      .mockResolvedValueOnce(textRes('BBB'))
      .mockResolvedValueOnce(textRes('CCC'));
    const ctx = await loadMeetingTranscripts({ phrase1: 'p1', phrase2: 'p2', maxDocs: 3, maxCharsPerDoc: 100, maxCharsTotal: 1000 });
    expect(mockResilient).toHaveBeenCalledTimes(3);
    expect(ctx).toContain('=== Meeting 1 (modified t1) ===');
    expect(ctx).toContain('AAA');
    expect(ctx).toContain('CCC');
    // newest-first order preserved — search returns modifiedTime desc; the loop must not reorder.
    expect(ctx!.indexOf('AAA')).toBeLessThan(ctx!.indexOf('BBB'));
    expect(ctx!.indexOf('BBB')).toBeLessThan(ctx!.indexOf('CCC'));
    expect((ctx!.match(/=== Meeting/g) ?? []).length).toBe(3); // exactly 3 labeled blocks
  });

  it('stops exporting once the total budget is hit — a doc past the ceiling is skipped WITHOUT an export', async () => {
    mockGoogleFetch.mockResolvedValue(files(3));
    mockResilient
      .mockResolvedValueOnce(textRes('X'.repeat(50)))
      .mockResolvedValueOnce(textRes('Y'.repeat(50)))
      .mockResolvedValueOnce(textRes('Z'.repeat(50)));
    // doc1 → 10 X, doc2 → 5 Y fills the 15-char budget; doc3 must be short-circuited by the top-of-loop break.
    const ctx = await loadMeetingTranscripts({ phrase1: 'p1', phrase2: 'p2', maxDocs: 5, maxCharsPerDoc: 10, maxCharsTotal: 15 });
    expect(mockResilient).toHaveBeenCalledTimes(2); // broke before exporting doc3, not merely trimmed it to ''
    expect(ctx).not.toContain('Meeting 3');
    expect(ctx).not.toContain('Z');
  });

  it('returns null when every matched doc exports to whitespace (no empty labeled block leaks through)', async () => {
    mockGoogleFetch.mockResolvedValue(files(2));
    mockResilient.mockResolvedValueOnce(textRes('   ')).mockResolvedValueOnce(textRes(''));
    const ctx = await loadMeetingTranscripts({ phrase1: 'p1', phrase2: 'p2', maxDocs: 5, maxCharsPerDoc: 100, maxCharsTotal: 1000 });
    expect(ctx).toBeNull();
  });

  it('head-truncates each doc to maxCharsPerDoc and the whole context to maxCharsTotal', async () => {
    mockGoogleFetch.mockResolvedValue(files(2));
    mockResilient.mockResolvedValueOnce(textRes('X'.repeat(50))).mockResolvedValueOnce(textRes('Y'.repeat(50)));
    const ctx = await loadMeetingTranscripts({ phrase1: 'p1', phrase2: 'p2', maxDocs: 5, maxCharsPerDoc: 10, maxCharsTotal: 15 });
    // doc1 → 10 X (per-doc cap); total budget 15 leaves 5 for doc2 → 5 Y.
    expect((ctx!.match(/X/g) ?? []).length).toBe(10);
    expect((ctx!.match(/Y/g) ?? []).length).toBe(5);
  });

  it('returns null when no transcripts match (and never exports)', async () => {
    mockGoogleFetch.mockResolvedValue({ files: [] });
    const ctx = await loadMeetingTranscripts({ phrase1: 'p1', phrase2: 'p2', maxDocs: 3, maxCharsPerDoc: 100, maxCharsTotal: 1000 });
    expect(ctx).toBeNull();
    expect(mockResilient).not.toHaveBeenCalled();
  });

  it('skips a doc whose export fails but keeps the rest', async () => {
    mockGoogleFetch.mockResolvedValue(files(2));
    mockResilient.mockRejectedValueOnce(new Error('drive 500')).mockResolvedValueOnce(textRes('SECOND'));
    const ctx = await loadMeetingTranscripts({ phrase1: 'p1', phrase2: 'p2', maxDocs: 5, maxCharsPerDoc: 100, maxCharsTotal: 1000 });
    expect(ctx).toContain('SECOND');
    expect(ctx).not.toContain('Meeting 1'); // d1 export rejected → its label absent
  });

  it('returns null when the search call itself fails (best-effort, never throws)', async () => {
    mockGoogleFetch.mockRejectedValue(new Error('drive search 500'));
    const ctx = await loadMeetingTranscripts({ phrase1: 'p1', phrase2: 'p2', maxDocs: 3, maxCharsPerDoc: 100, maxCharsTotal: 1000 });
    expect(ctx).toBeNull();
  });

  it('swallows GoogleNotConfigured → null when the OAuth env is unset', async () => {
    for (const k of OAUTH_ENV) delete process.env[k];
    await expect(searchDocsByTitle('a', 'b')).rejects.toBeInstanceOf(GoogleNotConfigured);
    await expect(exportDocAsText('d1')).rejects.toBeInstanceOf(GoogleNotConfigured);
    const ctx = await loadMeetingTranscripts({ phrase1: 'a', phrase2: 'b', maxDocs: 3, maxCharsPerDoc: 100, maxCharsTotal: 1000 });
    expect(ctx).toBeNull();
  });
});
