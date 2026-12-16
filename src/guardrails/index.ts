// Guardrails — enforced in code, not just prompts.
//
// These are LIVE against Supabase (not stubs): isSuppressed reads the dedupe table; the email cap is
// computed from sent_emails. The credit gate is enforced by the run-scoped CreditAccountant
// (src/agents/credit-accountant.ts) at every paid Apollo call — reserve/confirm against the per-run +
// monthly ceilings — so there is no separate budget assertion here. The rolling 7-day email cap is
// ADVISORY: intake surfaces the remaining budget and the Stage phase notes overflow rather than
// hard-blocking.
//
// SAFETY: assertAgentAuth() is pure (env check); isSuppressed throws only if Supabase is
// unreachable (callers degrade to a gap). No send function exists anywhere (NO_AUTONOMOUS_SEND):
// the engine only creates Gmail drafts, and a human sends every email.

import { findSuppression } from '../integrations/supabase';
import { initAuth, type AuthMode } from '../agents/auth';

/**
 * Check the Claude credentials before any agent runs: GTM_AUTH_MODE must have its credential, and
 * subscription mode refuses a stray ANTHROPIC_API_KEY. Throws AuthRefusal (see agents/auth.ts). Run at
 * every entrypoint that may start an agent, so a misconfigured run fails before it spends anything.
 */
export function assertAgentAuth(): AuthMode {
  return initAuth().mode;
}

/**
 * Suppression/dedupe guardrail. Returns true if the prospect must NOT be staged
 * (active conversation / contacted <30d / do-not-contact). Live against the dedupe table.
 */
export async function isSuppressed(dedupeKey: string): Promise<boolean> {
  const hits = await findSuppression(dedupeKey);
  return hits.length > 0;
}

/**
 * Structural no-send marker. The real guarantee is the ABSENCE of any send
 * function in integrations/gmail.ts and the never-activated Apollo sequence. This assertion
 * exists so a future code path that *tries* to introduce sending fails loudly in review/CI.
 */
export const NO_AUTONOMOUS_SEND = true as const;

/**
 * SEND-path tool names that must NEVER be callable, regardless of the per-agent allowlist (defense in
 * depth for the no-send guardrail) — preserves the no-send / Phase-A invariant even against a
 * prompt-injected agent.
 * Credit-costing endpoints (enrich/match/search) are intentionally NOT here: they are budgeted by the
 * CreditAccountant, not blocked. Every Apollo send/sequence tool name contains one of these tokens.
 * Enforced at the canUseTool boundary in run-agent.ts. Lives here (not run-agent.ts) so it's testable
 * without importing the Agent SDK.
 */
export const FORBIDDEN_TOOL_PATTERN = /(send|sequence|emailer_campaign|purchase|mailbox|domain_buy)/i;

/** True if a tool name hits the no-send guardrail and must be denied. */
export function isForbiddenTool(name: string): boolean {
  return FORBIDDEN_TOOL_PATTERN.test(name);
}

/** A canUseTool decision (mirrors the SDK PermissionResult shape, structurally). */
export type ToolDecision = { behavior: 'allow' } | { behavior: 'deny'; message: string };

/**
 * The canUseTool boundary decision (no-send guardrail + least-privilege), extracted from run-agent.ts so it
 * is unit-testable WITHOUT importing the Agent SDK. Order matters: a forbidden/denied name loses even
 * if it is ALSO allowlisted (defense in depth against a prompt-injected agent); otherwise a name is
 * allowed ONLY if explicitly allowlisted (default-deny). run-agent.ts's canUseTool returns this verbatim.
 */
export function decideTool(name: string, allow: ReadonlySet<string>, deny: ReadonlySet<string>): ToolDecision {
  if (deny.has(name) || isForbiddenTool(name)) return { behavior: 'deny', message: `Guardrail blocked tool: ${name}` };
  if (allow.has(name)) return { behavior: 'allow' };
  return { behavior: 'deny', message: `Least-privilege: tool not in allowlist: ${name}` };
}

/**
 * SSRF denylist for an agent's WebFetch (defense in depth). Worker agents hold WebFetch while
 * ingesting untrusted text (Apollo blurbs, web pages, inbound email bodies), so a prompt-injected agent
 * could be steered to fetch an INTERNAL url — most dangerously the cloud metadata endpoint — to read
 * instance credentials. Returns true if the url targets cloud metadata, loopback, or a private/link-local
 * range and must be blocked. This is NOT an exfiltration control: an arbitrary EXTERNAL https url is still
 * allowed (outbound research is the tool's purpose). Fails CLOSED — a missing/odd/non-http url is blocked.
 * Caveat: matches on the literal host, so it does not stop DNS-rebinding (a public name resolving to an
 * internal IP); the metadata/loopback/RFC1918 literals are the high-value targets it does cover.
 */
export function isSsrfBlockedUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return true;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return true; // unparseable → block
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return true; // file:/gopher:/data: etc.
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, ''); // strip IPv6 brackets
  if (['169.254.169.254', 'metadata.google.internal', 'localhost', '0.0.0.0', '::1', '::'].includes(host)) return true;
  if (host.endsWith('.internal') || host.endsWith('.local')) return true;
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return true; // IPv6 ULA / link-local
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 0 || a === 127 || a === 10) return true; // unspecified / loopback / private
    if (a === 169 && b === 254) return true; // link-local (incl. metadata)
    if (a === 192 && b === 168) return true; // private
    if (a === 172 && b >= 16 && b <= 31) return true; // private
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }
  return false;
}

/**
 * Whether the always-on webhook may START a run right now (defense in depth). Blocks while one is
 * already in flight (single-flight) AND within `cooldownMs` of the last START — rate-limiting rapid serial
 * re-triggers on top of single-flight + the Apollo credit cap. The default cooldown is well under a run's
 * duration, so it never blocks a normal post-run re-trigger; it only bites on rapid re-fires. Pure (no I/O)
 * so it lives here, unit-testable without the http server (importing webhook.ts would start one).
 */
export function canStartRun(now: number, inFlight: boolean, lastStartAt: number, cooldownMs: number): boolean {
  if (inFlight) return false;
  return now - lastStartAt >= cooldownMs;
}
