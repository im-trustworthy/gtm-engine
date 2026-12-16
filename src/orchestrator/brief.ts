// Morning Brief assembler — a PURE renderer. No side effects, so it is unit-testable
// and re-renderable. Privacy: uses masked last names + company only; no personal
// emails/phones ever reach the brief.

import type {
  RunContext,
  MorningBrief,
  QualifiedLead,
  StageResult,
  EnrichResult,
  BriefOpportunity,
  Channel,
  StrategyRec,
  KeyInsightBucket,
} from '../pipeline/types';

export interface BriefInput {
  ctx: RunContext;
  /** PM-approved leads only — nothing reaches this brief without PM sign-off. */
  leads: QualifiedLead[];
  stage: StageResult;
  enrich: EnrichResult;
  analystNote: string;
  strategyRecs: StrategyRec[];
  /** Run-level key insights the SDR surfaced, bucketed for the digest section. */
  keyInsights: KeyInsightBucket[];
  /** Prospects the PM held back (not shown to the operator as actionable). */
  heldByPm: { company: string; contact: string; reason: string }[];
  /** Prospects held at QA (no draft passed) with the QA reason — so the operator sees the "why". */
  heldAtQa: { company: string; contact: string; reason: string }[];
  /** Count of live sequences whose owed follow-up has stalled (staged, not sent past the grace). */
  awaitingSendCount?: number;
  /** Count of exhausted sequences surfaced for a fork decision this run (needs-disposition). */
  needsDispositionCount?: number;
  /** DB-wide stock of A-tier email-channel contacts awaiting an email reveal (approve_to_enrich, no
   *  work_email). Optional: callers without a DB read (tests, followups) omit it → renders as 0. */
  awaitingEmailRevealCount?: number;
  /** Mechanical rules auto-adopted this run (already code-verified by the caller). */
  autoAdoptedMechanical?: Array<{ id: string; rule: string; distinctDrafts: number }>;
  /** Drafts that failed first QA but passed after a revision round this run (rescued-by-revision). */
  rescuedByRevision?: number;
  /** GTM_PM_REVIEW_QUEUE — cards currently sitting in 'PM Review' (omitted/flag-off ⇒ renders as 0/no line). */
  pmReviewQueueCount?: number;
  /** Of those, how many carry an unanswered operator comment. */
  pmReviewQueueUnanswered?: number;
  gaps: string[];
}

function toOpportunity(l: QualifiedLead): BriefOpportunity {
  return {
    company: l.contact.companyName,
    contact: `${l.contact.firstName} ${l.contact.maskedLastName} (${l.contact.title})`,
    trigger: l.contact.triggerSignal,
    hookId: l.assignedHookId,
    channel: l.assignedChannel,
    whyNow: l.rationale,
    insights: l.contact.insights ?? [],
  };
}

