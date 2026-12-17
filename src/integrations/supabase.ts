// Supabase data-access — orchestrator-owned.
//
// State + guardrail reads/writes are deterministic, idempotent, single-writer (PM owns
// learnings) and go through this typed module, NEVER a free-form agent tool. Uses the
// service-role key (server-side only).
//
// SAFETY: service-role key from env; never logged, never exposed to an agent.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Tier, HookPerformanceRow, TierConversionRow, PriorTouch, DraftEditEvent } from '../pipeline/types';
import { draftPatchForDecision, draftPatchForEdit, draftPatchForQaPassedEdit } from './draft-status';
import { normalizeHookId, canonicalizeHookId } from '../agents/hook-catalog';

let _client: SupabaseClient | null = null;
let _baseUrl = '';

/** The resolved Supabase origin actually being called (for diagnostics; not secret). */
export function supabaseBaseUrl(): string {
  return _baseUrl;
}

/** Lazy service-role client. Throws a clear error if creds are absent (live-run dependency). */
export function supabase(): SupabaseClient {
  if (_client) return _client;
  const rawUrl = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!rawUrl || !key) {
    throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set (required for live run)');
  }
  // Reduce to the bare origin — strips ANY path (e.g. a pasted `/rest/v1`), query, or trailing
  // slash, all of which produce an invalid REST path (PGRST125). new URL().origin is robust.
  let origin: string;
  try {
    origin = new URL(rawUrl).origin;
  } catch {
    throw new Error(`SUPABASE_URL is not a valid URL: "${rawUrl}" — expected the bare Project URL, like https://<project-ref>.supabase.co`);
  }
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.(co|in|net)$/i.test(origin)) {
    throw new Error(
      `SUPABASE_URL should be the bare Project URL, like https://<project-ref>.supabase.co — ` +
        `got origin "${origin}" from "${rawUrl}". Use Settings → Data API → Project URL, not the DB connection string.`,
    );
  }
  _baseUrl = origin;
  _client = createClient(origin, key, { auth: { persistSession: false } });
  return _client;
}

/** Format a PostgREST error with all the detail Supabase returns. */
function pgErr(e: { message?: string; details?: string; hint?: string; code?: string } | null): string {
  if (!e) return 'unknown error';
  return [e.message, e.details, e.hint, e.code ? `(${e.code})` : ''].filter(Boolean).join(' · ');
}

export interface RunStateInput {
  idempotencyKey: string;
  triggerSource: 'cron' | 'linear_run_now' | 'endpoint' | 'campaign';
  phase: 'A' | 'B' | 'C';
}

export interface RunStateSummary {
  status: 'completed' | 'failed' | 'partial';
  qualifiedCount: number;
  qualifiedByTier: Record<Tier, number>;
  emailDraftsStaged: number;
  linkedinStaged: number;
  xStaged: number;
  creditsSpent: number;
  errors: unknown[];
  gaps: string;
}

export interface SuppressionHit {
  dedupeKey: string;
  reason: 'active_conversation' | 'contacted_within_30d' | 'do_not_contact';
  channel: 'email' | 'linkedin' | 'x' | null;
}

/** Open (or resume) the run_state row idempotently on idempotency_key. */
export async function openRunState(input: RunStateInput): Promise<{ id: string }> {
  const db = supabase();
  const existing = await db.from('run_state').select('id').eq('idempotency_key', input.idempotencyKey).maybeSingle();
  if (existing.error) throw new Error(`openRunState(select): ${pgErr(existing.error)} [base=${_baseUrl}/rest/v1/run_state]`);
  if (existing.data?.id) return { id: existing.data.id as string };
  const ins = await db
    .from('run_state')
    .insert({ idempotency_key: input.idempotencyKey, trigger_source: input.triggerSource, phase: input.phase })
    .select('id')
    .single();
  if (ins.error) throw new Error(`openRunState(insert): ${pgErr(ins.error)} [base=${_baseUrl}/rest/v1/run_state]`);
  return { id: ins.data.id as string };
}

/**
 * Mark a run failed on an unexpected throw. Deliberately leaves completed_at NULL so the
 * watchdog still treats it as a death needing an alert — a status='failed' run produced no brief.
 */
export async function failRunState(runId: string, message: string): Promise<void> {
  const { error } = await supabase()
    .from('run_state')
    .update({ status: 'failed', errors: [{ message, at: new Date().toISOString() }] })
    .eq('id', runId);
  if (error) throw new Error(`failRunState: ${pgErr(error)}`);
}

/**
 * Runs that started before `thresholdIso` and never completed (the watchdog). A hard death
 * leaves status='running' + completed_at NULL; a caught failure leaves status='failed' + NULL. Uses
 * run_state_status_open_idx.
 */
export async function findStaleOpenRuns(
  thresholdIso: string,
): Promise<Array<{ id: string; idempotencyKey: string; status: string; startedAt: string; gaps: string | null }>> {
  const { data, error } = await supabase()
    .from('run_state')
    .select('id, idempotency_key, status, started_at, gaps')
    .in('status', ['running', 'failed', 'partial'])
    .is('completed_at', null)
    .lt('started_at', thresholdIso)
    .order('started_at', { ascending: true });
  if (error) throw new Error(`findStaleOpenRuns: ${pgErr(error)}`);
  return (data ?? []).map((r) => ({
    id: r.id as string,
    idempotencyKey: r.idempotency_key as string,
    status: r.status as string,
    startedAt: r.started_at as string,
    gaps: (r.gaps as string) ?? null,
  }));
}

export async function closeRunState(id: string, s: RunStateSummary): Promise<void> {
  const db = supabase();
  const { error } = await db
    .from('run_state')
    .update({
      status: s.status,
      qualified_count: s.qualifiedCount,
      qualified_by_tier: s.qualifiedByTier,
      email_drafts_staged: s.emailDraftsStaged,
      linkedin_staged: s.linkedinStaged,
      x_staged: s.xStaged,
      credits_spent: s.creditsSpent,
      errors: s.errors,
      gaps: s.gaps,
      completed_at: new Date().toISOString(),
    })
    .eq('id', id);
  if (error) throw new Error(`closeRunState: ${error.message}`);
}

/** One run's token tally + run facts → run_metrics (observability, 0017). Best-effort at the caller; a
 *  missing table or bad row only logs a gap (the run never aborts on a metrics write). duration_s is
 *  derived from the start/finish timestamps so the dashboard needs no client-side math. */
export interface RunMetricsInput {
  runId: string;
  runDate: string;
  triggerSource: string;
  phase: string;
  startedAtIso: string;
  finishedAtIso: string;
  tokens: { inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number; totalTokens: number; calls: number };
  tokensByPhase: Record<string, unknown>;
  tokensByAgent: Record<string, unknown>;
  qualifiedCount: number;
  qualifiedByTier: Record<string, number>;
  apolloCredits: number;
  gapsCount: number;
}

export async function insertRunMetrics(m: RunMetricsInput): Promise<void> {
  const durationS = Math.max(0, Math.round((Date.parse(m.finishedAtIso) - Date.parse(m.startedAtIso)) / 1000));
  const { error } = await supabase().from('run_metrics').insert({
    run_id: m.runId,
    run_date: m.runDate,
    trigger_source: m.triggerSource,
    phase: m.phase,
    started_at: m.startedAtIso,
    finished_at: m.finishedAtIso,
    duration_s: durationS,
    tokens_input: m.tokens.inputTokens,
    tokens_output: m.tokens.outputTokens,
    tokens_cache_creation: m.tokens.cacheCreationTokens,
    tokens_cache_read: m.tokens.cacheReadTokens,
    tokens_total: m.tokens.totalTokens,
    agent_calls: m.tokens.calls,
    tokens_by_phase: m.tokensByPhase,
    tokens_by_agent: m.tokensByAgent,
    qualified_total: m.qualifiedCount,
    qualified_by_tier: m.qualifiedByTier,
    apollo_credits: m.apolloCredits,
    gaps_count: m.gapsCount,
  });
  if (error) throw new Error(`insertRunMetrics: ${pgErr(error)}`);
}

/** One persisted run_metrics row, as the control-room dashboard reads it (snake_case → camelCase). */
export interface RunMetricRow {
  runId: string;
  runDate: string;
  triggerSource: string;
  phase: string;
  startedAt: string;
  finishedAt: string;
  durationS: number;
  tokensInput: number;
  tokensOutput: number;
  tokensCacheCreation: number;
  tokensCacheRead: number;
  tokensTotal: number;
  agentCalls: number;
  tokensByPhase: Record<string, unknown>;
  tokensByAgent: Record<string, unknown>;
  qualifiedTotal: number;
  qualifiedByTier: Record<string, number>;
  apolloCredits: number;
  gapsCount: number;
}

/** Read recent run_metrics rows (newest first) for the local dashboard. */
export async function getRunMetrics(limit = 60): Promise<RunMetricRow[]> {
  const { data, error } = await supabase()
    .from('run_metrics')
    .select('*')
    .order('started_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`getRunMetrics: ${pgErr(error)}`);
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    runId: (r.run_id as string) ?? '',
    runDate: (r.run_date as string) ?? '',
    triggerSource: (r.trigger_source as string) ?? '',
    phase: (r.phase as string) ?? '',
    startedAt: (r.started_at as string) ?? '',
    finishedAt: (r.finished_at as string) ?? '',
    durationS: Number(r.duration_s ?? 0),
    tokensInput: Number(r.tokens_input ?? 0),
    tokensOutput: Number(r.tokens_output ?? 0),
    tokensCacheCreation: Number(r.tokens_cache_creation ?? 0),
    tokensCacheRead: Number(r.tokens_cache_read ?? 0),
    tokensTotal: Number(r.tokens_total ?? 0),
    agentCalls: Number(r.agent_calls ?? 0),
    tokensByPhase: (r.tokens_by_phase as Record<string, unknown>) ?? {},
    tokensByAgent: (r.tokens_by_agent as Record<string, unknown>) ?? {},
    qualifiedTotal: Number(r.qualified_total ?? 0),
    qualifiedByTier: (r.qualified_by_tier as Record<string, number>) ?? {},
    apolloCredits: Number(r.apollo_credits ?? 0),
    gapsCount: Number(r.gaps_count ?? 0),
  }));
}

/** THE rolling-7-day cap query. */
export async function getRollingEmailCount(windowDays: number): Promise<number> {
  const since = new Date(Date.now() - windowDays * 86400_000).toISOString();
  const { count, error } = await supabase()
    .from('sent_emails')
    .select('*', { count: 'exact', head: true })
    .in('status', ['staged', 'sent'])
    .gte('sent_at', since);
  if (error) throw new Error(`getRollingEmailCount: ${error.message}`);
  return count ?? 0;
}

/**
 * Email staging headroom RIGHT NOW under BOTH cap windows: the smaller of the rolling-7-day budget
 * (≤cap7d) and the per-day sub-cap (≤perDayMax — so one day can't drain the week). Both
 * count staged+sent (sent_emails), read FRESH (per-draft recordStagedEmail keeps the count live), and are
 * SHARED across the nightly, approvals and follow-ups jobs. The per-day window is the CALENDAR day (since 00:00
 * UTC), NOT a rolling 24h: the follow-ups job runs before the approvals job each morning and must see a fresh
 * daily budget so it gets first claim — a rolling 24h would let yesterday afternoon's net-new starve this morning's
 * follow-ups. With the scheduled jobs clustered in daytime hours (UTC) there's no near-midnight staging, so the
 * calendar boundary can't be straddled for a burst. Returns the remaining slots (NEGATIVE when over either cap);
 * the caller holds staging on <= 0. Two parallel count round-trips.
 *
 * `enabled` (default true) gates the whole thing: when the operator has turned the staging cap OFF
 * (config.emailStagingCapEnabled=false, the default), this returns a large FINITE sentinel so
 * every caller's budget check passes and NOTHING is ever held. Finite (not Infinity) on purpose — this value
 * also seeds the follow-ups path's getDueCampaigns `.limit()`, and Infinity is not a valid query limit.
 */
export const UNCAPPED_EMAIL_STAGING_BUDGET = 100_000;
export async function getEmailStagingBudget(cap7d: number, perDayMax: number, enabled = true): Promise<number> {
  if (!enabled) return UNCAPPED_EMAIL_STAGING_BUDGET; // cap disabled → uncapped; no DB round-trips
  const startOfDayUtc = new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z';
  const [count7, today] = await Promise.all([
    getRollingEmailCount(7),
    supabase().from('sent_emails').select('*', { count: 'exact', head: true }).in('status', ['staged', 'sent']).gte('sent_at', startOfDayUtc),
  ]);
  if (today.error) throw new Error(`getEmailStagingBudget: ${pgErr(today.error)}`);
  return Math.min(cap7d - count7, perDayMax - (today.count ?? 0));
}

/** Live suppression rows for a dedupe key (expired rows excluded). */
export async function findSuppression(dedupeKey: string): Promise<SuppressionHit[]> {
  const nowIso = new Date().toISOString();
  const { data, error } = await supabase()
    .from('dedupe')
    .select('dedupe_key, reason, channel, expires_at')
    .eq('dedupe_key', dedupeKey)
    .or(`expires_at.is.null,expires_at.gt.${nowIso}`);
  if (error) throw new Error(`findSuppression: ${error.message}`);
  return (data ?? []).map((r) => ({ dedupeKey: r.dedupe_key, reason: r.reason, channel: r.channel }));
}

/**
 * Live suppression rows for MANY dedupe keys in one round-trip (the CRM-aware pre-qualify filter).
 * Excludes expired rows. Returns the hits; the caller buckets by key/channel.
 */
export async function findSuppressionBatch(dedupeKeys: string[]): Promise<SuppressionHit[]> {
  if (dedupeKeys.length === 0) return [];
  const nowIso = new Date().toISOString();
  const { data, error } = await supabase()
    .from('dedupe')
    .select('dedupe_key, reason, channel, expires_at')
    .in('dedupe_key', dedupeKeys)
    .or(`expires_at.is.null,expires_at.gt.${nowIso}`);
  if (error) throw new Error(`findSuppressionBatch: ${pgErr(error)}`);
  return (data ?? []).map((r) => ({ dedupeKey: r.dedupe_key, reason: r.reason, channel: r.channel }));
}

/**
 * Write a suppression/dedupe row. Idempotent re-assertion: dedupe_identity_uidx is a COALESCE
 * expression index that PostgREST upsert can't target, so we INSERT and treat a 23505 unique
 * violation as a no-op (the row already asserts this key/reason/channel). Pass a concrete channel.
 */
export async function upsertDedupe(row: Record<string, unknown>): Promise<{ id: string | null }> {
  const { data, error } = await supabase().from('dedupe').insert(row).select('id').single();
  if (error) {
    if (error.code === '23505') return { id: null }; // already suppressed — idempotent
    throw new Error(`upsertDedupe: ${pgErr(error)}`);
  }
  return { id: data.id as string };
}

/** Stamp a contact as last contacted (suppression ledger). */
export async function markContacted(contactId: string, atIso: string): Promise<void> {
  const { error } = await supabase().from('contacts').update({ last_contacted_at: atIso }).eq('id', contactId);
  if (error) throw new Error(`markContacted: ${pgErr(error)}`);
}

// ── CRM lifecycle funnel (0011) — a SEPARATE axis from contact.status (the Linear board mirror). The
// funnel advances forward-only as outreach progresses; rank gives the monotonic guard (mirrors OUTCOME_RANK).
export type LifecycleStage = 'drafted' | 'sent' | 'replied' | 'positive' | 'meeting' | 'customer';
export const LIFECYCLE_RANK: Record<LifecycleStage, number> = {
  drafted: 1, sent: 2, replied: 3, positive: 4, meeting: 5, customer: 6,
};
/** Stages strictly BELOW `target` (the upgrade-only guard set; mirrors outcomesBelow). NULL — "not in the
 *  funnel" — is handled separately by the caller's NULL-OR predicate, since SQL NULL is not `in` any list. */
export function lifecycleStagesBelow(target: LifecycleStage): LifecycleStage[] {
  const t = LIFECYCLE_RANK[target];
  return (Object.keys(LIFECYCLE_RANK) as LifecycleStage[]).filter((s) => LIFECYCLE_RANK[s] < t);
}

/**
 * Advance a contact's CRM lifecycle stage FORWARD-ONLY (drafted→sent→replied→positive→meeting→customer).
 * Monotonic: only moves up the rank, never back — so an out-of-order signal or a re-seen reply/gesture can't
 * regress the funnel, and the nightly 7-day rescan is idempotent (0 rows once the contact is at/above target).
 * NULL (never in the funnel) advances on the first call. Stamps lifecycle_stage_at on every advance and
 * lifecycle_started_at exactly once (immutable funnel-entry time). Keyed by contact UUID. Returns rows advanced.
 */
export async function advanceLifecycleStage(contactId: string, stage: LifecycleStage, atIso?: string): Promise<number> {
  const db = supabase();
  const at = atIso ?? new Date().toISOString();
  // Stamp the immutable funnel-entry time once (only where still null) — independent of the stage advance.
  const seed = await db.from('contacts').update({ lifecycle_started_at: at }).is('lifecycle_started_at', null).eq('id', contactId);
  if (seed.error) throw new Error(`advanceLifecycleStage(seed): ${pgErr(seed.error)}`);
  // Advance only when the current stage is NULL (not in funnel) OR strictly below target. `.in` can't match
  // NULL, so the NULL case rides the `.is(...,null)` arm of the OR. For 'drafted' (lowest rank) `below` is
  // empty — only NULL rows advance — so omit the empty `.in()` (which PostgREST rejects).
  const below = lifecycleStagesBelow(stage);
  const guard = below.length > 0 ? `lifecycle_stage.is.null,lifecycle_stage.in.(${below.join(',')})` : 'lifecycle_stage.is.null';
  const upd = await db
    .from('contacts')
    .update({ lifecycle_stage: stage, lifecycle_stage_at: at })
    .eq('id', contactId)
    .or(guard)
    .select('id');
  if (upd.error) throw new Error(`advanceLifecycleStage: ${pgErr(upd.error)}`);
  return (upd.data ?? []).length;
}

/** Read the Linear ticket identity stored on a contact (Linear idempotency anchor). */
export async function getContactTicketId(contactUuid: string): Promise<{ linearIssueId: string | null; linearIssueUrl: string | null } | null> {
  const { data, error } = await supabase()
    .from('contacts')
    .select('linear_issue_id, linear_issue_url')
    .eq('id', contactUuid)
    .maybeSingle();
  if (error) throw new Error(`getContactTicketId: ${pgErr(error)}`);
  if (!data) return null;
  return { linearIssueId: data.linear_issue_id ?? null, linearIssueUrl: data.linear_issue_url ?? null };
}

/** Persist the Linear ticket identity on a contact so a retry reuses it (idempotency). */
export async function setContactTicketId(contactUuid: string, linearIssueId: string, linearIssueUrl?: string): Promise<void> {
  const { error } = await supabase()
    .from('contacts')
    .update({ linear_issue_id: linearIssueId, linear_issue_url: linearIssueUrl ?? null })
    .eq('id', contactUuid);
  if (error) throw new Error(`setContactTicketId: ${pgErr(error)}`);
}

