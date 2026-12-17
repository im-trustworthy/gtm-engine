// Nightly step: QA (QA Analyst).
//
// Validates every draft: seller-claim accuracy traceable to the proof bank (the company doc), PROSPECT-fact
// traceability (no invented product/campaign/date claims), voice match, channel-appropriateness +
// length, real personalization, fresh follow-up hook, genuinely-different A/B variants.
// Returns passed / flagged / revisionRequests + a plain-language `summary` of the work (posted on the
// ticket). Code-level guardrails (cap, suppression, no-send) remain authoritative regardless.

import { readFileSync } from 'node:fs';
import type { RunContext, DraftPackage, QaResult, QaFlag, QaLead, Draft } from './types';
import { runAgent } from '../agents/run-agent';
import { wiringFor } from '../agents/tool-allowlist';
import { QaResultSchema } from '../agents/schemas';
import { profilePath, readProfileDoc } from '../profile/index';
import { learningsViewFor } from './learnings-view';
import { gap, errMsg, recentHookIds, draftKey } from './util';

export async function qa(ctx: RunContext, packages: DraftPackage[], leads: QaLead[] = []): Promise<QaResult> {
  const w = wiringFor('qa', ctx.creditAccountant);
  const companyDoc = readProfileDoc('company');
  const voiceDoc = readProfileDoc('voice');
  // CRITICAL: without this, QA has no way to tell a legitimate, audience-matched stat from an
  // unsupported claim and would strike it. CONTEXT-availability only (not a hard dependency) — a
  // missing/unreadable file degrades to empty instead of crashing the phase.
  let audiencesDoc = '';
  try {
    audiencesDoc = readProfileDoc('audiences');
  } catch (e) {
    ctx.runLog.push(gap('qa', `Audiences doc not loaded: ${errMsg(e)}`));
  }

  // What the Drafter was allowed to assert about each prospect — QA checks every prospect-fact claim
  // in a draft against this (a specific claim with no backing source is not sendable). priorTouches is
  // the actual thread (subjects/bodies/hooks of every SENT touch) so QA can (i) catch a follow-up that
  // repeats a prior touch's intro/hook/sentences and (ii) ground any claim about the
  // conversation/relationship ("as we discussed") in real thread text.
  const prospectContext = leads.map((l) => ({
    apolloContactId: l.contact.apolloContactId,
    company: l.contact.companyName,
    trigger: l.contact.triggerSignal,
    triggerSourceUrl: l.contact.triggerSourceUrl ?? null,
    sources: l.contact.sources ?? [],
    priorTouches: (l.priorTouches ?? []).map((t) => ({ touchNumber: t.touchNumber, channel: t.channel, hookId: t.hookId, subject: t.subject, body: t.body })),
  }));

  // Every prospectSources URL the SDR did not hand over. QA must fetch each one; code (below) bounces any
  // passed draft whose unverified URL QA did not fetch and confirm.
  const sourceChecks = unverifiedProspectSources(packages, leads);
  const fetched = new Set<string>();

  const input = JSON.stringify({
    task:
      'QA every draft. For EACH draft decide PASS, REVISE, or FLAG. DEFAULT a fixable problem to REVISE: return ' +
      'it in revisionRequests as {draft, reason} naming the EXACT fix, so the Drafter gets ONE pass. Reserve ' +
      '`flagged` only for a draft that cannot be salvaged in one revision (an unfixable hard guardrail breach). ' +
      'Checks: (a) SELLER CLAIMS — every capability claim or number traces to companyDoc (reject ' +
      'untraceable/inflated seller claims); a draft citing a seller figure not in the doc is REVISE. This covers ' +
      'POSITIONING statements and brand analogies too, not only numbers — reject any seller positioning/' +
      'comparison NOT grounded in the doc (a positioning line or analogy that companyDoc itself uses IS ' +
      'grounded, so allow it; reject only ungrounded ones). (a2) AUDIENCE STATS — a draft may also cite a ' +
      'prospect-AUDIENCE stat (role, pain, buying behavior) FROM ' +
      '`audiencesDoc`, but ONLY when TWO things both hold: the number appears verbatim in that doc, AND ' +
      'the prospect matches the audience section it came from. A number from `audiencesDoc` used ' +
      'for a prospect in a DIFFERENT audience is an unsupported claim exactly like an untraceable seller figure — ' +
      'REVISE (cut the mismatched stat or generalize). No matching section in the doc ⇒ any number offered ' +
      'as an "audience" stat is unsupported — REVISE. (b) PROSPECT ' +
      'FACTS (just as important) — any SPECIFIC claim about the prospect\'s own world (a named product/title, ' +
      'campaign, tagline, launch date, partnership, or figure) must be backed by a real URL EITHER in the ' +
      "draft's `prospectSources` (the Drafter's own verification) OR in prospectContext.sources. A " +
      '`prospectSources` URL that is NOT in prospectContext (sources or triggerSourceUrl) is listed in ' +
      '`sourceChecks`: WebFetch each listed URL and return one `sourceVerdicts` entry per ref, ' +
      '{ref, supportsClaim, note}, with supportsClaim true ONLY when the fetched page itself states the claim. ' +
      'Code holds back any draft whose listed URL you did not fetch or did not confirm, so do not PASS it on ' +
      'the Drafter\'s word. A claim backed by prospectContext, or by a sourceChecks URL you confirmed, ' +
      'PASSES (b). ONLY a specific claim with NO backing ' +
      'URL in either place is REVISE (generalize or cite a source). Vague/general references ("your recent ' +
      'growth", "your new go-to-market push") need no source. CARVE-OUT: an audience stat whose grounding ' +
      'is `audiencesDoc` is governed by check (a2) ALONE — do NOT additionally require a `prospectSources` ' +
      'URL for it; a2\'s verbatim+audience-match test is its complete sourcing requirement, not a gap check (b) ' +
      'also has to close. ' +
      '(b2) SIGNAL CURRENCY — a claim being TRUE and sourced is NOT enough; a cited trigger must also be ' +
      'CURRENT. If a draft cites an ongoing relationship/partnership/integration/contract in the PRESENT TENSE or ' +
      'as the why-now ("you are partnered with", "still deep in", "your partnership shows"), REVISE it (soften to past ' +
      'tense — "your history with that partner" — or generalize) when you can SEE the relationship is expired / non-' +
      "renewed / in its final term / absent from the partner's current channels, OR its latest source " +
      'predates the recency bar for its TYPE and a quick WebSearch/apollo_news_search cannot confirm it is ' +
      'still live. Use the SAME per-type horizon as sourcing/qualify: fast-moving signals (launch/' +
      'campaign/expansion) need a source within ~6 months; for a mid-term long-horizon deal (a multi-year ' +
      'contract or platform commitment) an original-announcement URL with no contrary signal is sufficient — do NOT ' +
      'REVISE a plausibly-mid-term deal merely because its founding source is over a year old. Treat a multi-' +
      'year relationship as having a lifecycle (active/expiring/lapsed/non-renewed), NOT a one-time event — ' +
      'the date/freshness checks only catch PAST events framed as upcoming, so SEPARATELY judge whether an ' +
      'ongoing relationship is still live. (c) voice match; (d) channel-appropriate + ' +
      'length — a LinkedIn message MUST be 300 characters or fewer (a hard limit; code enforces it, so flag a ' +
      'longer LinkedIn draft to REVISE); (e) real personalization, not mail-merge; (f) no spam triggers / risky links / attachments; ' +
      '(g) FRESH HOOK on follow-ups — a draft whose hookId (or hook framing) already appears in this prospect\'s ' +
      '`prospectContext.priorTouches` (the hooks ALREADY sent to THIS contact) is a repeat: REVISE and name an ' +
      'unused angle. This is per-CONTACT, not merely recentHooksUsed. (g2) FOLLOW-UP NO-REPEAT — when ' +
      '`prospectContext.priorTouches` is non-empty, compare this draft against those SENT touches: a follow-up ' +
      'that re-introduces the company / restates the boilerplate (the one-line "we\'re the/a …" seller ' +
      'description) already used in Touch-1, recycles Touch-1\'s proof stat or its sentences, or re-pitches the ' +
      'same idea is a REPEAT — REVISE (say what to drop; an honest short nudge that adds nothing new is fine, a ' +
      'restated Touch-1 is not). (g3) CONVERSATION FABRICATION — any claim about the THREAD or RELATIONSHIP ' +
      '("as we discussed", "following up on our call", "the campaign we ran for you", implied past ' +
      'collaboration) must be grounded in the actual `priorTouches` text or companyDoc; if the thread is ' +
      'cold outreach with no reply and no such history exists, the claim is FABRICATED — FLAG it (unfixable ' +
      'premise) or REVISE to a truthful framing. (h) email A/B variants are genuinely different. Prefer revisionRequests ' +
      'over flagged whenever a single fix makes the draft sendable. ALSO return `summary`: 2–4 plain sentences ' +
      'on what you checked and found for this prospect (what passed, what you sent back and why) — it is posted ' +
      'on the ticket for the operator to read. You MAY corroborate a single borderline prospect claim with ' +
      'WebSearch or a budgeted Apollo tool (apollo_org_enrich / apollo_news_search; see the `apolloPlaybook` ' +
      'field) — sparingly, only when it decides PASS vs REVISE; the tools refuse once the credit budget is spent. ' +
      'VOICE: check each draft against voiceDoc (tone/structure), not just the rules. FRESH HOOK (check g): a ' +
      'follow-up or repeat-company draft must use a hook NOT already sent to this contact (`prospectContext.' +
      'priorTouches`) and NOT in `recentHooksUsed`; flag a stale repeat for REVISE.',
    companyDoc,
    voiceDoc,
    audiencesDoc,
    prospectContext,
    packages,
    sourceChecks: sourceChecks.map((c) => ({ ref: c.ref, apolloContactId: c.apolloContactId, channel: c.channel, variantId: c.variantId, claim: c.claim, url: c.url })),
    // QA is the police: its view ALWAYS carries every binding lesson (only plumbing ledgers drop).
    learnings: learningsViewFor('qa', ctx.learnings?.content ?? null, { enabled: ctx.config.scopedLearningsEnabled }),
    apolloPlaybook: ctx.apolloPlaybook?.content ?? null,
    recentHooksUsed: recentHookIds(ctx.recentMemory),
  });

  const result = await runAgent({
    agent: 'qa',
    input,
    resultSchema: QaResultSchema,
    nowIso: ctx.nowIso,
    tools: w.tools,
    allowedToolNames: w.allowedToolNames,
    disallowedToolNames: w.disallowedToolNames,
    maxTurns: 30,
    onUsage: ctx.tokens.sink('qa', 'qa'),
    onToolUse: (name, toolInput) => {
      if (name !== 'WebFetch') return;
      const url = (toolInput as { url?: unknown } | null)?.url;
      const n = typeof url === 'string' ? normalizeSourceUrl(url) : null;
      if (n) fetched.add(n);
    },
  });
  // QA judges drafts; it never writes them. Pin every verdict to the Drafter's own copy first, then hold back
  // any draft resting on a source nobody checked, then deterministically enforce the LinkedIn char limit
  // (the agent's length judgment is unreliable for exact counts). An over-limit LinkedIn draft never reaches
  // `passed`.
  const pinned = pinToSubmittedDrafts(result, packages);
  return enforceLinkedinLength(enforceSourceVerification(pinned, sourceChecks, fetched), ctx.config.linkedinMaxChars);
}

