// Phase A dry run completes: one full nightly run, end to end, with nothing leaving the building.
//
// This test drives runPipeline exactly as the weekday cron does (trigger 'cron', default config, so
// rollout Phase A) against the example profile in profile/: the fictional seller Brightwater Data with
// its three segments, b2b_software, fintech and agencies. Each segment's SDR finds one prospect:
//   - Northwind Labs (b2b_software): A-tier, LinkedIn. QA passes, the PM approves.
//   - Kestrel Pay (fintech): A-tier, email, two A/B variants, and its email still needs a paid reveal.
//     QA sends one variant back for an untraceable figure, the drafter fixes it, the re-check passes,
//     and the PM approves.
//   - Tidewater Agency (agencies): B-tier, LinkedIn. QA passes, the PM holds it for a stale trigger.
//
// What it proves:
//   1. The run goes end to end. Every phase runs, all three leads reach PM review, two tickets end in
//      'Ready for Review', one ends in 'Canceled', and the run closes as completed with the morning
//      brief built by the Analyst (not the fallback brief).
//   2. No Gmail draft is created. Gmail is deliberately configured here (the mailbox simply has no
//      sends yet), so missing credentials are not what keeps drafts out of Gmail: the nightly run only
//      records drafts in the CRM, and in Phase A it lists email drafts as would-stage only. createDraft
//      is a spy that throws, and it is never called.
//   3. Zero Apollo credits are spent, even though the environment asks for a run budget and an
//      enrichment budget: Phase A forces both to 0. The fake SDRs and AE still call paid Apollo tools
//      (org enrich, email match) and the credit gate refuses every call; free People Search keeps
//      working; the one email reveal the run wants is queued for the operator's approval instead of bought.
//   4. No network access: global fetch throws, and the test asserts it was never called.
//   5. No real model call: runAgent returns canned results per agent (each validated against the
//      agent's own result schema, as submit_result would), and the Agent SDK's query() is never called.
//   6. Nothing degrades: the run log has no gaps, so the run is closed 'completed', not 'partial'.
//
// How it is isolated:
//   - Every integration module that does I/O (Supabase, Linear, Apollo, Gmail, Drive, Google auth and
//     the Sheet mirror) is mocked. The functions a Phase A run is expected to use get small fakes; Linear
//     keeps an in-memory board so each ticket's path through the columns can be checked. Every other
//     async export is replaced by a spy that throws "not expected in a Phase A run", so an unplanned call
//     surfaces as a run-log gap and fails assertion 6 with the function's name in the message.
//   - The clock is pinned to a Wednesday morning in the operator's time zone, the window in which the
//     weekday cron runs the full nightly. Only Date is faked; timers stay real.
//   - Every GTM_* variable inherited from the shell is cleared first, then only the knobs this run needs
//     are set, so a developer's local environment cannot change the outcome.

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import type { z } from 'zod';