/** Mark a contact's work_email as BOUNCED (migration 0021). First bounce wins: the update is gated on
 *  email_bounced_at IS NULL so the timestamp records the original detection and the return value doubles as
 *  the "newly marked" signal — 1 on the first detection, 0 on the 7-day rescan re-seeing the same DSN.
 *  Intake gates the one-time card flag on that 1, exactly like stopped>0 gates the Replied move. */
export async function markContactEmailBounced(contactId: string): Promise<number> {
  const { data, error } = await supabase()
    .from('contacts')
    .update({ email_bounced_at: new Date().toISOString() })
    .eq('id', contactId)
    .is('email_bounced_at', null)
    .select('id');
  if (error) throw new Error(`markContactEmailBounced: ${pgErr(error)}`);
  return (data ?? []).length;
}

/** Campaign statuses that mean "we are mid-conversation or parked mid-lifecycle with this contact" — a fresh
 *  cold Touch-1 to them would be a DUPLICATE. Deliberately EXCLUDES the terminal-after-a-window states
 *  (stopped_reply/stopped_manual/exhausted/closed_no_response): those are governed by the 30-day suppression
 *  ledger + the re-engage machinery, so a legitimate re-source after the window still flows through. */
export const IN_FLIGHT_CAMPAIGN_STATUSES = ['active', 'needs_disposition', 'timeout', 'multithread_spawned'] as const;
/** Contact pipeline statuses that mean a draft is already awaiting the operator (or approved) — re-sourcing the
 *  same person would put a second cold open in front of them while the first is still on the board. */
export const IN_PIPELINE_CONTACT_STATUSES = ['ready_for_review', 'approved'] as const;

/**
 * Of the given Apollo contact ids, which ones are ALREADY being engaged — the authoritative "we're talking to
 * this person right now" signal the crmFilter dedupe ledger misses (that ledger is fuzzy-keyed and expires at
 * +30d, so it lets a mid-sequence or awaiting-approval contact be re-sourced as net-new → a duplicate Touch-1).
 * A contact counts as in-flight if EITHER a live/parked campaign_state row exists (status in
 * IN_FLIGHT_CAMPAIGN_STATUSES) OR the contact sits in the approval pipeline (contacts.status in
 * IN_PIPELINE_CONTACT_STATUSES). Matched EXACTLY on apollo_contact_id — no name fuzziness, no expiry.
 *
 * Done in two indexed `.in()` reads unioned in code (contacts by apollo id, then campaign_state by contact id)
 * rather than a PostgREST embed, because contacts↔campaign_state has TWO FKs (contact_id + spawned_contact_id)
 * and the embed is ambiguous (PGRST201).
 */
export async function findInFlightContactApolloIds(apolloContactIds: string[]): Promise<string[]> {
  const ids = [...new Set(apolloContactIds.filter(Boolean))];
  if (ids.length === 0) return [];

  const { data: contactRows, error: cErr } = await supabase()
    .from('contacts')
    .select('id, apollo_contact_id, status')
    .in('apollo_contact_id', ids);
  if (cErr) throw new Error(`findInFlightContactApolloIds(contacts): ${pgErr(cErr)}`);

  const inFlight = new Set<string>();
  const apolloByContactId = new Map<string, string>();
  for (const r of (contactRows ?? []) as Array<{ id: string; apollo_contact_id: string | null; status: string | null }>) {
    if (!r.apollo_contact_id) continue;
    apolloByContactId.set(r.id, r.apollo_contact_id);
    if (r.status && (IN_PIPELINE_CONTACT_STATUSES as readonly string[]).includes(r.status)) inFlight.add(r.apollo_contact_id);
  }

  const contactIds = [...apolloByContactId.keys()];
  if (contactIds.length > 0) {
    const { data: campRows, error: sErr } = await supabase()
      .from('campaign_state')
      .select('contact_id, status')
      .in('contact_id', contactIds)
      .in('status', IN_FLIGHT_CAMPAIGN_STATUSES as readonly string[]);
    if (sErr) throw new Error(`findInFlightContactApolloIds(campaign_state): ${pgErr(sErr)}`);
    for (const c of (campRows ?? []) as Array<{ contact_id: string; status: string }>) {
      const apolloId = apolloByContactId.get(c.contact_id);
      if (apolloId) inFlight.add(apolloId);
    }
  }
  return [...inFlight];
}

/** Of the given Apollo contact ids, which are flagged do_not_contact (permanent DNC). */
export async function findDncContactIds(apolloContactIds: string[]): Promise<string[]> {
  if (apolloContactIds.length === 0) return [];
  const { data, error } = await supabase()
    .from('contacts')
    .select('apollo_contact_id')
    .in('apollo_contact_id', apolloContactIds)
    .eq('do_not_contact', true);
  if (error) throw new Error(`findDncContactIds: ${pgErr(error)}`);
  return (data ?? []).map((r) => r.apollo_contact_id as string).filter(Boolean);
}

/** Map an inbound reply/sent address to a known contact (reply→outcome reconciliation via Gmail).
 *  EXACT, case-folded match — deliberately NOT `.ilike`. The address is a FORGEABLE inbound From/To header
 *  (emailFromHeader), and an `.ilike` pattern interprets %/_ (and PostgREST's *) as SQL wildcards, so a
 *  crafted sender like `<j%@northwind.example>` could match — and then stop (intake.ts:194) or ignite (intake.ts:117)
 *  a campaign for — a contact whose work_email the attacker only partially knows. `.eq` treats the value as
 *  a literal, so an injected wildcard matches nothing. We also reject anything that isn't a plain address
 *  before it reaches the query (garbage From headers → null, and no multi-row `.maybeSingle()` error).
 *  work_email is stored lowercased (setContactWorkEmail/setContactRevealedIdentity) and emailFromHeader
 *  lowercases the lookup value, so exact equality is the correct case-insensitive match. */
export async function findContactIdByEmail(email: string): Promise<string | null> {
  const addr = (email ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return null; // not a single plain addr-spec → no match
  const { data, error } = await supabase().from('contacts').select('id').eq('work_email', addr).maybeSingle();
  if (error) throw new Error(`findContactIdByEmail: ${pgErr(error)}`);
  return (data?.id as string) ?? null;
}

/**
 * Raise a contact's ab_log outcome for the touch(es) a reply/gesture earned (outcome
 * learning). Fed by intake reply reconciliation (email) + the approvals outcome gesture (any channel).
 */

/** Outcome rank — outcomes only ever move UP (no_reply < reply < positive < meeting), so a later
 *  positive/meeting gesture upgrades an earlier auto-detected reply but nothing ever downgrades. */
const OUTCOME_RANK: Record<string, number> = { no_reply: 0, reply: 1, positive: 2, meeting: 3 };
/** The outcomes strictly BELOW `target` — the only rows eligible to be raised to it (monotonic upgrade). */
function outcomesBelow(target: 'reply' | 'positive' | 'meeting'): string[] {
  const targetRank = OUTCOME_RANK[target] ?? 0;
  return Object.keys(OUTCOME_RANK).filter((o) => (OUTCOME_RANK[o] ?? 0) < targetRank);
}

/** Touch-level attribution scope: WHICH of a contact's ab_log rows the reply/gesture
 *  credits. Empty = every eligible row for the contact (legacy coarse behavior). */
export interface AbLogOutcomeScope {
  channel?: 'email' | 'linkedin' | 'x';
  /** Email reply: credit the touch whose staged subject matches the reply (after stripping Re:/Fwd:). */
  subject?: string;
  /** Gesture: credit ONLY the single most-recent eligible touch, not every eligible row. */
  mostRecentOnly?: boolean;
}

/**
 * MONOTONIC: only rows currently below `outcome` are upgraded — so the two-stage model works (email
 * auto-writes 'reply'; a later operator 'positive'/'meeting' gesture upgrades that same row). The
 * `scope` does touch-level attribution: a subject match for an email reply credits the exact hook;
 * `mostRecentOnly` credits just the latest touch for a contact-level gesture, instead of smearing the
 * outcome across every hook the contact ever got. Returns rows updated. Dormant until Gmail/gestures
 * flow (Phase B+).
 */
export async function updateAbLogOutcome(
  contactId: string,
  outcome: 'reply' | 'positive' | 'meeting',
  outcomeAt?: string,
  scope: AbLogOutcomeScope = {},
): Promise<number> {
  const db = supabase();
  const below = outcomesBelow(outcome); // upgrade-only guard
  const at = outcomeAt ?? new Date().toISOString();

  // Single-touch attribution — a subject match OR a gesture's most-recent: select the most-recent
  // MATCHING touch UNCONDITIONALLY (by staged_at), then upgrade it BY ID under the monotonic guard. At
  // most one row — so two same-subject A/B variants can't both be credited by one reply — and idempotent
  // across the nightly rescan: once that touch is at/above target the guarded update no-ops (0 rows) and
  // we never walk backward to an OLDER touch (which would smear credit across touches).
  if (scope.subject !== undefined || scope.mostRecentOnly) {
    let sel = db.from('ab_log').select('id').eq('contact_id', contactId);
    if (scope.channel) sel = sel.eq('channel', scope.channel);
    if (scope.subject !== undefined) sel = sel.eq('subject', scope.subject);
    const r = await sel.order('staged_at', { ascending: false }).limit(1);
    if (r.error) throw new Error(`updateAbLogOutcome(select): ${pgErr(r.error)}`);
    const id = r.data?.[0]?.id as string | undefined;
    if (!id) return 0;
    const upd = await db.from('ab_log').update({ outcome, outcome_at: at }).eq('id', id).in('outcome', below).select('id');
    if (upd.error) throw new Error(`updateAbLogOutcome(update): ${pgErr(upd.error)}`);
    return (upd.data ?? []).length;
  }

  // Legacy contact-level bulk upgrade (no scope) — no current caller; a safe monotonic default.
  let q = db.from('ab_log').update({ outcome, outcome_at: at }).eq('contact_id', contactId).in('outcome', below);
  if (scope.channel) q = q.eq('channel', scope.channel);
  const { data, error } = await q.select('id');
  if (error) throw new Error(`updateAbLogOutcome: ${pgErr(error)}`);
  return (data ?? []).length;
}

/** Count a contact's email ab_log touches whose staged subject matches (ANY outcome) — lets the reply
 *  reconciler tell "subject edited, no staged touch" from "subject already credited". */
export async function countEmailTouchesBySubject(contactId: string, subject: string): Promise<number> {
  const { count, error } = await supabase()
    .from('ab_log')
    .select('*', { count: 'exact', head: true })
    .eq('contact_id', contactId)
    .eq('channel', 'email')
    .eq('subject', subject);
  if (error) throw new Error(`countEmailTouchesBySubject: ${pgErr(error)}`);
  return count ?? 0;
}

/**
 * Attribute a detected email reply to the right ab_log touch, IDEMPOTENT under the 7-day nightly
 * rescan (which reprocesses the same reply). If the reply subject matches a staged email touch, upgrade
 * THAT touch (a no-op once it is already at/above 'reply'). ONLY when NO touch carries that subject (the
 * operator edited it) do we fall back to the most-recent email touch. Gating the fallback on subject
 * EXISTENCE — not on rows-updated — is what stops a re-seen reply from walking credit onto an unrelated
 * touch on later runs. Returns rows credited (0 on a rescan once credited).
 */
export async function reconcileEmailReplyOutcome(contactId: string, subject: string, receivedAt: string): Promise<number> {
  const matches = await countEmailTouchesBySubject(contactId, subject);
  return matches > 0
    ? updateAbLogOutcome(contactId, 'reply', receivedAt, { channel: 'email', subject })
    : updateAbLogOutcome(contactId, 'reply', receivedAt, { channel: 'email', mostRecentOnly: true });
}

/** Persist this run's working memory. One row per run; idempotent upsert on run_id. */
export async function upsertRunMemory(
  runId: string,
  mem: { accountsTouched: unknown[]; hooksTried: unknown[]; inFlight: unknown[]; summary?: string },
): Promise<void> {
  const { error } = await supabase().from('run_memory').upsert(
    {
      run_id: runId,
      accounts_touched: mem.accountsTouched,
      hooks_tried: mem.hooksTried,
      in_flight: mem.inFlight,
      summary: mem.summary ?? null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'run_id' },
  );
  if (error) throw new Error(`upsertRunMemory: ${pgErr(error)}`);
}

/** Read the most recent run_memory rows so a new run can converge away from repeats. */
export async function getRecentRunMemory(
  limit: number,
): Promise<Array<{ accountsTouched: Array<Record<string, unknown>>; hooksTried: Array<Record<string, unknown>>; inFlight: Array<Record<string, unknown>>; summary: string | null; createdAt: string }>> {
  const { data, error } = await supabase()
    .from('run_memory')
    .select('accounts_touched, hooks_tried, in_flight, summary, created_at')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`getRecentRunMemory: ${pgErr(error)}`);
  return (data ?? []).map((r) => ({
    accountsTouched: (r.accounts_touched ?? []) as Array<Record<string, unknown>>,
    hooksTried: (r.hooks_tried ?? []) as Array<Record<string, unknown>>,
    inFlight: (r.in_flight ?? []) as Array<Record<string, unknown>>,
    summary: (r.summary as string) ?? null,
    createdAt: r.created_at as string,
  }));
}

export async function getActiveLearnings(): Promise<{ version: number; content: Record<string, unknown>; summary?: string } | null> {
  const { data, error } = await supabase()
    .from('learnings')
    .select('version, content, summary')
    .eq('is_active', true)
    .maybeSingle();
  if (error) throw new Error(`getActiveLearnings: ${error.message}`);
  return data ? { version: data.version, content: data.content ?? {}, summary: data.summary ?? undefined } : null;
}

/**
 * Idempotent, RACE-FREE account upsert. Dedup is DB-enforced (migration 0005) via the GENERATED
 * `account_identity` column — normalized primary domain → else normalized company_name → else
 * 'id:'||id — and its unique index `accounts_identity_uidx`. A single atomic upsert on that identity
 * means concurrent runs can no longer both insert (the old look-then-write race is gone), and a
 * company sourced id-less on one run then with an Apollo id on another folds into the SAME row
 * (domain identity is stable). Used by openTickets to mirror EVERY qualified account, and by stage.
 */
export async function upsertAccountByIdentity(account: Record<string, unknown>): Promise<{ id: string }> {
  // Normalize a blank/empty apollo_account_id to NULL (NULL is exempt from the apollo_account_id
  // unique index — kept as a secondary guard; identity is the primary dedup key now).
  const apolloId = account.apollo_account_id ? String(account.apollo_account_id).trim() || null : null;
  const row: Record<string, unknown> = { ...account, apollo_account_id: apolloId };
  // account_identity is a Postgres GENERATED column — never send it (writes are rejected).
  delete row.account_identity;
  const { data, error } = await supabase()
    .from('accounts')
    .upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: 'account_identity' })
    .select('id')
    .single();
  if (error) throw new Error(`upsertAccountByIdentity: ${pgErr(error)}`);
  return { id: data.id as string };
}

/** contacts.status values that mean "this account's Linear ticket is still ALIVE" (one ticket per
 *  company, GTM_ACCOUNT_TICKETS) — the exact set of literals the codebase ever WRITES to contacts.status
 *  (grepped: openTickets/recycle.ts 'qualified', stage.ts 'ready_for_review', setApprovalForContact
 *  'approved'/'held'). Deliberately EXCLUDES 'held' and the not-yet-written-but-documented 'bench': a held
 *  contact's ticket is a TERMINAL board card (Trash/Canceled/Held), and a bench contact never owned a ticket
 *  in the first place — so a fresh primary at the same company should open a NEW ticket in either case,
 *  never attach to a dead/nonexistent one.
 *
 *  NOTE this status set is NOT sufficient on its own — nothing ever writes contacts.status off 'approved'
 *  when a campaign finishes (no writer transitions it to anything closed/sent), so findActiveAccountTicket
 *  additionally cross-checks campaign_state below for a contact whose sequence has actually run its course. */
export const ACCOUNT_TICKET_ACTIVE_STATUSES = ['qualified', 'ready_for_review', 'approved'] as const;

/**
 * One ticket per company (GTM_ACCOUNT_TICKETS) — does this account ALREADY have a live ticket from a
 * PRIOR run? Returns the owning contact's id + apollo_contact_id + Linear issue id so tonight's fresh
 * contacts at the same company can attach as a comment instead of minting a second ticket (and so the
 * caller can self-match-guard: a lead re-sourced this run may BE the ticket's own owner). null when no
 * active ticket exists (the caller should open a fresh primary ticket instead).
 *
 * Checks up to 5 candidates (most-recently-updated first — normally there's only one live ticket per
 * account, but a contact whose campaign has since closed can be status-stale, see below) and returns the
 * first whose campaign hasn't actually finished: contacts.status alone can't see that a campaign closed
 * (no writer ever moves status off 'approved'), so a contact WITH a campaign_state row is only trusted when
 * that row is still IN_FLIGHT_CAMPAIGN_STATUSES; a contact with NO campaign_state row yet (still pre-send,
 * sitting in the approval queue) is trusted on contacts.status alone, exactly as before. Also excludes an
 * opted-out contact (do_not_contact) — their ticket is dead for outreach purposes either way.
 */
export async function findActiveAccountTicket(accountId: string): Promise<{ contactId: string; apolloContactId: string | null; linearIssueId: string } | null> {
  const { data, error } = await supabase()
    .from('contacts')
    .select('id, apollo_contact_id, linear_issue_id')
    .eq('account_id', accountId)
    .eq('do_not_contact', false)
    .not('linear_issue_id', 'is', null)
    .in('status', ACCOUNT_TICKET_ACTIVE_STATUSES as readonly string[])
    .order('updated_at', { ascending: false })
    .limit(5);
  if (error) throw new Error(`findActiveAccountTicket: ${pgErr(error)}`);
  const candidates = (data ?? []) as Array<{ id: string; apollo_contact_id: string | null; linear_issue_id: string | null }>;
  if (candidates.length === 0) return null;

  const ids = candidates.map((c) => c.id);
  const { data: campRows, error: campErr } = await supabase().from('campaign_state').select('contact_id, status').in('contact_id', ids);
  if (campErr) throw new Error(`findActiveAccountTicket(campaign_state): ${pgErr(campErr)}`);
  const campStatusByContact = new Map(((campRows ?? []) as Array<{ contact_id: string; status: string }>).map((r) => [r.contact_id, r.status]));

  for (const c of candidates) {
    if (!c.linear_issue_id) continue;
    const campStatus = campStatusByContact.get(c.id);
    if (campStatus && !(IN_FLIGHT_CAMPAIGN_STATUSES as readonly string[]).includes(campStatus)) continue; // campaign already closed — status is stale
    return { contactId: c.id, apolloContactId: c.apollo_contact_id ?? null, linearIssueId: c.linear_issue_id };
  }
  return null;
}

/** Which of this account's contacts are already resting on the BENCH (one ticket per company,
 *  GTM_ACCOUNT_TICKETS) — used by the cross-run attach path so a contact benched on a PRIOR night's comment
 *  isn't re-announced every subsequent run. Bench contacts are invisible to every OTHER dedupe layer (no
 *  campaign_state, not in IN_PIPELINE_CONTACT_STATUSES, never reach the Stage suppression ledger), so
 *  without this check the same roster gets re-sourced, re-qualified, re-benched, and re-announced nightly. */
