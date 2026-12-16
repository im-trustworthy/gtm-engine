// Nightly step: PM Review + sign-off, PER PROSPECT (the PM is the operator-facing gate).
//
// Per-lead model: each prospect that has a QA-passed draft is signed off on its own, as soon as its
// chain reaches here (the orchestrator runs these concurrently, bounded by config.pipelineConcurrency).
// The PM agent judges THIS prospect against the company doc (claim traceability), voice/quality,
// channel/hook fit, and guardrails. Approved → its ticket advances to "Ready for Review" (the
// operator's queue) and it reaches the brief. Nothing reaches the operator without the PM's approval.

import { readFileSync } from 'node:fs';
import type { RunContext, QualifiedLead, Draft, ReviewedLead } from './types';
import { runAgent } from '../agents/run-agent';
import { wiringFor } from '../agents/tool-allowlist';
import { PmReviewResultSchema, type PmHoldCategory } from '../agents/schemas';
import { profilePath, readProfileDoc } from '../profile/index';
import type { Coordinator, HoldCategory } from '../orchestrator/coordinator';
import { draftsText } from '../orchestrator/ticket-lifecycle';
import { learningsViewFor } from './learnings-view';
import { gap, errMsg } from './util';

/** Map the PM's optional holdCategory to a board routing category ('other'/absent → generic 'pm-hold'). */
export function pmHoldToCategory(c?: PmHoldCategory): HoldCategory {
  return c && c !== 'other' ? c : 'pm-hold';
}

/** PM sign-off for ONE prospect that has QA-passed drafts. Advances its ticket PM Review → Ready. */
export async function reviewOne(ctx: RunContext, lead: QualifiedLead, passedDrafts: Draft[], coordinator: Coordinator): Promise<ReviewedLead> {
  const c = lead.contact;
  const ticketId = lead.ticketId ?? null;
  if (ticketId) await coordinator.transition(ticketId, 'PM Review');

  let verdict: { approved: boolean; reason: string; concerns: string[]; holdCategory?: PmHoldCategory } = {
    approved: false,
    reason: 'No PM verdict returned — held',
    concerns: [],
  };
  try {
    const companyDoc = readProfileDoc('company');
    let audiencesDoc = '';
    try {
      audiencesDoc = readProfileDoc('audiences');
    } catch (e) {
      ctx.runLog.push(gap('review', `Audiences doc not loaded: ${errMsg(e)}`));
    }
    const w = wiringFor('pm', ctx.creditAccountant);
    const input = JSON.stringify({
      task:
        'You are the PM. Review THIS prospect (sourcing, score, channel/hook, QA-passed drafts) and sign off. ' +
        'APPROVE only what is ready for the operator to send as-is: every claim traces to companyDoc, ' +
        'voice/quality is on, channel + hook fit the trigger, the trigger is CURRENT and FORWARD-relevant ' +
        '(for any cited ongoing relationship/partnership/integration/contract used as the why-now: HOLD with ' +
        'holdCategory="stale-trigger" when it is expired/lapsed/in its final term/absent from the partner\'s ' +
        'current channels, or — for a fast-moving launch/campaign/expansion — has had no development in ' +
        '~6-12 months; an old-but-still-in-force multi-year deal that is plausibly mid-term with no contrary ' +
        'signal is APPROVE, not HOLD. A true fact is not automatically a current why-now — present-tense ' +
        '"still deep in / you are partnered with" on a deal in its final term or absent from the partner\'s current ' +
        'channels is a HOLD), and all guardrails hold (no autonomous send, ' +
        'email only for A-tier, privacy/no personal data). Otherwise set approved=false with a clear reason + ' +
        'concerns, AND set holdCategory to the best fit: "hallucination" (a fabricated or untraceable claim), ' +
        '"unsupported-claim" (a claim that overreaches companyDoc), "stale-trigger" (the trigger is ' +
        'outdated, already concluded, OR a standing relationship/partnership/integration/contract that is expired, ' +
        'lapsed, unrenewed, expiring, in its final term, or no longer forward-active — true but not a current ' +
        'why-now), or "other". Nothing reaches the operator without your approval. Return ' +
        'exactly ONE verdict, for this apolloContactId.',
      prospect: {
        apolloContactId: c.apolloContactId,
        company: c.companyName,
        contact: `${c.firstName} ${c.maskedLastName}`,
        title: c.title,
        trigger: c.triggerSignal,
        // The SDR's verified evidence for this prospect: a specific claim backed here is sourced.
        triggerSourceUrl: c.triggerSourceUrl ?? null,
        sources: c.sources ?? [],
        tier: lead.tier,
        score: lead.score,
        channel: lead.assignedChannel,
        hook: lead.assignedHookId,
        drafts: passedDrafts,
      },
      companyDoc,
      // An audience figure is citable only to a prospect in that audience; without the doc the PM would
      // hold every such figure as unsupported.
      audiencesDoc,
      // PM is the police: its view ALWAYS carries every binding lesson (only plumbing ledgers drop).
      learnings: learningsViewFor('pm', ctx.learnings?.content ?? null, { enabled: ctx.config.scopedLearningsEnabled }),
      apolloPlaybook: ctx.apolloPlaybook?.content ?? null,
    });
    const r = await runAgent({
      agent: 'pm',
      input,
      resultSchema: PmReviewResultSchema,
      nowIso: ctx.nowIso,
      tools: w.tools,
      allowedToolNames: w.allowedToolNames,
      disallowedToolNames: w.disallowedToolNames,
      maxTurns: 16,
      onUsage: ctx.tokens.sink('review', 'pm'),
    });
    const v = r.verdicts.find((x) => x.apolloContactId === c.apolloContactId) ?? r.verdicts[0];
    if (v) verdict = { approved: v.approved, reason: v.reason, concerns: v.concerns, holdCategory: v.holdCategory };
  } catch (e) {
    ctx.runLog.push(gap('review', `PM review failed (${c.companyName}): ${errMsg(e)} — held`));
  }

  if (ticketId) {
    // The FINAL drafts the operator acts on (post-revision), with the Drafter's source links per
    // claim — this is the authoritative copy, not the first-pass Drafting comment.
    await coordinator.postWork(ticketId, 'Final draft(s) — for the operator', draftsText(passedDrafts));
    const detail = `${verdict.reason}${verdict.concerns.length ? `\nConcerns: ${verdict.concerns.join('; ')}` : ''}`;
    if (verdict.approved) {
      await coordinator.postWork(ticketId, 'PM — APPROVED ✅', detail);
      await coordinator.transition(ticketId, 'Ready for Review');
    } else {
      // Held: tag + comment + MOVE out of PM Review to the terminal bucket the PM chose, so nothing
      // strands in the WIP column. PM picks the claim label; 'other'/absent → a generic 'pm-hold' (Canceled).
      await coordinator.holdTicket(ticketId, pmHoldToCategory(verdict.holdCategory), 'PM — HELD ⛔', detail);
    }
  }

  return { lead, drafts: passedDrafts, ticketId, approved: verdict.approved, pmReason: verdict.reason, pmConcerns: verdict.concerns };
}
