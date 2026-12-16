// Run-schedule gate. Kept in its own module (not run.ts) so it's unit-testable without importing
// the entrypoint, which would execute its top-level main().

/**
 * The FULL nightly (new leads + the morning brief) runs Mon–Fri mornings only — no new leads/reports on
 * the weekend. The weekend `--reconcile-only` cron is EXEMPT from this gate (it just picks up the
 * operator's sends/replies onto the board, every day). Evaluated in the operator timezone so it is
 * DST-robust — this app guard is the REAL enforcement of "no weekend sourcing"; the cron schedules in
 * render.yaml are defense-in-front.
 */
export function isFullRunAllowed(tz: string, now: Date = new Date()): boolean {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(now);
  return weekday !== 'Sat' && weekday !== 'Sun';
}