export async function findBenchedAccountContactIds(accountId: string): Promise<Set<string>> {
  const { data, error } = await supabase().from('contacts').select('apollo_contact_id').eq('account_id', accountId).eq('status', 'bench');
  if (error) throw new Error(`findBenchedAccountContactIds: ${pgErr(error)}`);
  return new Set(((data ?? []) as Array<{ apollo_contact_id: string | null }>).map((r) => r.apollo_contact_id).filter((x): x is string => Boolean(x)));
}

// ── Apollo credit ledger (0006) — per-call accounting behind the dual run+monthly budget ──

/** Append one Apollo credit-spend row. runId is null for the ad-hoc request lane (no full run). */
export async function recordCreditSpend(row: { runId: string | null; endpoint: string; credits: number }): Promise<void> {
  const { error } = await supabase()
    .from('apollo_credit_ledger')
    .insert({ run_id: row.runId, endpoint: row.endpoint, credits: row.credits });
  if (error) throw new Error(`recordCreditSpend: ${pgErr(error)}`);
}

/** Sum Apollo credits spent in the CURRENT calendar month (UTC) — the rolling monthly-cap backstop.
 *  Uses a server-side aggregate RPC (gtm_apollo_credits_this_month, migration 0006) so it can't silently
 *  truncate at PostgREST's row cap and so concurrent runs see each other's confirmed spend. */
export async function getMonthlyCreditsSpent(): Promise<number> {
  const { data, error } = await supabase().rpc('gtm_apollo_credits_this_month');
  if (error) throw new Error(`getMonthlyCreditsSpent: ${pgErr(error)}`);
  return Number(data ?? 0);
}

export async function upsertContact(contact: Record<string, unknown>): Promise<{ id: string }> {
  const { data, error } = await supabase()
    .from('contacts')
    .upsert(contact, { onConflict: 'apollo_contact_id' })
    .select('id')
    .single();
  if (error) throw new Error(`upsertContact: ${error.message}`);
  return { id: data.id as string };
}

/** Which of these apollo_contact_ids already hold a revealed work_email — one batch read for stage's
 *  email_enrichment_status derivation, so a re-staged contact enriched in an earlier run isn't flipped
 *  back into the approval queue (also reused by enrich's on-file exclusion, both eager and legacy
 *  paths). A Map (not a Set): every existing caller still only needs presence (`.has()`, same as a
 *  Set), but stage.ts additionally needs the on-file full_name as a second fallback when a contact
 *  revealed in an EARLIER run has no entry in THIS run's enrich() result — `.get()` returns it, or
 *  null when the row's own name was never captured. Empty input → empty map (no query). */
export async function getContactIdsWithWorkEmail(apolloContactIds: string[]): Promise<Map<string, string | null>> {
  if (apolloContactIds.length === 0) return new Map();
  const { data, error } = await supabase()
    .from('contacts')
    .select('apollo_contact_id, full_name')
    .in('apollo_contact_id', apolloContactIds)
    .not('work_email', 'is', null)
    .neq('work_email', '');
  if (error) throw new Error(`getContactIdsWithWorkEmail: ${pgErr(error)}`);
  return new Map((data ?? []).map((r) => [r.apollo_contact_id as string, (r.full_name as string | null) ?? null]));
}

/** The STOCK of A-tier email-channel contacts that cannot be emailed until a reveal happens —
 *  `approve_to_enrich` with no work_email. Feeds the brief's "awaiting email reveal" line so the
 *  backlog is visible every morning instead of accumulating silently with no
 *  operator visibility. */
export async function countAwaitingEmailReveal(): Promise<number> {
  const { count, error } = await supabase()
    .from('contacts')
    .select('id', { count: 'exact', head: true })
    .eq('tier', 'A')
    .eq('assigned_channel', 'email')
    .eq('email_enrichment_status', 'approve_to_enrich')
    .or('work_email.is.null,work_email.eq.');
  if (error) throw new Error(`countAwaitingEmailReveal: ${pgErr(error)}`);
  return count ?? 0;
}

/** Update a held lead's status + reason on its contact row (CRM-as-record; keyed by Apollo id). */
export async function setContactStatus(apolloContactId: string, status: string, holdReason?: string | null): Promise<void> {
  const patch: Record<string, unknown> = { status, updated_at: new Date().toISOString() };
  if (holdReason !== undefined) patch.hold_reason = holdReason;
  const { error } = await supabase().from('contacts').update(patch).eq('apollo_contact_id', apolloContactId);
  if (error) throw new Error(`setContactStatus: ${pgErr(error)}`);
}

/**
 * Persist a generated draft with its lifecycle (0004 drafts table). Idempotent on the draft identity
 * (contact_id, channel, variant_id, touch_number) so a re-run / revision updates the SAME row — the
 * final body + statuses win, never a duplicate. The touch_number ordinal (0013) replaced is_followup so
 * Touch-2 and Touch-3 are distinct rows instead of colliding. This is the "store every draft found" record.
 */
export async function upsertDraft(row: Record<string, unknown>): Promise<{ id: string; gmailDraftId: string | null }> {
  const { data, error } = await supabase()
    .from('drafts')
    .upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: 'contact_id,channel,variant_id,touch_number' })
    .select('id, gmail_draft_id')
    .single();
  if (error) throw new Error(`upsertDraft: ${pgErr(error)}`);
  // gmail_draft_id is NOT in `row`, so an ON CONFLICT update preserves any existing value — this returns it
  // so the follow-up scheduler can skip re-staging an already-staged touch (stage idempotency).
  return { id: data.id as string, gmailDraftId: (data.gmail_draft_id as string) ?? null };
}

/** What QA needs to re-check an edited draft: the draft's own identity and citations, and the lead's
 *  SDR evidence (the account trigger and the contact's verified sources). */
export interface ActiveDraftQaFields {
  hookId: string | null;
  isFollowup: boolean;
  touchNumber: number;
  proofClaims: string[];
  prospectSources: Array<{ claim: string; url: string }>;
  triggerSignal: string | null;
  contactSources: Array<{ label: string; url: string }>;
}

const ACTIVE_DRAFT_SELECT =
  'id, contact_id, channel, variant_id, subject, body, review_status, hook_id, is_followup, touch_number, proof_claims, prospect_sources, ' +
  'contacts(full_name, apollo_contact_id, linear_issue_id, sources, accounts(company_name, trigger_signal))';

function activeDraftQaFields(row: Record<string, any>, contact: Record<string, any>, account: Record<string, any>): ActiveDraftQaFields {
  const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  const touchNumber = typeof row.touch_number === 'number' ? row.touch_number : row.is_followup ? 2 : 1;
  return {
    hookId: (row.hook_id as string) ?? null,
    isFollowup: Boolean(row.is_followup),
    touchNumber,
    proofClaims: arr(row.proof_claims).filter((c): c is string => typeof c === 'string'),
    prospectSources: arr(row.prospect_sources)
      .filter((p) => p && typeof p.claim === 'string' && typeof p.url === 'string')
      .map((p) => ({ claim: p.claim as string, url: p.url as string })),
    triggerSignal: (account.trigger_signal as string) ?? null,
    contactSources: arr(contact.sources)
      .filter((p) => p && typeof p.url === 'string')
      .map((p) => ({ label: typeof p.label === 'string' ? (p.label as string) : '', url: p.url as string })),
  };
}

/** Active staged drafts (review_status not 'held') with their contact + company + ticket, for the
 *  requests-lane `revise_drafts` operation (PM-directed edits to existing drafts). Newest first. */
export async function listActiveDrafts(
  limit: number,
): Promise<
  Array<{
    id: string;
    contactId: string;
    apolloContactId: string | null;
    contactName: string | null;
    company: string | null;
    ticketId: string | null;
    channel: string;
    variantId: string;
    subject: string | null;
    body: string;
  } & ActiveDraftQaFields>
> {
  const { data, error } = await supabase()
    .from('drafts')
    .select(ACTIVE_DRAFT_SELECT)
    .neq('review_status', 'held')
    // Order by created_at (immutable) NOT updated_at — so a revise edit (which bumps updated_at) can't
    // reshuffle the list and make a positional ref point at a different draft on a retry.
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`listActiveDrafts: ${pgErr(error)}`);
  // PostgREST may embed a to-one relation as an object OR a 1-element array — normalize both.
  const one = (v: any): Record<string, any> => (Array.isArray(v) ? v[0] ?? {} : v ?? {});
  return (data ?? []).map((r) => {
    const row = r as Record<string, any>;
    const contact = one(row.contacts);
    const account = one(contact.accounts);
    return {
      id: row.id as string,
      contactId: row.contact_id as string,
      apolloContactId: (contact.apollo_contact_id as string) ?? null,
      contactName: (contact.full_name as string) ?? null,
      company: (account.company_name as string) ?? null,
      ticketId: (contact.linear_issue_id as string) ?? null,
      channel: row.channel as string,
      variantId: row.variant_id as string,
      subject: (row.subject as string) ?? null,
      body: row.body as string,
      ...activeDraftQaFields(row, contact, account),
    };
  });
}

/** A SINGLE contact's active (non-held) drafts — same shape as listActiveDrafts but scoped to one contact, so
 *  the mistake-coaching re-work edits ONLY the offending lead's drafts (no global-fetch-then-filter, so a busy
 *  board can never paginate the target out). A contact owns few drafts; no limit needed. `reviewStatus` rides
 *  along (queried but previously dropped from the mapped shape) for GTM_PM_REVIEW_QUEUE's leadContext, which
 *  surfaces each draft's disposition (approved/pending/etc.) to the PM planner. */
export async function getActiveDraftsForContact(
  contactId: string,
): Promise<Array<{ id: string; contactId: string; apolloContactId: string | null; contactName: string | null; company: string | null; ticketId: string | null; channel: string; variantId: string; subject: string | null; body: string; reviewStatus: string } & ActiveDraftQaFields>> {
  const { data, error } = await supabase()
    .from('drafts')
    .select(ACTIVE_DRAFT_SELECT)
    .eq('contact_id', contactId)
    .neq('review_status', 'held')
    .order('created_at', { ascending: false });
  if (error) throw new Error(`getActiveDraftsForContact: ${pgErr(error)}`);
  const one = (v: any): Record<string, any> => (Array.isArray(v) ? v[0] ?? {} : v ?? {});
  return (data ?? []).map((r) => {
    const row = r as Record<string, any>;
    const contact = one(row.contacts);
    const account = one(contact.accounts);
    return {
      id: row.id as string,
      contactId: row.contact_id as string,
      apolloContactId: (contact.apollo_contact_id as string) ?? null,
      contactName: (contact.full_name as string) ?? null,
      company: (account.company_name as string) ?? null,
      ticketId: (contact.linear_issue_id as string) ?? null,
      channel: row.channel as string,
      variantId: row.variant_id as string,
      subject: (row.subject as string) ?? null,
      body: row.body as string,
      reviewStatus: (row.review_status as string) ?? '',
      ...activeDraftQaFields(row, contact, account),
    };
  });
}

/** Compact per-ticket lead snapshot (company, contact name/title, tier, channel, trigger) for
 *  GTM_PM_REVIEW_QUEUE's leadContext — a dedicated read rather than widening getContactByLinearIssueId
 *  (deliberately minimal for its approval-writer callers, which never need tier/channel/company) or
 *  getContactDossier (no tier). `trigger` rides along (the PM Review queue's
 *  implicit-triage step judges "trigger currency" and needs the trigger itself; same
 *  accounts.trigger_signal column getBoardSnapshot already reads). */
export async function getContactCardContext(
  issueId: string,
): Promise<{ id: string; company: string | null; contactName: string | null; title: string | null; tier: string | null; channel: string | null; trigger: string | null } | null> {
  const { data, error } = await supabase()
    .from('contacts')
    .select('id, full_name, title, tier, assigned_channel, accounts(company_name, trigger_signal)')
    .eq('linear_issue_id', issueId)
    .maybeSingle();
  if (error) throw new Error(`getContactCardContext: ${pgErr(error)}`);
  if (!data) return null;
  const acct = Array.isArray((data as any).accounts) ? (data as any).accounts[0] : (data as any).accounts;
  return {
    id: data.id as string,
    company: (acct?.company_name as string) ?? null,
    contactName: (data.full_name as string) ?? null,
    title: (data.title as string) ?? null,
    tier: (data.tier as string) ?? null,
    channel: (data.assigned_channel as string) ?? null,
    trigger: (acct?.trigger_signal as string) ?? null,
  };
}

/**
 * Read-only per-ticket board export for the requests-lane `board_audit` step — the Analyst's "clean up the
 * boards" data (the gap that previously forced it to guess from aggregates). One row per contact: company +
 * trigger, lifecycle status, channel/hook, whether a real email was revealed, and its draft dispositions —
 * enough to classify KEEP vs DISCARD (test fixture) and judge the correct column. Newest first; bounded.
 *
 * Excludes ticket-less contacts (`linear_issue_id IS NULL`) — this is a PER-TICKET board, and a
 * one-ticket-per-company (GTM_ACCOUNT_TICKETS) bench secondary has no ticket/draft chain at all; without this
 * filter its zero-draft row sorts to the top on updated_at (bench rows are freshly upserted) and the Analyst
 * is handed dozens of "tickets" it's told to classify KEEP/DISCARD that were never real cards, pushing actual
 * board cards past the limit.
 */
export async function getBoardSnapshot(limit: number): Promise<
  Array<{
    linearIssueId: string | null;
    company: string | null;
    contact: string | null;
    title: string | null;
    status: string;
    tier: string | null;
    channel: string | null;
    hookId: string | null;
    emailRevealed: boolean;
    trigger: string | null;
    drafts: { total: number; approved: number; held: number; pending: number };
  }>
