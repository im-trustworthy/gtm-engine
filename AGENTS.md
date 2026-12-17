# Working on GTM Engine

GTM Engine is a TypeScript service that runs a team of Claude agents (through the Claude Agent SDK)
to source, score and draft B2B outreach. Every lead goes to a Linear board for a person to review,
and approved emails become Gmail drafts. It never sends anything. Everything specific to the seller
lives in a profile folder (`profile/` by default); the code and prompts are generic.

Read `README.md` for what the product does and how a user sets it up. This file is for people and
coding agents changing the code.

## Rules every change must keep

1. **Never send.** No code path may send an email, call a Gmail `send` endpoint, enroll anyone in an
   Apollo sequence or emailer campaign, or post a message on the user's behalf. Gmail writes are
   draft creates only. `src/safety/never-send.test.ts` enforces this; never loosen it to make a change
   pass. A new outbound host must be added to that test's allowlist, with a note on why it cannot send.
2. **Apollo credits are budgeted.** Every credit-costing Apollo call goes through the run's
   `CreditAccountant` (`src/agents/credit-accountant.ts`), which enforces a per-run and a per-month
   ceiling and refuses when the month-to-date total cannot be read. Phase A forces the per-run budget
   (`GTM_APOLLO_RUN_CREDIT_BUDGET`) and the nightly enrichment budget (`GTM_ENRICHMENT_BUDGET_CREDITS`)
   to 0, so Phase A spends no credits; the monthly ceiling is unchanged. Do not add an Apollo call that
   bypasses the accountant.
3. **Drafts cite the profile.** Claims about the seller come only from `profile/company.md`, and an
   audience's figures from `profile/audiences.md` are cited only to that audience. Prompts must not
   hard-code a company, product, customer or number.
4. **QA rejects invented facts.** A draft that states something not found in the profile or the
   prospect's sources is held with a reason (`hallucination`, `unsupported-claim`, `stale-trigger`,
   `qa-fail`). Do not weaken QA to raise throughput.
5. **Operator gestures come from the operator.** Comments the agents post start with a bold agent
   heading (`AGENT_HEADING` in `src/orchestrator/gesture.ts`), and the approvals, requests and
   disposition readers skip them. A gesture is a comment that starts with the keyword; a passing
   mention is not one, and an approval must be the keyword alone or the keyword, a separator and a
   note that is not conditional (`parseApproveCommand`). When `GTM_OPERATOR_LINEAR_USERS` is set, the
   Coordinator drops every comment from anyone else before any reader sees it
   (`scopeCommentsToOperators`), so read comments through the Coordinator, never straight from
   `src/integrations/linear.ts`. Under that list an operator label or a move to Approved counts only
   if the issue history shows a listed operator made it (`src/orchestrator/attribution.ts`): the
   Coordinator marks the others on `listSignals` (readers use `gestureLabelNames`, never
   `issue.labels`, to decide; `decisionFor` reads `approvedMove`), drops unattributed `request`
   tickets, and checks `intake`; the webhook checks `run-now`. The engine's own `approved` label and
   move to Approved count, because approvals writes them only to mirror an operator's approval; it
   must never add any other operator label. `hold` holds from anyone.
6. **Least privilege.** Each agent's tools come from `wiringFor()` in `src/agents/tool-allowlist.ts`.
   The guardrail in `src/guardrails/index.ts` denies any tool whose name looks like sending,
   sequencing, purchasing or managing mailboxes, even when allowlisted, and blocks fetches to private
   network addresses.
7. **Fail visibly.** A phase that fails is logged as a gap in the run and the brief, and the run
   continues where it can. A run that dies is caught by the watchdog. Do not swallow errors silently.
8. **No secrets or personal data in the repo.** Configuration comes from the environment
   (`.env.example` lists every key). Test data uses fictional companies and `.example` domains.

## Commands

