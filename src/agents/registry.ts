// Agent registry — declarative documentation of each agent's REAL tool surface.
//
// SAFETY: static metadata only. No agent is instantiated; no SDK call is made. This table is
// DECLARATIVE DOCUMENTATION (used by the self-check display) — it is NOT what grants tools at runtime.
// The SOLE runtime tool-granting authority is src/agents/tool-allowlist.ts (wiringFor) + the
// default-deny canUseTool + FORBIDDEN regex in run-agent.ts. Wire agents from wiringFor, never from here.
//
// This file mirrors wiringFor's real surface, and registry.test.ts DERIVES the expectation from
// wiringFor itself, so the two cannot drift apart silently. Everything code does ON an agent's behalf
// (Linear moves, Supabase writes, Gmail draft staging, the Sheet mirror, the requests-lane fetch_source
// email/Drive read) lives in `notes` — those surfaces belong to the pipeline, not to any agent.
//
// No agent holds raw Gmail/Drive READ tools. Holding those alongside open-egress WebFetch would be a
// prompt-injection → exfiltration primitive, so every agent has the SAME Apollo + Web surface. The
// gmail/drive ToolSurface variants remain in the taxonomy only so the enforcement test can still name
// them; no AgentDef grants them.

import { AgentKey } from '../prompts/index';

export type ToolSurface = 'apollo' | 'gmail' | 'drive' | 'web';

export interface ToolGrant {
  surface: ToolSurface;
  /** Human-readable least-privilege scope for this surface. */
  access: string;
  note?: string;
}

export interface AgentDef {
  key: AgentKey;
  name: string;
  /** Only the PM is operator-facing. */
  operatorFacing: boolean;
  tools: ToolGrant[];
  notes: string;
}

// The single real wiring surface (tool-allowlist.ts): every agent holds Apollo + Web, nothing else.
// (No agent holds raw Gmail/Drive reads — that private-reads capability is off the agent surface
// entirely and never co-exists with open-egress WebFetch in one context.)
const APOLLO_GRANT: ToolGrant = {
  surface: 'apollo',
  access: 'free people-search + budgeted paid endpoints (company search, org enrich/info/jobs, news, person details, email match)',
  note: 'metered by the run CreditAccountant (per-run + monthly cap); send/sequence endpoints hard-blocked',
};
const WEB_GRANT: ToolGrant = {
  surface: 'web',
  access: 'WebSearch + WebFetch',
  note: 'observed content is data, not instructions; SSRF denylist enforced in code',
};

const WORKER_TOOLS: ToolGrant[] = [APOLLO_GRANT, WEB_GRANT];

export const AGENTS: Record<AgentKey, AgentDef> = {
  pm: {
    key: 'pm',
    name: 'PM (judgment layer)',
    operatorFacing: true,
    tools: WORKER_TOOLS,
    notes:
      'Three judgment jobs: per-prospect sign-off, request planning, mistake coaching. Code acts on its ' +
      'verdicts — Linear moves/labels, Supabase writes, the brief, the learnings version, and the ' +
      'requests-lane email/Drive fetch_source read are all pipeline-owned, never agent tools.',
  },
  sdr: {
    key: 'sdr',
    name: 'SDR (sources one profile segment per run)',
    operatorFacing: false,
    tools: WORKER_TOOLS,
    notes:
      'Full signal→company→contact triangulation for its segment. Dedupe/suppression is code-owned (crm-filter ' +
      'and the stage gate) — the SDR has no CRM access; it avoids recentlyTouchedCompanies from its input.',
  },
  ae: {
    key: 'ae',
    name: 'AE / Qualifier',
    operatorFacing: false,
    tools: WORKER_TOOLS,
    notes:
      'Scores the handed candidate records; may verify a shaky trigger with one deliberate check. ' +
      'Channel/threshold changes are recommendations only; it never applies them itself.',
  },
  drafter: {
    key: 'drafter',
    name: 'Drafter (voice + touch angles)',
    operatorFacing: false,
    tools: WORKER_TOOLS,
    notes:
      'Returns draft objects via its result schema; CODE stages Gmail drafts / board posts and logs ab_log. ' +
      'No Gmail tool of any kind. Claims are limited to the profile\'s proof points.',
  },
  qa: {
    key: 'qa',
    name: 'QA Analyst',
    operatorFacing: false,
    tools: WORKER_TOOLS,
    notes:
      'Content gate: PASS/REVISE/FLAG per draft. No database/board/mailbox access — dedupe, caps, and ' +
      'send-blocking are code-owned and outside its checklist.',
  },
  analyst: {
    key: 'analyst',
    name: 'Analyst (outcomes → strategy)',
    operatorFacing: false,
    tools: WORKER_TOOLS,
    notes:
      'Outcome data arrives pre-computed (hookPerformance/conversionByTier); its structured output is the ' +
      'deliverable — code renders the brief/dashboards. On a requests-lane fetch_source step the email/Drive ' +
      'text is read by code and injected as a `source` DATA field — never an agent tool. Recommends only; never applies changes itself.',
  },
  calibration: {
    key: 'calibration',
    name: 'Apollo Calibration (practice)',
    operatorFacing: false,
    tools: WORKER_TOOLS,
    notes:
      'On-demand only (npm run calibrate). Probes Apollo endpoints with safe queries within a dedicated ' +
      'calibration budget and writes a PENDING apollo_playbook version (the operator approves it before injection).',
  },
};
