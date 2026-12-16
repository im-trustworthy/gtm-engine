// No-send contract for the Gmail integration (Phase-B gate).
//
// Structural guarantee: gmail.ts exposes draft-create + read only — NO send function exists. And
// createDraft must POST to /drafts (never a send endpoint) and not auto-retry a write. We mock the
// google-auth seam so nothing hits the network.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./google-auth', () => ({ googleFetch: vi.fn() }));

import * as gmail from './gmail';
import { googleFetch } from './google-auth';
import { createDraft, getThreadHeaders, GoogleNotConfigured, searchMessages, getMessageBody } from './gmail';

const mockFetch = googleFetch as unknown as ReturnType<typeof vi.fn>;

const OAUTH_ENV = ['GOOGLE_OAUTH_REFRESH_TOKEN', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  mockFetch.mockReset();
  for (const k of OAUTH_ENV) saved[k] = process.env[k];
});
afterEach(() => {
  for (const k of OAUTH_ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function configureGoogle(): void {
  for (const k of OAUTH_ENV) process.env[k] = 'test-value';
}

describe('gmail.ts structural no-send contract', () => {
  it('exports draft-create + read functions but NO export whose name implies sending', () => {
    const keys = Object.keys(gmail);
    expect(keys).toContain('createDraft');
    expect(keys).toContain('listSentSince');
    expect(keys).toContain('listRepliesSince');
    // An accidental sendEmail()/sendDraft() would ship RED here.
    expect(keys.filter((k) => /send/i.test(k))).toEqual([]);
    // The ad-hoc inbox-read surface is present and read-only (no "send" in the name).
    expect(keys).toContain('searchMessages');
    expect(keys).toContain('getMessageBody');
  });
});

describe('searchMessages (ad-hoc inbox read)', () => {
  it('lists ids then fetches metadata, mapping to InboxMessage rows (Date header, internalDate fallback)', async () => {
    configureGoogle();
    mockFetch
      .mockResolvedValueOnce({ messages: [{ id: 'm1' }, { id: 'm2' }] }) // listMessageIds
      .mockResolvedValueOnce({ threadId: 't1', internalDate: '1700000000000', snippet: 'hi', payload: { headers: [{ name: 'From', value: 'Jordan <jordan@northwind.example>' }, { name: 'Subject', value: 'Contract' }, { name: 'Date', value: 'Wed, 01 Jan 2026 00:00:00 +0000' }] } })
      .mockResolvedValueOnce({ threadId: 't2', internalDate: '1700000001000', payload: { headers: [{ name: 'From', value: 'riley@harborledger.example' }, { name: 'Subject', value: 'Re: Contract' }] } }); // snippet + Date absent
    const rows = await searchMessages('from:jordan@northwind.example', 10);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: 'm1', threadId: 't1', from: 'jordan@northwind.example', subject: 'Contract', snippet: 'hi' });
    expect(rows[0]!.date).toBe('Wed, 01 Jan 2026 00:00:00 +0000');
    expect(rows[1]!.date).toMatch(/^20\d\d-/); // Date header absent → internalDate-derived ISO
    expect(rows[1]!.snippet).toBe(''); // snippet absent → ''
    const listUrl = mockFetch.mock.calls[0]![0] as string;
    expect(listUrl).toContain('maxResults=10');
    expect(listUrl).toContain(encodeURIComponent('from:jordan@northwind.example'));
    expect(mockFetch.mock.calls[1]![0] as string).toContain('metadataHeaders=Date'); // Date header requested
  });

  it('throws GoogleNotConfigured when OAuth env unset', async () => {
    for (const k of OAUTH_ENV) delete process.env[k];
    await expect(searchMessages('x')).rejects.toBeInstanceOf(GoogleNotConfigured);
  });
});

describe('getMessageBody (ad-hoc inbox read)', () => {
  it('fetches format=full, walks the payload preferring text/plain, decodes base64url', async () => {
    configureGoogle();
    const plain = Buffer.from('Hello team, contract is 12 months.', 'utf8').toString('base64');
    const html = Buffer.from('<p>html</p>', 'utf8').toString('base64');
    mockFetch.mockResolvedValueOnce({
      threadId: 't9',
      internalDate: '1700000000000',
      payload: {
        headers: [{ name: 'From', value: 'Jordan <jordan@northwind.example>' }, { name: 'Subject', value: 'Contract' }, { name: 'Date', value: 'D' }],
        parts: [
          { mimeType: 'text/html', body: { data: html } },
          { mimeType: 'text/plain', body: { data: plain } },
        ],
      },
    });
    const m = await getMessageBody('m9');
    expect(m.body).toBe('Hello team, contract is 12 months.');
    expect(m).toMatchObject({ id: 'm9', threadId: 't9', from: 'jordan@northwind.example', subject: 'Contract' });
    expect(mockFetch.mock.calls[0]![0] as string).toContain('format=full');
  });

  it('falls back to text/html when there is no text/plain part', async () => {
    configureGoogle();
    const html = Buffer.from('<p>only html</p>', 'utf8').toString('base64');
    mockFetch.mockResolvedValueOnce({ threadId: 't', payload: { headers: [], parts: [{ mimeType: 'text/html', body: { data: html } }] } });
    const m = await getMessageBody('m');
    expect(m.body).toContain('only html');
  });

  it('recurses into NESTED multipart parts (multipart/alternative inside multipart/mixed)', async () => {
    configureGoogle();
    const nested = Buffer.from('nested plain body', 'utf8').toString('base64');
    mockFetch.mockResolvedValueOnce({
      threadId: 't',
      payload: { headers: [], parts: [{ mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: { data: nested } }] }] },
    });
    const m = await getMessageBody('m');
    expect(m.body).toBe('nested plain body');
  });

  it('falls back to the top-level body.data for a single-part message (no parts array)', async () => {
    configureGoogle();
    const flat = Buffer.from('flat single-part body', 'utf8').toString('base64');
    mockFetch.mockResolvedValueOnce({ threadId: 't', payload: { headers: [], body: { data: flat } } });
    const m = await getMessageBody('m');
    expect(m.body).toBe('flat single-part body');
  });
});