> {
  const { data, error } = await supabase()
    .from('contacts')
    .select('full_name, title, status, tier, assigned_channel, assigned_hook_id, work_email, linear_issue_id, accounts(company_name, trigger_signal), drafts(review_status)')
    .not('linear_issue_id', 'is', null)
    .order('updated_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`getBoardSnapshot: ${pgErr(error)}`);
  const one = (v: any): Record<string, any> => (Array.isArray(v) ? v[0] ?? {} : v ?? {});
  return (data ?? []).map((r) => {
    const row = r as Record<string, any>;
    const acct = one(row.accounts);
    const ds = (row.drafts ?? []) as Array<{ review_status: string }>;
    const count = (s: string) => ds.filter((d) => d.review_status === s).length;
    return {
      linearIssueId: (row.linear_issue_id as string) ?? null,
      company: (acct.company_name as string) ?? null,
      contact: (row.full_name as string) ?? null,
      title: (row.title as string) ?? null,
      status: (row.status as string) ?? '',
      tier: (row.tier as string) ?? null,
      channel: (row.assigned_channel as string) ?? null,
      hookId: (row.assigned_hook_id as string) ?? null,
      emailRevealed: Boolean(row.work_email),
      trigger: (acct.trigger_signal as string) ?? null,
      drafts: { total: ds.length, approved: count('approved'), held: count('held'), pending: count('pending') },
    };
  });
}

/**
 * Update a single draft's content by id (requests-lane revise_drafts write-back; never sends). Editing
 * the text REVOKES any prior approval: review_status='pending', send_status='not_sent', so an
 * operator-approved draft can never retain its approval (and never stay flagged approved_to_send) after its
 * content is rewritten. qa_status becomes 'passed' only when the caller says QA passed the new text
 * (`qaPassed`), else 'revised'. The exact-content approval gate is preserved.
 */
export async function updateDraftContent(
  id: string,
  patch: {
    subject?: string | null;
    body: string;
    /** The QA pass the new text earned. Without it the draft drops to qa_status='revised'. */
    qaPassed?: boolean;
    proofClaims?: string[];
    prospectSources?: Array<{ claim: string; url: string }>;
  },
): Promise<void> {
  const { error } = await supabase()
    .from('drafts')
    .update({
      subject: patch.subject ?? null,
      body: patch.body,
      ...(patch.proofClaims ? { proof_claims: patch.proofClaims } : {}),
      ...(patch.prospectSources ? { prospect_sources: patch.prospectSources } : {}),
      // Either way the approval is revoked: review_status='pending', send_status='not_sent'.
      ...(patch.qaPassed ? draftPatchForQaPassedEdit() : draftPatchForEdit()),
      updated_at: new Date().toISOString(),
    })
    .eq('id', id);
  if (error) throw new Error(`updateDraftContent: ${pgErr(error)}`);
}

/** Resolve a Linear ticket back to its prospect contact (interaction layer — approval reader). Returns
 *  null for non-prospect tickets (brief/intake/request) that have no contacts row anchored to them.
 *  workEmail is included so the approve→Gmail-draft step can address a draft without a re-lookup
 *  (null until enrichment reveals it; Phase B drafts only when present, Phase C may reveal on demand). */
export async function getContactByLinearIssueId(
  issueId: string,
): Promise<{ id: string; apolloContactId: string | null; name: string | null; status: string; workEmail: string | null; emailBouncedAt: string | null } | null> {
  const { data, error } = await supabase()
    .from('contacts')
    .select('id, apollo_contact_id, full_name, status, work_email, email_bounced_at')
    .eq('linear_issue_id', issueId)
    .maybeSingle();
  if (error) throw new Error(`getContactByLinearIssueId: ${pgErr(error)}`);
  if (!data) return null;
  return {
    id: data.id as string,
    apolloContactId: (data.apollo_contact_id as string) ?? null,
    name: (data.full_name as string) ?? null,
    status: (data.status as string) ?? '',
    workEmail: (data.work_email as string) ?? null,
    emailBouncedAt: (data.email_bounced_at as string) ?? null,
  };
}

/**
 * Record the operator's decision on a contact's drafts + status (interaction layer; Phase A — NO send).
 *   approve → its QA-passed drafts become review_status='approved', send_status='approved_to_send';
 *             contact status='approved', hold_reason cleared.
 *   hold    → its QA-passed drafts become review_status='held'; contact status='held' + hold_reason.
 * send_status only ever reaches 'approved_to_send' here — the actual send stays Phase B / operator-driven.
 * Returns the number of (passed) drafts affected.
 */
export async function setApprovalForContact(
  contactUuid: string,
  decision: 'approved' | 'held',
  note?: string | null,
): Promise<number> {
  const db = supabase();
  const nowIso = new Date().toISOString();
  // draftPatchForDecision encodes the no-stale-send rule (hold REVOKES approved_to_send); see draft-status.ts.
  const draftPatch = { ...draftPatchForDecision(decision), updated_at: nowIso };
  const upd = await db.from('drafts').update(draftPatch).eq('contact_id', contactUuid).eq('qa_status', 'passed').select('id');
  if (upd.error) throw new Error(`setApprovalForContact(drafts): ${pgErr(upd.error)}`);

  const contactPatch: Record<string, unknown> =
    decision === 'approved'
      ? { status: 'approved', hold_reason: null, updated_at: nowIso }
      : { status: 'held', hold_reason: note ?? 'Operator hold', updated_at: nowIso };
  const cu = await db.from('contacts').update(contactPatch).eq('id', contactUuid);
  if (cu.error) throw new Error(`setApprovalForContact(contact): ${pgErr(cu.error)}`);

  return (upd.data ?? []).length;
}

// ── approve→Gmail-draft + send reconciliation (Phase B/C; NO send path) ──

/** A contact's approved_to_send email drafts awaiting Gmail-draft staging. `gmailDraftId` is
 *  non-null once staged — the caller skips those (idempotent). Email-channel only; social goes direct. */
export async function getApprovedEmailDraftsForContact(
  contactId: string,
): Promise<Array<{ id: string; subject: string | null; body: string; gmailDraftId: string | null; variantId: string | null }>> {
  const { data, error } = await supabase()
    .from('drafts')
    .select('id, subject, body, gmail_draft_id, variant_id')
    .eq('contact_id', contactId)
    .eq('channel', 'email')
    .eq('send_status', 'approved_to_send');
  if (error) throw new Error(`getApprovedEmailDraftsForContact: ${pgErr(error)}`);
  return (data ?? []).map((r) => ({
    id: r.id as string,
    subject: (r.subject as string) ?? null,
    body: r.body as string,
    gmailDraftId: (r.gmail_draft_id as string) ?? null,
    variantId: (r.variant_id as string) ?? null,
  }));
}

/** True if this contact's Touch-1 email has ALREADY reached the mailbox — a draft staged to Gmail
 *  (gmail_draft_id set) OR already sent (send_status='sent'). Guards stageApprovedDraftsToGmail against
 *  staging a leftover A/B *alternate* as a SECOND Touch-1: the Drafter writes 2 variants (A/B) and only the
 *  primary is staged; once the primary flips to 'sent' it drops out of the approved_to_send set, so the
 *  in-set `alreadyStaged` guard alone can no longer see it and a stray approve on the contact could stage
 *  variant-B as a duplicate outreach. Touch-1 only (follow-ups are the scheduler's domain). */
export async function hasDeliveredTouch1Email(contactId: string): Promise<boolean> {
  // Fetch the contact's Touch-1 email drafts (at most a handful — the A/B pair) and test "delivered" in JS,
  // so we avoid any PostgREST negation-token subtlety: delivered = a Gmail draft was minted (gmail_draft_id
  // present) OR the draft was sent. `send_status='sent'` drops out of the approved_to_send set, which is the
  // exact blind spot this guards.
  const { data, error } = await supabase()
    .from('drafts')
    .select('gmail_draft_id, send_status')
    .eq('contact_id', contactId)
    .eq('channel', 'email')
    .eq('touch_number', 1)
    .eq('is_followup', false);
  if (error) throw new Error(`hasDeliveredTouch1Email: ${pgErr(error)}`);
  return (data ?? []).some((r) => r.gmail_draft_id != null || r.send_status === 'sent');
}

/** Whether a contact has an approved_to_send EMAIL draft awaiting the operator's send.
 *  The "was this a prepared outreach target" signal for the intake send-reconciler: a MANUAL Touch-1 send
 *  (the operator sent the staged draft with an edited subject, or composed fresh, so markEmailDraftSent's
 *  exact-subject flip missed → n=0) STILL ignites the campaign when the pipeline had staged a draft for this
 *  contact — so a hand-sent Touch-1 is tracked. A contact with NO prepared draft
 *  is still ignored, so a non-outreach email never spuriously ignites. */
export async function hasApprovedEmailDraftForContact(contactId: string): Promise<boolean> {
  const { data, error } = await supabase()
    .from('drafts')
    .select('id')
    .eq('contact_id', contactId)
    .eq('channel', 'email')
    .eq('send_status', 'approved_to_send')
    .limit(1);
  if (error) throw new Error(`hasApprovedEmailDraftForContact: ${pgErr(error)}`);
  return (data ?? []).length > 0;
}

/** Count a contact's approved_to_send NON-email (LinkedIn/X) drafts. Drives the 'Staged' move for a
 *  social-only lead: it has no Gmail step (the operator sends on the channel by hand), so it's ready to
 *  stage the moment it's approved — but only if it actually has approved social drafts (not zero drafts). */
export async function countApprovedSocialDrafts(contactId: string): Promise<number> {
  const { data, error } = await supabase()
    .from('drafts')
    .select('id')
    .eq('contact_id', contactId)
    .neq('channel', 'email')
    .eq('send_status', 'approved_to_send');
  if (error) throw new Error(`countApprovedSocialDrafts: ${pgErr(error)}`);
  return (data ?? []).length;
}

/** Count a contact's PREPARED (unsent) drafts on ONE social channel: send_status in (not_sent,
 *  approved_to_send). The LinkedIn-ignition prepared gate. Unlike the email path (which gates on an APPROVED
 *  draft, because approval is what stages the Gmail draft), a LinkedIn send is DECLARED by the operator's
 *  `linkedin-sent` gesture — that gesture IS the approve+send in one — so the gate only needs to confirm the
 *  pipeline produced a LinkedIn draft for this contact. This matches the operator's real workflow: a card moves
 *  Ready-for-Review → In Sequence + tag, WITHOUT ever flipping the draft to approved_to_send. Channel-scoped, so
 *  a `linkedin-sent` gesture on an X-only contact counts 0 → never ignites. An already-'sent' draft is excluded
 *  (idempotency — though the insert-once campaign guard catches a re-seen label before this even runs). */
export async function countUnsentSocialDrafts(contactId: string, channel: 'linkedin' | 'x'): Promise<number> {
  const { data, error } = await supabase()
    .from('drafts')
    .select('id')
    .eq('contact_id', contactId)
    .eq('channel', channel)
    .in('send_status', ['not_sent', 'approved_to_send']);
  if (error) throw new Error(`countUnsentSocialDrafts: ${pgErr(error)}`);
  return (data ?? []).length;
}

/** A contact's approved_to_send NON-email (LinkedIn/X) drafts WITH their body text — so the approval
 *  dossier can inline the copy-paste-ready social body on approval. Distinct from
 *  countApprovedSocialDrafts (which only counts to gate the 'Staged' move). variant_id rides along so the
 *  social-staging send affordance can tell the LinkedIn connect note from the post-accept message. */
export async function getApprovedSocialDraftsForContact(
  contactId: string,
): Promise<Array<{ id: string; channel: string; variantId: string | null; body: string }>> {
  const { data, error } = await supabase()
    .from('drafts')
    .select('id, channel, variant_id, body')
    .eq('contact_id', contactId)
    .neq('channel', 'email')
    .eq('send_status', 'approved_to_send');
  if (error) throw new Error(`getApprovedSocialDraftsForContact: ${pgErr(error)}`);
  return (data ?? []).map((r) => ({ id: r.id as string, channel: r.channel as string, variantId: (r.variant_id as string) ?? null, body: r.body as string }));
}

/** Record the Gmail draft id on a drafts row after createDraft. send_status stays
 *  'approved_to_send' — the Gmail draft is staged for the operator to send manually (no autonomous send).
 *  This is the CRITICAL persist (the gmail_draft_id is the idempotency key the next run skips on), so it
 *  touches only the long-applied gmail_draft_id column — the thread id is a SEPARATE best-effort write
 *  (setDraftGmailThreadId) so a missing/late 0012 column can never orphan an already-created Gmail draft. */
export async function setDraftGmailDraftId(id: string, gmailDraftId: string): Promise<void> {
  const { error } = await supabase()
    .from('drafts')
    .update({ gmail_draft_id: gmailDraftId, updated_at: new Date().toISOString() })
    .eq('id', id);
  if (error) throw new Error(`setDraftGmailDraftId: ${pgErr(error)}`);
}

/** Record the Gmail thread id Gmail assigned the staged draft (the key findContactByThreadId matches
 *  an inbound reply on). Called BEST-EFFORT after the gmail_draft_id persist + cap debit, so a failure here
 *  (e.g. the 0012 column not yet applied during a deploy gap, or a transient error) degrades to email-based
 *  reply matching — it never unwinds or orphans the staged draft. */
export async function setDraftGmailThreadId(id: string, gmailThreadId: string): Promise<void> {
  const { error } = await supabase()
    .from('drafts')
    .update({ gmail_thread_id: gmailThreadId, updated_at: new Date().toISOString() })
    .eq('id', id);
  if (error) throw new Error(`setDraftGmailThreadId: ${pgErr(error)}`);
}

/** Stop-on-reply — the contact who owns a Gmail thread, via any of their staged drafts'
 *  gmail_thread_id. THE Phase-B reply key: it needs no revealed work_email (unlike findContactIdByEmail),
 *  so an inbound reply is attributed even before Phase C. A thread belongs to exactly one contact (each
 *  draft mints its own thread; follow-ups reuse it), so the first row is authoritative. */
export async function findContactByThreadId(threadId: string): Promise<string | null> {
  if (!threadId) return null;
  const { data, error } = await supabase()
    .from('drafts')
    .select('contact_id')
    .eq('gmail_thread_id', threadId)
    .not('contact_id', 'is', null)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`findContactByThreadId: ${pgErr(error)}`);
  return (data?.contact_id as string) ?? null;
}

/**
 * Seed the per-contact fresh-hook ledger at IGNITION with Touch-1's hook(s), so a
 * follow-up (draftFollowup/QA) actually excludes the hook Touch-1 already used. Inserting the campaign_state row
 * with an EMPTY hooks_used would leave `excludeHooks`/`hooksUsedForContact` empty on every Touch-2, and the
 * Drafter would re-run Touch-1's hook (e.g. new-leader → new-leader on consecutive touches). The
 * source of truth is the contact's actual Touch-1 draft copy (drafts.hook_id, touch_number=1). Email Touch-1 is an
 * A/B PAIR (two hook_ids) and the operator may send EITHER, so we seed BOTH (deduped) rather than picking one
 * non-deterministically — hooks_used is a set, so over-seeding by one hook is the safe direction (a follow-up just
 * avoids one extra hook). The contact's assigned_hook_id backstops it (a manual Touch-1 with no persisted draft, or
 * a draft whose hook was never stamped). Canonicalized so the stored ids match the catalog the exclusion checks
 * against. Best-effort: any read failure falls back to assigned_hook_id, then [] — never blocks ignition.
 */
async function seedHooksAtIgnition(contactId: string, assignedHookId: string | null): Promise<string[]> {
  const db = supabase();
  let hookIds: string[] = [];
  try {
    // The Touch-1 draft hooks are the ground truth (what actually went out); prefer them over the AE's assignment.
    // Both A/B variants are eligible — the operator may have sent either — so collect all Touch-1 hook_ids.
    const d = await db
      .from('drafts')
      .select('hook_id')
      .eq('contact_id', contactId)
      .eq('touch_number', 1)
      .eq('is_followup', false)
      .not('hook_id', 'is', null);
    if (!d.error) hookIds = ((d.data ?? []) as Array<{ hook_id: string | null }>).map((r) => r.hook_id).filter((h): h is string => !!h);
  } catch {
    /* best-effort — fall through to the contact's assigned hook */
  }
  if (hookIds.length === 0 && assignedHookId) hookIds = [assignedHookId];
  return [...new Set(hookIds.map((h) => canonicalizeHookId(h).id))];
}

/**
 * Ignition — start (or, on a later touch's send, re-anchor) the cadence clock on the operator's
 * MANUAL Touch-N send. The FIRST detected send for a contact INSERTS the campaign_state row (touch_number=1,
 * status='active', clock = sentAt + cadenceDays). A later send for an ACTIVE sequence re-anchors
 * last_touch_at/next_touch_due_at ONLY when this send is strictly newer — so a re-seen send on the nightly
 * 7-day rescan is a no-op, and a stopped/exhausted sequence is never reopened. gmail_thread_id is captured on
 * insert for reply matching/threading. No autonomous send: the clock anchors on the operator's real send.
 * Returns `ignited` (a NEW or re-ignited Touch-1 entered the sequence → the card moves Staged→In Sequence) +
 * `anchored` (the clock was set/re-anchored THIS call — true for an insert/re-ignite AND a normal active
 * re-anchor; false for a no-op on a terminal/stopped/re-seen send, so a caller never settles a dead card) +
 * the effective per-lead cadenceDays.
 */
export async function igniteOrAnchorCampaign(input: {
  contactId: string;
  sentAt: string;
  cadenceDays: number; // engine fallback (config) when the contact carries no per-lead cadence
  maxTouches: number; // engine fallback (config)
  gmailThreadId?: string | null;
  channel?: 'email' | 'linkedin' | 'x'; // the channel this campaign runs on (default 'email'). A
  // LinkedIn/X campaign has no Gmail thread (gmailThreadId stays null) and no auto-detected send, so its
  // CALLER (reconcileLinkedinSends) must guard ignition to insert-once — a persistent `linkedin-sent` label has
  // no fixed send timestamp, so an unguarded re-anchor would push the cadence clock forward every nightly run.
}): Promise<{ ignited: boolean; anchored: boolean; cadenceDays: number }> {
  const db = supabase();
  const sel = await db.from('campaign_state').select('status, last_touch_at, cadence_days, touch_number').eq('contact_id', input.contactId).maybeSingle();
  if (sel.error) throw new Error(`igniteOrAnchorCampaign(select): ${pgErr(sel.error)}`);
  if (!sel.data) {
    // NEW campaign — seed the cadence from the contact's per-lead touchPlan, COPIED here so the scheduler
    // reads campaign_state. Null ⇒ the engine default (config).
    // The re-engage window rides the same carrier — copied here so the exhaustion sweep reads campaign_state.
    const cRes = await db
      .from('contacts')
      .select('cadence_days, max_touches, touch_angles, cadence_rationale, re_engage_months, re_engage_rationale, assigned_hook_id')
      .eq('id', input.contactId)
      .maybeSingle();
    if (cRes.error) throw new Error(`igniteOrAnchorCampaign(contact): ${pgErr(cRes.error)}`);
    const c = (cRes.data ?? {}) as {
      cadence_days?: number | null;
      max_touches?: number | null;
      touch_angles?: string[] | null;
      cadence_rationale?: string | null;
      re_engage_months?: number | null;
      re_engage_rationale?: string | null;
      assigned_hook_id?: string | null;
    };
    const cadenceDays = c.cadence_days ?? input.cadenceDays;
    const maxTouches = c.max_touches ?? input.maxTouches;
    const dueAt = new Date(Date.parse(input.sentAt) + cadenceDays * 86400_000).toISOString();
    // Seed the fresh-hook ledger with Touch-1's hook so the FIRST follow-up excludes it.
    const seededHooks = await seedHooksAtIgnition(input.contactId, c.assigned_hook_id ?? null);
    const ins = await db
      .from('campaign_state')
      .insert({
        contact_id: input.contactId,
        channel: input.channel ?? 'email',
        status: 'active',
        touch_number: 1,
        max_touches: maxTouches,
        hooks_used: seededHooks, // Touch-1's hook, so Touch-2 picks a NEW angle ([] would repeat the hook)
        last_touch_at: input.sentAt,
        next_touch_due_at: dueAt,
        gmail_thread_id: input.gmailThreadId ?? null,
        cadence_days: c.cadence_days ?? null, // store the per-lead value (null ⇒ scheduler/re-anchor fall back to config)
        touch_angles: c.touch_angles ?? null,
        cadence_rationale: c.cadence_rationale ?? null,
        re_engage_months: c.re_engage_months ?? null, // null ⇒ the exhaustion sweep applies the tier default
        re_engage_rationale: c.re_engage_rationale ?? null,
      })
      .select('contact_id')
      .maybeSingle();
    if (ins.error) {
      if (ins.error.code === '23505') return { ignited: false, anchored: false, cadenceDays }; // concurrent ignite — the row already exists
      throw new Error(`igniteOrAnchorCampaign(insert): ${pgErr(ins.error)}`);
    }
    return { ignited: true, anchored: true, cadenceDays };
  }
  // Existing sequence: re-anchor an ACTIVE one only, and only for a strictly-newer send (idempotent + monotonic —
  // never rewind the clock on a re-seen send, never reopen a stopped/exhausted sequence). The clock uses the
  // campaign's OWN per-lead cadence (fixed at ignition); fall back to config if it has none.
  const cur = sel.data as { status: string; last_touch_at: string | null; cadence_days: number | null; touch_number: number };
  const cadenceDays = cur.cadence_days ?? input.cadenceDays;
  if (cur.status !== 'active') return { ignited: false, anchored: false, cadenceDays };
  if (cur.last_touch_at && Date.parse(cur.last_touch_at) >= Date.parse(input.sentAt)) return { ignited: false, anchored: false, cadenceDays };
  const dueAt = new Date(Date.parse(input.sentAt) + cadenceDays * 86400_000).toISOString();
  // RE-IGNITION: a re-engaged campaign was reset to touch_number=0 (reEngageReset); its FIRST send is a
  // fresh Touch-1, so bump touch_number 0→1 and capture the NEW thread (reEngageReset cleared gmail_thread_id). A
  // normal active campaign is touch_number≥1 → just re-anchor the clock. `ignited` ⇒ the card moves Staged→In
  // Sequence as a started sequence (intake), which is exactly right for a re-engaged Touch-1.
  const reIgnite = cur.touch_number === 0;
  const patch: Record<string, unknown> = { last_touch_at: input.sentAt, next_touch_due_at: dueAt, updated_at: new Date().toISOString() };
  if (reIgnite) {
    patch.touch_number = 1;
    patch.gmail_thread_id = input.gmailThreadId ?? null;
  }
  const upd = await db
    .from('campaign_state')
    .update(patch)
    .eq('contact_id', input.contactId)
    .eq('status', 'active'); // guard against a concurrent stop between the select and the update
  if (upd.error) throw new Error(`igniteOrAnchorCampaign(update): ${pgErr(upd.error)}`);
  return { ignited: reIgnite, anchored: true, cadenceDays };
}

/**
 * Stop — the safety crux. A thread/email-matched reply (stopped_reply), an operator gesture
 * (stopped_manual), or a delivery bounce (stopped_bounce — the address is dead, so further touches are
 * pointless) terminates the sequence and CLEARS next_touch_due_at so the scheduler can never re-pick it.
 * Stops an ACTIVE sequence OR one parked in `needs_disposition`: a reply (or a manual hold) that lands
 * AFTER the sequence exhausted-and-surfaced still WINS — "reply always wins" must hold through the fork
 * state, else a late reply would leave the card stuck in disposition limbo and a gesture/grace could close a
 * contact who actually replied.
 *
 * A MANUAL HOLD (stopped_manual) is the operator's EXPLICIT stop and reaches one MORE state: a campaign already
 * parked in `timeout` (spent, waiting out its cool-down to re-engage later). Excluding 'timeout' from the
 * updatable set would make a hold on a parked card a 0-row no-op, so the card would silently re-engage on
 * `re_engage_at` against the operator's instruction. For a hold we therefore also flip a parked row and
 * CLEAR re_engage_at (so the re-engage scheduler can never re-pick it). A reply/bounce keeps the narrower
 * set — a late reply to a parked card is already handled by the re-engage lifecycle gate, and a bounce on a parked
 * (not-currently-sending) card is meaningless — so the terminal disposition states stay closed to those two.
 * Idempotent — a re-seen reply, or a stop for a contact with no live campaign, matches 0 rows and is a safe no-op.
 * Returns rows stopped.
 */
export async function stopCampaign(contactId: string, status: 'stopped_reply' | 'stopped_manual' | 'stopped_bounce', reason?: string): Promise<number> {
  // A manual hold also terminates a `timeout`-parked campaign (and must null its re-engage clock); reply/bounce
  // only reach a live (active / surfaced) sequence.
  const stoppableStatuses = status === 'stopped_manual' ? ['active', 'needs_disposition', 'timeout'] : ['active', 'needs_disposition'];
  const patch: Record<string, unknown> = { status, stop_reason: reason ?? null, next_touch_due_at: null, updated_at: new Date().toISOString() };
  if (status === 'stopped_manual') patch.re_engage_at = null; // a held parked card must never re-engage later
  const { data, error } = await supabase()
    .from('campaign_state')
    .update(patch)
    .eq('contact_id', contactId)
    .in('status', stoppableStatuses)
    .select('contact_id');
  if (error) throw new Error(`stopCampaign: ${pgErr(error)}`);
  return (data ?? []).length;
}

