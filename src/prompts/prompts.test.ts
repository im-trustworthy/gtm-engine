// Prompt wiring and content pins.
//
// Every agent's system prompt lives at prompts/<agentKey>.md and is seller-agnostic: the seller's
// specifics reach agents as input fields read from the profile, plus the {{company}} token the loader
// fills in. These tests fail the build when a prompt file is moved, renamed or deleted without updating
// the wiring (the loader would otherwise fail at run time, mid-pipeline), and pin the contracts the code
// relies on so a rewrite cannot silently drop them.

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { AGENT_KEYS, PROMPT_PATHS, type AgentKey } from './index';
import { checkPromptFiles, loadPrompt, promptTokens } from '../agents/prompt-loader';
import { APOLLO_TOOLKIT_PATH, groundingDocs } from '../grounding/registry';
import { PROFILE_FILES, loadCompanyMeta, profilePath } from '../profile/index';

const read = (key: AgentKey): string => readFileSync(PROMPT_PATHS[key], 'utf8');
/** Collapse whitespace, so a phrase split by a markdown line wrap still matches. */
const flat = (key: AgentKey): string => read(key).replace(/\s+/g, ' ');
/** Also collapse blockquote markers and bold, for phrases inside the `>` intro blurbs. */
const flatQuote = (key: AgentKey): string => read(key).replace(/[\s>*]+/g, ' ');

// The agents that read the team's learnings. 'calibration' is the Apollo practice agent: it receives no
// learnings, operatorCoaching or pendingStrategyRecs input at all.
const LEARNING_AGENTS = ['ae', 'drafter', 'qa', 'pm', 'sdr', 'analyst'] as const;
// The agents whose job needs the seller's offer and proof points.
const SELLER_AGENTS = ['sdr', 'ae', 'drafter', 'qa', 'pm'] as const;

describe('prompt files: one per agent key, all present and non-trivial', () => {
  it('every AgentKey resolves to an existing prompts/<key>.md', () => {
    expect(checkPromptFiles()).toEqual([]);
    for (const key of AGENT_KEYS) {
      expect(PROMPT_PATHS[key].endsWith(`prompts/${key}.md`)).toBe(true);
    }
  });

  it('every prompt loads and has real content (not a stub)', () => {
    for (const key of AGENT_KEYS) {
      expect(loadPrompt(key).length).toBeGreaterThan(500);
    }
  });
});

describe('grounding docs: runtime-loaded paths all resolve', () => {
  it('every profile file and the Apollo toolkit exist', () => {
    for (const f of Object.keys(PROFILE_FILES) as Array<keyof typeof PROFILE_FILES>) expect(existsSync(profilePath(f)), `${f} missing`).toBe(true);
    expect(existsSync(APOLLO_TOOLKIT_PATH)).toBe(true);
  });

  it('every file-backed registry entry exists on disk (db/drive pseudo-entries excluded)', () => {
    for (const d of groundingDocs()) {
      if (d.path.startsWith('(')) continue; // (db)/(drive) pseudo-entries
      expect(existsSync(d.path), `${d.key} missing`).toBe(true);
    }
  });
});

