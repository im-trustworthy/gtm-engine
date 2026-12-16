// Resilient HTTP — a small retry/backoff wrapper around fetch for the external integrations (Apollo,
// Linear, Google). Centralizes the per-attempt timeout + jittered exponential backoff so a transient
// 429 / 5xx / network blip doesn't fail a whole nightly run.
//
// CREDIT / WRITE SAFETY: a credit-consuming Apollo POST (or any non-idempotent write — a Linear mutation,
// a Gmail draft create) may have been PROCESSED before a 5xx or a timeout reaches us (at-least-once), so
// blindly retrying could double-charge or double-create. Callers pick a mode:
//   • 'idempotent'    — safe reads + idempotent writes (GET, Apollo search, token refresh, Sheets
//                       overwrite/clear). Retries 429 + 5xx + network/timeout.
//   • 'at-most-once'  — charging Apollo POSTs, Linear mutations, Gmail draft create. Retries ONLY 429,
//                       which is definitively pre-processing (rate-limited) — never a 5xx/timeout that
//                       might have already run.

export type RetryMode = 'idempotent' | 'at-most-once';

export interface ResilientOpts {
  /** Short label for error context. */
  label: string;
  /** Per-attempt timeout in ms (AbortSignal.timeout). */
  timeoutMs: number;
  /** Retry posture — see the file header. */
  mode: RetryMode;
  /** Total attempts including the first (default 3). */
  attempts?: number;
}

const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 8_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Jittered exponential backoff for retry index n (1-based), honoring a numeric Retry-After (seconds). */
function backoffMs(n: number, retryAfter?: string | null): number {
  const ra = retryAfter != null ? Number(retryAfter) : NaN;
  if (Number.isFinite(ra) && ra >= 0) return Math.min(ra * 1000, MAX_BACKOFF_MS);
  const exp = Math.min(BASE_BACKOFF_MS * 2 ** (n - 1), MAX_BACKOFF_MS);
  return Math.floor(exp / 2 + Math.random() * (exp / 2)); // 50–100% of the exponential step
}

/**
 * fetch with a per-attempt timeout + bounded retries. Returns the Response (INCLUDING a final non-2xx, so
 * the caller's existing `!res.ok` handling produces the same error message it always did). Throws only
 * when every attempt fails with a network error / timeout. See the file header for the retry-mode contract.
 */
export async function resilientFetch(url: string, init: RequestInit, opts: ResilientOpts): Promise<Response> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(opts.timeoutMs) });
      // 429 is always safe to retry (rate-limited ⇒ the request was never processed). 5xx is retried only
      // for idempotent calls (a charging/writing call might have run before the error reached us).
      const retryable = res.status === 429 || (opts.mode === 'idempotent' && res.status >= 500 && res.status <= 599);
      if (retryable && attempt < attempts) {
        await sleep(backoffMs(attempt, res.headers.get('retry-after')));
        continue;
      }
      return res;
    } catch (e) {
      // Network error or timeout (AbortSignal.timeout throws). Retry ONLY in idempotent mode — in
      // at-most-once mode the request may have been processed before the timeout/blip, so we must not.
      lastErr = e;
      if (opts.mode === 'idempotent' && attempt < attempts) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw e;
    }
  }
  throw lastErr; // unreachable (the loop returns or throws), but satisfies the type checker
}
