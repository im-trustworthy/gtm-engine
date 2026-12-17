// The inter-phase data model — the typed spine threaded phase → phase by the PM orchestrator.
//
// Sourcing data from Apollo People Search carries the Apollo id + a has_email flag but NEVER the
// email address (enrichment reveals it, and enrichment is gated). So CandidateContact has no work_email.
//
// SAFETY: pure types. No I/O.

import type { Config, RolloutPhase } from '../config';
import type { CreditAccountant } from '../agents/credit-accountant';
import type { TokenAccountant } from '../agents/token-accountant';

export type Channel = 'email' | 'linkedin' | 'x';
export type Tier = 'A' | 'B' | 'C' | 'D';
export type Disposition = 'pursue' | 'nurture' | 'discard';
export type SignalSource = 'intake' | 'apollo' | 'web';
/** 'request' is the requests lane re-checking an edited draft with QA; it opens no run record. */
export type TriggerSource = 'cron' | 'linear_run_now' | 'endpoint' | 'campaign' | 'request';

/** A gap/error noted during a phase; the run degrades gracefully instead of aborting. */
export interface GapEntry {
  phase: string;
  message: string;
  atIso: string;
}

/** Curated learnings doc loaded at intake; sliced per agent by the PM. */
export interface LearningsDoc {
  version: number;
  content: {
    icpNotes?: string;
    verticalNotes?: string;
    hookPerformance?: Record<string, string>;
    voiceNotes?: string;
    conversionByTier?: Record<string, string>;
    [k: string]: unknown;
  };
  summary?: string;
}

/** Per-agent slice of the learnings doc (the PM hands each agent only what it needs). */
export interface LearningsSlice {
  notes: string[];
}

/** Active Apollo playbook (calibration knowledge base) loaded at intake, injected into every agent. */
export interface PlaybookDoc {
  version: number;
  content: { endpoints?: unknown[]; globalNotes?: string[]; [k: string]: unknown };
  summary?: string;
}

/** Per-hook reply/positive performance over a window (from ab_log; outcome learning). Rates key on the
 *  SENT denominator (migration 0022): a draft the operator never sent no longer drags a hook's rate down like a
 *  sent-but-ignored one. replyRate/positiveRate are null until at least one row on the group was sent (so a
 *  never-sent hook reads "—", not "0%"); the *Staged variants keep the legacy staged-denominator directional view. */
export interface HookPerformanceRow {
  hookId: string;
  variantId: string | null;
  channel: string;
  totalStaged: number;
  totalSent: number;
  replyCount: number; // replies among SENT rows (numerator ⊆ sent, so a rate can't exceed 100%)
  positiveCount: number; // positive|meeting among SENT rows
  replyRate: number | null; // % of SENT that got any reply; null until something on this group was sent
  positiveRate: number | null; // % of SENT that were positive|meeting; null until something sent
  replyRateStaged: number | null; // legacy staged-denominator view (directional; drags on never-sent drafts)
  positiveRateStaged: number | null;
}

/** Per-tier reply/positive performance over a window (from ab_log → contacts; outcome learning). Same
 *  sent-denominator treatment as HookPerformanceRow. */
export interface TierConversionRow {
  tier: string;
  totalStaged: number;
  totalSent: number;
  replyCount: number;
  positiveCount: number;
  replyRate: number | null;
  positiveRate: number | null;
  replyRateStaged: number | null;
  positiveRateStaged: number | null;
}

/** One exhaustion/close outcome for the run's learnings ledger. The signal is WHAT FAILED, so the
 *  AE/SDR/Drafter stop repeating it: the hook/angle/timing FAILURE ledger the positive-only hookPerformance/
 *  conversionByTier rates structurally miss (what earned ZERO replies). Accumulated on the RunContext during the
 *  run and folded into the brief's single appendActiveLearning (nightly-only — see pipeline/brief.ts). */
