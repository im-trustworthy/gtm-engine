// Zod result schemas — what each worker agent must submit via submit_result.
//
// These mirror the TypeScript inter-phase types (pipeline/types.ts) and are the runtime contract
// the SDK validates, so a malformed agent response is rejected rather than silently mis-shaping a
// phase. The SDR returns hasEmail + apolloContactId, never an email address.

import { z } from 'zod';

const channel = z.enum(['email', 'linkedin', 'x']);
const tier = z.enum(['A', 'B', 'C', 'D']);
const signalSource = z.enum(['intake', 'apollo', 'web']);

export const CandidateAccountSchema = z.object({
  ref: z.string(),
  apolloAccountId: z.string().optional(),
  companyName: z.string(),
  domain: z.string().optional(),
  vertical: z.string().optional(),
  triggerSignal: z.string(),
  triggerSourceUrl: z.string().optional(),
  signalSource,
  icpFitRationale: z.string(),
  // Headcount when Apollo/org data shows it, so the profile's segment size floors (sourcing.json
  // sizeFloor) have a KNOWN number to clamp on downstream (qualify.ts's clampDeprioritizedSegment).
  // Optional — most candidates arrive with unknown headcount, which is a prompt-layer-only judgment
  // call, never a code clamp.
  employeeCount: z.number().int().positive().optional(),
});

export const CandidateContactSchema = z.object({
  apolloContactId: z.string(),
  accountRef: z.string(),
  companyName: z.string(),
  firstName: z.string(),
  maskedLastName: z.string(),
  title: z.string(),
  seniority: z.string().optional(),
  linkedinUrl: z.string().optional(),
  hasEmail: z.boolean(),
  triggerSignal: z.string(),
  triggerSourceUrl: z.string().optional(),
  signalSource,
  icpFitRationale: z.string(),
  insights: z.array(z.string()).optional(),
  sources: z.array(z.object({ label: z.string(), url: z.string() })).optional(),
  // SDR intelligence carried as first-class fields so it reaches the AE/Drafter intact instead of being
  // crammed into triggerSignal.
  whyNow: z.string().optional(), // one line tying the trigger to Timing ("CRM migration starts next quarter")
  triggerConfidence: z.enum(['high', 'medium', 'low']).optional(), // the SDR's source-quality read
  suggestedHookId: z.string().optional(), // the SDR's angle suggestion (advisory; AE confirms/overrides)
});

export const CandidatePoolSchema = z.object({
  accounts: z.array(CandidateAccountSchema),
  contacts: z.array(CandidateContactSchema),
  keyInsights: z.array(z.object({ bucket: z.string(), items: z.array(z.string()) })),
});

/** GTM_RECYCLE_BENCH_FIRST — the bounded SDR freshness re-check recycle.ts runs on a bench candidate's
 *  ACCOUNT-level trigger before promoting it in place of a fresh Apollo-sourced seat (a trigger must still
 *  be current to justify outreach; see the SDR and AE prompts). 'current' = the stored trigger still genuinely holds
 *  (triggerSignal/triggerSourceUrl optional — omitting them means "unchanged"); 'refreshed' = the stored
 *  trigger is stale but a fresher concrete one was found (triggerSignal required); 'stale' = no current
 *  why-now — the caller never promotes on this verdict. */
export const BenchFreshnessResultSchema = z.object({
  status: z.enum(['current', 'refreshed', 'stale']),
  triggerSignal: z.string().optional(),
  triggerSourceUrl: z.string().optional(),
  whyNow: z.string().optional(),
});

export const ScoreBreakdownSchema = z.object({
  icpFit: z.number(),
  signalStrength: z.number(),
  timing: z.number(),
  reachability: z.number(),
  strategicValue: z.number(),
});

