// Nightly step: Draft (Drafter).
//
// Writes channel-appropriate outreach in the operator voice. Email = exactly 2 A/B variants
// (different subject + hook framing). Constrained to the proof bank (the company doc's proof
// points) — every draft lists proofClaimsUsed for QA to trace. In dry-run the Drafter returns
// draft OBJECTS and never calls Gmail (no staging here). Web allowed for per-prospect research.

import { readFileSync } from 'node:fs';
import type { RunContext, QualifiedLead, EnrichResult, DraftPackage, Draft, QaFlag, PriorTouch } from './types';
import { runAgent } from '../agents/run-agent';
import { wiringFor } from '../agents/tool-allowlist';
import { DraftResultSchema, RedraftResultSchema } from '../agents/schemas';
import { HOOK_CATALOG, canonicalizeHookId } from '../agents/hook-catalog';
import { profilePath, readProfileDoc } from '../profile/index';
import { learningsViewFor, homogeneousChannel } from './learnings-view';
import { cleanDashes, gap, recentHookIds } from './util';

/** The audiences doc is CONTEXT (audience angle grounding), not required to draft: a
 *  missing/unreadable file degrades to empty instead of crashing the phase. */
function safeReadAudiencesDoc(): string {
  try {
    return readProfileDoc('audiences');
  } catch {
    return '';
  }
}

/** Scrub a draft at the produce boundary: canonicalize its hook id (guarantees a catalog id reaches the
 *  DB/ab_log, logging any semantic/fallback collapse with the original) and strip the em-dash/double-hyphen
 *  "AI tell" from subject + body. Bound to ctx so the collapse gap reaches the run log → brief. */
const makeScrubDraft = (ctx: RunContext) => (d: Draft): Draft => {
  const c = canonicalizeHookId(d.hookId);
  if (c.method === 'semantic' || c.method === 'fallback') {
    ctx.runLog.push(gap('draft', `hook collapsed: '${c.original}' -> '${c.id}' (${c.method})`));
  }
  return { ...d, hookId: c.id, subject: d.subject ? cleanDashes(d.subject) : d.subject, body: cleanDashes(d.body) };
};

