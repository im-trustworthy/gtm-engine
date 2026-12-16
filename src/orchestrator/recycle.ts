// MULTI-THREAD RECYCLE. When a contact closes with no reply, the ACCOUNT may not be dead —
// maybe it was the WRONG SEAT. Recycle sources a NEW contact (a different seat) at the SAME account on a FRESH
// current trigger, runs the normal cold-lead chain → a brand-new Touch-1 on a NEW card at Ready for Review. It is
// re-qualification of the ACCOUNT via a new person, never a re-pitch of the closed contact.
//
// Two trigger sources (getRecyclePendingCampaigns):
//   • GESTURE — the operator's `disp-multithread` flipped the old card to `multithread_spawned` (any tier).
//   • AUTO-FIRE — an A-tier account's contact reached `closed_no_response` (flag-gated, default ON).
//
// Bounded + terminating: the account cap (≤ recycleMaxContactsPerAccount distinct contacts in campaign_state)
// + recycle being SERIAL by construction (fires only AFTER a contact closes) cap the temporal fan-out. spawned_contact_id
// is the idempotency marker (a sibling uuid on success, the row's OWN id as a "no/over-cap seat" sentinel on failure).
// Fails CLOSED: no new seat → a GESTURE degrades to Timeout (nurture the original), an AUTO-FIRE parks (already closed).
// Spends Apollo (the account-scoped people search), so it runs ONLY on the full nightly (past the reconcile short-circuit).

import { readFileSync } from 'node:fs';
import type { RunContext, CandidatePool, CandidateAccount, CandidateContact, QualifiedLead } from '../pipeline/types';
import type { Coordinator } from './coordinator';
import { runAgent } from '../agents/run-agent';
import { wiringFor } from '../agents/tool-allowlist';
import { CandidatePoolSchema, BenchFreshnessResultSchema } from '../agents/schemas';
import { APOLLO_TOOLKIT_PATH } from '../grounding/registry';
import { profilePath, readProfileDoc } from '../profile/index';
import { qualifySegment } from '../pipeline/qualify';
import { timeoutClockForGesture } from './disposition';
import {
  getRecyclePendingCampaigns,
  getAccountCampaignContacts,
  getBenchContactsForAccount,
  setSpawnedContactId,
  degradeRecycleToTimeout,
  upsertContact,
  type RecyclePendingCampaign,
  type BenchContact,
} from '../integrations/supabase';
import { learningsViewFor } from '../pipeline/learnings-view';
import { gap, errMsg } from '../pipeline/util';

/** GTM_RECYCLE_BENCH_FIRST verdict shape (mirrors agents/schemas.ts's BenchFreshnessResultSchema). */
type BenchFreshnessVerdict = { status: 'current' | 'refreshed' | 'stale'; triggerSignal?: string; triggerSourceUrl?: string; whyNow?: string };

const DIRECTIVE =
  'RECYCLE MODE: each candidate below is a NEW seat at an account whose PRIOR contact got NO reply — a ' +
  'DIFFERENT person, a fresh start (their hook history is empty). Qualify normally, but PURSUE only on a genuine ' +
  'CURRENT why-now (apollo_news_search / WebSearch): a relationship that merely exists is not a trigger. Never ' +
  'reuse the prior stale account trigger. No fresh current signal ⇒ DISCARD. This is a brand-new Touch-1. ';

export interface RecycleResult {
  /** New siblings to MERGE into the nightly `qualified` (→ openTickets → runLeadChain → Ready for Review). */
  pursued: QualifiedLead[];
  /** Their accounts (openTickets resolves a lead's accountRef against this list). */
  accounts: CandidateAccount[];
  spawned: number; // siblings emitted
  degraded: number; // gesture-path, no seat → Timeout (nurture the original)
  parked: number; // capped / auto-fire no-seat / no-qualify → sentinel, no sibling
}

const empty = (): RecycleResult => ({ pursued: [], accounts: [], spawned: 0, degraded: 0, parked: 0 });

/**
 * Thin account-scoped SDR source: find a NEW decision-maker at ONE account on a CURRENT trigger,
 * excluding every contact already tried there (so it can't rediscover a worked seat and loop). Returns the raw
 * pool (the AE qualifies it next) or null on failure/empty. Best-effort — a throw degrades to null (the caller
 * fails closed), never aborts the run. Spends Apollo via the SDR wiring (gated by the creditAccountant).
 */