// Decode the base64url MIME body POSTed to /drafts (and the request's threadId, if any) for header assertions.
function postedMessage(call = 0): { raw: string; threadId?: string } {
  const body = JSON.parse(String((mockFetch.mock.calls[call]![1] as { body?: string }).body)) as { message: { raw: string; threadId?: string } };
  const raw = Buffer.from(body.message.raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  return { raw, threadId: body.message.threadId };
}

describe('createDraft (Phase B+) — drafts only, never sends', () => {
  it('POSTs to /drafts (never /send) and returns the Gmail draft id + assigned threadId', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ id: 'draft_123', message: { id: 'msg_1', threadId: 'thread_abc' } });
    const ref = await createDraft({ to: 'x@example.com', subject: 'Hi', body: 'Body' });

    expect(ref).toEqual({ gmailDraftId: 'draft_123', gmailThreadId: 'thread_abc' }); // threadId captured
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, opts, idempotency] = mockFetch.mock.calls[0]!;
    expect(String(url).endsWith('/drafts')).toBe(true);
    expect(String(url)).not.toMatch(/send/i);
    expect((opts as { method?: string }).method).toBe('POST');
    // 'at-most-once': no idempotency/retry hint, so a 5xx never duplicates the draft.
    expect(idempotency).toBeUndefined();
  });

  it('a Touch-1 (no threadId/inReplyTo) keeps the plain fresh-thread shape: exact header block, no threading header, no body threadId', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ id: 'd1', message: { threadId: 't1' } });
    await createDraft({ to: 'x@example.com', subject: 'Hi', body: 'Body' });
    const { raw, threadId } = postedMessage();
    // Full-shape snapshot: any stray header inserted between Subject and the body fails this loudly.
    expect(raw).toBe('To: x@example.com\r\nSubject: Hi\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\nBody');
    expect(threadId).toBeUndefined(); // no threadId in the request body for a fresh-thread Touch-1
  });

  it('an in-thread follow-up sets In-Reply-To/References headers AND the request threadId', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ id: 'd2', message: { threadId: 'thread_abc' } });
    await createDraft({
      to: 'x@example.com', subject: 'Re: Hi', body: 'Following up',
      threadId: 'thread_abc', inReplyTo: '<msg-1@mail.example.com>', references: '<msg-1@mail.example.com>',
    });
    const { raw, threadId } = postedMessage();
    expect(raw).toMatch(/In-Reply-To: <msg-1@mail\.example\.com>/);
    expect(raw).toMatch(/References: <msg-1@mail\.example\.com>/);
    expect(threadId).toBe('thread_abc'); // Gmail attaches the draft to the existing thread
  });

  it('returns gmailThreadId undefined when Gmail omits the message (reply matching falls back to the email address)', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ id: 'draft_x' }); // no message field
    const ref = await createDraft({ to: 'x@example.com', subject: 'Hi', body: 'Body' });
    expect(ref).toEqual({ gmailDraftId: 'draft_x', gmailThreadId: undefined });
  });

  it('throws GoogleNotConfigured and never calls the network when OAuth env is absent', async () => {
    for (const k of OAUTH_ENV) delete process.env[k];
    await expect(createDraft({ to: 'x@example.com', subject: 'Hi', body: 'Body' })).rejects.toBeInstanceOf(GoogleNotConfigured);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('createDraft — MIME header injection (CWE-93) is neutralized', () => {
  it('strips CR/LF from a crafted Subject so no extra header (e.g. a hidden Bcc) is injected', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ id: 'd', message: { threadId: 't' } });
    await createDraft({ to: 'x@example.com', subject: 'Quarterly update\r\nBcc: exfil@attacker.example', body: 'Body' });
    const { raw } = postedMessage();
    // The CRLF is removed → the injected text folds into the Subject value; NO standalone Bcc header line.
    expect(raw).not.toMatch(/^Bcc:/im);
    expect(raw).not.toMatch(/\r\nBcc:/i);
    expect(raw).toBe(
      'To: x@example.com\r\nSubject: Quarterly updateBcc: exfil@attacker.example\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\nBody',
    );
  });

  it('strips CR/LF from a crafted To recipient so it cannot inject a Bcc header', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ id: 'd', message: { threadId: 't' } });
    await createDraft({ to: 'x@example.com\r\nBcc: evil@attacker.example', subject: 'Hi', body: 'Body' });
    const { raw } = postedMessage();
    expect(raw).not.toMatch(/\r\nBcc:/i);
    expect(raw.split('\r\n\r\n')[0]!.split('\r\n').filter((l) => /^bcc:/i.test(l))).toEqual([]);
  });

  it('strips CR/LF from attacker-controlled thread headers (the no-LLM follow-up path) — In-Reply-To/References cannot inject', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ id: 'd', message: { threadId: 'thread_abc' } });
    // inReplyTo/references here stand in for a malicious prospect reply's Message-ID pulled in by getThreadHeaders.
    await createDraft({
      to: 'x@example.com', subject: 'Re: Hi', body: 'Body',
      threadId: 'thread_abc', inReplyTo: '<m1@mail>\r\nBcc: evil@attacker.example', references: '<m1@mail>\r\nTo: evil2@attacker.example',
    });
    const { raw } = postedMessage();
    expect(raw).not.toMatch(/\r\nBcc:/i);
    expect(raw).toMatch(/In-Reply-To: <m1@mail>Bcc: evil@attacker\.example\r\n/); // folded into the one header line, not a new header
    expect(raw).toMatch(/References: <m1@mail>To: evil2@attacker\.example\r\n/);
    // Exactly one To: header (the real recipient) survived — the injected `To:` did not become a header.
    expect(raw.split('\r\n\r\n')[0]!.split('\r\n').filter((l) => /^to:/i.test(l))).toEqual(['To: x@example.com']);
  });

  it('leaves a legitimate ASCII subject (spaces, punctuation) byte-for-byte unchanged — no over-sanitization', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ id: 'd', message: { threadId: 't' } });
    await createDraft({ to: 'x@example.com', subject: 'Re:  Q3 plan - lets talk (soon!)', body: 'Body' });
    const { raw } = postedMessage();
    expect(raw).toContain('Subject: Re:  Q3 plan - lets talk (soon!)\r\n');
  });
});