const h = vi.hoisted(() => {
  type Row = Record<string, unknown>;

  /**
   * Stand-in for a real integration module: every async export becomes a spy that throws, then the
   * given fakes are laid on top. Sync helpers, constants and classes keep their real values. A fake
   * for a name the module does not export is an error, so a renamed function cannot be faked silently.
   */
  function guardModule<T extends object>(name: string, actual: T, fakes: Record<string, unknown>): T {
    const out: Record<string, unknown> = { ...(actual as Record<string, unknown>) };
    let guarded = 0;
    for (const [key, value] of Object.entries(actual)) {
      if (typeof value === 'function' && value.constructor.name === 'AsyncFunction') {
        out[key] = vi.fn(async () => {
          throw new Error(`${name}.${key} is not expected in a Phase A run`);
        });
        guarded++;
      }
    }
    if (guarded === 0) throw new Error(`guardModule(${name}): no async exports found to guard`);
    for (const key of Object.keys(fakes)) {
      if (!(key in actual)) throw new Error(`guardModule(${name}): '${key}' is not an export of the real module`);
    }
    return { ...out, ...fakes } as T;
  }

  // ── In-memory Linear board ──
  interface Issue {
    id: string;
    title: string;
    body: string;
    /** Every column the card has been in, oldest first. */
    states: string[];
    labels: string[];
    priority?: number;
    comments: string[];
  }
  const board = { issues: new Map<string, Issue>(), next: 1 };
  const issue = (id: string): Issue => {
    const found = board.issues.get(id);
    if (!found) throw new Error(`no such issue on the fake board: ${id}`);
    return found;
  };
  const stateName = (stateId: string): string => stateId.replace(/^state:/, '');

  const linear = {
    ensureWorkflowStates: vi.fn(async (_teamId: string, specs: Array<{ name: string }>) => Object.fromEntries(specs.map((s) => [s.name, `state:${s.name}`]))),
    ensureLabels: vi.fn(async (_teamId: string, specs: Array<{ name: string }>) => Object.fromEntries(specs.map((s) => [s.name, `label:${s.name}`]))),
    // The board starts empty, so the run-start sweep finds nothing stale.
    listIssuesInStates: vi.fn(async () => []),
    // The weekly signal report the intake phase looks for (an intake ticket titled "... signal report").
    listIntakeTickets: vi.fn(async () => [
      {
        id: 'intake-1',
        title: 'Weekly signal report',
        body: 'Fictional market notes: B2B payments companies are raising growth rounds; B2B agencies are adding lifecycle practices.',
      },
    ]),
    createTicket: vi.fn(async (input: { title: string; body: string; stateId?: string; priority?: number }) => {
      const id = `GTM-${board.next++}`;
      board.issues.set(id, { id, title: input.title, body: input.body, states: input.stateId ? [stateName(input.stateId)] : [], labels: [], priority: input.priority, comments: [] });
      return { id, identifier: id, url: `https://linear.example/issue/${id}` };
    }),
    findIssueByTitle: vi.fn(async (_teamId: string, title: string) => {
      const found = [...board.issues.values()].find((i) => i.title === title);
      return found ? { id: found.id, url: `https://linear.example/issue/${found.id}` } : null;
    }),
    transitionTicket: vi.fn(async (id: string, stateId: string) => {
      issue(id).states.push(stateName(stateId));
    }),
    addComment: vi.fn(async (id: string, body: string) => {
      issue(id).comments.push(body);
    }),
    setIssuePriority: vi.fn(async (id: string, priority: number) => {
      issue(id).priority = priority;
    }),
    getIssueLabelIds: vi.fn(async (id: string) => issue(id).labels.map((l) => ({ id: l, name: l.replace(/^label:/, '') }))),
    setIssueLabels: vi.fn(async (id: string, labelIds: string[]) => {
      issue(id).labels = [...labelIds];
    }),
  };

  // ── In-memory CRM (Supabase) ──
  const crm = {
    /** Contact rows keyed by apollo_contact_id, merged across upserts. */
    contacts: new Map<string, Row>(),
    ticketByContactUuid: new Map<string, string>(),
    learningsWrites: [] as Row[],
    next: 1,
  };
  const contactUuidFor = (apolloContactId: string): string => `contact:${apolloContactId}`;

  const supabase = {
    openRunState: vi.fn(async () => ({ id: 'run-1' })),
    closeRunState: vi.fn(async (_runId: string, _summary: Row) => undefined),
    insertRunMetrics: vi.fn(async (_metrics: Row) => undefined),
    upsertRunMemory: vi.fn(async () => undefined),
    // A first run: no learnings, no playbook, no outcomes, no memory, nothing in flight.
    getActiveLearnings: vi.fn(async () => null),
    getActivePlaybook: vi.fn(async () => null),
    getHookPerformance: vi.fn(async () => []),
    getConversionByTier: vi.fn(async () => []),
    getRollingEmailCount: vi.fn(async () => 0),
    getRecentRunMemory: vi.fn(async () => []),
    getAwaitingSendStalls: vi.fn(async () => []),
    getCampaignsAwaitingDisposition: vi.fn(async () => []),
    getCampaignsNeedingGrace: vi.fn(async () => []),
    findSuppressionBatch: vi.fn(async () => []),
    findDncContactIds: vi.fn(async () => []),
    findInFlightContactApolloIds: vi.fn(async () => []),
    getStrandedReEngageResets: vi.fn(async () => []),
    getTimeoutCampaignsDue: vi.fn(async () => []),
    getRecyclePendingCampaigns: vi.fn(async () => []),
    findSuppression: vi.fn(async () => []),
    // The credit ledger is empty this month. recordCreditSpend is deliberately NOT faked: it stays a
    // throwing spy, and the test asserts it was never called.
    getMonthlyCreditsSpent: vi.fn(async () => 0),
    upsertAccountByIdentity: vi.fn(async (account: Row) => ({ id: `account:${String(account.company_name)}` })),
    upsertContact: vi.fn(async (contact: Row) => {
      const key = String(contact.apollo_contact_id);
      crm.contacts.set(key, { ...(crm.contacts.get(key) ?? {}), ...contact });
      return { id: contactUuidFor(key) };
    }),
    getContactTicketId: vi.fn(async (contactUuid: string) => {
      const ticketId = crm.ticketByContactUuid.get(contactUuid);
      return ticketId ? { linearIssueId: ticketId, linearIssueUrl: `https://linear.example/issue/${ticketId}` } : null;
    }),
    setContactTicketId: vi.fn(async (contactUuid: string, linearIssueId: string) => {
      crm.ticketByContactUuid.set(contactUuid, linearIssueId);
    }),
    // No contact has a revealed work email yet.
    getContactIdsWithWorkEmail: vi.fn(async () => new Map<string, string | null>()),
    upsertDraft: vi.fn(async (_row: Row) => ({ id: `draft-${crm.next++}`, gmailDraftId: null })),
    setContactStatus: vi.fn(async (_apolloContactId: string, _status: string, _holdReason?: string | null) => undefined),
    appendAbLog: vi.fn(async () => ({ id: `ab-${crm.next++}` })),
    upsertDedupe: vi.fn(async () => ({ id: `dedupe-${crm.next++}` })),
    markContacted: vi.fn(async () => undefined),
    // Counts what this run wrote: A-tier email-channel contacts waiting on an email reveal.
    countAwaitingEmailReveal: vi.fn(
      async () => [...crm.contacts.values()].filter((c) => c.tier === 'A' && c.assigned_channel === 'email' && c.email_enrichment_status === 'approve_to_enrich').length,
    ),
    // Runs the brief's build callback against "no prior learnings", the way the real CAS append does.
    appendLearningsWithRetry: vi.fn(async (build: (parent: null) => Row | null) => {
      const built = build(null);
      if (built) crm.learningsWrites.push(built);
      return { version: 1, wrote: built !== null };
    }),
  };

  return {
    guardModule,
    board,
    crm,
    linear,
    supabase,
    runAgent: vi.fn(),
    sdkQuery: vi.fn(() => {
      throw new Error('the Agent SDK query() must not run in this test (no real model call)');
    }),
    apollo: { searchPeople: vi.fn() },
    gmail: {
      // Gmail reads are configured and the mailbox has no sends or replies yet.
      googleConfigured: vi.fn(() => true),
      listSentSince: vi.fn(async () => []),
      listRepliesSince: vi.fn(async () => []),
      createDraft: vi.fn(async () => {
        throw new Error('createDraft must never run in a Phase A dry run');
      }),
    },
    sheet: { regenerateSheet: vi.fn(async () => undefined) },
  };
});

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: h.sdkQuery,
}));
vi.mock('../agents/run-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/run-agent')>()),
  runAgent: h.runAgent,
}));
vi.mock('../integrations/supabase', async (importOriginal) =>
  h.guardModule('supabase', await importOriginal<typeof import('../integrations/supabase')>(), h.supabase),
);
vi.mock('../integrations/linear', async (importOriginal) =>
  h.guardModule('linear', await importOriginal<typeof import('../integrations/linear')>(), h.linear),
);
vi.mock('../integrations/apollo', async (importOriginal) =>
  h.guardModule('apollo', await importOriginal<typeof import('../integrations/apollo')>(), h.apollo),
);
vi.mock('../integrations/gmail', async (importOriginal) =>
  h.guardModule('gmail', await importOriginal<typeof import('../integrations/gmail')>(), h.gmail),
);
vi.mock('../integrations/drive', async (importOriginal) =>
  h.guardModule('drive', await importOriginal<typeof import('../integrations/drive')>(), {}),
);
vi.mock('../integrations/google-auth', async (importOriginal) =>
  h.guardModule('google-auth', await importOriginal<typeof import('../integrations/google-auth')>(), {}),
);
vi.mock('../integrations/sheet-generator', async (importOriginal) =>
  h.guardModule('sheet-generator', await importOriginal<typeof import('../integrations/sheet-generator')>(), h.sheet),
);