export async function recycleContact(ctx: RunContext, pc: RecyclePendingCampaign, excludeApolloIds: string[]): Promise<CandidatePool | null> {
  const acct = pc.account;
  if (!acct || !(acct.companyName || acct.domain)) return null; // nothing to scope a search to
  let apolloToolkit = '';
  try {
    apolloToolkit = readFileSync(APOLLO_TOOLKIT_PATH, 'utf8');
  } catch (e) {
    ctx.runLog.push(gap('recycle', `Apollo toolkit not loaded: ${errMsg(e)}`));
  }
  // sdr.md tells the SDR its knowledge includes the injected `audiencesDoc` doc — this callsite
  // must actually carry it (else the prompt claims a doc that isn't there). CONTEXT-availability only,
  // same guarded-read pattern as apolloToolkit above.
  let audiencesDoc = '';
  try {
    audiencesDoc = readProfileDoc('audiences');
  } catch (e) {
    ctx.runLog.push(gap('recycle', `Audiences doc not loaded: ${errMsg(e)}`));
  }
  const w = wiringFor('sdr', ctx.creditAccountant);
  const input = JSON.stringify({
    role: 'SDR · Recycle (multi-thread)',
    task:
      'MULTI-THREAD RECYCLE — source ONE NEW decision-maker contact at a SINGLE account whose prior contact got ' +
      'no reply. Scope EVERY search to this one account (by domain, else company name) — do NOT source other ' +
      'companies. Find a DIFFERENT SEAT than the people already tried (a different function/level — e.g. if an ' +
      'individual contributor was tried, consider their leader or an adjacent team from the audiences doc), and ' +
      'NEVER return anyone whose ' +
      'apolloContactId is in excludeApolloContactIds. Prefer 1 best new contact (up to 2 alternatives). Build from ' +
      'free apollo_people_search scoped to the account domain. CRITICAL — FRESHNESS & CURRENCY: this account was ' +
      'already worked, so a stale or merely-existing relationship is NOT a reason to re-approach. Verify a ' +
      'genuinely CURRENT why-now today (apollo_news_search / a few WebSearch calls); set it as the contact\'s + ' +
      'account\'s triggerSignal with a verifying triggerSourceUrl. If there is NO fresh current trigger, return an ' +
      'EMPTY contacts array — do NOT manufacture one. Every contact carries apolloContactId + hasEmail + ' +
      'companyName + the fresh SOURCED triggerSignal. Converge fast: submit the moment you have a viable new seat.',
    account: { companyName: acct.companyName, domain: acct.domain, vertical: acct.vertical, accountIdentity: acct.accountIdentity, priorTrigger: acct.triggerSignal, icpFit: acct.icpFitRationale },
    priorSeatTitle: pc.title,
    excludeApolloContactIds: excludeApolloIds,
    apolloToolkit,
    audiencesDoc,
    // The recycle sourcing step runs on the SDR prompt → the SDR's scoped slice.
    learnings: learningsViewFor('sdr', ctx.learnings?.content ?? null, { enabled: ctx.config.scopedLearningsEnabled }),
    apolloPlaybook: ctx.apolloPlaybook?.content ?? null,
  });
  try {
    const pool = await runAgent({
      agent: 'sdr',
      input,
      resultSchema: CandidatePoolSchema,
      nowIso: ctx.nowIso,
      tools: w.tools,
      allowedToolNames: w.allowedToolNames,
      disallowedToolNames: w.disallowedToolNames,
      maxTurns: 30,
      onUsage: ctx.tokens.sink('recycle', 'sdr'),
    });
    // Belt-and-suspenders: the agent was told to exclude tried seats, but enforce it in CODE too (it must never
    // rediscover a worked contact and loop). Drop any excluded id, and require a real apolloContactId + trigger.
    const exclude = new Set(excludeApolloIds.filter(Boolean));
    const contacts = pool.contacts.filter((c) => c.apolloContactId && !exclude.has(c.apolloContactId) && c.triggerSignal?.trim());
    if (contacts.length === 0) return null;
    return { ...pool, contacts };
  } catch (e) {
    ctx.runLog.push(gap('recycle', `[${pc.contactId}] account source failed: ${errMsg(e)}`));
    return null;
  }
}

