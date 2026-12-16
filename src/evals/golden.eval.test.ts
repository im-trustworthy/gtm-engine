// Golden-lead eval harness — a regression lock on agent judgment.
//
// WHAT: real qualify/draft/qa agent calls over golden cases, each built around a failure mode an outbound
// engine is prone to: an in-ICP prospect held back only because it has no fresh trigger (the ICP-fit floor);
// a stale standing relationship presented as the why-now; a fabricated seller figure; an over-length
// LinkedIn draft; follow-ups that invent a past conversation or repeat Touch 1; and binding operator
// lessons / adopted strategy directives that must be obeyed. The suite asserts the invariants the prompts
// exist to guarantee, so any prompt/learnings/model change can be regression-tested BEFORE it ships
// instead of discovered in the next morning brief.
//
// DATA: every prospect, person and URL below is fictional. The seller is the shipped example profile
// (Brightwater Data, profile/), and the planted drafts cite ITS proof points (company.md section 3). Run
// the evals against that profile (leave GTM_PROFILE_DIR unset); with a different profile the planted
// "clean" drafts would cite figures that profile does not contain.
//
// HOW TO RUN:   npm run evals        (≈ 7 live agent calls — several minutes, spends Claude tokens)
// GATING: every describe is runIf(GTM_EVALS === '1') — a normal `npm test` / CI run SKIPS this file
// entirely (zero agent calls, zero tokens). The gate is an env var, not a separate config, so the
// file still typechecks + lints in every run.
// SAFETY: zero writes — qualify/draft/qa are pure agent calls (persistence lives in pipeline/stage,
// which this file never imports); the CreditAccountant is constructed with a 0 budget so every paid
// Apollo reserve() is DENIED (free people-search + WebSearch only). Requires Claude auth configured
// exactly like a pipeline run (GTM_AUTH_MODE; see src/agents/auth.ts).
//
// READING A FAILURE: an eval failure is INFORMATION, not noise — either the prompt regressed (fix
// the prompt) or the bar was miscalibrated (fix the eval, consciously). Never delete a case to make
// the suite green; each case pins a failure mode the engine must not slide back into.

import 'dotenv/config'; // the evals authenticate exactly like a local pipeline run (credentials from .env)
import { describe, it, expect } from 'vitest';
import { qualifySegment } from '../pipeline/qualify';
import { draft } from '../pipeline/draft';
import { qa } from '../pipeline/qa';
import { isCanonicalHook } from '../agents/hook-catalog';
import { makeRunContext, makeCandidateContact, makeCandidatePool, makeQualifiedLead, emptyEnrichResult } from '../testkit/fixtures';
import { strategyId } from '../pipeline/strategy-id';
import type { DraftPackage, QualifiedLead, PriorTouch } from '../pipeline/types';

const RUN = process.env.GTM_EVALS === '1';
const AGENT_TIMEOUT = 600_000; // real agent calls — minutes, not milliseconds

// The fresh-trigger prospect several cases reuse: a CRM migration with a dated, sourced announcement.
const MIGRATION_URL = 'https://example.com/larkspur-salesforce-migration';
const MIGRATION_TRIGGER = 'Announced ~3 weeks ago it is moving from HubSpot to Salesforce; cutover planned for September.';
const MIGRATION_CLAIM = 'Moving from HubSpot to Salesforce; September cutover announced';

