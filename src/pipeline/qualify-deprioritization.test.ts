// clampDeprioritizedSegment is the code-side backstop for the profile's size floors: an account with a
// KNOWN employeeCount below its segment's floor is capped at tier C / nurture, whatever the AE scored.
// These tests pin every applicability branch against the example profile: `fintech` has a floor of 50
// scoped to crypto / blockchain / web3 verticals (except payments), `agencies` has a segment-wide floor
// of 15, and `b2b_software` has none.

import { describe, it, expect, vi } from 'vitest';
import { clampDeprioritizedSegment } from './qualify';
import { loadConfig } from '../config';
import { makeQualifiedLead, makeCandidateContact } from '../testkit/fixtures';
import type { CandidateAccount } from './types';

const config = loadConfig();

const baseAccount: CandidateAccount = {
  ref: 'acct_1',
  companyName: 'Harbor Ledger',
  triggerSignal: 'Hired a new VP of Marketing last month',
  signalSource: 'apollo',
  icpFitRationale: 'B2B company with a paid acquisition program and a CRM in place',
};

const lead = (tier: 'A' | 'B' | 'C' | 'D', segmentKey?: string, disposition: 'pursue' | 'nurture' = 'pursue') =>
  makeQualifiedLead({ tier, disposition, contact: makeCandidateContact({ segmentKey }) });

describe('clampDeprioritizedSegment — segment-wide floor (agencies, 15)', () => {
  it('caps an A-tier lead below the floor to C / nurture and tags the rationale', () => {
    const log = vi.fn();
    const out = clampDeprioritizedSegment(lead('A', 'agencies'), { ...baseAccount, employeeCount: 8 }, config, log);
    expect(out.tier).toBe('C');
    expect(out.disposition).toBe('nurture');
    expect(out.rationale).toContain('[deprioritized segment]');
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/deprioritized segment: .*8 employees < 15, agencies floor/));
  });

  it('adds the tag once when the AE already ended the rationale with it', () => {
    const tagged = { ...lead('A', 'agencies'), rationale: 'Small agency, strong trigger. [deprioritized segment]' };
    const out = clampDeprioritizedSegment(tagged, { ...baseAccount, employeeCount: 8 }, config, vi.fn());
    expect(out.rationale.match(/\[deprioritized segment\]/g)).toHaveLength(1);
  });

  it('a B-tier lead below the floor also caps to C', () => {
    const out = clampDeprioritizedSegment(lead('B', 'agencies'), { ...baseAccount, employeeCount: 14 }, config, () => {});
    expect(out.tier).toBe('C');
    expect(out.disposition).toBe('nurture');
  });

  it('a D-tier lead below the floor stays D — the cap never raises a tier', () => {
    const out = clampDeprioritizedSegment(lead('D', 'agencies'), { ...baseAccount, employeeCount: 5 }, config, () => {});
    expect(out.tier).toBe('D');
    expect(out.disposition).toBe('nurture');
    expect(out.rationale).toContain('[deprioritized segment]');
  });

  it('a C-tier pursue lead below the floor keeps its tier but moves to nurture', () => {
    const out = clampDeprioritizedSegment(lead('C', 'agencies'), { ...baseAccount, employeeCount: 5 }, config, () => {});
    expect(out.tier).toBe('C');
    expect(out.disposition).toBe('nurture');
  });

  it('at the floor is a no-op — the floor is a strict "fewer than" bound', () => {
    const l = lead('A', 'agencies');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, employeeCount: 15 }, config, () => {})).toBe(l);
  });

  it('above the floor is a no-op', () => {
    const l = lead('A', 'agencies');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, employeeCount: 400 }, config, () => {})).toBe(l);
  });

  it('a segment without a floor is unaffected even with a tiny headcount', () => {
    const l = lead('A', 'b2b_software');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, employeeCount: 3 }, config, () => {})).toBe(l);
  });

  it('an unknown segment key is unaffected', () => {
    const l = lead('A', 'not_a_segment');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, employeeCount: 3 }, config, () => {})).toBe(l);
  });
});