| Command | What it runs |
| --- | --- |
| `npm run check` | `src/index.ts`: validates auth, profile, config and prompt files; no network calls |
| `npm run setup:db` | `src/setup/db.ts`: applies pending files in `db/migrations` with `psql` (`--dry-run`, `--print`) |
| `npm run setup:linear` | `src/setup/linear.ts`: creates the board's workflow states and labels (`--dry-run`, `--teams`) |
| `npm run run` | `src/run.ts`: the nightly pipeline (`--reconcile-only` for the board pickup alone, `--linear` when started by the webhook, `--endpoint` for a manual full run) |
| `npm run approvals` | `src/approvals.ts`: reads approve and hold gestures; stages Gmail drafts from Phase B |
| `npm run followups` | `src/followups.ts`: drafts due follow-up touches (`--dry-run`, `--limit N`) |
| `npm run requests` | `src/requests.ts`: answers tickets labelled `request` |
| `npm run calibrate` | `src/calibrate.ts`: Apollo practice runs and playbook versions (`--dry-run`, `--approve N`) |
| `npm run watchdog` | `src/watchdog.ts`: alerts on Linear when a run started and never finished |
| `npm run webhook` | `src/webhook.ts`: always-on HTTP server that starts a run on the `run-now` label |
| `npm run dash` | `src/dashboard.ts`: local metrics dashboard on 127.0.0.1 |
| `npm run gmail-smoke` | `src/gmail-smoke.ts`: creates one test draft |
| `npm run audit-hook-ids` | `src/tools/audit-hook-ids.ts`: reports stored hook ids missing from the profile catalogue |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | `vitest run`: the full suite, no network and no model calls |
| `npm run evals` | Golden evals against the real model (`GTM_EVALS=1`); costs money, never run in CI |
| `npm run build` | Bundles the deployed entry points (`run`, `calibrate`, `watchdog`, `approvals`, `requests`, `followups`, `webhook` and `index`) into `dist/` with esbuild |
| `npm run ci:local` | `scripts/ci-local.sh`: the checks in `.github/workflows` without GitHub Actions: typecheck, tests, build and the self-check on Node 20 and 22, then the sweep and gitleaks, each in a fresh clone of the commit |

Before you finish a change, run `npm run typecheck` and `npm test`, and `npm run check` if you touched
config, the profile or prompts.

## Source layout

```
src/
  index.ts run.ts approvals.ts followups.ts requests.ts calibrate.ts watchdog.ts webhook.ts
  dashboard.ts gmail-smoke.ts   entry points, one per npm script
  config.ts        typed config from the environment and the profile
  paths.ts         repo root and well-known paths
  schedule.ts      weekday and timezone gate for scheduled runs
  profile/         loads and validates the profile folder (zod schemas)
  prompts/         agent keys and prompt file locations
  agents/          running an agent: auth, model policy, prompt loading, tool wiring, in-process tools,
                   credit and token accounting, result schemas, hook catalogue
  guardrails/      tool deny rules and the private-network fetch guard
  pipeline/        the nightly phases: intake, source, crm-filter, qualify, enrich, draft, qa, review,
                   stage, brief, plus shared types and helpers
  orchestrator/    runs phases in order and owns the Linear board: pipeline, coordinator (tickets and
                   labels), approvals, requests, follow-ups, dispositions, re-engage, recycle,
                   calibration, the brief renderer and the gesture vocabulary
  integrations/    Apollo, Linear, Supabase, Gmail, Drive, Sheets, shared HTTP with retries
  setup/           setup:db and setup:linear
  safety/          the never-send test
  testkit/         fixtures shared by tests
  tools/           maintenance scripts
  evals/           golden evals (opt-in, real model)
prompts/           one Markdown system prompt per agent (ae, analyst, calibration, drafter, pm, qa, sdr)
profile/           the example seller profile (Brightwater Data, fictional)
grounding/         seller-independent reference docs given to agents (the Apollo toolkit)
db/migrations/     numbered SQL migrations, applied in order; db/README.md explains the schema
deploy/            Dockerfile and the heartbeat wrapper used by render.yaml
brand/             the logo: mark and lockup as SVG and PNG, plus a 1280x640 social preview
docs/              follow-up sequences and dispositions; a printable label reference
scripts/           Google OAuth helpers, the release sweep and the local CI runner
```

Tests sit next to the code they cover as `*.test.ts`.

## The nightly run

`src/run.ts` calls `runPipeline()` in `src/orchestrator/pipeline.ts`. In order:

1. **Start.** Check the Claude credential for `GTM_AUTH_MODE` and validate the config, open the run
   record, create the run's credit and token accountants, and make sure the board's states and the
   labels the engine writes exist (`intake` and `run-now` are created only by `npm run setup:linear`).
   The run record is keyed by UTC date and trigger, so a repeat run on the same day reuses the record
   and runs the pipeline again in full; the monthly credit ceiling still caps what a repeat can spend.
   The webhook starts one run at a time and waits `GTM_TRIGGER_COOLDOWN_MS` between starts.
2. **Board hygiene.** Cancel cards stuck in work-in-progress columns past `GTM_STALE_WIP_DAYS`.
3. **Intake** (`pipeline/intake.ts`). Read Gmail for the operator's sends and prospects' replies, start
   or stop sequence clocks from real sends, and read the `intake` ticket whose title contains "signal report"
   (its description reaches the SDRs as `signalReport`).