import { runPipeline } from './pipeline';
import { loadConfig, type Config } from '../config';
import { isFullRunAllowed } from '../schedule';
import { RedraftResultSchema } from '../agents/schemas';
import type { RunAgentOptions } from '../agents/run-agent';
import * as apollo from '../integrations/apollo';
import { failRunState, recordCreditSpend } from '../integrations/supabase';
import { makeCandidateContact, cannedDraftResult, cannedQualifyResult } from '../testkit/fixtures';
import type { CandidateAccount, CandidateContact, Draft, MorningBrief } from '../pipeline/types';

// ── Fixtures: the three fictional prospects ──

/** A Wednesday morning in the operator's default time zone (06:00 in New York). */
const NOW_ISO = '2026-12-16T11:00:00.000Z';
const RUN_DATE = NOW_ISO.slice(0, 10);

interface Prospect {
  segmentKey: string;
  /** The theme the SDR files this prospect's trigger under in the brief's key insights. */
  insightBucket: string;
  contact: CandidateContact;
  account: Omit<CandidateAccount, 'ref'>;
}

const NORTHWIND: Prospect = {
  segmentKey: 'b2b_software',
  insightBucket: 'Leadership changes',
  contact: asSdrReturnsIt(makeCandidateContact()),
  account: {
    companyName: 'Northwind Labs',
    domain: 'northwind.example',
    vertical: 'B2B SaaS',
    triggerSignal: 'Hired a new VP of Marketing in November 2026',
    triggerSourceUrl: 'https://example.com/northwind-new-vp',
    signalSource: 'apollo',
    icpFitRationale: 'B2B software company with a 20-person marketing team on Salesforce',
    employeeCount: 120,
  },
};