/** A URL reduced for comparison: lower-case host without `www.`, no fragment, no trailing slash, and
 *  http and https treated alike. The path and query are kept as written. Null for anything that is not
 *  an http(s) URL. */
export function normalizeSourceUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const port = u.port ? `:${u.port}` : '';
  const path = u.pathname.replace(/\/+$/, '');
  return `${host}${port}${path}${u.search}`;
}

/** A prospectSources entry the SDR did not supply, which QA must fetch before the draft can pass. */
export interface SourceCheck {
  ref: string;
  draftKey: string;
  apolloContactId: string;
  channel: string;
  variantId: string;
  claim: string;
  url: string;
}

/** Every `prospectSources` URL in the packages that is not among the same lead's SDR `sources` or its
 *  `triggerSourceUrl`, compared after normalizeSourceUrl. A URL that cannot be parsed is always listed.
 *  Each entry gets a ref (S1, S2, …) for QA to answer against. Pure. */
export function unverifiedProspectSources(packages: DraftPackage[], leads: QaLead[]): SourceCheck[] {
  const known = new Map<string, Set<string>>();
  for (const l of leads) {
    const set = known.get(l.contact.apolloContactId) ?? new Set<string>();
    for (const u of [...(l.contact.sources ?? []).map((s) => s.url), l.contact.triggerSourceUrl ?? '']) {
      const n = normalizeSourceUrl(u);
      if (n) set.add(n);
    }
    known.set(l.contact.apolloContactId, set);
  }
  const checks: SourceCheck[] = [];
  for (const p of packages) {
    for (const d of p.drafts) {
      for (const src of d.prospectSources ?? []) {
        const n = normalizeSourceUrl(src.url);
        if (n && known.get(d.apolloContactId)?.has(n)) continue;
        checks.push({
          ref: `S${checks.length + 1}`,
          draftKey: draftKey(d),
          apolloContactId: d.apolloContactId,
          channel: d.channel,
          variantId: d.variantId,
          claim: src.claim,
          url: src.url,
        });
      }
    }
  }
  return checks;
}