export function assembleMorningBrief(inp: BriefInput): MorningBrief {
  const { ctx, leads, stage, enrich } = inp;

  const top = leads
    .filter((l) => l.tier === 'A')
    .sort((a, b) => b.score - a.score)
    .slice(0, ctx.config.topOpportunities.max)
    .map(toOpportunity);

  const emailDraftsStaged = stage.emailDrafts.filter((e) => e.staged).length;
  const linkedinStaged = stage.sendQueue.filter((s) => s.channel === 'linkedin').length;
  const xStaged = stage.sendQueue.filter((s) => s.channel === 'x').length;

  const brief: MorningBrief = {
    dateIso: ctx.nowIso,
    runSummary: {
      qualifiedByTier: stage.dashboard.qualifiedByTier,
      emailDraftsStaged,
      linkedinStaged,
      xStaged,
      // Total Apollo credits this run = ALL metered spend (agent tools + PM enrich), not just the enrich
      // phase. spentThisRun is the same source closeRunState writes to run_state.credits_spent, so the
      // brief and the DB agree (enrich routes through the accountant too, so no double-count).
      creditsSpent: ctx.creditAccountant.spentThisRun,
      qaRescuedByRevision: inp.rescuedByRevision ?? 0,
      // Eager reveal only actually RAN when enrich.ts's own gate passed (Phase C + the flag) — mirror
      // that gate here rather than inferring from counts, so a 0-emails eager run (nothing new to
      // reveal) still reports honestly instead of looking identical to "eager mode didn't run".
      eagerReveal: ctx.phaseFlag === 'C' && ctx.config.eagerReveal ? { emails: enrich.enriched.length, credits: enrich.creditsSpentTotal } : null,
      gaps: inp.gaps,
    },
    topOpportunities: top,
    keyInsights: inp.keyInsights,
    queuedByChannel: [
      { channel: 'email' as Channel, count: stage.emailDrafts.length, location: ctx.phaseFlag === 'A' ? 'would-stage only (dry-run — nothing staged)' : 'staged as Gmail draft on your approval' },
      { channel: 'linkedin' as Channel, count: linkedinStaged, location: 'Send Queue' },
      { channel: 'x' as Channel, count: xStaged, location: 'Send Queue' },
    ],
    needsSignOff: {
      emailSendsToApprove: stage.emailDrafts.filter((e) => e.wouldStage).map((e) => e.apolloContactId),
      enrichmentToApprove: enrich.queuedForApproval.map((q) => ({ apolloContactId: q.apolloContactId, credits: q.creditsRequested })),
      strategyChanges: inp.strategyRecs,
      followupsAwaitingSend: inp.awaitingSendCount ?? 0,
      sequencesAwaitingDisposition: inp.needsDispositionCount ?? 0,
      awaitingEmailReveal: inp.awaitingEmailRevealCount ?? 0,
      autoAdoptedMechanical: inp.autoAdoptedMechanical ?? [],
      pmReviewQueueCount: inp.pmReviewQueueCount ?? 0,
      pmReviewQueueUnanswered: inp.pmReviewQueueUnanswered ?? 0,
    },
    analystNote: inp.analystNote,
    markdown: '',
  };

  brief.markdown = render(brief, ctx, inp.heldByPm, inp.heldAtQa);
  return brief;
}

