import { describe, it, expect } from 'vitest';
import { dedupeKeyFor, recentHookIds, buildIdempotencyKey, draftKey, dropClobberedFlagged, cleanDashes, remainingEmailBudget, linkedinSearchUrl, tierToPriority, touchNumberOf, pairRevisedByIdentity } from './util';
import type { Draft } from './types';

const mkDraft = (o: Partial<Draft> = {}): Draft => ({
  apolloContactId: 'apc1', channel: 'linkedin', hookId: 'new-leader', variantId: 'li-connect-v1',
  isFollowup: false, body: 'body', proofClaimsUsed: [], ...o,
});

// 0013 identity axis — the touch_number written to drafts/ab_log must stay CONSISTENT with is_followup and
// the migration's false→1/true→2 backfill, or a follow-up draft collides with the Touch-1 row on the unique
// index and clobbers it. (Rows already written with is_followup=true depend on this, so it is load-bearing.)
describe('touchNumberOf — persisted touch ordinal, consistent with is_followup', () => {
  it('Touch-1 (isFollowup=false) → 1', () => {
    expect(touchNumberOf(mkDraft({ isFollowup: false }))).toBe(1);
  });
  it('a follow-up (isFollowup=true) with no explicit ordinal → 2 (never 1 — would clobber Touch-1)', () => {
    expect(touchNumberOf(mkDraft({ isFollowup: true }))).toBe(2);
  });
  it('an explicit touchNumber wins (scheduler sets Touch-3 ⇒ 3, even though isFollowup=true would infer 2)', () => {
    expect(touchNumberOf(mkDraft({ isFollowup: true, touchNumber: 3 }))).toBe(3);
  });
  it('an explicit touchNumber of 1 is honored over the isFollowup inference', () => {
    expect(touchNumberOf(mkDraft({ isFollowup: true, touchNumber: 1 }))).toBe(1);
  });
});

describe('dedupeKeyFor — stable suppression/dedupe identity', () => {
  it('uses the lowercased linkedinUrl when present', () => {
    expect(
      dedupeKeyFor({ linkedinUrl: 'https://LinkedIn.com/in/Sam', companyName: 'Acme', firstName: 'Sam', maskedLastName: 'R.' }),
    ).toBe('https://linkedin.com/in/sam');
  });

  it('falls back to company|name (lowercased) without a linkedinUrl', () => {
    expect(dedupeKeyFor({ companyName: 'Acme', firstName: 'Sam', maskedLastName: 'R.' })).toBe('acme|sam r.');
  });
});

describe('recentHookIds — normalized, deduped fresh-hook set', () => {
  it('normalizes ids (snake_case or camelCase) and dedupes across the same concept', () => {
    const mem = [
      { hooksTried: [{ hook_id: 'HOOK-Amplification-Layer' }, { hookId: 'signal-loss' }] },
      { hooksTried: [{ hook_id: 'hook_dirty_crm' }] },
    ] as never;
    const ids = recentHookIds(mem);
    expect(ids).toContain('signal-loss');
    expect(ids).toContain('dirty-crm');
    expect(ids.filter((x) => x === 'signal-loss')).toHaveLength(1); // the two spellings collapsed to one
  });

  it('SEMANTICALLY folds two form-variants of the same catalog hook to one canonical id', () => {
    // A semantic one-off ('board-reporting-retail') and the bare catalog id ('board-reporting') describe the SAME
    // hook; canonicalizeHookId collapses the one-off so the exclusion set holds a single canonical entry
    // (form-only normalizeHookId would have kept 'board-reporting-retail' distinct and let a follow-up "re-use" it).
    const mem = [{ hooksTried: [{ hook_id: 'board-reporting-retail' }, { hookId: 'board-reporting' }] }] as never;
    const ids = recentHookIds(mem);
    expect(ids).toEqual(['board-reporting']);
  });

  it('folds a content-bearing but UNMAPPABLE id onto novel-angle (the produce-boundary fallback)', () => {
    // 'hook-garden-picnic' has real content tokens but shares none with any catalog id, so it lands on the
    // 'novel-angle' catch-all — the SAME fold the produce boundary applies writing new data. A form-only
    // normalization would keep 'garden-picnic' as its own phantom exclusion entry.
    expect(recentHookIds([{ hooksTried: [{ hook_id: 'hook-garden-picnic' }] }] as never)).toEqual(['novel-angle']);
  });

  it('drops empties (blank / prefix-only ids) — never coerced to the novel-angle fallback', () => {
    // 'hook-' form-normalizes to '' (prefix-only garbage), so it must be DROPPED, not folded onto
    // 'novel-angle' — an empty id carries no content and must not surface as an exclusion.
    expect(recentHookIds([{ hooksTried: [{ hook_id: '' }, { hook_id: 'hook-' }] }] as never)).toEqual([]);
  });

  it('returns [] for empty memory', () => {
    expect(recentHookIds([] as never)).toEqual([]);
  });
});