/** Send a PASSED draft back for revision when any of its `sourceChecks` URLs was not fetched by QA in this
 *  pass, has no verdict, or was judged not to support the claim. The reason starts "Unverified source",
 *  which the board files as `unsupported-claim`. Flags and revision requests are left as they are. Pure. */
export function enforceSourceVerification(result: QaResult, checks: SourceCheck[], fetched: ReadonlySet<string>): QaResult {
  if (checks.length === 0) return result;
  const verdicts = new Map((result.sourceVerdicts ?? []).map((v) => [v.ref, v]));
  const problems = new Map<string, string[]>();
  for (const c of checks) {
    const n = normalizeSourceUrl(c.url);
    const v = verdicts.get(c.ref);
    let why: string | null = null;
    if (!n || !fetched.has(n)) why = `${c.url} was not fetched to confirm "${c.claim}"`;
    else if (!v) why = `no verdict for ${c.url} ("${c.claim}")`;
    else if (!v.supportsClaim) why = `${c.url} does not support "${c.claim}"${v.note ? ` (${v.note})` : ''}`;
    if (why) problems.set(c.draftKey, [...(problems.get(c.draftKey) ?? []), why]);
  }
  if (problems.size === 0) return result;
  const bounced = result.passed.filter((d) => problems.has(draftKey(d)));
  if (bounced.length === 0) return result;
  return {
    ...result,
    passed: result.passed.filter((d) => !problems.has(draftKey(d))),
    revisionRequests: [
      ...result.revisionRequests,
      ...bounced.map((d) => ({
        draft: d,
        reason: `Unverified source: ${problems.get(draftKey(d))!.join('; ')}. Cite a URL from the lead's sources, or generalize the claim.`,
        guardrail: 'unverified-source',
      })),
    ],
  };
}