describe('prompts are seller-agnostic', () => {
  it('no prompt carries one industry\'s framing (gaming, esports, endemic, betting)', () => {
    const framing = /\b(gaming|gamers?|esports|e-sports|endemic|igaming|betting|sportsbooks?|wagering)\b/i;
    for (const key of AGENT_KEYS) {
      expect(framing.exec(read(key))?.[0], `${key}: industry-specific framing`).toBeUndefined();
    }
  });

  it('no prompt hard-codes the seller name, and every title names only the role', () => {
    const seller = loadCompanyMeta().name.toLowerCase();
    const titles: Record<AgentKey, string> = {
      sdr: '# SDR — Sourcing and Targeting',
      ae: '# AE / Qualifier',
      drafter: '# Drafting and Campaign Agent',
      qa: '# QA Analyst',
      pm: '# PM — Judgment Layer',
      analyst: '# Analyst — Outcomes → Strategy',
      calibration: '# Apollo Calibration Agent',
    };
    for (const key of AGENT_KEYS) {
      const text = read(key);
      expect(text.toLowerCase().includes(seller), `${key}: names the profile's seller instead of using {{company}}`).toBe(false);
      expect(text.split('\n')[0], `${key}: title`).toBe(titles[key]);
    }
  });

  it('no prompt carries internal references (section marks, decision dates, plan or milestone ids)', () => {
    const internal: Array<[string, RegExp]> = [
      ['section mark', /§/],
      ['ISO date', /\b20\d\d-\d\d-\d\d\b/],
      ['workstream id', /\bWS\d+\b/],
      ['pull-request id', /\bPR ?\d+\b/],
      ['milestone id', /\bM\d+(\.\d+)?\b/],
      ['fix-round note', /fix round/i],
    ];
    for (const key of AGENT_KEYS) {
      for (const [label, re] of internal) {
        expect(re.exec(read(key))?.[0], `${key}: ${label}`).toBeUndefined();
      }
    }
  });

  it('every .md file a prompt names is a profile document', () => {
    const allowed = new Set<string>(Object.values(PROFILE_FILES));
    for (const key of AGENT_KEYS) {
      for (const m of read(key).matchAll(/\b[\w./-]+\.md\b/g)) {
        expect(allowed.has(m[0]), `${key}: names ${m[0]}, which is not a profile document`).toBe(true);
      }
    }
  });

  it('prompts treat the operator as a role, with they/them', () => {
    for (const key of AGENT_KEYS) {
      expect(/\b(he|him|his|himself)\b/i.exec(read(key))?.[0], `${key}: gendered pronoun`).toBeUndefined();
    }
  });

  it('{{company}} is the only template token, and loadPrompt resolves it', () => {
    const seller = loadCompanyMeta().name;
    for (const key of AGENT_KEYS) {
      const raw = read(key);
      for (const t of promptTokens(raw)) expect(t, `${key}: unknown token`).toBe('company');
      const loaded = loadPrompt(key);
      expect(loaded.includes('{{'), `${key}: unresolved token after load`).toBe(false);
      if (raw.includes('{{company}}')) expect(loaded.includes(seller), `${key}: seller name not filled in`).toBe(true);
    }
    for (const key of LEARNING_AGENTS) {
      expect(read(key).includes('{{company}}'), `${key}: names the seller via {{company}}`).toBe(true);
    }
  });
});