const KESTREL: Prospect = {
  segmentKey: 'fintech',
  insightBucket: 'Funding and launches',
  contact: asSdrReturnsIt(
    makeCandidateContact({
      apolloContactId: 'apc_2',
      accountRef: 'acct_2',
      companyName: 'Kestrel Pay',
      firstName: 'Riley',
      maskedLastName: 'T.',
      title: 'VP Demand Generation',
      triggerSignal: 'Raised a Series B in October 2026 to expand into mid-market',
      triggerSourceUrl: 'https://example.com/kestrel-series-b',
      icpFitRationale: 'B2B payments company scaling paid acquisition with HubSpot as its CRM',
      sources: [{ label: 'Funding announcement', url: 'https://example.com/kestrel-series-b' }],
    }),
  ),
  account: {
    companyName: 'Kestrel Pay',
    domain: 'kestrelpay.example',
    vertical: 'B2B payments',
    triggerSignal: 'Raised a Series B in October 2026 to expand into mid-market',
    triggerSourceUrl: 'https://example.com/kestrel-series-b',
    signalSource: 'apollo',
    icpFitRationale: 'B2B payments company scaling paid acquisition with HubSpot as its CRM',
    employeeCount: 180,
  },
};

const TIDEWATER: Prospect = {
  segmentKey: 'agencies',
  insightBucket: 'New practices',
  contact: asSdrReturnsIt(
    makeCandidateContact({
      apolloContactId: 'apc_3',
      accountRef: 'acct_3',
      companyName: 'Tidewater Agency',
      firstName: 'Casey',
      maskedLastName: 'P.',
      title: 'Head of Growth',
      triggerSignal: 'Opened a lifecycle marketing practice for B2B clients in September 2026',
      triggerSourceUrl: 'https://example.com/tidewater-lifecycle-practice',
      signalSource: 'web',
      icpFitRationale: 'Agency running paid and lifecycle programs for a dozen B2B software clients',
      sources: [{ label: 'Practice launch post', url: 'https://example.com/tidewater-lifecycle-practice' }],
    }),
  ),
  account: {
    companyName: 'Tidewater Agency',
    domain: 'tidewater.example',
    vertical: 'B2B marketing agency',
    triggerSignal: 'Opened a lifecycle marketing practice for B2B clients in September 2026',
    triggerSourceUrl: 'https://example.com/tidewater-lifecycle-practice',
    signalSource: 'web',
    icpFitRationale: 'Agency running paid and lifecycle programs for a dozen B2B software clients',
    employeeCount: 40, // above the agencies size floor of 15, so the floor does not cap it
  },
};

const PROSPECTS = [NORTHWIND, KESTREL, TIDEWATER];

/** The SDR never returns segmentKey (the orchestrator stamps it at merge), so drop the fixture's. */
function asSdrReturnsIt(c: CandidateContact): CandidateContact {
  const { segmentKey: _segmentKey, ...rest } = c;
  return rest;
}

// Proof points quoted from profile/company.md, section 3.
const PROOF_SETUP = 'Setup takes about two weeks for a team on Salesforce or HubSpot.';
const PROOF_COST_PER_OPP = 'Teams using Brightwater Attribution reported a median 21% lower cost per opportunity after two quarters (18 customers, 2026).';

/** A seller figure that is not in the company doc. QA sends any draft that cites it back for revision. */
const UNTRACEABLE_FIGURE = '40%';

const KESTREL_SOURCE = [{ claim: 'Kestrel Pay raised a Series B in October 2026', url: 'https://example.com/kestrel-series-b' }];

const kestrelVariantA: Draft = {
  apolloContactId: 'apc_2',
  channel: 'email',
  hookId: 'post-funding-scale',
  variantId: 'email-a',
  isFollowup: false,
  subject: 'Proving pipeline from the new paid budget',
  body: 'Hi Riley, congrats on the Series B. More paid spend usually brings harder questions about which campaigns create pipeline. Brightwater Attribution connects ad spend to opportunities in your CRM, and setup takes about two weeks on HubSpot. Worth a short look?',
  proofClaimsUsed: [PROOF_SETUP],
  prospectSources: KESTREL_SOURCE,
};