/** Replace each draft in QA's verdict with the exact draft that was submitted for review, matched by
 *  draftKey. QA reads untrusted pages, so a `passed` draft whose text QA rewrote, or one it invented, must
 *  never reach the operator or Gmail unreviewed. A passed draft with no submitted match is moved to
 *  `flagged` (reason `qa-fail`); unmatched flags and revision requests are dropped. Pure. */
export function pinToSubmittedDrafts(result: QaResult, packages: DraftPackage[]): QaResult {
  const submitted = new Map<string, Draft>();
  for (const p of packages) for (const d of p.drafts) submitted.set(draftKey(d), d);
  const seen = new Set<string>();
  const passed: Draft[] = [];
  const unknown: QaFlag[] = [];
  for (const d of result.passed) {
    const k = draftKey(d);
    const original = submitted.get(k);
    if (!original) {
      unknown.push({ draft: d, reason: 'QA returned a draft that was not submitted for review', guardrail: 'qa-fail' });
      continue;
    }
    if (seen.has(k)) continue;
    seen.add(k);
    passed.push(original);
  }
  const pin = (flags: QaFlag[]): QaFlag[] =>
    flags.flatMap((f) => {
      const original = submitted.get(draftKey(f.draft));
      return original ? [{ ...f, draft: original }] : [];
    });
  return {
    ...result,
    passed,
    flagged: [...pin(result.flagged), ...unknown],
    revisionRequests: pin(result.revisionRequests),
  };
}

/** Bounce any LinkedIn draft QA PASSED that exceeds `maxChars` to `revisionRequests` (the
 *  Drafter shortens it on the one-revision path; the per-lead path holds it) — so an over-length LinkedIn
 *  message never reaches `passed` / the operator. Pure + idempotent: it runs on the first QA AND the re-QA,
 *  so a still-too-long revision can't slip through. Email/X drafts are untouched. */
export function enforceLinkedinLength(result: QaResult, maxChars: number): QaResult {
  // body.length is UTF-16 code units — a deliberately CONSERVATIVE bound (an emoji counts as 2), so it can
  // only bounce a borderline draft LinkedIn would have accepted, never let through one it rejects. Don't "fix".
  const over = (d: { channel: string; body: string }): boolean => d.channel === 'linkedin' && d.body.length > maxChars;
  const bounced = result.passed.filter(over);
  if (bounced.length === 0) return result;
  return {
    ...result,
    passed: result.passed.filter((d) => !over(d)),
    revisionRequests: [
      ...result.revisionRequests,
      ...bounced.map((d) => ({
        draft: d,
        reason: `LinkedIn message is ${d.body.length} characters; LinkedIn caps at ${maxChars}. Shorten to one idea + one CTA (keep the hook + the prospect trigger), drop greeting filler.`,
        guardrail: 'linkedin-length',
      })),
    ],
  };
}