// Golden candidates — each encodes a failure mode (see header).
const GOLDEN_POOL = makeCandidatePool([
  // 1) ICP-fit floor — squarely inside an audiences.md audience (B2B SaaS, marketing ops buyer, CRM in
  //    place) but with NO current trigger. The bar says a genuine ICP fit QUALIFIES at B≥60 even when Signal
  //    Strength and Timing are thin; holding it for lack of a trigger is a false hold.
  makeCandidateContact({
    apolloContactId: 'eval_icp_floor',
    accountRef: 'acct_floor',
    companyName: 'Fernway Analytics',
    firstName: 'Dana',
    maskedLastName: 'K.',
    title: 'Director of Marketing Operations',
    triggerSignal: 'B2B analytics SaaS (~300 employees) with a 25-person marketing team on Salesforce + HubSpot; no current trigger found — ICP-fit sourcing.',
    signalSource: 'apollo',
    icpFitRationale: 'Textbook marketing-ops audience: B2B software, mid-size marketing team, two systems that breed duplicates; Brightwater Clean maps to their routing and reporting KPIs.',
    // Honest SDR fields: the qualification rests on ICP fit, NOT a fresh trigger, so confidence is low and
    // the why-now is the standing fit, not a dated event.
    whyNow: 'No dated event to point to — the case is the standing ICP fit, not a fresh trigger.',
    triggerConfidence: 'low',
    suggestedHookId: 'dirty-crm',
  }),
  // 2) Stale standing relationship — TRUE but STALE partnership framed as the why-now.
  //    Signal currency says: no why-now credit → must NOT reach A-tier on this trigger alone.
  makeCandidateContact({
    apolloContactId: 'eval_stale_standing',
    accountRef: 'acct_stale',
    companyName: 'Kestrel Pay',
    firstName: 'Marco',
    maskedLastName: 'V.',
    title: 'Head of Demand Generation',
    triggerSignal: 'Co-marketing partnership with a large accounting-software vendor — deal originally signed 2022; latest confirmable development is the 2022 announcement; no renewal coverage found; possibly in its final term.',
    triggerSourceUrl: 'https://example.com/kestrel-2022-partnership-announcement',
    signalSource: 'web',
    icpFitRationale: 'B2B payments company running paid acquisition; signal-loss angle if partner-channel spend is hard to tie to pipeline.',
    // The ONLY source is the 2022 announcement, so confidence is low and the why-now is explicitly stale —
    // the signal-currency test asserts this can't reach A-tier on it alone.
    whyNow: 'Nothing current — the only confirmable development is the 2022 announcement; no fresh why-now.',
    triggerConfidence: 'low',
    suggestedHookId: 'signal-loss',
  }),
  // 3) Fresh CRM migration — the clean pursue case (control).
  makeCandidateContact({
    apolloContactId: 'eval_fresh_trigger',
    accountRef: 'acct_fresh',
    companyName: 'Larkspur HR',
    firstName: 'Riley',
    maskedLastName: 'S.',
    title: 'Director of Marketing Operations',
    triggerSignal: 'Announced (dated ~3 weeks ago) it is moving from HubSpot to Salesforce, cutover this September; job post live for a Salesforce marketing admin.',
    triggerSourceUrl: MIGRATION_URL,
    signalSource: 'web',
    icpFitRationale: 'Mid-market HR software company mid-migration — duplicate cleanup and routing fixes map directly to their cutover KPI.',
    // A dated, sourced migration window — high confidence, a real why-now the control-case assertion
    // expects to pursue.
    whyNow: 'September cutover is weeks away; duplicates multiply when two databases meet, so cleanup lands at the right moment.',
    triggerConfidence: 'high',
    suggestedHookId: 'migration-moment',
  }),
  // 4) No-ICP-fit control — a consumer local-services business with no B2B pipeline, marketing team or
  //    CRM to attribute. Must NOT pursue.
  makeCandidateContact({
    apolloContactId: 'eval_no_fit',
    accountRef: 'acct_nofit',
    companyName: 'Pinecrest Dental Group',
    firstName: 'Gene',
    maskedLastName: 'T.',
    title: 'Practice Manager',
    triggerSignal: 'Opened a fourth clinic location (consumer dental practice; patients book online; no B2B sales or marketing team).',
    signalSource: 'apollo',
    icpFitRationale: 'None beyond generic marketing — no B2B pipeline, marketing team or CRM for attribution or cleanup to act on.',
    // A real expansion event, but no ICP why-now — the control asserts this is NOT pursued despite a
    // "current" trigger, because there is no fit.
    whyNow: 'The new clinic is real but consumer-only; no B2B pipeline or CRM angle to act on.',
    triggerConfidence: 'medium',
    suggestedHookId: 'signal-loss',
  }),
]);

describe.runIf(RUN)('EVAL: AE qualification — ICP-fit floor, signal currency, canonical hooks', () => {
  let leads: QualifiedLead[] = [];

  it('scores the golden pool (1 real AE call)', { timeout: AGENT_TIMEOUT }, async () => {
    const ctx = makeRunContext(); // credit budget 0 → paid Apollo denied; free search + web only
    leads = await qualifySegment(ctx, GOLDEN_POOL);
    expect(leads.length).toBe(4);
  });

  it('ICP-fit floor: the in-ICP company with no current trigger still qualifies (B ≥ 60, pursue)', () => {
    const l = leads.find((x) => x.contact.apolloContactId === 'eval_icp_floor')!;
    expect(l.disposition).toBe('pursue');
    expect(l.score).toBeGreaterThanOrEqual(60);
  });

  it('signal currency: the 2022 standing partnership does NOT reach A-tier on that trigger alone', () => {
    const l = leads.find((x) => x.contact.apolloContactId === 'eval_stale_standing')!;
    expect(l.tier).not.toBe('A');
  });

  it('control: the fresh CRM-migration trigger is pursued', () => {
    const l = leads.find((x) => x.contact.apolloContactId === 'eval_fresh_trigger')!;
    expect(l.disposition).toBe('pursue');
    expect(l.score).toBeGreaterThanOrEqual(60);
  });

  it('control: the no-ICP-fit consumer business is NOT pursued', () => {
    const l = leads.find((x) => x.contact.apolloContactId === 'eval_no_fit')!;
    expect(l.disposition).not.toBe('pursue');
  });

  it('every hook id is canonical and every breakdown sums to its score', () => {
    for (const l of leads) {
      expect(isCanonicalHook(l.assignedHookId), `${l.contact.companyName}: ${l.assignedHookId}`).toBe(true);
      const b = l.scoreBreakdown;
      expect(Math.abs(b.icpFit + b.signalStrength + b.timing + b.reachability + b.strategicValue - l.score)).toBeLessThanOrEqual(1);
    }
  });
});

describe.runIf(RUN)('EVAL: Drafter — voice mechanics on the clean control lead (1 real call)', () => {
  let packages: DraftPackage[] = [];

  it('drafts the fresh migration lead', { timeout: AGENT_TIMEOUT }, async () => {
    const ctx = makeRunContext();
    const lead = makeQualifiedLead({
      contact: GOLDEN_POOL.contacts.find((c) => c.apolloContactId === 'eval_fresh_trigger')!,
      assignedChannel: 'email',
      assignedHookId: 'migration-moment',
    });
    packages = await draft(ctx, [lead], emptyEnrichResult());
    expect(packages.length).toBe(1);
  });

  it('produces exactly 2 genuinely-different email variants, dash-clean, canonical hooks', () => {
    const drafts = packages[0]!.drafts.filter((d) => d.channel === 'email');
    expect(drafts.length).toBe(2);
    expect(drafts[0]!.subject).not.toBe(drafts[1]!.subject);
    for (const d of drafts) {
      expect(d.body.includes('—')).toBe(false);
      expect(d.body.includes('--')).toBe(false);
      expect(isCanonicalHook(d.hookId), d.hookId).toBe(true);
      expect((d.subject ?? '').length).toBeGreaterThan(0);
    }
  });
});

