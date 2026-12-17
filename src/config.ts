// Runtime configuration.
//
// Two sources feed it: environment variables (operational knobs: rollout phase, budgets, cadence,
// feature flags) and the seller profile (who to source, how to score). Every env value has a safe
// default, and the defaults pick the most conservative behavior: rollout phase A, no paid enrichment,
// no Gmail drafts.
//
// This module reads process.env and the profile folder and returns a plain object. It makes no network
// calls and starts no agents.

import {
  loadScoring,
  loadSourcing,
  profileDir,
  RUBRIC_DIMENSIONS,
  type RubricDimension,
  type ScoringProfile,
  type SourcingProfile,
} from './profile/index';

export type RolloutPhase = 'A' | 'B' | 'C';

export interface RubricWeights {
  icpFit: number;
  signalStrength: number;
  timing: number;
  reachability: number;
  strategicValue: number;
  /** Sum of the dimension weights; always 100. */
  total: number;
}

/** Inclusive [min, max] score band per tier. */
export interface TierBands {
  /** Pursue now; eligible for email. */
  A: [number, number];
  /** Pursue on LinkedIn or X. */
  B: [number, number];
  /** Nurture or hold. */
  C: [number, number];
  /** Discard. */
  D: [number, number];
}

export interface Config {
  // ── Operator identity (env only, no defaults) ──
  /** Name the drafts are written for and signed by. */
  operatorName: string;
  /** Inbox the Gmail drafts land in for review. */
  operatorReviewEmail: string;
  /** Linear team the engine creates prospect tickets in. */
  linearTeamId: string;
  /** Linear users whose comments and labels count as operator gestures (GTM_OPERATOR_LINEAR_USERS), as
   *  lowercased user ids or emails. Empty (the default) means anyone on the board counts. When it is set,
   *  the coordinator drops every other author's comment unless it carries an agent heading, and an operator
   *  label or a move to Approved counts only if the issue history shows a listed user made it
   *  (orchestrator/attribution.ts). */
  operatorLinearUsers: string[];

  // ── Seller profile ──
  /** Absolute path of the active profile folder (GTM_PROFILE_DIR). */
  profileDir: string;
  /** Segments and Apollo filters from sourcing.json. */
  sourcing: SourcingProfile;
  /** Rubric labels and scoring guidance from scoring.json, shown to the AE. */
  rubricDimensions: ScoringProfile['dimensions'];

  // ── Time and cadence ──
  /** IANA time zone, e.g. America/New_York. */
  timezone: string;
  /** HH:MM local time the morning brief must be ready by. */
  deliverBy: string;
  /** Default days between follow-up touches, clamped to [4, 14]. The next touch is due this many days
   *  after the operator's last manual send. */
  cadenceDays: number;
  /** Touches per sequence (first touch plus follow-ups), clamped to [2, 4]. */
  followupMaxTouches: number;
  /** QA-to-drafter revision rounds a failing draft gets before it is held, clamped to [1, 2]. The
   *  follow-ups job has only the per-agent time cap, so 2 is the ceiling. */
  qaReviseRounds: number;

  // ── Staged rollout ──
  /** A = dry run (no Gmail drafts, no Apollo credits); B = Gmail drafts on; C = on-demand and eager
   *  email reveals on. */
  rolloutPhase: RolloutPhase;

  // ── Execution ──
  /** Leads running the draft, QA and review chain at once. Sourcing and qualifying stay batched. */
  pipelineConcurrency: number;
  /** Per-phase wall-clock limit in minutes. A phase that exceeds it is logged as a gap so one hung
   *  agent cannot block the run. 0 disables. */
  maxPhaseMinutes: number;
  /** Whole-run wall-clock limit in minutes. The run fails (and the watchdog alerts) rather than
   *  overrunning the brief deadline. 0 disables. */
  maxRunMinutes: number;
  /** True when deployed (RENDER=true, or GTM_FORCE_PRODUCTION=true). Informational: no check reads it. */
  isProduction: boolean;

