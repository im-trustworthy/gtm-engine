// Audit and cleanup-SQL generator for stored hook ids that are not canonical.
//
// WHY: canonicalizeHookId runs wherever a hook id is produced (qualify.ts and draft.ts scrubDraft), so
// every new hook id written to the database is canonical. Rows written by an older catalogue, or before a
// profile's hooks.json changed, can still hold variant ids (HOOK-Dirty-CRM, crm_cleanup_conversion, ...).
// Those split gtm_hook_performance (migration 0022) into many small cells, so no hook's reply rate reaches
// significance. This tool reads the distinct hook ids present in the database, folds each through
// canonicalizeHookId, and prints (a) a readable mapping report and (b) idempotent UPDATE SQL.
//
// The tool is read-only: it never writes to the database. Run it with service-role credentials, check
// the report, then run the printed SQL against the same database yourself (SQL editor or psql). Do not
// paste it into a migration: migration 0024 is deliberately a no-op so a fresh database stays clean.
//
//   npx tsx src/tools/audit-hook-ids.ts        # needs SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY in env
//
// NOT an esbuild entrypoint (see package.json "build") — it is an on-demand tsx script. The SQL-generation
// logic is PURE + exported so it is unit-tested without a DB (audit-hook-ids.test.ts); only main() touches
// Supabase, and it runs ONLY when this file is executed directly (the import.meta guard at the bottom), so
// importing the module in a test never opens a connection.

import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { canonicalizeHookId, type HookCollapseMethod } from '../agents/hook-catalog';
import { supabase } from '../integrations/supabase';

// ── Pure core (unit-tested; no DB) ───────────────────────────────────────────────────────────────────────

/** A single historical id that is NOT already canonical, and the canonical id it folds onto. */
export interface HookIdMapping {
  /** The exact value as stored in the DB (the WHERE match key). */
  raw: string;
  /** A HOOK_IDS member — canonicalizeHookId(raw).id. */
  canonical: string;
  method: HookCollapseMethod;
}

/** A SQL single-quoted string literal, doubling embedded quotes. Hook ids are slugs, but escape anyway so a
 *  stray apostrophe in a legacy value can never break out of the literal. */