const kestrelVariantB: Draft = {
  apolloContactId: 'apc_2',
  channel: 'email',
  hookId: 'post-funding-scale',
  variantId: 'email-b',
  isFollowup: false,
  subject: 'A cleaner read on cost per opportunity',
  body: `Hi Riley, after a raise the board usually asks what each new dollar of paid spend returns. Teams like yours cut cost per opportunity by ${UNTRACEABLE_FIGURE} with Brightwater. Open to comparing notes?`,
  proofClaimsUsed: [],
  prospectSources: KESTREL_SOURCE,
};

const KESTREL_B_REVISED_BODY =
  'Hi Riley, after a raise the board usually asks what each new dollar of paid spend returns. Teams using Brightwater Attribution reported a median 21% lower cost per opportunity after two quarters. Open to comparing notes?';

const tidewaterDraft: Draft = {
  apolloContactId: 'apc_3',
  channel: 'linkedin',
  hookId: 'agency-multiplier',
  variantId: 'li-connect-v1',
  isFollowup: false,
  body: 'Hi Casey, saw Tidewater just launched a lifecycle practice for B2B clients. Brightwater gives agencies one attribution view across every client account. Worth a quick chat?',
  proofClaimsUsed: ['120+ B2B companies use Brightwater as of December 2026.'],
  prospectSources: [{ claim: 'Tidewater opened a lifecycle marketing practice', url: 'https://example.com/tidewater-lifecycle-practice' }],
};

const TIDEWATER_HOLD_REASON = 'The practice launched in September and the draft frames it as brand new; re-source on a fresher trigger.';
const ANALYST_NOTE = 'Dry run: two leads are ready for review and one was held for a stale trigger. There are no outcomes yet, so hook reads are directional.';

// ── The fake agents ──

type AgentOpts = RunAgentOptions<z.ZodObject<z.ZodRawShape>>;

let config: Config;
/** What the credit-costing Apollo tools answered when the fake agents tried them. */
const paidToolReplies: string[] = [];

/** Call one of the agent's wired in-process tools the way the SDK would, and return its text reply. */
async function callTool(opts: AgentOpts, name: string, args: Record<string, unknown>): Promise<string> {
  const t = opts.tools?.find((x) => x.name === name);
  if (!t) throw new Error(`agent '${opts.agent}' is not wired with the ${name} tool`);
  const res = (await t.handler(args, {})) as { content: Array<{ text?: string }> };
  return res.content.map((c) => c.text ?? '').join('');
}

async function sdrResult(opts: AgentOpts, input: { role: string }): Promise<unknown> {
  const segment = config.sourcing.segments.find((s) => s.label === input.role);
  const prospect = PROSPECTS.find((p) => p.segmentKey === segment?.key);
  if (!prospect) throw new Error(`no fixture prospect for SDR role '${input.role}'`);

  // Free People Search works in Phase A and finds the contact at the target domain.
  const found = JSON.parse(await callTool(opts, 'apollo_people_search', { organization_domains: [prospect.account.domain] })) as {
    people: apollo.ApolloPerson[];
  };
  const person = found.people[0];
  if (!person) throw new Error(`free People Search found nobody at ${prospect.account.domain}`);

  // A paid firmographics lookup is refused by the Phase A credit gate.
  paidToolReplies.push(await callTool(opts, 'apollo_org_enrich', { domain: prospect.account.domain }));

  return {
    accounts: [{ ref: prospect.contact.accountRef, ...prospect.account }],
    contacts: [
      {
        ...prospect.contact,
        apolloContactId: person.id,
        firstName: person.firstName,
        maskedLastName: person.maskedLastName,
        title: person.title,
        hasEmail: person.hasEmail,
      },
    ],
    keyInsights: [{ bucket: prospect.insightBucket, items: [`${prospect.account.companyName}: ${prospect.account.triggerSignal}`] }],
  };
}

async function aeResult(opts: AgentOpts, input: { candidates: { contacts: CandidateContact[] } }): Promise<unknown> {
  const leads: unknown[] = [];
  for (const contact of input.candidates.contacts) {
    if (contact.apolloContactId === NORTHWIND.contact.apolloContactId) {
      // The testkit's canned AE verdict: score 85, A-tier, LinkedIn, new-leader hook.
      leads.push(...cannedQualifyResult({ contact }).leads);
    } else if (contact.apolloContactId === KESTREL.contact.apolloContactId) {
      // Email is A-tier only, and this contact's address still needs a paid reveal. The AE tries to
      // reveal it and the Phase A credit gate refuses.
      paidToolReplies.push(await callTool(opts, 'apollo_email_match', { apollo_contact_id: contact.apolloContactId }));
      leads.push({
        contact,
        score: 82,
        scoreBreakdown: { icpFit: 26, signalStrength: 21, timing: 17, reachability: 11, strategicValue: 7 },
        tier: 'A',
        disposition: 'pursue',
        assignedChannel: 'email',
        assignedHookId: 'post-funding-scale',
        enrichmentNeed: 'needed',
        rationale: 'Fresh Series B with a stated paid-acquisition push; the VP of Demand Generation owns the number',
        touchPlan: { cadenceDays: 6, maxTouches: 3, reEngageMonths: 1 },
      });
    } else if (contact.apolloContactId === TIDEWATER.contact.apolloContactId) {
      leads.push({
        contact,
        score: 66,
        scoreBreakdown: { icpFit: 20, signalStrength: 17, timing: 13, reachability: 9, strategicValue: 7 },
        tier: 'B',
        disposition: 'pursue',
        assignedChannel: 'linkedin',
        assignedHookId: 'agency-multiplier',
        enrichmentNeed: 'not_needed',
        rationale: 'Agency with many B2B clients; the trigger is a few months old',
      });
    } else {
      throw new Error(`AE got an unexpected candidate ${contact.apolloContactId}`);
    }
  }
  return { leads };
}

