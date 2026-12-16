// Normalizer table-driven suite. The false-positive rate is what matters most: every transport
// artifact that survives normalization becomes a fake "the operator edited this" event poisoning the
// Analyst input. Each case is (staged, sent-as-Gmail-returns-it, expected identical?).

import { describe, it, expect } from 'vitest';
import {
  normalizeEmailBody,
  isNormalizedIdentical,
  decodeQuotedPrintableIfLikely,
  htmlToTextIfLikely,
} from './edit-normalize';

const STAGED =
  'Hi Jane,\n\nSaw the news about your new VP of Marketing — congrats. Brightwater shows which campaigns turn into pipeline, and a new leader planning next year is exactly when that question gets asked.\n\nWorth a 15-minute look next week?\n\nSam';

/** The operator's signature name, as config.operatorName would supply it. */
const SIG = { signatureNames: ['Sam Rivera'] };

/** Re-wrap a string at ~70 cols the way Gmail's plain-text sender does (paragraph-aware). */
function hardWrap(s: string, col = 70): string {
  return s
    .split('\n\n')
    .map((para) => {
      const words = para.replace(/\n/g, ' ').split(' ');
      const out: string[] = [];
      let line = '';
      for (const w of words) {
        if ((line + ' ' + w).trim().length > col) {
          out.push(line.trim());
          line = w;
        } else {
          line = (line + ' ' + w).trim();
        }
      }
      if (line) out.push(line.trim());
      return out.join('\n');
    })
    .join('\n\n');
}

describe('normalizeEmailBody — verbatim sends must read IDENTICAL (false-positive guards)', () => {
  it('hard 70-col wrapping alone is not an edit', () => {
    expect(isNormalizedIdentical(STAGED, hardWrap(STAGED))).toBe(true);
  });

  it('CRLF line endings alone are not an edit', () => {
    expect(isNormalizedIdentical(STAGED, hardWrap(STAGED).replace(/\n/g, '\r\n'))).toBe(true);
  });

  it('the Gmail-appended signature block (-- delimiter) is not an edit', () => {
    const sent = `${hardWrap(STAGED)}\n\n-- \nSam Rivera\nBrightwater Data\nsam@brightwater.example`;
    expect(isNormalizedIdentical(STAGED, sent)).toBe(true);
  });

  it('the bare name-line signature block (no -- delimiter) is not an edit', () => {
    const sent = `${hardWrap(STAGED)}\n\nSam Rivera\nBrightwater Data`;
    expect(isNormalizedIdentical(STAGED, sent, SIG)).toBe(true);
  });

  it('"Sent from my iPhone" is not an edit', () => {
    expect(isNormalizedIdentical(STAGED, `${hardWrap(STAGED)}\n\nSent from my iPhone`)).toBe(true);
  });

  it('quoted history on a threaded follow-up is not an edit', () => {
    const sent = `${hardWrap(STAGED)}\n\nOn Tue, Jul 7, 2026 at 9:14 AM Jane Doe <jane@northwind.example> wrote:\n> Thanks for reaching out\n> talk soon`;
    expect(isNormalizedIdentical(STAGED, sent)).toBe(true);
  });

  it('a WRAPPED "On … wrote:" header (split across two lines) is still stripped', () => {
    const sent = `${hardWrap(STAGED)}\n\nOn Tue, Jul 7, 2026 at 9:14 AM Jane Doe <jane@northwind.example>\nwrote:\n> earlier text`;
    expect(isNormalizedIdentical(STAGED, sent)).toBe(true);
  });

  it('a LONG-sender wrapped header (break lands after the display name, ~78 cols) is still stripped', () => {
    // Gmail wraps wherever the 78-col boundary falls; with a long name + long address the first
    // line ends with the NAME (no <email>, no year), and "wrote:" only appears on line 2.
    const sent = `${hardWrap(STAGED)}\n\nOn Wed, Jul 8, 2026 at 9:14 AM Jonathan Fitzgerald\n<jonathan.fitzgerald@bigcompanyname.example> wrote:\n> earlier text\n> more quoted`;
    expect(isNormalizedIdentical(STAGED, sent)).toBe(true);
  });

  it('a THREE-line wrapped header ("wrote:" on line 3) is still stripped', () => {
    const sent = `${hardWrap(STAGED)}\n\nOn Wed, Jul 8, 2026 at 9:14 AM Jonathan Alexander Fitzgerald-Wellington\n<jonathan.fitzgerald.wellington@very-long-company-domain-name.example>\nwrote:\n> earlier`;
    expect(isNormalizedIdentical(STAGED, sent)).toBe(true);
  });

  it('quoted-printable era: soft breaks + =XX escapes decode before comparison', () => {
    const staged = 'Hi Jane,\n\nThat’s a big launch — congrats.\n\nSam';
    const sent = 'Hi Jane,\n\nThat=E2=80=99s a big launch =E2=80=94 con=\ngrats.\n\nSam';
    expect(isNormalizedIdentical(staged, sent)).toBe(true);
  });

  it('HTML era (GTM_DRAFT_HTML / HTML-only sent part): markup is not an edit', () => {
    const staged = 'Hi Jane,\n\nBig launch — congrats & good luck.\n\nSam';
    const sent =
      '<div dir="ltr"><div>Hi Jane,</div><br><div>Big launch — congrats &amp; good luck.</div><br><div>Sam</div></div>';
    expect(isNormalizedIdentical(staged, sent)).toBe(true);
  });

  it('all artifacts stacked (wrap + QP + signature + quote) still read identical', () => {
    const staged = 'Hi Jane,\n\nThat’s exactly the reporting gap we help close.\n\nSam';
    const sent =
      'Hi Jane,\n\nThat=E2=80=99s exactly the reporting gap we help\nclose.\n\nSam\n\n-- \nSam Rivera\n\nOn Mon, Jul 6, 2026 at 2:01 PM Jane <jane@northwind.example> wrote:\n> hi';
    expect(isNormalizedIdentical(staged, sent, SIG)).toBe(true);
  });
});