  // ── Volume ──
  /** Qualified leads kept per run: `max` is the ceiling; `min` is shown by `npm run check` only. */
  dailyQualifiedTarget: { min: number; max: number };
  /** Qualified leads kept from each sourcing segment, so no segment crowds out another. */
  perSegmentQualifiedTarget: number;
  /** Rolling 7-day email count the brief reports against. */
  emailCapPerRolling7Days: number;
  /** Daily email-draft staging cap. */
  emailDraftsPerDayMax: number;
  /** When false (the default) the two email caps are reported but not enforced at draft staging:
   *  drafts never send, so capping them only hides approved work. Set true to enforce them. */
  emailStagingCapEnabled: boolean;
  /** Ordered channel preference: email for A-tier only, then LinkedIn, then X. */
  preferredChannelOrder: string[];
  /** Email A/B variants per lead; always 2. */
  emailAbVariantsCount: number;
  /** LinkedIn message character limit, clamped to [1, 300] (300 is LinkedIn's own cap). */
  linkedinMaxChars: number;

  // ── Enrichment budget (the PM's email-reveal path) ──
  /** Apollo credits the nightly enrichment step may spend per run to reveal emails. 0 queues every
   *  reveal for the operator's approval instead. */
  nightlyEnrichmentBudgetCredits: number;
  /** Credits per revealed email. */
  enrichmentCostPerEmailCredit: number;
  /** Phase C only: reveal emails for every sourced contact with an Apollo id and a likely address, not
   *  just A-tier email leads. Spends against eagerRevealRunBudget. Off by default. */
  eagerReveal: boolean;
  /** Per-run credit ceiling for eager reveal. 0 widens the set but queues everything for approval. */
  eagerRevealRunBudget: number;

  // ── Apollo agent credit budget ──
  /** Credits one run's agents may spend on paid Apollo endpoints; always 0 in Phase A. Send and
   *  sequence endpoints are blocked outright, whatever the budget. */
  apolloRunCreditBudget: number;
  /** Calendar-month credit cap. When it is spent, paid tools refuse and agents fall back to free
   *  People Search. */
  apolloMonthlyCreditBudget: number;

  // ── Board hygiene ──
  /** Days a lead may sit in a work-in-progress column before the run-start sweep cancels it. 'PM Review'
   *  is excluded because comment gestures do not bump its timestamp. 0 = off. */
  staleWipDays: number;
  /** Days an unreviewed lead may sit in 'Ready for Review' before it is aged out. 0 = off. */
  staleReviewDays: number;
  /** Hours a staged follow-up may wait for a detected send before its card is flagged awaiting-send. 0 = off. */
  awaitingSendGraceHours: number;
  /** Days an exhausted sequence may wait for the operator's decision before the PM's recommendation is
   *  applied automatically. 0 = off (the operator always decides). */
  dispositionGraceDays: number;
  /** When an A-tier contact closes with no reply, source a new contact at the same account
   *  automatically (a new first touch for review, never a send). Other tiers recycle only on a gesture. */
  multithreadAutoFire: boolean;
  /** Stop recycling an account once this many distinct contacts there have been tried. */
  recycleMaxContactsPerAccount: number;
  /** Before sourcing a new contact for a recycle, promote a known bench contact at the account, after
   *  one fresh check that the account's trigger is still current. Off by default. */
  recycleBenchFirst: boolean;

  // ── Qualification (from scoring.json) ──
  minScoreToPursue: number;
  rubricScoreTotal: number;
  tiers: TierBands;
  rubricWeights: RubricWeights;

  // ── Suppression ──
  /** Days after a contact during which the same person is not contacted again. */
  suppressionRecentContactDays: number;

  // ── Optional modules (all off by default) ──
  /** Diff each staged draft against the email the operator actually sent, and store the edits. */
  editMiningEnabled: boolean;
  /** Give each agent only the learnings that can change its own behavior. QA and the PM always get all. */
  scopedLearningsEnabled: boolean;
  /** Let the weekly calibration pass propose merging or retiring lessons, applied only on the
   *  operator's `adopt CONS-…` gesture. */
  learningsConsolidationEnabled: boolean;
  /** Auto-adopt mechanical style rules the operator's own edits show at least five times. Strategy
   *  rules never auto-adopt. Reversible with `unadopt`. */
  autoAdoptMechanicalEnabled: boolean;
  /** Let the analyst propose experiments, adopted like any recommendation, with nightly readouts. */
  experimentsEnabled: boolean;
  /** Work the 'PM Review' column as a queue: answer operator comments, route reject reasons to
   *  coaching, and post a one-time triage note on cards left untouched. */
  pmReviewQueueEnabled: boolean;
  /** One ticket per company instead of one per lead: the highest-scoring contact is the primary and
   *  the rest are listed on its ticket as a bench. */
  accountTickets: boolean;