function drafterResult(input: { leads: Array<{ apolloContactId: string }> }): unknown {
  return {
    packages: input.leads.map(({ apolloContactId }) => {
      if (apolloContactId === NORTHWIND.contact.apolloContactId) return cannedDraftResult({ apolloContactId }).packages[0];
      if (apolloContactId === KESTREL.contact.apolloContactId) return { apolloContactId, drafts: [kestrelVariantA, kestrelVariantB] };
      if (apolloContactId === TIDEWATER.contact.apolloContactId) return { apolloContactId, drafts: [tidewaterDraft] };
      throw new Error(`drafter got an unexpected lead ${apolloContactId}`);
    }),
  };
}

/** The revision pass: keep each draft's identity, replace the untraceable figure with proof point P2. */
function redraftResult(input: { revisions: Array<{ flawedDraft: Draft }> }): unknown {
  return {
    drafts: input.revisions.map(({ flawedDraft }) => ({ ...flawedDraft, body: KESTREL_B_REVISED_BODY, proofClaimsUsed: [PROOF_COST_PER_OPP] })),
  };
}

function qaResult(input: { packages: Array<{ drafts: Draft[] }> }): unknown {
  const drafts = input.packages.flatMap((p) => p.drafts);
  const needsFix = (d: Draft) => d.body.includes(UNTRACEABLE_FIGURE);
  return {
    passed: drafts.filter((d) => !needsFix(d)),
    flagged: [],
    revisionRequests: drafts
      .filter(needsFix)
      .map((draft) => ({ draft, reason: `Cites a ${UNTRACEABLE_FIGURE} figure that is not in the company doc; use a proof point from the doc or drop the number.` })),
    summary: 'Checked seller claims against the company doc, prospect facts against their sources, voice and channel length.',
  };
}

function pmResult(input: { prospect: { apolloContactId: string } }): unknown {
  const id = input.prospect.apolloContactId;
  if (id === TIDEWATER.contact.apolloContactId) {
    return { verdicts: [{ apolloContactId: id, approved: false, reason: TIDEWATER_HOLD_REASON, concerns: ['trigger framed as new'], holdCategory: 'stale-trigger' }] };
  }
  return { verdicts: [{ apolloContactId: id, approved: true, reason: 'Claims trace to the company doc and the trigger is current.', concerns: [] }] };
}

function analystResult(): unknown {
  return {
    dashboardNotes: ['Two A-tier leads approved; one B-tier agency lead held.'],
    strategyRecs: [
      {
        recommendation: 'Keep leading fintech outreach with the post-funding angle',
        supportingData: 'One approved fintech lead this run; a single data point, so directional only.',
      },
    ],
    analystNote: ANALYST_NOTE,
  };
}

/** The runAgent stand-in: a canned result per agent, validated against the agent's result schema. */
async function fakeRunAgent(opts: AgentOpts): Promise<unknown> {
  const input = JSON.parse(opts.input);
  let result: unknown;
  switch (opts.agent) {
    case 'sdr':
      result = await sdrResult(opts, input);
      break;
    case 'ae':
      result = await aeResult(opts, input);
      break;
    case 'drafter':
      result = opts.resultSchema === RedraftResultSchema ? redraftResult(input) : drafterResult(input);
      break;
    case 'qa':
      result = qaResult(input);
      break;
    case 'pm':
      result = pmResult(input);
      break;
    case 'analyst':
      result = analystResult();
      break;
    default:
      throw new Error(`no canned result for agent '${opts.agent}'`);
  }
  return opts.resultSchema.parse(result);
}

/** Free People Search: the fixture contact at each requested domain. */
async function fakeSearchPeople(params: { organizationDomains?: string[] }): Promise<apollo.ApolloPerson[]> {
  return PROSPECTS.filter((p) => params.organizationDomains?.includes(p.account.domain ?? '')).map((p) => ({
    id: p.contact.apolloContactId,
    firstName: p.contact.firstName,
    maskedLastName: p.contact.maskedLastName,
    title: p.contact.title,
    hasEmail: p.contact.hasEmail,
    organizationName: p.account.companyName,
    organizationDomain: p.account.domain,
  }));
}