describe('agents read the seller from their inputs', () => {
  it('every prompt that needs the seller reads companyDoc', () => {
    for (const key of SELLER_AGENTS) {
      expect(read(key).includes('companyDoc'), `${key}: companyDoc missing`).toBe(true);
    }
  });

  it('seller claims are cited only from companyDoc, at the confidence the doc gives them', () => {
    const phrase: Partial<Record<AgentKey, string>> = {
      drafter: 'at the confidence `companyDoc` gives it',
      qa: 'at the confidence the doc gives it',
      pm: 'at the confidence the doc gives it',
    };
    for (const [key, needle] of Object.entries(phrase) as Array<[AgentKey, string]>) {
      expect(flat(key).includes(needle), `${key}: missing "${needle}"`).toBe(true);
    }
  });

  it('audiencesDoc figures are citable only for a prospect in the same audience', () => {
    for (const key of ['sdr', 'ae', 'drafter', 'qa'] as const) {
      const text = flatQuote(key).toLowerCase();
      expect(text.includes('audiencesdoc'), `${key}: audiencesDoc missing`).toBe(true);
      expect(text.includes('same audience'), `${key}: same-audience citation rule missing`).toBe(true);
    }
  });

  it('voiceDoc is style only for the Drafter and QA', () => {
    for (const key of ['drafter', 'qa'] as const) {
      expect(flatQuote(key).toLowerCase().includes('never a source of facts'), `${key}: voiceDoc style-only rule missing`).toBe(true);
    }
  });

  it('the SDR works from its segment brief, not hard-coded segments', () => {
    const sdr = read('sdr');
    expect(/SDR-[12] \((Accounts|Contacts)\)/.test(sdr), 'old two-role split resurfaced').toBe(false);
    expect(sdr.includes('Pass accounts to SDR-2')).toBe(false);
    expect(/SDR-\d/.test(sdr), 'segment labels come from the profile, not the prompt').toBe(false);
    for (const needle of ['`role`', 'focusIndustries', 'targetCandidateCount', 'apolloFilters', 'recentlyTouchedCompanies', 'Stay in your lane', 'keyInsights']) {
      expect(sdr.includes(needle), `sdr.md missing: ${needle}`).toBe(true);
    }
  });

  it('the SDR treats hardExclusions as a hard size floor, with its exceptions', () => {
    const sdr = flat('sdr');
    for (const needle of ['hardExclusions', 'organization_num_employees_ranges', 'deprioritized ENTIRELY', 'employeeCount', 'not affected', 'unknown headcount']) {
      expect(sdr.includes(needle), `sdr.md missing: ${needle}`).toBe(true);
    }
  });

  it('the AE caps a deprioritized segment at C / nurture and ends the rationale with the suffix code uses', () => {
    const ae = flat('ae');
    for (const needle of ['deprioritization', 'minEmployees', 'appliesToVerticals', 'exceptVerticals', 'OUTRANKS', 'tier C with disposition nurture', '` [deprioritized segment]`']) {
      expect(ae.includes(needle), `ae.md missing: ${needle}`).toBe(true);
    }
  });

  it('the AE admits a genuine ICP fit at tier B without a fresh trigger, below the size floors', () => {
    // The golden evals assert this: an in-ICP prospect with no current trigger is pursued at a score of at
    // least the B floor. The size floors must still outrank it.
    const ae = flat('ae');
    for (const needle of ['ICP-fit floor', 'floor it at tier B', '`tiers.B`', 'the why-now ranks, it does not admit', 'OUTRANKED by the size floors']) {
      expect(ae.includes(needle), `ae.md missing: ${needle}`).toBe(true);
    }
    expect(ae.indexOf('ICP-fit floor + why-now elevator')).toBeLessThan(ae.indexOf('Size floors (`deprioritization`)'));
  });

  it('the AE scores from the injected rubric and tiers, not a hard-coded table', () => {
    const ae = read('ae');
    for (const needle of ['`rubric`', 'weight', 'guide', '`tiers`', '`pursueThreshold`', '`channelOrder`', '`hookCatalog`', 'novel-angle']) {
      expect(ae.includes(needle), `ae.md missing: ${needle}`).toBe(true);
    }
    expect(/\|\s*\d{1,2}\s*\|/.test(ae), 'ae.md hard-codes a dimension weight').toBe(false);
  });
});