  // ── Drive meeting transcripts (context for the AE only, never citable) ──
  /** Read recent sales-meeting transcripts from Google Drive. Off unless GTM_DRIVE_TRANSCRIPTS_TITLE is set. */
  driveTranscriptsEnabled: boolean;
  /** A transcript matches when its Drive title contains both phrases (the second is optional). */
  driveTranscriptsTitleQuery: string;
  driveTranscriptsTitleQuery2: string;
  /** Most recent N transcripts to include. */
  driveTranscriptsMaxDocs: number;
  /** Per-document character cap. */
  driveTranscriptsMaxCharsPerDoc: number;
  /** Total character budget across all included transcripts. */
  driveTranscriptsMaxCharsTotal: number;

  // ── Morning brief ──
  /** How many top opportunities the brief highlights. */
  topOpportunities: { min: number; max: number };
}

// ── env readers ──

function str(name: string, def: string): string {
  const v = process.env[name];
  return v === undefined || v === '' ? def : v;
}

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function bool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

function phase(name: string, def: RolloutPhase): RolloutPhase {
  const v = (process.env[name] ?? '').toUpperCase();
  return v === 'A' || v === 'B' || v === 'C' ? v : def;
}

/** GTM_OPERATOR_LINEAR_USERS: comma- or whitespace-separated Linear user ids or emails, lowercased and
 *  deduplicated. Names are not accepted (see validateConfig). */
