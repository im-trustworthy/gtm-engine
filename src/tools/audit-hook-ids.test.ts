import { describe, it, expect } from 'vitest';
import {
  sqlLit,
  buildHookMappings,
  scalarUpdateSql,
  hooksUsedArrayUpdateSql,
  auditSource,
  renderMigrationSql,
  type HookIdMapping,
} from './audit-hook-ids';
import { isCanonicalHook } from '../agents/hook-catalog';

// A fixed, DB-free mapping fixture (a format fold + a semantic fold + a SECOND raw folding onto the SAME
// canonical — the dominant real case: a fragmented history usually folds many raws onto one catalog hook).
// Every SQL assertion below reads off THIS, so the tests are pure and never touch Supabase. Listed in raw
// codepoint order (matching buildHookMappings' output order).
const FIXTURE: HookIdMapping[] = [
  { raw: 'HOOK-Dirty-CRM', canonical: 'dirty-crm', method: 'format' },
  { raw: 'board-reporting-retail', canonical: 'board-reporting', method: 'semantic' },
  { raw: 'hook-crm-hygiene', canonical: 'dirty-crm', method: 'semantic' }, // same-canonical pair with row 1
];

describe('sqlLit — SQL string literal, escaped', () => {
  it('quotes and doubles embedded single quotes', () => {
    expect(sqlLit('dirty-crm')).toBe("'dirty-crm'");
    expect(sqlLit("o'brien-hook")).toBe("'o''brien-hook'"); // can't break out of the literal
  });
});

describe('buildHookMappings — non-identity mappings only (runs the REAL catalog canonicalizer)', () => {
  it('keeps fragmented ids, drops already-canonical ids, drops blanks/null, dedupes, sorts by raw', () => {
    const out = buildHookMappings([
      'dirty-crm', //          already canonical → identity, dropped
      'HOOK-Dirty-CRM', //     format drift → dirty-crm
      'HOOK-Dirty-CRM', //     duplicate raw → deduped
      'board-reporting-retail', //    semantic one-off → board-reporting
      '', //                      blank → dropped (never coerced to novel-angle)
      '   ', //                   whitespace → dropped
    ]);
    expect(out).toEqual([
      { raw: 'HOOK-Dirty-CRM', canonical: 'dirty-crm', method: 'format' },
      { raw: 'board-reporting-retail', canonical: 'board-reporting', method: 'semantic' },
    ]);
  });

  it('never emits a mapping whose canonical equals its raw (idempotency guarantee at source)', () => {
    for (const m of buildHookMappings(['new-leader', 'HOOK-New-Leader', 'post-funding-scale'])) {
      expect(m.canonical).not.toBe(m.raw);
    }
  });

  it('keeps TWO raws folding onto the SAME canonical as TWO mappings (dedup is keyed by raw, not canonical)', () => {
    // The dominant real case: many fragmented ids per catalog hook. A regression that keyed the dedup Map by
    // CANONICAL would silently drop all but one raw — and most of the migration's UPDATEs would vanish while
    // every other test stayed green.
    const out = buildHookMappings(['HOOK-Dirty-CRM', 'hook-crm-hygiene']);
    expect(out).toHaveLength(2);
    expect(out.map((m) => m.canonical)).toEqual(['dirty-crm', 'dirty-crm']);
    expect(new Set(out.map((m) => m.raw)).size).toBe(2);
  });

  it('is chain-free: every canonical is a catalog member and never any mapping\'s raw (statement order can\'t matter)', () => {
    const out = buildHookMappings(['HOOK-Dirty-CRM', 'hook-crm-hygiene', 'board-reporting-retail', 'hook-energy-saas', 'HOOK-New-Leader']);
    const raws = new Set(out.map((m) => m.raw));
    for (const m of out) {
      expect(isCanonicalHook(m.canonical)).toBe(true); // target is always a catalog id…
      expect(raws.has(m.canonical)).toBe(false); // …and never another statement's WHERE key
    }
  });

  it('sorts output by raw CODEPOINT order regardless of insertion order (uppercase before lowercase)', () => {
    // Insertion order deliberately ≠ codepoint order: pins the deterministic, locale-independent sort so the
    // generated migration is byte-identical wherever the script runs.
    const out = buildHookMappings(['hook-crm-hygiene', 'HOOK-Dirty-CRM', 'board-reporting-retail']);
    expect(out.map((m) => m.raw)).toEqual(['HOOK-Dirty-CRM', 'board-reporting-retail', 'hook-crm-hygiene']);
  });
});