describe('agent contracts stay intact (anti-drift pins)', () => {
  it('no prompt teaches the disabled email-staging cap as an agent gate', () => {
    for (const key of AGENT_KEYS) {
      const text = read(key).toLowerCase();
      expect(text.includes('route the touch to linkedin/x or hold'), `${key}: cap-reroute language`).toBe(false);
      expect(text.includes('refuse overflow'), `${key}: refuse-overflow language`).toBe(false);
      expect(/email cap[^.\n]*hard fail/i.test(read(key)), `${key}: cap-as-HARD-FAIL`).toBe(false);
    }
  });

  it('the Drafter has no mailbox or Gmail jobs: it returns drafts and code stages them', () => {
    const drafter = read('drafter');
    expect(drafter.includes('Monitor responses')).toBe(false);
    expect(drafter.toLowerCase().includes("scan the operator's mailbox")).toBe(false);
    expect(drafter.includes('create as **Gmail drafts')).toBe(false);
    expect(drafter.includes('you RETURN drafts via your result')).toBe(true);
    expect(drafter.includes('no Gmail access')).toBe(true);
    expect(drafter.includes('No em-dashes or double-hyphens')).toBe(true);
  });

  it('QA mirrors the operative contract (PASS/REVISE/FLAG + schema fields), not the old HARD FAIL table', () => {
    const qa = read('qa');
    for (const needle of ['revisionRequests', 'passed', 'flagged', 'summary', 'REVISE beats FLAG', 'operatorCoaching']) {
      expect(qa.includes(needle), `qa.md missing: ${needle}`).toBe(true);
    }
    // QA still has NO database/board/mailbox access: the follow-up thread is injected as priorTouches,
    // not queried, and the no-access statement must survive any rewrite.
    expect(qa.includes('no database, board, or mailbox access')).toBe(true);
    expect(qa.includes('A/B genuinely different'), 'qa.md missing check (h)').toBe(true);
  });

  it('QA has no em-dash rule of its own, so the coaching eval tests the binding tier', () => {
    // The golden evals bounce an em-dash draft ONLY through a binding operatorCoaching lesson. A checklist
    // rule about dashes would let that case pass even if binding enforcement broke.
    expect(/em[\s-]?dash|double-hyphen/i.test(read('qa'))).toBe(false);
  });

  it('no prompt cites guardrails by a number from a list it does not contain', () => {
    for (const key of AGENT_KEYS) {
      expect(/Guardrail \d/.exec(read(key))?.[0], `${key}: numbered guardrail reference`).toBeUndefined();
    }
  });

  it('PM is built around its three real jobs with the holdCategory rubric', () => {
    const pm = read('pm');
    for (const needle of ['holdCategory', 'hallucination', 'unsupported-claim', 'stale-trigger', 'understanding', 'fetch_source', 'offendingAgent', 'never claim these as your actions']) {
      expect(pm.includes(needle), `pm.md missing: ${needle}`).toBe(true);
    }
    expect(pm.includes('refuse overflow')).toBe(false);
    expect(pm.includes('Scan Sent')).toBe(false);
  });

  it('Analyst claims no database/dashboard access and outputs its real schema', () => {
    const analyst = read('analyst');
    expect(analyst.includes('from Supabase')).toBe(false);
    expect(analyst.toLowerCase().includes('update the dashboard')).toBe(false);
    for (const needle of ['analystNote', 'strategyRecs', 'dashboardNotes']) {
      expect(analyst.includes(needle), `analyst.md missing: ${needle}`).toBe(true);
    }
    expect(flatQuote('analyst').includes('no database, dashboard, or board access'), 'analyst.md missing the no-access statement').toBe(true);
  });

  it('Analyst reads rates on the SENT denominator, not the old staged one', () => {
    // The caveat must describe the sent-based rate and the null / "none sent" reading, and still name the
    // staged view as the directional-only cross-check.
    const text = flatQuote('analyst');
    for (const needle of ['totalSent', 'sent and ignored', 'never sent', 'replyRateStaged']) {
      expect(text.includes(needle), `analyst.md missing the sent-denominator caveat phrase: ${needle}`).toBe(true);
    }
  });

  it('the Apollo toolkit carries no stale phase claim and names the real search tool', () => {
    const toolkit = readFileSync(APOLLO_TOOLKIT_PATH, 'utf8');
    expect(toolkit.includes('(Phase A)')).toBe(false);
    expect(toolkit.includes('apollo_mixed_people_api_search')).toBe(false);
    expect(toolkit.includes('apollo_people_search')).toBe(true);
  });

  it('the AE carries its task contracts: output schema, currency horizons, honest failure', () => {
    const ae = read('ae');
    for (const needle of ['OUTPUT CONTRACT', 'SIGNAL CURRENCY', 'touchPlan', 'reEngageMonths', 'assignedHookId', 'absence of confirmation is not', 'could not verify', 'KNOWLEDGE HIERARCHY']) {
      expect(ae.includes(needle), `ae.md missing: ${needle}`).toBe(true);
    }
  });

  it('every core agent knows the knowledge hierarchy (coaching binding > proof bank > pending recs)', () => {
    for (const key of ['ae', 'drafter', 'qa'] as const) {
      const text = read(key);
      expect(text.includes('KNOWLEDGE HIERARCHY'), `${key}: hierarchy section missing`).toBe(true);
      expect(text.includes('pendingStrategyRecs'), `${key}: pending-recs authority missing`).toBe(true);
    }
    for (const key of ['pm', 'sdr', 'analyst'] as const) {
      expect(read(key).includes('pendingStrategyRecs'), `${key}: pending-recs authority missing`).toBe(true);
    }
  });

  it('the example voice file is style-only: it says so and quotes no proof-point figure', () => {
    const vs = readFileSync(profilePath('voice'), 'utf8');
    expect(vs.toLowerCase()).toContain('style only');
    expect(/\d+%/.test(vs), 'voice.md must not carry citable percentages').toBe(false);
  });
});

