// The edit-mining normalizer (pure; no I/O). THE make-or-break piece of edit-diff mining:
// every transport/client artifact that survives normalization becomes a FALSE "the operator edited
// this" signal poisoning the Analyst's pattern input. The staged side is our clean string; the sent
// side comes back through Gmail with hard 70-col wrapping (plain-text sends), the account signature
// Gmail appends at send time, possibly quoted history (threaded follow-ups), and possibly
// quoted-printable transfer encoding (extractBody base64url-decodes the part but does NOT decode
// Content-Transfer-Encoding) or an HTML-only part (the GTM_DRAFT_HTML era). Both sides run through
// the SAME pipeline; equality of the outputs ⇒ `normalized_identical = true` (sent verbatim).
//
// Deliberately CONSERVATIVE: dropping too much can only merge a real edit into "identical" (a lost
// lesson — acceptable); dropping too little manufactures fake edits (poison — not acceptable). When
// a heuristic is uncertain, it leans toward stripping MORE aggressively on both sides equally.

/** Lines that start the operator's Gmail-side signature block (appended at SEND time, so it exists
 *  on the sent side only — never in the staged body). '--' / '-- ' is the RFC 3676 delimiter;
 *  "Sent from my iPhone/iPad" covers mobile sends. A signature that opens with the operator's bare
 *  name (no delimiter) is caught by NormalizeOptions.signatureNames. Matched against a TRIMMED line,
 *  as an exact full-line match (a prose mention of the name inside a sentence never truncates the body). */
const SIGNATURE_MARKER = /^(--|Sent from my (iPhone|iPad))$/i;

export interface NormalizeOptions {
  /** Names that open the operator's signature block as a line of their own (normally the operator's
   *  name, config.operatorName from GTM_OPERATOR_NAME). Case-insensitive, full-line match; blank
   *  entries are ignored, so an unset name only disables the bare-name cut. */
  signatureNames?: readonly string[];
}

/** `names` arrive trimmed + lower-cased (see normalizeEmailBody). */
function isSignatureLine(line: string, names: readonly string[]): boolean {
  const t = line.trim();
  if (SIGNATURE_MARKER.test(t)) return true;
  const low = t.toLowerCase();
  return names.some((n) => low === n);
}

/** The Gmail quoted-history header ("On Tue, Jul 8, 2026 at 9:14 AM Jane Doe <jane@example.com> wrote:").
 *  Everything from this line onward is the prior thread, not this message. The date/name middle is
 *  free-form (locale-dependent), so anchor on the ONLY reliable pieces: a line starting "On " whose
 *  terminal "wrote:" lands on the SAME line or (because Gmail hard-wraps the header at ~78 cols, and
 *  the break can fall anywhere — after the display name, before the <email>, mid-date) within the
 *  next 2 lines. Requiring an email/year token on the first line (the previous heuristic) missed the
 *  common long-sender wrap and let the header survive as a fake extra paragraph — a false "edit" on
 *  every ordinary threaded follow-up. */
const QUOTE_HEADER_START = /^On /;
const QUOTE_HEADER_END = /wrote:\s*$/;
const QUOTE_HEADER_MAX_WRAP = 2; // header may wrap onto at most this many EXTRA lines

/** Decode quoted-printable ONLY when the text plainly carries QP artifacts (soft line breaks or
 *  multiple =XX escapes). Blind decoding could corrupt a legitimate "=XX" in prose; two backstops
 *  keep the CLEAN side (the staged body never carries QP) safe from false triggers:
 *   • the density gate below, and
 *   • a decode-validity bail: real Gmail QP encodes valid UTF-8, so a decode that produces U+FFFD
 *     (replacement char) means the "=XX" tokens were ordinary prose/URL text, not QP — return the
 *     input untouched (otherwise "?a=AB&b=CD" in a staged draft gets byte-mangled while the sent
 *     side decodes fine, manufacturing a whole-URL false edit).
 *  Multi-byte UTF-8 sequences (=E2=80=99 → ’) decode via a byte buffer, not per-escape. */
