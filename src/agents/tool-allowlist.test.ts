// Per-agent tool wiring + the no-exfiltration invariant.
//
// Pipeline agents ingest UNTRUSTED content (prospect webpages via WebFetch/WebSearch, inbound email
// text, Linear comments). If a single agent context holds BOTH (a) private-workspace reads that reach
// beyond pipeline scope — `gmail_search_threads` can search the operator's ENTIRE mailbox;
// `drive_read_link` reads arbitrary Drive docs — AND (b) open, arbitrary-URL egress (WebFetch/WebSearch),
// a prompt-injected instruction can make that agent read private data and then EXFILTRATE it (e.g.
// encode it into a WebFetch URL's query string to an attacker domain). The structural fix: those two
// capability classes are MUTUALLY EXCLUSIVE per agent wiring. The raw Gmail/Drive reads are off the
// agent surface entirely (the one duty that reads them — the requests-lane `fetch_source` step — is
// code-mediated: it reads via integrations/gmail + integrations/drive and hands the agent the text as
// a `source` DATA field), so no agent needs them.
//
// This suite pins BOTH the concrete wiring AND the general invariant, so a future edit that re-wires a
// raw Google read onto an egress-holding agent fails CI with a message that explains WHY.

import { describe, it, expect } from 'vitest';
import { wiringFor, GOOGLE_READ_NAMES } from './tool-allowlist';
import { toolName } from './run-agent';
import { CreditAccountant } from './credit-accountant';
import { AGENT_KEYS } from '../prompts/index';

const acct = () => new CreditAccountant(null, 0, 0); // no-spend stub (never reaches the network)

/** Private-workspace reads that reach BEYOND pipeline scope — the "read private data" half of the invariant. */
const PRIVATE_READ_NAMES = new Set<string>(GOOGLE_READ_NAMES);
/** Open, arbitrary-URL egress — the "exfiltrate it" half of the invariant. */
const OPEN_EGRESS_NAMES = new Set<string>(['WebFetch', 'WebSearch']);

describe('no agent wiring combines beyond-scope private reads with open-egress (exfil invariant)', () => {
  it.each(AGENT_KEYS)('%s: holds private mailbox/Drive reads XOR open-egress, never both', (agent) => {
    const names = new Set(wiringFor(agent, acct()).allowedToolNames);
    const privateReads = [...names].filter((n) => PRIVATE_READ_NAMES.has(n));
    const openEgress = [...names].filter((n) => OPEN_EGRESS_NAMES.has(n));
    // The invariant: not BOTH. If this fails, a wiring edit reintroduced the exfiltration primitive —
    // an agent that can read the operator's private mailbox/Drive AND make arbitrary-URL WebFetch calls,
    // so prompt-injected untrusted content could read secrets and leak them in a fetch URL. Either drop
    // the private read from this agent, or route that read through a code-mediated, pipeline-scoped path
    // (see orchestrator/requests.ts::runFetchSource) instead of granting the raw tool.
    expect(
      privateReads.length === 0 || openEgress.length === 0,
      `EXFILTRATION INVARIANT VIOLATED: agent "${agent}" holds BOTH beyond-scope private reads [${privateReads.join(', ')}] ` +
        `AND open-egress [${openEgress.join(', ')}] — that is a prompt-injection → exfiltration primitive. ` +
        'Private mailbox/Drive reads and arbitrary-URL egress must be mutually exclusive per agent wiring.',
    ).toBe(true);
  });

  it('the raw Google-workspace read tools are wired to NO agent at all (they live off the agent surface)', () => {
    for (const agent of AGENT_KEYS) {
      const w = wiringFor(agent, acct());
      for (const n of GOOGLE_READ_NAMES) {
        expect(w.allowedToolNames, `${agent} must not hold ${n}`).not.toContain(n);
      }
    }
  });
});

describe('wiringFor — every agent holds the same Apollo + Web surface, and denies the dangerous builtins', () => {
  it.each(AGENT_KEYS)('%s gets Apollo people-search + WebSearch/WebFetch and no Google reads', (agent) => {
    const w = wiringFor(agent, acct());
    expect(w.allowedToolNames).toContain(toolName('apollo_people_search'));
    expect(w.allowedToolNames).toContain('WebSearch');
    expect(w.allowedToolNames).toContain('WebFetch');
    for (const n of GOOGLE_READ_NAMES) expect(w.allowedToolNames).not.toContain(n);
  });

  it.each(AGENT_KEYS)('%s registers only the Apollo in-process tools (no Gmail/Drive tool objects)', (agent) => {
    const w = wiringFor(agent, acct());
    // Free People Search (1) + the eight credit tools (8) = 9. No Gmail/Drive tools are registered.
    expect(w.tools.length).toBe(9);
    for (const t of w.tools) {
      expect(/gmail|drive/i.test(t.name), `${agent} registered a Gmail/Drive tool: ${t.name}`).toBe(false);
    }
  });

  it.each(AGENT_KEYS)('%s denies Bash/Write/Edit/NotebookEdit/Task', (agent) => {
    const w = wiringFor(agent, acct());
    for (const n of ['Bash', 'Write', 'Edit', 'NotebookEdit', 'Task']) expect(w.disallowedToolNames).toContain(n);
  });
});
