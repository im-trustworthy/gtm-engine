// The no-stale-send invariant: a draft is sendable (send_status='approved_to_send') ONLY when
// review_status='approved'; any hold or content-edit revokes it.

import { describe, it, expect } from 'vitest';
import { draftPatchForDecision, draftPatchForEdit, draftPatchForQaPassedEdit, assertNotSendableUnlessApproved } from './draft-status';

// Mirror of the migration 0004 CHECK sets — a produced status outside these would be rejected by the DB.
const SEND_STATUS = new Set(['not_sent', 'approved_to_send', 'sent', 'skipped']);
const REVIEW_STATUS = new Set(['pending', 'approved', 'held']);
const QA_STATUS = new Set(['pending', 'passed', 'flagged', 'revised']);

describe('draftPatchForDecision — approve/hold transitions', () => {
  it('approve makes the draft sendable and approved', () => {
    expect(draftPatchForDecision('approved')).toEqual({ review_status: 'approved', send_status: 'approved_to_send' });
  });

  it('hold REVOKES sendability (approve→hold leaves no draft flagged sendable)', () => {
    expect(draftPatchForDecision('held')).toEqual({ review_status: 'held', send_status: 'not_sent' });
  });
});

describe('draftPatchForEdit — an edit can never stay sendable', () => {
  it('drops to revised/pending/not_sent regardless of prior approval', () => {
    expect(draftPatchForEdit()).toEqual({ qa_status: 'revised', review_status: 'pending', send_status: 'not_sent' });
  });
});

describe('draftPatchForQaPassedEdit — a QA-checked edit keeps its pass but loses the approval', () => {
  it('is passed/pending/not_sent, so the operator must approve the new text', () => {
    expect(draftPatchForQaPassedEdit()).toEqual({ qa_status: 'passed', review_status: 'pending', send_status: 'not_sent' });
    expect(() => assertNotSendableUnlessApproved(draftPatchForQaPassedEdit())).not.toThrow();
    expect(QA_STATUS.has(draftPatchForQaPassedEdit().qa_status)).toBe(true);
  });
});

describe('no-stale-send invariant holds on every produced patch', () => {
  it('assertNotSendableUnlessApproved never throws on approve / hold / edit patches', () => {
    expect(() => assertNotSendableUnlessApproved(draftPatchForDecision('approved'))).not.toThrow();
    expect(() => assertNotSendableUnlessApproved(draftPatchForDecision('held'))).not.toThrow();
    expect(() => assertNotSendableUnlessApproved(draftPatchForEdit())).not.toThrow();
  });

  it('throws on a hand-crafted stale-send patch (approved_to_send without approved review)', () => {
    expect(() => assertNotSendableUnlessApproved({ review_status: 'pending', send_status: 'approved_to_send' })).toThrow(/no-stale-send/);
    expect(() => assertNotSendableUnlessApproved({ review_status: 'held', send_status: 'approved_to_send' })).toThrow(/no-stale-send/);
  });

  it('every produced status value is within the migration-0004 CHECK sets', () => {
    for (const d of ['approved', 'held'] as const) {
      const p = draftPatchForDecision(d);
      expect(REVIEW_STATUS.has(p.review_status)).toBe(true);
      expect(SEND_STATUS.has(p.send_status)).toBe(true);
    }
    const e = draftPatchForEdit();
    expect(QA_STATUS.has(e.qa_status)).toBe(true);
    expect(REVIEW_STATUS.has(e.review_status)).toBe(true);
    expect(SEND_STATUS.has(e.send_status)).toBe(true);
  });
});