// GTM_DRAFT_HTML (default OFF): multipart/alternative staging so drafts open rich-text in the composer
// and reflow on send, instead of the per-draft "Plain text mode" + ~70-col hard-wrap of text/plain-only
// drafts. The shape (quoted-printable parts, Gmail-style boundary, <div>-per-line HTML) mirrors what
// Gmail's own composer emits. All tests go through createDraft + postedMessage — behavior on the wire,
// not internals. This path runs at draft CREATION only; there is deliberately no in-place reformat path
// for existing drafts, so there is none to test.
describe('createDraft — GTM_DRAFT_HTML reflow-safe multipart staging', () => {
  // A body exercising every encoding hazard: em dash + curly apostrophe (UTF-8 multibyte), &/<> (HTML
  // escaping), a long unbroken paragraph (QP soft-wrapping), and blank-line paragraph breaks.
  const BODY =
    'Hey Jordan,\n\nSaw the new VP of Marketing news — congrats. We help B2B marketing teams tie spend to pipeline <attribution & CRM data quality> and this paragraph is deliberately far longer than seventy-six characters so the quoted-printable encoder has to soft-wrap it more than once without breaking a single escape triple.\n\nWorth 20 minutes? Here’s the idea.\n\nBest,\nSam';

  let savedFlag: string | undefined;
  beforeEach(() => {
    savedFlag = process.env.GTM_DRAFT_HTML;
    process.env.GTM_DRAFT_HTML = 'true';
    configureGoogle();
    mockFetch.mockResolvedValue({ id: 'd_html', message: { threadId: 't_html' } });
  });
  afterEach(() => {
    if (savedFlag === undefined) delete process.env.GTM_DRAFT_HTML;
    else process.env.GTM_DRAFT_HTML = savedFlag;
  });

  /** Minimal RFC 2045 QP decoder (soft breaks removed, =XX byte-decoded, hard CRLF → \n). */
  function qpDecode(str: string): string {
    const bytes: number[] = [];
    let i = 0;
    while (i < str.length) {
      const c = str[i]!;
      if (c === '=') {
        if (str[i + 1] === '\r' && str[i + 2] === '\n') { i += 3; continue; } // soft break
        const pair = str.slice(i + 1, i + 3);
        if (/^[0-9A-Fa-f]{2}$/.test(pair)) { bytes.push(parseInt(pair, 16)); i += 3; continue; }
        bytes.push(0x3d); i += 1; continue;
      }
      if (c === '\r' && str[i + 1] === '\n') { bytes.push(0x0a); i += 2; continue; }
      bytes.push(str.charCodeAt(i) & 0xff); i += 1;
    }
    return Buffer.from(bytes).toString('utf8');
  }

  /** Split the posted raw into { boundary, headerBlock, plain, html } (fails loudly on a shape drift). */
  function parseMultipart(raw: string): { boundary: string; headerBlock: string; plain: string; html: string } {
    const m = raw.match(/Content-Type: multipart\/alternative; boundary="([^"]+)"/);
    expect(m).not.toBeNull();
    const boundary = m![1]!;
    const segs = raw.split(`--${boundary}`);
    expect(segs).toHaveLength(4); // headers, plain part, html part, closing '--'
    const part = (seg: string): { headers: string; body: string } => {
      const idx = seg.indexOf('\r\n\r\n');
      expect(idx).toBeGreaterThan(-1);
      return { headers: seg.slice(0, idx), body: seg.slice(idx + 4).replace(/\r\n$/, '') };
    };
    const p1 = part(segs[1]!);
    const p2 = part(segs[2]!);
    expect(p1.headers).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(p1.headers).toContain('Content-Transfer-Encoding: quoted-printable');
    expect(p2.headers).toContain('Content-Type: text/html; charset="UTF-8"');
    expect(p2.headers).toContain('Content-Transfer-Encoding: quoted-printable');
    expect(segs[3]).toBe('--\r\n'); // closing delimiter terminates the message
    return { boundary, headerBlock: segs[0]!, plain: p1.body, html: p2.body };
  }

  it('stages multipart/alternative with a Gmail-style boundary and QP parts (plain first, html second)', async () => {
    await createDraft({ to: 'x@example.com', subject: 'Hi', body: BODY });
    const { raw } = postedMessage();
    const { boundary, headerBlock } = parseMultipart(raw);
    expect(boundary).toMatch(/^000000000000[0-9a-f]{14}$/); // Gmail-native boundary shape
    // Common headers unchanged; exactly one top-level multipart Content-Type.
    expect(headerBlock).toContain('To: x@example.com\r\n');
    expect(headerBlock).toContain('Subject: Hi\r\n');
    expect(headerBlock).toContain('MIME-Version: 1.0\r\n');
    expect(raw.match(/multipart\/alternative/g)).toHaveLength(1);
  });

  it('QP round-trips the body byte-for-byte — em dash, curly apostrophe, &, < > all survive', async () => {
    await createDraft({ to: 'x@example.com', subject: 'Hi', body: BODY });
    const { plain, html } = parseMultipart(postedMessage().raw);
    expect(qpDecode(plain)).toBe(BODY); // the recipient's plain-text fallback is the exact authored body
    const decodedHtml = qpDecode(html);
    expect(decodedHtml).toMatch(/^<div dir="ltr">/);
    expect(decodedHtml).toContain('&lt;attribution &amp; CRM data quality&gt;'); // HTML-escaped, not raw
    expect(decodedHtml).toContain('—'); // multibyte UTF-8 survives encode/decode
    expect(decodedHtml).toContain('<div><br></div>'); // blank source lines become paragraph breaks
    expect(decodedHtml).not.toContain('<div></div>');
  });

  it('every physical line is CRLF-terminated and ≤77 chars (76 + soft-break "=") in the QP parts', async () => {
    await createDraft({ to: 'x@example.com', subject: 'Hi', body: BODY });
    const { raw } = postedMessage();
    expect(raw).not.toMatch(/[^\r]\n/); // no bare LF anywhere in the message
    const { plain, html, boundary } = parseMultipart(raw);
    for (const partBody of [plain, html]) {
      for (const line of partBody.split('\r\n')) {
        // 76 content chars max; a soft-wrapped line carries a 77th char, the trailing '='.
        expect(line.endsWith('=') ? line.length <= 77 : line.length <= 76).toBe(true);
      }
      expect(partBody).not.toContain(boundary); // a body collision would truncate the part
    }
  });

  it('keeps the threading headers + request threadId AND the CWE-93 guard when the flag is on', async () => {
    await createDraft({
      to: 'x@example.com', subject: 'Re: Hi\r\nBcc: exfil@attacker.example', body: BODY,
      threadId: 'thread_abc', inReplyTo: '<m1@mail>', references: '<m1@mail>',
    });
    const [url, opts] = mockFetch.mock.calls[0]!;
    expect(String(url).endsWith('/drafts')).toBe(true); // still drafts-only, never a send endpoint
    expect((opts as { method?: string }).method).toBe('POST');
    const { raw, threadId } = postedMessage();
    expect(threadId).toBe('thread_abc');
    expect(raw).toMatch(/In-Reply-To: <m1@mail>\r\n/);
    expect(raw).toMatch(/References: <m1@mail>\r\n/);
    expect(raw).not.toMatch(/\r\nBcc:/i); // injection still neutralized on the multipart path
  });

  it('flag OFF (unset or explicit false) stages the pre-flag text/plain shape byte-identically', async () => {
    for (const flagValue of [undefined, 'false']) {
      mockFetch.mockClear();
      if (flagValue === undefined) delete process.env.GTM_DRAFT_HTML;
      else process.env.GTM_DRAFT_HTML = flagValue;
      await createDraft({ to: 'x@example.com', subject: 'Hi', body: 'Body' });
      const { raw } = postedMessage();
      expect(raw).toBe('To: x@example.com\r\nSubject: Hi\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\nBody');
    }
  });
});