4. **Sweeps.** Flag staged touches with no send after the grace period (`awaiting-send`), flag
   exhausted sequences (`needs-disposition`) and apply the default disposition after its grace days.
   A run started with `--reconcile-only` (the weekend cron) skips step 2 and stops here. A full run
   started by cron (no `--linear` or `--endpoint`) on a Saturday or Sunday in `GTM_TIMEZONE` skips
   entirely (`src/schedule.ts`).
5. **Source** (`pipeline/source.ts`). One SDR agent per profile segment, run concurrently; results
   are merged and deduplicated. A failing segment is logged and the others continue.
6. **CRM filter** (`pipeline/crm-filter.ts`). Drop contacted, suppressed, in-flight and do-not-contact
   candidates.
7. **Qualify** (`pipeline/qualify.ts`). The AE scores the rubric from `profile/scoring.json`, tiers
   each lead A to D, and applies segment size floors.
8. **Re-engage and recycle.** Re-qualify parked sequences whose re-engage date has passed, and source
   a new contact at accounts marked for multi-threading.
9. **Enrich** (`pipeline/enrich.ts`). Reveal emails for A-tier email leads within the budget; queue
   the rest for approval.
10. **Per-lead chain**, `GTM_PIPELINE_CONCURRENCY` leads at a time: record the lead in the CRM, draft
    (`pipeline/draft.ts`), QA (`pipeline/qa.ts`) with up to `GTM_QA_REVISE_ROUNDS` revisions, then
    PM review (`pipeline/review.ts`). Each step moves the lead's ticket; failures hold it with a
    reason.
11. **Stage** (`pipeline/stage.ts`). Record what would be staged. Gmail drafts are created later, by
    `npm run approvals`, once the operator approves, and only from Phase B.
12. **Brief** (`orchestrator/brief.ts`). Post the morning brief to the Daily Brief column with what
    needs sign-off, credits spent, gaps and the Analyst's strategy notes.
13. **Close.** Save run memory and metrics (tokens per phase, credits, counts) and close the run
    record. The watchdog alerts if this step is never reached.

Every phase runs inside `safe()`, which records a failure as a gap and returns a fallback, and each
phase has a time limit (`GTM_MAX_PHASE_MINUTES`).

## Working with agents and prompts

- `runAgent()` in `src/agents/run-agent.ts` is the only way code calls a model. It loads the agent's
  prompt from `prompts/<agent>.md`, appends the operating-mode and date instructions, wires the
  agent's tools and validates the result against a zod schema. It does not add the profile documents:
  each phase reads them with `readProfileDoc()` (`src/profile/index.ts`) and passes them in its own
  input JSON. `src/grounding/registry.ts` lists the documents and their trust levels; `npm run check`
  counts them, and the SDR, recycle and requests code take the Apollo toolkit path from it.
- Prompts are seller-neutral. Refer to the seller as "the seller" or as `{{company}}`, which
  `src/agents/prompt-loader.ts` replaces with the `name` in `profile/company.md`. It is the only token;
  any other `{{...}}` makes the loader throw. Never write a company name into a prompt;
  `src/prompts/prompts.test.ts` checks this.
- The model and effort come from `src/agents/model-policy.ts` (`GTM_AGENT_MODEL`, `GTM_AGENT_EFFORT`).
- Unit tests never call a model. Use the fixtures in `src/testkit/fixtures.ts` and mock `runAgent`.

## Profile and config

- `src/profile/index.ts` defines the profile files and their schemas. If you add a field, update the
  schema, the example profile, the README's profile section and `src/profile/index.test.ts`.
- `src/config.ts` is the single place environment variables are read for behaviour. Add new keys
  there with a default, document them in `.env.example`, and keep `validateConfig()` in step.

## Database

Migrations in `db/migrations` are numbered without gaps (`src/setup/db.test.ts` checks this) and are
applied once each, tracked in `gtm_meta.schema_migrations`. Add a new numbered file for every schema
change; never edit a migration that has shipped.

## Commits

`.githooks/` runs `scripts/sweep.py` before each commit and push (enable it with
`git config core.hooksPath .githooks`). The sweep blocks personal contact details, credentials,
notes-to-self markers and private terms. Before each push the hook also runs `scripts/ci-local.sh`
on the commits being pushed, so CI passes before anything leaves the machine, whether or not
GitHub Actions runs. Fix what they report; do not bypass the hooks.
