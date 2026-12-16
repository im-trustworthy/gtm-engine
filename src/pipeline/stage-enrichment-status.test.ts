// Regression tests for the email_enrichment_status derivation.
//
// THE RISK: Apollo's free people-search returns `has_email` = "Apollo HAS an address to sell for
// 1 credit". An AE can read it as "email on file" and answer enrichmentNeed='not_needed'; persisting
// that verbatim leaves A-tier email-channel leads with NO address, 'not_needed', and no entry in any
// reveal queue — drafted, QA'd, permanently un-emailable, and invisible (the brief's "Enrichment to
// approve" stays 0).
//
// THE RULE: the persisted status is DERIVED from facts (channel + enriched-this-run + address-on-
// file), never from the agent's guess. These tests pin the full truth table.

import { describe, it, expect } from 'vitest';
import { deriveEmailEnrichmentStatus } from './stage';

describe('deriveEmailEnrichmentStatus — the fact-derived truth table', () => {
  it('email channel + no address anywhere → approve_to_enrich (never not_needed)', () => {
    expect(deriveEmailEnrichmentStatus({ channel: 'email', enrichedThisRun: false, emailOnFile: false })).toBe(
      'approve_to_enrich',
    );
  });

  it('email channel + enriched this run → enriched', () => {
    expect(deriveEmailEnrichmentStatus({ channel: 'email', enrichedThisRun: true, emailOnFile: false })).toBe('enriched');
  });

  it('email channel + work_email already on file → not_needed (nothing to buy)', () => {
    expect(deriveEmailEnrichmentStatus({ channel: 'email', enrichedThisRun: false, emailOnFile: true })).toBe('not_needed');
  });

  it('enriched-this-run wins over on-file (the fresher fact)', () => {
    expect(deriveEmailEnrichmentStatus({ channel: 'email', enrichedThisRun: true, emailOnFile: true })).toBe('enriched');
  });

  it('non-email channels never owe a reveal — not_needed regardless of the other facts', () => {
    for (const channel of ['linkedin', 'x'] as const) {
      expect(deriveEmailEnrichmentStatus({ channel, enrichedThisRun: false, emailOnFile: false })).toBe('not_needed');
      expect(deriveEmailEnrichmentStatus({ channel, enrichedThisRun: true, emailOnFile: true })).toBe('not_needed');
    }
  });
});
