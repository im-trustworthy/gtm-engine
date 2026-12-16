import { describe, it, expect } from 'vitest';
import {
  CandidatePoolSchema,
  QualifiedLeadSchema,
  DraftSchema,
  DraftResultSchema,
  QaResultSchema,
  PmReviewResultSchema,
  RequestPlanSchema,
} from './schemas';

// Round-trip contract: each result schema must ACCEPT a well-formed agent payload and REJECT malformed
// ones — this is the runtime guard (submit_result) that stops a bad agent response mis-shaping a phase.

const validContact = {
  apolloContactId: 'c1',
  accountRef: 'a1',
  companyName: 'Northwind Labs',
  firstName: 'Jordan',
  maskedLastName: 'R.',
  title: 'VP Marketing',
  hasEmail: true,
  triggerSignal: 'announced a Q4 launch',
  signalSource: 'apollo',
  icpFitRationale: 'launch-window fit',
};

describe('CandidatePoolSchema', () => {
  it('accepts a valid pool', () => {
    expect(() => CandidatePoolSchema.parse({ accounts: [], contacts: [validContact], keyInsights: [] })).not.toThrow();
  });
  it('rejects a contact missing apolloContactId', () => {
    expect(() =>
      CandidatePoolSchema.parse({ accounts: [], contacts: [{ ...validContact, apolloContactId: undefined }], keyInsights: [] }),
    ).toThrow();
  });
  it('rejects an out-of-enum signalSource', () => {
    expect(() =>
      CandidatePoolSchema.parse({ accounts: [], contacts: [{ ...validContact, signalSource: 'linkedin' }], keyInsights: [] }),
    ).toThrow();
  });

  const validAccount = {
    ref: 'a1',
    companyName: 'Northwind Labs',
    triggerSignal: 'announced a Q4 launch',
    signalSource: 'apollo',
    icpFitRationale: 'launch-window fit',
  };

  // employeeCount is OPTIONAL on the account schema (it feeds the profile's segment size floors);
  // prove it is non-breaking both ways.
  it('accepts an account that OMITS employeeCount (unknown headcount — the common case)', () => {
    expect(() => CandidatePoolSchema.parse({ accounts: [validAccount], contacts: [validContact], keyInsights: [] })).not.toThrow();
  });
  it('accepts an account that carries a positive-int employeeCount', () => {
    const parsed = CandidatePoolSchema.parse({ accounts: [{ ...validAccount, employeeCount: 12 }], contacts: [validContact], keyInsights: [] });
    expect(parsed.accounts[0]!.employeeCount).toBe(12);
  });
  it('rejects a non-positive employeeCount (0 or negative)', () => {
    expect(() => CandidatePoolSchema.parse({ accounts: [{ ...validAccount, employeeCount: 0 }], contacts: [validContact], keyInsights: [] })).toThrow();
    expect(() => CandidatePoolSchema.parse({ accounts: [{ ...validAccount, employeeCount: -5 }], contacts: [validContact], keyInsights: [] })).toThrow();
  });
  it('rejects a non-integer employeeCount', () => {
    expect(() => CandidatePoolSchema.parse({ accounts: [{ ...validAccount, employeeCount: 12.5 }], contacts: [validContact], keyInsights: [] })).toThrow();
  });
});

const validLead = {
  contact: validContact,
  score: 82,
  scoreBreakdown: { icpFit: 20, signalStrength: 20, timing: 15, reachability: 15, strategicValue: 12 },
  tier: 'A',
  disposition: 'pursue',
  assignedChannel: 'email',
  assignedHookId: 'signal-loss',
  enrichmentNeed: 'not_needed',
  rationale: 'strong, current trigger',
};

