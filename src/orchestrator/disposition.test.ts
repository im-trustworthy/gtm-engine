import { describe, it, expect } from 'vitest';
import { recommendDisposition, defaultReEngageMonths, formatDispositionComment, parseDispositionKeyword, parseDurationDays, reEngageAtFromDays, timeoutClockForGesture } from './disposition';

// The recommendation is a PURE, deterministic function (NOT an LLM choice), so pin every branch:
// the tier-driven default window, the A/B → Timeout / untiered → Close split, and the AE-override path.
const NOW = '2026-06-26T12:00:00.000Z';

describe('defaultReEngageMonths — tier-driven window', () => {
  it('A→1, B→2, C→3; untiered/D → null (no nurture → close)', () => {
    expect(defaultReEngageMonths('A')).toBe(1);
    expect(defaultReEngageMonths('B')).toBe(2);
    expect(defaultReEngageMonths('C')).toBe(3);
    expect(defaultReEngageMonths('D')).toBeNull();
    expect(defaultReEngageMonths(null)).toBeNull();
  });
});

describe('recommendDisposition — the deterministic fork recommendation', () => {
  it('A-tier with no stored window → TIMEOUT at the tier default (1mo), clock = now + exactly 1mo (30d)', () => {
    const r = recommendDisposition({ tier: 'A', reEngageMonths: null }, NOW);
    expect(r.disposition).toBe('timeout');
    expect(r.reEngageMonths).toBe(1);
    expect(r.recommendedLabel).toBe('Timeout 1mo');
    // pin the actual arithmetic (now + months*30d), not just "in the future" — catches a wrong month-ms unit
    expect(r.reEngageAtIso).toBe('2026-07-26T12:00:00.000Z'); // 2026-06-26 + 30d
  });

  it('B-tier honors the AE-stored window over the tier default (3mo, not 2); clock = now + 90d', () => {
    const r = recommendDisposition({ tier: 'B', reEngageMonths: 3 }, NOW);
    expect(r.disposition).toBe('timeout');
    expect(r.reEngageMonths).toBe(3);
    expect(r.recommendedLabel).toBe('Timeout 3mo');
    expect(r.reEngageAtIso).toBe('2026-09-24T12:00:00.000Z'); // 2026-06-26 + 90d
  });

  it('C-tier is a WARM account → TIMEOUT at its 3mo default (NEVER auto-Cancelled), not CLOSE', () => {
    const r = recommendDisposition({ tier: 'C', reEngageMonths: null }, NOW);
    expect(r.disposition).toBe('timeout');
    expect(r.reEngageMonths).toBe(3); // the C default is actually used
    expect(r.recommendedLabel).toBe('Timeout 3mo');
  });

  it('only an UNTIERED account (D / null — no fit) → CLOSE, no timer', () => {
    for (const tier of ['D', null]) {
      const r = recommendDisposition({ tier, reEngageMonths: null }, NOW);
      expect(r.disposition).toBe('close');
      expect(r.reEngageMonths).toBeNull();
      expect(r.reEngageAtIso).toBeNull();
      expect(r.recommendedLabel).toBe('Cancel');
    }
  });

  it('is deterministic — same inputs + now ⇒ identical result (repeatable)', () => {
    expect(recommendDisposition({ tier: 'A', reEngageMonths: 2 }, NOW)).toEqual(recommendDisposition({ tier: 'A', reEngageMonths: 2 }, NOW));
  });
});

describe('formatDispositionComment — the PM 3-options comment', () => {
  it('TIMEOUT recommendation: heading trips the AGENT_HEADING filter; recommended at top; all 3 gestures offered', () => {
    const rec = recommendDisposition({ tier: 'A', reEngageMonths: 2 }, NOW);
    const { heading, body } = formatDispositionComment(rec, { maxTouches: 3, account: 'Northwind Labs' });
    expect(heading).toMatch(/^PM — Sequence exhausted · 3\/3 touches/); // postWork bolds it → '**PM —' skipped as a gesture
    expect(body).toContain('RECOMMENDED — Timeout 2mo');
    // the two alternatives are the NON-recommended forks
    expect(body).toContain('`disp-close`');
    expect(body).toContain('`disp-multithread`');
    expect(body).toContain('Northwind Labs'); // the multi-thread option names the account
    expect(body).toContain('7 days'); // the auto-apply grace note
    // the recommended fork is NOT also repeated in the alternatives list
    expect(body).not.toContain('`disp-timeout [90d]`');
  });

  it('CLOSE recommendation: Cancel at top; timeout + multithread are the alternatives', () => {
    const rec = recommendDisposition({ tier: null, reEngageMonths: null }, NOW);
    const { body } = formatDispositionComment(rec, { maxTouches: 3, account: '' });
    expect(body).toContain('RECOMMENDED — Cancel');
    expect(body).toContain('`disp-timeout [90d]`'); // offered as an alternative (default-months phrasing)
    expect(body).toContain('`disp-multithread`');
    expect(body).toContain('this account'); // empty account name falls back gracefully
  });
});