export const QualifiedLeadSchema = z.object({
  contact: CandidateContactSchema,
  score: z.number().min(0).max(100),
  scoreBreakdown: ScoreBreakdownSchema,
  tier,
  disposition: z.enum(['pursue', 'nurture', 'discard']),
  assignedChannel: channel,
  // z.string(), NOT z.enum(HOOK_IDS): run-agent.ts validates this on RAW agent output BEFORE the produce
  // boundary canonicalizes it, so an enum here would reject a novel id and force SDK retries/timeouts that
  // log nothing. Canonicalization is guaranteed downstream in qualify.ts (canonicalizeHookId).
  assignedHookId: z.string(),
  enrichmentNeed: z.enum(['not_needed', 'needed']),
  rationale: z.string(),
  // Per-lead cadence — the AE's follow-up pace, driven by the trigger's time-sensitivity. Optional;
  // clamped at the produce boundary (qualify.ts) and absent ⇒ the engine default (config 6d/3). Numbers are
  // z.number() (not bounded here) so a slightly-off value is clamped downstream, never rejected pre-canonicalize.
  // It also carries the re-engagement timer (reEngageMonths 1–3 + a one-line rationale) — the SAME trigger-horizon
  // judgment, read at exhaustion to set the Timeout clock. Absent ⇒ the engine's tier-driven default.
  touchPlan: z
    .object({
      cadenceDays: z.number(),
      maxTouches: z.number(),
      touchAngles: z.array(z.string()).optional(),
      cadenceRationale: z.string().optional(),
      reEngageMonths: z.number().optional(),
      reEngageRationale: z.string().optional(),
    })
    .optional(),
});

export const QualifyResultSchema = z.object({
  leads: z.array(QualifiedLeadSchema),
});

export const DraftSchema = z.object({
  apolloContactId: z.string(),
  channel,
  // z.string(), NOT z.enum(HOOK_IDS) — same reason as assignedHookId above: canonicalized after submit at
  // the produce boundary (draft.ts scrubDraft), not enforced on raw agent output.
  hookId: z.string(),
  variantId: z.string(),
  isFollowup: z.boolean(),
  subject: z.string().optional(),
  body: z.string(),
  proofClaimsUsed: z.array(z.string()),
  prospectSources: z.array(z.object({ claim: z.string(), url: z.string() })).optional(),
});

export const DraftResultSchema = z.object({
  packages: z.array(z.object({ apolloContactId: z.string(), drafts: z.array(DraftSchema) })),
});

const QaFlagSchema = z.object({ draft: DraftSchema, reason: z.string(), guardrail: z.string().optional() });

export const QaResultSchema = z.object({
  passed: z.array(DraftSchema),
  flagged: z.array(QaFlagSchema),
  // Craft issues that bounce back to the Drafter ONCE — each carries the concrete reason to fix.
  revisionRequests: z.array(QaFlagSchema),
  // Plain-language account of what QA checked + found, for the ticket (operator visibility).
  summary: z.string(),
  // One entry per `sourceChecks` ref QA was given: did the fetched page support the claim?
  sourceVerdicts: z.array(z.object({ ref: z.string(), supportsClaim: z.boolean(), note: z.string().optional() })).optional(),
});

/** Drafter's revision pass — one revised draft per flagged input (the QA → Drafter revision loop). */
export const RedraftResultSchema = z.object({
  drafts: z.array(DraftSchema),
});

export const AnalystResultSchema = z.object({
  dashboardNotes: z.array(z.string()),
  strategyRecs: z.array(
    z.object({
      recommendation: z.string(),
      supportingData: z.string(),
      // A rec MAY be a falsifiable experiment proposal. Default 'strategy' (the ordinary rec).
      // Experiment recs carry the full object; adopted via the same gesture (`adopt X-…`) into the
      // carried `experiments` key, where the directive softly steers SDR/AE/Drafter allocation.
      kind: z.enum(['strategy', 'experiment']).default('strategy'),
      hypothesis: z.string().max(400).optional(),
      directive: z.string().max(400).optional(),
      targetCell: z
        .object({
          hookId: z.string().optional(),
          tier: z.string().optional(),
          channel: z.enum(['email', 'linkedin', 'x']).optional(),
        })
        .optional(),
      sampleTarget: z.number().int().positive().max(500).optional(),
    }),
  ),
  analystNote: z.string(),
  // Structured edit patterns: the Analyst clusters the `recentOperatorEdits` it saw and CITES the
  // draft_edits row ids. `class` defaults to 'strategy'
  // — fail toward the operator-gated tier; only code-VERIFIED 'mechanical' patterns (≥5 distinct
  // drafts, checked against real rows in pipeline/brief.ts) can ever auto-adopt. The Analyst's
  // arithmetic is never trusted — it proposes, code verifies.
  editPatterns: z
    .array(
      z.object({
        pattern: z.string().min(1).max(400), // the imperative rule the edits imply ("no em-dashes", "subject ≤6 words")
        class: z.enum(['mechanical', 'strategy']).default('strategy'),
        draftEditIds: z.array(z.string()).max(40),
      }),
    )
    .optional(),
});

