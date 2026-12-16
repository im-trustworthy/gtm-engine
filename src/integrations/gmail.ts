// Gmail integration — DRAFT-CREATE + READ only.
//
// STRUCTURAL GUARANTEE: this module only creates drafts and reads messages. No send/sendDraft function
// exists here — do not add one. The OAuth scope (gmail.modify) is broad enough to send mail, so the scope
// is NOT what prevents sending: the guarantee is enforced in code, and src/safety/never-send.test.ts fails
// the build if any source calls a Gmail send endpoint, an Apollo sequence/emailer endpoint, or a
// mail-sending library. READ functions exist only for the PM's reconciliation (detect the operator's own
// sends / inbound replies) and the ad-hoc inbox-read tool, never to send.
//
// Auth: a stored OAuth refresh token (google-auth.ts). Until the OAuth env is set, googleConfigured()
// is false and these throw GoogleNotConfigured; callers catch it and degrade gracefully (Phase A skips
// Gmail reconciliation + Gmail drafts entirely). Direct Gmail REST API, like apollo.ts.

import { randomBytes } from 'node:crypto';

import { googleFetch } from './google-auth';

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';

export class GoogleNotConfigured extends Error {
  constructor(what: string) {
    super(`Google auth not configured — ${what} skipped`);
    this.name = 'GoogleNotConfigured';
  }
}

export function googleConfigured(): boolean {
  return Boolean(
    process.env.GOOGLE_OAUTH_REFRESH_TOKEN && process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET,
  );
}

export interface DraftInput {
  to: string;
  subject: string;
  body: string;
  /** In-thread follow-up: the Gmail threadId to attach this draft to, plus the original message's
   *  Message-ID for the In-Reply-To/References headers. All optional — a Touch-1 omits them and starts a
   *  fresh thread. Gmail threads a draft only when threadId is supplied AND
   *  the References headers + Subject line are consistent with the thread (so set them together). */
  threadId?: string;
  inReplyTo?: string;
  references?: string;
}
export interface DraftRef {
  gmailDraftId: string;
  /** The thread Gmail assigned this draft. Persisted on the drafts row so a later inbound reply on
   *  the same thread attributes to this contact without a revealed email. Undefined if Gmail omitted it. */
  gmailThreadId?: string;
}
export interface SentMessage {
  /** Gmail message id — the edit-mining anchor (getMessageBody(id) fetches the sent body). */
  id: string;
  threadId: string;
  to: string;
  subject: string;
  sentAt: string;
}
export interface ReplyMessage {
  threadId: string;
  from: string;
  subject: string;
  receivedAt: string;
  snippet: string;
  /** RFC 3834 Auto-Submitted header (lowercased; '' if absent). Lets the reply reconciler skip bounces /
   *  out-of-office autoresponders that land on a thread we minted. */
  autoSubmitted?: string;
}
/** A search hit (metadata only) for the ad-hoc inbox-read tool. */
export interface InboxMessage {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  date: string;
  snippet: string;
}
/** One message with its decoded body for the ad-hoc inbox-read tool. */
export interface MessageBody {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  date: string;
  body: string;
}

/** Normalize a reply subject ("Re: X", "Fwd: Re: X") to the original "X" so it can be matched against
 *  the staged ab_log subject for touch-level outcome attribution. */
export function stripReplyPrefix(subject: string): string {
  let s = (subject ?? '').trim();
  // Strip any stack of leading Re:/Fwd:/Fw: prefixes (case-insensitive), then trim.
  while (/^(re|fwd?|fw)\s*:\s*/i.test(s)) s = s.replace(/^(re|fwd?|fw)\s*:\s*/i, '');
  return s.trim();
}

