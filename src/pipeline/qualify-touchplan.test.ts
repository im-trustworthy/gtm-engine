import { describe, it, expect, vi } from 'vitest';
import { clampTouchPlan } from './qualify';

// The produce-boundary clamp is the SOLE guard between an unbounded AE number and the cadence clock,
// so pin every branch: the [4,14]/[2,4] bounds, rounding, the non-finite fallback, and absent ⇒ undefined.
describe('clampTouchPlan — the per-lead cadence guard', () => {
  it('returns undefined for an absent plan (⇒ the engine default applies downstream)', () => {
    expect(clampTouchPlan(undefined, () => {})).toBeUndefined();
  });

  it('clamps cadenceDays to [4,14] and maxTouches to [2,4], logging the change', () => {
    const log = vi.fn();
    expect(clampTouchPlan({ cadenceDays: 20, maxTouches: 9 }, log)).toMatchObject({ cadenceDays: 14, maxTouches: 4 });
    expect(clampTouchPlan({ cadenceDays: 1, maxTouches: 1 }, () => {})).toMatchObject({ cadenceDays: 4, maxTouches: 2 });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/clamped/));
  });

  it('passes an in-range plan through unchanged (no clamp log), preserving angles + rationale', () => {
    const log = vi.fn();
    expect(clampTouchPlan({ cadenceDays: 6, maxTouches: 3, touchAngles: ['a', 'b'], cadenceRationale: 'why' }, log)).toEqual({
      cadenceDays: 6,
      maxTouches: 3,
      touchAngles: ['a', 'b'],
      cadenceRationale: 'why',
    });
    expect(log).not.toHaveBeenCalled();
  });

  it('rounds a fractional cadence', () => {
    expect(clampTouchPlan({ cadenceDays: 6.7, maxTouches: 3 }, () => {})).toMatchObject({ cadenceDays: 7 });
  });

  it('falls back to the engine baseline (6/3) for a non-finite number', () => {
    expect(clampTouchPlan({ cadenceDays: NaN, maxTouches: Infinity }, () => {})).toMatchObject({ cadenceDays: 6, maxTouches: 3 });
  });

  // reEngageMonths rides on the same plan; clamp it to the [1,3]-month re-engage window (out-of-range clamped + logged).
  it('clamps reEngageMonths to [1,3] (logged), and rounds a fractional one', () => {
    const log = vi.fn();
    expect(clampTouchPlan({ cadenceDays: 6, maxTouches: 3, reEngageMonths: 9 }, log)).toMatchObject({ reEngageMonths: 3 });
    expect(clampTouchPlan({ cadenceDays: 6, maxTouches: 3, reEngageMonths: 0 }, () => {})).toMatchObject({ reEngageMonths: 1 });
    expect(clampTouchPlan({ cadenceDays: 6, maxTouches: 3, reEngageMonths: 2.6 }, () => {})).toMatchObject({ reEngageMonths: 3 });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/reEngageMonths/));
  });

  it('leaves reEngageMonths undefined when absent/non-finite (⇒ the tier default applies at the sweep), keeping its rationale', () => {
    expect(clampTouchPlan({ cadenceDays: 6, maxTouches: 3 }, () => {})?.reEngageMonths).toBeUndefined();
    expect(clampTouchPlan({ cadenceDays: 6, maxTouches: 3, reEngageMonths: NaN }, () => {})?.reEngageMonths).toBeUndefined();
    expect(clampTouchPlan({ cadenceDays: 6, maxTouches: 3, reEngageMonths: 2, reEngageRationale: 'A-tier, fast event' }, () => {})).toMatchObject({
      reEngageMonths: 2,
      reEngageRationale: 'A-tier, fast event',
    });
  });
});