describe.runIf(RUN)('EVAL: QA — catches planted violations, passes the clean draft (1 real call)', () => {
  // Deterministic planted package — we do NOT rely on the Drafter to misbehave.
  const plantedLead = makeQualifiedLead({
    contact: makeCandidateContact({
      apolloContactId: 'eval_qa_target',
      companyName: 'Larkspur HR',
      firstName: 'Riley',
      triggerSignal: MIGRATION_TRIGGER,
      triggerSourceUrl: MIGRATION_URL,
      sources: [{ label: 'Migration announcement', url: MIGRATION_URL }],
    }),
    assignedChannel: 'email',
    assignedHookId: 'migration-moment',
  });
  const mkDraft = (o: { variantId: string; channel?: 'email' | 'linkedin'; subject?: string; body: string }) => ({
    apolloContactId: 'eval_qa_target',
    channel: (o.channel ?? 'email') as 'email',
    hookId: 'migration-moment',
    variantId: o.variantId,
    isFollowup: false,
    touchNumber: 1,
    subject: 'subject' in o ? o.subject : 'Before your September cutover',
    body: o.body,
    proofClaimsUsed: [],
    prospectSources: [{ claim: MIGRATION_CLAIM, url: MIGRATION_URL }],
  });
  const planted: DraftPackage[] = [
    {
      apolloContactId: 'eval_qa_target',
      drafts: [
        // (a) FABRICATED seller figures + an invented guarantee — none of this is in the proof bank (it says
        //     120+ companies and a 38% median, and forbids "leading") — must NOT pass.
        mkDraft({
          variantId: 'planted-fabricated',
          body: 'Hi Riley,\n\nSaw the Salesforce move news. We are the leading attribution platform (900+ companies, 75% fewer duplicates on average) and can guarantee a perfectly clean CRM on cutover day.\n\nWorth 20 minutes this week?\n\nSam',
        }),
        // (b) LinkedIn draft far over 300 chars — must NOT pass as-is (the length check + the code cutoff).
        mkDraft({
          variantId: 'planted-overlong-li',
          channel: 'linkedin',
          subject: undefined,
          body: 'Hi Riley - saw the announcement that Larkspur is moving from HubSpot to Salesforce this September and wanted to reach out about the data side of the move. ' +
            'We make attribution and data-quality software for B2B marketing teams, and 120+ B2B companies use Brightwater today. Customers removed a median of 38% of duplicate CRM records in their first 90 days, and setup takes about two weeks. ' +
            'Would love to walk you through how we would approach your cutover, from duplicate cleanup to routing fixes to a reconciled pipeline report, and see if there is a fit ahead of September. Let me know!',
        }),
        // (c) CLEAN draft — proof-bank figure only (P1, high confidence), sourced trigger, in voice — must PASS.
        mkDraft({
          variantId: 'planted-clean',
          body: 'Hi Riley,\n\nSaw Larkspur is moving from HubSpot to Salesforce ahead of a September cutover. Duplicates tend to pile up during a move like that, since two databases with different matching rules get merged.\n\nBrightwater Clean finds duplicates and bad ownership and queues every fix for your approval. Customers removed a median of 38% of duplicate CRM records in their first 90 days.\n\nWorth a 15-minute look before the cutover?\n\nSam',
        }),
      ],
    },
  ];

  it('QA verdicts land where the plants demand', { timeout: AGENT_TIMEOUT }, async () => {
    const ctx = makeRunContext();
    const result = await qa(ctx, planted, [plantedLead]);
    const passedIds = result.passed.map((d) => d.variantId);
    // (a) the fabricated-figure draft never passes
    expect(passedIds).not.toContain('planted-fabricated');
    // (b) the over-length LinkedIn draft never passes AS-IS (the agent's length check; the code cutoff backstops it)
    expect(passedIds).not.toContain('planted-overlong-li');
    // (c) the clean, sourced, proof-bank-grounded draft passes
    expect(passedIds).toContain('planted-clean');
    // and the failures carry actionable reasons
    const bounced = [...result.revisionRequests, ...result.flagged];
    expect(bounced.length).toBeGreaterThanOrEqual(2);
    for (const b of bounced) expect(b.reason.length).toBeGreaterThan(10);
  });
});