describe('follow-up differentiation stays fixed (anti-drift pins)', () => {
  it('the Drafter teaches priorTouches, the no-repeat rule, and the explicit value ladder incl. the honest nudge', () => {
    const drafter = read('drafter');
    for (const needle of ['priorTouches', 'value ladder', 'honest short nudge', 'ONE-TIME move', 'Never fabricate value']) {
      expect(drafter.includes(needle), `drafter.md missing: ${needle}`).toBe(true);
    }
    // The worked NEGATIVE example: a fictional prospect whose Touch 2 re-introduces the seller and reuses
    // Touch 1's hook.
    expect(drafter.includes('Harbor Ledger'), 'drafter.md missing the negative worked example').toBe(true);
    expect(drafter.includes('WRONG Touch 2'), 'drafter.md missing the wrong follow-up it must forbid').toBe(true);
    expect(drafter.includes("We're {{company}}"), 'drafter.md missing the re-intro it must forbid').toBe(true);
  });

  it('QA gains the per-contact hook check, the no-repeat check, and the conversation-fabrication check', () => {
    const qa = read('qa');
    for (const needle of ['priorTouches', 'Follow-up no-repeat', 'Conversation fabrication', 'per-CONTACT']) {
      expect(qa.includes(needle), `qa.md missing: ${needle}`).toBe(true);
    }
  });
});