export interface ExhaustionLedgerEntry {
  /** which terminal branch produced it: a close (no fit / re-engage cap), a timeout-close (no fresh trigger on
   *  re-qualify), or a recycle (a new seat sourced at the account). */
  branch: 'close' | 'timeout_close' | 'recycle';
  /** machine outcome, e.g. 'no_response_cap_reached', 'no_fresh_trigger', 'no_response_untiered_closed',
   *  'recycle_spawned', 'recycle_no_contact', 'recycle_account_capped'. */
  outcome: string;
  account: string | null;
  accountTier: string | null;
  /** CLOSE/timeout_close: the seat that earned zero replies (contact title). recycle: the NEW seat tried. */
  contactRole?: string | null;
  /** the hooks/angles already spent on this contact — the angle-failure signal. */
  angle?: string[];
  /** the (stale) trigger the spent sequence rode — what didn't convert / didn't regenerate a why-now. */
  triggerType?: string | null;
}

/** One operator pre-send edit event (staged vs sent, both sides pre-truncated ≤1200 chars at the
 *  read), loaded at intake for the ANALYST's brief input only (not the working agents, whose inputs stay
 *  lean). `id` rides along so the Analyst's schema-bound editPatterns citations have row ids to cite. */
export interface DraftEditEvent {
  id: string;
  draftId: string;
  stagedSubject: string | null;
  sentSubject: string | null;
  stagedBody: string;
  sentBody: string;
  createdAt: string;
}

/** The immutable run spine constructed at start and threaded through every phase. */
export interface RunContext {
  runId: string;
  idempotencyKey: string;
  config: Config;
  phaseFlag: RolloutPhase;
  triggerSource: TriggerSource;
  nowIso: string;
  learnings: LearningsDoc | null;
  /** Active Apollo playbook (calibration expertise) injected into every agent; null until v1 approved. */
  apolloPlaybook: PlaybookDoc | null;
  /** Most-recent weekly sales-meeting notes from Drive (matched by title) — joined + capped, loaded once at
   *  intake (best-effort; null when disabled / none found / Drive error). Week-over-week CONTEXT for the AE
   *  only — NEVER citable (drafts cite only the company doc's proof points). */
  meetingTranscripts: string | null;
  /** Recent runs' working memory (accountsTouched / hooksTried), so phases can avoid repeats + reuse. */
  recentMemory: RunMemoryEntry[];
  /** Ranked hook + per-tier reply outcomes (outcome learning) — real once Gmail flips ab_log. */
  hookPerformance: HookPerformanceRow[];
  conversionByTier: TierConversionRow[];
  /** Run-scoped Apollo credit budget enforcer (per-run + monthly ceiling), shared by all agents. */
  creditAccountant: CreditAccountant;
  /** Run-scoped Claude token meter (observability). Agents report usage via run-agent's onUsage;
   *  persisted to run_metrics at end of run for the control-room dashboard. Measures only — no enforcement. */
  tokens: TokenAccountant;
  /** Computed ONCE at intake (cap − rolling-7d count); the single source of truth for the cap. */
  emailBudgetRemaining: number;
  /** Mutable run log; phases push gaps here and the run continues. */
  runLog: GapEntry[];
  /** Mutable exhaustion-learning ledger; close/timeout-close/recycle branches push, the brief folds it
   *  into its single learnings append (nightly-only). Empty on a reconcile-only run (no brief append). */
  exhaustionLedger: ExhaustionLedgerEntry[];
  /** Mutable telemetry: count of drafts that FAILED first QA and PASSED after a revision round this run
   *  (rescued-by-revision). The revision loops in reviseOnce (nightly) and qaWithRevision (follow-ups) increment
   *  it; the nightly Morning Brief surfaces it. Nothing reads it on the follow-ups cron (no brief there). */
  qaRescuedCount: number;
  /** Recent operator pre-send edits (real edits only, 14d/cap 20), loaded at intake when
   *  GTM_EDIT_MINING is on; empty otherwise. Analyst brief input ONLY. */
  recentDraftEdits: DraftEditEvent[];
}