/** A due follow-up: the campaign clock + the stored contact/account context the Drafter needs to write
 *  Touch-N. The orchestrator maps this into a synthetic QualifiedLead for draftFollowup. */
export interface DueCampaign {
  contactId: string;
  channel: string;
  touchNumber: number;
  maxTouches: number;
  hooksUsed: string[];
  gmailThreadId: string | null;
  nextTouchDueAt: string;
  lifecycleStage: string | null;
  cadenceDays: number | null; // per-lead cadence on this campaign; null ⇒ engine default (config)
  contact: {
    apolloContactId: string | null;
    fullName: string;
    title: string | null;
    assignedChannel: string | null;
    assignedHookId: string | null;
    company: string | null;
    triggerSignal: string | null;
    icpFitRationale: string | null;
  };
}

/** PostgREST returns a to-one embed as either an object or a single-element array depending on the relation;
 *  normalize to the object (or null). Mirrors getContactDossier's accounts handling. */
function embedOne(v: unknown): Record<string, unknown> | null {
  if (Array.isArray(v)) return (v[0] as Record<string, unknown>) ?? null;
  return (v as Record<string, unknown>) ?? null;
}

/**
 * The due-query — active sequences whose clock is due, oldest-due first, with the contact + account
 * context Touch-N needs. SAFETY (the stop-on-reply crux): the DB gate is status='active' (a replied/stopped sequence is
 * never 'active' — stopCampaign cleared it), and we ALSO exclude do_not_contact + any contact whose
 * lifecycle_stage is terminal (replied/positive/meeting/customer) — defense-in-depth so a contact who replied
 * is never returned even if a stop-write was missed. touch_number<max_touches is belt-and-suspenders with the
 * 'exhausted' status. The orchestrator re-checks per-lead before generating (a third gate).
 */
export async function getDueCampaigns(nowIso: string, limit: number): Promise<DueCampaign[]> {
  if (limit <= 0) return [];
  const { data, error } = await supabase()
    .from('campaign_state')
    .select(
      'contact_id, channel, touch_number, max_touches, hooks_used, gmail_thread_id, next_touch_due_at, cadence_days, ' +
        'contacts!campaign_state_contact_id_fkey!inner(apollo_contact_id, full_name, title, assigned_channel, assigned_hook_id, do_not_contact, lifecycle_stage, ' +
        'accounts(company_name, trigger_signal, icp_fit_rationale))',
    )
    .eq('status', 'active')
    .lte('next_touch_due_at', nowIso)
    .eq('contacts.do_not_contact', false)
    .order('next_touch_due_at', { ascending: true })
    .limit(limit);
  if (error) throw new Error(`getDueCampaigns: ${pgErr(error)}`);
  const TERMINAL = new Set(['replied', 'positive', 'meeting', 'customer']);
  const out: DueCampaign[] = [];
  for (const r of (data ?? []) as unknown as Array<Record<string, unknown>>) {
    const c = embedOne(r.contacts);
    if (!c) continue; // !inner guarantees a contact, but stay defensive
    const lifecycleStage = (c.lifecycle_stage as string) ?? null;
    const touchNumber = r.touch_number as number;
    const maxTouches = r.max_touches as number;
    // Two extra safety gates beyond status='active': never a replied/won contact; never an exhausted sequence.
    if (lifecycleStage && TERMINAL.has(lifecycleStage)) continue;
    if (touchNumber >= maxTouches) continue;
    const acct = embedOne(c.accounts);
    out.push({
      contactId: r.contact_id as string,
      channel: (r.channel as string) ?? 'email',
      touchNumber,
      maxTouches,
      hooksUsed: ((r.hooks_used as string[]) ?? []).filter(Boolean),
      gmailThreadId: (r.gmail_thread_id as string) ?? null,
      nextTouchDueAt: r.next_touch_due_at as string,
      lifecycleStage,
      cadenceDays: (r.cadence_days as number | null) ?? null,
      contact: {
        apolloContactId: (c.apollo_contact_id as string) ?? null,
        fullName: (c.full_name as string) ?? '(unknown)',
        title: (c.title as string) ?? null,
        assignedChannel: (c.assigned_channel as string) ?? null,
        assignedHookId: (c.assigned_hook_id as string) ?? null,
        company: (acct?.company_name as string) ?? null,
        triggerSignal: (acct?.trigger_signal as string) ?? null,
        icpFitRationale: (acct?.icp_fit_rationale as string) ?? null,
      },
    });
  }
  return out;
}

/** The current sequence row for a contact (per-lead re-check, defense in depth). Null = no campaign. */
export async function getCampaignState(
  contactId: string,
): Promise<{ status: string; touchNumber: number; maxTouches: number; hooksUsed: string[]; nextTouchDueAt: string | null } | null> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .select('status, touch_number, max_touches, hooks_used, next_touch_due_at')
    .eq('contact_id', contactId)
    .maybeSingle();
  if (error) throw new Error(`getCampaignState: ${pgErr(error)}`);
  if (!data) return null;
  return {
    status: data.status as string,
    touchNumber: data.touch_number as number,
    maxTouches: data.max_touches as number,
    hooksUsed: ((data.hooks_used as string[]) ?? []).filter(Boolean),
    nextTouchDueAt: (data.next_touch_due_at as string) ?? null,
  };
}

/**
 * Advance a sequence after Touch-N is generated/staged. The IDEMPOTENCY KEYSTONE: this is
 * a compare-and-swap — it advances ONLY when the row is still at `fromTouchNumber` AND 'active', so a same-day
 * re-run (or the nightly 7-day rescan) that already advanced matches 0 rows and CANNOT double-advance. Caller
 * passes the full new hooks_used set (old + the fresh hook) — server-side array_append isn't worth an RPC.
 *
 * The FINAL touch (touch_number == max_touches) is NOT retired to 'exhausted' here — it stays 'active'
 * with the clock handled exactly like any other staged touch (B/C clears it to null → the operator's send
 * re-anchors via igniteOrAnchorCampaign; Phase A emits now+cadence). getDueCampaigns already excludes
 * touch_number >= max_touches, so no Touch-(max+1) is ever generated; keeping it 'active' is what lets the final
 * staged-but-unsent touch be caught by the awaiting-send sweep and the send re-anchor (both gate on 'active').
 * Exhaustion is detected LATER — once the final touch is sent and ITS cadence elapses with no reply — by the
 * disposition sweep (getCampaignsAwaitingDisposition → markCampaignNeedsDisposition). Returns rows
 * advanced (0/1). The `maxTouches` field is kept on the input for call-site symmetry but does not drive status.
 */
export async function advanceCampaignTouch(input: {
  contactId: string;
  fromTouchNumber: number;
  hooksUsed: string[];
  nextTouchDueAt: string | null;
  maxTouches: number;
}): Promise<number> {
  const toTouch = input.fromTouchNumber + 1;
  const { data, error } = await supabase()
    .from('campaign_state')
    .update({
      touch_number: toTouch,
      status: 'active', // stays active even at the final touch — exhaustion is detected post-send+cadence
      hooks_used: input.hooksUsed,
      next_touch_due_at: input.nextTouchDueAt, // B/C: null (re-anchors on the operator's send); Phase A: now+cadence
      updated_at: new Date().toISOString(),
    })
    .eq('contact_id', input.contactId)
    .eq('touch_number', input.fromTouchNumber) // CAS guard — advance only from the expected touch
    .eq('status', 'active') // never advance a stopped sequence
    .select('contact_id');
  if (error) throw new Error(`advanceCampaignTouch: ${pgErr(error)}`);
  return (data ?? []).length;
}

export interface AwaitingSendStall {
  contactId: string;
  linearIssueId: string | null;
  touchNumber: number;
  maxTouches: number;
  stagedAt: string; // campaign_state.updated_at — when the follow-up was staged (the advance cleared the clock)
  fullName: string;
}

/**
 * STALLED follow-ups: an ACTIVE sequence whose next touch was STAGED (the Phase-B/C advance
 * cleared next_touch_due_at to null) but no send has been detected since, for longer than the grace window.
 * The cadence clock can't restart until the operator sends, so this is the ONLY signal for a stalled send.
 *
 * Why `status='active' AND next_touch_due_at IS NULL` pinpoints exactly that state (and nothing else):
 *  • a freshly-ignited / re-anchored campaign has next_touch_due_at = send + cadence (FUTURE, never null);
 *  • the ONLY writer that sets an ACTIVE row's due-date to null is advanceCampaignTouch on a B/C stage;
 *  • a stopped sequence is not 'active' (excluded).
 * The FINAL touch also stays 'active' with a null clock when staged (it is not flipped to
 * 'exhausted'), so a staged-but-unsent FINAL touch is correctly flagged here too ("Exhausted
 * AND awaiting-send → awaiting-send keeps visual priority until the send is detected"). Once that send re-anchors
 * the clock (future, not null) it drops out, and the disposition sweep takes over after its cadence elapses.
 * `updated_at` is the advance's timestamp (nothing else writes the row until the operator's send re-anchors it),
 * so `updated_at < beforeIso` == "staged > grace ago, still unsent". This deliberately does NOT flag
 * staged-but-unsent Touch-1 / A/B-loser drafts (no campaign row, or a future-dated clock) — only live
 * sequences whose owed touch has stalled. `touch_number >= 1` excludes the re-engage transient (a
 * re-engaged campaign is reset to active + touch_number=0 + null clock while its fresh Touch-1 awaits operator
 * review — that's not a stalled staged send, and it lives in Ready for Review, not In Sequence).
 */
export async function getAwaitingSendStalls(beforeIso: string): Promise<AwaitingSendStall[]> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .select('contact_id, touch_number, max_touches, updated_at, contacts!campaign_state_contact_id_fkey!inner(full_name, linear_issue_id, do_not_contact)')
    .eq('status', 'active')
    .is('next_touch_due_at', null)
    .gte('touch_number', 1) // exclude the re-engage transient (active + touch_number=0)
    .lt('updated_at', beforeIso)
    .eq('contacts.do_not_contact', false);
  if (error) throw new Error(`getAwaitingSendStalls: ${pgErr(error)}`);
  const out: AwaitingSendStall[] = [];
  for (const r of (data ?? []) as unknown as Array<Record<string, unknown>>) {
    const c = embedOne(r.contacts);
    if (!c) continue; // !inner guarantees a contact, but stay defensive
    out.push({
      contactId: r.contact_id as string,
      linearIssueId: (c.linear_issue_id as string) ?? null,
      touchNumber: r.touch_number as number,
      maxTouches: r.max_touches as number,
      stagedAt: r.updated_at as string,
      fullName: (c.full_name as string) ?? '',
    });
  }
  return out;
}

/** An exhausted sequence whose final touch has been SENT and whose cadence has now elapsed with no
 *  reply: the moment it owes a fork decision. Carries the context the PM recommendation + comment
 *  need (tier for recommendDisposition, account name for the multi-thread option, the AE's stored re-engage
 *  window, the card to surface on). */
export interface DispositionCandidate {
  contactId: string;
  linearIssueId: string | null;
  touchNumber: number;
  maxTouches: number;
  tier: string | null;
  fullName: string;
  account: string | null;
  reEngageMonths: number | null;
  reEngageRationale: string | null;
}

/**
 * Disposition detector — sequences ready for a fork decision: the final touch has been sent and ITS
 * cadence has now elapsed with no reply. The query mirrors getDueCampaigns (status='active' AND a
 * real due-date that's now elapsed) but is its COMPLEMENT: getDueCampaigns generates the next touch for
 * touch_number < max_touches; this surfaces disposition for touch_number >= max_touches. A campaign is in exactly
 * one set, so they never double-act on the same row.
 *
 * Why this pinpoints "final touch sent + cadence elapsed":
 *  • a staged-but-unsent final touch has next_touch_due_at = null → `.lte(.., now)` excludes it (it's still
 *    awaiting-send, not yet sent — correctly handled by getAwaitingSendStalls instead);
 *  • a sent final touch waiting out its reply window has a FUTURE clock → excluded until it elapses;
 *  • once that clock is <= now with the row still 'active' (no reply stopped it), the sequence is spent.
 * Belt-and-suspenders lifecycle/dnc gates mirror getDueCampaigns (a replied/won contact is never surfaced even
 * if a stop-write was missed). touch_number >= max_touches is checked in JS (PostgREST has no column-to-column
 * filter — same pattern as getDueCampaigns).
 */
export async function getCampaignsAwaitingDisposition(nowIso: string): Promise<DispositionCandidate[]> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .select(
      'contact_id, touch_number, max_touches, next_touch_due_at, re_engage_months, re_engage_rationale, ' +
        'contacts!campaign_state_contact_id_fkey!inner(full_name, tier, linear_issue_id, do_not_contact, lifecycle_stage, accounts(company_name))',
    )
    .eq('status', 'active')
    .lte('next_touch_due_at', nowIso)
    .eq('contacts.do_not_contact', false)
    .order('next_touch_due_at', { ascending: true });
  if (error) throw new Error(`getCampaignsAwaitingDisposition: ${pgErr(error)}`);
  const TERMINAL = new Set(['replied', 'positive', 'meeting', 'customer']);
  const out: DispositionCandidate[] = [];
  for (const r of (data ?? []) as unknown as Array<Record<string, unknown>>) {
    const c = embedOne(r.contacts);
    if (!c) continue; // !inner guarantees a contact, but stay defensive
    const lifecycleStage = (c.lifecycle_stage as string) ?? null;
    const touchNumber = r.touch_number as number;
    const maxTouches = r.max_touches as number;
    if (lifecycleStage && TERMINAL.has(lifecycleStage)) continue; // never surface a replied/won contact
    if (touchNumber < maxTouches) continue; // not yet the final touch — getDueCampaigns owns this row
    const acct = embedOne(c.accounts);
    out.push({
      contactId: r.contact_id as string,
      linearIssueId: (c.linear_issue_id as string) ?? null,
      touchNumber,
      maxTouches,
      tier: (c.tier as string) ?? null,
      fullName: (c.full_name as string) ?? '',
      account: (acct?.company_name as string) ?? null,
      reEngageMonths: (r.re_engage_months as number | null) ?? null,
      reEngageRationale: (r.re_engage_rationale as string | null) ?? null,
    });
  }
  return out;
}

/**
 * Flip an exhausted-and-elapsed sequence into the 'needs_disposition' state. THE IDEMPOTENCY BARRIER
 * for surfacing: a compare-and-swap guarded on (status='active' AND touch_number=fromTouchNumber), so it flips
 * exactly once even if two crons race — the loser matches 0 rows. The caller posts the PM's options comment ONLY
 * when this returns 1, so the comment can never be duplicated. A reply landing between detect and flip flips the
 * row to 'stopped_reply' first → this matches 0 rows → no disposition is surfaced (the reply WON). Returns rows
 * flipped (0/1). Surfacing only: it sets NO disposition / re_engage_at — that is resolveDisposition's job.
 */
export async function markCampaignNeedsDisposition(contactId: string, fromTouchNumber: number): Promise<number> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .update({ status: 'needs_disposition', updated_at: new Date().toISOString() })
    .eq('contact_id', contactId)
    .eq('touch_number', fromTouchNumber) // CAS guard — the final touch never advances, but guard anyway
    .eq('status', 'active') // never flip a stopped/replied or already-surfaced sequence
    .select('contact_id');
  if (error) throw new Error(`markCampaignNeedsDisposition: ${pgErr(error)}`);
  return (data ?? []).length;
}

/** The context a disposition decision needs (tier for the recommendation/default window, the AE's
 *  stored window, the account name + card). Read for one contact (the gesture path) or in bulk (the grace).
 *  `surfacedAtIso` is the row's updated_at — for a needs_disposition row this is the surfacing flip's time
 *  (markCampaignNeedsDisposition; nothing rewrites the row until resolution), so the gesture pass can ignore a
 *  disp-* COMMENT that predates the CURRENT cycle's surfacing (no stale-cycle replay). */
export interface DispositionContext {
  contactId: string;
  status: string;
  tier: string | null;
  reEngageMonths: number | null;
  account: string | null;
  linearIssueId: string | null;
  surfacedAtIso: string | null;
}

function mapDispositionContext(r: Record<string, unknown>): DispositionContext | null {
  const c = embedOne(r.contacts);
  if (!c) return null; // !inner guarantees a contact, but stay defensive
  const acct = embedOne(c.accounts);
  return {
    contactId: r.contact_id as string,
    status: r.status as string,
    tier: (c.tier as string) ?? null,
    reEngageMonths: (r.re_engage_months as number | null) ?? null,
    account: (acct?.company_name as string) ?? null,
    linearIssueId: (c.linear_issue_id as string) ?? null,
    surfacedAtIso: (r.updated_at as string) ?? null,
  };
}

/** The disposition context for ONE contact (the gesture path: the operator dropped a `disp-*` label/
 *  comment, and the enactment needs the tier + stored window to compute a Timeout clock). Null = no campaign. */
export async function getDispositionContext(contactId: string): Promise<DispositionContext | null> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .select('contact_id, status, re_engage_months, updated_at, contacts!campaign_state_contact_id_fkey!inner(tier, linear_issue_id, accounts(company_name))')
    .eq('contact_id', contactId)
    .maybeSingle();
  if (error) throw new Error(`getDispositionContext: ${pgErr(error)}`);
  if (!data) return null;
  return mapDispositionContext(data as unknown as Record<string, unknown>);
}

/**
 * The 7-day grace reader: sequences surfaced for a fork decision (`needs_disposition`) that the
 * operator hasn't acted on within the grace window. `updated_at` is the surfacing flip's timestamp
 * (markCampaignNeedsDisposition; nothing rewrites the row until a gesture/grace resolves it), so
 * `updated_at < beforeIso` == "surfaced > grace ago, still undecided". The dnc + terminal-lifecycle gates mirror
 * the detector (never auto-apply to a contact who replied/won after surfacing). The caller runs
 * recommendDisposition on each and auto-applies it (Timeout for a warm A/B/C, Close for an untiered).
 */
export async function getCampaignsNeedingGrace(beforeIso: string): Promise<DispositionContext[]> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .select('contact_id, status, re_engage_months, updated_at, contacts!campaign_state_contact_id_fkey!inner(tier, linear_issue_id, do_not_contact, lifecycle_stage, accounts(company_name))')
    .eq('status', 'needs_disposition')
    .lt('updated_at', beforeIso)
    .eq('contacts.do_not_contact', false);
  if (error) throw new Error(`getCampaignsNeedingGrace: ${pgErr(error)}`);
  const TERMINAL = new Set(['replied', 'positive', 'meeting', 'customer']);
  const out: DispositionContext[] = [];
  for (const r of (data ?? []) as unknown as Array<Record<string, unknown>>) {
    const c = embedOne(r.contacts);
    if (!c) continue;
    const lifecycleStage = (c.lifecycle_stage as string) ?? null;
    if (lifecycleStage && TERMINAL.has(lifecycleStage)) continue; // a late win after surfacing — never auto-close it
    const ctx = mapDispositionContext(r);
    if (ctx) out.push(ctx);
  }
  return out;
}

