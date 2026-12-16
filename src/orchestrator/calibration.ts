// Apollo calibration controller (interaction layer) — on-demand, Phase-A-safe, NO send path.
//
// Runs PRACTICE agents that exercise Apollo's endpoints with safe queries, observe how each behaves, and
// submit structured findings → a single PENDING apollo_playbook version. The operator approves it (a flag
// flip) before it is injected into every agent's prompt, so the whole team becomes expert at Apollo.
//
// Cadence: run once to seed v1, approve it, then ~monthly or when Apollo behavior changes — NOT a nightly
// phase (it spends credits and the API rarely changes day-to-day).
//
// SAFETY: assertAgentAuth() first (refuses a run whose Claude credentials don't match GTM_AUTH_MODE). Spend is bounded by a
// dedicated calibration budget (subset of the monthly cap) AND the per-run ceiling, enforced by the
// CreditAccountant. --dry-run forces the budget to 0 → agents exercise only free People Search, spend
// nothing, and still write a pending (uninjected) version. No send tool is reachable.

import type { Config } from '../config';
import { assertAgentAuth } from '../guardrails/index';
import { runAgent } from '../agents/run-agent';
import { wiringFor } from '../agents/tool-allowlist';
import { CreditAccountant } from '../agents/credit-accountant';
import { CalibrationFindingsSchema, PlaybookContentSchema, ConsolidationProposalSchema } from '../agents/schemas';
import { appendPlaybook, getMaxPlaybookVersion, approvePlaybookVersion, getActiveLearnings, appendLearningsWithRetry, getRecentDraftEdits } from '../integrations/supabase';
import { findIssueByTitle } from '../integrations/linear';
import { Coordinator } from './coordinator';
import { strategyId } from '../pipeline/strategy-id';

const CALIBRATION_BUDGET = Math.max(0, Number(process.env.GTM_CALIBRATION_CREDITS ?? 60));

// Endpoint families — one practice agent per family keeps each call bounded (like qualify's per-segment calls).
const FAMILIES: Array<{ key: string; label: string; focus: string }> = [
  {
    key: 'people_search',
    label: 'People Search (free baseline)',
    focus: 'apollo_people_search — the FREE sourcing endpoint. Exercise the WHO filters (titles/seniority/' +
      'location) and the why-now signal filters (funding, hiring/job titles, founded-year, headcount growth, ' +
      'technographic, organization_domains for name→people). Document which params actually narrow results and ' +
      'what the masked-name/has_email contract looks like.',
  },
  {
    key: 'company_search',
    label: 'Company Search (name→domain)',
    focus: 'apollo_company_search — resolve a COMPANY NAME to its domain + org id + firmographics. This is the ' +
      'name→domain resolver. Document q_organization_name behavior, what firmographic fields come back, and how ' +
      'reliable the top match is.',
  },
  {
    key: 'org_intel',
    label: 'Org intel (enrich / info / jobs)',
    focus: 'apollo_org_enrich (by domain), apollo_org_info (by org id from company_search), apollo_org_jobs ' +
      '(hiring signal by org id). Document what firmographics/signals each returns and how they differ.',
  },
  {
    key: 'news',
    label: 'News search (why-now)',
    focus: 'apollo_news_search — recent news for why-now signals (by keywords and/or org ids). Document the ' +
      'result shape and how to target an org.',
  },
  {
    key: 'people_match',
    label: 'Email match (reveal)',
    focus: 'apollo_email_match — reveal a contact email by Apollo contact id (1 credit). To test it, first get a ' +
      'real apollo contact id from a free apollo_people_search, then match ONE. Document the cost behavior ' +
      '(matched vs not) and the result shape. Do NOT put any real email in your findings — shapes only.',
  },
];

export interface CalibrationSummary {
  mode: 'live' | 'dry-run';
  familiesRun: string[];
  endpointsDocumented: number;
  creditsSpent: number;
  pendingVersion: number | null;
  /** One line about the consolidation proposal pass (null = flag off / nothing proposed). */
  consolidationNote: string | null;
  gaps: string[];
  markdown: string;
}

// ── Lesson consolidation proposal (flag GTM_LEARNINGS_CONSOLIDATION, default off) ──

/** Minimum live coaching entries before a proposal pass is worth an Analyst call. A merge needs ≥2
 *  citations by schema, so below 2 there is structurally nothing to consolidate. */
const MIN_COACHING_FOR_CONSOLIDATION = 2;

interface StagedConsolidation {
  id: string;
  merges: Array<{ replaces: string[]; rule: string; rootCause?: string }>;
  retires: string[];
  note: string; // the one-line summary for the calibration markdown
}