describe('buildIdempotencyKey — date-only, resume-not-fork', () => {
  it('strips the time of day (date + triggerSource only)', () => {
    expect(buildIdempotencyKey('2026-06-23T08:00:00.000Z', 'cron')).toBe('2026-06-23-cron');
  });
  it('two different times on the same date yield the IDENTICAL key (intra-day retries resume)', () => {
    expect(buildIdempotencyKey('2026-06-23T01:00:00.000Z', 'cron')).toBe(buildIdempotencyKey('2026-06-23T23:59:00.000Z', 'cron'));
  });
  it('a manual run never collides with the cron (distinct per triggerSource)', () => {
    const keys = new Set([
      buildIdempotencyKey('2026-06-23T08:00:00.000Z', 'cron'),
      buildIdempotencyKey('2026-06-23T08:00:00.000Z', 'linear_run_now'),
      buildIdempotencyKey('2026-06-23T08:00:00.000Z', 'endpoint'),
    ]);
    expect(keys.size).toBe(3);
  });
});

describe('draftKey — stable identity over the 4 onConflict dims', () => {
  it('is stable for the same draft', () => {
    expect(draftKey(mkDraft())).toBe(draftKey(mkDraft()));
  });
  it('changes when ANY of apolloContactId / channel / variantId / isFollowup changes', () => {
    const base = draftKey(mkDraft());
    expect(draftKey(mkDraft({ apolloContactId: 'other' }))).not.toBe(base);
    expect(draftKey(mkDraft({ channel: 'email' }))).not.toBe(base);
    expect(draftKey(mkDraft({ variantId: 'li-v2' }))).not.toBe(base);
    expect(draftKey(mkDraft({ isFollowup: true }))).not.toBe(base);
  });
});

describe('dropClobberedFlagged — passed wins over flagged on the same identity', () => {
  it('removes a flagged draft that is also passed', () => {
    const d = mkDraft({ variantId: 'v1' });
    const out = dropClobberedFlagged([d], [d, mkDraft({ variantId: 'v2' })]);
    expect(out.map((x) => x.variantId)).toEqual(['v2']);
  });
  it('retains a flagged draft not in passed; empty passed keeps all; empty flagged returns []', () => {
    const f = mkDraft({ variantId: 'v9' });
    expect(dropClobberedFlagged([], [f]).map((x) => x.variantId)).toEqual(['v9']);
    expect(dropClobberedFlagged([mkDraft()], [])).toEqual([]);
  });
});