// ── Intake ──
export interface IntakeTicketRef {
  id: string;
  title: string;
  body: string;
}
/** A prior run's working memory, loaded at intake so the SDR converges across runs. */
export interface RunMemoryEntry {
  accountsTouched: Array<Record<string, unknown>>;
  hooksTried: Array<Record<string, unknown>>;
  inFlight: Array<Record<string, unknown>>;
  summary: string | null;
  createdAt: string;
}
export interface IntakeResult {
  learnings: LearningsDoc | null;
  apolloPlaybook: PlaybookDoc | null;
  /** Drive sales-meeting notes loaded at intake; null when disabled / none / Drive error. */
  meetingTranscripts: string | null;
  hookPerformance: HookPerformanceRow[];
  conversionByTier: TierConversionRow[];
  emailBudgetRemaining: number;
  signalReport: string | null;
  intakeTickets: IntakeTicketRef[];
  sendsDetected: number;
  repliesDetected: number;
  /** Drafts flipped approved_to_send → sent by send reconciliation this run (0 in Phase A). */
  sendsReconciled: number;
  /** Recent run_memory rows; empty if none / load failed. */
  recentMemory: RunMemoryEntry[];
  /** Recent operator pre-send edits for the Analyst (empty when GTM_EDIT_MINING is off). */
  recentDraftEdits: DraftEditEvent[];
  gaps: GapEntry[];
}

// ── Source ──
export interface TriggerSignal {
  kind: string; // e.g. 'job_posting' | 'funding' | 'campaign_launch' | 'leadership_change'
  detail: string;
  source: SignalSource;
}
export interface CandidateAccount {
  /** Local key used to map contacts → accounts within a run (not an Apollo id). */
  ref: string;
  apolloAccountId?: string;
  companyName: string;
  domain?: string;
  vertical?: string;
  triggerSignal: string;
  /** URL the SDR verified the trigger against (required by sourcing discipline). */
  triggerSourceUrl?: string;
  signalSource: SignalSource;
  icpFitRationale: string;
  /** Headcount when Apollo/org data shows it — lets a profile segment's sizeFloor (sourcing.json) clamp
   *  on a KNOWN number at qualify (see qualify.ts's clampDeprioritizedSegment). Unknown headcount ⇒ no
   *  code clamp (prompt-layer only). */
  employeeCount?: number;
}
export interface CandidateContact {
  apolloContactId: string;
  accountRef: string;
  companyName: string;
  firstName: string;
  maskedLastName: string;
  title: string;
  seniority?: string;
  linkedinUrl?: string;
  /** From Apollo People Search — a reachable email EXISTS, but is not revealed pre-enrichment. */
  hasEmail: boolean;
  triggerSignal: string;
  /** URL the SDR verified the trigger against. Every trigger must be sourced (no unverified claims). */
  triggerSourceUrl?: string;
  signalSource: SignalSource;
  icpFitRationale: string;
  /** Notable NEW things the SDR mined that are relevant to THIS lead (rides on the ticket + brief). */
  insights?: string[];
  /** Verified evidence the Drafter may cite — every fact about the prospect must trace to one of these. */
  sources?: Array<{ label: string; url: string }>;
  /** One line tying the trigger to Timing — the SDR's why-now. */
  whyNow?: string;
  /** The SDR's source-quality confidence read on the trigger. */
  triggerConfidence?: 'high' | 'medium' | 'low';
  /** The SDR's suggested hook angle (advisory — the AE confirms or overrides with a canonical id). */
  suggestedHookId?: string;
  /** Which profile segment sourced this contact (a segment key from sourcing.json, e.g. 'b2b_software') —
   *  set by the orchestrator at merge time, used for per-segment qualified quotas. The SDR agent never
   *  returns it. */
  segmentKey?: string;
}

/** A themed group of the SDR's noteworthy discoveries, for the daily report's digest. */
export interface KeyInsightBucket {
  bucket: string; // e.g. "Funding & Launches", "Competitor Moves", "Hiring Signals", "Event Timing"
  items: string[];
}

export interface CandidatePool {
  accounts: CandidateAccount[];
  contacts: CandidateContact[];
  /** Run-level key insights the SDR surfaced, bucketed for the Morning Brief (not approval-gated). */
  keyInsights: KeyInsightBucket[];
}