/**
 * Consolidation proposal pass: run the Analyst over the ACTIVE coaching ledger (+ adopted strategy and the
 * draft_edits pulse as context) and stage a conservative merge/retire proposal under
 * `pendingConsolidation` — REPLACE-not-append (each pass supersedes the last; the id changes with the
 * body, so a stale `adopt CONS-…` on an old proposal reports aged-out instead of applying the wrong
 * thing). APPLY happens only in the requests lane on the operator's `adopt CONS-<id>` gesture.
 *
 * Code re-validates the Analyst's citations before staging (never trust the model's bookkeeping):
 * cited keys must exist in the live ledger, a merge keeps ≥2 valid citations or is dropped, and a
 * retire cited by a kept merge is deduped out (an entry can't be both merged and retired). An empty
 * post-validation proposal stages NOTHING (and clears any stale pending proposal is NOT done here —
 * dismissal is the operator's `unadopt`, supersession is the next non-empty proposal).
 */
export async function proposeConsolidation(config: Config, acct: CreditAccountant, gaps: string[]): Promise<StagedConsolidation | null> {
  const active = await getActiveLearnings().catch((e) => {
    gaps.push(`consolidation: learnings load failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  });
  const content = (active?.content ?? {}) as Record<string, unknown>;
  const coaching = Array.isArray(content.operatorCoaching) ? (content.operatorCoaching as Array<Record<string, unknown>>) : [];
  if (coaching.length < MIN_COACHING_FOR_CONSOLIDATION) {
    return { id: '', merges: [], retires: [], note: `skipped — only ${coaching.length} coaching entr${coaching.length === 1 ? 'y' : 'ies'} (nothing to consolidate)` };
  }
  const keyOf = (e: Record<string, unknown>): string => `${String(e.ticket ?? '')}|${String(e.category ?? '')}`;
  const liveKeys = new Set(coaching.map(keyOf));

  // The draft_edits pulse — count-only context (the Analyst already sees full edits nightly; here it
  // only informs "is a lesson visibly still being violated"). Best-effort; empty when no draft edits are captured.
  const recentEdits = await getRecentDraftEdits().catch(() => []);

  const w = wiringFor('analyst', acct);
  const input = JSON.stringify({
    task:
      'CONSOLIDATION PROPOSAL (Sunday maintenance — recommend-only; the operator applies via a gesture). ' +
      'Review the team\'s binding coaching ledger (`operatorCoaching`: each entry keyed `<ticket>|<category>`) ' +
      'and propose ONLY: (a) `merges` — 2+ entries that state the SAME underlying rule, folded into one ' +
      'generalized rule. CONSERVATISM IS THE CONTRACT: the generalized rule must be IMPLIED BY EACH entry it ' +
      'replaces — never broader than their intersection; if merging would widen or weaken ANY of them, do not ' +
      'merge. (b) `retires` — entries that are PROVABLY superseded (an adopted strategy or a newer lesson now ' +
      'covers them verbatim) or provably stale (rule about something that no longer exists). Doubt = keep the ' +
      'lesson. An empty proposal ({merges: [], retires: [], rationale}) is the CORRECT output when nothing ' +
      'clearly qualifies — most passes should propose nothing. Cite entries by their exact `<ticket>|<category>` ' +
      'key. `recentEditPulse` is context only (does an old lesson still get violated in practice).',
    operatorCoaching: coaching.map((e) => ({ key: keyOf(e), agent: e.agent, rule: e.rule, rootCause: e.rootCause, at: e.at })),
    adoptedStrategy: Array.isArray(content.adoptedStrategy) ? content.adoptedStrategy : [],
    recentEditPulse: { realEditsLast14d: recentEdits.length },
  });
  const proposal = await runAgent({
    agent: 'analyst',
    input,
    resultSchema: ConsolidationProposalSchema,
    tools: w.tools,
    allowedToolNames: w.allowedToolNames,
    disallowedToolNames: w.disallowedToolNames,
    maxTurns: 12,
  });

  // Code-side validation — drop anything not anchored in the live ledger.
  const merges = proposal.merges
    .map((m) => ({ ...m, replaces: [...new Set(m.replaces)].filter((k) => liveKeys.has(k)) }))
    .filter((m) => m.replaces.length >= 2);
  const mergedKeys = new Set(merges.flatMap((m) => m.replaces));
  const retires = [...new Set(proposal.retires)].filter((k) => liveKeys.has(k) && !mergedKeys.has(k));
  if (merges.length === 0 && retires.length === 0) {
    return { id: '', merges: [], retires: [], note: 'Analyst proposed nothing consolidatable this pass (conservative = correct)' };
  }

  // Deterministic id over the canonical body (sorted, judgment-bearing fields only) — the strategyId scheme,
  // so re-deriving the same proposal keeps the same id and a superseded proposal invalidates old gestures.
  const canonicalBody = JSON.stringify({
    merges: merges.map((m) => ({ replaces: [...m.replaces].sort(), rule: m.rule })).sort((a, b) => a.rule.localeCompare(b.rule)),
    retires: [...retires].sort(),
  });
  const id = strategyId('CONS', canonicalBody);
  const staged = { id, merges, retires, rationale: proposal.rationale, proposedAt: new Date().toISOString() };

  // REPLACE-not-append: pendingConsolidation is a single object, superseded wholesale by each pass.
  const { wrote } = await appendLearningsWithRetry((parent) => ({
    content: { ...(parent?.content ?? {}), pendingConsolidation: staged },
    summary: `consolidation proposal ${id} (${merges.length} merge(s), ${retires.length} retire(s))`,
    writtenBy: 'PM',
    sourceRunId: null,
  }));
  if (!wrote) gaps.push('consolidation: pendingConsolidation write did not land');

  return {
    id,
    merges,
    retires,
    note: `proposal \`${id}\` staged: ${merges.length} merge(s) (${merges.reduce((s, m) => s + m.replaces.length, 0)} entries → ${merges.length} rule(s)), ${retires.length} retire(s) — adopt with \`adopt ${id}\` + \`request\` on the Morning Brief ticket`,
  };
}

/** Post the staged proposal onto the most recent Morning Brief ticket (the adopt-gesture lane lives
 *  there — isBriefTicket). The brief is minted weekdays only, so scan back ≤7 days. Best-effort. */
async function postConsolidationToBrief(config: Config, staged: StagedConsolidation, gaps: string[]): Promise<void> {
  try {
    const coordinator = new Coordinator(config);
    await coordinator.init();
    if (!coordinator.isEnabled) return;
    let issueId: string | null = null;
    for (let back = 0; back < 7 && !issueId; back++) {
      const date = new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
      issueId = (await findIssueByTitle(config.linearTeamId, `Morning Brief — ${date}`))?.id ?? null;
    }
    if (!issueId) {
      gaps.push('consolidation: no Morning Brief ticket found in the last 7 days — proposal is in the calibration summary only');
      return;
    }
    const lines = [
      `Sunday maintenance proposes consolidating the coaching ledger:`,
      ...staged.merges.map((m) => `- **Merge** ${m.replaces.map((k) => `\`${k}\``).join(' + ')} → "${m.rule}"`),
      ...staged.retires.map((k) => `- **Retire** \`${k}\``),
      '',
      `To apply: comment \`adopt ${staged.id}\` on this ticket and add the \`request\` label. To dismiss: \`unadopt ${staged.id}\`. Doing nothing leaves the ledger unchanged (a later pass may re-propose).`,
    ];
    await coordinator.postWork(issueId, 'PM — consolidation proposal 🧹', lines.join('\n'));
  } catch (e) {
    gaps.push(`consolidation: brief-ticket post failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Run the calibration practice agents and write a single pending playbook version. */
export async function runCalibration(config: Config, opts: { dryRun: boolean }): Promise<CalibrationSummary> {
  assertAgentAuth();

  const today = new Date().toISOString().slice(0, 10);
  // Budget: dry-run → 0 (free endpoints only, spend nothing). Live → min(calibration budget, per-run ceiling),
  // drawn from the shared monthly cap via the accountant.
  const runBudget = opts.dryRun ? 0 : Math.min(CALIBRATION_BUDGET, config.apolloRunCreditBudget);
  const acct = new CreditAccountant(null, runBudget, config.apolloMonthlyCreditBudget);

  const gaps: string[] = [];
  const endpoints: unknown[] = [];
  const familyNotes: string[] = [];
  const familiesRun: string[] = [];
  let agentReportedCredits = 0;

  for (const fam of FAMILIES) {
    process.stderr.write(`\n  calibrating: ${fam.label}\n`);
    const w = wiringFor('calibration', acct);
    const input = JSON.stringify({
      task:
        `Calibrate the "${fam.label}" endpoint family. ${fam.focus}\n\n` +
        'Use SAFE, well-known PUBLIC companies/domains as test inputs (e.g. "Shopify" / shopify.com), small ' +
        `per_page, and a FEW calls per endpoint — not a loop. Shared credit budget for this whole calibration ` +
        `run: ${runBudget} credit(s) (the tools refuse once it is exhausted — then stop calling paid endpoints ` +
        'and submit what you have). Record one structured entry per endpoint you exercised. Shapes only — never ' +
        'copy real PII into your findings. Submit your findings via submit_result.',
      family: fam.key,
      creditBudget: runBudget,
      today,
    });
    try {
      const findings = await runAgent({
        agent: 'calibration',
        input,
        resultSchema: CalibrationFindingsSchema,
        tools: w.tools,
        allowedToolNames: w.allowedToolNames,
        disallowedToolNames: w.disallowedToolNames,
        maxTurns: 30,
      });
      endpoints.push(...findings.endpoints);
      if (findings.notes?.length) familyNotes.push(...findings.notes);
      agentReportedCredits += findings.creditsSpent ?? 0;
      familiesRun.push(fam.label);
    } catch (e) {
      gaps.push(`family '${fam.key}' failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Fold any credit-ledger gaps from the accountant.
  gaps.push(...acct.takeGaps().map((g) => `[apollo-credit] ${g}`));

  const creditsSpent = acct.spentThisRun; // authoritative (metered)
  // Cross-check the agents' self-reported spend against the metered truth; a mismatch hints at a
  // cost-accounting gap to investigate (e.g. an endpoint charging differently than assumed).
  if (Math.abs(agentReportedCredits - creditsSpent) > 1) {
    gaps.push(`credit cross-check: agents reported ${agentReportedCredits} but the meter recorded ${creditsSpent}`);
  }
  let pendingVersion: number | null = null;

  if (endpoints.length > 0) {
    const content = PlaybookContentSchema.parse({
      endpoints,
      globalNotes: [
        `Calibrated ${today} (${opts.dryRun ? 'dry-run' : 'live'}); budget ${runBudget} credit(s), spent ${creditsSpent}.`,
        ...familyNotes,
      ],
    });
    try {
      const next = (await getMaxPlaybookVersion()) + 1;
      await appendPlaybook({
        version: next,
        content,
        summary: `Apollo calibration v${next}: ${endpoints.length} endpoint(s), ${familiesRun.length} famil(ies), ${creditsSpent} credit(s).`,
        is_active: false, // PENDING rows must be inactive (single-active index)
        approval_status: 'pending',
        written_by: 'calibration',
      });
      pendingVersion = next;
    } catch (e) {
      gaps.push(`playbook write failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    gaps.push('no endpoint findings produced — no playbook version written');
  }

  // Lesson-consolidation proposal pass (flag off ⇒ this lane is unaffected).
  // Spends NO Apollo credits (the Analyst gets no paid tools it would use here); staged, never applied —
  // the apply is the operator's `adopt CONS-…` gesture in the requests lane.
  let consolidationNote: string | null = null;
  if (config.learningsConsolidationEnabled) {
    try {
      const staged = await proposeConsolidation(config, acct, gaps);
      consolidationNote = staged?.note ?? null;
      if (staged && staged.id) await postConsolidationToBrief(config, staged, gaps);
    } catch (e) {
      gaps.push(`consolidation pass failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return summarize({
    mode: opts.dryRun ? 'dry-run' : 'live',
    familiesRun,
    endpointsDocumented: endpoints.length,
    creditsSpent,
    pendingVersion,
    consolidationNote,
    gaps,
  });
}

/** Approve a pending playbook version (the operator's flag-flip approval). */
export async function approveCalibration(version: number): Promise<{ markdown: string }> {
  assertAgentAuth();
  const { activated } = await approvePlaybookVersion(version);
  const markdown = activated
    ? `# Calibration — approved\n\n✅ Apollo playbook **v${version}** is now the active, injected expertise. Every agent will use it on the next run.`
    : `# Calibration — nothing to approve\n\n⚠️ No PENDING playbook version **v${version}** found (already approved, rejected, or wrong number). Run \`npm run calibrate\` to see the latest pending version.`;
  return { markdown };
}

function summarize(s: Omit<CalibrationSummary, 'markdown'>): CalibrationSummary {
  const L: string[] = [];
  L.push(`# Apollo Calibration — ${new Date().toISOString().slice(0, 10)} (${s.mode})`);
  L.push('');
  L.push(`- Families: **${s.familiesRun.length}/${FAMILIES.length}** · Endpoints documented: **${s.endpointsDocumented}** · Credits spent: **${s.creditsSpent}**`);
  if (s.pendingVersion !== null) {
    L.push(`- Pending playbook version: **v${s.pendingVersion}** (not yet injected).`);
    L.push(`- To approve + inject it: \`npm run calibrate -- --approve ${s.pendingVersion}\``);
  } else {
    L.push('- No playbook version written.');
  }
  // The lesson-consolidation proposal line (absent entirely when the flag is off).
  if (s.consolidationNote !== null) L.push(`- 🧹 Consolidation: ${s.consolidationNote}`);
  if (s.familiesRun.length) {
    L.push('');
    L.push('## Families calibrated');
    for (const f of s.familiesRun) L.push(`- ✅ ${f}`);
  }
  if (s.gaps.length) {
    L.push('');
    L.push('<details><summary>Gaps</summary>');
    L.push('');
    for (const g of s.gaps) L.push(`- ${g}`);
    L.push('</details>');
  }
  L.push('');
  L.push('_Phase A: practice only — nothing is sent. The pending version is injected only after you approve it._');
  return { ...s, markdown: L.join('\n') };
}