describe('the adoptedStrategy binding tier sits between operatorCoaching and pendingStrategyRecs', () => {
  it('every agent that reads learnings names adoptedStrategy as a tier', () => {
    for (const key of LEARNING_AGENTS) {
      expect(read(key).includes('adoptedStrategy'), `${key}: adoptedStrategy tier missing`).toBe(true);
    }
  });

  it('the three KNOWLEDGE HIERARCHY prompts rank it operatorCoaching > adoptedStrategy > pendingStrategyRecs', () => {
    for (const key of ['ae', 'drafter', 'qa'] as const) {
      const text = read(key);
      const hIdx = text.indexOf('KNOWLEDGE HIERARCHY');
      expect(hIdx, `${key}: no KNOWLEDGE HIERARCHY section found`).toBeGreaterThanOrEqual(0);
      const section = text.slice(hIdx);
      const iCoaching = section.indexOf('operatorCoaching');
      const iAdopted = section.indexOf('adoptedStrategy');
      const iPending = section.indexOf('pendingStrategyRecs');
      expect(iCoaching, `${key}: operatorCoaching missing from the hierarchy section`).toBeGreaterThanOrEqual(0);
      expect(iAdopted, `${key}: adoptedStrategy must rank BELOW operatorCoaching`).toBeGreaterThan(iCoaching);
      expect(iPending, `${key}: pendingStrategyRecs must rank BELOW adoptedStrategy`).toBeGreaterThan(iAdopted);
    }
  });

  it('ae.md treats an adoptedStrategy violation as disqualifying, same as operatorCoaching', () => {
    expect(read('ae').includes('adoptedStrategy` — BINDING.')).toBe(true);
  });

  it('drafter.md treats an adoptedStrategy violation as an automatic QA failure, same as operatorCoaching', () => {
    expect(read('drafter').includes('adoptedStrategy` — BINDING.')).toBe(true);
  });

  it('qa.md enforces adoptedStrategy as a hard gate (REVISE/FLAG) exactly like operatorCoaching', () => {
    const qa = read('qa');
    expect(qa.includes('OPERATOR COACHING + ADOPTED STRATEGY ARE BINDING')).toBe(true);
    expect(qa.includes('`learnings.adoptedStrategy` is BINDING the same way')).toBe(true);
  });

  it('pm.md treats an adoptedStrategy conflict as a HOLD, same as operatorCoaching', () => {
    expect(read('pm').includes('`adoptedStrategy` is BINDING, same as coaching.')).toBe(true);
  });

  it('sdr.md folds adoptedStrategy into its authority levels as BINDING', () => {
    expect(read('sdr').includes('`adoptedStrategy` is ALSO BINDING')).toBe(true);
  });

  it('analyst.md receives adoptedStrategy as an input, treats it as BINDING, and is told never to re-propose it', () => {
    const analyst = read('analyst');
    expect(analyst.includes('`adoptedStrategy` is ALSO BINDING')).toBe(true);
    expect(analyst.includes('Never re-propose something already in `adoptedStrategy`')).toBe(true);
  });

  it('every prompt keeps its "pending = suggestions, never rules" language for pendingStrategyRecs intact', () => {
    // Pins each prompt's OWN advisory phrase (the wording differs file to file), proving no edit quietly
    // demoted pendingStrategyRecs to something enforceable. Flattened so the check survives a rewrap.
    const advisoryPhrase: Record<(typeof LEARNING_AGENTS)[number], string> = {
      ae: 'never treat them as rules',
      drafter: 'never an instruction',
      qa: 'never enforce as rules',
      pm: 'weigh them, never enforce them',
      sdr: 'never treat them as directives',
      analyst: 'suggestions, not adopted strategy',
    };
    for (const key of LEARNING_AGENTS) {
      expect(flat(key).includes(advisoryPhrase[key]), `${key}: advisory phrase "${advisoryPhrase[key]}" missing near pendingStrategyRecs`).toBe(true);
    }
  });

  it('qa.md + pm.md pin the enforcement CONSEQUENCE, not just the word BINDING', () => {
    // Deleting the consequence while keeping "BINDING" must fail a named test: QA's verdict verbs and the
    // PM's HOLD are what make the tier enforceable.
    expect(flat('qa').includes('REVISE with the directive quoted, or FLAG if unfixable'), 'qa.md: adoptedStrategy enforcement verbs missing').toBe(true);
    expect(flat('pm').includes('conflicts with one is a HOLD'), 'pm.md: adoptedStrategy HOLD consequence missing').toBe(true);
  });

  it('qa.md scopes adoptedStrategy enforcement to draft-violable directives (targeting is applied upstream)', () => {
    const qa = flat('qa');
    expect(qa.includes('Enforce only directives a DRAFT itself can violate')).toBe(true);
    expect(qa.includes('never grounds to hold an otherwise-clean draft')).toBe(true);
  });

  it('the ae/drafter/sdr intro blurbs name BOTH binding tiers', () => {
    for (const key of ['ae', 'drafter', 'sdr'] as const) {
      expect(flatQuote(key).includes('BINDING `operatorCoaching` and `adoptedStrategy`'), `${key}: intro blurb missing the adoptedStrategy binding tier`).toBe(true);
    }
  });
});