/**
 * GTM_RECYCLE_BENCH_FIRST — ONE bounded SDR freshness check on a single bench candidate's ACCOUNT-level why-now
 * (the signal-currency rule in prompts/sdr.md and prompts/ae.md). Same wiring/budget/input-contract conventions as
 * recycleContact's own account-scoped sourcing call just above (agent 'sdr'; the SAME apolloToolkit/
 * audiencesDoc/learnings/apolloPlaybook inputs sdr.md's header always claims are present), but scoped to
 * a single verification question rather than a new sourcing pass — a small turn budget. Best-effort: any
 * throw/timeout degrades to null, which the caller (promoteBenchContact) treats identically to a 'stale'
 * verdict — fail toward the existing fresh-sourcing path, never toward promoting unverified.
 */
async function verifyBenchFreshness(ctx: RunContext, pc: RecyclePendingCampaign, candidate: BenchContact): Promise<BenchFreshnessVerdict | null> {
  const acct = pc.account;
  if (!acct || !(acct.companyName || acct.domain)) return null; // nothing to scope a search to
  let apolloToolkit = '';
  try {
    apolloToolkit = readFileSync(APOLLO_TOOLKIT_PATH, 'utf8');
  } catch (e) {
    ctx.runLog.push(gap('recycle', `Apollo toolkit not loaded: ${errMsg(e)}`));
  }
  let audiencesDoc = '';
  try {
    audiencesDoc = readProfileDoc('audiences');
  } catch (e) {
    ctx.runLog.push(gap('recycle', `Audiences doc not loaded: ${errMsg(e)}`));
  }
  const w = wiringFor('sdr', ctx.creditAccountant);
  const input = JSON.stringify({
    role: 'SDR · Recycle (bench freshness check)',
    task:
      'BENCH-FIRST FRESHNESS RE-VERIFICATION — a bench contact at this account may be promoted to a fresh Touch-1 ' +
      'IN PLACE OF a brand-new SDR search, but ONLY on a genuinely current why-now. Verify this account\'s why-now ' +
      'as of TODAY (signal currency): (a) has the stored trigger below fully played out or lapsed? (b) what ' +
      'is its most recent development + forward status? (c) if stale, is there a FRESHER concrete trigger for this ' +
      'account (apollo_news_search / a few WebSearch calls)? Return status "current" (the stored trigger still ' +
      'genuinely holds, as-is), "refreshed" (stale, but you found a fresher concrete trigger — return it as ' +
      'triggerSignal with a verifying triggerSourceUrl), or "stale" (no current why-now found — do NOT manufacture ' +
      'one). This is a bounded verification check, not a new sourcing pass: do not source any other account or contact.',
    account: { companyName: acct.companyName, domain: acct.domain, vertical: acct.vertical, accountIdentity: acct.accountIdentity, storedTrigger: acct.triggerSignal, icpFit: acct.icpFitRationale },
    benchContact: { title: candidate.title, insights: candidate.insights },
    apolloToolkit,
    audiencesDoc,
    learnings: learningsViewFor('sdr', ctx.learnings?.content ?? null, { enabled: ctx.config.scopedLearningsEnabled }),
    apolloPlaybook: ctx.apolloPlaybook?.content ?? null,
  });
  try {
    return await runAgent({
      agent: 'sdr',
      input,
      resultSchema: BenchFreshnessResultSchema,
      nowIso: ctx.nowIso,
      tools: w.tools,
      allowedToolNames: w.allowedToolNames,
      disallowedToolNames: w.disallowedToolNames,
      maxTurns: 15,
      onUsage: ctx.tokens.sink('recycle', 'sdr'),
    });
  } catch (e) {
    ctx.runLog.push(gap('recycle', `[${pc.contactId}] bench freshness check failed — treated as stale: ${errMsg(e)}`));
    return null;
  }
}