// ── Qualify ──
export interface ScoreBreakdown {
  icpFit: number;
  signalStrength: number;
  timing: number;
  reachability: number;
  strategicValue: number;
}
export type EnrichmentNeed = 'not_needed' | 'needed';
export interface QualifiedLead {
  contact: CandidateContact;
  score: number; // 0..100
  scoreBreakdown: ScoreBreakdown;
  tier: Tier;
  disposition: Disposition;
  assignedChannel: Channel;
  assignedHookId: string;
  enrichmentNeed: EnrichmentNeed;
  rationale: string;
  /** Linear ticket opened at qualify, advanced through the lifecycle live. Set by the
   *  orchestrator after qualify; the qualify agent never returns it. */
  ticketId?: string;
  /** Supabase contacts.id, set by openTickets when the contact is mirrored — anchors the draft
   *  FK + held-status writes without a re-lookup. The qualify agent never returns it. */
  contactUuid?: string;
  /** Per-contact fresh-hook exclusion — the canonical hook_ids THIS prospect has already received,
   *  so a follow-up picks a NEW angle. Set by the follow-up scheduler (draftFollowup) from the
   *  contact's campaign_state.hooks_used / ab_log; empty/undefined for a net-new Touch-1. */
  hooksUsedForContact?: string[];
  /** The already-SENT touches in this campaign's thread (subject/body/hook/touch), hydrated by the follow-up
   *  scheduler so the Drafter never repeats prior-touch language and QA can see the real conversation to
   *  catch relationship/thread fabrication. Empty/undefined for a net-new Touch-1. */
  priorTouches?: PriorTouch[];
  /** Per-lead cadence — the AE's follow-up pace for THIS lead, driven by the trigger's time-sensitivity.
   *  Clamped at the produce boundary (cadenceDays 4-14, maxTouches 2-4); absent ⇒ the engine default (config
   *  6d/3). Persisted on the contact at stage time, copied onto campaign_state at ignition, read by the scheduler.
   *  Also carries reEngageMonths (1–3, the exhaustion Timeout window) + its rationale — the same trigger-horizon call. */
  touchPlan?: { cadenceDays: number; maxTouches: number; touchAngles?: string[]; cadenceRationale?: string; reEngageMonths?: number; reEngageRationale?: string };
  /** One ticket per company (GTM_ACCOUNT_TICKETS) — true for a SECONDARY at an
   *  account-identity group: no ticket, no draft chain. Set by openTickets (never by the qualify agent) when
   *  a lead loses the per-company primary slot, or the company already has a live ticket from a prior run.
   *  pipeline.ts filters these out before the per-lead Draft→QA→Review→Stage chain but still runs enrich on
   *  the full leads list (enrich is tier/need-gated, so a benched lead passes through inert). Absent/false ⇒
   *  a normal ticketed lead (flag off, or flag on and this lead IS the primary). */
  benched?: boolean;
  /** One-ticket-per-company reveal visibility — set by openTicketsByAccount
   *  ONLY on a benched lead: the ticket its reveal (if any) should be posted/surfaced on — its identity-group
   *  primary's ticket, or the existing ticket in the cross-run attach branch. postRevealsToTickets reads this
   *  to route a bench contact's email reveal onto the right card. Absent on a non-benched lead (its own
   *  `ticketId` is the target) and absent entirely when GTM_ACCOUNT_TICKETS is off (per-contact mode never
   *  benches, so nothing needs routing). */
  primaryTicketId?: string;
}

/** One already-SENT touch in a campaign thread — the subject/body/hook/touch the
 *  follow-up Drafter must NOT repeat and QA must be able to see (to catch conversation-level fabrication).
 *  Hydrated from the persisted `drafts` rows by the follow-up scheduler. */
export interface PriorTouch {
  touchNumber: number;
  channel: string;
  hookId: string | null;
  subject: string | null;
  body: string;
}