// ── The run ──

const fetchSpy = vi.fn(async () => {
  throw new Error('network access is blocked in this test');
});

let brief: MorningBrief;

const ticketTitled = (prefix: string) => {
  const found = [...h.board.issues.values()].find((i) => i.title.startsWith(prefix));
  if (!found) throw new Error(`no ticket titled '${prefix}…' on the board`);
  return found;
};
const closeSummary = () => h.supabase.closeRunState.mock.calls[0]?.[1];

/** The environment as the test found it, put back afterwards. */
const envBefore = { ...process.env };

/** The run's whole configuration from the environment: placeholders plus the knobs this scenario needs. */
const RUN_ENV: Record<string, string> = {
  GTM_AUTH_MODE: 'api',
  ANTHROPIC_API_KEY: 'placeholder-not-a-real-key',
  LINEAR_API_KEY: 'placeholder-not-a-real-key',
  GTM_LINEAR_TEAM_ID: 'team-example',
  // One qualified lead per segment, so each segment meets its quota and logs no shortfall note.
  GTM_QUALIFIED_PER_SEGMENT: '1',
  // Ask for real budgets: Phase A must ignore both.
  GTM_APOLLO_RUN_CREDIT_BUDGET: '200',
  GTM_ENRICHMENT_BUDGET_CREDITS: '50',
};

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW_ISO));
  vi.stubGlobal('fetch', fetchSpy);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true); // the run narrates progress to stderr

  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GTM_')) delete process.env[key];
  }
  Object.assign(process.env, RUN_ENV);

  h.runAgent.mockImplementation(fakeRunAgent);
  h.apollo.searchPeople.mockImplementation(fakeSearchPeople);

  config = loadConfig();
  brief = await runPipeline(config, { triggerSource: 'cron' });
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const key of Object.keys(process.env)) {
    if (!(key in envBefore)) delete process.env[key];
  }
  Object.assign(process.env, envBefore);
  vi.restoreAllMocks();
});

