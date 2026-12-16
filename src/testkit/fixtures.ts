// Test-only fixtures for the fast single-agent harness.
//
// These factories build the minimal valid spine a single worker-phase function (draft / qualify)
// needs so a test can run the REAL phase against a CANNED agent result in <1s — no Agent SDK, no
// Apollo/Linear/Supabase, no scheduled run. The phase's runAgent() seam is vi.mock'd to return one of
// the canned*Result() payloads below; everything else (scrubDraft, hook canonicalization, gap logging,
// the pursue-gate + per-segment quota math) executes for real.
//
// SAFETY: imported ONLY by *.test.ts. Production entry points never import this module, so it never
// reaches the esbuild bundle. loadConfig() is inert (env-only, never throws); CreditAccountant(null,0,0)
// is a no-spend stub whose only network call (reserve→getMonthlyCreditsSpent) is never reached because
// runAgent is mocked (the agent never invokes a tool).

import type { z } from 'zod';
import { loadConfig } from '../config';
import { CreditAccountant } from '../agents/credit-accountant';
import { TokenAccountant } from '../agents/token-accountant';
import type { RunContext, CandidateContact, CandidatePool, QualifiedLead, EnrichResult } from '../pipeline/types';
import type { DraftResultSchema, QualifyResultSchema } from '../agents/schemas';

/** A complete, valid RunContext with a fresh mutable runLog. Override any field per test. */
export function makeRunContext(overrides: Partial<RunContext> = {}): RunContext {
  return {
    runId: 'test-run',
    idempotencyKey: '2026-06-23-test',
    config: loadConfig(),
    phaseFlag: 'A',
    triggerSource: 'cron',
    nowIso: '2026-06-23T00:00:00.000Z',
    learnings: null,
    apolloPlaybook: null,
    salesRoundupTranscripts: null,
    recentMemory: [],
    hookPerformance: [],
    conversionByTier: [],
    creditAccountant: new CreditAccountant(null, 0, 0),
    tokens: new TokenAccountant(),
    emailBudgetRemaining: 0,
    runLog: [],
    exhaustionLedger: [],
    qaRescuedCount: 0,
    recentDraftEdits: [],
    ...overrides,
  };
}

export function makeCandidateContact(overrides: Partial<CandidateContact> = {}): CandidateContact {
  return {
    apolloContactId: 'apc_1',
    accountRef: 'acct_1',
    companyName: 'Northwind Labs',
    firstName: 'Jordan',
    maskedLastName: 'M.',
    title: 'Director of Marketing Operations',
    hasEmail: true,
    triggerSignal: 'Hired a new VP of Marketing in November 2026',
    triggerSourceUrl: 'https://example.com/northwind-new-vp',
    signalSource: 'apollo',
    icpFitRationale: 'B2B software company with a 20-person marketing team on Salesforce',
    segmentKey: 'b2b_software',
    sources: [{ label: 'Leadership announcement', url: 'https://example.com/northwind-new-vp' }],
    ...overrides,
  };
}

export function makeQualifiedLead(overrides: Partial<QualifiedLead> = {}): QualifiedLead {
  return {
    contact: makeCandidateContact(),
    score: 85,
    scoreBreakdown: { icpFit: 28, signalStrength: 22, timing: 18, reachability: 12, strategicValue: 8 },
    tier: 'A',
    disposition: 'pursue',
    assignedChannel: 'linkedin',
    assignedHookId: 'new-leader',
    enrichmentNeed: 'not_needed',
    rationale: 'Strong fit, fresh trigger, reachable DM',
    ...overrides,
  };
}

/** A single-segment candidate pool (accounts derived from the contacts' accountRef). */
export function makeCandidatePool(contacts: CandidateContact[] = [makeCandidateContact()]): CandidatePool {
  const refs = [...new Set(contacts.map((c) => c.accountRef))];
  return {
    accounts: refs.map((ref) => {
      const c = contacts.find((x) => x.accountRef === ref)!;
      return {
        ref,
        companyName: c.companyName,
        triggerSignal: c.triggerSignal,
        triggerSourceUrl: c.triggerSourceUrl,
        signalSource: c.signalSource,
        icpFitRationale: c.icpFitRationale,
      };
    }),
    contacts,
    keyInsights: [],
  };
}

/** A fresh empty EnrichResult (mutable arrays; Phase A spends nothing). */
export function emptyEnrichResult(): EnrichResult {
  return { enriched: [], queuedForApproval: [], creditsSpentTotal: 0 };
}

/** A schema-valid Drafter result with an injectable hookId (defaults to a canonical id). */
export function cannedDraftResult(
  opts: { hookId?: string; apolloContactId?: string; channel?: 'email' | 'linkedin' | 'x'; body?: string } = {},
): z.infer<typeof DraftResultSchema> {
  const apolloContactId = opts.apolloContactId ?? 'apc_1';
  return {
    packages: [
      {
        apolloContactId,
        drafts: [
          {
            apolloContactId,
            channel: opts.channel ?? 'linkedin',
            hookId: opts.hookId ?? 'new-leader',
            variantId: 'li-connect-v1',
            isFollowup: false,
            body: opts.body ?? 'Hi Jordan, saw Northwind brought on a new VP of Marketing. Quick idea on attribution.',
            proofClaimsUsed: ['120+ B2B companies use Brightwater'],
            prospectSources: [{ claim: 'Northwind hired a new VP of Marketing', url: 'https://example.com/northwind-new-vp' }],
          },
        ],
      },
    ],
  };
}

/** A schema-valid AE/qualify result with an injectable assignedHookId, disposition, and score. */
export function cannedQualifyResult(
  opts: { assignedHookId?: string; disposition?: 'pursue' | 'nurture' | 'discard'; score?: number; contact?: CandidateContact } = {},
): z.infer<typeof QualifyResultSchema> {
  return {
    leads: [
      {
        contact: opts.contact ?? makeCandidateContact(),
        score: opts.score ?? 85,
        scoreBreakdown: { icpFit: 28, signalStrength: 22, timing: 18, reachability: 12, strategicValue: 8 },
        tier: 'A',
        disposition: opts.disposition ?? 'pursue',
        assignedChannel: 'linkedin',
        assignedHookId: opts.assignedHookId ?? 'new-leader',
        enrichmentNeed: 'not_needed',
        rationale: 'Strong fit, fresh trigger',
      },
    ],
  };
}