/**
 * Enact a disposition: CAS-flip a surfaced sequence (`needs_disposition`) to its terminal state.
 * THE idempotency barrier: guarded on `status='needs_disposition'`, so an operator gesture and the 7-day grace
 * (two crons) can't double-enact — the loser matches 0 rows. CLOSE → `closed_no_response` (the clock stays null);
 * TIMEOUT → `timeout` + `re_engage_at` (the clock the re-engage scheduler reads) + `re_engage_months`;
 * MULTI-THREAD → `multithread_spawned` (terminal for the OLD contact; `spawned_contact_id` stays
 * null = "recycle pending source" until the recycle phase sources a sibling). Returns rows flipped (0/1). The
 * board move is the caller's job (done only on a winning flip). The learning ledger is the caller's job too.
 */
export async function resolveDisposition(input: {
  contactId: string;
  kind: 'close' | 'timeout' | 'multithread';
  reEngageAtIso?: string | null;
  reEngageMonths?: number | null;
}): Promise<number> {
  const now = new Date().toISOString();
  let patch: Record<string, unknown>;
  if (input.kind === 'close') {
    patch = { status: 'closed_no_response', disposition: 'close', re_engage_at: null, updated_at: now };
  } else if (input.kind === 'multithread') {
    // Terminal for the old contact; spawned_contact_id is left null (the recycle phase sets it when it sources).
    patch = { status: 'multithread_spawned', disposition: 'multithread', re_engage_at: null, updated_at: now };
  } else {
    patch = { status: 'timeout', disposition: 'timeout', re_engage_at: input.reEngageAtIso ?? null, re_engage_months: input.reEngageMonths ?? null, updated_at: now };
  }
  const { data, error } = await supabase()
    .from('campaign_state')
    .update(patch)
    .eq('contact_id', input.contactId)
    .eq('status', 'needs_disposition') // CAS guard — enact exactly once; never touch an active/stopped/already-resolved row
    .select('contact_id');
  if (error) throw new Error(`resolveDisposition: ${pgErr(error)}`);
  return (data ?? []).length;
}

/** A parked (Timeout) sequence whose re-engage clock has fired: the moment to RE-QUALIFY the same
 *  contact on a FRESH trigger (or close). Carries the stored context to rebuild a candidate for the AE + the
 *  guard counter + the old (stale) trigger the re-qualify directive must NOT reuse. */
export interface TimeoutCampaign {
  contactId: string;
  apolloContactId: string | null;
  fullName: string;
  title: string | null;
  tier: string | null;
  linkedinUrl: string | null; // for the suppression-key match (dedupeKeyFor prefers it — must reproduce the original key)
  reEngageCount: number;
  hooksUsed: string[];
  linearIssueId: string | null;
  lifecycleStage: string | null;
  account: { companyName: string | null; domain: string | null; vertical: string | null; triggerSignal: string | null; icpFitRationale: string | null } | null;
}

/**
 * The timeout re-engage due-query: sequences parked in Timeout whose `re_engage_at` has elapsed.
 * Symmetric with getDueCampaigns/getCampaignsAwaitingDisposition (status gate + an elapsed clock). The dnc gate
 * is applied in SQL; the lifecycle-terminal skip is left to the caller (a replied/won contact is re-checked +
 * skipped before re-qualifying — surfaced here, not silently dropped, so it can be closed honestly).
 * `re_engage_count` rides along so the caller enforces the ≤2 cap BEFORE spending an AE re-qualify call.
 */
export async function getTimeoutCampaignsDue(nowIso: string): Promise<TimeoutCampaign[]> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .select(
      'contact_id, hooks_used, re_engage_count, ' +
        'contacts!campaign_state_contact_id_fkey!inner(apollo_contact_id, full_name, title, tier, linkedin_url, linear_issue_id, do_not_contact, lifecycle_stage, ' +
        'accounts(company_name, domain, vertical, trigger_signal, icp_fit_rationale))',
    )
    .eq('status', 'timeout')
    .lte('re_engage_at', nowIso)
    .eq('contacts.do_not_contact', false)
    .order('re_engage_at', { ascending: true });
  if (error) throw new Error(`getTimeoutCampaignsDue: ${pgErr(error)}`);
  const out: TimeoutCampaign[] = [];
  for (const r of (data ?? []) as unknown as Array<Record<string, unknown>>) {
    const c = embedOne(r.contacts);
    if (!c) continue; // !inner guarantees a contact, but stay defensive
    const acct = embedOne(c.accounts);
    out.push({
      contactId: r.contact_id as string,
      apolloContactId: (c.apollo_contact_id as string) ?? null,
      fullName: (c.full_name as string) ?? '',
      title: (c.title as string) ?? null,
      tier: (c.tier as string) ?? null,
      linkedinUrl: (c.linkedin_url as string) ?? null,
      reEngageCount: (r.re_engage_count as number) ?? 0,
      hooksUsed: ((r.hooks_used as string[]) ?? []).filter(Boolean),
      linearIssueId: (c.linear_issue_id as string) ?? null,
      lifecycleStage: (c.lifecycle_stage as string) ?? null,
      account: acct
        ? {
            companyName: (acct.company_name as string) ?? null,
            domain: (acct.domain as string) ?? null,
            vertical: (acct.vertical as string) ?? null,
            triggerSignal: (acct.trigger_signal as string) ?? null,
            icpFitRationale: (acct.icp_fit_rationale as string) ?? null,
          }
        : null,
    });
  }
  return out;
}

/**
 * RE-ENGAGE RESET: a re-qualify found a fresh trigger, so the parked sequence restarts as a brand-new
 * Touch-1. Resets the row to a PRE-IGNITION state — status='active', touch_number=0 (the unambiguous "re-engaged,
 * not yet re-sent" sentinel igniteOrAnchorCampaign re-ignites on the operator's next send), clock/last_touch/thread
 * cleared, disposition + re_engage_at cleared — and increments the guard. KEEPS hooks_used so fresh-hook
 * enforcement survives the cool-down, and keeps the per-lead cadence/max. CAS-guarded on status='timeout' (the
 * idempotency barrier: a second nightly sees 'active' → 0 rows, no double-reset/double-increment). `newReEngageCount`
 * is the caller's reEngageCount+1 (PostgREST has no col=col+1; the CAS makes passing the value safe). Returns rows.
 */
export async function reEngageReset(contactId: string, newReEngageCount: number): Promise<number> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .update({
      status: 'active',
      touch_number: 0,
      next_touch_due_at: null,
      last_touch_at: null,
      gmail_thread_id: null,
      disposition: null,
      re_engage_at: null,
      re_engage_count: newReEngageCount,
      updated_at: new Date().toISOString(),
    })
    .eq('contact_id', contactId)
    .eq('status', 'timeout') // CAS — reset exactly once from the parked state
    .select('contact_id');
  if (error) throw new Error(`reEngageReset: ${pgErr(error)}`);
  return (data ?? []).length;
}

/** A re-engage reset that was flipped to the pre-ignition state but never materialized a fresh Touch-1
 *  (the run died between reEngageReset and the per-lead draft persist). Carries the guard counter so the
 *  self-heal re-parks it WITHOUT re-inflating re_engage_count on retry. */
export interface StrandedReEngageReset {
  contactId: string;
  reEngageCount: number;
}

/**
 * The STRANDED re-engage reset detector. reEngageReset mutates the row to
 * status='active' + touch_number=0 + null clock BEFORE the fresh Touch-1 is durably materialized (that happens
 * downstream, once the pursued lead flows openTickets → runLeadChain in the merged nightly). A crash in between
 * strands the row in a pre-ignition state that NO sweep owns: getDueCampaigns needs a due-date (null → excluded),
 * getAwaitingSendStalls needs touch_number >= 1 (0 → excluded), getCampaignsAwaitingDisposition needs
 * touch_number >= max_touches (0 → excluded). It would sit 'active' forever, neither re-sending nor re-engaging.
 *
 * TWO-STEP PREDICATE — the campaign-row signature alone is NOT sufficient:
 *  1. SIGNATURE: status='active' AND touch_number=0 AND next_touch_due_at IS NULL, older than the grace
 *     (`updated_at < beforeIso`). But this is ALSO the NORMAL state of a SUCCESSFULLY materialized re-engage
 *     awaiting the operator's MANUAL Touch-1 send (Phase B sends are all manual): the same nightly persists +
 *     stages the fresh Touch-1, then the row legitimately sits pre-ignition for however many DAYS the operator
 *     takes to send — intake's ignition re-anchor fires only on the DETECTED send, and a sent Touch-1 can sit
 *     pre-ignition for days before its send is detected. Re-parking those would loop
 *     reset→re-qualify→reset, incrementing re_engage_count toward the forced close within ~2 days of
 *     ordinary operator send latency, and re-drafting over the staged Touch-1 each cycle.
 *  2. MATERIALIZATION CHECK: a candidate is stranded ONLY IF no touch_number=1 draft row was touched at-or-after
 *     the campaign row's updated_at (the reset time — nothing else rewrites a row while it keeps the pre-ignition
 *     signature). The per-lead persist (persistOneLeadCrm → upsertDraft) UPSERTS the fresh Touch-1 over the prior
 *     cycle's rows on the 0013 identity (contact_id, channel, variant_id, touch_number), explicitly refreshing
 *     drafts.updated_at — so a materialized cycle ALWAYS leaves a row-touch >= the reset, and a true crash (died
 *     before the persist) NEVER does: prior-cycle rows keep their old updated_at and can't mask a crash. PostgREST
 *     has no cross-table column comparison, so this is a second bounded query over the (few) candidate ids,
 *     compared in JS via Date.parse (robust to timestamptz serialization differences).
 *
 * The materialization check deliberately counts ANY touch_number=1 row-touch — including a QA/PM-HELD draft
 * (review_status='held', never staged) and a staged-but-unsent one (gmail_draft_id set): those are
 * operator-visible decision states (Held card / Ready for Review / Staged), not crashes, and re-parking them
 * would churn AE re-qualifies against a decision the operator simply hasn't acted on yet. The dnc gate mirrors
 * the other disposition readers. The caller RE-PARKS each survivor back to `timeout` with re_engage_at=now so the next
 * pass re-qualifies it cleanly (the self-heal), without double-counting the guard.
 */
export async function getStrandedReEngageResets(beforeIso: string): Promise<StrandedReEngageReset[]> {
  const db = supabase();
  const { data, error } = await db
    .from('campaign_state')
    .select('contact_id, re_engage_count, updated_at, contacts!campaign_state_contact_id_fkey!inner(do_not_contact)')
    .eq('status', 'active')
    .eq('touch_number', 0)
    .is('next_touch_due_at', null)
    .lt('updated_at', beforeIso)
    .eq('contacts.do_not_contact', false);
  if (error) throw new Error(`getStrandedReEngageResets(campaign): ${pgErr(error)}`);
  const candidates: Array<StrandedReEngageReset & { resetAtMs: number }> = [];
  for (const r of (data ?? []) as unknown as Array<Record<string, unknown>>) {
    candidates.push({
      contactId: r.contact_id as string,
      reEngageCount: (r.re_engage_count as number) ?? 0,
      resetAtMs: Date.parse((r.updated_at as string) ?? '') || 0,
    });
  }
  if (candidates.length === 0) return [];

  // Step 2 — the materialization check (see docstring): any Touch-1 draft row touched at-or-after the reset means
  // the cycle DID materialize (persisted; possibly held, staged, or awaiting the manual send) → NOT stranded.
  const drafts = await db
    .from('drafts')
    .select('contact_id, updated_at')
    .in('contact_id', candidates.map((c) => c.contactId))
    .eq('touch_number', 1);
  if (drafts.error) throw new Error(`getStrandedReEngageResets(drafts): ${pgErr(drafts.error)}`);
  const latestTouchMs = new Map<string, number>();
  for (const r of (drafts.data ?? []) as unknown as Array<Record<string, unknown>>) {
    const id = r.contact_id as string;
    const t = Date.parse((r.updated_at as string) ?? '') || 0;
    if (t > (latestTouchMs.get(id) ?? -1)) latestTouchMs.set(id, t);
  }
  return candidates
    .filter((c) => (latestTouchMs.get(c.contactId) ?? -1) < c.resetAtMs) // no fresh Touch-1 since the reset ⇒ truly stranded
    .map(({ contactId, reEngageCount }) => ({ contactId, reEngageCount }));
}

/**
 * RE-PARK a stranded re-engage reset. Reverts the orphaned pre-ignition row
 * (status='active', touch_number=0, null clock) back to a parked `timeout` with re_engage_at=`reEngageAtIso`
 * (the caller passes `now`) so the very next re-engage pass re-qualifies it — closing the crash-stranding window.
 * CAS-guarded on (status='active' AND touch_number=0) so it fires exactly once and can NEVER clobber a live
 * sequence (touch_number >= 1) that raced past it. re_engage_count is preserved (passed back in) — the original
 * increment already happened in reEngageReset, so re-parking must not inflate the guard. Returns rows (0/1).
 */
export async function reparkStrandedReEngage(contactId: string, reEngageAtIso: string, reEngageCount: number): Promise<number> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .update({ status: 'timeout', disposition: 'timeout', re_engage_at: reEngageAtIso, re_engage_count: reEngageCount, updated_at: new Date().toISOString() })
    .eq('contact_id', contactId)
    .eq('status', 'active')
    .eq('touch_number', 0) // CAS — only the stranded pre-ignition reset; never a live touch_number>=1 sequence
    .select('contact_id');
  if (error) throw new Error(`reparkStrandedReEngage: ${pgErr(error)}`);
  return (data ?? []).length;
}

/**
 * DEFER a due timeout re-engage without closing it. Bumps re_engage_at forward
 * to `reEngageAtIso` (the caller passes a short cool-down from now) so the row stays PARKED in `timeout` and
 * re-qualifies on a near-future run, instead of being irreversibly `closed_no_response`. Used for a candidate the
 * re-qualify AE OMITTED from its output entirely (never scored) — an omission is "not yet evaluated", NOT the
 * "checked and found no fresh trigger" that the fail-safe close is for; closing it would kill a warm
 * account the AE never actually judged. CAS-guarded on status='timeout' so it can't touch a row a concurrent run
 * reset/closed. Does NOT touch re_engage_count (no attempt was consumed). Returns rows (0/1).
 */
export async function deferReEngage(contactId: string, reEngageAtIso: string): Promise<number> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .update({ re_engage_at: reEngageAtIso, updated_at: new Date().toISOString() })
    .eq('contact_id', contactId)
    .eq('status', 'timeout') // CAS — only a still-parked row; never a reset/closed one
    .select('contact_id');
  if (error) throw new Error(`deferReEngage: ${pgErr(error)}`);
  return (data ?? []).length;
}

/**
 * Close a parked sequence for good (no fresh trigger found, or the ≤2 re-engage cap hit). CAS-guarded
 * on status='timeout' so it fires exactly once and never reopens a row a concurrent reset already restarted. The
 * caller writes the suppression dedupe + the board move (Held) only on a winning flip. Returns rows.
 */
export async function closeReEngageCampaign(contactId: string): Promise<number> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .update({ status: 'closed_no_response', disposition: 'close', re_engage_at: null, updated_at: new Date().toISOString() })
    .eq('contact_id', contactId)
    .eq('status', 'timeout')
    .select('contact_id');
  if (error) throw new Error(`closeReEngageCampaign: ${pgErr(error)}`);
  return (data ?? []).length;
}

// ── MULTI-THREAD RECYCLE: source a NEW seat at an account whose prior contact got no reply.

/** A campaign awaiting a recycle (a NEW sibling sourced at the same account). Two sources:
 *  • GESTURE — status='multithread_spawned' (the operator's disp-multithread; any tier), spawned_contact_id IS NULL.
 *  • AUTO-FIRE — status='closed_no_response' AND tier='A', spawned_contact_id IS NULL.
 *  spawned_contact_id is the recycle idempotency marker: a real sibling uuid (success) OR the row's OWN contact_id
 *  (a "recycle attempted, no/over-cap seat" sentinel) — either removes it from this scan so it never re-spends. */
export interface RecyclePendingCampaign {
  contactId: string;
  apolloContactId: string | null; // the OLD seat (ledger context)
  status: string; // 'multithread_spawned' (gesture) | 'closed_no_response' (auto-fire) — drives the fail-closed path
  accountId: string | null;
  tier: string | null;
  title: string | null; // the OLD seat's role (ledger)
  linearIssueId: string | null; // the OLD card (PM note)
  reEngageMonths: number | null; // the gesture-no-seat degrade-to-Timeout window
  lifecycleStage: string | null;
  account: { companyName: string | null; domain: string | null; vertical: string | null; accountIdentity: string | null; triggerSignal: string | null; icpFitRationale: string | null } | null;
}

const RECYCLE_SELECT =
  'contact_id, status, re_engage_months, ' +
  'contacts!campaign_state_contact_id_fkey!inner(apollo_contact_id, account_id, title, tier, linear_issue_id, do_not_contact, lifecycle_stage, ' +
  'accounts(company_name, domain, vertical, account_identity, trigger_signal, icp_fit_rationale))';
const RECYCLE_TERMINAL_LIFECYCLE = new Set(['replied', 'positive', 'meeting', 'customer']);

function mapRecyclePending(r: Record<string, unknown>): RecyclePendingCampaign | null {
  const c = embedOne(r.contacts);
  if (!c) return null;
  const acct = embedOne(c.accounts);
  return {
    contactId: r.contact_id as string,
    apolloContactId: (c.apollo_contact_id as string) ?? null,
    status: r.status as string,
    accountId: (c.account_id as string) ?? null,
    tier: (c.tier as string) ?? null,
    title: (c.title as string) ?? null,
    linearIssueId: (c.linear_issue_id as string) ?? null,
    reEngageMonths: (r.re_engage_months as number | null) ?? null,
    lifecycleStage: (c.lifecycle_stage as string) ?? null,
    account: acct
      ? {
          companyName: (acct.company_name as string) ?? null,
          domain: (acct.domain as string) ?? null,
          vertical: (acct.vertical as string) ?? null,
          accountIdentity: (acct.account_identity as string) ?? null,
          triggerSignal: (acct.trigger_signal as string) ?? null,
          icpFitRationale: (acct.icp_fit_rationale as string) ?? null,
        }
      : null,
  };
}

/**
 * Campaigns awaiting a multi-thread recycle. The GESTURE source (multithread_spawned, any tier) is
 * always read; the AUTO-FIRE source (closed_no_response + A-tier) is read ONLY when autoFire is on.
 * Both gate on spawned_contact_id IS NULL (un-recycled) + do_not_contact=false; a late-won contact (terminal
 * lifecycle) is filtered in JS (the caller resolves it without sourcing). Two queries because the statuses are
 * disjoint; merged here. The OLD card stays in its terminal state — recycle spawns a SIBLING, never reopens it.
 */