/** The PM's bucket for a held prospect — single source of truth for the enum (shared with review.ts). */
export const pmHoldCategorySchema = z.enum(['hallucination', 'unsupported-claim', 'stale-trigger', 'other']);
export type PmHoldCategory = z.infer<typeof pmHoldCategorySchema>;

/** PM sign-off over the whole QA-passed slate — the gate before leads reach the operator.
 *  One agent call returns a verdict per prospect (far cheaper than N separate reviews). */
export const PmReviewResultSchema = z.object({
  verdicts: z.array(
    z.object({
      apolloContactId: z.string(),
      approved: z.boolean(),
      reason: z.string(),
      concerns: z.array(z.string()),
      // When approved=false, the PM's bucket for the hold — drives the board reason-label + terminal column
      // (hallucination/unsupported-claim → discarded; stale-trigger → re-source later; other → generic hold).
      holdCategory: pmHoldCategorySchema.optional(),
    }),
  ),
});

/** PM PLAN for an ad-hoc operator request (interaction-layer requests lane). The PM reads the
 *  plain-English ask and composes an ORDERED TEAM of worker steps to fulfill it — "spin up the
 *  agents needed for any request". Each step's output is threaded as context into the next. An empty
 *  `steps` list means the PM cannot action the request (treated as a clarification ask). */
export const RequestPlanSchema = z.object({
  understanding: z.string(), // the PM's restatement of the ask (or, if steps is empty, why it can't act)
  steps: z.array(
    z.object({
      // research = find external info (SDR + web/Apollo); analysis = assess what we know (Analyst);
      // draft = write a NEW message (Drafter); revise_drafts = edit EXISTING staged drafts (Drafter);
      // board_audit = read the real per-ticket board (Analyst gets a Supabase snapshot) → KEEP/DISCARD +
      // correct-column audit for an operator "clean up the boards" ask (recommend-only; no delete).
      // fetch_source = the operator referenced an EMAIL or a Google Drive/Docs/Sheets LINK to pull info from;
      // code fetches the source READ-ONLY and the Analyst extracts/summarizes it for the team.
      role: z.enum(['research', 'analysis', 'draft', 'revise_drafts', 'board_audit', 'fetch_source']),
      task: z.string(),
    }),
  ),
});

/** A worker step's deliverable for an ad-hoc request — combined into the ticket comment. */
export const RequestResultSchema = z.object({
  result: z.string().min(1), // force a non-empty deliverable (SDK retries on violation)
  sources: z.array(z.object({ label: z.string(), url: z.string() })).optional(),
});

/** Analyst output for a `fetch_source` step — the extracted summary, plus the companies the pulled
 *  source concerns so code can attach a copy to their lead cards (recommend-only routing). */
export const FetchSourceResultSchema = z.object({
  result: z.string().min(1),
  sources: z.array(z.object({ label: z.string(), url: z.string() })).optional(),
  relatedCompanies: z.array(z.string()).optional(), // company names the source is about (for lead-card routing)
});

/** Drafter output for a `revise_drafts` step — edits keyed to the ref the router assigned each draft. */
export const ReviseDraftsResultSchema = z.object({
  revisions: z.array(
    z.object({
      ref: z.string(), // the [n] ref the router showed for the draft to edit
      newSubject: z.string().optional(),
      newBody: z.string().min(1),
      // The citations for the NEW text. Omitted ⇒ the draft's stored ones carry over unchanged.
      proofClaimsUsed: z.array(z.string()).optional(),
      prospectSources: z.array(z.object({ claim: z.string(), url: z.string() })).optional(),
    }),
  ),
  summary: z.string(),
});

/** PM output for the mistake-coaching path — diagnose an operator-caught model mistake into a binding lesson
 *  for the team, plus what to do with the offending lead. `offendingAgent` = which worker erred; `rule` = the
 *  imperative lesson injected into every agent next run (the learning loop); `disposition` = revise the draft
 *  applying the rule, cancel the bad lead, or leave it (e.g. no draft to act on). */