describe('QualifiedLeadSchema', () => {
  it('accepts a valid lead', () => {
    expect(() => QualifiedLeadSchema.parse(validLead)).not.toThrow();
  });
  it('rejects score > 100', () => {
    expect(() => QualifiedLeadSchema.parse({ ...validLead, score: 120 })).toThrow();
  });
  it('rejects an invalid tier', () => {
    expect(() => QualifiedLeadSchema.parse({ ...validLead, tier: 'S' })).toThrow();
  });
  it('rejects an invalid channel', () => {
    expect(() => QualifiedLeadSchema.parse({ ...validLead, assignedChannel: 'fax' })).toThrow();
  });
  it('rejects an invalid disposition', () => {
    expect(() => QualifiedLeadSchema.parse({ ...validLead, disposition: 'maybe' })).toThrow();
  });
  it('accepts a touchPlan carrying cadence + the reEngageMonths window + rationales', () => {
    const lead = { ...validLead, touchPlan: { cadenceDays: 6, maxTouches: 3, touchAngles: ['a', 'b'], cadenceRationale: 'standard why-now', reEngageMonths: 2, reEngageRationale: 'A-tier, fast event' } };
    expect(() => QualifiedLeadSchema.parse(lead)).not.toThrow();
    expect(QualifiedLeadSchema.parse(lead).touchPlan?.reEngageMonths).toBe(2);
  });
  it('does NOT reject an out-of-range reEngageMonths pre-clamp (clamped downstream, not at the schema)', () => {
    // same contract as cadence: numbers are z.number() so a slightly-off value reaches the produce-boundary clamp
    expect(() => QualifiedLeadSchema.parse({ ...validLead, touchPlan: { cadenceDays: 6, maxTouches: 3, reEngageMonths: 9 } })).not.toThrow();
  });
});

const validDraft = {
  apolloContactId: 'c1',
  channel: 'linkedin',
  hookId: 'dirty-crm',
  variantId: 'v1',
  isFollowup: false,
  body: 'Hi Jordan, saw your launch...',
  proofClaimsUsed: ['120+ B2B companies use Brightwater'],
};

describe('DraftSchema / DraftResultSchema', () => {
  it('accepts a valid draft (subject optional for social)', () => {
    expect(() => DraftSchema.parse(validDraft)).not.toThrow();
  });
  it('rejects a draft with no body', () => {
    expect(() => DraftSchema.parse({ ...validDraft, body: undefined })).toThrow();
  });
  it('accepts a valid package result', () => {
    expect(() => DraftResultSchema.parse({ packages: [{ apolloContactId: 'c1', drafts: [validDraft] }] })).not.toThrow();
  });
});

describe('QaResultSchema / PmReviewResultSchema', () => {
  it('accepts a valid QA result', () => {
    expect(() => QaResultSchema.parse({ passed: [validDraft], flagged: [], revisionRequests: [], summary: 'all clear' })).not.toThrow();
  });
  it('rejects a QA result missing the summary', () => {
    expect(() => QaResultSchema.parse({ passed: [], flagged: [], revisionRequests: [] })).toThrow();
  });
  it('accepts a valid PM review verdict set', () => {
    expect(() =>
      PmReviewResultSchema.parse({ verdicts: [{ apolloContactId: 'c1', approved: true, reason: 'grounded', concerns: [] }] }),
    ).not.toThrow();
  });
  it('rejects a verdict with a non-boolean approved', () => {
    expect(() =>
      PmReviewResultSchema.parse({ verdicts: [{ apolloContactId: 'c1', approved: 'yes', reason: 'x', concerns: [] }] }),
    ).toThrow();
  });
});

describe('RequestPlanSchema — step roles', () => {
  it('accepts the new board_audit role (so the PM can route a "clean up the boards" ask to it)', () => {
    const r = RequestPlanSchema.safeParse({ understanding: 'clean up the board', steps: [{ role: 'board_audit', task: 'classify every ticket KEEP/DISCARD' }] });
    expect(r.success).toBe(true);
  });
  it('accepts the existing roles and an empty (needs-clarification) plan', () => {
    expect(RequestPlanSchema.safeParse({ understanding: 'x', steps: [{ role: 'research', task: 't' }, { role: 'revise_drafts', task: 't' }] }).success).toBe(true);
    expect(RequestPlanSchema.safeParse({ understanding: 'too vague', steps: [] }).success).toBe(true);
  });
  it('rejects an unknown role', () => {
    expect(RequestPlanSchema.safeParse({ understanding: 'x', steps: [{ role: 'delete_everything', task: 't' }] }).success).toBe(false);
  });
});
