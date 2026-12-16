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
 * The decision for one tool call: decideTool, plus the private-network check on WebFetch. run-agent.ts
 * enforces it in a PreToolUse hook, which the Agent SDK runs before its allow rules, so it applies to
 * allowlisted tools too; canUseTool applies it again for any tool no rule has decided.
 */
export function decideToolCall(name: string, input: unknown, allow: ReadonlySet<string>, deny: ReadonlySet<string>): ToolDecision {
  const decision = decideTool(name, allow, deny);
  if (decision.behavior === 'allow' && name === 'WebFetch' && isSsrfBlockedUrl((input as { url?: unknown } | null)?.url)) {
    return { behavior: 'deny', message: 'Private-network guard: WebFetch to an internal or unsupported URL is blocked' };
  }
  return decision;
}

/**
 * Private-network guard for an agent's WebFetch (defense in depth). Worker agents hold WebFetch while
 * reading untrusted text (Apollo blurbs, web pages, inbound email bodies), so a prompt-injected agent could
 * be steered to fetch an INTERNAL url, most dangerously a cloud metadata endpoint. Returns true when the url
 * must be blocked: a non-http(s) scheme, credentials in the url, a loopback, private, link-local, CGNAT,
 * benchmarking, multicast or reserved address (IPv4, IPv6, or IPv4 embedded in IPv6), a local-only name
 * (localhost, *.localhost, *.internal, *.local, *.home.arpa), or a wildcard-DNS service that resolves a name
 * to an embedded IP. Fails CLOSED: a missing or unparseable url is blocked.
 * This is NOT an exfiltration control: an arbitrary external https url is still allowed (outbound research
 * is the tool's purpose). It checks the literal host, so a public name whose DNS points at a private
 * address (DNS rebinding) is not caught here.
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
  if (u.username || u.password) return true; // research never needs credentials in a url
  // URL already normalizes decimal, octal and hex IPv4 forms to dotted quads and IPv6 to compressed hex.
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, ''); // brackets, trailing dots
  if (host === '') return true;
  if (host.includes(':')) return isBlockedIpv6(host);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return isBlockedIpv4(host.split('.').map(Number));
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.home.arpa')) return true;
  if (/(^|\.)(nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me)$/.test(host)) return true;
  return false;
}

function isBlockedIpv4([a, b]: number[]): boolean {
  if (a === undefined || b === undefined) return true;
  if (a === 0 || a === 10 || a === 127) return true; // unspecified / private / loopback
  if (a === 169 && b === 254) return true; // link-local, including cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

/** Eight 16-bit groups of an IPv6 address, or null when it does not parse. URL serializes IPv6 as
 *  compressed hex (an embedded dotted quad becomes two hex groups), so any other form is refused. */
function ipv6Groups(host: string): number[] | null {
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const parse = (s: string): number[] => (s === '' ? [] : s.split(':').map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN)));
  const head = parse(halves[0] ?? '');
  const rest = halves.length === 2 ? parse(halves[1] ?? '') : [];
  const fill = 8 - head.length - rest.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const groups = [...head, ...new Array<number>(halves.length === 2 ? fill : 0).fill(0), ...rest];
  return groups.length === 8 && groups.every((x) => Number.isInteger(x)) ? groups : null;
}

function isBlockedIpv6(host: string): boolean {
  const g = ipv6Groups(host);
  if (!g) return true; // unparseable → block
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const v4 = (): number[] => [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  const zeros = (n: number): boolean => g.slice(0, n).every((x) => x === 0);
  if (zeros(7) && (g7 === 0 || g7 === 1)) return true; // :: and ::1
  if (g0 >= 0xfc00) return true; // unique-local fc00::/7, link-local, site-local, multicast
  if (zeros(5) && g5 === 0xffff) return isBlockedIpv4(v4()); // IPv4-mapped ::ffff:a.b.c.d
  if (zeros(6)) return isBlockedIpv4(v4()); // IPv4-compatible ::a.b.c.d
  if (g0 === 0x64 && g1 === 0xff9b) return g2 !== 0 || g3 !== 0 || g4 !== 0 || g5 !== 0 || isBlockedIpv4(v4()); // NAT64
  if (g0 === 0x2002) return isBlockedIpv4([g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff]); // 6to4
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard-only 100::/64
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