export const CaptureLearningResultSchema = z.object({
  offendingAgent: z.enum(['SDR', 'AE', 'Drafter', 'QA', 'PM', 'unknown']),
  rootCause: z.string().min(1).max(800),
  rule: z.string().min(1).max(800), // imperative + generalizable — "never X; always Y" (bounded: it is injected into every agent)
  disposition: z.enum(['revise', 'cancel', 'none']),
  dispositionReason: z.string().max(800).optional(),
  // Scope metadata — how narrowly the lesson applies, threaded onto the coaching entry so the
  // scoped view can slice by relevance. OPTIONAL with 'all' semantics when absent: a legacy entry
  // (or an unsure PM) widens to every channel/vertical — absence must widen, never narrow.
  channel: z.enum(['email', 'linkedin', 'x', 'all']).optional(),
  vertical: z.string().max(80).optional(), // free-form ('fintech', 'b2b software', …) or 'all'
  // Lesson class, for symmetry with the Analyst's editPatterns: mechanical = formatting/tone
  // mechanics/dating hygiene/structural rules; strategy = targeting/positioning/channel/hooks.
  // Defaults to 'strategy' (the gated tier). Informational on coaching entries — coaching is
  // ALWAYS operator-initiated; only the Analyst's code-verified editPatterns ever auto-adopt.
  class: z.enum(['mechanical', 'strategy']).optional(),
});

/** The Analyst's consolidation proposal (calibration lane, Sunday cadence). CONSERVATIVE by
 *  contract: merges must strictly generalize (the generalized rule implied by EACH subsumed rule);
 *  retires only for superseded/provably-stale lessons; nothing else. Code re-validates every cited
 *  key against the live ledger before staging — the schema keeps the shape, not the judgment. */
export const ConsolidationProposalSchema = z.object({
  merges: z.array(
    z.object({
      replaces: z.array(z.string().min(1)).min(2), // `${ticket}|${category}` keys — a "merge" of one entry is a rewrite, not a merge
      rule: z.string().min(1).max(800), // the generalized rule — same bounds as a coaching rule (it becomes one)
      rootCause: z.string().max(800).optional(),
    }),
  ),
  retires: z.array(z.string().min(1)),
  rationale: z.string().min(1).max(1500),
});

// ── Apollo playbook (calibration knowledge base) ──
// One expertise entry per Apollo endpoint the team uses. The calibration agent fills these from PRACTICE
// runs; the approved+active version is injected into every agent's prompt. exampleResultShape is KEYS/
// TYPES only — never real PII.

export const PlaybookEndpointEntrySchema = z.object({
  endpoint: z.string(), // canonical tool/endpoint name, e.g. 'apollo_company_search' / 'mixed_companies/search'
  restPath: z.string().optional(), // e.g. 'POST /api/v1/mixed_companies/search'
  purpose: z.string(), // what it's for, one line
  costTier: z.enum(['free', 'credits']),
  creditCost: z.string(), // observed cost, e.g. '0' or '~1 credit/request'
  paramsThatWork: z.array(z.object({ name: z.string(), note: z.string() })),
  gotchas: z.array(z.string()), // quirks/pitfalls learned in practice
  exampleQuery: z.string(), // representative request body/params (JSON as a string)
  exampleResultShape: z.string(), // SHAPE of the response (keys/types) — NOT raw PII
  confidence: z.enum(['high', 'medium', 'low']),
  lastVerified: z.string(), // ISO date the agent exercised this endpoint
});

export const PlaybookContentSchema = z.object({
  endpoints: z.array(PlaybookEndpointEntrySchema),
  globalNotes: z.array(z.string()).optional(), // cross-endpoint lessons (rate limits, credit ledger)
});

/** The calibration agent's submit_result contract — one endpoint family's findings per agent call. */
export const CalibrationFindingsSchema = z.object({
  endpoints: z.array(PlaybookEndpointEntrySchema),
  notes: z.array(z.string()).optional(), // family-level observations
  creditsSpent: z.number().min(0), // what THIS practice run actually consumed (for the summary)
});
