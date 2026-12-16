// Enact a disposition (close / timeout / multi-thread) end to end. Shared by the two crons that can resolve an
// exhausted sequence: the operator's `disp-*` gesture (the approvals cron) and the 7-day auto-grace (the nightly
// run). Centralised so both paths flip the same DB state + apply the same board move, and so the CAS idempotency
// barrier is enforced in ONE place. Multi-thread retires the OLD card here (terminal `multithread_spawned` + Held);
// the recycle phase then sources the sibling. The grace never enacts multi-thread.

import type { Coordinator } from './coordinator';
import { resolveDisposition } from '../integrations/supabase';
import { DISPOSITION_GESTURE_LABELS } from './disposition';
import { errMsg } from '../pipeline/util';

export interface EnactInput {
  contactId: string;
  linearIssueId: string | null;
  kind: 'close' | 'timeout' | 'multithread';
  /** TIMEOUT only — the re-engage clock the re-engage scheduler reads, and its month count (for the card). */
  reEngageAtIso?: string | null;
  reEngageMonths?: number | null;
  /** MULTI-THREAD only — the account name, surfaced in the "recycle queued" PM note. */
  account?: string | null;
  /** true ⇒ applied automatically by the 7-day grace (not an explicit operator gesture) — surfaced in the note. */
  auto?: boolean;
}

/**
 * Flip a surfaced sequence to its terminal/parked state, then (only on a winning flip) move + relabel the card +
 * post the PM confirmation. The CAS in resolveDisposition (guarded on status='needs_disposition') is THE
 * idempotency barrier: an operator gesture and the grace racing — or a re-seen gesture next run — flip 0 rows and
 * post nothing. The board move is best-effort + isolated (the DB state is the source of truth; a Linear miss is a
 * gap, never a re-flip). Returns whether THIS call enacted it (false = already resolved / no campaign).
 */
export async function enactDisposition(coordinator: Coordinator, input: EnactInput, gaps: string[]): Promise<boolean> {
  let flipped: number;
  try {
    flipped = await resolveDisposition({ contactId: input.contactId, kind: input.kind, reEngageAtIso: input.reEngageAtIso, reEngageMonths: input.reEngageMonths });
  } catch (e) {
    gaps.push(`[${input.contactId}] disposition resolve failed: ${errMsg(e)}`);
    return false;
  }
  if (flipped === 0) return false; // already resolved (gesture+grace race, or a re-seen gesture) — no board, no double-post
  if (!input.linearIssueId) return true; // resolved in the DB; no card to move (anomaly — the grace still bounded it)

  const id = input.linearIssueId;
  const how = input.auto ? ' (auto-applied — no action from you within the grace window)' : '';
  // Consume the operator's disp-* answer on a winning flip so a lingering LABEL can never replay as a fresh
  // decision on the NEXT exhaustion cycle (timeout → re-engage → exhaust-again).
  const clearDispLabels = async () => {
    for (const l of DISPOSITION_GESTURE_LABELS) await coordinator.removeLabel(id, l);
  };
  // CLOSE and MULTI-THREAD share the same terminal board treatment (Held + None + sequence-done); only the PM
  // note differs (Close = stopped for good; Multi-thread = old thread retired, a sibling is being sourced).
  try {
    if (input.kind === 'timeout') {
      const when = input.reEngageAtIso ? ` ~${input.reEngageAtIso.slice(0, 10)}` : '';
      await coordinator.transition(id, 'Timeout');
      await coordinator.setPriority(id, 0); // None — sinks out of sight in the parking lot
      await coordinator.removeLabel(id, 'needs-disposition');
      await coordinator.removeLabel(id, 'follow-up-due');
      await coordinator.removeLabel(id, 'awaiting-send');
      await clearDispLabels();
      await coordinator.addLabel(id, 'timeout');
      await coordinator.postWork(id, 'PM — Timeout · nurturing', `Parked in **Timeout**${how}. I'll re-qualify this contact on a FRESH why-now${when} — re-engagement is re-qualification, never a re-send of the spent trigger. Nothing needed from you until it re-surfaces.`);
    } else {
      await coordinator.transition(id, 'Held');
      await coordinator.setPriority(id, 0); // None
      await coordinator.removeLabel(id, 'needs-disposition');
      await coordinator.removeLabel(id, 'follow-up-due');
      await coordinator.removeLabel(id, 'awaiting-send');
      await clearDispLabels();
      await coordinator.addLabel(id, 'sequence-done');
      if (input.kind === 'multithread') {
        const at = input.account ? ` at ${input.account}` : '';
        await coordinator.postWork(id, 'PM — Multi-thread · recycling', `This thread is retired${how}. I'll source a NEW contact${at} (a different seat) on a FRESH why-now and bring a brand-new Touch-1 to **Ready for Review** — never a re-pitch of this person. The recycled card arrives on the next nightly; nothing needed from you until then.`);
      } else {
        await coordinator.postWork(id, 'PM — Sequence closed · no response', `Cancelled${how} — no fit / signal dead; the sequence is stopped for good. The account is on record; re-source later if a fresh trigger appears.`);
      }
    }
  } catch (e) {
    gaps.push(`[${input.contactId}] disposition board move failed (resolved in DB — board gap only): ${errMsg(e)}`);
  }
  return true;
}