export function sqlLit(s: string): string {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** Deterministic, locale-INDEPENDENT codepoint order (uppercase before lowercase) — so the generated
 *  migration SQL is byte-identical no matter where the audit script runs. */
const byCodepoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The NON-IDENTITY hook-id mappings for a bag of raw ids: canonicalize each, drop the ones already canonical
 * (raw === canonical) and the empty/whitespace-only ones (a NULL/blank hook_id means "no hook assigned yet" —
 * folding it to the 'novel-angle' fallback would invent a signal, so we never rewrite it). Deduped by
 * raw, sorted by raw for a stable, reviewable diff.
 */
export function buildHookMappings(rawIds: Iterable<string>): HookIdMapping[] {
  const byRaw = new Map<string, HookIdMapping>();
  for (const value of rawIds) {
    const raw = String(value ?? '');
    if (!raw.trim()) continue; // never rewrite a blank/NULL hook id into 'novel-angle'
    if (byRaw.has(raw)) continue;
    const canonical = canonicalizeHookId(raw).id;
    if (canonical === raw) continue; // already canonical — identity, no UPDATE needed
    byRaw.set(raw, { raw, canonical, method: canonicalizeHookId(raw).method });
  }
  return [...byRaw.values()].sort((a, b) => byCodepoint(a.raw, b.raw));
}

/**
 * One `UPDATE <table> SET <column> = <canonical> WHERE <column> = <raw>;` per non-identity mapping (scalar
 * text columns: ab_log.hook_id, drafts.hook_id, contacts.assigned_hook_id). IDEMPOTENT: after the rewrite the
 * raw value no longer exists, so a re-apply matches zero rows. Order-independent — every canonical target is a
 * canonical id and every raw is non-canonical, so no statement can re-match another statement's output. Emits
 * a benign comment line (no statement) when there is nothing to fold.
 */
export function scalarUpdateSql(table: string, column: string, mappings: HookIdMapping[]): string {
  if (mappings.length === 0) return `-- ${table}.${column}: no non-canonical ids — nothing to fold.`;
  return mappings
    .map((m) => `UPDATE ${table} SET ${column} = ${sqlLit(m.canonical)} WHERE ${column} = ${sqlLit(m.raw)};  -- ${m.method}`)
    .join('\n');
}

/**
 * ONE idempotent array-rewrite for campaign_state.hooks_used (text[], a SET of the hooks a contact has seen).
 * unnest → per-element CASE fold → array_agg(DISTINCT …) rebuilds each affected array with its fragmented ids
 * replaced (and any raw/canonical duplicate collapsed to the canonical, matching the set semantics
 * seedHooksAtIgnition already enforces in JS). The `hooks_used && ARRAY[<raws>]` guard restricts the write to
 * rows that actually contain a fragmented id, and — since the rewrite folds every raw out — makes a re-apply a
 * strict no-op. Deliberately does NOT set updated_at: campaign_state has no updated_at trigger, so an active
 * sequence's cadence clock / freshness stamp stay put (a data fix must never move an active sequence's
 * clock). Emits a comment when nothing to fold.
 */
export function hooksUsedArrayUpdateSql(mappings: HookIdMapping[]): string {
  if (mappings.length === 0) return `-- campaign_state.hooks_used: no non-canonical ids — nothing to fold.`;
  const whens = mappings.map((m) => `        WHEN ${sqlLit(m.raw)} THEN ${sqlLit(m.canonical)}  -- ${m.method}`).join('\n');
  const rawArray = mappings.map((m) => sqlLit(m.raw)).join(', ');
  return [
    `UPDATE campaign_state`,
    `SET hooks_used = (`,
    `  SELECT array_agg(DISTINCT`,
    `      CASE elem`,
    whens,
    `        ELSE elem`,
    `      END)`,
    `  FROM unnest(hooks_used) AS elem`,
    `)`,
    `WHERE hooks_used && ARRAY[${rawArray}]::text[];`,
  ].join('\n');
}

export interface SourceAudit {
  /** Human label, e.g. "ab_log.hook_id". */
  label: string;
  /** Every distinct id present (already-canonical ones included), sorted. */
  distinct: string[];
  /** Only the non-identity mappings that need an UPDATE. */
  mappings: HookIdMapping[];
}

/** Build a per-source audit (distinct ids + non-identity mappings) from a bag of raw ids. Pure. */
export function auditSource(label: string, rawIds: Iterable<string>): SourceAudit {
  const distinct = [...new Set([...rawIds].map((v) => String(v ?? '')).filter((v) => v.trim()))].sort(byCodepoint);
  return { label, distinct, mappings: buildHookMappings(distinct) };
}

/** The human-readable mapping report for one source. */
export function renderSourceReport(a: SourceAudit): string {
  const lines: string[] = [`-- ${a.label} — ${a.distinct.length} distinct id(s), ${a.mappings.length} to fold`];
  if (a.mappings.length === 0) {
    lines.push('   (all distinct ids already canonical)');
  } else {
    for (const m of a.mappings) lines.push(`   ${m.raw}  ->  ${m.canonical}   (${m.method})`);
    const canonical = a.distinct.filter((d) => !a.mappings.some((m) => m.raw === d));
    if (canonical.length) lines.push(`   already canonical: ${canonical.join(', ')}`);
  }
  return lines.join('\n');
}

/** The full generated SQL block (all four sources), to run against an existing database. */
export function renderMigrationSql(sources: {
  abLog: HookIdMapping[];
  drafts: HookIdMapping[];
  contacts: HookIdMapping[];
  hooksUsed: HookIdMapping[];
}): string {
  return [
    `-- ab_log.hook_id`,
    scalarUpdateSql('ab_log', 'hook_id', sources.abLog),
    ``,
    `-- drafts.hook_id`,
    scalarUpdateSql('drafts', 'hook_id', sources.drafts),
    ``,
    `-- contacts.assigned_hook_id`,
    scalarUpdateSql('contacts', 'assigned_hook_id', sources.contacts),
    ``,
    `-- campaign_state.hooks_used (text[] set — idempotent array rewrite, no updated_at)`,
    hooksUsedArrayUpdateSql(sources.hooksUsed),
  ].join('\n');
}

// ── DB reads (live only; NOT unit-tested) ─────────────────────────────────────────────────────────────────

// PostgREST caps a bare .select() at 1000 rows — an unpaged read of a large table would silently
// TRUNCATE and emit a confident-but-incomplete migration. So every read pages in
// PAGE-row strides until a short page. Dumb and obvious on purpose.
const PAGE = 1000;

/** ALL rows of `select(column)` from a table, paged past the PostgREST row cap. */
async function readAllRows(table: string, column: string): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase().from(table).select(column).range(offset, offset + PAGE - 1);
    if (error) throw new Error(`read ${table}.${column} (rows ${offset}..${offset + PAGE - 1}): ${error.message}`);
    const page = (data ?? []) as unknown as Array<Record<string, unknown>>;
    rows.push(...page);
    if (page.length < PAGE) return rows; // short page = last page
  }
}