export async function draft(ctx: RunContext, leads: QualifiedLead[], enrichResult: EnrichResult): Promise<DraftPackage[]> {
  const w = wiringFor('drafter', ctx.creditAccountant);
  const companyDoc = readProfileDoc('company');
  const voiceDoc = readProfileDoc('voice');
  const audiencesDoc = safeReadAudiencesDoc();
  const enrichedIds = new Set(enrichResult.enriched.map((e) => e.apolloContactId));

  const input = JSON.stringify({
    task:
      'Draft channel-appropriate outreach in the operator voice (confident, concise, value-first, zero ' +
      'preamble, no overselling). Lead with the prospect trigger, map ONE seller capability from companyDoc to ' +
      'their KPI, ONE low-friction CTA. EMAIL = exactly the configured number of A/B variants (different subject + hook ' +
      'framing). Email is plain-text, one idea, no attachments, no link-heavy footers, no spam language. ' +
      'NEVER use a seller claim absent from companyDoc; list proofClaimsUsed for each draft. ' +
      'CRITICAL — DO NOT FABRICATE FACTS ABOUT THE PROSPECT. For every SPECIFIC prospect fact you assert ' +
      '(product/title names, campaign taglines, launch dates, partnerships, figures), you MUST back it with a ' +
      "real URL — from the lead's `sources` below OR your own WebSearch — and RECORD it in that draft's " +
      '`prospectSources` as {claim, url}. QA accepts a specific prospect claim ONLY if it is backed by a URL in ' +
      'prospectSources or the lead sources; an unbacked specific is bounced. Example: a draft mentioning their ' +
      'new CRM migration MUST include prospectSources [{"claim":"migrating to a new CRM this quarter",' +
      '"url":"https://<the real page you found>"}]. If you cannot find a real URL, GENERALIZE truthfully ("your ' +
      'recent growth", "your new go-to-market push") and add no source — do NOT assert an unsourced specific. Never ' +
      'reuse email copy verbatim on social. CHANNEL LENGTH: a LinkedIn message MUST be 300 characters or fewer ' +
      '(a hard LinkedIn limit) — tight, one idea + one CTA; X is shorter still. You also have budgeted Apollo tools (apollo_company_search, ' +
      'apollo_org_enrich, apollo_news_search) to verify a specific prospect fact when web search is thin — the ' +
      '`apolloPlaybook` field documents them; they refuse once the credit budget is exhausted, so spend ' +
      'deliberately. FRESH HOOK: prefer a hook framing NOT in `recentHooksUsed` (hooks the team used in recent ' +
      'runs) — vary the angle so the team does not repeat itself. PROVEN HOOKS: `hookPerformance` lists real ' +
      'reply rates per hook — lean toward angles that have earned replies (but weight low-sample rates lightly, ' +
      'and never repeat a hook from recentHooksUsed for the same prospect). PER-PROSPECT FRESH HOOK: each ' +
      "lead carries `hooksUsedForContact` — the hook ids THIS prospect has ALREADY received on a prior touch; " +
      'for a follow-up you MUST pick a hook framing NOT in that list (a genuinely new angle, never a re-run of ' +
      'a hook they already saw). FOLLOW-UP NO-REPEAT: each lead also carries `priorTouches` — the actual ' +
      'subject/body/hook of every touch already SENT in this thread. A follow-up must READ them and NOT restate ' +
      'them: the company intro/boilerplate (the one-line "we\'re the/a …" seller description) appears ONCE per ' +
      'thread (Touch-1) and must NOT be repeated; do not recycle Touch-1\'s sentences, its proof stat, or its ' +
      'hook framing. Add something NEW. VALUE LADDER for the new touch, in order: (1) an unused hook + a ' +
      'genuinely new angle/proof point tied to the prospect; (2) a new development or a DIFFERENT proof point ' +
      'from companyDoc mapped to their world; (3) if neither exists, write an honest short NUDGE — 2–3 ' +
      'sentences that reference the prior note, add NO new claims and NO manufactured value, and ask if it is ' +
      'worth a look. An honest nudge is PREFERRED over inventing novelty or re-pitching Touch-1. NEVER fabricate ' +
      'a new value point to seem fresh. HOOK ID: set each draft\'s hookId ' +
      'to the EXACT id from `hookCatalog` that matches the angle you use (normally the lead\'s assignedHookId) — ' +
      'do NOT invent a new id or re-slugify a label. PUNCTUATION: write in plain ' +
      'punctuation — do NOT use em-dashes or double-hyphens (— or --); use commas, periods, or a single spaced hyphen. ' +
      'AUDIENCES DOC (the `audiencesDoc` field): the seller\'s audience segments — roles, pain points, ' +
      'triggers, what each audience wants to hear. Match the lead to the closest audience section and let it ' +
      'sharpen the angle (their real pain point, why the seller\'s offer is the fix). An audience STAT (any figure ' +
      'in audiencesDoc) is citable ONLY when the lead is in that SAME audience — never quote one audience\'s ' +
      'number to a prospect in another; no matching section ⇒ reason by analogy, never cite its numbers. UNLIKE ' +
      'other prospect facts, an audience stat needs NO `prospectSources` entry — its grounding is ' +
      '`audiencesDoc` itself and QA checks it against that doc directly, not against `prospectSources`. ' +
      'Just make the audience match obvious in the body copy (name the audience or its pain point) so QA can verify it.',
    emailAbVariants: ctx.config.emailAbVariantsCount,
    hookCatalog: HOOK_CATALOG,
    recentHooksUsed: recentHookIds(ctx.recentMemory),
    hookPerformance: ctx.hookPerformance,
    leads: leads.map((l) => ({
      apolloContactId: l.contact.apolloContactId,
      firstName: l.contact.firstName,
      company: l.contact.companyName,
      title: l.contact.title,
      channel: l.assignedChannel,
      hookId: l.assignedHookId,
      trigger: l.contact.triggerSignal,
      triggerSourceUrl: l.contact.triggerSourceUrl ?? null,
      sources: l.contact.sources ?? [],
      icpFit: l.contact.icpFitRationale,
      emailRevealed: enrichedIds.has(l.contact.apolloContactId),
      hooksUsedForContact: l.hooksUsedForContact ?? [], // per-contact fresh-hook exclusion (empty for Touch-1)
      // The already-SENT touches in this thread, so a follow-up NEVER repeats the
      // company intro / prior hook / prior sentences. Empty for a net-new Touch-1 (no thread yet).
      priorTouches: (l.priorTouches ?? []).map((t) => ({ touchNumber: t.touchNumber, channel: t.channel, hookId: t.hookId, subject: t.subject, body: t.body })),
    })),
    companyDoc,
    voiceDoc,
    // The operator signs every draft (GTM_OPERATOR_NAME). Empty: sign off as voiceDoc shows.
    signOffName: ctx.config.operatorName.trim() || null,
    audiencesDoc,
    // The Drafter's scoped slice; the channel opt is set ONLY when this batch is single-channel
    // (a mixed batch widens to every channel-scoped lesson — absence widens, never narrows).
    learnings: learningsViewFor('drafter', ctx.learnings?.content ?? null, {
      enabled: ctx.config.scopedLearningsEnabled,
      channel: homogeneousChannel(leads.map((l) => l.assignedChannel)),
    }),
    apolloPlaybook: ctx.apolloPlaybook?.content ?? null,
  });

  const { packages } = await runAgent({
    agent: 'drafter',
    input,
    resultSchema: DraftResultSchema,
    nowIso: ctx.nowIso,
    tools: w.tools,
    allowedToolNames: w.allowedToolNames,
    disallowedToolNames: w.disallowedToolNames,
    maxTurns: 50,
    onUsage: ctx.tokens.sink('draft', 'drafter'),
  });
  const scrubDraft = makeScrubDraft(ctx);
  return packages.map((p) => ({ ...p, drafts: p.drafts.map(scrubDraft) }));
}