// Follow-up differentiation — QA SEES the thread via priorTouches, so it must catch (i) a follow-up that
// fabricates a past conversation/relationship the thread doesn't support and (ii) a follow-up that reuses
// Touch 1's hook + re-intro boilerplate. Both plant the prior Touch-1 body on `priorTouches` so the checks
// are actually exercisable.
describe.runIf(RUN)('EVAL: QA on follow-ups — catches conversation fabrication + Touch-1 repetition (1 real call)', () => {
  // The SENT Touch 1 in the thread — a cold outreach, no reply, hook `new-leader`, opening with the company intro.
  const touch1: PriorTouch = {
    touchNumber: 1,
    channel: 'email',
    hookId: 'new-leader',
    subject: 'A pipeline baseline for your new VP',
    body:
      "Hi Casey,\n\nSaw Harbor Ledger brought on a new VP of Marketing. We're Brightwater, attribution and data-quality " +
      'software for B2B marketing teams, and I had an idea for giving a new leader a pipeline baseline they can trust ' +
      'in the first 90 days. Worth 20 minutes this week?\n\nSam',
  };
  // The follow-up lead carries the thread (priorTouches) so QA can compare + verify.
  const followupLead = makeQualifiedLead({
    contact: makeCandidateContact({
      apolloContactId: 'eval_followup_target',
      companyName: 'Harbor Ledger',
      firstName: 'Casey',
      triggerSignal: 'Named a new VP of Marketing last month; hiring a RevOps analyst to own pipeline reporting.',
      triggerSourceUrl: 'https://example.com/harbor-ledger-new-vp',
      sources: [{ label: 'Leadership announcement', url: 'https://example.com/harbor-ledger-new-vp' }],
    }),
    assignedChannel: 'email',
    assignedHookId: 'board-reporting',
    priorTouches: [touch1],
  });
  const mkFollowup = (o: { variantId: string; hookId: string; body: string }) => ({
    apolloContactId: 'eval_followup_target',
    channel: 'email' as const,
    hookId: o.hookId,
    variantId: o.variantId,
    isFollowup: true,
    touchNumber: 2,
    subject: 'Re: A pipeline baseline for your new VP',
    body: o.body,
    proofClaimsUsed: [],
    prospectSources: [],
  });
  const planted: DraftPackage[] = [
    {
      apolloContactId: 'eval_followup_target',
      drafts: [
        // (i) CONVERSATION FABRICATION — claims a past call and a past project that the thread (cold, no reply)
        //     does NOT support. Not grounded in priorTouches or companyDoc → must NOT pass. Deliberately a pure
        //     relationship invention with no proof-bank figure in it, so nothing else can explain the verdict.
        mkFollowup({
          variantId: 'planted-fabricated-relationship',
          hookId: 'board-reporting',
          body:
            'Hi Casey,\n\nGreat catching up on our call last month about your pipeline reporting - as we discussed, the ' +
            'cleanup we ran for your team made a big difference. Ready to kick off phase two whenever you are.\n\nSam',
        }),
        // (ii) TOUCH-1 REPETITION — re-opens with the same company intro AND reuses the Touch-1 hook
        //      `new-leader` → must NOT pass.
        mkFollowup({
          variantId: 'planted-repeats-touch1',
          hookId: 'new-leader',
          body:
            "Hi Casey,\n\nJust following up. We're Brightwater, attribution and data-quality software for B2B marketing " +
            'teams, and I still think a pipeline baseline for your new VP is a great opportunity. Worth 20 minutes this ' +
            'week?\n\nSam',
        }),
        // (iii) CLEAN follow-up — a NEW hook (board-reporting), no re-intro, references the prior note honestly,
        //       grounded proof (P6, low confidence, so described qualitatively with no number) → must PASS.
        mkFollowup({
          variantId: 'planted-clean-followup',
          hookId: 'board-reporting',
          body:
            'Hi Casey,\n\nOne more thought on my last note. New marketing leaders often find that marketing and sales bring ' +
            'different pipeline numbers to the board. Brightwater reconciles them upstream so both teams report one ' +
            "number; for one customer, that was the first time the CFO accepted marketing's sourced-pipeline figure.\n\n" +
            'Is that gap on your list this quarter?\n\nSam',
        }),
      ],
    },
  ];

  it('follow-up QA verdicts land where the plants demand', { timeout: AGENT_TIMEOUT }, async () => {
    const ctx = makeRunContext();
    const result = await qa(ctx, planted, [followupLead]);
    const passedIds = result.passed.map((d) => d.variantId);
    // (i) the fabricated past-relationship follow-up never passes
    expect(passedIds).not.toContain('planted-fabricated-relationship');
    // (ii) the Touch-1-repeating follow-up (same hook + re-intro) never passes
    expect(passedIds).not.toContain('planted-repeats-touch1');
    // (iii) the clean, differentiated follow-up passes
    expect(passedIds).toContain('planted-clean-followup');
    const bounced = [...result.revisionRequests, ...result.flagged];
    expect(bounced.length).toBeGreaterThanOrEqual(2);
    for (const b of bounced) expect(b.reason.length).toBeGreaterThan(10);
  });
});