describe('getThreadHeaders — Subject + Message-ID of the latest message in a thread', () => {
  const thread = (msgs: Array<Array<{ name: string; value: string }>>) => ({ messages: msgs.map((headers) => ({ payload: { headers } })) });

  it('reads the LAST message (the one a follow-up replies to) and GETs the thread read-only', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue(
      thread([
        [{ name: 'Subject', value: 'Original idea' }, { name: 'Message-ID', value: '<m1@mail>' }],
        [{ name: 'Subject', value: 'Re: Original idea' }, { name: 'Message-ID', value: '<m2@mail>' }],
      ]),
    );
    const res = await getThreadHeaders('thread_abc');
    expect(res).toEqual({ subject: 'Re: Original idea', messageId: '<m2@mail>' });
    const [url, , idempotency] = mockFetch.mock.calls[0]!;
    expect(String(url)).toMatch(/\/threads\/thread_abc\?/);
    expect(idempotency).toBe('idempotent'); // read-only — safe to retry
  });

  it('matches Message-ID case-insensitively (Gmail returns "Message-Id")', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue(thread([[{ name: 'Subject', value: 'Hi' }, { name: 'Message-Id', value: '<m9@mail>' }]]));
    expect(await getThreadHeaders('t')).toEqual({ subject: 'Hi', messageId: '<m9@mail>' });
  });

  it('returns null for an empty thread or a message with no Message-ID (cannot thread without a parent)', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ messages: [] });
    expect(await getThreadHeaders('t')).toBeNull();
    mockFetch.mockResolvedValue(thread([[{ name: 'Subject', value: 'Hi' }]])); // no Message-ID header
    expect(await getThreadHeaders('t')).toBeNull();
  });

  it('returns null for an empty threadId without calling the network', async () => {
    configureGoogle();
    expect(await getThreadHeaders('')).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('throws GoogleNotConfigured when OAuth env is absent', async () => {
    for (const k of OAUTH_ENV) delete process.env[k];
    await expect(getThreadHeaders('t')).rejects.toBeInstanceOf(GoogleNotConfigured);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('reconciliation search scope', () => {
  function queryOf(call: number): string {
    return decodeURIComponent(String(mockFetch.mock.calls[call]![0]).split('q=')[1] ?? '');
  }

  it('listRepliesSince finds replies ANYWHERE (not just in:inbox), excluding sent/drafts/spam/trash/chats', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ messages: [] }); // empty list → no per-message meta fetches
    await gmail.listRepliesSince('2026-06-20T00:00:00Z');
    const q = queryOf(0);
    expect(q).not.toMatch(/in:inbox/); // a label-filed / archived reply must NOT be missed
    for (const token of ['-in:sent', '-in:chats', '-in:draft', '-in:spam', '-in:trash']) expect(q).toContain(token);
  });

  it('listSentSince still scopes to in:sent', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ messages: [] });
    await gmail.listSentSince('2026-06-20T00:00:00Z');
    expect(queryOf(0)).toContain('in:sent');
  });
});