export async function getRecyclePendingCampaigns(autoFire: boolean): Promise<RecyclePendingCampaign[]> {
  const db = supabase();
  const gesture = await db
    .from('campaign_state')
    .select(RECYCLE_SELECT)
    .eq('status', 'multithread_spawned')
    .is('spawned_contact_id', null)
    .eq('contacts.do_not_contact', false);
  if (gesture.error) throw new Error(`getRecyclePendingCampaigns(gesture): ${pgErr(gesture.error)}`);
  const rows = [...((gesture.data ?? []) as unknown as Array<Record<string, unknown>>)];
  if (autoFire) {
    const auto = await db
      .from('campaign_state')
      .select(RECYCLE_SELECT)
      .eq('status', 'closed_no_response')
      .eq('contacts.tier', 'A')
      .is('spawned_contact_id', null)
      .eq('contacts.do_not_contact', false);
    if (auto.error) throw new Error(`getRecyclePendingCampaigns(autofire): ${pgErr(auto.error)}`);
    rows.push(...((auto.data ?? []) as unknown as Array<Record<string, unknown>>));
  }
  const out: RecyclePendingCampaign[] = [];
  for (const r of rows) {
    const m = mapRecyclePending(r);
    if (!m) continue;
    if (m.lifecycleStage && RECYCLE_TERMINAL_LIFECYCLE.has(m.lifecycleStage)) continue; // a late win — never recycle
    out.push(m);
  }
  return out;
}

/** Every contact at an account that has EVER been in campaign_state (any status) — both the recycle account cap
 *  (count of distinct contacts tried) and the recycleContact exclusion list (apollo ids it must not
 *  rediscover, so it can't loop onto a contact already worked). Keyed by contacts.account_id. */
export async function getAccountCampaignContacts(accountId: string): Promise<Array<{ contactId: string; apolloContactId: string | null }>> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .select('contact_id, contacts!campaign_state_contact_id_fkey!inner(apollo_contact_id, account_id)')
    .eq('contacts.account_id', accountId);
  if (error) throw new Error(`getAccountCampaignContacts: ${pgErr(error)}`);
  const out: Array<{ contactId: string; apolloContactId: string | null }> = [];
  for (const r of (data ?? []) as unknown as Array<Record<string, unknown>>) {
    const c = embedOne(r.contacts);
    out.push({ contactId: r.contact_id as string, apolloContactId: (c?.apollo_contact_id as string) ?? null });
  }
  return out;
}

/**
 * GTM_RECYCLE_BENCH_FIRST — bench contacts at an account, best-first (one-ticket-per-company
 * secondaries, GTM_ACCOUNT_TICKETS: status='bench', account_id set — real decision-makers the SDR
 * already found and the AE already scored, never given their own ticket — see ticket-lifecycle.ts's
 * benchUpsertLead). recycle.ts reads this BEFORE spending Apollo on a brand-new account-scoped SDR search:
 * promoting an already-known bench contact is free (their work_email usually already rode along via
 * GTM_EAGER_REVEAL). email_bounced_at IS NULL excludes a contact whose on-file address is already known-dead
 * (0021) — promoting it would only earn another bounce. Ordered by score DESC so the caller's "best untried"
 * pick is just the first non-excluded row.
 *
 * NOTE: a bench contact never gets its own campaign_state row until it's actually promoted + sent, so this
 * query alone can't distinguish "never tried" from "bench, previously promoted, and already closed" — the
 * caller (recycle.ts) filters against the SAME account_contacts_tried guard getAccountCampaignContacts feeds
 * (a bench contact with an existing campaign_state row is definitionally already tried).
 *
 * do_not_contact=false is REQUIRED here, same as every other account-scoped outreach reader in this file
 * (findActiveAccountTicket, getRecyclePendingCampaigns, getDueCampaigns, getTimeoutCampaignsDue, …) — 0023's
 * write path exists precisely so an opted-out contact can never be re-approached via "a recycle 'new seat'".
 */
export interface BenchContact {
  contactId: string;
  apolloContactId: string | null;
  fullName: string;
  title: string | null;
  seniority: string | null;
  linkedinUrl: string | null;
  score: number | null;
  insights: string[];
  sources: Array<{ label: string; url: string }>;
}

export async function getBenchContactsForAccount(accountId: string): Promise<BenchContact[]> {
  const { data, error } = await supabase()
    .from('contacts')
    .select('id, apollo_contact_id, full_name, title, seniority, linkedin_url, score, insights, sources')
    .eq('account_id', accountId)
    .eq('status', 'bench')
    .eq('do_not_contact', false)
    .is('email_bounced_at', null)
    .order('score', { ascending: false, nullsFirst: false });
  if (error) throw new Error(`getBenchContactsForAccount: ${pgErr(error)}`);
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    contactId: r.id as string,
    apolloContactId: (r.apollo_contact_id as string | null) ?? null,
    fullName: (r.full_name as string) ?? '',
    title: (r.title as string | null) ?? null,
    seniority: (r.seniority as string | null) ?? null,
    linkedinUrl: (r.linkedin_url as string | null) ?? null,
    score: (r.score as number | null) ?? null,
    insights: (r.insights as string[] | null) ?? [],
    sources: (r.sources as Array<{ label: string; url: string }> | null) ?? [],
  }));
}

/**
 * Mark a recycle-pending campaign RESOLVED by stamping spawned_contact_id. THE recycle idempotency
 * barrier: CAS-guarded on spawned_contact_id IS NULL, so a concurrent nightly can't double-source / double-emit —
 * the loser matches 0 rows. Two encodings: spawnedContactId = a DIFFERENT contact's uuid ⇒ a real sibling was
 * sourced; spawnedContactId = the row's OWN contactId ⇒ a "recycle attempted, no/over-cap seat" sentinel (also
 * removes it from getRecyclePendingCampaigns). Returns rows stamped (0/1); the caller emits the sibling only on 1.
 */
export async function setSpawnedContactId(oldContactId: string, spawnedContactId: string): Promise<number> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .update({ spawned_contact_id: spawnedContactId, updated_at: new Date().toISOString() })
    .eq('contact_id', oldContactId)
    .is('spawned_contact_id', null) // CAS — stamp exactly once
    .select('contact_id');
  if (error) throw new Error(`setSpawnedContactId: ${pgErr(error)}`);
  return (data ?? []).length;
}

/**
 * A GESTURE recycle that finds no new seat degrades to the secondary recommendation (Timeout):
 * flip the multithread_spawned row → timeout + set the re-engage clock, so the re-engage scheduler re-qualifies the
 * ORIGINAL contact on a fresh trigger later (don't discard a warm account). CAS-guarded on status='multithread_spawned'
 * so it fires once and the status change itself removes the row from the recycle scan. Returns rows (0/1).
 */
export async function degradeRecycleToTimeout(contactId: string, reEngageAtIso: string, reEngageMonths: number | null): Promise<number> {
  const { data, error } = await supabase()
    .from('campaign_state')
    .update({ status: 'timeout', disposition: 'timeout', re_engage_at: reEngageAtIso, re_engage_months: reEngageMonths, updated_at: new Date().toISOString() })
    .eq('contact_id', contactId)
    .eq('status', 'multithread_spawned') // CAS — only the gesture-path pending row
    .select('contact_id');
  if (error) throw new Error(`degradeRecycleToTimeout: ${pgErr(error)}`);
  return (data ?? []).length;
}

/**
 * The campaign's prior touches for a contact — hydrated into BOTH the follow-up Drafter and QA
 * so neither writes/reviews blind. A follow-up MUST NOT repeat Touch-1's intro/hook/sentences, and QA must be
 * able to see the actual thread to catch conversation-level fabrication ("as we discussed"); without it,
 * `emptyEnrich()` would give them nothing but hooks_used, so both would trust the model.
 *
 * SOURCE: the `drafts` table — the persisted copy of every touch (upsertDraft). A touch is "part of the
 * conversation" iff its draft is NOT held (review_status != 'held') — the same convention getActiveDraftsForContact
 * uses. This deliberately covers EMAIL (sent or staged/threaded, send_status sent/approved_to_send), SOCIAL
 * follow-ups (LinkedIn/X post to the board with send_status='not_sent' + no Gmail draft — a
 * send_status/gmail_draft_id filter would silently exclude these, making the no-repeat feature a no-op on social),
 * AND Phase-A generated touches (also send_status='not_sent'). Both filters run SERVER-SIDE so the touch cap
 * is applied AFTER them (a held/excluded row can never evict a real touch from the window).
 *
 * `beforeTouch` — ONLY touches strictly below the touch being drafted are "prior". Without this bound, a run
 * that persisted Touch-N (upsertDraft) but died before advanceCampaignTouch would, on the rescan that re-drafts
 * Touch-N, feed that earlier SAME-touch attempt back as a "prior touch" — telling the Drafter not to repeat the
 * very touch it is writing and making QA check g false-flag the hook its own earlier attempt used (burning a
 * fresh hook per crash). Callers pass the touch number being drafted.
 *
 * Email Touch-1 is an A/B pair (two rows at touch_number=1); we DEDUPE to one representative per touch_number
 * so the cap counts TOUCHES, not variant rows. The representative is the variant the prospect most plausibly
 * RECEIVED: send_status 'sent' > 'approved_to_send' (staged, send maybe unreconciled) > anything else; a
 * non-null hookId breaks ties WITHIN a rank only — QA's repetition (g2) and conversation-grounding (g3) checks
 * must anchor on the copy actually in the thread, not an unsent sibling. Bounded to the most-recent `limit`
 * touches (default 3). Read-only; throws on a DB error (the follow-up scheduler HOLDS the touch on failure —
 * QA must never gate follow-up copy blind).
 */
export async function getPriorTouches(contactId: string, beforeTouch: number, limit = 3): Promise<PriorTouch[]> {
  const { data, error } = await supabase()
    .from('drafts')
    .select('touch_number, channel, variant_id, hook_id, subject, body, review_status, send_status')
    .eq('contact_id', contactId)
    .lt('touch_number', beforeTouch) // strictly PRIOR touches — never the touch being drafted (crash-rescan safety)
    .neq('review_status', 'held') // the conversation = every NON-held touch (server-side, so the cap is honest)
    .order('touch_number', { ascending: false }); // no DB limit — we cap by distinct TOUCH after de-duping A/B
  if (error) throw new Error(`getPriorTouches: ${pgErr(error)}`);
  // Dedupe A/B variant rows to ONE per touch_number, preferring the variant the prospect actually received:
  // sent > approved_to_send > other; non-null hookId is a tiebreak within the same rank only.
  const rankOf = (s: unknown): number => (s === 'sent' ? 2 : s === 'approved_to_send' ? 1 : 0);
  const byTouch = new Map<number, { touch: PriorTouch; rank: number }>();
  for (const r of (data ?? []) as Array<Record<string, unknown>>) {
    const touchNumber = (r.touch_number as number) ?? 1;
    const cand: PriorTouch = {
      touchNumber,
      channel: (r.channel as string) ?? 'email',
      // Canonicalize a historical/uncanonicalized hook id so the Drafter's exclusion + QA's repetition check
      // compare a prior touch against the SAME canonical vocabulary the Drafter now emits. NULL stays NULL,
      // and so does a stored id that FORM-normalizes to empty ('hook-' / whitespace) — an id with no content
      // means "no hook recorded", never the 'novel-angle' fallback (same guard as recentHookIds).
      hookId: r.hook_id && normalizeHookId(r.hook_id as string) ? canonicalizeHookId(r.hook_id as string).id : null,
      subject: (r.subject as string) ?? null,
      body: (r.body as string) ?? '',
    };
    const rank = rankOf(r.send_status);
    const prev = byTouch.get(touchNumber);
    if (!prev || rank > prev.rank || (rank === prev.rank && prev.touch.hookId == null && cand.hookId != null)) {
      byTouch.set(touchNumber, { touch: cand, rank });
    }
  }
  return [...byTouch.values()]
    .map((x) => x.touch)
    .sort((a, b) => b.touchNumber - a.touchNumber) // newest first…
    .slice(0, Math.max(0, limit)) // …cap by distinct touch…
    .sort((a, b) => a.touchNumber - b.touchNumber); // …then chronological (Touch-1 first) for the prompt
}

/** The contact's revealed work_email (or null). Follow-up staging recipient: a due follow-up's Touch-1
 *  was already staged + sent, so the email is persisted (Phase B used the known address; Phase C revealed +
 *  persisted it) — no fresh reveal/spend is needed. Null ⇒ the scheduler HOLDS the touch (logs a gap). */
export async function getContactWorkEmail(contactId: string): Promise<string | null> {
  const { data, error } = await supabase().from('contacts').select('work_email').eq('id', contactId).maybeSingle();
  if (error) throw new Error(`getContactWorkEmail: ${pgErr(error)}`);
  return (data?.work_email as string) ?? null;
}

/** Persist a revealed work email on the contact row (Phase-C on-demand reveal) so later runs reuse
 *  it without re-spending an Apollo credit. Keyed by contact UUID. */
export async function setContactWorkEmail(contactId: string, email: string): Promise<void> {
  // Store lowercased so the exact-match lookup (findContactIdByEmail .eq) is reliably case-insensitive.
  const { error } = await supabase()
    .from('contacts')
    .update({ work_email: email.trim().toLowerCase(), updated_at: new Date().toISOString() })
    .eq('id', contactId);
  if (error) throw new Error(`setContactWorkEmail: ${pgErr(error)}`);
}

/**
 * Persist the identity revealed by a paid Apollo /people/match (Phase-C on-demand reveal): the work_email
 * AND — the operator-gated UN-MASK — the real full_name, overwriting the search-time
 * masked last name. The un-mask is narrow: only an APPROVED contact whose email the operator paid to reveal,
 * persisted on the one row the operator acts from. The CRM Sheet mirrors contacts.full_name, so the real name
 * follows there automatically; the masked name still protects un-revealed prospects in search/logs.
 */
export async function setContactRevealedIdentity(contactId: string, fields: { workEmail: string; fullName?: string | null }): Promise<void> {
  // Store work_email lowercased — keeps findContactIdByEmail's exact (.eq) match case-insensitive.
  const patch: Record<string, unknown> = { work_email: fields.workEmail.trim().toLowerCase(), updated_at: new Date().toISOString() };
  if (fields.fullName) patch.full_name = fields.fullName;
  const { error } = await supabase().from('contacts').update(patch).eq('id', contactId);
  if (error) throw new Error(`setContactRevealedIdentity: ${pgErr(error)}`);
}

/** Everything the approval dossier posts to the ticket (all relevant info goes on the ticket on
 *  approval). Read FRESH — after any Phase-C reveal — so a just-revealed name/email is included. */
export async function getContactDossier(
  contactId: string,
): Promise<{ fullName: string; workEmail: string | null; title: string | null; company: string | null; channel: string | null; hookId: string | null; linkedinUrl: string | null } | null> {
  const { data, error } = await supabase()
    .from('contacts')
    .select('full_name, work_email, title, assigned_channel, assigned_hook_id, linkedin_url, accounts(company_name)')
    .eq('id', contactId)
    .maybeSingle();
  if (error) throw new Error(`getContactDossier: ${pgErr(error)}`);
  if (!data) return null;
  const acct = Array.isArray((data as any).accounts) ? (data as any).accounts[0] : (data as any).accounts;
  return {
    fullName: (data.full_name as string) ?? '(unknown)',
    workEmail: (data.work_email as string) ?? null,
    title: (data.title as string) ?? null,
    company: (acct?.company_name as string) ?? null,
    channel: (data.assigned_channel as string) ?? null,
    hookId: (data.assigned_hook_id as string) ?? null,
    linkedinUrl: (data.linkedin_url as string) ?? null,
  };
}

/** The row a reconciled send flipped, as edit mining needs it (the staged side of the diff), plus
 *  whether the subject-match was AMBIGUOUS: >1 same-subject approved_to_send variants existed, so the
 *  deterministic pick may not be the variant actually sent — a diff would then compare variant A's staged
 *  body against variant B's sent body (a whole-body false "edit"). Edit mining must skip ambiguous flips. */
export interface MarkEmailDraftSentResult {
  n: number;
  draft?: { id: string; subject: string | null; body: string };
  /** true ⇒ two+ same-subject candidates pre-flip; the flipped row is a deterministic pick, not a certainty. */
  ambiguous: boolean;
}

/** Reconcile ONE of the operator's actual sends → flip a single matching approved_to_send email draft to
 *  'sent' + set sent_at (intake reconciliation). Matched by (contact, channel='email', subject) — a
 *  sent Gmail message doesn't expose the originating draft id. One detected send = one email out, so we
 *  flip AT MOST ONE row: if a contact has two same-subject A/B variants both approved_to_send, a naive
 *  UPDATE…WHERE subject would mark BOTH sent from a single send. We select one (deterministic by
 *  variant_id) and update it by id. Idempotent: the send_status='approved_to_send' guard means an
 *  already-'sent' draft is never re-selected (returns n=0), so the nightly 7-day rescan can't double-count.
 *  Read-only detection; no send is performed.
 *
 *  Selects LIMIT 2 (one extra row, no extra query) so `ambiguous` is known pre-flip, and returns the
 *  flipped row's subject+body — the staged side of the edit diff. `n` semantics are unchanged. */
export async function markEmailDraftSentReturning(
  contactId: string,
  subject: string,
  sentAt: string,
): Promise<MarkEmailDraftSentResult> {
  const db = supabase();
  const sel = await db
    .from('drafts')
    .select('id, subject, body')
    .eq('contact_id', contactId)
    .eq('channel', 'email')
    .eq('send_status', 'approved_to_send')
    .eq('subject', subject)
    .order('variant_id', { ascending: true })
    .limit(2); // 2, not 1: the second row's existence IS the A/B ambiguity signal
  if (sel.error) throw new Error(`markEmailDraftSent(select): ${pgErr(sel.error)}`);
  const first = sel.data?.[0] as { id: string; subject: string | null; body: string } | undefined;
  const ambiguous = (sel.data ?? []).length > 1;
  if (!first) return { n: 0, ambiguous };
  const upd = await db
    .from('drafts')
    .update({ send_status: 'sent', sent_at: sentAt, updated_at: new Date().toISOString() })
    .eq('id', first.id)
    .eq('send_status', 'approved_to_send') // guard against a concurrent flip between select and update
    .select('id');
  if (upd.error) throw new Error(`markEmailDraftSent(update): ${pgErr(upd.error)}`);
  const n = (upd.data ?? []).length;
  return { n, draft: n > 0 ? { id: first.id, subject: first.subject, body: first.body } : undefined, ambiguous };
}

/** Back-compat wrapper — the original count-only contract (for callers that only need the count). */
export async function markEmailDraftSent(contactId: string, subject: string, sentAt: string): Promise<number> {
  return (await markEmailDraftSentReturning(contactId, subject, sentAt)).n;
}

/** Persist one operator edit event (staged vs sent, both sides raw + the normalized verdict).
 *  ON CONFLICT (draft_id) DO NOTHING = keep-FIRST semantics: "n>0 fires once" is not absolute
 *  (updateDraftContent resets send_status='not_sent' on a revision, so a revised-then-re-approved
 *  draft can legitimately be sent twice) — the second send must be a silent no-op here, not a
 *  recurring 23505 gap. Returns true when a row was actually inserted. */
export async function insertDraftEdit(row: {
  draftId: string;
  contactId: string;
  gmailMessageId: string | null;
  stagedSubject: string | null;
  sentSubject: string | null;
  stagedBody: string;
  sentBody: string;
  normalizedIdentical: boolean;
}): Promise<boolean> {
  const { data, error } = await supabase()
    .from('draft_edits')
    .upsert(
      {
        draft_id: row.draftId,
        contact_id: row.contactId,
        gmail_message_id: row.gmailMessageId,
        staged_subject: row.stagedSubject,
        sent_subject: row.sentSubject,
        staged_body: row.stagedBody,
        sent_body: row.sentBody,
        normalized_identical: row.normalizedIdentical,
      },
      { onConflict: 'draft_id', ignoreDuplicates: true }, // = ON CONFLICT DO NOTHING (keep-first)
    )
    .select('id');
  if (error) throw new Error(`insertDraftEdit: ${pgErr(error)}`);
  return (data ?? []).length > 0;
}

