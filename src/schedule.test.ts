import { describe, it, expect } from 'vitest';
import { isFullRunAllowed } from './schedule';

// The full nightly (sourcing + brief) runs Mon–Fri only; the weekend cron passes --reconcile-only and is
// exempt. These pin the gate AND its DST-robust operator-timezone evaluation (the enforcement of "no weekend
// sourcing"). 2026-06-22 is a Monday … 2026-06-28 a Sunday.
describe('isFullRunAllowed — weekday gate for the full nightly', () => {
  const tz = 'America/New_York';

  it('allows Monday–Friday', () => {
    expect(isFullRunAllowed(tz, new Date('2026-06-22T12:00:00Z'))).toBe(true); // Mon
    expect(isFullRunAllowed(tz, new Date('2026-06-23T12:00:00Z'))).toBe(true); // Tue
    expect(isFullRunAllowed(tz, new Date('2026-06-24T12:00:00Z'))).toBe(true); // Wed
    expect(isFullRunAllowed(tz, new Date('2026-06-25T12:00:00Z'))).toBe(true); // Thu
    expect(isFullRunAllowed(tz, new Date('2026-06-26T12:00:00Z'))).toBe(true); // Fri
  });

  it('skips Saturday + Sunday (no new leads/reports on the weekend)', () => {
    expect(isFullRunAllowed(tz, new Date('2026-06-27T12:00:00Z'))).toBe(false); // Sat
    expect(isFullRunAllowed(tz, new Date('2026-06-28T12:00:00Z'))).toBe(false); // Sun
  });

  it('evaluates in the operator timezone, not UTC — a Saturday-early-UTC that is still Friday in NY runs', () => {
    // 2026-06-27T01:00:00Z = Saturday 01:00 UTC, but Friday 21:00 in America/New_York → a weekday run.
    expect(isFullRunAllowed(tz, new Date('2026-06-27T01:00:00Z'))).toBe(true);
    // 2026-06-29T02:00:00Z = Monday 02:00 UTC, but Sunday 22:00 in NY → still a weekend skip.
    expect(isFullRunAllowed(tz, new Date('2026-06-29T02:00:00Z'))).toBe(false);
  });
});