interface GmailHeader {
  name: string;
  value: string;
}
function headerValue(headers: GmailHeader[] | undefined, name: string): string {
  return (headers ?? []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
}
/** Bare lowercased email from a header like `Name <jordan@northwind.example>` or `jordan@northwind.example`. */
function emailFromHeader(h: string): string {
  const m = h.match(/<([^>]+)>/);
  return (m?.[1] ?? h).trim().toLowerCase();
}
/** Gmail `after:` wants epoch SECONDS. */
function afterEpoch(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
function isoFromInternal(ms: string | undefined): string {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : new Date().toISOString();
}
function base64url(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** Gmail URL-safe base64 → utf8 (inverse of base64url) — decoding a fetched message body. */
function decodeBase64Url(data: string): string {
  return Buffer.from((data ?? '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}
/** Walk a Gmail message payload for readable text — prefers text/plain, falls back to text/html. */
function extractBody(payload: any): string {
  const walk = (p: any, want: string): string | null => {
    if (!p) return null;
    if (p.mimeType === want && p.body?.data) return decodeBase64Url(p.body.data);
    for (const part of (p.parts ?? []) as any[]) {
      const r = walk(part, want);
      if (r) return r;
    }
    return null;
  };
  return walk(payload, 'text/plain') ?? walk(payload, 'text/html') ?? (payload?.body?.data ? decodeBase64Url(payload.body.data) : '');
}
/**
 * RFC 2047 encoded-word for a header value that contains non-ASCII chars (e.g. an emoji or accented
 * letter in a Subject). Pure-ASCII passes through unchanged. Without this, a raw non-ASCII byte in a
 * MIME header violates RFC 5322 and Gmail can mangle/reject the draft. Subjects are
 * short, so a single encoded-word is fine (the 75-char soft limit isn't enforced by Gmail).
 */
function encodeHeaderWord(s: string): string {
  if (!/[^\x00-\x7F]/.test(s)) return s; // pure ASCII — safe as-is
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}
/**
 * Strip CR/LF and other control characters from a value bound for a SINGLE MIME header line (To / Subject /
 * In-Reply-To / References). createDraft concatenates these into the raw RFC822 message, so an unstripped
 * CR/LF would let crafted text break onto a new header line and inject extra headers — e.g. a hidden
 * `Bcc:` that silently redirects a copy of the outbound mail when the operator sends the draft (CWE-93
 * email header injection). The crafted text reaches here two ways: an LLM-authored Subject, and — with no
 * LLM at all — an attacker's reply Subject/Message-ID pulled into a follow-up via getThreadHeaders.
 * encodeHeaderWord does NOT cover this: it only base64-encodes NON-ASCII, so a pure-ASCII subject carrying
 * \r\n passed straight through. A legitimate header value never contains control chars, so removing them is
 * non-destructive for real input. The BODY (below the blank line) is deliberately NOT sanitized here —
 * multi-line bodies are legitimate and cannot inject headers.
 */
function sanitizeHeaderValue(s: string): string {
  return (s ?? '').replace(/[\x00-\x1F\x7F]/g, '');
}

// ---------------------------------------------------------------------------
// Reflow-safe multipart staging (GTM_DRAFT_HTML, default OFF)
//
// WHY: Gmail opens a text/plain-ONLY draft in per-draft "Plain text mode" regardless of the account's
// compose default, and sends it hard-wrapped at ~70 cols — shrunk column on desktop, broken on mobile.
// With an HTML alternative the composer opens rich-text and every client reflows the body.
//
// The multipart shape here is byte-modeled on what Gmail's OWN composer emits — quoted-printable parts,
// a `000000000000…` boundary, minimal <div>-per-line HTML — so the path API create → draft stored intact
// → composer opens rich-text with body intact → operator sends → recipient copy reflows holds end to end.
//
// Two safety rules for this path. (1) It runs at draft CREATION only: existing drafts are never
// reformatted in place, and no in-place reformatter may be added (rewriting live drafts risks wiping
// them). (2) Text parts use quoted-printable, as Gmail's own composer does, not base64. Worst case if a
// draft ever stages malformed: the DB drafts row still holds the canonical body — turn the flag off and
// restage.
// ---------------------------------------------------------------------------

/** Feature flag (default OFF → text/plain staging, byte-identical to today). Mirrors config.ts bool(). */
function htmlDraftsEnabled(): boolean {
  const v = (process.env.GTM_DRAFT_HTML ?? '').toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(v);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Render the plain-text body as the MINIMAL unstyled HTML Gmail's composer itself produces: one <div>
 *  per source line, <div><br></div> for each blank line, all inside <div dir="ltr">. Paragraphs stay one
 *  reflowing block; no fonts/colors/links/images, so it reads exactly like a normally typed email. */
function htmlFromText(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const blocks = lines.map((line) => (line === '' ? '<div><br></div>' : `<div>${escapeHtml(line)}</div>`));
  return `<div dir="ltr">${blocks.join('')}</div>`;
}

/** Quoted-printable encode (RFC 2045) over the UTF-8 bytes — the CTE Gmail's own composer uses for text
 *  parts. Input '\n' becomes a hard CRLF; lines soft-wrap at 76 chars with a trailing '='; whitespace
 *  that would land at a line end is encoded (=20/=09); an =XX triple is never split across a wrap. */
function qpEncode(str: string): string {
  const bytes = Buffer.from(str.replace(/\r\n/g, '\n'), 'utf8');
  const hex = (b: number): string => b.toString(16).toUpperCase().padStart(2, '0');
  type Atom = { type: 'nl' } | { type: 'ws'; code: number } | { type: 'lit' | 'enc'; text: string };
  const atoms: Atom[] = [];
  for (const b of bytes) {
    if (b === 0x0a) atoms.push({ type: 'nl' });
    else if (b === 0x0d) continue; // bare CR (none expected in authored bodies) — dropped
    else if (b === 32 || b === 9) atoms.push({ type: 'ws', code: b });
    else if (b >= 33 && b <= 126 && b !== 61) atoms.push({ type: 'lit', text: String.fromCharCode(b) });
    else atoms.push({ type: 'enc', text: '=' + hex(b) });
  }
  const LIMIT = 76; // max content chars per physical line, excluding the soft-break '='
  // A space/tab must be encoded when it sits at the end of an encoded line (logical end, before a hard
  // break, or right before a forced soft wrap) — RFC 2045 forbids literal trailing whitespace.
  const wsText = (i: number, col: number): string => {
    const a = atoms[i] as { type: 'ws'; code: number };
    const next = atoms[i + 1];
    const nextIsBreak = !next || next.type === 'nl';
    let nextFits = true;
    if (next && next.type !== 'nl') {
      const nextLen = next.type === 'ws' ? 1 : next.text.length;
      nextFits = col + 1 + nextLen <= LIMIT;
    }
    return nextIsBreak || !nextFits ? '=' + hex(a.code) : String.fromCharCode(a.code);
  };
  let out = '';
  let col = 0;
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i]!;
    if (a.type === 'nl') {
      out += '\r\n';
      col = 0;
      continue;
    }
    let text = a.type === 'ws' ? wsText(i, col) : a.text;
    if (col + text.length > LIMIT) {
      out += '=\r\n'; // soft break
      col = 0;
      if (a.type === 'ws') text = wsText(i, col); // re-evaluate at the start of the new line
    }
    out += text;
    col += text.length;
  }
  return out;
}

/** Gmail-style multipart boundary ('000000000000' + 14 hex). Random per draft, regenerated in the
 *  vanishingly unlikely case it appears inside an encoded body (a collision would truncate the part). */
function altBoundary(encodedParts: string[]): string {
  for (;;) {
    const b = '000000000000' + randomBytes(7).toString('hex');
    if (!encodedParts.some((p) => p.includes(b))) return b;
  }
}

/** The Content-Type header + full body block for the multipart/alternative form. The caller supplies the
 *  common To/Subject/threading/MIME-Version headers — identical for both staging formats. */
function multipartAlternativeBlock(body: string): string {
  const qpPlain = qpEncode(body);
  const qpHtml = qpEncode(htmlFromText(body));
  const boundary = altBoundary([qpPlain, qpHtml]);
  return (
    `Content-Type: multipart/alternative; boundary="${boundary}"\r\n` +
    '\r\n' +
    `--${boundary}\r\n` +
    'Content-Type: text/plain; charset="UTF-8"\r\n' +
    'Content-Transfer-Encoding: quoted-printable\r\n' +
    '\r\n' +
    qpPlain +
    '\r\n' +
    `--${boundary}\r\n` +
    'Content-Type: text/html; charset="UTF-8"\r\n' +
    'Content-Transfer-Encoding: quoted-printable\r\n' +
    '\r\n' +
    qpHtml +
    '\r\n' +
    `--${boundary}--\r\n`
  );
}

/** List message ids matching a Gmail search query (single page). Default 100; searchMessages passes a smaller cap. */
async function listMessageIds(query: string, maxResults = 100): Promise<string[]> {
  const url = `${GMAIL}/messages?maxResults=${Math.max(1, Math.min(100, maxResults))}&q=${encodeURIComponent(query)}`;
  const json = await googleFetch(url, {}, 'idempotent'); // read-only — safe to retry
  return ((json.messages ?? []) as Array<{ id: string }>).map((m) => m.id);
}
/** List ALL message ids for a query, following nextPageToken until exhausted. The
 *  reconciliation sweeps (sent/replies) MUST be exhaustive: a single 100-result page meant a >100-message
 *  window (organic burst, or a mailbox flood deliberately pushing a real reply off page 1) silently dropped
 *  replies — defeating stop-on-reply. maxPages caps the work so a list-bomb can't hang/OOM the cron (10×100
 *  = 1000 ids covers any realistic window; hitting the cap is rare and logged by the caller). Idempotent. */
async function listAllMessageIds(query: string, maxPages = 10): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const url =
      `${GMAIL}/messages?maxResults=100&q=${encodeURIComponent(query)}` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const json = await googleFetch(url, {}, 'idempotent'); // read-only — safe to retry
    for (const m of (json.messages ?? []) as Array<{ id: string }>) ids.push(m.id);
    pageToken = json.nextPageToken as string | undefined;
    if (!pageToken) break;
  }
  return ids;
}
/** Fetch one message's metadata (headers + threadId + internalDate + snippet). */
async function getMessageMeta(id: string): Promise<any> {
  return googleFetch(
    `${GMAIL}/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Auto-Submitted`,
    {},
    'idempotent', // read-only — safe to retry
  );
}

/** Stage an email as a Gmail DRAFT in the operator's review inbox. Never sends. (Phase B+) Returns the
 *  Gmail draft id AND the threadId Gmail assigned (recorded for thread-based reply matching). Pass
 *  threadId/inReplyTo/references to thread a follow-up under the original conversation. */
export async function createDraft(input: DraftInput): Promise<DraftRef> {
  if (!googleConfigured()) throw new GoogleNotConfigured('createDraft');
  // Sanitize EVERY value that lands on a header line (To/Subject/In-Reply-To/References) — strip CR/LF so a
  // crafted Subject or an attacker-controlled thread Subject/Message-ID cannot inject extra headers (e.g. a
  // hidden Bcc). The body is left untouched: it sits below the blank line and can't inject headers.
  const to = sanitizeHeaderValue(input.to);
  const subject = encodeHeaderWord(sanitizeHeaderValue(input.subject));
  const inReplyTo = input.inReplyTo ? sanitizeHeaderValue(input.inReplyTo) : '';
  const references = input.references ? sanitizeHeaderValue(input.references) : '';
  // RFC 2822 threading headers — set ONLY for in-thread follow-ups; a Touch-1 omits them. Gmail also wants
  // the threadId in the request body (below) for the draft to attach to the existing thread.
  const threadHeaders =
    (inReplyTo ? `In-Reply-To: ${inReplyTo}\r\n` : '') +
    (references ? `References: ${references}\r\n` : '');
  const commonHeaders =
    `To: ${to}\r\n` +
    `Subject: ${subject}\r\n` +
    threadHeaders +
    'MIME-Version: 1.0\r\n';
  // Flag OFF (default): byte-identical to the pre-flag text/plain shape (pinned by the Touch-1 snapshot
  // test). Flag ON: the reflow-safe multipart form (see the GTM_DRAFT_HTML block comment above).
  const raw = base64url(
    commonHeaders +
      (htmlDraftsEnabled()
        ? multipartAlternativeBlock(input.body)
        : 'Content-Type: text/plain; charset="UTF-8"\r\n' + '\r\n' + input.body),
  );
  const message: Record<string, unknown> = { raw };
  if (input.threadId) message.threadId = input.threadId;
  // Default 'at-most-once': creating a draft is a write, so a 5xx/timeout must NOT trigger a retry that
  // could leave two drafts in the operator's inbox.
  const json = await googleFetch(`${GMAIL}/drafts`, { method: 'POST', body: JSON.stringify({ message }) });
  // The create response is a Draft whose nested message carries the assigned threadId; absent ⇒ undefined
  // (reply matching then falls back to matching by email address).
  return { gmailDraftId: json.id as string, gmailThreadId: json.message?.threadId as string | undefined };
}

/**
 * Read the Subject + Message-ID of the LATEST message in a Gmail thread (for an in-thread follow-up). A
 * follow-up draft must thread under the Touch-1 conversation: the Message-ID feeds In-Reply-To/References
 * and the Subject feeds the "Re: …" line Gmail needs to attach the draft to the thread (createDraft's
 * DraftInput note). Read-only/idempotent. Returns null when the thread is empty or carries no Message-ID
 * (can't thread without a parent) — the caller HOLDS the touch rather than start a detached thread.
 */
export async function getThreadHeaders(threadId: string): Promise<{ subject: string; messageId: string } | null> {
  if (!googleConfigured()) throw new GoogleNotConfigured('getThreadHeaders');
  if (!threadId) return null;
  const json = await googleFetch(
    `${GMAIL}/threads/${threadId}?format=metadata&metadataHeaders=Subject&metadataHeaders=Message-ID`,
    {},
    'idempotent', // read-only — safe to retry
  );
  const messages = (json.messages ?? []) as Array<{ payload?: { headers?: GmailHeader[] } }>;
  const last = messages[messages.length - 1];
  if (!last) return null;
  const messageId = headerValue(last.payload?.headers, 'Message-ID');
  if (!messageId) return null; // no parent Message-ID ⇒ can't thread reliably
  return { subject: headerValue(last.payload?.headers, 'Subject'), messageId };
}

/** Reconciliation (PM only): messages the operator actually sent since `iso`. */
export async function listSentSince(iso: string): Promise<SentMessage[]> {
  if (!googleConfigured()) throw new GoogleNotConfigured('listSentSince');
  const ids = await listAllMessageIds(`in:sent after:${afterEpoch(iso)}`);
  const out: SentMessage[] = [];
  for (const id of ids) {
    const m = await getMessageMeta(id);
    out.push({
      id, // the loop already has it; zero extra API calls
      threadId: m.threadId,
      to: emailFromHeader(headerValue(m.payload?.headers, 'To')),
      subject: headerValue(m.payload?.headers, 'Subject'),
      sentAt: isoFromInternal(m.internalDate),
    });
  }
  return out;
}

/**
 * A reply we must NOT treat as a human stop-on-reply signal: bounces / DSNs
 * (mailer-daemon, postmaster), system no-reply senders, and RFC 3834 auto-replies (out-of-office). These
 * legitimately thread onto a conversation we minted (they quote our headers), so the thread-first match
 * would otherwise stop a still-live sequence on a bounce/auto-ack. SENDER-AGNOSTIC by design — it never
 * compares From to a revealed work_email (that would break Phase-B thread-first matching where work_email
 * is null). Deliberately NARROW: a miss falls through to the default (safe) stop behavior, so it can only
 * over-stop, never false-skip a genuine human reply. CC'd-colleague human replies are intentionally NOT
 * skipped — a human on the thread still means "stop pestering".
 */
const NON_HUMAN_LOCALPART = /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|donotreply|bounce|bounces)([+-].*)?$/i;
export function isNonHumanReply(r: { from: string; autoSubmitted?: string }): boolean {
  if (NON_HUMAN_LOCALPART.test((r.from.split('@')[0] ?? '').trim())) return true;
  const as = (r.autoSubmitted ?? '').trim().toLowerCase();
  return as !== '' && as !== 'no'; // RFC 3834: "auto-replied"/"auto-generated" ⇒ automated
}

/**
 * The DELIVERY-FAILURE subset of non-human replies (the bounce action path): a DSN telling us the
 * address is dead, vs. an out-of-office/auto-ack telling us the human is away. The distinction is load-bearing
 * because intake ACTS on a bounce (mark the address invalid + stop the sequence + flag the card) while an
 * auto-reply is merely skipped — a false positive here would kill a live sequence on someone's vacation
 * responder, so the classifier is deliberately NARROWER than isNonHumanReply:
 *   • mailer-daemon / postmaster senders are DSNs by definition, OR
 *   • any OTHER non-human sender (bounce@, no-reply@, RFC-3834 auto-submitted) counts ONLY when the subject
 *     also carries an explicit failure marker — so "no-reply@ + Out of office" stays a skip, and a HUMAN
 *     forwarding "Fwd: Undeliverable…" (human sender) never triggers at all.
 * A missed bounce degrades to the auto-reply behavior (skip + gap line) — never worse.
 */
const BOUNCE_LOCALPART = /^(mailer-daemon|postmaster)([+-].*)?$/i;
const BOUNCE_SUBJECT = /\b(undeliverable|undelivered|delivery status notification|delivery (has\s+)?failed|mail delivery (failed|subsystem)|returned to sender|failure notice|delivery incomplete|address not found)\b/i;
export function isBounceReply(r: { from: string; subject?: string; autoSubmitted?: string }): boolean {
  if (BOUNCE_LOCALPART.test((r.from.split('@')[0] ?? '').trim())) return true;
  return isNonHumanReply(r) && BOUNCE_SUBJECT.test(r.subject ?? '');
}

/** Reconciliation (PM only): inbound replies since `iso`, found ANYWHERE in the mailbox — not just the
 *  inbox — so a reply the operator filed under a company label or archived ("skip the inbox") is still
 *  detected. Excludes our own sent + drafts and spam/trash/chats. Fully paginated via
 *  listAllMessageIds, so a >100-message window never drops replies. */
export async function listRepliesSince(iso: string): Promise<ReplyMessage[]> {
  if (!googleConfigured()) throw new GoogleNotConfigured('listRepliesSince');
  const ids = await listAllMessageIds(`-in:sent -in:chats -in:draft -in:spam -in:trash after:${afterEpoch(iso)}`);
  const out: ReplyMessage[] = [];
  for (const id of ids) {
    const m = await getMessageMeta(id);
    out.push({
      threadId: m.threadId,
      from: emailFromHeader(headerValue(m.payload?.headers, 'From')),
      autoSubmitted: headerValue(m.payload?.headers, 'Auto-Submitted').toLowerCase(),
      subject: headerValue(m.payload?.headers, 'Subject'),
      receivedAt: isoFromInternal(m.internalDate),
      snippet: (m.snippet as string) ?? '',
    });
  }
  return out;
}

/** Ad-hoc inbox READ — search the mailbox by a Gmail query (e.g. `from:jordan@northwind.example subject:contract`)
 *  and return metadata rows (from/subject/date/snippet), newest first. Read-only/idempotent; NEVER sends.
 *  Single page, capped at `maxResults` (≤50). Throws GoogleNotConfigured if the OAuth env is unset. */
export async function searchMessages(query: string, maxResults = 25): Promise<InboxMessage[]> {
  if (!googleConfigured()) throw new GoogleNotConfigured('searchMessages');
  const ids = await listMessageIds(query, Math.max(1, Math.min(50, maxResults)));
  const out: InboxMessage[] = [];
  for (const id of ids) {
    const m = await getMessageMeta(id);
    out.push({
      id,
      threadId: m.threadId,
      from: emailFromHeader(headerValue(m.payload?.headers, 'From')),
      subject: headerValue(m.payload?.headers, 'Subject'),
      date: headerValue(m.payload?.headers, 'Date') || isoFromInternal(m.internalDate),
      snippet: (m.snippet as string) ?? '',
    });
  }
  return out;
}

/** Ad-hoc inbox READ — fetch + decode one message's full body (prefers text/plain, falls back to
 *  text/html; attachment parts are ignored). Read-only/idempotent; NEVER sends. Throws GoogleNotConfigured
 *  if the OAuth env is unset. */
export async function getMessageBody(id: string): Promise<MessageBody> {
  if (!googleConfigured()) throw new GoogleNotConfigured('getMessageBody');
  const m = await googleFetch(`${GMAIL}/messages/${id}?format=full`, {}, 'idempotent'); // read-only — safe to retry
  const headers = m.payload?.headers as GmailHeader[] | undefined;
  return {
    id,
    threadId: m.threadId,
    from: emailFromHeader(headerValue(headers, 'From')),
    subject: headerValue(headers, 'Subject'),
    date: headerValue(headers, 'Date') || isoFromInternal(m.internalDate),
    body: extractBody(m.payload),
  };
}

// NOTE: there is deliberately no sendEmail()/sendDraft() here. No-autonomous-send is structural: gmail.modify
// would permit sending, so the guarantee is that no code calls a send endpoint (src/safety/never-send.test.ts
// enforces it). searchMessages + getMessageBody are READ-only.