/**
 * GTM_RECYCLE_BENCH_FIRST — promote an already-known BENCH contact at this account instead of spending
 * Apollo on a brand-new SDR search (the one-ticket-per-company secondaries under GTM_ACCOUNT_TICKETS: status='bench', real decision-makers the SDR already found and the AE already scored —
 * see ticket-lifecycle.ts's benchUpsertLead). Bench contacts carry NO trigger of their own (contacts has no
 * trigger_signal column — db/migrations/0001/0004; only accounts.trigger_signal does), so the stored trigger
 * being re-verified here is the ACCOUNT's, exactly like recycleContact's own account-scoped sourcing above.
 *
 * THE CORE INVARIANT (signal currency): a bench contact's account trigger was captured the night it was FIRST sourced and may be STALE by
 * exhaust time — promotion without freshness re-verification is forbidden. This never promotes on the stored
 * trigger alone: it runs ONE bounded SDR agent step (verifyBenchFreshness) on the single best untried
 * candidate (highest score, excluding anyone the account cap's tried-set already covers), and proceeds ONLY on
 * a 'current'/'refreshed' verdict carrying a real trigger. A no-candidate / stale-verdict / empty-trigger /
 * read-or-agent-failure ALWAYS returns null — fails toward the caller's existing recycleContact sourcing path,
 * never toward promoting unverified.
 *
 * Returns a CandidatePool shaped exactly like recycleContact's return (one account, one contact) so the
 * caller's shared AE pass (qualifySegment, the SAME DIRECTIVE below) + upsert/CAS-link/emit/post tail treats a
 * promoted bench contact identically to a freshly-sourced seat: the AE assigns its OWN fresh score/tier/
 * channel/hook off the re-verified trigger (a stored bench score predates tonight's context and is never reused
 * directly), and the tail's upsertContact (onConflict apollo_contact_id) updates this SAME existing row — it
 * never touches work_email, so an already-revealed address rides along free (no new credit).
 */
async function promoteBenchContact(ctx: RunContext, pc: RecyclePendingCampaign, excludeApolloIds: string[]): Promise<CandidatePool | null> {
  if (!pc.accountId) return null;
  const acct = pc.account;
  let bench: BenchContact[];
  try {
    bench = await getBenchContactsForAccount(pc.accountId);
  } catch (e) {
    ctx.runLog.push(gap('recycle', `[${pc.contactId}] bench lookup failed — no bench, sourced fresh seat: ${errMsg(e)}`));
    return null;
  }
  // A blank/null full_name (getBenchContactsForAccount defaults a missing DB value to '') must never reach a
  // persisted write — the tail below (recyclePhase) writes `${firstName} ${maskedLastName}` back over the
  // contacts row's full_name (upsertContact), the Linear card title, and the Touch-1 greeting. Skip straight
  // past it to the next-best candidate (then to fresh sourcing) rather than substituting the "there" greeting
  // placeholder into a CRM write — the freshly-sourced path can't hit this because CandidateContactSchema
  // requires firstName from the agent.
  const exclude = new Set(excludeApolloIds.filter(Boolean));
  const candidate = bench.find((b) => b.apolloContactId && !exclude.has(b.apolloContactId) && b.fullName.trim());
  if (!candidate) {
    ctx.runLog.push(gap('recycle', `[${pc.contactId}] no bench — sourced fresh seat`));
    return null;
  }

  const verdict = await verifyBenchFreshness(ctx, pc, candidate);
  if (!verdict || verdict.status === 'stale') {
    ctx.runLog.push(gap('recycle', `[${pc.contactId}] bench candidate stale — sourced fresh seat`));
    return null;
  }
  // A bare {status:'current'} carries NO evidence anything was actually re-checked — and is exactly the cheapest
  // legal submit_result an agent cut off by the time budget would have salvaged (run-agent.ts's submit-then-
  // refine convention: an early partial survives a timeout/max-turns kill). Require real verification evidence
  // (a triggerSourceUrl, or at minimum a whyNow) before trusting a 'current' verdict on the stored trigger alone.
  // 'refreshed' self-enforces via the triggerSignal check just below (it must carry its own fresher one).
  if (verdict.status === 'current' && !verdict.triggerSourceUrl?.trim() && !verdict.whyNow?.trim()) {
    ctx.runLog.push(gap('recycle', `[${pc.contactId}] bench candidate stale — sourced fresh seat`));
    return null;
  }
  // 'current' may omit triggerSignal (it means "unchanged" — fall back to the stored account trigger);
  // 'refreshed' MUST carry its own fresher one, or the verdict is unusable (treat exactly like 'stale').
  const triggerSignal = (verdict.status === 'current' ? (verdict.triggerSignal ?? acct?.triggerSignal ?? '') : (verdict.triggerSignal ?? '')).trim();
  if (!triggerSignal) {
    ctx.runLog.push(gap('recycle', `[${pc.contactId}] bench candidate stale — sourced fresh seat`));
    return null;
  }
  // A 'refreshed' verdict hands back a BRAND-NEW trigger that candidate.sources (captured the night this bench
  // contact was first sourced) never verified — without citing it, the Drafter's contract ("every fact must
  // trace to sources") is a lie for this one fact, and the pre-existing bench sources could be cited as if they
  // backed today's trigger. Add it alongside the existing sources (never replacing them — the rest of
  // candidate.sources still backs the SDR's earlier company/person research).
  const refreshedSource =
    verdict.status === 'refreshed' && verdict.triggerSourceUrl?.trim() ? [{ label: triggerSignal, url: verdict.triggerSourceUrl.trim() }] : [];
  const sources = [...refreshedSource, ...candidate.sources];

  const parts = candidate.fullName.trim().split(/\s+/).filter(Boolean);
  const firstName = parts[0] || 'there';
  const maskedLastName = parts.slice(1).join(' ');
  const companyName = acct?.companyName ?? '';
  const icpFitRationale = acct?.icpFitRationale ?? '';
  const ref = `recycle-bench:${pc.contactId}`; // re-namespaced again by the caller's merge loop below

  const account: CandidateAccount = {
    ref,
    companyName,
    domain: acct?.domain ?? undefined,
    vertical: acct?.vertical ?? undefined,
    triggerSignal,
    triggerSourceUrl: verdict.triggerSourceUrl,
    signalSource: 'apollo',
    icpFitRationale,
  };
  const contact: CandidateContact = {
    apolloContactId: candidate.apolloContactId!,
    accountRef: ref,
    companyName,
    firstName,
    maskedLastName,
    title: candidate.title ?? '',
    seniority: candidate.seniority ?? undefined,
    linkedinUrl: candidate.linkedinUrl ?? undefined,
    hasEmail: true, // already sourced + AE-scored before — a reachable address was already confirmed
    triggerSignal,
    triggerSourceUrl: verdict.triggerSourceUrl,
    signalSource: 'apollo',
    icpFitRationale,
    insights: candidate.insights,
    sources,
    whyNow: verdict.whyNow,
  };
  return { accounts: [account], contacts: [contact], keyInsights: [] };
}