// ── Enrich (gated) ──
export interface EnrichResult {
  /** fullName rides along from the SAME people/match call that revealed the email (integrations/apollo's
   *  enrichEmail) — null when Apollo matched an address but returned no name. Lets a caller (stage.ts,
   *  ticket-lifecycle.ts's postRevealsToTickets) thread the REAL name through without a second lookup. */
  enriched: Array<{ apolloContactId: string; email: string; fullName: string | null; creditsSpent: number }>;
  queuedForApproval: Array<{ apolloContactId: string; creditsRequested: number }>;
  creditsSpentTotal: number;
}

// ── Draft ──
export interface Draft {
  apolloContactId: string;
  channel: Channel;
  hookId: string;
  variantId: string;
  isFollowup: boolean;
  /** Touch ordinal (1 = Touch-1). The persisted draft identity (drafts_identity_uidx, 0013) keys on this so
   *  Touch-2/3 are distinct rows. Omitted ⇒ inferred from isFollowup (false→1, true→2, matching the 0013
   *  backfill); the follow-up scheduler passes an explicit N (Touch-3 ⇒ 3). */
  touchNumber?: number;
  subject?: string; // email only
  body: string;
  proofClaimsUsed: string[]; // seller claims, each traceable to a proof point in the profile's company doc
  /** The Drafter's own verification for every SPECIFIC prospect fact asserted: {claim, url}. QA
   *  accepts a specific prospect claim if it's backed here OR in the lead's SDR sources. */
  prospectSources?: Array<{ claim: string; url: string }>;
}
/** The part of a lead QA reads: the prospect evidence the SDR gathered and, for a follow-up, the thread so
 *  far. A QualifiedLead satisfies it; the requests lane builds one from stored rows. */
export interface QaLead {
  contact: Pick<CandidateContact, 'apolloContactId' | 'companyName' | 'triggerSignal' | 'triggerSourceUrl' | 'sources'>;
  priorTouches?: PriorTouch[];
}
export interface DraftPackage {
  apolloContactId: string;
  drafts: Draft[]; // email → 2 A/B variants; social → 1
}

// ── QA ──
export interface QaFlag {
  draft: Draft;
  reason: string;
  guardrail?: string;
}
export interface QaResult {
  passed: Draft[];
  flagged: QaFlag[];
  /** Craft issues bounced back to the Drafter ONCE — each carries the QA reason to fix. */
  revisionRequests: QaFlag[];
  /** Plain-language account of what QA checked + found for this prospect — posted on the ticket. */
  summary: string;
  /** QA's report on each `sourceChecks` entry it was given: a prospectSources URL the SDR did not supply,
   *  which QA fetched to see whether it supports the claim. Code enforces the outcome. */
  sourceVerdicts?: Array<{ ref: string; supportsClaim: boolean; note?: string }>;
}

// ── PM Review (sign-off gate) ──
export interface ReviewedLead {
  lead: QualifiedLead;
  drafts: Draft[];
  /** Linear ticket id for this prospect (null if Linear not configured). */
  ticketId: string | null;
  approved: boolean;
  pmReason: string;
  pmConcerns: string[];
}

// ── Stage ──
export interface StagedEmail {
  apolloContactId: string;
  subject: string;
  variantId: string;
  /** Phase A: never set (no Gmail draft created). */
  gmailDraftId?: string;
  staged: boolean;
  wouldStage: boolean; // dry-run visibility
}
export interface SocialMessage {
  apolloContactId: string;
  channel: 'linkedin' | 'x';
  hookId: string;
  body: string;
}
/** The outcome cell an experiment targets. No `vertical`: it exists on no aggregate and no ab_log
 *  column. */
export interface ExperimentCell {
  hookId?: string;
  tier?: string;
  channel?: Channel;
}

/** One experiment riding the carried `experiments` learnings key. Adopted via `adopt X-…`
 *  (requests lane); concluded via `unadopt X-…` (early stop OR on the Analyst's conclude read). */
export interface ExperimentEntry {
  id: string; // 'X-' + the strategy-id hash over the hypothesis
  hypothesis: string;
  directive: string; // the soft steering line SDR/AE/Drafter read ("prefer X cells among comparable candidates")
  targetCell: ExperimentCell;
  sampleTarget: number; // sent-denominator sample the readout needs before it's more than directional
  status: 'active' | 'concluded';
  adoptedAt: string;
  ticket: string | null;
  concludedAt?: string;
  readout?: string;
}