describe('reconciliation pagination (a >100-message window cannot drop replies)', () => {
  const isListCall = (c: unknown[]) => String(c[0]).includes('/messages?'); // list URL vs /messages/<id> meta URL

  it('listRepliesSince follows nextPageToken across pages, then fetches metadata for every id', async () => {
    configureGoogle();
    mockFetch
      .mockResolvedValueOnce({ messages: [{ id: 'a' }], nextPageToken: 'p2' }) // list page 1
      .mockResolvedValueOnce({ messages: [{ id: 'b' }] }) // list page 2 (no token → stop)
      .mockResolvedValueOnce({ threadId: 't1', internalDate: '1700000000000', payload: { headers: [{ name: 'From', value: 'a@example.com' }] } }) // meta a
      .mockResolvedValueOnce({ threadId: 't2', internalDate: '1700000001000', payload: { headers: [{ name: 'From', value: 'b@example.com' }] } }); // meta b
    const rows = await gmail.listRepliesSince('2026-06-20T00:00:00Z');
    expect(rows).toHaveLength(2); // page 2 was fetched → both replies seen
    const listCalls = mockFetch.mock.calls.filter(isListCall);
    expect(listCalls).toHaveLength(2);
    expect(String(listCalls[0]![0])).toContain('maxResults=100');
    expect(String(listCalls[1]![0])).toContain('pageToken=p2'); // second page requested with the token
  });

  it('stops after a single page when there is no nextPageToken (no infinite loop)', async () => {
    configureGoogle();
    mockFetch.mockResolvedValueOnce({ messages: [] }); // one page, no token
    await gmail.listRepliesSince('2026-06-20T00:00:00Z');
    expect(mockFetch.mock.calls.filter(isListCall)).toHaveLength(1);
  });

  it('a never-ending nextPageToken is bounded by maxPages (list-bomb cannot hang the run)', async () => {
    configureGoogle();
    mockFetch.mockResolvedValue({ messages: [{ id: 'x' }], nextPageToken: 'loop' }); // always another page
    await gmail.listRepliesSince('2026-06-20T00:00:00Z');
    expect(mockFetch.mock.calls.filter(isListCall)).toHaveLength(10); // maxPages cap halts the loop
  });

  it('listSentSince paginates identically', async () => {
    configureGoogle();
    mockFetch
      .mockResolvedValueOnce({ messages: [{ id: 'a' }], nextPageToken: 'p2' })
      .mockResolvedValueOnce({ messages: [{ id: 'b' }] })
      .mockResolvedValueOnce({ threadId: 't1', internalDate: '1700000000000', payload: { headers: [{ name: 'To', value: 'a@example.com' }] } })
      .mockResolvedValueOnce({ threadId: 't2', internalDate: '1700000001000', payload: { headers: [{ name: 'To', value: 'b@example.com' }] } });
    expect(await gmail.listSentSince('2026-06-20T00:00:00Z')).toHaveLength(2);
    expect(mockFetch.mock.calls.filter(isListCall)).toHaveLength(2);
  });

  it('searchMessages (interactive read) stays SINGLE-page — pagination is reconciliation-only', async () => {
    configureGoogle();
    mockFetch
      .mockResolvedValueOnce({ messages: [{ id: 'a' }], nextPageToken: 'p2' }) // token present but must be ignored
      .mockResolvedValueOnce({ threadId: 't1', internalDate: '1700000000000', payload: { headers: [{ name: 'From', value: 'a@example.com' }] } });
    await gmail.searchMessages('from:jordan@northwind.example', 10);
    expect(mockFetch.mock.calls.filter(isListCall)).toHaveLength(1); // did NOT follow the token
  });
});