/** Bodies truncate at the read (≤1200 chars/side) so the Analyst input can't bloat; row ids
 *  ride along so the Analyst's schema-bound `editPatterns` citations have something to cite. */
const EDIT_BODY_CAP = 1200;

/** One side of an experiment readout, with the 0022 semantics EXACTLY: rates key on the SENT
 *  denominator, and a rate is NULL (never 0) until something in the group was actually sent — "never
 *  sent" must stay distinguishable from "sent, 0% reply". */
export interface ExperimentSideStats {
  staged: number;
  sent: number;
  replies: number; // replies among SENT rows only (numerator ⊆ denominator)
  positives: number; // positive|meeting among SENT rows
  replyRate: number | null;
  positiveRate: number | null;
}

const emptySide = (): ExperimentSideStats => ({ staged: 0, sent: 0, replies: 0, positives: 0, replyRate: null, positiveRate: null });

/** Cell-vs-complement outcome stats for one experiment. The existing aggregates cannot do this:
 *  gtm_hook_performance groups by (hook,variant,channel) and gtm_conversion_by_tier by tier alone —
 *  two MARGINAL views; a cell crossing hook×tier is not derivable from them. One windowed read
 *  (ab_log ⟕ contacts for tier), split client-side: complement = window minus cell. Row volume is
 *  small (hundreds/window); .range gives headroom over PostgREST's 1000-row default. */
export async function getExperimentCellStats(
  cell: { hookId?: string; tier?: string; channel?: string },
  windowDays = 30,
): Promise<{ cell: ExperimentSideStats; complement: ExperimentSideStats }> {
  const sinceIso = new Date(Date.now() - windowDays * 86_400_000).toISOString();
  const { data, error } = await supabase()
    .from('ab_log')
    .select('hook_id, channel, sent_at, outcome, contacts(tier)')
    .gte('staged_at', sinceIso)
    .range(0, 4999);
  if (error) throw new Error(`getExperimentCellStats: ${pgErr(error)}`);

  const inCell = (r: Record<string, unknown>): boolean => {
    const contact = Array.isArray(r.contacts) ? (r.contacts as Array<Record<string, unknown>>)[0] : (r.contacts as Record<string, unknown> | null);
    if (cell.hookId !== undefined && r.hook_id !== cell.hookId) return false;
    if (cell.channel !== undefined && r.channel !== cell.channel) return false;
    if (cell.tier !== undefined && (contact?.tier ?? null) !== cell.tier) return false;
    return true;
  };

  const sides = { cell: emptySide(), complement: emptySide() };
  for (const r of (data ?? []) as Array<Record<string, unknown>>) {
    const side = inCell(r) ? sides.cell : sides.complement;
    side.staged++;
    if (r.sent_at != null) {
      side.sent++;
      if (r.outcome === 'reply' || r.outcome === 'positive' || r.outcome === 'meeting') side.replies++;
      if (r.outcome === 'positive' || r.outcome === 'meeting') side.positives++;
    }
  }
  for (const side of [sides.cell, sides.complement]) {
    if (side.sent > 0) {
      side.replyRate = Math.round((side.replies / side.sent) * 1000) / 10;
      side.positiveRate = Math.round((side.positives / side.sent) * 1000) / 10;
    }
  }
  return sides;
}

/** Verify the Analyst's editPatterns citations against REAL rows: of the given draft_edits ids,
 *  return the (id, draft_id) pairs that exist AND are real edits (normalized_identical=false). The
 *  auto-adopt threshold counts DISTINCT draft_ids over THIS verified set — an Analyst hallucinating
 *  "5 examples" (fake ids, verbatim-send ids, or 5 ids pointing at 3 drafts) cannot self-promote a
 *  rule. Empty input → empty result, no query. */
export async function verifyDraftEditCitations(ids: string[]): Promise<Array<{ id: string; draftId: string }>> {
  if (ids.length === 0) return [];
  const { data, error } = await supabase()
    .from('draft_edits')
    .select('id, draft_id')
    .in('id', ids)
    .eq('normalized_identical', false);
  if (error) throw new Error(`verifyDraftEditCitations: ${pgErr(error)}`);
  return (data ?? []).map((r) => ({ id: r.id as string, draftId: r.draft_id as string }));
}

/** The Analyst read path: real edits (normalized_identical=false) in the last `days`, newest
 *  first, capped. Verbatim sends (identical=true) are the control group and are not loaded. */
export async function getRecentDraftEdits(days = 14, cap = 20): Promise<DraftEditEvent[]> {
  const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data, error } = await supabase()
    .from('draft_edits')
    .select('id, draft_id, staged_subject, sent_subject, staged_body, sent_body, created_at')
    .eq('normalized_identical', false)
    .gte('created_at', sinceIso)
    .order('created_at', { ascending: false })
    .limit(cap);
  if (error) throw new Error(`getRecentDraftEdits: ${pgErr(error)}`);
  return (data ?? []).map((r) => ({
    id: r.id as string,
    draftId: r.draft_id as string,
    stagedSubject: (r.staged_subject as string) ?? null,
    sentSubject: (r.sent_subject as string) ?? null,
    stagedBody: ((r.staged_body as string) ?? '').slice(0, EDIT_BODY_CAP),
    sentBody: ((r.sent_body as string) ?? '').slice(0, EDIT_BODY_CAP),
    createdAt: r.created_at as string,
  }));
}

/** LinkedIn — flip ONE of a contact's PREPARED (unsent) drafts on a specific SOCIAL channel to 'sent'.
 *  The social analogue of markEmailDraftSent: a LinkedIn DM leaves NO inbox/Gmail trace, so the operator
 *  DECLARES the send with a `linkedin-sent` gesture on the card (reconcileLinkedinSends) rather than us
 *  detecting it. Flips a draft in EITHER `not_sent` OR `approved_to_send` (status in …) — because the operator's
 *  real workflow moves a card Ready-for-Review → In Sequence + tag WITHOUT first flipping it to approved_to_send,
 *  so the declared send must mark a `not_sent` draft as sent too. Scoped to the GESTURE's channel (.eq channel) —
 *  NOT any non-email draft — so a `linkedin-sent` gesture never flips an X draft. There is no message to
 *  subject-match, and a social campaign carries one Touch-1 (its A/B variants share a channel), so we flip AT
 *  MOST ONE row (deterministic by variant_id). The status-in guard makes it idempotent: an already-'sent' row is
 *  never re-selected (returns 0), so a re-seen label re-flips nothing. No send is performed. */
export async function markSocialDraftSent(contactId: string, channel: 'linkedin' | 'x', sentAt: string): Promise<number> {
  const db = supabase();
  const PREPARED = ['not_sent', 'approved_to_send'];
  const sel = await db
    .from('drafts')
    .select('id')
    .eq('contact_id', contactId)
    .eq('channel', channel)
    .in('send_status', PREPARED)
    .order('variant_id', { ascending: true })
    .limit(1);
  if (sel.error) throw new Error(`markSocialDraftSent(select): ${pgErr(sel.error)}`);
  const id = sel.data?.[0]?.id as string | undefined;
  if (!id) return 0;
  const upd = await db
    .from('drafts')
    .update({ send_status: 'sent', sent_at: sentAt, updated_at: new Date().toISOString() })
    .eq('id', id)
    .in('send_status', PREPARED) // guard against a concurrent flip (to 'sent') between select and update
    .select('id');
  if (upd.error) throw new Error(`markSocialDraftSent(update): ${pgErr(upd.error)}`);
  return (upd.data ?? []).length;
}

/**
 * Debit the rolling-7-day email cap ledger: one row per staged Gmail draft. Idempotent —
 * sent_emails_gmail_draft_uidx (a partial UNIQUE on gmail_draft_id) means a rerun's duplicate is a 23505
 * no-op (the draft is already counted), not a double-count. Mirrors upsertDedupe's INSERT-then-swallow-23505.
 */
export async function recordStagedEmail(row: Record<string, unknown>): Promise<{ id: string | null }> {
  const { data, error } = await supabase().from('sent_emails').insert(row).select('id').single();
  if (error) {
    if (error.code === '23505') return { id: null }; // this gmail_draft_id already counted — idempotent
    throw new Error(`recordStagedEmail: ${pgErr(error)}`);
  }
  return { id: data.id as string };
}

export async function appendAbLog(row: Record<string, unknown>): Promise<{ id: string }> {
  const { data, error } = await supabase().from('ab_log').insert(row).select('id').single();
  if (error) throw new Error(`appendAbLog: ${error.message}`);
  return { id: data.id as string };
}

/** Does an ab_log row already exist for this exact touch? The follow-up write's rescan-safety guard:
 *  a crash re-processes a touch whose Gmail draft is alreadyStaged, so before we
 *  appendAbLog for a follow-up we check the touch's identity first. Keyed on the persisted per-touch/
 *  per-variant identity (contact_id, channel, touch_number, variant_id) — the same tuple the drafts unique
 *  index uses — so a re-run finds its own prior row and skips (never double-logs). Not keyed on subject: a
 *  follow-up's ab_log subject is stored stripped ("X") while the same draft's subject is "Re: X". */
export async function abLogTouchExists(args: { contactId: string; channel: string; touchNumber: number; variantId: string | null }): Promise<boolean> {
  let q = supabase().from('ab_log').select('id', { count: 'exact', head: true }).eq('contact_id', args.contactId).eq('channel', args.channel).eq('touch_number', args.touchNumber);
  q = args.variantId == null ? q.is('variant_id', null) : q.eq('variant_id', args.variantId);
  const { count, error } = await q;
  if (error) throw new Error(`abLogTouchExists: ${pgErr(error)}`);
  return (count ?? 0) > 0;
}

/**
 * Stamp ab_log.sent_at from this contact's now-sent drafts (0022 sent axis). Runs after a
 * send reconciler flips a draft to send_status='sent' so the hook/tier rates can key on the SENT denominator.
 * Two steps because PostgREST has no UPDATE…FROM: read the contact's SENT drafts' identity keys, then stamp
 * each matching still-NULL ab_log row. Matched by (contact_id, channel, touch_number, variant_id) — the exact
 * per-touch/per-variant identity, so a Touch-1 A/B pair can't cross-stamp and a follow-up matches despite its
 * "Re: X" drafts subject vs the stripped "X" ab_log subject. Idempotent + best-effort: stamps only sent_at IS
 * NULL rows (a re-run/rescan re-stamps nothing) and the caller swallows failures into a gap (a missed stamp
 * only understates total_sent, the safe direction — never a hold). Returns rows stamped this call.
 */
export async function stampAbLogSentFromDrafts(contactId: string, channel: 'email' | 'linkedin' | 'x'): Promise<number> {
  const db = supabase();
  const sel = await db
    .from('drafts')
    .select('touch_number, variant_id, sent_at')
    .eq('contact_id', contactId)
    .eq('channel', channel)
    .eq('send_status', 'sent')
    .not('sent_at', 'is', null);
  if (sel.error) throw new Error(`stampAbLogSentFromDrafts(select): ${pgErr(sel.error)}`);
  let stamped = 0;
  for (const d of (sel.data ?? []) as Array<{ touch_number: number; variant_id: string | null; sent_at: string }>) {
    let upd = db.from('ab_log').update({ sent_at: d.sent_at }).eq('contact_id', contactId).eq('channel', channel).eq('touch_number', d.touch_number).is('sent_at', null);
    upd = d.variant_id == null ? upd.is('variant_id', null) : upd.eq('variant_id', d.variant_id);
    const r = await upd.select('id');
    if (r.error) throw new Error(`stampAbLogSentFromDrafts(update): ${pgErr(r.error)}`);
    stamped += (r.data ?? []).length;
  }
  return stamped;
}

/** The NEWEST learnings row by version, ACTIVE OR NOT — the writers' parent read. Deliberately not filtered
 *  on is_active: if a legacy race ever stranded the table with no active row, building on the highest version
 *  still carries the full content (incl. the operatorCoaching ledger) forward instead of rebuilding from {}. */
export async function getLatestLearnings(): Promise<{ version: number; content: Record<string, unknown>; summary?: string } | null> {
  const { data, error } = await supabase()
    .from('learnings')
    .select('version, content, summary')
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`getLatestLearnings: ${pgErr(error)}`);
  return data ? { version: data.version as number, content: (data.content as Record<string, unknown>) ?? {}, summary: (data.summary as string) ?? undefined } : null;
}

/** What a learnings writer produces from the freshest parent content; null = nothing to write (dedup hit). */
export interface LearningsBuild {
  content: Record<string, unknown>;
  summary?: string;
  writtenBy?: string;
  sourceRunId?: string | null;
}

/**
 * Append a learnings version and make it the single ACTIVE one (auto-activated by design) —
 * ATOMICALLY, via the gtm_append_learnings RPC (migration 0020), with optimistic concurrency.
 *
 * TWO writers share this table on overlapping crons (the nightly brief + the requests-lane coaching), and the
 * old client-side demote→insert lost data both ways: an interleaving could strand the table with NO active row
 * (agents run learning-less; the next writer rebuilds from {} and drops the coaching ledger), and a stale read
 * could win the next version carrying content missing the other writer's delta. Here each attempt (1) reads the
 * freshest parent (getLatestLearnings — heals a stranded no-active state by building on the highest version),
 * (2) calls `build(parent)` to re-merge the writer's delta into it, and (3) submits with the parent version as
 * a compare-and-swap: the RPC demotes+inserts in ONE transaction only if the parent is still the newest, else
 * returns -1 and the loop re-reads + re-merges. `build` returning null skips the write (idempotent dedup hit).
 */
export async function appendLearningsWithRetry(
  build: (parent: { version: number; content: Record<string, unknown>; summary?: string } | null) => LearningsBuild | null,
  maxAttempts = 3,
): Promise<{ version: number; wrote: boolean }> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const parent = await getLatestLearnings();
    const built = build(parent);
    if (built === null) return { version: parent?.version ?? 0, wrote: false };
    const { data, error } = await supabase().rpc('gtm_append_learnings', {
      expected_parent_version: parent?.version ?? 0,
      new_content: built.content,
      new_summary: built.summary ?? null,
      new_written_by: built.writtenBy ?? 'PM',
      new_source_run_id: built.sourceRunId ?? null,
    });
    if (error) throw new Error(`appendLearningsWithRetry: ${pgErr(error)}`);
    const version = Number(data);
    if (version >= 0) return { version, wrote: true };
    // -1 = another writer landed between our read and the RPC — loop re-reads the fresh parent and re-merges.
  }
  throw new Error(`appendLearningsWithRetry: lost the version race ${maxAttempts}× — giving up (safe to retry next cron)`);
}

// ── Outcome learning (0008) — ranked hook/tier performance from ab_log (real once Gmail flips outcomes) ──

/** A numeric rate that is NULL server-side (nullif → nothing sent yet) must stay null, NOT collapse to 0 —
 *  0022's whole point is telling "never sent" (null) apart from "sent, 0% reply" (0). */
const rateOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

/** Per-hook reply/positive rates over the window (server-side aggregate, 0008 → 0022 sent denominator). */
export async function getHookPerformance(windowDays = 30): Promise<HookPerformanceRow[]> {
  const { data, error } = await supabase().rpc('gtm_hook_performance', { window_days: windowDays });
  if (error) throw new Error(`getHookPerformance: ${pgErr(error)}`);
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    hookId: r.hook_id as string,
    variantId: (r.variant_id as string | null) ?? null,
    channel: r.channel as string,
    totalStaged: Number(r.total_staged ?? 0),
    totalSent: Number(r.total_sent ?? 0),
    replyCount: Number(r.reply_count ?? 0),
    positiveCount: Number(r.positive_count ?? 0),
    replyRate: rateOrNull(r.reply_rate),
    positiveRate: rateOrNull(r.positive_rate),
    replyRateStaged: rateOrNull(r.reply_rate_staged),
    positiveRateStaged: rateOrNull(r.positive_rate_staged),
  }));
}

/** Per-tier reply/positive rates over the window (server-side aggregate, 0008 → 0022 sent denominator). */
export async function getConversionByTier(windowDays = 30): Promise<TierConversionRow[]> {
  const { data, error } = await supabase().rpc('gtm_conversion_by_tier', { window_days: windowDays });
  if (error) throw new Error(`getConversionByTier: ${pgErr(error)}`);
  return ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({
    tier: r.tier as string,
    totalStaged: Number(r.total_staged ?? 0),
    totalSent: Number(r.total_sent ?? 0),
    replyCount: Number(r.reply_count ?? 0),
    positiveCount: Number(r.positive_count ?? 0),
    replyRate: rateOrNull(r.reply_rate),
    positiveRate: rateOrNull(r.positive_rate),
    replyRateStaged: rateOrNull(r.reply_rate_staged),
    positiveRateStaged: rateOrNull(r.positive_rate_staged),
  }));
}

// ── Apollo playbook (0007) — calibration knowledge base, injected into every agent. Mirrors learnings. ──

/** The ACTIVE + APPROVED Apollo playbook (the team's injected expertise). Null until v1 is approved. */
export async function getActivePlaybook(): Promise<{ version: number; content: Record<string, unknown>; summary?: string } | null> {
  const { data, error } = await supabase()
    .from('apollo_playbook')
    .select('version, content, summary')
    .eq('is_active', true)
    .eq('approval_status', 'approved') // injected only once the operator approves
    .maybeSingle();
  if (error) throw new Error(`getActivePlaybook: ${pgErr(error)}`);
  return data ? { version: data.version, content: data.content ?? {}, summary: data.summary ?? undefined } : null;
}

/** Highest existing playbook version (the calibration writer appends version N+1). 0 if none. */
export async function getMaxPlaybookVersion(): Promise<number> {
  const { data, error } = await supabase()
    .from('apollo_playbook')
    .select('version')
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`getMaxPlaybookVersion: ${pgErr(error)}`);
  return (data?.version as number) ?? 0;
}

/** Append a playbook version. PENDING rows MUST be inserted is_active=false (single-active index). */
export async function appendPlaybook(version: Record<string, unknown>): Promise<{ id: string }> {
  const { data, error } = await supabase().from('apollo_playbook').insert(version).select('id').single();
  if (error) throw new Error(`appendPlaybook: ${pgErr(error)}`);
  return { id: data.id as string };
}

/** Approve a pending playbook version and make it the single active one (demote current → promote target). */
export async function approvePlaybookVersion(version: number): Promise<{ activated: boolean }> {
  const db = supabase();
  const demote = await db.from('apollo_playbook').update({ is_active: false }).eq('is_active', true);
  if (demote.error) throw new Error(`approvePlaybookVersion(demote): ${pgErr(demote.error)}`);
  const promote = await db
    .from('apollo_playbook')
    .update({ approval_status: 'approved', is_active: true })
    .eq('version', version)
    .eq('approval_status', 'pending')
    .select('id');
  if (promote.error) throw new Error(`approvePlaybookVersion(promote): ${pgErr(promote.error)}`);
  return { activated: (promote.data ?? []).length > 0 };
}