export interface StrategyRec {
  /** Deterministic id stamped CODE-SIDE in pipeline/brief.ts (never by the agent itself; see
   *  pipeline/strategy-id.ts), e.g. `R-ab12cd`. Lets the operator's `adopt R-ab12cd` gesture
   *  (orchestrator/requests.ts) reference one specific recommendation, and survives the Analyst
   *  re-deriving "the same" recommendation on a later night (the id is a hash of the text, not a
   *  counter). Absent only on the raw Analyst SDK output (AnalystResultSchema) before brief() stamps it.
   *  An `X-` id when kind='experiment' (hashed over the hypothesis). */
  id: string;
  recommendation: string;
  supportingData: string;
  /** 'experiment' recs adopt into `experiments` (not adoptedStrategy) and render distinctly. */
  kind?: 'strategy' | 'experiment';
  hypothesis?: string;
  directive?: string;
  targetCell?: ExperimentCell;
  sampleTarget?: number;
}
export interface DashboardSnapshot {
  qualifiedByTier: Record<Tier, number>;
  byChannel: Record<Channel, number>;
  notes: string[];
}
export interface StageResult {
  emailDrafts: StagedEmail[];
  sendQueue: SocialMessage[];
  apolloUpserts: number;
  supabaseUpserts: number;
  sheetRefreshed: boolean;
  dashboard: DashboardSnapshot;
  strategyRecs: StrategyRec[];
  gaps: GapEntry[];
}

// ── Brief ──
export interface BriefOpportunity {
  company: string;
  contact: string;
  trigger: string;
  hookId: string;
  channel: Channel;
  whyNow: string;
  insights: string[];
}
export interface MorningBrief {
  dateIso: string;
  runSummary: {
    qualifiedByTier: Record<Tier, number>;
    emailDraftsStaged: number;
    linkedinStaged: number;
    xStaged: number;
    creditsSpent: number;
    /** Drafts that failed first QA but passed after a revision round this run. */
    qaRescuedByRevision: number;
    /** Eager email reveal (GTM_EAGER_REVEAL) outcome THIS run; null unless eager
     *  mode actually ran (Phase C + the flag on) — non-eager runs render nothing. */
    eagerReveal: { emails: number; credits: number } | null;
    gaps: string[];
  };
  topOpportunities: BriefOpportunity[];
  keyInsights: KeyInsightBucket[];
  queuedByChannel: { channel: Channel; count: number; location: string }[];
  needsSignOff: {
    emailSendsToApprove: string[];
    enrichmentToApprove: Array<{ apolloContactId: string; credits: number }>;
    strategyChanges: StrategyRec[];
    /** Live sequences whose owed follow-up was staged but not sent past the grace window. */
    followupsAwaitingSend: number;
    /** Exhausted sequences (final touch sent, cadence elapsed, no reply) now awaiting a fork decision. */
    sequencesAwaitingDisposition: number;
    /** STOCK (DB-wide, not per-run) of A-tier email-channel contacts stuck on `approve_to_enrich` with no
     *  work_email — un-emailable until a reveal. Surfaced so the backlog can't accumulate silently. */
    awaitingEmailReveal: number;
    /** Mechanical rules auto-adopted THIS run (code-verified ≥5 distinct operator-edited drafts).
     *  Rendered so an auto-promotion is never silent; `unadopt <id>` reverses it and vetoes re-adoption. */
    autoAdoptedMechanical: Array<{ id: string; rule: string; distinctDrafts: number }>;
    /** GTM_PM_REVIEW_QUEUE — cards currently sitting in 'PM Review' (flag off ⇒ always 0, no read). */
    pmReviewQueueCount: number;
    /** Of those, how many carry an unanswered operator comment (the ones the queue will act on next pass). */
    pmReviewQueueUnanswered: number;
  };
  analystNote: string;
  markdown: string;
}