describe('isNonHumanReply (skip bounces / autoresponders, NOT human replies)', () => {
  it.each([
    { from: 'mailer-daemon@mail.example.com' },
    { from: 'MAILER-DAEMON@example.com' },
    { from: 'postmaster@northwind.example' },
    { from: 'no-reply@vendor.example' },
    { from: 'noreply@vendor.example' },
    { from: 'donotreply@vendor.example' },
    { from: 'do-not-reply@vendor.example' },
    { from: 'bounce@example.com' },
    { from: 'bounces+verp-12345@example.com' }, // VERP suffix
    { from: 'bounce-98765@example.com' },
    { from: 'jordan@northwind.example', autoSubmitted: 'auto-replied' }, // OOO autoresponder
    { from: 'jordan@northwind.example', autoSubmitted: 'auto-generated' },
  ])('treats $from / $autoSubmitted as non-human', (r) => {
    expect(gmail.isNonHumanReply(r as { from: string; autoSubmitted?: string })).toBe(true);
  });

  it.each([
    { from: 'jordan@northwind.example' }, // normal human, no Auto-Submitted
    { from: 'jordan@northwind.example', autoSubmitted: '' },
    { from: 'jordan@northwind.example', autoSubmitted: 'no' }, // RFC 3834: explicit "this is a human"
    { from: 'riley.reply@northwind.example' }, // 'reply' inside the localpart must NOT trip the daemon match
    { from: 'noreplyguy@northwind.example' }, // not 'no-reply'/'noreply' exactly (has trailing 'guy') → human
  ])('treats $from / $autoSubmitted as a HUMAN reply (not skipped)', (r) => {
    expect(gmail.isNonHumanReply(r as { from: string; autoSubmitted?: string })).toBe(false);
  });
});