describe('normalizeEmailBody — real edits must be DETECTED', () => {
  it('a changed word is an edit', () => {
    const sent = hardWrap(STAGED.replace('15-minute look', '30-minute call'));
    expect(isNormalizedIdentical(STAGED, sent)).toBe(false);
  });

  it('a deleted sentence is an edit', () => {
    const sent = hardWrap(STAGED.replace('\n\nWorth a 15-minute look next week?', ''));
    expect(isNormalizedIdentical(STAGED, sent)).toBe(false);
  });

  it('an added sentence is an edit — even wrapped and signed', () => {
    const sent = `${hardWrap(STAGED.replace('Sam', 'PS: loved the launch webinar.\n\nSam'))}\n\n-- \nSam Rivera`;
    expect(isNormalizedIdentical(STAGED, sent, SIG)).toBe(false);
  });

  it('reordered paragraphs are an edit (paragraph boundaries survive)', () => {
    const paras = STAGED.split('\n\n');
    const sent = hardWrap([paras[0], paras[2], paras[1], paras[3]].join('\n\n'));
    expect(isNormalizedIdentical(STAGED, sent)).toBe(false);
  });

  it('a prose mention of the signature name mid-sentence does NOT truncate the body', () => {
    const staged = 'Hi Jane,\n\nAsk for Sam Rivera at the booth and the team will demo it.\n\nThanks';
    // Identical send: must stay identical (the mention is not a signature line)…
    expect(isNormalizedIdentical(staged, hardWrap(staged), SIG)).toBe(true);
    // …and an edit AFTER the mention must still be detected (nothing after it was dropped).
    expect(isNormalizedIdentical(staged, hardWrap(staged.replace('the team will demo it', 'I will demo it')), SIG)).toBe(false);
  });
});

describe('the helpers stay conservative', () => {
  it('decodeQuotedPrintableIfLikely leaves ordinary text with a lone =XX-looking token alone', () => {
    const s = 'Budget =50k for Q3'; // one escape-looking token, no soft breaks → not QP
    expect(decodeQuotedPrintableIfLikely(s)).toBe(s);
  });

  it('a URL with hex-ish =XX query tokens is NOT mangled on the clean side, and matches its QP-sent twin', () => {
    // Staged side is clean text; "=AB"/"=CD" trip the density gate but decode to invalid UTF-8 —
    // the validity bail must return it untouched instead of byte-mangling the URL.
    const staged = 'See the deck at https://x.co/p?a=AB&b=CD for the numbers.\n\nSam';
    expect(decodeQuotedPrintableIfLikely(staged)).toBe(staged);
    // The sent side QP-encodes the literal '=' as =3D; after decoding both sides must compare equal.
    const sent = 'See the deck at https://x.co/p?a=3DAB&b=3DCD for the numbers.\n\nSam';
    expect(isNormalizedIdentical(staged, sent)).toBe(true);
  });

  it('htmlToTextIfLikely leaves plain text with a < comparison alone', () => {
    const s = 'CPCs < $4 and CTR > 1% on paid search';
    expect(htmlToTextIfLikely(s)).toBe(s);
  });

  it('with no signature name configured, a bare name line is kept (only the -- / Sent-from markers cut)', () => {
    expect(normalizeEmailBody('Hi Jane,\n\nSam Rivera\nBrightwater Data')).toBe('Hi Jane,\n\nSam Rivera Brightwater Data');
    expect(normalizeEmailBody('Hi Jane,\n\nSam Rivera\nBrightwater Data', { signatureNames: ['  '] })).toBe(
      'Hi Jane,\n\nSam Rivera Brightwater Data',
    );
  });

  it('normalizeEmailBody of empty/whitespace input is the empty string', () => {
    expect(normalizeEmailBody('')).toBe('');
    expect(normalizeEmailBody('  \n \r\n ')).toBe('');
  });
});