export function decodeQuotedPrintableIfLikely(s: string): string {
  const softBreaks = /=\r?\n/.test(s);
  const escapes = s.match(/=[0-9A-F]{2}/g)?.length ?? 0;
  if (!softBreaks && escapes < 2) return s;
  const unfolded = s.replace(/=\r?\n/g, ''); // soft line break = continuation, not content
  // Decode contiguous =XX runs as one byte sequence so multi-byte UTF-8 survives.
  const decoded = unfolded.replace(/(?:=[0-9A-Fa-f]{2})+/g, (run) => {
    const bytes = run
      .split('=')
      .filter(Boolean)
      .map((h) => parseInt(h, 16));
    return Buffer.from(bytes).toString('utf8');
  });
  return decoded.includes('�') ? s : decoded; // invalid bytes ⇒ it was never QP — bail
}

/** Minimal HTML→text for the GTM_DRAFT_HTML era / HTML-only sent parts: block-level closes and <br>
 *  become newlines, tags drop, core entities decode. Not a general HTML renderer — the HTML we meet
 *  here is Gmail's own compose output over our known draft copy. Applied only when the text plainly
 *  looks like markup. */
export function htmlToTextIfLikely(s: string): string {
  const looksHtml = /<\s*(html|body|div|p|br|span|table)\b/i.test(s);
  if (!looksHtml) return s;
  return s
    .replace(/<\s*(br)\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|tr|li|h[1-6])\s*>/gi, '\n')
    .replace(/<\s*(p|div|tr|li|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'");
}

/**
 * Normalize one side of the staged-vs-sent comparison. Pipeline (order is load-bearing):
 *  1. QP decode (sent side may still be transfer-encoded) and HTML→text (HTML-only parts) — the
 *     transport decodes, so the line-anchored strips below see real lines;
 *  2. \r stripped;
 *  3. quoted history dropped (the "On … wrote:" header onward + any '>'-prefixed lines) — must run
 *     BEFORE unwrapping (the markers are line-anchored);
 *  4. signature block dropped (first full-line signature marker or signature name onward);
 *  5. hard line-wrapping unwrapped: inside a paragraph (blank line = boundary) lines join with a
 *     single space — plain-text sends come back ~70-col wrapped and the staged side isn't;
 *  6. whitespace runs collapse to single spaces; paragraphs re-join with a single blank line; trim.
 */
export function normalizeEmailBody(raw: string, opts: NormalizeOptions = {}): string {
  const names = (opts.signatureNames ?? []).map((n) => n.trim().toLowerCase()).filter((n) => n !== '');
  let s = htmlToTextIfLikely(decodeQuotedPrintableIfLikely(raw ?? ''));
  s = s.replace(/\r/g, '');

  let lines = s.split('\n');

  // 3. Quoted history — truncate at the first "On …" line whose terminal "wrote:" lands on the same
  //    line or within the next QUOTE_HEADER_MAX_WRAP lines (Gmail hard-wraps the header anywhere),
  //    and drop any '>'-quoted lines wherever they appear.
  const cut = lines.findIndex((l, i) => {
    if (!QUOTE_HEADER_START.test(l.trim())) return false;
    for (let j = 0; j <= QUOTE_HEADER_MAX_WRAP; j++) {
      if (QUOTE_HEADER_END.test((lines[i + j] ?? '').trim())) return true;
    }
    return false;
  });
  if (cut !== -1) lines = lines.slice(0, cut);
  lines = lines.filter((l) => !l.trimStart().startsWith('>'));

  // 4. Signature — truncate at the first full-line marker.
  const sig = lines.findIndex((l) => isSignatureLine(l, names));
  if (sig !== -1) lines = lines.slice(0, sig);

  // 5–6. Unwrap paragraphs + collapse whitespace.
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.trim() === '') {
      if (current.length) paragraphs.push(current.join(' '));
      current = [];
    } else {
      current.push(line.trim());
    }
  }
  if (current.length) paragraphs.push(current.join(' '));

  return paragraphs
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p !== '')
    .join('\n\n')
    .trim();
}

/** The edit-mining comparison: did the operator actually change the copy, once transport artifacts
 *  (wrapping, signature, quoting, encoding) are erased from both sides? */
export function isNormalizedIdentical(stagedBody: string, sentBody: string, opts: NormalizeOptions = {}): boolean {
  return normalizeEmailBody(stagedBody, opts) === normalizeEmailBody(sentBody, opts);
}