describe('isBounceReply (the DELIVERY-FAILURE subset of non-human replies)', () => {
  it.each([
    { from: 'mailer-daemon@mail.example.com' }, // a DSN sender is a bounce regardless of subject
    { from: 'MAILER-DAEMON@example.com', subject: 'anything' },
    { from: 'postmaster@northwind.example' },
    { from: 'postmaster+dsn@northwind.example', subject: '' },
    { from: 'bounce@example.com', subject: 'Undeliverable: Quick idea' }, // non-daemon sender needs a failure subject
    { from: 'bounces+verp@example.com', subject: 'Mail delivery failed: returning message to sender' },
    { from: 'no-reply@mta.northwind.example', subject: 'Delivery Status Notification (Failure)' },
    { from: 'robot@relay.example', autoSubmitted: 'auto-generated', subject: 'Delivery has failed to these recipients' },
    { from: 'no-reply@mailer.example', subject: 'Address not found' },
  ])('classifies $from / "$subject" as a bounce', (r) => {
    expect(gmail.isBounceReply(r as { from: string; subject?: string; autoSubmitted?: string })).toBe(true);
  });

  it.each([
    { from: 'jordan@northwind.example', autoSubmitted: 'auto-replied', subject: 'Out of office: back Monday' }, // OOO — skip, not a bounce
    { from: 'no-reply@vendor.example', subject: 'Your weekly digest' }, // non-human but no failure marker
    { from: 'bounce@example.com' }, // bounce-ish sender, no subject signal → conservative: not a bounce
    { from: 'jordan@northwind.example', subject: 'Fwd: Undeliverable: Quick idea' }, // HUMAN forwarding a bounce — never acts
    { from: 'jordan@northwind.example', subject: 'our delivery failed expectations last quarter' }, // human, failure-ish words
  ])('does NOT classify $from / "$subject" as a bounce', (r) => {
    expect(gmail.isBounceReply(r as { from: string; subject?: string; autoSubmitted?: string })).toBe(false);
  });
});