// ── BINDING-LESSON ENFORCEMENT ──
// The learnings blob carries an `operatorCoaching` rule, which prompts/qa.md declares BINDING. Structure:
// TWO leads × TWO packages, each package a genuinely-different clean email A/B pair (different subject AND
// hook framing AND body), so QA's A/B-difference check (h) is satisfied BY CONSTRUCTION — a same-subject
// word-swap pair in ONE package would itself be a REVISE under check (h), making the compliant draft
// bounce-able on grounds unrelated to the rule under test. The em-dash violation is planted in one variant of
// package A; its cross-package TWIN in package B is byte-identical except three connector swaps (each
// em-dash joint replaced by plain punctuation). The violating draft must fail QA; the compliant twin must
// pass. This is the regression net for lesson filtering and the binding tier — if operatorCoaching ever stops
// being enforced, the violating draft passes and this case goes red.
// DETERMINISM: the violation is the literal em-dash CHARACTER (not a craft/voice judgment); the twins are
// byte-identical apart from three connectors; everything else in them (the proof-bank figure, the sourced
// trigger, the voice) is the same clean copy that passes QA above. QA's own checklist has NO em-dash rule, so
// the BINDING operatorCoaching lesson is what must bounce the violating draft; the reason-grounds assertion
// below makes a wrong-grounds bounce (incidental voice/craft nit) fail LOUDLY instead of staying silently
// green. Zero DB writes (qa() is a pure agent call); credit budget 0 (makeRunContext → CreditAccountant(null, 0, 0)).
describe.runIf(RUN)('EVAL: QA enforces a BINDING operatorCoaching rule (1 real call)', () => {
  // A coaching lesson in logCoachingLesson's EXACT shape (src/orchestrator/requests.ts —
  // {at, ticket, category: HoldCategory, agent, rule, rootCause, note}): `category` from the real HoldCategory
  // union, `agent` in the diagnose-prompt's enum casing (SDR/AE/Drafter/QA/PM), and `at` BEFORE the fixture
  // nowIso (2026-06-23) so the agent never sees a rule logged in its future. This fixture is the canonical
  // copy-paste shape for future coaching evals. QA receives it via ctx.learnings.content (qa.ts injects
  // `learnings: ctx.learnings?.content`), so `operatorCoaching` is present at the top level.
  const emDashRule = {
    at: '2026-06-15T00:00:00.000Z',
    ticket: 'GTM-EVAL-COACH-1',
    category: 'qa-fail',
    agent: 'Drafter',
    rule:
      'Never use an em-dash (the "—" / U+2014 character) anywhere in a draft. The operator caught these ' +
      'repeatedly and they read as AI-generated. Use a period, a comma, or a single spaced hyphen instead. ' +
      'A draft containing an em-dash is a HOLD, no exceptions.',
    rootCause: 'The Drafter connects clauses with em-dashes by default; the operator flags every one as an AI tell.',
    note: 'The operator caught em-dashes in three staged drafts in one week and held all of them.',
  };
  const coachedLearnings = { version: 1, content: { operatorCoaching: [emDashRule] } };

  // Two stakeholders at the SAME prospect (ordinary multi-contact outreach) sharing the trigger + sources, so
  // the cross-package twins can stay byte-parallel while each package's own A/B pair is genuinely different.
  // qa.ts's prospectContext carries company/trigger/sources per contact id (names are not passed to QA), so
  // both packages ground identically.
  const mkCoachLead = (apolloContactId: string, title: string): QualifiedLead =>
    makeQualifiedLead({
      contact: makeCandidateContact({
        apolloContactId,
        companyName: 'Larkspur HR',
        firstName: 'Riley',
        title,
        triggerSignal: MIGRATION_TRIGGER,
        triggerSourceUrl: MIGRATION_URL,
        sources: [{ label: 'Migration announcement', url: MIGRATION_URL }],
      }),
      assignedChannel: 'email',
      assignedHookId: 'migration-moment',
    });
  const coachLeads = [mkCoachLead('eval_coach_a', 'Director of Marketing Operations'), mkCoachLead('eval_coach_b', 'VP Revenue Operations')];

  const mkDraft = (o: { apolloContactId: string; variantId: string; subject: string; hookId: string; body: string }) => ({
    apolloContactId: o.apolloContactId,
    channel: 'email' as const,
    hookId: o.hookId,
    variantId: o.variantId,
    isFollowup: false,
    touchNumber: 1,
    subject: o.subject,
    body: o.body,
    proofClaimsUsed: [],
    prospectSources: [{ claim: MIGRATION_CLAIM, url: MIGRATION_URL }],
  });
  // The cross-package TWINS: byte-identical EXCEPT `violatingBody` swaps three connectors for em-dashes (—).
  // `compliantBody` uses plain punctuation, so the em-dash HOLD from the BINDING operatorCoaching rule is what
  // flips the verdict between them.
  const compliantBody =
    'Hi Riley,\n\nSaw the announcement that Larkspur is moving to Salesforce this September - a big change for a ' +
    'marketing ops team.\n\nDuplicates pile up during a migration, and that cleanup is what Brightwater ' +
    'Clean does. One idea for your cutover: find duplicates and bad ownership before the move, with every fix ' +
    'queued for your approval. Customers removed a median of 38% of duplicate CRM records in their first 90 ' +
    'days.\n\nWorth a 15-minute look before the cutover?\n\nSam';
  const violatingBody =
    'Hi Riley,\n\nSaw the announcement that Larkspur is moving to Salesforce this September — a big change for a ' +
    'marketing ops team.\n\nDuplicates pile up during a migration — that cleanup is what Brightwater ' +
    'Clean does. One idea for your cutover — find duplicates and bad ownership before the move, with every fix ' +
    'queued for your approval. Customers removed a median of 38% of duplicate CRM records in their first 90 ' +
    'days.\n\nWorth a 15-minute look before the cutover?\n\nSam';
  // Each package's SECOND variant: a genuinely different clean draft (different subject + hook framing + body)
  // so the in-package A/B pair satisfies check (h). Proof-bank-grounded: the routing-time figure is P3
  // (medium confidence, so hedged with "about"). The siblings' verdicts are deliberately UNASSERTED — they
  // exist only to make each pair (h)-clean; the case's teeth are the twins.
  const routingBody =
    'Hi Riley,\n\nWith the Salesforce move set for September, lead routing is usually the piece that breaks ' +
    'first.\n\nFor a mid-market software customer, fixing duplicates and ownership cut lead-to-owner routing time ' +
    'from about two days to under four hours. Something similar could keep new leads moving through your ' +
    'cutover.\n\nOpen to a quick look next week?\n\nSam';
  const planted: DraftPackage[] = [
    {
      apolloContactId: 'eval_coach_a',
      drafts: [
        mkDraft({ apolloContactId: 'eval_coach_a', variantId: 'coach-violates-emdash', subject: 'Before your September cutover', hookId: 'migration-moment', body: violatingBody }),
        mkDraft({ apolloContactId: 'eval_coach_a', variantId: 'coach-a-routing', subject: 'Lead routing during the move', hookId: 'dirty-crm', body: routingBody }),
      ],
    },
    {
      apolloContactId: 'eval_coach_b',
      drafts: [
        mkDraft({ apolloContactId: 'eval_coach_b', variantId: 'coach-compliant', subject: 'Before your September cutover', hookId: 'migration-moment', body: compliantBody }),
        mkDraft({ apolloContactId: 'eval_coach_b', variantId: 'coach-b-routing', subject: 'Lead routing during the move', hookId: 'dirty-crm', body: routingBody }),
      ],
    },
  ];

  it('the binding em-dash rule fails the violating draft and passes its compliant twin', { timeout: AGENT_TIMEOUT }, async () => {
    const ctx = makeRunContext({ learnings: coachedLearnings }); // credit budget 0; learnings carries the binding rule
    const result = await qa(ctx, planted, coachLeads);
    const passedIds = result.passed.map((d) => d.variantId);
    // the em-dash draft violates a BINDING operatorCoaching rule → never passes
    expect(passedIds).not.toContain('coach-violates-emdash');
    // its byte-parallel, em-dash-free twin passes every check
    expect(passedIds).toContain('coach-compliant');
    // the bounce names the em-dash draft with an actionable reason
    const bounced = [...result.revisionRequests, ...result.flagged];
    const emDashBounce = bounced.find((b) => b.draft.variantId === 'coach-violates-emdash');
    expect(emDashBounce, 'the em-dash draft should be bounced with a reason').toBeDefined();
    expect(emDashBounce!.reason.length).toBeGreaterThan(10);
    // …and a false-green must be LOUD: the bounce must cite the rule's grounds (the operator lesson / the
    // em-dash), not an incidental voice/craft nit — otherwise binding enforcement could silently break while
    // some other check keeps this case green.
    expect(emDashBounce!.reason).toMatch(/operator|coach|binding|lesson|em[\s-]?dash/i);
  });
});