/** Fail closed: no viable new seat. A GESTURE recycle degrades to Timeout (re-qualify the ORIGINAL on a
 *  fresh trigger later — don't discard a warm account); an AUTO-FIRE recycle parks (the contact is already closed,
 *  forced-terminal). Either way the old row leaves the recycle scan (status flip, or the self-sentinel). */
async function failClosed(ctx: RunContext, coordinator: Coordinator, pc: RecyclePendingCampaign, reason: string, res: RecycleResult): Promise<void> {
  const acct = pc.account?.companyName ?? 'this account';
  if (pc.status === 'multithread_spawned') {
    // GESTURE → degrade to Timeout (the secondary recommendation). CAS-guarded; board move only on a winning flip.
    const clock = timeoutClockForGesture({ storedMonths: pc.reEngageMonths, tier: pc.tier }, ctx.nowIso);
    let flipped = 0;
    try {
      flipped = await degradeRecycleToTimeout(pc.contactId, clock.reEngageAtIso, clock.reEngageMonths);
    } catch (e) {
      ctx.runLog.push(gap('recycle', `[${pc.contactId}] degrade-to-timeout failed: ${errMsg(e)}`));
      return;
    }
    if (flipped === 0) return; // a concurrent run resolved it
    res.degraded++;
    ctx.exhaustionLedger.push({ branch: 'recycle', outcome: 'recycle_no_contact', account: pc.account?.companyName ?? null, accountTier: pc.tier });
    if (pc.linearIssueId) {
      try {
        await coordinator.transition(pc.linearIssueId, 'Timeout');
        await coordinator.setPriority(pc.linearIssueId, 0);
        await coordinator.removeLabel(pc.linearIssueId, 'sequence-done');
        await coordinator.addLabel(pc.linearIssueId, 'timeout');
        await coordinator.postWork(pc.linearIssueId, 'PM — Recycle found no new contact · degraded to Timeout', `Recycle found no new contacts at ${acct} — all known contacts exhausted (${reason}). Degraded to **Timeout**: I'll re-qualify the original contact on a FRESH why-now ~${clock.reEngageAtIso.slice(0, 10)}, never a re-send.`);
      } catch (e) {
        ctx.runLog.push(gap('recycle', `[${pc.contactId}] degrade board move failed: ${errMsg(e)}`));
      }
    }
    return;
  }
  // AUTO-FIRE (closed_no_response) → park: stamp the self-sentinel so it leaves the scan, and post the park note.
  let stamped = 0;
  try {
    stamped = await setSpawnedContactId(pc.contactId, pc.contactId);
  } catch (e) {
    ctx.runLog.push(gap('recycle', `[${pc.contactId}] park-sentinel failed: ${errMsg(e)}`));
    return;
  }
  if (stamped === 0) return; // already resolved
  res.parked++;
  ctx.exhaustionLedger.push({ branch: 'recycle', outcome: 'recycle_no_contact', account: pc.account?.companyName ?? null, accountTier: pc.tier });
  if (pc.linearIssueId) {
    try {
      await coordinator.postWork(pc.linearIssueId, 'PM — Account parked · no new contact', `Recycle found no new contacts at ${acct} — all known contacts exhausted (${reason}). The account is worked; parking it. Re-source later if a fresh trigger appears.`);
    } catch (e) {
      ctx.runLog.push(gap('recycle', `[${pc.contactId}] park note failed: ${errMsg(e)}`));
    }
  }
}