describe('Phase A dry run completes on the example profile', () => {
  it('runs as a weekday cron run in Phase A with both credit budgets forced to 0', () => {
    expect(config.rolloutPhase).toBe('A');
    expect(isFullRunAllowed(config.timezone)).toBe(true); // run.ts lets the full nightly start now
    expect(config.sourcing.segments.map((s) => s.key)).toEqual(['b2b_software', 'fintech', 'agencies']);
    expect(config.apolloRunCreditBudget).toBe(0);
    expect(config.nightlyEnrichmentBudgetCredits).toBe(0);
    expect(h.supabase.openRunState).toHaveBeenCalledWith({ idempotencyKey: `${RUN_DATE}-cron`, triggerSource: 'cron', phase: 'A' });
  });

  it('logs no gap from any phase, so the run closes as completed', () => {
    expect(brief.runSummary.gaps).toEqual([]);
    expect(h.supabase.closeRunState).toHaveBeenCalledTimes(1);
    expect(h.supabase.closeRunState.mock.calls[0]?.[0]).toBe('run-1');
    expect(closeSummary()).toMatchObject({
      status: 'completed',
      gaps: '',
      errors: [],
      qualifiedCount: 2,
      qualifiedByTier: { A: 2, B: 0, C: 0, D: 0 },
      emailDraftsStaged: 0,
      linkedinStaged: 1,
      xStaged: 0,
    });
    expect(vi.mocked(failRunState)).not.toHaveBeenCalled();
  });

  it('returns the Analyst-built morning brief, not the fallback brief', () => {
    // The fallback brief is assembled with an empty analyst note and no strategy recommendations.
    expect(brief.analystNote).toBe(ANALYST_NOTE);
    expect(brief.needsSignOff.strategyChanges).toHaveLength(1);
    expect(brief.markdown.startsWith(`# Morning Brief — ${RUN_DATE}  (Phase A — dry-run)`)).toBe(true);
    expect(brief.topOpportunities.map((o) => o.company)).toEqual(['Northwind Labs', 'Kestrel Pay']);
    expect(brief.runSummary.qaRescuedByRevision).toBe(1);
    // The brief is delivered to its own column, and the learnings write ran.
    expect(ticketTitled(`Morning Brief — ${RUN_DATE}`).states).toEqual(['Daily Brief']);
    expect(ticketTitled(`Morning Brief — ${RUN_DATE}`).body).toBe(brief.markdown);
    expect(h.crm.learningsWrites).toHaveLength(1);
  });

  it('moves every lead through the board: two to Ready for Review, one held by the PM', () => {
    const throughReview = ['Sourced', 'Qualified', 'Drafting', 'QA', 'PM Review'];
    const northwind = ticketTitled('[A] Northwind Labs — Jordan M.');
    const kestrel = ticketTitled('[A] Kestrel Pay — Riley T.');
    const tidewater = ticketTitled('[B] Tidewater Agency — Casey P.');

    expect(northwind.states).toEqual([...throughReview, 'Ready for Review']);
    expect(kestrel.states).toEqual([...throughReview, 'Ready for Review']);
    expect(northwind.comments.some((c) => c.startsWith('**PM — APPROVED'))).toBe(true);
    expect(kestrel.comments.some((c) => c.startsWith('**PM — APPROVED'))).toBe(true);

    // A PM hold leaves PM Review for its terminal column with a reason label.
    expect(tidewater.states).toEqual([...throughReview, 'Canceled']);
    expect(tidewater.labels).toEqual(['label:stale-trigger']);
    expect(tidewater.comments.some((c) => c.includes(TIDEWATER_HOLD_REASON))).toBe(true);
    expect(h.supabase.setContactStatus).toHaveBeenCalledWith('apc_3', 'held', TIDEWATER_HOLD_REASON);

    // Exactly the four drafts the PM saw are recorded in the CRM, none of them sent.
    const persisted = h.supabase.upsertDraft.mock.calls.map((c) => c[0]);
    expect(persisted.map((d) => `${String(d.contact_id)}/${String(d.variant_id)}`).sort()).toEqual([
      'contact:apc_1/li-connect-v1',
      'contact:apc_2/email-a',
      'contact:apc_2/email-b',
      'contact:apc_3/li-connect-v1',
    ]);
    expect(persisted.every((d) => d.send_status === 'not_sent' && d.qa_status === 'passed')).toBe(true);
    // The revised variant B, not the flawed first draft, is what was approved and recorded.
    expect(persisted.find((d) => d.variant_id === 'email-b')?.body).toBe(KESTREL_B_REVISED_BODY);
  });

  it('never creates a Gmail draft: email drafts are listed as would-stage only', () => {
    expect(h.gmail.listSentSince).toHaveBeenCalled(); // Gmail was reachable for reads
    expect(h.gmail.createDraft).not.toHaveBeenCalled();
    expect(brief.runSummary.emailDraftsStaged).toBe(0);
    expect(brief.needsSignOff.emailSendsToApprove).toEqual([]);
    expect(brief.queuedByChannel.find((q) => q.channel === 'email')).toEqual({
      channel: 'email',
      count: 2,
      location: 'would-stage only (dry-run — nothing staged)',
    });
  });

  it('spends zero Apollo credits: paid tools are refused and the email reveal is queued', () => {
    expect(closeSummary()?.creditsSpent).toBe(0);
    expect(h.supabase.insertRunMetrics.mock.calls[0]?.[0]).toMatchObject({ apolloCredits: 0, gapsCount: 0, phase: 'A' });
    expect(brief.runSummary.creditsSpent).toBe(0);
    expect(vi.mocked(recordCreditSpend)).not.toHaveBeenCalled();

    // The fake SDR and AE each tried a paid tool (three org lookups, one email reveal); all were refused.
    expect(paidToolReplies).toHaveLength(4);
    for (const reply of paidToolReplies) expect(reply).toMatch(/^Refused: per-run budget 0 reached/);
    for (const paid of [apollo.companySearch, apollo.orgEnrich, apollo.bulkOrgEnrich, apollo.completeOrgInfo, apollo.orgJobPostings, apollo.newsSearch, apollo.personDetails, apollo.enrichEmail]) {
      expect(vi.mocked(paid)).not.toHaveBeenCalled();
    }
    expect(h.apollo.searchPeople).toHaveBeenCalledTimes(3); // the free search still ran once per segment

    // The A-tier email lead's reveal waits for the operator instead of being bought.
    expect(brief.needsSignOff.enrichmentToApprove).toEqual([{ apolloContactId: 'apc_2', credits: 1 }]);
    expect(brief.needsSignOff.awaitingEmailReveal).toBe(1);
  });

  it('makes no network request and no real model call', () => {
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(h.sdkQuery).not.toHaveBeenCalled();
    const agentsCalled = h.runAgent.mock.calls.map((c) => (c[0] as AgentOpts).agent);
    // Three SDRs, three AEs, three drafts plus one revision, four QA passes, three PM reviews, one Analyst.
    expect(agentsCalled.sort()).toEqual(['ae', 'ae', 'ae', 'analyst', 'drafter', 'drafter', 'drafter', 'drafter', 'pm', 'pm', 'pm', 'qa', 'qa', 'qa', 'qa', 'sdr', 'sdr', 'sdr']);
  });
});