/** Distinct non-blank values of a scalar text column (PostgREST has no DISTINCT — dedupe in JS, as
 *  seedHooksAtIgnition does for the same reason). */
async function readScalarColumn(table: string, column: string): Promise<string[]> {
  const out: string[] = [];
  for (const row of await readAllRows(table, column)) {
    const v = row[column];
    if (typeof v === 'string' && v.trim()) out.push(v);
  }
  return out;
}

/** Every element across all text[] arrays of a column (flattened, blanks dropped). */
async function readArrayColumn(table: string, column: string): Promise<string[]> {
  const out: string[] = [];
  for (const row of await readAllRows(table, column)) {
    const arr = row[column];
    if (Array.isArray(arr)) for (const v of arr) if (typeof v === 'string' && v.trim()) out.push(v);
  }
  return out;
}

async function main(): Promise<void> {
  const [abLogIds, draftIds, contactIds, hooksUsedIds] = await Promise.all([
    readScalarColumn('ab_log', 'hook_id'),
    readScalarColumn('drafts', 'hook_id'),
    readScalarColumn('contacts', 'assigned_hook_id'),
    readArrayColumn('campaign_state', 'hooks_used'),
  ]);

  const abLog = auditSource('ab_log.hook_id', abLogIds);
  const drafts = auditSource('drafts.hook_id', draftIds);
  const contacts = auditSource('contacts.assigned_hook_id', contactIds);
  const hooksUsed = auditSource('campaign_state.hooks_used', hooksUsedIds);

  const totalFolds = abLog.mappings.length + drafts.mappings.length + contacts.mappings.length + hooksUsed.mappings.length;

  const report = [
    `=== Hook-id canonicalization audit — ${new Date().toISOString()} ===`,
    ``,
    renderSourceReport(abLog),
    ``,
    renderSourceReport(drafts),
    ``,
    renderSourceReport(contacts),
    ``,
    renderSourceReport(hooksUsed),
    ``,
    `Total non-identity folds across all sources: ${totalFolds}`,
    ``,
    `-- ===== BEGIN GENERATED SQL (run against this database; do not add it to a migration) =====`,
    renderMigrationSql({
      abLog: abLog.mappings,
      drafts: drafts.mappings,
      contacts: contacts.mappings,
      hooksUsed: hooksUsed.mappings,
    }),
    `-- ===== END GENERATED SQL =====`,
    ``,
  ].join('\n');

  process.stdout.write(report);
}

// Run ONLY when executed directly (tsx / node), never on import (keeps the test DB-free).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`audit-hook-ids failed: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
