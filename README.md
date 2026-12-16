# GTM Engine

GTM Engine is an outbound sales engine run by a team of Claude agents. Each night it finds prospects
in Apollo, scores them against your rubric, and writes outreach that cites your own proof
points. It checks each draft for invented facts and puts every lead on a Linear board for you to
review. When you approve a lead, its email becomes a draft in your Gmail. You read it, edit it if you
like, and send it yourself.

**GTM Engine never sends anything.** It has no code path that sends an email, enrolls a prospect in a
sequence, or posts a message. A test fails the build if one appears (see [Safety](#safety)).

Who and what to sell to lives in a **profile**: a folder of six files that you write. The repo ships
with a complete example for a fictional company, Brightwater Data, so you can run the whole pipeline
before writing your own.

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

A nightly run:

1. **Intake.** Reads your Gmail for emails you sent and replies you received, so the sequence clock
   starts from your real send, never from when a draft was made. If a ticket labelled `intake` has
   "signal report" in its title, its description goes to the SDRs as leads to check.
2. **Source.** One SDR agent per segment in `profile/sourcing.json` searches Apollo for people who
   match the segment and have a current trigger, such as a funding round, a new leader or a migration.
3. **Filter.** Drops anyone already contacted, suppressed, in flight, or marked do-not-contact.
4. **Qualify.** The AE agent scores each candidate on the rubric in `profile/scoring.json` and assigns
   tier A, B, C or D. Segments can set a minimum company size.
5. **Enrich.** Reveals work emails for A-tier email leads, within the credit budget. In Phase A this
   step only queues reveals for your approval.
6. **Draft.** The Drafter writes LinkedIn and X messages for each lead, plus an email in two variants
   for A-tier leads, in your voice. Each touch is built around one hook from `profile/hooks.json` and
   one proof point from `profile/company.md`.
7. **QA.** The QA agent rejects drafts that state facts not found in the profile or the prospect's
   sources. A failing draft gets one revision; if it still fails, the ticket is held with the reason.
8. **PM review.** The PM agent makes the final call and moves the ticket to **Ready for Review**.
9. **Brief.** By 09:00 your time, a morning brief on the **Daily Brief** column summarises the run,
   what needs your sign-off, and what the Analyst learned from past outcomes.

Follow-ups, approvals, ad-hoc requests and Apollo practice runs are separate commands; see
[Commands](#commands).

### The agents

| Agent | Job | Tools |
| --- | --- | --- |
| SDR | Sources one segment per run | Apollo search, web |
| AE | Scores candidates on the rubric | Apollo, web |
| Drafter | Writes the touches in your voice | Apollo, web |
| QA | Checks every claim against the sources | Apollo, web |
| PM | Final review, routing, operator requests | Apollo, web |
| Analyst | Turns outcomes into strategy for the brief | Apollo, web |
| Calibration | Practises Apollo endpoints and writes a playbook | Apollo, web |

Each agent gets only the tools on its own allowlist, and every Apollo call that costs credits goes
through a per-run and per-month budget.

## What you need

| Service | What it's for | Rough cost |
| --- | --- | --- |
| **Claude** | Runs the agents | API: pay per token. The default model is `claude-opus-4-8` at $5 per million input tokens and $25 per million output tokens; set `GTM_AGENT_MODEL` to change it. Subscription mode uses your Claude plan instead, within its usage limits. |
| **Apollo** | Finds people and companies; reveals emails | People Search spends no credits. Each email reveal costs 1 credit. Paid plans start around $49 per seat per month on annual billing; check Apollo's pricing page for your plan's credits and API access. |
| **Linear** | The review board you work from | The Free plan is enough to try it, but caps a workspace at 250 open issues. The engine opens one ticket per lead plus one brief a day, so regular use needs a paid plan (Basic is about $10 per user per month) or regular archiving. |
| **Supabase** | Postgres for the CRM, run history and learnings | The Free plan works. Free projects pause after a week of low activity; a nightly run keeps it awake. |
| **Google** | Gmail drafts (from Phase B), reading sends and replies; optional Drive and Sheets | Free with any Gmail or Google Workspace account. You create your own OAuth client in Google Cloud. |
| **Render** (optional) | Runs the scheduled jobs in the cloud | Cron jobs bill by the minute with a $1 monthly minimum each; the optional always-on webhook service is billed monthly. You can run everything from your own machine instead. |

How much Claude usage a run takes depends on volume. Each qualified lead costs a Drafter, a QA and a
PM review call, and each segment costs one SDR call and one scoring pass. Start small (set
`GTM_QUALIFIED_PER_SEGMENT=3`), then read the real token use per run with `npm run dash` before you
raise it.

You also need Node.js 20 or later, and `psql` for `npm run setup:db`.

## Quickstart: a Phase A run on the example profile

Phase A is the dry run. The pipeline runs end to end and fills your Linear board, but it creates no
Gmail drafts and spends no Apollo credits.

1. **Install.**

   ```bash
   git clone <this repository> gtm-engine && cd gtm-engine
   npm ci
   cp .env.example .env
   ```

2. **Claude.** Put an `ANTHROPIC_API_KEY` in `.env`. To use a Claude subscription instead, run
   `claude setup-token`, then set `GTM_AUTH_MODE=subscription` and `CLAUDE_CODE_OAUTH_TOKEN`, and
   leave `ANTHROPIC_API_KEY` unset; the engine refuses to start with both. Then check the setup:

   ```bash
   npm run check
   ```

3. **Supabase.** Create a project. Copy its URL and service-role key into `SUPABASE_URL` and
   `SUPABASE_SERVICE_ROLE_KEY`, and its Postgres connection string into `DATABASE_URL`. Then apply
   the schema:

   ```bash
   npm run setup:db
   ```

   `npm run setup:db -- --print` prints the migrations as one script instead, to paste into the
   Supabase SQL editor.

4. **Linear.** Create a team for the engine and a personal API key (in Linear's settings, under API).
   Put the key in `LINEAR_API_KEY`, then run `npm run setup:linear`. The first time, it lists
   your teams; copy the team's id into `GTM_LINEAR_TEAM_ID` and run it again to create the columns
   and labels.

5. **Apollo.** Create an API key in Apollo and put it in `APOLLO_API_KEY`.

6. **Run.**

   ```bash
   npm run run
   ```

   Tickets appear on the board as leads move through the pipeline, and the brief lands in the
   **Daily Brief** column. A full run takes a while; most of the time goes to drafting and QA.

### Moving past Phase A

| Phase | What changes |
| --- | --- |
| **A** (default) | Dry run. No Gmail drafts, no Apollo credits. Reveals are queued for your approval. |
| **B** | Approving a lead creates its email as a Gmail draft. Set `GTM_OPERATOR_NAME` and `GTM_REVIEW_EMAIL` and connect Google first. Credit budgets apply. |
| **C** | Approving a lead with no known email reveals one on demand. `GTM_EAGER_REVEAL=true` reveals emails during the nightly run, within `GTM_EAGER_REVEAL_RUN_BUDGET`. |

No phase sends email. Set the phase with `GTM_ROLLOUT_PHASE`.

To connect Google, create an OAuth client (type: Desktop app) in Google Cloud, enable the Gmail API,
and put the client id and secret in `.env`. Then get a refresh token:

```bash
node --env-file=.env scripts/google-oauth-setup.mjs
```

Put the refresh token it prints into `.env`. `npm run gmail-smoke` then creates one test draft in your
inbox and sends nothing.

## Commands

| Command | What it does |
| --- | --- |
| `npm run check` | Validates credentials, the profile, the config and the prompts. Makes no network or agent call. |
| `npm run setup:db` | Applies pending database migrations (`--dry-run` lists them, `--print` prints them). |
| `npm run setup:linear` | Creates the board's columns and labels (`--dry-run` lists them, `--teams` lists your teams). |
| `npm run run` | The nightly pipeline. |
| `npm run approvals` | Reads your approve and hold gestures and, from Phase B, stages the Gmail drafts. |
| `npm run followups` | Drafts the next due follow-up in each active sequence (`--dry-run`, `--limit N`). |
| `npm run requests` | Answers tickets labelled `request`. |
| `npm run calibrate` | Has agents practise Apollo endpoints and proposes a playbook for you to approve. |
| `npm run watchdog` | Raises a Linear alert when a run died without finishing. |
| `npm run webhook` | Optional always-on service that starts a run when a ticket gets the `run-now` label. |
| `npm run dash` | Local dashboard of run metrics and token use, on 127.0.0.1 only. |
| `npm run gmail-smoke` | Creates one test draft to prove the Google connection. |
| `npm run audit-hook-ids` | Reports stored hook ids that no longer match the profile's catalogue. |

`render.yaml` deploys the scheduled jobs to Render as a Blueprint; its header lists every secret to
set.

## Working the board

Everything you do happens on Linear tickets, with a label or a comment. A comment counts as a command
only when it **starts** with the keyword, so a sentence that mentions "approve" in passing does
nothing. Text after `approve + edits:` is kept as a note.

| You want to | Label | Or comment starting with |
| --- | --- | --- |
| Approve a lead | `approved` | `approve`, `approved`, `lgtm`, `ship it` |
| Hold a lead | `hold` | `hold`, `skip`, `decline`, `pass` |
| Record a positive reply | | `positive`, `interested` |
| Record a meeting | | `meeting`, `booked`, `demo` |
| Say you sent the LinkedIn message | `linkedin-sent` | `linkedin-sent`, `linkedin sent` |
| Close a finished sequence for good | `disp-close` | `close`, `cancel`, `disp-close` |
| Park it and re-qualify later | `disp-timeout` | `timeout`, `nurture`, `disp-timeout 90d` |
| Try another contact at the account | `disp-multithread` | `multi-thread`, `recycle`, `disp-multithread` |
| Adopt a strategy from the brief | | `adopt <id>`, `unadopt <id>` |
| Ask the agents for something | `request` | Write the ask in plain English |
| Give the SDRs leads to check | `intake` | Title the ticket "Signal report" and paste the leads into its description |
| Start a run now (webhook service) | `run-now` | |

The engine adds its own labels to explain where a ticket stands:

| Label | Meaning |
| --- | --- |
| `staged` | Its email is a Gmail draft waiting for you; replaces `approved` |
| `follow-up-due` | A follow-up is staged and your send is owed |
| `awaiting-send` | A touch was staged but no send was seen within the grace period (48 hours by default) |
| `follow-up-held` | A due follow-up could not be staged; the ticket says why and it retries next run |
| `sequence-done` | Every touch was sent and nobody replied |
| `needs-disposition` | The sequence ended with no reply. Choose close, timeout or multi-thread; after 7 days with no choice it is parked as a timeout |
| `timeout` | Parked until its re-engage date |
| `bounced` | An email bounced; the sequence stopped until you fix the address or close the lead |
| `no-draft`, `qa-fail`, `hallucination`, `unsupported-claim`, `stale-trigger`, `pm-hold` | Why a ticket was held |
| `email`, `linkedin`, `x` | Which channels the lead has drafts for |

Ticket columns follow the lead: Sourced, Qualified, Drafting, QA, PM Review, Ready for Review,
Approved, Staged, In Sequence, then Replied, Timeout, Held, Trash, Canceled or Done.

## Writing your own profile

Copy `profile/` to a new folder, point `GTM_PROFILE_DIR` at it, and replace the example content. Run
`npm run check` after each change; it names any file that fails to load or validate.

| File | What goes in it |
| --- | --- |
| `company.md` | Front matter with `name` and `website`, then what you sell, who buys it, and your proof bank: customer results, numbers and case studies. **This is the only place agents may take facts about you from.** A claim that is not here cannot appear in a draft, and QA rejects drafts that try. |
| `audiences.md` | One section per buyer type: their pains, the language they use, what they care about. A figure in one audience's section may be cited only to that audience. |
| `voice.md` | How your outreach should sound: tone, length, words to avoid, sample openings. Style only; facts belong in `company.md`. |
| `sourcing.json` | Shared Apollo filters (titles, seniorities, locations, company sizes, domains to exclude) and the segments. Each segment has a `key`, a `label`, a `focus` brief for its SDR, `industries`, a `targetCount`, and optionally a `sizeFloor` that deprioritises smaller companies. |
| `scoring.json` | The rubric: each dimension has a `weight`, a `label` and a `guide` for the AE. Weights must add up to 100. |
| `hooks.json` | The angles a draft can open with, each with an `id`, a `label` and when to `use` it. A `novel-angle` fallback is added automatically. |

A few rules of thumb:

- Keep proof points specific and true. The agents can only be as accurate as `company.md`.
- Write segment `focus` text as instructions to a person: who to find, which triggers count, and
  what belongs in a different segment.
- Change one thing at a time and watch the next brief. The Analyst's notes tell you which hooks and
  segments are working.

## Safety

- **No send path.** The code calls only Gmail's draft and read endpoints, and only Apollo's search and
  enrichment endpoints. `src/safety/never-send.test.ts` scans every source file and script for Gmail
  send calls, Apollo sequence and mailbox endpoints, and mail libraries. It also checks every outbound
  host against an allowlist and every agent's tools against the send guardrail, and runs the Gmail
  module against a fake server to prove its only write is a draft. CI runs it on every push.
- **The Gmail scope is wider than the code.** The engine asks for Gmail's `gmail.modify` scope so it
  can read your sent mail and replies and create drafts. Every Gmail scope that can create drafts can
  also send, so the guarantee that nothing is sent lives in the code, not in the scope. Keep the refresh token secret, and revoke the engine's access at
  myaccount.google.com/permissions when you stop using it.
- **Tool guardrail.** Any tool whose name looks like sending, sequencing, purchasing or managing
  mailboxes is denied, even if someone adds it to an allowlist.
- **Credit budgets.** Apollo spend has a per-run and a per-month ceiling. If the month-to-date total
  cannot be read, paid tools are refused rather than left uncapped. Phase A spends nothing.
- **No invented facts.** Drafts may cite only the proof points in `company.md` and facts from the
  prospect's own sources. QA rejects anything else, and the ticket says why.
- **Your commands only.** Comments the agents post start with a bold agent heading (for example
  `**PM**`), and the engine never reads its own comments as approvals or holds.
- **You stay in the loop.** Every email waits in your drafts folder. Nothing leaves your account
  unless you press Send.

## Development

```bash
npm run typecheck
npm test
npm run build
```

`AGENTS.md` describes the source layout, the nightly run in detail, and the rules every change must
keep. `docs/campaign-engine.md` covers follow-up sequences and dispositions, and
`docs/linear-labels.html` is a printable label reference.

## License

MIT. See [LICENSE](LICENSE).