/** Park a recycle refused by the account cap — no Apollo spend. Stamps the self-sentinel so the row leaves
 *  the scan, and posts the "account worked, N contacts, parking" note. Applies to BOTH paths (a capped account is
 *  done regardless of how the recycle was triggered). */
async function parkCapped(ctx: RunContext, coordinator: Coordinator, pc: RecyclePendingCampaign, tried: number, res: RecycleResult): Promise<void> {
  let stamped = 0;
  try {
    stamped = await setSpawnedContactId(pc.contactId, pc.contactId);
  } catch (e) {
    ctx.runLog.push(gap('recycle', `[${pc.contactId}] cap-park sentinel failed: ${errMsg(e)}`));
    return;
  }
  if (stamped === 0) return;
  res.parked++;
  ctx.exhaustionLedger.push({ branch: 'recycle', outcome: 'recycle_account_capped', account: pc.account?.companyName ?? null, accountTier: pc.tier });
  const acct = pc.account?.companyName ?? 'this account';
  if (pc.linearIssueId) {
    try {
      await coordinator.postWork(pc.linearIssueId, 'PM — Account worked · parking', `Account worked (${tried} contacts, no reply) at ${acct} — recycle cap reached; parking. No further contacts will be tried here.`);
    } catch (e) {
      ctx.runLog.push(gap('recycle', `[${pc.contactId}] cap-park note failed: ${errMsg(e)}`));
    }
  }
}

/**
 * The recycle phase. Sources a NEW sibling per recycle-pending account, qualifies them in ONE AE
 * pass, and emits the pursued ones to MERGE into the nightly flow (openTickets → runLeadChain → Ready for Review).
 * Each account is cap-checked + exclusion-scoped before spending Apollo; a no-seat / no-qualify / capped account
 * fails closed. Best-effort: a failure on the due-query degrades to no recycles, never aborts the run.
 *
 * GTM_RECYCLE_BENCH_FIRST: when on, each cap-cleared pending FIRST tries promoteBenchContact (an already-known BENCH contact at the account, freshness-
 * re-verified) before recycleContact spends Apollo on a brand-new account-scoped search. Both return the SAME
 * CandidatePool shape, so everything below this point — the shared AE pass, the pursue-gate, the upsert/CAS-
 * link/emit/post tail — treats a promoted bench contact and a freshly-sourced seat identically. Flag off ⇒
 * recycleContact runs unconditionally.
 */