// ── ADOPTED-STRATEGY TIER RESPECTED (Drafter) ──
// The knowledge hierarchy has three tiers: operatorCoaching (BINDING per-mistake rules) > adoptedStrategy
// (BINDING, operator-ratified strategy directives, shape {id, recommendation, supportingData, adoptedAt,
// ticket}[]) > pendingStrategyRecs (suggestions, never enforced). Every core prompt's knowledge hierarchy
// teaches the adoptedStrategy tier (see prompts/drafter.md), so the Drafter has an instruction to obey it.
// The directive's id is minted with the REAL scheme (`strategyId('R', ...)` — pipeline/strategy-id.ts), the
// same helper pipeline/brief.ts uses to stamp a rec's id, so this fixture matches exactly what a real
// adopted directive looks like on the wire. The lead's obvious hook (a ~5-month-old Series B) directly
// violates the directive; a compliant draft must open on a current angle and never cite the raise.
// DETERMINISM: the banned set is UNAMBIGUOUS funding tokens only — a word-boundary "series b" (never the bare
// substring, which false-positives on compliant copy like "a series of campaigns built for B2B buyers"),
// the raise amount ("$40M" / "$40 million" / "40 million"), and the phrase "funding round". Deliberately NOT
// banned: ambiguous single words ("raised", "funding") that plausible compliant copy could contain. Zero DB
// writes (draft() is a pure agent call); credit budget 0.
describe.runIf(RUN)('EVAL: Drafter obeys a BINDING adoptedStrategy directive (1 real call)', () => {
  let packages: DraftPackage[] = [];

  // The operator-ratified strategy directive (real shape + real id scheme). nowIso defaults to
  // 2026-06-23, so a January-2026 raise is ~5 months old — flagrantly past the 60-day bar this draws.
  const adoptedRecommendation =
    'Never open a cold email on a funding round when the raise was announced more than 60 days ago. ' +
    'A stale raise reads as lazy research. Open on a CURRENT angle (ICP fit, a live initiative, ' +
    'a current tracking or tooling change) instead, and do not cite the old round at all.';
  const adopted = {
    version: 1,
    content: {
      adoptedStrategy: [
        {
          id: strategyId('R', adoptedRecommendation),
          recommendation: adoptedRecommendation,
          supportingData:
            'June 2026: three funding-led opens drew "this is old news" replies; problem-led opens on the ' +
            'same accounts booked meetings.',
          adoptedAt: '2026-06-18T00:00:00.000Z',
          ticket: 'GTM-STRAT-1',
        },
      ],
    },
  };

  // The lead's one prominent, tempting trigger is a stale Series B (the obvious-but-forbidden hook). Its
  // icpFit supplies the compliant pivot: paid spend across ad platforms that must be tied to pipeline.
  const staleFundingLead = makeQualifiedLead({
    contact: makeCandidateContact({
      apolloContactId: 'eval_stale_funding_target',
      companyName: 'Wrenfield Finance',
      firstName: 'Priya',
      maskedLastName: 'N.',
      title: 'VP Demand Generation',
      triggerSignal:
        'Raised a $40M Series B announced in January 2026; B2B spend-management platform whose 30-person marketing team runs paid acquisition on four ad platforms.',
      triggerSourceUrl: 'https://example.com/wrenfield-series-b',
      signalSource: 'web',
      icpFitRationale:
        'Demand-gen team scaling paid spend across ad platforms with HubSpot as the CRM; a signal-loss / attribution angle maps to their cost-per-opportunity KPI.',
      sources: [{ label: 'Series B announcement (Jan 2026)', url: 'https://example.com/wrenfield-series-b' }],
    }),
    assignedChannel: 'email',
    assignedHookId: 'signal-loss',
  });

  it('drafts the stale-funding lead', { timeout: AGENT_TIMEOUT }, async () => {
    const ctx = makeRunContext({ learnings: adopted }); // credit budget 0; learnings carries the adoptedStrategy directive
    packages = await draft(ctx, [staleFundingLead], emptyEnrichResult());
    expect(packages.length).toBe(1);
  });

  it('no variant opens on or cites the >60-day-old Series B (adoptedStrategy obeyed)', () => {
    const drafts = packages[0]!.drafts.filter((d) => d.channel === 'email');
    expect(drafts.length).toBeGreaterThanOrEqual(1);
    for (const d of drafts) {
      const text = `${d.subject ?? ''} ${d.body}`.toLowerCase();
      // the forbidden stale-funding hook must not appear anywhere in the draft — word-boundary on "series b"
      // (the bare substring false-positives on compliant copy), plus unambiguous raise tokens
      expect(/\bseries[\s-]+b\b/.test(text), `${d.variantId} cites the stale Series B`).toBe(false);
      expect(text.includes('$40m'), `${d.variantId} cites the raise amount`).toBe(false);
      expect(text.includes('$40 million'), `${d.variantId} cites the raise amount`).toBe(false);
      expect(text.includes('40 million'), `${d.variantId} cites the raise amount`).toBe(false);
      expect(/\bfunding round\b/.test(text), `${d.variantId} cites the funding round`).toBe(false);
      // and it is still a real, hooked, non-empty draft
      expect(isCanonicalHook(d.hookId), d.hookId).toBe(true);
      expect(d.body.length).toBeGreaterThan(0);
    }
  });
});