// Safe pairing of the Drafter's revised drafts back to their revision requests. redraft()'s prompt
// demands one-per-input IN ORDER with identity preserved, but nothing enforces count/order in code; blind
// index pairing on a dropped/reordered multi-contact batch would stamp contact X's identity onto contact Y's
// copy. Pass 1 = exact draftKey (order-independent); pass 2 = same-contact index fallback for an identity-
// mutated return; unmatched → no entry (the caller re-flags the original — safe degradation).
describe('pairRevisedByIdentity — two-pass request↔revision pairing', () => {
  const req = (d: Draft, reason = 'unsourced stat') => ({ draft: d, reason });

  it('REORDERED return with identities preserved → pass-1 pairs by key, every rescue lands on the right contact', () => {
    const x = mkDraft({ apolloContactId: 'apcX', variantId: 'v1', body: 'X flawed' });
    const y = mkDraft({ apolloContactId: 'apcY', variantId: 'v1', body: 'Y flawed' });
    const revX = { ...x, body: 'X revised' };
    const revY = { ...y, body: 'Y revised' };
    // model returns the batch REVERSED — index pairing would stamp X's identity onto Y's copy
    const out = pairRevisedByIdentity([req(x), req(y)], [revY, revX]);
    expect(out.get(draftKey(x))?.body).toBe('X revised');
    expect(out.get(draftKey(y))?.body).toBe('Y revised');
  });

  it('DROPPED middle item (3 requests, 2 contacts) → the missing one gets NO entry; the other two pair correctly', () => {
    const a1 = mkDraft({ apolloContactId: 'apcA', variantId: 'v1', body: 'A1 flawed' });
    const a2 = mkDraft({ apolloContactId: 'apcA', variantId: 'v2', body: 'A2 flawed' });
    const b1 = mkDraft({ apolloContactId: 'apcB', variantId: 'v1', body: 'B1 flawed' });
    // model dropped the MIDDLE item (a2) — index pairing would give a2 B1's copy and lose b1
    const out = pairRevisedByIdentity([req(a1), req(a2), req(b1)], [{ ...a1, body: 'A1 revised' }, { ...b1, body: 'B1 revised' }]);
    expect(out.get(draftKey(a1))?.body).toBe('A1 revised');
    expect(out.has(draftKey(a2))).toBe(false); // no entry → caller re-flags the ORIGINAL with its original reason
    expect(out.get(draftKey(b1))?.body).toBe('B1 revised');
  });

  it('identity-MUTATED return (same contact) → pass-2 index fallback pairs it and re-stamps all five axes', () => {
    const orig = mkDraft({ apolloContactId: 'apc1', channel: 'email', variantId: 'v1', isFollowup: false, touchNumber: 1, body: 'flawed' });
    const mutated = mkDraft({ apolloContactId: 'apc1', channel: 'email', variantId: 'v9-MUTATED', isFollowup: true, touchNumber: 3, body: 'revised' });
    const out = pairRevisedByIdentity([req(orig)], [mutated]);
    const stamped = out.get(draftKey(orig))!;
    expect(stamped.body).toBe('revised');
    expect(stamped.apolloContactId).toBe('apc1');
    expect(stamped.channel).toBe('email');
    expect(stamped.variantId).toBe('v1');
    expect(stamped.isFollowup).toBe(false);
    expect(stamped.touchNumber).toBe(1);
  });

  it('cross-CONTACT mis-stamp is impossible: an identity-mutated draft at index i for a DIFFERENT contact is rejected', () => {
    const x = mkDraft({ apolloContactId: 'apcX', variantId: 'v1', body: 'X flawed' });
    const wrongContact = mkDraft({ apolloContactId: 'apcZ', variantId: 'v1-MUT', body: 'Z copy' });
    const out = pairRevisedByIdentity([req(x)], [wrongContact]);
    expect(out.size).toBe(0); // never stamp X's identity onto Z's copy
  });

  it('a revised draft consumed by pass 1 is not re-used by pass 2', () => {
    const a = mkDraft({ apolloContactId: 'apc1', variantId: 'v1', body: 'A flawed' });
    const b = mkDraft({ apolloContactId: 'apc1', variantId: 'v2', body: 'B flawed' });
    // model returned ONE draft, keyed exactly to b, sitting at index 0 (a's index)
    const out = pairRevisedByIdentity([req(a), req(b)], [{ ...b, body: 'B revised' }]);
    expect(out.has(draftKey(a))).toBe(false); // pass 2 must not hand a the draft pass 1 gave to b
    expect(out.get(draftKey(b))?.body).toBe('B revised');
  });

  it('DUPLICATE keys in the return (1 request, 2 revised with the identical key) → exactly ONE entry; the index-position copy wins via pass 2', () => {
    const orig = mkDraft({ apolloContactId: 'apc1', variantId: 'v1', body: 'flawed' });
    const dup1 = { ...orig, body: 'first copy' };
    const dup2 = { ...orig, body: 'second copy' };
    // pass 1 requires a UNIQUE key hit — two candidates is ambiguous, so it defers; pass 2 then accepts the
    // same-contact draft sitting at the request's own index (0).
    const out = pairRevisedByIdentity([req(orig)], [dup1, dup2]);
    expect(out.size).toBe(1);
    expect(out.get(draftKey(orig))?.body).toBe('first copy');
  });

  it('revised LONGER than requests → the extras are ignored (exactly one entry)', () => {
    const orig = mkDraft({ apolloContactId: 'apc1', variantId: 'v1', body: 'flawed' });
    const extraA = mkDraft({ apolloContactId: 'apc1', variantId: 'vX', body: 'extra A' });
    const extraB = mkDraft({ apolloContactId: 'apcZ', variantId: 'v1', body: 'extra B' });
    const out = pairRevisedByIdentity([req(orig)], [{ ...orig, body: 'revised' }, extraA, extraB]);
    expect(out.size).toBe(1);
    expect(out.get(draftKey(orig))?.body).toBe('revised');
  });

  it('pass-2 out-of-bounds (`!r`): two same-contact requests, ONE identity-mutated return → only index 0 pairs', () => {
    const a = mkDraft({ apolloContactId: 'apc1', variantId: 'v1', body: 'A flawed' });
    const b = mkDraft({ apolloContactId: 'apc1', variantId: 'v2', body: 'B flawed' });
    const mutated = mkDraft({ apolloContactId: 'apc1', variantId: 'v9-MUT', body: 'revised' });
    // pass 1 matches nothing (mutated key matches neither request); pass 2 pairs request 0 ↔ revised[0];
    // request 1 looks at revised[1] which does not exist (`!r`) → no entry → safe re-flag.
    const out = pairRevisedByIdentity([req(a), req(b)], [mutated]);
    expect(out.size).toBe(1);
    expect(out.get(draftKey(a))?.body).toBe('revised');
    expect(out.get(draftKey(a))?.variantId).toBe('v1'); // re-stamped
    expect(out.has(draftKey(b))).toBe(false);
  });
});