// The gesture keyword parser (close/timeout + override). Pin lead-keyword matching, the day/week/month/
// bare-number duration units, the multithread non-match, and that prose mentioning a word in passing doesn't fire.
describe('parseDispositionKeyword — the disp-* gesture parser', () => {
  it('matches close/cancel (and the disp- prefixed label form) → close, no override', () => {
    for (const s of ['close', 'cancel', 'disp-close', 'Close it', '**close**', 'CANCEL — no fit']) {
      expect(parseDispositionKeyword(s)).toEqual({ kind: 'close' });
    }
  });

  it('matches timeout/nurture → timeout; a bare label form carries no override', () => {
    expect(parseDispositionKeyword('timeout')).toEqual({ kind: 'timeout' });
    expect(parseDispositionKeyword('disp-timeout')).toEqual({ kind: 'timeout' });
    expect(parseDispositionKeyword('nurture this one')).toEqual({ kind: 'timeout' });
  });

  it('parses the timeout override: 90d → 90 days, 2mo → 60, bare 2 → 60 (months)', () => {
    expect(parseDispositionKeyword('timeout 90d')).toEqual({ kind: 'timeout', overrideDays: 90 });
    expect(parseDispositionKeyword('disp-timeout 2mo')).toEqual({ kind: 'timeout', overrideDays: 60 });
    expect(parseDispositionKeyword('timeout 2')).toEqual({ kind: 'timeout', overrideDays: 60 });
    expect(parseDispositionKeyword('timeout 3 weeks')).toEqual({ kind: 'timeout', overrideDays: 21 });
  });

  it('parses multi-thread / recycle (and the disp- label form) → multithread, no override', () => {
    for (const s of ['disp-multithread', 'multithread', 'multi-thread', 'recycle', '**multi-thread** — wrong seat', 'Recycle it']) {
      expect(parseDispositionKeyword(s)).toEqual({ kind: 'multithread' });
    }
  });

  it('a multi-thread keyword never carries an override duration', () => {
    expect(parseDispositionKeyword('multithread 90d')).toEqual({ kind: 'multithread' }); // no overrideDays key
  });

  it('requires the keyword to LEAD (prose mentioning it in passing does not fire)', () => {
    expect(parseDispositionKeyword('I might close this later')).toBeNull();
    expect(parseDispositionKeyword('please do not timeout')).toBeNull();
    // the multi-thread/recycle branch shares the same lead-anchor — prose must not fire it either
    expect(parseDispositionKeyword('I might recycle later')).toBeNull();
    expect(parseDispositionKeyword('we should multi-thread this account')).toBeNull();
  });
});

describe('parseDurationDays — duration → days', () => {
  it('d/day = days, w/week = ×7, mo/month/m or bare = months ×30; rejects 0/negative/none', () => {
    expect(parseDurationDays('5d')).toBe(5);
    expect(parseDurationDays('2 weeks')).toBe(14);
    expect(parseDurationDays('3mo')).toBe(90);
    expect(parseDurationDays('1 month')).toBe(30);
    expect(parseDurationDays('2')).toBe(60); // bare → months
    expect(parseDurationDays('0d')).toBeNull();
    expect(parseDurationDays('soon')).toBeNull();
  });
  it('is ANCHORED — an incidental digit not at the start is NOT read as the window', () => {
    expect(parseDurationDays('v2')).toBeNull(); // "timeout v2" must not become a 60-day window
    expect(parseDurationDays('in 3 weeks')).toBeNull();
  });
});

describe('reEngageAtFromDays — the override clock', () => {
  it('is now + days, ISO, deterministic', () => {
    expect(reEngageAtFromDays(NOW, 90)).toBe('2026-09-24T12:00:00.000Z'); // 2026-06-26 + 90d
  });
});

describe('timeoutClockForGesture — override → stored → tier default → 3mo floor', () => {
  it('an explicit override wins (90d → now+90d, ~3mo informational)', () => {
    expect(timeoutClockForGesture({ overrideDays: 90, storedMonths: 1, tier: 'A' }, NOW)).toEqual({ reEngageAtIso: '2026-09-24T12:00:00.000Z', reEngageMonths: 3 });
  });
  it('no override → the AE stored window (2mo → now+60d)', () => {
    expect(timeoutClockForGesture({ storedMonths: 2, tier: 'A' }, NOW)).toEqual({ reEngageAtIso: '2026-08-25T12:00:00.000Z', reEngageMonths: 2 });
  });
  it('no override, no stored → the tier default (C → 3mo)', () => {
    expect(timeoutClockForGesture({ storedMonths: null, tier: 'C' }, NOW)).toMatchObject({ reEngageMonths: 3 });
  });
  it('no override, no stored, untiered → the 3mo never-discard floor', () => {
    expect(timeoutClockForGesture({ storedMonths: null, tier: null }, NOW)).toMatchObject({ reEngageMonths: 3 });
  });
});