/**
 * Generate ONE follow-up touch (Touch-N) for a stored contact, reusing the real draft() agent.
 * A follow-up is a SINGLE email variant (not A/B) and must avoid every hook the prospect has already seen
 * (per-contact fresh hook — passed as the lead's hooksUsedForContact). The code OWNS the touch axis:
 * isFollowup + touchNumber are STAMPED here, not trusted from the agent (the agent only writes the body and
 * picks a fresh hook). No staging/Gmail here — the scheduler stages via the existing approval path (Phase B).
 */
export async function draftFollowup(
  ctx: RunContext,
  lead: QualifiedLead,
  enrichResult: EnrichResult,
  opts: { touchNumber: number; excludeHooks: string[]; priorTouches?: PriorTouch[] },
): Promise<DraftPackage[]> {
  // A follow-up is Touch-2+ by definition. touch_number=1 with isFollowup=true would collide with (and
  // silently clobber) the prospect's Touch-1 row on the 0013 identity index (is_followup ⟺ touch_number>1).
  // Enforce the invariant at this generation boundary so a miswired scheduler can never produce that draft.
  if (!Number.isInteger(opts.touchNumber) || opts.touchNumber < 2) {
    throw new Error(`draftFollowup: touchNumber must be an integer >= 2 (got ${opts.touchNumber}) — a follow-up cannot share Touch-1's identity`);
  }
  const followupCtx: RunContext = { ...ctx, config: { ...ctx.config, emailAbVariantsCount: 1 } };
  // Thread the already-SENT touches into the lead so the Drafter never repeats prior-touch copy.
  // Prefer opts.priorTouches, else fall back to whatever the caller already put on the lead (single source of
  // truth — QA reads lead.priorTouches, so this keeps the Drafter and QA from ever seeing different threads).
  const followupLead: QualifiedLead = { ...lead, hooksUsedForContact: opts.excludeHooks, priorTouches: opts.priorTouches ?? lead.priorTouches ?? [] };
  const packages = await draft(followupCtx, [followupLead], enrichResult);
  // Stamp the touch axis AND a DETERMINISTIC variantId (a follow-up is single-variant by construction). The
  // persisted identity (drafts_identity_uidx = contact,channel,variant_id,touch_number) must not depend on the
  // model's free-form variantId — else a retry / concurrent run that re-generates Touch-N with a different
  // model id would INSERT a duplicate row instead of overwriting. `followup-t<N>` makes the upsert idempotent.
  return packages.map((p) => ({
    ...p,
    drafts: p.drafts.map((d) => ({ ...d, isFollowup: true, touchNumber: opts.touchNumber, variantId: `followup-t${opts.touchNumber}` })),
  }));
}

// ── Revision pass (one-revision loop) ──
// QA bounces craft issues back here ONCE. The Drafter REVISES each flagged draft to address the
// specific QA reason (not a from-scratch regen, not a re-emit), preserving the draft's identity
// (apolloContactId/channel/variantId/isFollowup) so the caller can map the result back and re-QA.