describe('cleanDashes — strip the em-dash/double-hyphen "AI tell"', () => {
  it.each([
    ['a — b', 'a - b'],
    ['a—b', 'a - b'],
    ['a–b', 'a - b'],
    ['a--b', 'a - b'],
    ['a  --  b', 'a - b'],
  ])('collapses %j → %j', (input, expected) => {
    expect(cleanDashes(input)).toBe(expected);
  });
  it('leaves a legitimate single hyphen untouched', () => {
    expect(cleanDashes('well-known')).toBe('well-known');
  });
  it('preserves newlines (only horizontal whitespace around the dash is consumed)', () => {
    expect(cleanDashes('line1\nline2 — x')).toBe('line1\nline2 - x');
  });
  it('returns empty / no-dash strings unchanged', () => {
    expect(cleanDashes('')).toBe('');
    expect(cleanDashes('no dashes here')).toBe('no dashes here');
  });
  it('regression-pin: a triple-hyphen yields "a - -b" (documents current behavior)', () => {
    expect(cleanDashes('a---b')).toBe('a - -b');
  });
});

describe('dedupeKeyFor — trimmed so whitespace can\'t miss a suppression', () => {
  it('uses the trimmed, lowercased linkedinUrl when present', () => {
    expect(dedupeKeyFor({ linkedinUrl: '  https://LinkedIn.com/in/Sam ', companyName: 'Acme', firstName: 'Sam', maskedLastName: 'R.' })).toBe('https://linkedin.com/in/sam');
  });
  it('an empty-string linkedinUrl is falsy and falls back to company|name', () => {
    expect(dedupeKeyFor({ linkedinUrl: '', companyName: 'Acme', firstName: 'Sam', maskedLastName: 'R.' })).toBe('acme|sam r.');
  });
  it('an incidental whitespace diff produces the SAME key (cross-run no-resend)', () => {
    const a = dedupeKeyFor({ companyName: ' Acme ', firstName: ' Sam', maskedLastName: 'R. ' });
    const b = dedupeKeyFor({ companyName: 'Acme', firstName: 'Sam', maskedLastName: 'R.' });
    expect(a).toBe(b);
    expect(a).toBe('acme|sam r.');
  });
});

describe('remainingEmailBudget — advisory rolling cap', () => {
  it.each([
    [10, 3, 7],
    [10, 10, 0],
    [10, 13, 0], // clamp, never negative
    [0, 0, 0],
  ])('remainingEmailBudget(%i, %i) === %i', (cap, used, expected) => {
    expect(remainingEmailBudget(cap, used)).toBe(expected);
  });
});

describe('linkedinSearchUrl — derived people-search URL (never the masked last name)', () => {
  it('encodes firstName + company + title into the keyword query', () => {
    expect(linkedinSearchUrl('Sam', 'Northwind Labs', 'VP Marketing')).toBe(
      'https://www.linkedin.com/search/results/people/?keywords=Sam%20Northwind%20Labs%20VP%20Marketing',
    );
  });
  it('drops empty/undefined parts (no leading/trailing/double spaces in the keywords)', () => {
    expect(linkedinSearchUrl('Sam', undefined, 'VP Marketing')).toBe(
      'https://www.linkedin.com/search/results/people/?keywords=Sam%20VP%20Marketing',
    );
    expect(linkedinSearchUrl(undefined, undefined, undefined)).toBe(
      'https://www.linkedin.com/search/results/people/?keywords=',
    );
  });
});

describe('tierToPriority — tier → Linear native priority (1=Urgent … 4=Low, 0=None)', () => {
  it.each([
    ['A', 1],
    ['B', 2],
    ['C', 3],
    ['D', 4],
  ] as const)('tier %s → priority %i', (tier, expected) => {
    expect(tierToPriority(tier)).toBe(expected);
  });
  it('an unexpected tier value defaults to 0 (No priority)', () => {
    expect(tierToPriority('Z' as never)).toBe(0);
  });
});