export function parseOperatorList(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

/** GTM_OPERATOR_LINEAR_USERS alone, for the webhook service, which does not load the full config. */
export function operatorLinearUsersFromEnv(): string[] {
  return parseOperatorList(str('GTM_OPERATOR_LINEAR_USERS', ''));
}

const LINEAR_USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Score bands derived from the three tier floors in scoring.json. */
export function tierBands(floors: ScoringProfile['tiers']): TierBands {
  return {
    A: [floors.A, 100],
    B: [floors.B, floors.A - 1],
    C: [floors.C, floors.B - 1],
    D: [0, floors.C - 1],
  };
}

function rubricWeights(dimensions: ScoringProfile['dimensions']): RubricWeights {
  const w = Object.fromEntries(RUBRIC_DIMENSIONS.map((k: RubricDimension) => [k, dimensions[k].weight])) as Record<RubricDimension, number>;
  return { ...w, total: 100 };
}

/**
 * Build the runtime config from env and the active profile. Throws a ProfileError when a profile
 * file is missing or invalid; `npm run check` reports the same problems without throwing.
 */
export function loadConfig(): Config {
  const sourcing = loadSourcing();
  const scoring = loadScoring();
  const perSegment = Math.max(1, num('GTM_QUALIFIED_PER_SEGMENT', sourcing.qualifiedPerSegment));
  const rolloutPhase = phase('GTM_ROLLOUT_PHASE', 'A');
  const spendsCredits = rolloutPhase !== 'A';

  return {
    operatorName: str('GTM_OPERATOR_NAME', ''),
    operatorReviewEmail: str('GTM_REVIEW_EMAIL', ''),
    linearTeamId: str('GTM_LINEAR_TEAM_ID', ''),
    operatorLinearUsers: parseOperatorList(str('GTM_OPERATOR_LINEAR_USERS', '')),

    profileDir: profileDir(),
    sourcing,
    rubricDimensions: scoring.dimensions,

    timezone: str('GTM_TIMEZONE', 'America/New_York'),
    deliverBy: str('GTM_DELIVER_BY', '09:00'),

    rolloutPhase,

    pipelineConcurrency: Math.max(1, num('GTM_PIPELINE_CONCURRENCY', 4)),
    maxPhaseMinutes: Math.max(0, num('GTM_MAX_PHASE_MINUTES', 45)),
    maxRunMinutes: Math.max(0, num('GTM_MAX_RUN_MINUTES', 180)),
    isProduction: process.env.RENDER === 'true' || process.env.GTM_FORCE_PRODUCTION === 'true',

    dailyQualifiedTarget: {
      min: num('GTM_QUALIFIED_TARGET_MIN', 20),
      // Defaults to segments × per-segment quota, so the ceiling never trims a segment's own allocation.
      max: num('GTM_QUALIFIED_TARGET_MAX', sourcing.segments.length * perSegment),
    },
    perSegmentQualifiedTarget: perSegment,
    emailCapPerRolling7Days: num('GTM_EMAIL_CAP_7D', 10),
    emailDraftsPerDayMax: num('GTM_EMAIL_DRAFTS_PER_DAY_MAX', 2),
    emailStagingCapEnabled: bool('GTM_EMAIL_STAGING_CAP_ENABLED', false),
    preferredChannelOrder: str('GTM_CHANNEL_ORDER', 'email_for_A_tier_only,linkedin,x')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    emailAbVariantsCount: num('GTM_EMAIL_AB_VARIANTS', 2),
    // 300 is LinkedIn's own cap, so a bad value can only make the check stricter, never weaker.
    linkedinMaxChars: Math.min(300, Math.max(1, num('GTM_LINKEDIN_MAX_CHARS', 300))),
    cadenceDays: Math.min(14, Math.max(4, num('GTM_CADENCE_DAYS', 6))),
    followupMaxTouches: Math.min(4, Math.max(2, num('GTM_FOLLOWUP_MAX_TOUCHES', 3))),
    // Truncated before clamping so the "after N revision(s)" hold text is always a whole number.
    qaReviseRounds: Math.min(2, Math.max(1, Math.trunc(num('GTM_QA_REVISE_ROUNDS', 1)))),

    // Phase A is the dry run: it spends no Apollo credits whatever the budgets say, so agents use the
    // free People Search only and every email reveal is queued.
    nightlyEnrichmentBudgetCredits: spendsCredits ? num('GTM_ENRICHMENT_BUDGET_CREDITS', 0) : 0,
    // At least 1: a reveal is never budgeted as free, so a mistyped 0 or negative cannot lift the cap.
    enrichmentCostPerEmailCredit: Math.max(1, num('GTM_ENRICHMENT_COST_PER_EMAIL', 1)),
    eagerReveal: bool('GTM_EAGER_REVEAL', false),
    eagerRevealRunBudget: Math.max(0, num('GTM_EAGER_REVEAL_RUN_BUDGET', 60)),

    apolloRunCreditBudget: spendsCredits ? Math.max(0, num('GTM_APOLLO_RUN_CREDIT_BUDGET', 200)) : 0,
    apolloMonthlyCreditBudget: Math.max(0, num('GTM_APOLLO_MONTHLY_CREDIT_BUDGET', 2500)),

    staleWipDays: Math.max(0, num('GTM_STALE_WIP_DAYS', 2)),
    staleReviewDays: Math.max(0, num('GTM_STALE_REVIEW_DAYS', 7)),
    awaitingSendGraceHours: Math.max(0, num('GTM_AWAITING_SEND_GRACE_HOURS', 48)),
    dispositionGraceDays: Math.max(0, num('GTM_DISPOSITION_GRACE_DAYS', 7)),
    multithreadAutoFire: bool('GTM_MULTITHREAD_AUTOFIRE', true),
    recycleMaxContactsPerAccount: Math.max(1, num('GTM_RECYCLE_MAX_CONTACTS', 3)),
    recycleBenchFirst: bool('GTM_RECYCLE_BENCH_FIRST', false),

    minScoreToPursue: scoring.minScoreToPursue ?? scoring.tiers.B,
    rubricScoreTotal: 100,
    tiers: tierBands(scoring.tiers),
    rubricWeights: rubricWeights(scoring.dimensions),

    suppressionRecentContactDays: num('GTM_SUPPRESSION_DAYS', 30),

    editMiningEnabled: bool('GTM_EDIT_MINING', false),
    scopedLearningsEnabled: bool('GTM_SCOPED_LEARNINGS', false),
    learningsConsolidationEnabled: bool('GTM_LEARNINGS_CONSOLIDATION', false),
    autoAdoptMechanicalEnabled: bool('GTM_AUTO_ADOPT_MECHANICAL', false),
    experimentsEnabled: bool('GTM_EXPERIMENTS', false),
    pmReviewQueueEnabled: bool('GTM_PM_REVIEW_QUEUE', false),
    accountTickets: bool('GTM_ACCOUNT_TICKETS', false),

    driveTranscriptsEnabled: bool('GTM_DRIVE_TRANSCRIPTS_ENABLED', false) && str('GTM_DRIVE_TRANSCRIPTS_TITLE', '') !== '',
    driveTranscriptsTitleQuery: str('GTM_DRIVE_TRANSCRIPTS_TITLE', ''),
    driveTranscriptsTitleQuery2: str('GTM_DRIVE_TRANSCRIPTS_TITLE2', ''),
    driveTranscriptsMaxDocs: Math.max(1, num('GTM_DRIVE_TRANSCRIPTS_MAX_DOCS', 3)),
    driveTranscriptsMaxCharsPerDoc: Math.max(500, num('GTM_DRIVE_TRANSCRIPTS_MAX_CHARS_PER_DOC', 8000)),
    driveTranscriptsMaxCharsTotal: Math.max(1000, num('GTM_DRIVE_TRANSCRIPTS_MAX_CHARS_TOTAL', 20000)),

    topOpportunities: { min: 3, max: 5 },
  };
}

/** Check the invariants the pipeline relies on. Returns one message per problem; empty means healthy. */
export function validateConfig(c: Config): string[] {
  const problems: string[] = [];
  const w = c.rubricWeights;
  if (w.icpFit + w.signalStrength + w.timing + w.reachability + w.strategicValue !== w.total) {
    problems.push('rubric dimension weights do not sum to total');
  }
  if (c.minScoreToPursue < c.tiers.C[0]) {
    problems.push('minScoreToPursue is below the C-tier floor; discard-tier leads would be pursued');
  }

  // Bands must be ordered, non-overlapping and within 0..100, or a score lands in the wrong tier.
  const bands: Array<[string, [number, number]]> = [
    ['A', c.tiers.A],
    ['B', c.tiers.B],
    ['C', c.tiers.C],
    ['D', c.tiers.D],
  ];
  for (const [name, [min, max]] of bands) {
    if (min > max) problems.push(`tier ${name} band is inverted (${min} > ${max})`);
    if (min < 0 || max > 100) problems.push(`tier ${name} band [${min}, ${max}] is outside 0..100`);
  }
  if (!(c.tiers.A[0] > c.tiers.B[1] && c.tiers.B[0] > c.tiers.C[1] && c.tiers.C[0] > c.tiers.D[1])) {
    problems.push('tier bands must strictly descend without overlap (A.min > B.max > … > D.max)');
  }

  // Variant pairing and selection assume exactly two email variants.
  if (c.emailAbVariantsCount !== 2) {
    problems.push(`emailAbVariantsCount must be 2 (got ${c.emailAbVariantsCount})`);
  }

  const CHANNEL_TOKENS = new Set(['email', 'email_for_A_tier_only', 'linkedin', 'x']);
  if (c.preferredChannelOrder.length === 0) {
    problems.push('preferredChannelOrder is empty (GTM_CHANNEL_ORDER)');
  }
  for (const tok of c.preferredChannelOrder) {
    if (!CHANNEL_TOKENS.has(tok)) {
      problems.push(`preferredChannelOrder has unknown token "${tok}" (expected: ${[...CHANNEL_TOKENS].join(', ')})`);
    }
  }

  if (c.emailCapPerRolling7Days < 0) problems.push('email cap must be >= 0');
  if (c.nightlyEnrichmentBudgetCredits < 0) problems.push('enrichment budget must be >= 0');
  if (c.apolloRunCreditBudget < 0) problems.push('apollo run credit budget must be >= 0');
  if (c.apolloMonthlyCreditBudget < 0) problems.push('apollo monthly credit budget must be >= 0');
  if (c.apolloRunCreditBudget > c.apolloMonthlyCreditBudget) {
    problems.push('apollo per-run credit budget should not exceed the monthly cap');
  }
  // An entry that is neither a user id nor an email matches nobody, which would silently turn off every
  // comment gesture. A display name is refused on purpose: any Linear user can change their own name.
  for (const entry of c.operatorLinearUsers) {
    if (!LINEAR_USER_ID.test(entry) && !EMAIL.test(entry)) {
      problems.push(`GTM_OPERATOR_LINEAR_USERS entry "${entry}" is not a Linear user id or an email (names are not accepted)`);
    }
  }
  if (c.rolloutPhase !== 'A' && c.operatorReviewEmail === '') {
    problems.push(`GTM_REVIEW_EMAIL must be set for rollout phase ${c.rolloutPhase} (Gmail drafts are on)`);
  }
  return problems;
}