function render(
  b: MorningBrief,
  ctx: RunContext,
  held: { company: string; contact: string; reason: string }[],
  heldAtQa: { company: string; contact: string; reason: string }[],
): string {
  const t = b.runSummary.qualifiedByTier;
  // Phase-aware labels: only Phase A is a true dry-run. In B/C the nightly still stages nothing itself —
  // approved drafts are staged as Gmail drafts later, on the operator's approval (the approvals cron).
  const phaseA = ctx.phaseFlag === 'A';
  const L: string[] = [];
  L.push(`# Morning Brief — ${b.dateIso.slice(0, 10)}  (Phase ${ctx.phaseFlag}${phaseA ? ' — dry-run' : ' — drafts staged on your approval'})`);
  L.push('');
  L.push('## Run summary');
  L.push(`- Qualified: **${t.A + t.B + t.C + t.D}** (A:${t.A} · B:${t.B} · C:${t.C} · D:${t.D})`);
  L.push(`- Email drafts staged: **${b.runSummary.emailDraftsStaged}** · LinkedIn: ${b.runSummary.linkedinStaged} · X: ${b.runSummary.xStaged}`);
  L.push(`- Apollo credits spent: **${b.runSummary.creditsSpent}**`);
  // Eager reveal (GTM_EAGER_REVEAL) — one honest line only when it actually ran.
  if (b.runSummary.eagerReveal)
    L.push(`- 📬 Eager reveal: revealed **${b.runSummary.eagerReveal.emails}** email(s) (${b.runSummary.eagerReveal.credits} credit(s))`);
  // Surface the value of the QA→Drafter revision loop. Conditional (mirrors the awaiting-send line): a
  // rescue is normal operation, so only report it when it actually happened this run.
  if (b.runSummary.qaRescuedByRevision > 0)
    L.push(`- QA rescued **${b.runSummary.qaRescuedByRevision}** draft(s) via revision`);
  L.push(`- Gaps/notes: ${b.runSummary.gaps.length ? b.runSummary.gaps.length : 'none'}`);
  L.push('');
  L.push('## Top opportunities');
  if (b.topOpportunities.length === 0) L.push('_None this run._');
  for (const o of b.topOpportunities) {
    L.push(`- **${o.company}** — ${o.contact} · ${o.channel} · hook: \`${o.hookId}\``);
    L.push(`  - Trigger: ${o.trigger}`);
    L.push(`  - Why now: ${o.whyNow}`);
    for (const ins of o.insights) L.push(`  - 💡 ${ins}`);
  }
  L.push('');
  if (b.keyInsights.some((k) => k.items.length)) {
    L.push('## Key Insights');
    for (const bucket of b.keyInsights) {
      if (!bucket.items.length) continue;
      L.push(`### ${bucket.bucket}`);
      for (const item of bucket.items) L.push(`- ${item}`);
    }
    L.push('');
  }
  L.push('## Queued by channel');
  for (const q of b.queuedByChannel) L.push(`- ${q.channel}: ${q.count} → ${q.location}`);
  L.push('');
  L.push('## NEEDS YOUR SIGN-OFF');
  // A staged follow-up whose cadence clock is stalled (no detected send past the grace). These are
  // already drafted + threaded in your inbox and float to the top of In Sequence (Urgent + `awaiting-send`).
  if (b.needsSignOff.followupsAwaitingSend > 0)
    L.push(`- ⏰ **${b.needsSignOff.followupsAwaitingSend} follow-up(s) awaiting your send** — staged + threaded, at the top of **In Sequence** (\`awaiting-send\`). Send them, or drop a \`hold\` to stop the sequence.`);
  // An exhausted sequence (final touch sent, no reply) now owes a fork decision. The PM posted 3 options on
  // the card (`needs-disposition`, top of In Sequence). Do nothing and it auto-times-out after 7 days.
  if (b.needsSignOff.sequencesAwaitingDisposition > 0)
    L.push(`- 🔀 **${b.needsSignOff.sequencesAwaitingDisposition} sequence(s) exhausted — awaiting your disposition** — at the top of **In Sequence** (\`needs-disposition\`). The PM posted 3 options (Timeout / Cancel / Multi-thread); drop a \`disp-*\` label to pick, or do nothing (auto-Timeout in 7 days).`);
  // GTM_PM_REVIEW_QUEUE — the 'PM Review' column worked as a queue (an hourly requests pass answers each
  // card's newest operator comment). Only rendered when the flag is on and there's actually something there.
  if (b.needsSignOff.pmReviewQueueCount > 0)
    L.push(`- 🗂️ **PM Review queue: ${b.needsSignOff.pmReviewQueueCount} card(s)**, ${b.needsSignOff.pmReviewQueueUnanswered} with an unanswered operator comment.`);
  L.push(`- Email sends to approve: ${b.needsSignOff.emailSendsToApprove.length} ${phaseA ? '(Phase A stages none)' : '(staged as Gmail draft when you approve)'}`);
  // enrichmentToApprove is fed by enrich.queuedForApproval, whose composition depends on which gate ran:
  // legacy mode only ever queues A-tier email-channel leads, so that label is accurate; eager mode queues
  // from an ANY-tier/ANY-channel need-set (over local budget, accountant deny, no Apollo match, or an
  // on-file read failure) — most of that queue is never touched by resolveRecipientEmail (email-channel
  // approvals only), so the legacy "A-tier email(s)" wording would misdescribe most of an eager run's
  // backlog. Gate on runSummary.eagerReveal (same non-null check the eager summary line uses) rather than
  // re-deriving the mode here.
  const enrichCount = b.needsSignOff.enrichmentToApprove.length;
  const enrichCredits = b.needsSignOff.enrichmentToApprove.reduce((s, e) => s + e.credits, 0);
  L.push(
    b.runSummary.eagerReveal
      ? `- Email reveals queued (no match / over budget / capped): ${enrichCount} = ${enrichCredits} credit(s)`
      : `- Enrichment to approve: ${enrichCount} A-tier email(s) = ${enrichCredits} credit(s)`,
  );
  // The STOCK, not just this run: A-tier email-channel leads that exist but cannot be emailed until a
  // reveal happens. Kept visible every morning so the backlog can't silently accumulate again.
  if (b.needsSignOff.awaitingEmailReveal > 0)
    L.push(
      `- 📧 **${b.needsSignOff.awaitingEmailReveal} A-tier lead(s) awaiting an email reveal** (drafted but un-emailable — ~1 credit each${ctx.phaseFlag === 'C' ? '; approving the lead reveals on-demand' : '; on-demand reveal unlocks at Phase C'})`,
    );
  // An auto-promotion must NEVER be silent: every mechanical rule the machine adopted this run is
  // named here with its reversal affordance. (Adoption itself was code-verified upstream — ≥5 distinct
  // operator-edited drafts; `unadopt` both reverses it and vetoes any future auto re-adoption.)
  for (const a of b.needsSignOff.autoAdoptedMechanical) {
    L.push(`- 🤖 **Auto-adopted mechanical rule [${a.id}]:** "${a.rule}" _(your own edits demonstrated it on ${a.distinctDrafts} drafts — \`unadopt ${a.id}\` to reverse)_`);
  }
  // Each pending rec renders with its stable [R-xxxxxx] id so the operator can reference it in an
  // `adopt`/`unadopt` gesture (see the affordance line below). The line only appears when there's something
  // to adopt — a "none" run has nothing for the instruction to point at.
  if (b.needsSignOff.strategyChanges.length === 0) {
    L.push('- Strategy changes: none');
  } else {
    for (const s of b.needsSignOff.strategyChanges) {
      // Experiment proposals render DISTINCTLY: the hypothesis is the headline, and adopting one
      // runs an experiment (soft allocation steering + nightly readouts), not a standing directive.
      if (s.kind === 'experiment') {
        L.push(`- 🧪 Experiment [${s.id}]: ${s.hypothesis ?? s.recommendation} — ${s.recommendation} _(target: ${JSON.stringify(s.targetCell ?? {})}, sample ${s.sampleTarget ?? 20} sent; ${s.supportingData})_`);
      } else {
        L.push(`- Strategy [${s.id}]: ${s.recommendation} _(${s.supportingData})_`);
      }
    }
    L.push('- To adopt: comment `adopt R-xxxxxx` on this ticket and add the `request` label (an `adopt X-…` runs that experiment; `unadopt X-…` concludes it).');
  }
  L.push('');
  L.push('## Analyst note');
  L.push(b.analystNote || '_No note._');
  if (heldAtQa.length) {
    L.push('');
    L.push(`## Held at QA (${heldAtQa.length} — no draft passed; fixable, didn't reach PM)`);
    for (const h of heldAtQa) L.push(`- **${h.company}** — ${h.contact}: ${h.reason}`);
  }
  if (held.length) {
    L.push('');
    L.push(`## Held by PM (${held.length} — not in your queue)`);
    for (const h of held) L.push(`- **${h.company}** — ${h.contact}: ${h.reason}`);
  }
  L.push('');
  L.push('_Nothing sends until you act._');
  if (b.runSummary.gaps.length) {
    L.push('');
    L.push('<details><summary>Run gaps</summary>');
    L.push('');
    for (const g of b.runSummary.gaps) L.push(`- ${g}`);
    L.push('</details>');
  }
  return L.join('\n');
}
