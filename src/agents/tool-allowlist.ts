// Per-agent least-privilege tool allowlist.
//
// Maps each worker agent to the concrete tool names it may call. Anything not listed is denied by the
// canUseTool callback (default-deny). Dangerous built-ins are explicitly disallowed as a second layer.
//
// Full Apollo access: every agent role gets the full Apollo surface — free People Search
// PLUS the budgeted credit endpoints (Company Search/name→domain, Org Enrich, Job Postings, News, Person
// Details, Email Match). Spend is metered by the run-scoped CreditAccountant, NOT blocked. Send/sequence
// endpoints are not wired here and stay hard-blocked at the guardrail (run-agent.ts FORBIDDEN). NOTE:
// adding a tool to tools.ts does nothing until its NAME is also listed here — this allowlist is the real
// boundary (the FORBIDDEN regex only stops the send path).

import type { AgentKey } from '../prompts/index';
import { toolName, type InProcessTool } from './run-agent';
import { apolloPeopleSearchTool, makeApolloCreditTools, APOLLO_CREDIT_TOOL_NAMES, GOOGLE_READ_TOOL_NAMES } from './tools';
import type { CreditAccountant } from './credit-accountant';

/** Built-in Claude Code tools that pipeline agents must never use. */
const DANGEROUS_BUILTINS = ['Bash', 'Write', 'Edit', 'NotebookEdit', 'Task'];

export interface AgentToolWiring {
  tools: InProcessTool[]; // in-process tools to register for this agent
  allowedToolNames: string[]; // full names the agent may call (besides submit_result)
  disallowedToolNames: string[];
}

const APOLLO_SEARCH = toolName('apollo_people_search');
const APOLLO_CREDIT_NAMES = APOLLO_CREDIT_TOOL_NAMES.map((n) => toolName(n));
const WEB = ['WebSearch', 'WebFetch'];

/** Full runtime names of the raw Google-workspace read tools (Gmail whole-mailbox search + Drive read).
 *  These are the "private reads" half of the no-exfiltration invariant below; kept as a named set so the
 *  invariant test can pin exactly which names may never co-exist with open egress in one wiring. NOT wired
 *  to any agent (see the SECURITY note) — the pipeline's Gmail/Drive reads are code-mediated, off the agent surface. */
export const GOOGLE_READ_NAMES = GOOGLE_READ_TOOL_NAMES.map((n) => toolName(n));

/**
 * Tool wiring for an agent. The Apollo tools are bound to THIS run's `accountant`, so every credit
 * endpoint is metered against the shared per-run + monthly budget. Every role gets the same surface so
 * the whole team can use Apollo well — least privilege is enforced by the budget, not a free-only gate.
 *
 * SECURITY — no prompt-injection → exfiltration path. No agent wiring may hold BOTH
 * (a) raw Google-workspace reads (`gmail_search_threads` searches the operator's ENTIRE
 * mailbox; `drive_read_link` reads arbitrary Drive docs) AND (b) open-egress WebFetch/WebSearch
 * (arbitrary-URL calls). Together they are an exfiltration primitive: an injected instruction in
 * untrusted content (a prospect page, an inbound email, a Linear comment) could steer the agent to
 * read private data and then leak it inside a WebFetch URL to an attacker domain. Every pipeline agent
 * ingests untrusted text AND needs WebFetch for prospect research, so the resolution is: the raw
 * private reads stay OFF the agent surface entirely. The one duty that reads Gmail/Drive — the
 * requests-lane `fetch_source` step — is CODE-MEDIATED (orchestrator/requests.ts::runFetchSource reads
 * via integrations/gmail + integrations/drive and injects the fetched text as a `source` DATA field),
 * so the agent never needs the raw tool. This invariant is pinned in tool-allowlist.test.ts.
 */
export function wiringFor(agent: AgentKey, accountant: CreditAccountant): AgentToolWiring {
  const apolloTools = [apolloPeopleSearchTool, ...makeApolloCreditTools(accountant)];
  const apolloNames = [APOLLO_SEARCH, ...APOLLO_CREDIT_NAMES];
  switch (agent) {
    // Every agent holds the same Apollo + open-egress Web surface. The request-lane brains
    // (pm/sdr/analyst) get no raw Gmail/Drive reads (see SECURITY above) — their on-demand email/Drive
    // pulls run through the code-mediated `fetch_source` path, not an agent tool.
    case 'pm':
    case 'sdr':
    case 'analyst':
    case 'ae':
    case 'drafter':
    case 'qa':
    case 'calibration': // the Apollo practice agent — exercises every endpoint within a calibration budget
      return {
        tools: apolloTools,
        allowedToolNames: [...apolloNames, ...WEB],
        disallowedToolNames: DANGEROUS_BUILTINS,
      };
  }
}