export async function recyclePhase(ctx: RunContext, coordinator: Coordinator): Promise<RecycleResult> {
  let pending: RecyclePendingCampaign[];
  try {
    pending = await getRecyclePendingCampaigns(ctx.config.multithreadAutoFire);
  } catch (e) {
    ctx.runLog.push(gap('recycle', `pending-query failed: ${errMsg(e)}`));
    return empty();
  }
  if (pending.length === 0) return empty();

  // Process at most ONE recycle per account per run. Recycle is SERIAL by construction, and the account cap counts
  // only IGNITED campaign_state rows — a sibling sourced THIS run isn't counted until the operator sends it — so
  // letting two same-account pendings both spawn in one run would overshoot the cap AND race the candidate map.
  // Extra same-account pendings drain on later runs (re-scanned once this one resolves / its sibling ignites). A
  // null-account pending is kept (each fails closed individually).
  const seenAccount = new Set<string>();
  const queue = pending.filter((p) => {
    if (!p.accountId) return true;
    if (seenAccount.has(p.accountId)) return false;
    seenAccount.add(p.accountId);
    return true;
  });

  const res = empty();
  // Per pending account: cap-check + exclusion, then source a sibling. Collect candidates for ONE AE pass; map each
  // new apolloContactId back to its pending campaign so the qualified sibling can be linked + emitted. (apolloContactId
  // is globally unique per person, and queue holds ≤1 pending per account, so the key never collides.)
  const candAccounts: CandidateAccount[] = [];
  const candContacts: CandidateContact[] = [];
  const byApolloId = new Map<string, { pc: RecyclePendingCampaign; ref: string }>();

  for (let i = 0; i < queue.length; i++) {
    const pc = queue[i]!;
    if (!pc.accountId) {
      // No account to scope/cap against — fail closed rather than search the whole world.
      await failClosed(ctx, coordinator, pc, 'no account on record', res);
      continue;
    }
    let tried: Array<{ contactId: string; apolloContactId: string | null }>;
    try {
      tried = await getAccountCampaignContacts(pc.accountId);
    } catch (e) {
      ctx.runLog.push(gap('recycle', `[${pc.contactId}] account-contacts read failed — skipped, retries next run: ${errMsg(e)}`));
      continue; // leave it pending (no resolve) so it retries next run; never blind-recycle without the cap
    }
    const distinctTried = new Set(tried.map((t) => t.contactId)).size;
    if (distinctTried >= ctx.config.recycleMaxContactsPerAccount) {
      await parkCapped(ctx, coordinator, pc, distinctTried, res);
      continue;
    }
    const excludeApolloIds = tried.map((t) => t.apolloContactId).filter((x): x is string => !!x);
    // GTM_RECYCLE_BENCH_FIRST: try promoting an already-known bench contact before spending Apollo on a fresh
    // account-wide search. promoteBenchContact fails toward null (never toward promoting unverified) on no
    // untried candidate / a stale verdict / any read-or-agent failure, logging its own reason as it goes. With
    // the flag off, pool stays null and recycleContact runs unconditionally.
    let pool: CandidatePool | null = ctx.config.recycleBenchFirst ? await promoteBenchContact(ctx, pc, excludeApolloIds) : null;
    if (!pool) pool = await recycleContact(ctx, pc, excludeApolloIds);
    if (!pool || pool.contacts.length === 0) {
      await failClosed(ctx, coordinator, pc, 'no reachable new seat', res);
      continue;
    }
    // Re-namespace the sourced account + its contacts to a unique ref per pending so openTickets maps cleanly and
    // two pendings can't cross-wire. Carry the fresh trigger forward.
    const ref = `recycle:${pc.contactId}`;
    const srcAcct = pool.accounts[0];
    candAccounts.push({
      ref,
      apolloAccountId: srcAcct?.apolloAccountId,
      companyName: srcAcct?.companyName ?? pc.account?.companyName ?? '',
      domain: srcAcct?.domain ?? pc.account?.domain ?? undefined,
      vertical: srcAcct?.vertical ?? pc.account?.vertical ?? undefined,
      triggerSignal: srcAcct?.triggerSignal ?? pool.contacts[0]?.triggerSignal ?? '',
      signalSource: srcAcct?.signalSource ?? 'apollo',
      icpFitRationale: srcAcct?.icpFitRationale ?? pc.account?.icpFitRationale ?? '',
    });
    for (const c of pool.contacts) {
      candContacts.push({ ...c, accountRef: ref });
      byApolloId.set(c.apolloContactId, { pc, ref });
    }
  }

  if (candContacts.length === 0) return res;

  // ONE AE pass over every sourced sibling — the directive flags them as recycled (qualify on the fresh trigger).
  let scored: QualifiedLead[];
  try {
    scored = await qualifySegment(ctx, { accounts: candAccounts, contacts: candContacts, keyInsights: [] }, { directive: DIRECTIVE });
  } catch (e) {
    ctx.runLog.push(gap('recycle', `re-qualify failed — siblings held, retry next run: ${errMsg(e)}`));
    return res;
  }

  // Per pending: pick its BEST pursued sibling (highest score over the pursue threshold), upsert it to get a uuid,
  // CAS-stamp spawned_contact_id (the idempotency barrier), then emit it. A pending whose siblings all DISCARD (no
  // current trigger / below threshold) fails closed exactly like a no-seat account.
  const bestByPending = new Map<string, QualifiedLead>();
  for (const l of scored) {
    if (l.disposition !== 'pursue' || l.score < ctx.config.minScoreToPursue || !l.contact.apolloContactId) continue;
    const m = byApolloId.get(l.contact.apolloContactId);
    if (!m) continue;
    const cur = bestByPending.get(m.pc.contactId);
    if (!cur || l.score > cur.score) bestByPending.set(m.pc.contactId, l);
  }

  for (const pc of queue) {
    // Skip a pending the loop above already resolved (capped/failed-closed/skipped) — only an un-resolved one with
    // a viable sibling reaches here. Identify "had candidates" via byApolloId membership.
    const hadCandidate = candContacts.some((c) => byApolloId.get(c.apolloContactId)?.pc.contactId === pc.contactId);
    if (!hadCandidate) continue; // already handled (cap/no-seat/no-account) in the first loop
    const lead = bestByPending.get(pc.contactId);
    if (!lead) {
      await failClosed(ctx, coordinator, pc, 'a new seat was found but did not qualify on a fresh trigger', res);
      continue;
    }
    // Eager-upsert the new contact (idempotent on apollo_contact_id) to get its uuid for the old→new link; openTickets
    // re-upserts it with the full SDR/AE detail. account_id = the SAME account (the sibling sits at the same company).
    let newUuid: string;
    try {
      const up = await upsertContact({
        apollo_contact_id: lead.contact.apolloContactId,
        account_id: pc.accountId,
        full_name: `${lead.contact.firstName} ${lead.contact.maskedLastName}`,
        title: lead.contact.title,
        linkedin_url: lead.contact.linkedinUrl ?? null,
        status: 'qualified',
      });
      newUuid = up.id;
    } catch (e) {
      ctx.runLog.push(gap('recycle', `[${pc.contactId}] sibling upsert failed — held, retry next run: ${errMsg(e)}`));
      continue;
    }
    // CAS — link old→new exactly once. A loss (a concurrent nightly already recycled this account) → skip the emit
    // so the sibling isn't double-carded.
    let linked: number;
    try {
      linked = await setSpawnedContactId(pc.contactId, newUuid);
    } catch (e) {
      ctx.runLog.push(gap('recycle', `[${pc.contactId}] spawned-link failed — held, retry next run: ${errMsg(e)}`));
      continue;
    }
    if (linked === 0) continue; // concurrent recycle won
    res.pursued.push({ ...lead, contactUuid: newUuid });
    const acctRef = byApolloId.get(lead.contact.apolloContactId)!.ref;
    const acct = candAccounts.find((a) => a.ref === acctRef);
    if (acct) res.accounts.push(acct);
    res.spawned++;
    ctx.exhaustionLedger.push({ branch: 'recycle', outcome: 'recycle_spawned', account: pc.account?.companyName ?? null, accountTier: pc.tier, contactRole: lead.contact.title });
    if (pc.linearIssueId) {
      try {
        await coordinator.postWork(pc.linearIssueId, 'PM — Recycled · new seat sourced', `Sourced a new contact at ${pc.account?.companyName ?? 'this account'} — ${lead.contact.firstName} ${lead.contact.maskedLastName}, ${lead.contact.title} — on a fresh trigger. A brand-new Touch-1 is heading to **Ready for Review** for your approval.`);
      } catch (e) {
        ctx.runLog.push(gap('recycle', `[${pc.contactId}] spawn note failed: ${errMsg(e)}`));
      }
    }
  }

  if (res.spawned || res.degraded || res.parked) {
    process.stderr.write(`  🌱 recycle: ${res.spawned} new seat(s) → Ready for Review · ${res.degraded} degraded to Timeout · ${res.parked} parked\n`);
  }
  return res;
}
