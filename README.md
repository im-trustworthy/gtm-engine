<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/gtm-engine-lockup-white.svg">
    <img src="brand/gtm-engine-lockup-black.svg" alt="GTM Engine" width="360">
  </picture>
</h1>

An outbound sales engine run by a team of Claude agents. It finds and scores prospects, drafts
outreach that cites only your own proof points, and lines every lead up on a Linear board for you to
approve. It never sends anything.

[![CI](https://github.com/im-trustworthy/gtm-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/im-trustworthy/gtm-engine/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 20+](https://img.shields.io/badge/node-%3E%3D20-339933.svg)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/morning-brief-dark.png">
  <img alt="A morning brief: run summary, top opportunities with their triggers, leads queued by channel, what needs your sign-off, the Analyst's note, and one lead the PM held" src="docs/images/morning-brief-light.png">
</picture>

<sub>The morning brief from a Phase A dry run of the example profile. Every company and person in it is fictional.</sub>

Each weekday, SDR agents search Apollo for people with a live trigger, such as a funding round, a new
leader or a migration. An AE agent scores them on your rubric, and a Drafter writes LinkedIn, X and
email touches in your voice. A QA agent then sends back any claim it cannot trace to your profile or
the prospect's own sources. By 09:00 your time the leads are in **Ready for Review**, and the brief
above tells you what needs your sign-off.

Approve a lead and its email becomes a draft in your Gmail. You read it, edit it if you like, and
press Send yourself. No code path sends an email, enrolls a prospect in a sequence or posts a
message, and [a test](src/safety/never-send.test.ts) fails the build if one appears.

Who you sell to, and what you may claim, lives in a **profile**: six files you write. The repo ships
a complete example for a fictional company, Brightwater Data, so you can run the whole pipeline
before writing your own.

## Is it for you?

**Use it** if you run outbound yourself, as a founder or a small team, and want the research and
first drafts done overnight while a person still reads every message before it goes out.

**Look elsewhere** if you want sends automated: GTM Engine stages drafts and stops. It also builds on
Apollo for prospect data and Linear for the review board; neither can be swapped out without code
changes.

## How it works

```mermaid
flowchart LR
  A[Source<br/>one SDR agent per segment<br/>Apollo search] --> B[CRM filter<br/>skip contacted, suppressed,<br/>in-flight, do-not-contact]
  B --> C[Qualify<br/>AE agent scores the<br/>weighted rubric, tiers A–D]
  C --> D[Enrich<br/>reveal emails within<br/>the credit budget]
  D --> E[Draft<br/>Drafter agent writes<br/>email + LinkedIn + X]
  E --> F[QA<br/>rejects invented facts,<br/>one revision round]
  F --> G[PM review]
  G --> H[Linear board<br/>Ready for Review]
  H -- you approve --> I[Gmail draft]
  I -- you send --> J((Prospect))
  G --> K[Morning brief<br/>on Linear]
```

Every lead becomes one Linear ticket, and each agent adds its work as the lead moves along. By the
time a ticket reaches **Ready for Review**, it holds what the SDR found and where, the AE's score,
the drafts that passed QA with the proof and source behind each claim, and the PM's call:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/lead-ticket-dark.png">
  <img alt="A lead ticket in Ready for Review: the prospect and trigger, the SDR's sources, the AE's score of 82 out of 100 with its breakdown, two email drafts each with its proof point and source, QA's pass and the PM's approval" src="docs/images/lead-ticket-light.png">
</picture>

<sub>A lead ticket from the same dry run, with the Drafter's first pass left out. QA sent that pass back
because one email claimed a 40% figure the profile does not contain; the version above cites the
profile's proof point instead.</sub>

<details>
<summary><strong>The nightly run, step by step</strong></summary>

1. **Intake.** Reads your Gmail for emails you sent and replies you received, so the sequence clock
   starts from your real send, never from when a draft was made. If a ticket labelled `intake` has
   "signal report" in its title, its description goes to the SDRs as leads to check.
2. **Source.** One SDR agent per segment in `profile/sourcing.json` searches Apollo for people who
   match the segment and have a current trigger.
3. **Filter.** Drops anyone already contacted, suppressed, in flight, or marked do-not-contact.
4. **Qualify.** The AE agent scores each candidate on the rubric in `profile/scoring.json` and assigns
   tier A, B, C or D. Segments can set a minimum company size.
5. **Enrich.** Reveals work emails for A-tier email leads, within the credit budget. In Phase A, and
   in any phase while `GTM_ENRICHMENT_BUDGET_CREDITS` is 0 (the default), this step only queues
   reveals for your approval.
6. **Draft.** The Drafter writes LinkedIn and X messages for each lead, plus an email in two variants
   for A-tier leads. Each touch is built around one hook from `profile/hooks.json` and one proof
   point from `profile/company.md`.
7. **QA.** The QA agent rejects drafts that state facts not found in the profile or the prospect's
   sources. A failing draft gets one revision; if it still fails, the ticket is held with the reason.
8. **PM review.** The PM agent makes the final call and moves the ticket to **Ready for Review**.
9. **Brief.** A morning brief in the **Daily Brief** column summarises the run, what needs your
   sign-off, and what the Analyst learned from past outcomes.

</details>

Follow-ups, approvals, ad-hoc requests and Apollo practice runs are separate commands; see
[Commands](#commands).

Seven agents share the work. Each gets only the tools on its own allowlist, and every Apollo call
that costs credits goes through a per-run and a per-month budget.

| Agent | Job |
| --- | --- |
| SDR | Sources one segment per run |
| AE | Scores candidates on the rubric |
| Drafter | Writes the touches in your voice |
| QA | Checks every claim against the sources |
| PM | Final review, routing, operator requests |
| Analyst | Turns outcomes into strategy for the brief |
| Calibration | Practises Apollo endpoints and writes a playbook |

## What you need

You need Node.js 20 or later, `psql` for `npm run setup:db`, and accounts with these services:

| Service | What it's for | Rough cost |
| --- | --- | --- |
| **Claude** | Runs the agents | API: pay per token. The default model is `claude-opus-4-8` at $5 per million input tokens and $25 per million output tokens; set `GTM_AGENT_MODEL` to change it. Subscription mode uses your Claude plan instead, within its usage limits. |
| **Apollo** | Finds people and companies; reveals emails | People Search spends no credits. Each email reveal costs 1 credit. Paid plans start around $49 per seat per month on annual billing; check Apollo's pricing page for your plan's credits and API access. |
| **Linear** | The review board you work from | The Free plan is enough to try it, but caps a workspace at 250 open issues. The engine opens one ticket per lead plus one brief a day, so regular use needs a paid plan (Basic is about $10 per user per month) or regular archiving. |
| **Supabase** | Postgres for the CRM, run history and learnings | The Free plan works. Free projects pause after a week of low activity; a nightly run keeps it awake. |
| **Google** | Gmail drafts (from Phase B), reading sends and replies; optional Drive and Sheets | Free with any Gmail or Google Workspace account. You create your own OAuth client in Google Cloud. |
| **Render** (optional) | Runs the scheduled jobs in the cloud | Cron jobs bill by the minute with a $1 monthly minimum each; the optional always-on webhook service is billed monthly. You can run everything from your own machine instead. |

Claude usage grows with volume. Each qualified lead costs a Drafter, a QA and a PM review call, and
each segment costs one SDR call and one scoring pass. Start small with `GTM_QUALIFIED_PER_SEGMENT=3`,
then watch the real token use per run with `npm run dash` before you raise it. The dashboard runs on
127.0.0.1 only and changes nothing:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.png">
  <img alt="The local dashboard: tokens, agent calls, qualified leads, Apollo credits and duration for the latest run, with charts of tokens per run, qualified leads by tier, and the latest run's tokens by phase" src="docs/images/dashboard-light.png">
</picture>

<sub>The `npm run dash` page, shown with sample data.</sub>

## Quick start: a Phase A dry run

Phase A runs the pipeline end to end and fills your Linear board, but creates no Gmail drafts and
spends no Apollo credits. It uses the example profile until you write your own.

1. **Install.**

   ```bash
   git clone https://github.com/im-trustworthy/gtm-engine.git
   cd gtm-engine
   npm ci
   cp .env.example .env
   ```

2. **Claude.** Put an `ANTHROPIC_API_KEY` in `.env`. To use a Claude subscription instead, run
   `claude setup-token`, then set `GTM_AUTH_MODE=subscription` and `CLAUDE_CODE_OAUTH_TOKEN`, and
   leave `ANTHROPIC_API_KEY` unset; the engine refuses to start with both. Then check the setup:

   ```bash
   npm run check
   ```

   It makes no network or agent call, and ends with a pass or the file that failed:

   ```text
   GTM Engine self-check

   Auth mode:            api ✓
   Profile:              Brightwater Data (…/profile)
   Segments:             b2b_software (30), fintech (30), agencies (20)
   Rollout phase:        A (A = dry run: no Gmail drafts, no Apollo credits)
   Apollo credits:       run 0 / month 2500 (send and sequence endpoints always blocked)

   Prompt files:         all 7 resolve ✓
   Config invariants:    ok ✓

   Self-check: PASS ✓
   ```

3. **Supabase.** Create a project. Copy its URL and service-role key into `SUPABASE_URL` and
   `SUPABASE_SERVICE_ROLE_KEY`, and its Postgres connection string into `DATABASE_URL`. Then apply
   the schema:

   ```bash
   npm run setup:db
   ```

   `npm run setup:db -- --print` prints the migrations as one script instead, to paste into the
   Supabase SQL editor and run once. The script also records each migration in
   `gtm_meta.schema_migrations`, so a later `npm run setup:db` applies only newer files.

4. **Linear.** Create a team for the engine and a personal API key (in Linear's settings, under API).
   Put the key in `LINEAR_API_KEY`, then run `npm run setup:linear`. The first time, it lists your
   teams; copy the team's id into `GTM_LINEAR_TEAM_ID` and run it again to create the columns and
   labels.

5. **Apollo.** Create an API key in Apollo and put it in `APOLLO_API_KEY`.

6. **Run.**

   ```bash
   npm run run
   ```

   Tickets appear on the board as leads move through the pipeline, and the brief lands in the
   **Daily Brief** column. Most of a run's time goes to drafting and QA.

> [!NOTE]
> On a Saturday or Sunday in `GTM_TIMEZONE`, `npm run run` prints "Full nightly skipped" and does
> nothing. Use `npm run run -- --endpoint` to start a full run on any day, or
> `npm run run -- --reconcile-only` for the board pickup alone (intake and the sweeps).

## Moving past Phase A

Set the phase with `GTM_ROLLOUT_PHASE`. No phase sends email.

| Phase | What changes |
| --- | --- |
| **A** (default) | Dry run. No Gmail drafts, no Apollo credits. Reveals are queued for your approval. |
| **B** | Approving a lead creates its email as a Gmail draft. Connect Google first, and set `GTM_OPERATOR_NAME` (it signs the drafts) and `GTM_REVIEW_EMAIL`. Emails are revealed only during the nightly run, within `GTM_ENRICHMENT_BUDGET_CREDITS` (and inside `GTM_APOLLO_RUN_CREDIT_BUDGET`). While that budget is 0, the default, approving a lead whose email was never revealed creates no draft, and the approvals log says why. |
| **C** | Approving a lead with no known email reveals one on demand. `GTM_EAGER_REVEAL=true` reveals emails during the nightly run, within `GTM_EAGER_REVEAL_RUN_BUDGET`. |

<details>
<summary><strong>Connecting Google (needed from Phase B)</strong></summary>

Configure the OAuth consent screen in Google Cloud and add the operator's Google account as a test
user. While an External app is in "Testing" status, Google refresh tokens expire after 7 days, so
either publish the app (it can stay unverified for personal use) or use an Internal app in a Google
Workspace organization. Then create an OAuth client (type: Desktop app), enable the Gmail API, and
put the client id and secret in `.env`.

Get a refresh token, signing in as the mailbox the drafts should land in:

```bash
node --env-file=.env scripts/google-oauth-setup.mjs
```

Put the refresh token it prints into `.env`, and set `GTM_REVIEW_EMAIL` to the address you signed in
with: Gmail drafts are created in, and replies are read from, the account that granted the token.
`npm run gmail-smoke` then creates one test draft addressed to `GTM_REVIEW_EMAIL` and sends nothing.

</details>

## Working the board

You run everything from Linear tickets, with a label or a comment. A comment counts as a command
only when it **starts** with the keyword, so a sentence that mentions "approve" in passing does
nothing.

| You want to | Label | Or comment starting with |
| --- | --- | --- |
| Approve a lead | `approved` | `approve`, `approved`, `lgtm`, `ship it` |
| Hold a lead | `hold` | `hold`, `skip`, `decline`, `pass` |
| Record a positive reply | `positive` | `positive`, `interested` |
| Record a meeting | `meeting` | `meeting`, `booked`, `demo` |
| Say you sent the LinkedIn message | `linkedin-sent` | `linkedin-sent`, `linkedin sent` |
| Close a finished sequence for good | `disp-close` | `close`, `cancel`, `disp-close` |
| Park it and re-qualify later | `disp-timeout` | `timeout`, `nurture`, `disp-timeout 90d` |
| Try another contact at the account | `disp-multithread` | `multi-thread`, `recycle`, `disp-multithread` |
| Adopt a strategy from the brief | `request`, on the brief ticket | `adopt <id>`, `unadopt <id>` |
| Ask the agents for something | `request` | Write the ask in plain English |
| Give the SDRs leads to check | `intake` | Title the ticket "Signal report" and paste the leads into its description |
| Start a run now (webhook service) | `run-now` | |

An approval is the keyword on its own (`approve`, `LGTM!`) or the keyword, a separator (`+`, `:` or
a dash) and a note, as in `approve + edits: tighten the subject`; the note is kept. Anything else
straight after the keyword is not an approval: `approve once you fix the subject` and
`approved by legal?` do nothing, and neither does a note that opens with a condition, such as
`approve - but fix the subject first` or `approve: if the trigger is still live`. Hold is read more
loosely on purpose: any comment that starts with a hold keyword holds the lead.

`npm run setup:linear` creates every label above. If you set up the board before it did, run it again
to add `positive` and `meeting`; labels that already exist are left alone.

The webhook service takes `run-now` off the ticket once the run starts, so a later edit to that
ticket does not start another run; add the label again to run again. If a run is already going, or
the last one started less than `GTM_TRIGGER_COOLDOWN_MS` ago, the label stays on and nothing starts.

### Who can give commands

By default the engine reads commands from anyone who can comment on the team's tickets. To limit
that, set `GTM_OPERATOR_LINEAR_USERS` to the Linear user ids or emails of the people who run the
board (comma-separated; names are refused because anyone can change theirs). The engine then ignores
comments from everyone else, for approvals, holds, outcomes, dispositions and requests alike, and
still reads the agents' own comments, which start with a bold agent heading.

<details>
<summary><strong>How labels and column moves are checked</strong></summary>

With `GTM_OPERATOR_LINEAR_USERS` set, a label, or a move to the Approved column, counts only when the
ticket's history in Linear shows that a listed person made it (or created the ticket that way). This
covers `approved`, `positive`, `meeting`, `linkedin-sent`, the `disp-*` labels, `request`, `intake`
and `run-now`. When the engine takes an approval from you, it adds `approved` and moves the card to
Approved itself, so those count too.

For a `request` or `intake` ticket, whose description is what the engine acts on, nobody else may
have changed the title or description since either; edits the engine makes under its own Linear user
are allowed.

A label or move by anyone else is left as it is, not acted on, and reported with the reason in the
run's gaps (in the webhook service's log, for `run-now`). To use it, have a listed person remove the
label and add it again, or move the card out and back. The same happens when the history cannot be
read or runs past 250 entries. The engine reads each such ticket's history once per run.

`hold` is the exception: a `hold` label or the Held column holds whoever set it, because holding
never sends or spends anything.

</details>

### Where a ticket stands

Ticket columns follow the lead: Sourced, Qualified, Drafting, QA, PM Review, Ready for Review,
Approved, Staged, In Sequence, then Replied, Timeout, Held, Trash, Canceled or Done. The engine also
adds its own labels to explain where a ticket stands. [`docs/linear-labels.html`](docs/linear-labels.html)
is a printable reference for the labels; download it and open it in a browser.

<details>
<summary><strong>Labels the engine adds</strong></summary>

| Label | Meaning |
| --- | --- |
| `staged` | Its email is a Gmail draft waiting for you; replaces `approved` |
| `follow-up-due` | A follow-up is staged and your send is owed |
| `awaiting-send` | A touch was staged but no send was seen within the grace period (48 hours by default) |
| `follow-up-held` | A due follow-up could not be staged; the ticket says why and it retries next run |
| `sequence-done` | Every touch was sent and nobody replied |
| `needs-disposition` | The sequence ended with no reply. Choose close, timeout or multi-thread; after 7 days with no choice the PM's recommendation is applied (timeout for tier A to C, close otherwise) |
| `timeout` | Parked until its re-engage date |
| `bounced` | An email bounced and the sequence stopped. Staging stays held for that contact; close the lead with `hold` |
| `no-draft`, `qa-fail`, `hallucination`, `unsupported-claim`, `stale-trigger`, `pm-hold` | Why a ticket was held |
| `email`, `linkedin`, `x` | Which channels the lead has drafts for |

</details>

Follow-up sequences, dispositions and re-engagement are covered in
[`docs/campaign-engine.md`](docs/campaign-engine.md).

## Writing your own profile

Copy `profile/` to a new folder, point `GTM_PROFILE_DIR` at it, and replace the example content. Run
`npm run check` after each change; it names any file that fails to load or validate.

| File | What goes in it |
| --- | --- |
| `company.md` | Front matter with `name` (required; prompts call the seller by it) and an optional `website` (informational; the code does not read it), then what you sell, who buys it, and your proof bank: customer results, numbers and case studies. **This is the only place agents may take facts about you from.** A claim that is not here cannot appear in a draft, and QA rejects drafts that try. |
| `audiences.md` | One section per buyer type: their pains, the language they use, what they care about. It may hold figures about an audience; a figure in one audience's section may be cited only to that audience. The example holds none. |
| `voice.md` | How your outreach should sound: tone, length, words to avoid, sample openings. Style only; facts belong in `company.md`. |
| `sourcing.json` | `apollo`: the shared People Search filters (`personTitles`, `personSeniorities`, `personLocations`, `organizationLocations`, `employeeRanges`, `keywordTags`, `excludeTitles`, `excludeDomains`). The SDRs start from these and are told to skip excluded titles and domains; `excludeDomains` is also enforced in code. `qualifiedPerSegment` (default 15) is how many qualified leads each segment keeps per run; `GTM_QUALIFIED_PER_SEGMENT` overrides it. `segments`: each has a `key`, a `label`, a `focus` brief for its SDR, `industries`, a `targetCount`, optionally `useAudiencesDoc` (default true; false keeps `audiences.md` from that segment's SDR and AE), and optionally a `sizeFloor` that deprioritises smaller companies. |
| `scoring.json` | The rubric. `dimensions` has five fixed keys (`icpFit`, `signalStrength`, `timing`, `reachability`, `strategicValue`), each with a `weight`, a `label` and a `guide` for the AE; weights must add up to 100. `tiers` (required) sets the lowest score for `A`, `B` and `C`, with A > B > C; anything below C is tier D. Optional `minScoreToPursue` is the lowest score that is pursued; it defaults to the B floor and must not be below the C floor. |
| `hooks.json` | The angles a draft can open with, each with an `id`, a `label` and when to `use` it. A `novel-angle` fallback is added automatically. |

A few rules of thumb:

- Keep proof points specific and true. The agents can only be as accurate as `company.md`.
- Write segment `focus` text as instructions to a person: who to find, which triggers count, and
  what belongs in a different segment.
- Change one thing at a time and watch the next brief. The Analyst's notes tell you which hooks and
  segments are working.

For a Docker or Render deploy, the simplest path is to edit the files in `profile/` in your fork:
`deploy/Dockerfile` copies only `profile/` into the image, so a separate folder needs its own `COPY`
line there and `GTM_PROFILE_DIR` pointing at it.

## Commands

| Command | What it does |
| --- | --- |
| `npm run check` | Validates credentials, the profile, the config and the prompts. Makes no network or agent call. |
| `npm run setup:db` | Applies pending database migrations (`--dry-run` lists them, `--print` prints them). |
| `npm run setup:linear` | Creates the board's columns and labels (`--dry-run` lists them, `--teams` lists your teams). |
| `npm run run` | The nightly pipeline (`--reconcile-only` runs only the board pickup, `--endpoint` starts a full run on any day). |
| `npm run approvals` | Reads your approve and hold gestures and, from Phase B, stages the Gmail drafts. |
| `npm run followups` | Drafts the next due follow-up in each active sequence (`--dry-run`, `--limit N`). |
| `npm run requests` | Answers tickets labelled `request`. |
| `npm run calibrate` | Has agents practise Apollo endpoints and proposes a playbook for you to approve. |
| `npm run watchdog` | Raises a Linear alert when a run died without finishing. |
| `npm run webhook` | Optional always-on service that starts a run when a ticket gets the `run-now` label. |
| `npm run dash` | Local dashboard of run metrics and token use, on 127.0.0.1 only. |
| `npm run gmail-smoke` | Creates one test draft to prove the Google connection. |
| `npm run audit-hook-ids` | Reports stored hook ids that no longer match the profile's catalogue. |

## Deploying

[`render.yaml`](render.yaml) deploys everything to Render as a Blueprint: seven cron jobs and the
optional webhook service, all from the image that [`deploy/Dockerfile`](deploy/Dockerfile) builds.
The nightly run fires at 06:00 UTC on weekdays, and approvals and requests run hourly through the
working day. The times suit US Eastern mornings; shift them if your `GTM_TIMEZONE` is elsewhere. The
file's header lists every secret to set.

Each cron job runs under [`deploy/with-heartbeat.sh`](deploy/with-heartbeat.sh). Set `HC_PING_URL` to a
Healthchecks.io (or compatible) ping URL and you are alerted when a job fails or stops running, which
catches the failures the in-app watchdog cannot see, such as a cron that never fires.

## Safety

- **No send path.** The code calls only Gmail's draft and read endpoints, and only Apollo's search and
  enrichment endpoints. `src/safety/never-send.test.ts` scans every source file and script for Gmail
  send calls, Apollo sequence and mailbox endpoints, and mail libraries. It also checks every outbound
  host against an allowlist and every agent's tools against the send guardrail, and runs the Gmail
  module against a fake server to prove its only write is a draft. CI runs it on every push.
- **The Gmail scope is wider than the code.** The engine asks for Gmail's `gmail.modify` scope so it
  can read your sent mail and replies and create drafts. Every Gmail scope that can create drafts can
  also send, so the guarantee that nothing is sent lives in the code, not in the scope. Keep the
  refresh token secret, and revoke the engine's access at myaccount.google.com/permissions when you
  stop using it.
- **Tool guardrail.** Any tool whose name looks like sending, sequencing, purchasing or managing
  mailboxes is denied, even if someone adds it to an allowlist.
- **Credit budgets.** Apollo spend has a per-run and a per-month ceiling. If the month-to-date total
  cannot be read, paid tools are refused rather than left uncapped. Phase A spends nothing.
- **No invented facts.** Drafts may cite only the proof points in `company.md` and facts from the
  prospect's own sources. QA rejects anything else, and the ticket says why. A source URL the Drafter
  found itself, rather than one the SDR supplied, passes only if QA fetched that page in the same
  check and confirmed it; code enforces this. Edits you ask for with a `request` ticket get the same
  profile documents and the same QA check, and an edit QA does not pass is not applied.
- **Your commands only.** Comments the agents post start with a bold agent heading (for example
  `**PM**`), and the engine never reads its own comments as approvals or holds. Set
  `GTM_OPERATOR_LINEAR_USERS` to act only on the comments and labels of the people you list.
- **You stay in the loop.** Every email waits in your drafts folder. Nothing leaves your account
  unless you press Send.

## Development

```bash
npm run typecheck
npm test
npm run build
```

The tests make no network or model calls. CI runs the typecheck, the tests, the build and
`npm run check` on Node 20 and 22, plus a release sweep and a secret scan. `npm run evals` runs the
golden evals against the real model; it costs money and never runs in CI.

To run the same checks without GitHub Actions:

```bash
npm run ci:local
```

It tests the last commit in fresh clones, once on Node 20 and once on Node 22, then runs the sweep and
a gitleaks scan. The first run downloads both Node versions from nodejs.org, checks them against the
published checksums and caches them in `~/.cache/gtm-engine`. It needs `python3` and `gitleaks` (or
Docker). With the repo's hooks enabled (`git config core.hooksPath .githooks`), every `git push`
runs it first and stops the push if a check fails.

[`AGENTS.md`](AGENTS.md) describes the source layout, the nightly run in detail, and the rules every
change must keep. [`db/README.md`](db/README.md) explains the database schema.

## License

MIT. See [LICENSE](LICENSE).