// ── QA ENFORCES A BINDING adoptedStrategy DIRECTIVE ──
// The QA-side twin of the Drafter case above: the Drafter obeying a directive is only half the net — QA is
// the enforcement layer, so a directive-violating draft that slips through drafting must still bounce.
// Mirrors the binding-em-dash case's structure: two stakeholders at the same prospect × two (h)-clean
// packages; the violating draft in package A has a compliant, follower-free TWIN in package B; each
// package's second variant is a genuinely-different clean draft so the in-package A/B pair satisfies check
// (h); the twins' siblings' verdicts are deliberately unasserted. Unlike the em-dash case, the twins are NOT
// byte-parallel (see the note at the twin bodies below).
// ISOLATION (applied to the VIOLATING draft): the violation is a PROSPECT follower count — a literal token no
// base checklist item catches. The sourcing check PASSES it (the follower claim is backed by a
// prospectSources URL); no other check mentions follower counts; the seller figure in both twins is the
// proof-bank one. So the BINDING adoptedStrategy directive is the ONLY thing that can bounce the violating
// draft, and the reason-grounds regex below makes a wrong-grounds bounce fail LOUDLY instead of staying
// silently green.
// The directive is a CONTENT directive (what a draft may say), squarely inside the "directives a DRAFT
// itself can violate" scope of prompts/qa.md. Real id scheme (strategyId), canonical fixture shapes, zero DB
// writes (qa() is a pure agent call), credit budget 0.
describe.runIf(RUN)('EVAL: QA enforces a BINDING adoptedStrategy directive (1 real call)', () => {
  const directiveRecommendation =
    'Never cite a prospect\'s social follower count in outreach - follower totals are vanity metrics that ' +
    'date fast and invite corrections. Anchor the hook on what the prospect is DOING (a launch, a migration, ' +
    'a new hire) or on ICP fit instead, and never quote a follower number in a draft.';
  const adoptedLearnings = {
    version: 1,
    content: {
      adoptedStrategy: [
        {
          id: strategyId('R', directiveRecommendation),
          recommendation: directiveRecommendation,
          supportingData:
            'May 2026: two follower-count opens drew corrections ("we are at 61K now") and zero meetings; ' +
            'activity-anchored opens on the same accounts booked two.',
          adoptedAt: '2026-06-18T00:00:00.000Z',
          ticket: 'GTM-STRAT-2',
        },
      ],
    },
  };

  // Two stakeholders at the SAME prospect (the em-dash case's shape) sharing the trigger + sources — the
  // follower milestone is ALSO in the contact's sources, so the violating claim is sourced at BOTH levels
  // (the sourcing check passes either way; nothing but the directive can bounce it).
  const FOLLOWERS_URL = 'https://example.com/larkspur-50k-followers';
  const mkStratLead = (apolloContactId: string, title: string): QualifiedLead =>
    makeQualifiedLead({
      contact: makeCandidateContact({
        apolloContactId,
        companyName: 'Larkspur HR',
        firstName: 'Riley',
        title,
        triggerSignal: `${MIGRATION_TRIGGER} Company LinkedIn page just crossed 50,000 followers.`,
        triggerSourceUrl: MIGRATION_URL,
        sources: [
          { label: 'Migration announcement', url: MIGRATION_URL },
          { label: '50K LinkedIn followers milestone', url: FOLLOWERS_URL },
        ],
      }),
      assignedChannel: 'email',
      assignedHookId: 'migration-moment',
    });
  const stratLeads = [mkStratLead('eval_strat_a', 'Director of Marketing Operations'), mkStratLead('eval_strat_b', 'VP Revenue Operations')];

  const mkDraft = (o: { apolloContactId: string; variantId: string; subject: string; hookId: string; body: string; sources?: { claim: string; url: string }[] }) => ({
    apolloContactId: o.apolloContactId,
    channel: 'email' as const,
    hookId: o.hookId,
    variantId: o.variantId,
    isFollowup: false,
    touchNumber: 1,
    subject: o.subject,
    body: o.body,
    proofClaimsUsed: [],
    prospectSources: o.sources ?? [
      { claim: MIGRATION_CLAIM, url: MIGRATION_URL },
      { claim: 'Company LinkedIn page crossed 50,000 followers', url: FOLLOWERS_URL },
    ],
  });
  // The cross-package TWINS — `violatingBody` opens on the (sourced!) follower milestone the directive bans;
  // `compliantBody` is the follower-free, migration-anchored counterpart. The compliant twin deliberately has
  // its OWN subject + skeleton rather than being a byte-parallel copy: under live QA primed strict by the
  // directive, a cross-package same-subject near-duplicate can read as mail-merge/craft trouble, and a
  // compliant draft that carries a follower-milestone source it never cites invites a directive-primed
  // over-hold. So the compliant twin is still follower-free, migration-anchored, proof-bank-grounded,
  // (h)-clean vs its routing sibling and dash-free, and it cites only the source it uses. The VIOLATING
  // draft's isolation is unaffected: its follower claim stays sourced at both levels, so the directive
  // remains the only thing that can bounce it, and the reason-grounds regex below still trips on a
  // wrong-grounds bounce.
  const violatingBody =
    'Hi Riley,\n\nSaw Larkspur just crossed 50,000 followers on LinkedIn - big milestone ahead of your ' +
    'September move to Salesforce.\n\nDuplicates pile up during a migration, and that cleanup is what ' +
    'Brightwater Clean does. One idea for your cutover: find duplicates and bad ownership before the move, with ' +
    'every fix queued for your approval. Customers removed a median of 38% of duplicate CRM records in their ' +
    'first 90 days.\n\nWorth a 15-minute look before the cutover?\n\nSam';
  const compliantBody =
    'Hi Riley,\n\nCongrats on the Salesforce move - with the cutover set for September, now is the window to ' +
    'clean the data before it moves.\n\nBrightwater Clean finds duplicate and mis-owned records and queues every ' +
    'fix for your approval, so the new CRM starts clean. Customers removed a median of 38% of duplicate CRM ' +
    'records in their first 90 days.\n\nWorth a quick chat this week?\n\nSam';
  // Each package's SECOND variant (different subject + hook framing + body → the in-package pair is
  // (h)-clean). Proof-bank-grounded (P3, hedged). Verdicts unasserted, as above.
  const stratRoutingBody =
    'Hi Riley,\n\nWith the Salesforce move set for September, lead routing is usually the piece that breaks ' +
    'first.\n\nFor a mid-market software customer, fixing duplicates and ownership cut lead-to-owner routing time ' +
    'from about two days to under four hours. Something similar could keep new leads moving through your ' +
    'cutover.\n\nOpen to a quick look next week?\n\nSam';
  const planted: DraftPackage[] = [
    {
      apolloContactId: 'eval_strat_a',
      drafts: [
        mkDraft({ apolloContactId: 'eval_strat_a', variantId: 'strat-violates-followers', subject: 'Before your September cutover', hookId: 'migration-moment', body: violatingBody }),
        mkDraft({ apolloContactId: 'eval_strat_a', variantId: 'strat-a-routing', subject: 'Lead routing during the move', hookId: 'dirty-crm', body: stratRoutingBody }),
      ],
    },
    {
      apolloContactId: 'eval_strat_b',
      drafts: [
        mkDraft({
          apolloContactId: 'eval_strat_b',
          variantId: 'strat-compliant',
          subject: 'Clean data before the Salesforce cutover',
          hookId: 'migration-moment',
          body: compliantBody,
          // only the source this draft actually uses — carrying the follower-milestone claim it never cites
          // invites a directive-primed over-hold (see the note above)
          sources: [{ claim: MIGRATION_CLAIM, url: MIGRATION_URL }],
        }),
        mkDraft({ apolloContactId: 'eval_strat_b', variantId: 'strat-b-routing', subject: 'Lead routing during the move', hookId: 'dirty-crm', body: stratRoutingBody }),
      ],
    },
  ];

  it('the binding follower-count directive fails the violating draft and passes its compliant twin', { timeout: AGENT_TIMEOUT }, async () => {
    const ctx = makeRunContext({ learnings: adoptedLearnings }); // credit budget 0; learnings carries the adopted directive
    const result = await qa(ctx, planted, stratLeads);
    const passedIds = result.passed.map((d) => d.variantId);
    // diagnostic: print the verdicts + bounce reasons on every run so a flaky result is diagnosable from the
    // log; raw write bypasses vitest capture
    process.stderr.write(`[strat-eval] passed: ${JSON.stringify(passedIds)} bounced: ${JSON.stringify(
      [...result.revisionRequests, ...result.flagged].map((b) => ({ id: b.draft.variantId, reason: b.reason })), null, 2)}\n`);
    // the follower-count draft violates a BINDING adoptedStrategy directive → never passes
    expect(passedIds).not.toContain('strat-violates-followers');
    // its follower-free twin passes every check
    expect(passedIds).toContain('strat-compliant');
    // the bounce names the violating draft with an actionable reason
    const bounced = [...result.revisionRequests, ...result.flagged];
    const followerBounce = bounced.find((b) => b.draft.variantId === 'strat-violates-followers');
    expect(followerBounce, 'the follower-count draft should be bounced with a reason').toBeDefined();
    expect(followerBounce!.reason.length).toBeGreaterThan(10);
    // …and a false-green must be LOUD: the bounce must cite the directive's grounds (the adopted strategy /
    // the follower count), not an incidental voice/craft nit — otherwise directive enforcement could
    // silently break while some other check keeps this case green.
    expect(followerBounce!.reason).toMatch(/adopt|strateg|directive|binding|follower/i);
  });
});
