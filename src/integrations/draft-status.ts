// Draft lifecycle status transitions — the no-stale-send invariant, in one testable place.
//
// A drafts row's (review_status, send_status) is the ONLY thing standing between the operator's decision
// and a staged draft the operator sends by hand in Phase B/C. These pure functions compute the status patch for each decision
// so the invariant — a draft is sendable (send_status='approved_to_send') ONLY when review_status
// ='approved' — can be unit-tested without a live DB. supabase.ts spreads these (adding updated_at) at
// the actual write boundary (setApprovalForContact / updateDraftContent).
//
// NOTE: this pins the CODE PATHS that produce a patch. The deeper row-level guarantee (a Postgres
// CHECK so a row physically cannot be approved_to_send while review_status!='approved') is a separate
// migration concern, not enforceable here.

/** Status patch for the operator's approve/hold decision (interaction layer). Hold REVOKES any prior
 *  approved_to_send so an approve→hold flip never leaves a draft flagged sendable. */
export function draftPatchForDecision(
  decision: 'approved' | 'held',
): { review_status: 'approved' | 'held'; send_status: 'approved_to_send' | 'not_sent' } {
  return decision === 'approved'
    ? { review_status: 'approved', send_status: 'approved_to_send' }
    : { review_status: 'held', send_status: 'not_sent' };
}

/** Status patch when a draft's CONTENT is edited (requests-lane revise_drafts). Any edit REVOKES the
 *  prior approval + QA pass: it drops back to pending/not_sent so an edited draft can never stay
 *  sendable on a stale approval. */
export function draftPatchForEdit(): { qa_status: 'revised'; review_status: 'pending'; send_status: 'not_sent' } {
  return { qa_status: 'revised', review_status: 'pending', send_status: 'not_sent' };
}

/** Status patch when an edit has been re-checked by QA and passed (requests-lane revise_drafts). The
 *  approval is still revoked, so the operator must approve the new text, but the draft keeps a QA pass so
 *  that approval can promote it. An edit QA did not pass is never written. */
export function draftPatchForQaPassedEdit(): { qa_status: 'passed'; review_status: 'pending'; send_status: 'not_sent' } {
  return { qa_status: 'passed', review_status: 'pending', send_status: 'not_sent' };
}

/** The no-stale-send invariant: a draft may be send_status='approved_to_send' ONLY if review_status
 *  ='approved'. Throws otherwise. Used by tests against every produced patch (and safe to call at a
 *  write boundary as a belt-and-suspenders guard). */
export function assertNotSendableUnlessApproved(p: { review_status: string; send_status: string }): void {
  if (p.send_status === 'approved_to_send' && p.review_status !== 'approved') {
    throw new Error(
      `draft no-stale-send invariant violated: send_status='approved_to_send' requires review_status='approved' (got '${p.review_status}')`,
    );
  }
}