export async function redraft(
  ctx: RunContext,
  revisions: QaFlag[],
  leadById: Map<string, QualifiedLead>,
  originalPackages: DraftPackage[],
): Promise<Draft[]> {
  if (revisions.length === 0) return [];
  const w = wiringFor('drafter', ctx.creditAccountant);
  const companyDoc = readProfileDoc('company');
  const voiceDoc = readProfileDoc('voice');
  const audiencesDoc = safeReadAudiencesDoc();
  const pkgByContact = new Map(originalPackages.map((p) => [p.apolloContactId, p]));

  const input = JSON.stringify({
    task:
      'REVISE each draft below to FIX the issue in qaReason. Do NOT regenerate from scratch and do NOT merely ' +
      're-emit the same copy — keep what works and address the specific problem. The operator voice (confident, ' +
      'concise, value-first, zero preamble, no overselling). Stay strictly within the proof bank ' +
      '(companyDoc); never use a claim absent from it; list proofClaimsUsed. NEVER fabricate prospect ' +
      'facts — for any specific prospect detail (product/title, tagline, date, partnership, figure) you keep, ' +
      "back it with a real URL (lead sources or your WebSearch) and record it in `prospectSources` {claim, " +
      'url}; otherwise GENERALIZE truthfully and drop the specific. The most common QA reason is an UNSOURCED ' +
      'specific — fix it by sourcing it into prospectSources or generalizing. Preserve apolloContactId, ' +
      'channel, variantId, and isFollowup EXACTLY — change only ' +
      'subject/body/proofClaimsUsed. For email, keep this variant genuinely different from its A/B sibling ' +
      '(siblingDrafts). FOLLOW-UP FIXES: if the flawed draft is a follow-up (isFollowup) and the qaReason is a ' +
      'repeat / re-intro / reused-hook, use `priorTouches` (the SENT thread) to see exactly what NOT to restate ' +
      '— drop the company intro/proof stat/hook already used and add a genuinely new angle, or an honest short ' +
      'nudge that references the prior note and adds no new claims. PUNCTUATION: plain punctuation only — no ' +
      'em-dashes or double-hyphens (— or --). AUDIENCES DOC (`audiencesDoc`): the seller\'s audience ' +
      'segments — usable to sharpen a lead\'s angle, but any audience stat you keep is citable ' +
      'ONLY when the lead is in that SAME audience. Return exactly one revised draft per input item in `drafts`.',
    revisions: revisions.map((r) => {
      const lead = leadById.get(r.draft.apolloContactId);
      const siblingDrafts = (pkgByContact.get(r.draft.apolloContactId)?.drafts ?? []).filter(
        (d) => d.variantId !== r.draft.variantId,
      );
      return {
        qaReason: r.reason,
        flawedDraft: r.draft,
        siblingDrafts,
        lead: lead
          ? {
              firstName: lead.contact.firstName,
              company: lead.contact.companyName,
              title: lead.contact.title,
              channel: lead.assignedChannel,
              hookId: lead.assignedHookId,
              trigger: lead.contact.triggerSignal,
              triggerSourceUrl: lead.contact.triggerSourceUrl ?? null,
              sources: lead.contact.sources ?? [],
              icpFit: lead.contact.icpFitRationale,
              // The SENT thread + hooks already used, so a follow-up revision can actually fix
              // a repeat/reused-hook flag (empty for a Touch-1 revision).
              hooksUsedForContact: lead.hooksUsedForContact ?? [],
              priorTouches: (lead.priorTouches ?? []).map((t) => ({ touchNumber: t.touchNumber, channel: t.channel, hookId: t.hookId, subject: t.subject, body: t.body })),
            }
          : null,
      };
    }),
    companyDoc,
    voiceDoc,
    // The operator signs every draft (GTM_OPERATOR_NAME). Empty: sign off as voiceDoc shows.
    signOffName: ctx.config.operatorName.trim() || null,
    audiencesDoc,
    // The Drafter's scoped slice; channel from the flagged drafts when single-channel (else widened).
    learnings: learningsViewFor('drafter', ctx.learnings?.content ?? null, {
      enabled: ctx.config.scopedLearningsEnabled,
      channel: homogeneousChannel(revisions.map((r) => r.draft.channel)),
    }),
    apolloPlaybook: ctx.apolloPlaybook?.content ?? null,
    recentHooksUsed: recentHookIds(ctx.recentMemory),
  });

  const { drafts } = await runAgent({
    agent: 'drafter',
    input,
    resultSchema: RedraftResultSchema,
    nowIso: ctx.nowIso,
    tools: w.tools,
    allowedToolNames: w.allowedToolNames,
    disallowedToolNames: w.disallowedToolNames,
    maxTurns: 40,
    onUsage: ctx.tokens.sink('draft', 'drafter'),
  });
  const scrubDraft = makeScrubDraft(ctx);
  return drafts.map(scrubDraft);
}