describe('scalarUpdateSql — one idempotent UPDATE per fragmented id', () => {
  it('rewrites each raw to its canonical, matching ONLY the raw value (a re-apply is a no-op)', () => {
    const sql = scalarUpdateSql('ab_log', 'hook_id', FIXTURE);
    expect(sql).toContain("UPDATE ab_log SET hook_id = 'dirty-crm' WHERE hook_id = 'HOOK-Dirty-CRM';");
    expect(sql).toContain("UPDATE ab_log SET hook_id = 'board-reporting' WHERE hook_id = 'board-reporting-retail';");
    expect(sql).toContain("UPDATE ab_log SET hook_id = 'dirty-crm' WHERE hook_id = 'hook-crm-hygiene';");
  });

  it('emits EXACTLY one statement per mapping — a same-canonical pair produces TWO statements, not one', () => {
    // Guards the statement COUNT, not just presence: a regression that collapsed mappings by canonical would
    // silently drop most of the migration's UPDATEs while the toContain assertions above still passed.
    const sql = scalarUpdateSql('ab_log', 'hook_id', FIXTURE);
    expect(sql.match(/^UPDATE /gm)).toHaveLength(FIXTURE.length);
  });

  it('touches ONLY the hook column — never the drafts/ab_log identity axis or sent_at', () => {
    const sql = scalarUpdateSql('drafts', 'hook_id', FIXTURE);
    for (const forbidden of ['contact_id', 'variant_id', 'touch_number', 'channel', 'sent_at']) {
      expect(sql).not.toContain(forbidden);
    }
  });

  it('emits a benign comment (no statement) when there is nothing to fold', () => {
    const sql = scalarUpdateSql('contacts', 'assigned_hook_id', []);
    expect(sql).toContain('nothing to fold');
    expect(sql).not.toContain('UPDATE');
  });
});

describe('hooksUsedArrayUpdateSql — idempotent text[] set rewrite', () => {
  const sql = hooksUsedArrayUpdateSql(FIXTURE);

  it('unnests, per-element CASE-folds, and array_aggs DISTINCT (set semantics)', () => {
    expect(sql).toContain('UPDATE campaign_state');
    expect(sql).toContain('SET hooks_used = (');
    expect(sql).toContain('array_agg(DISTINCT');
    expect(sql).toContain('FROM unnest(hooks_used) AS elem');
    expect(sql).toContain("WHEN 'HOOK-Dirty-CRM' THEN 'dirty-crm'");
    expect(sql).toContain("WHEN 'board-reporting-retail' THEN 'board-reporting'");
    expect(sql).toContain("WHEN 'hook-crm-hygiene' THEN 'dirty-crm'");
    expect(sql).toContain('ELSE elem');
  });

  it('guards on `&& ARRAY[<raws>]` so a re-apply (no raw left) matches zero rows', () => {
    expect(sql).toContain("WHERE hooks_used && ARRAY['HOOK-Dirty-CRM', 'board-reporting-retail', 'hook-crm-hygiene']::text[];");
    // the guard lists ONLY the raw (fragmented) ids — never the canonical targets, or the rewrite would
    // re-fire on its own output and never settle.
    expect(sql).not.toMatch(/ARRAY\[[^\]]*'dirty-crm'[^\]]*\]::text\[\]/);
    expect(sql).not.toMatch(/ARRAY\[[^\]]*'board-reporting'[^\]]*\]::text\[\]/);
  });

  it('hooks_used is the ONLY SET target — exactly one SET clause, and it is SET hooks_used', () => {
    // Stronger than asserting updated_at is absent: pins that the statement cannot write ANY other column
    // (next_touch_due_at, status, …) — the whole "don't move an active sequence's clock" class, not one instance of it.
    expect(sql.match(/\bSET\b/g)).toHaveLength(1);
    expect(sql).toContain('SET hooks_used = (');
  });

  it('NEVER sets updated_at (no cadence-clock/freshness bump on an active row)', () => {
    expect(sql).not.toContain('updated_at');
  });

  it('emits a benign comment (no statement) when there is nothing to fold', () => {
    const empty = hooksUsedArrayUpdateSql([]);
    expect(empty).toContain('nothing to fold');
    expect(empty).not.toContain('UPDATE');
  });
});

describe('auditSource / renderMigrationSql — end-to-end assembly (pure)', () => {
  it('auditSource reports distinct ids + only the non-identity mappings', () => {
    const a = auditSource('ab_log.hook_id', ['dirty-crm', 'HOOK-Dirty-CRM', 'dirty-crm']);
    expect(a.distinct).toEqual(['HOOK-Dirty-CRM', 'dirty-crm']); // deduped + sorted
    expect(a.mappings).toEqual([{ raw: 'HOOK-Dirty-CRM', canonical: 'dirty-crm', method: 'format' }]);
  });

  it('renderMigrationSql stitches all four sources under labelled headers', () => {
    const sql = renderMigrationSql({ abLog: FIXTURE, drafts: [], contacts: [], hooksUsed: FIXTURE });
    expect(sql).toContain('-- ab_log.hook_id');
    expect(sql).toContain('-- drafts.hook_id');
    expect(sql).toContain('-- contacts.assigned_hook_id');
    expect(sql).toContain('-- campaign_state.hooks_used');
    expect(sql).toContain("UPDATE ab_log SET hook_id = 'dirty-crm'");
    expect(sql).toContain('UPDATE campaign_state');
  });
});