describe('clampDeprioritizedSegment — vertical-scoped floor (fintech, 50, crypto / blockchain / web3)', () => {
  it('caps a matching vertical below the floor', () => {
    const out = clampDeprioritizedSegment(lead('A', 'fintech'), { ...baseAccount, vertical: 'crypto / blockchain / web3', employeeCount: 20 }, config, () => {});
    expect(out.tier).toBe('C');
    expect(out.disposition).toBe('nurture');
  });

  it('matches each keyword alone, case-insensitively', () => {
    for (const vertical of ['Web3 infrastructure', 'BLOCKCHAIN analytics', 'Crypto wallets']) {
      const out = clampDeprioritizedSegment(lead('A', 'fintech'), { ...baseAccount, vertical, employeeCount: 5 }, config, () => {});
      expect(out.tier, `expected "${vertical}" to clamp`).toBe('C');
    }
  });

  it('leaves a fintech account outside the listed verticals alone', () => {
    const l = lead('A', 'fintech');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, vertical: 'spend management', employeeCount: 5 }, config, () => {})).toBe(l);
  });

  it('leaves an account with no vertical alone when the floor is vertical-scoped', () => {
    const l = lead('A', 'fintech');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, employeeCount: 5 }, config, () => {})).toBe(l);
  });

  it('honours the exception keyword even when a listed vertical matches', () => {
    const l = lead('A', 'fintech');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, vertical: 'crypto payments', employeeCount: 5 }, config, () => {})).toBe(l);
  });

  it('matches whole words only, so "cryptography" is not "crypto"', () => {
    const l = lead('A', 'fintech');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, vertical: 'cryptography & security tooling', employeeCount: 5 }, config, () => {})).toBe(l);
  });

  it('at or above the floor is a no-op', () => {
    const l = lead('A', 'fintech');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, vertical: 'crypto', employeeCount: 50 }, config, () => {})).toBe(l);
    expect(clampDeprioritizedSegment(l, { ...baseAccount, vertical: 'crypto', employeeCount: 5000 }, config, () => {})).toBe(l);
  });

  it('a floor belongs to its segment: a crypto account sourced by b2b_software is not clamped', () => {
    const l = lead('A', 'b2b_software');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, vertical: 'crypto', employeeCount: 5 }, config, () => {})).toBe(l);
  });
});

// The production call site passes the segment key resolved from its own input pool: the AE's echoed
// contact carries no segmentKey once it has been through the result schema.
describe('clampDeprioritizedSegment — segmentKeyOverride', () => {
  it('an override clamps even when lead.contact.segmentKey is undefined', () => {
    const out = clampDeprioritizedSegment(lead('A', undefined), { ...baseAccount, employeeCount: 10 }, config, () => {}, 'agencies');
    expect(out.tier).toBe('C');
    expect(out.disposition).toBe('nurture');
  });

  it('the override wins over a stale lead.contact.segmentKey', () => {
    const l = lead('A', 'agencies');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, employeeCount: 10 }, config, () => {}, 'b2b_software')).toBe(l);
  });

  it('without an override, lead.contact.segmentKey is used', () => {
    const out = clampDeprioritizedSegment(lead('A', 'agencies'), { ...baseAccount, employeeCount: 10 }, config, () => {});
    expect(out.tier).toBe('C');
  });
});

describe('clampDeprioritizedSegment — unknown headcount and no floors', () => {
  it('an absent employeeCount is always a no-op', () => {
    const l = lead('A', 'agencies');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, vertical: 'crypto' }, config, () => {})).toBe(l);
  });

  it('a missing account is a no-op', () => {
    const l = lead('A', 'agencies');
    expect(clampDeprioritizedSegment(l, undefined, config, () => {})).toBe(l);
  });

  it('a profile with no floors never clamps', () => {
    const noFloors = {
      sourcing: { ...config.sourcing, segments: config.sourcing.segments.map(({ sizeFloor: _drop, ...s }) => s) },
    };
    const l = lead('A', 'agencies');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, vertical: 'crypto', employeeCount: 1 }, noFloors, () => {})).toBe(l);
  });

  it('a floor of 0 is off', () => {
    const zero = {
      sourcing: {
        ...config.sourcing,
        segments: config.sourcing.segments.map((s) => (s.sizeFloor ? { ...s, sizeFloor: { ...s.sizeFloor, minEmployees: 0 } } : s)),
      },
    };
    const l = lead('A', 'agencies');
    expect(clampDeprioritizedSegment(l, { ...baseAccount, employeeCount: 1 }, zero, () => {})).toBe(l);
  });
});
