# The campaign engine

The campaign engine runs the multi-touch follow-up sequence for a lead after the first message goes out. It
decides when the next touch is due, drafts it with a new angle, stages it for the operator, stops the sequence
when the prospect answers, and decides what happens to the lead once the sequence ends with no reply.

This document describes how it works. The code lives in `src/orchestrator/` (`followups.ts`, `disposition.ts`,
`disposition-enact.ts`, `re-engage.ts`, `recycle.ts`, `approvals.ts`, `gesture.ts`) and `src/pipeline/intake.ts`.
Its state is the `campaign_state` table (migrations `0013`–`0016`).

## Nothing is sent

The engine never sends an email or a message, in any rollout phase. Every touch is either a Gmail **draft** in
the operator's mailbox (phase B and C) or text posted on the Linear card (LinkedIn, X, and phase A). The
operator reviews it and sends it by hand. The Gmail integration has no send path, and
`src/safety/never-send.test.ts` fails the build if one appears.

Because the operator sends, the engine never assumes a touch went out. It watches the mailbox and the board for
evidence of each send, and the sequence only moves forward on that evidence.

## Terms

| Term | Meaning |
|---|---|
| Touch | One message in a sequence. Touch 1 is the first message; touches 2 and up are follow-ups. |
| Sequence | The run of touches to one contact, one row in `campaign_state`. |
| Cadence | Days between touches. |
| Disposition | What happens to a lead after the last touch gets no reply: close, timeout or multi-thread. |
| Re-engage | Coming back to a timed-out lead later, only if there is a new reason to. |
| Recycle | Trying a different person at the same account. |

## The lifecycle at a glance

```
Ready for Review ──approve──▶ Approved ──staged as Gmail draft──▶ Staged
                                                                    │ operator sends touch 1
                                                                    ▼
                         ┌──────────────────────────────── In Sequence ◀───────────────┐
                         │                                      │ cadence elapses        │
                         │ reply / positive / meeting           ▼                        │
                         ▼                          follow-up drafted and staged ──operator sends
                      Replied                                   │
                                                                │ last touch sent, cadence elapses, no reply
                                                                ▼
                                                    needs-disposition (PM recommends)
                                                    │            │              │
                                                  close       timeout      multi-thread
                                                    ▼            ▼              ▼
                                                  Held        Timeout     Held + new contact
                                                                 │        at the same account
                                                     re-engage date arrives
                                                                 ▼
                                              AE re-qualifies: new trigger → Ready for Review
                                                               no trigger → closed, Held
```

## 1. Approval and staging

A new lead reaches **Ready for Review** with a dossier and drafts for each channel. The operator approves it by
moving the card to **Approved**, adding the `approved` label, or commenting "approve". The approvals job picks
that up. In phase B and C it creates the email as a Gmail draft (never sent), moves the card to **Staged**,
replaces `approved` with `staged`, and posts the dossier. In phase A nothing is written to Gmail.

When `GTM_EMAIL_STAGING_CAP_ENABLED=true`, staging respects a rolling 7-day cap (`GTM_EMAIL_CAP_7D`) and a daily
cap (`GTM_EMAIL_DRAFTS_PER_DAY_MAX`). A lead over the cap waits for a later run.

## 2. Starting a sequence

A sequence starts when the operator actually sends touch 1, not when it is drafted.

- **Email.** Intake runs at the start of every nightly and weekend-reconcile run and reads the operator's sent
  mail. It matches a sent message to a lead by Gmail thread first (`drafts.gmail_thread_id`) and by recipient
  address second. On a match it creates the `campaign_state` row: touch 1, status `active`, next touch due
  `sent time + cadence`. It copies the lead's own cadence and re-engage window from the contact. The card
  moves to **In Sequence** at Medium priority.
- **LinkedIn and X.** A LinkedIn message leaves no trace in the mailbox, so the operator declares it with the
  `linkedin-sent` label or a "linkedin-sent" comment on the Staged card. The approvals job then starts the
  sequence and moves the card to **In Sequence**. It does this only for a card that has a staged LinkedIn draft,
  and only once: the label stays on the card, but repeating the gesture changes nothing.

The same detection runs for later touches. When the operator sends a staged follow-up, intake sees it in the
first touch's thread and sets the next due date from that send.

## 3. Cadence and touches

Each sequence has a cadence (days between touches) and a maximum number of touches.

| Setting | Default | Allowed range |
|---|---|---|
| Cadence | 6 days (`GTM_CADENCE_DAYS`) | 4–14 days |
| Touches | 3 (`GTM_FOLLOWUP_MAX_TOUCHES`) | 2–4 |

The AE can set both per lead when it qualifies the lead (a touch plan stored on the contact), for example a
shorter cadence for a lead with a time-sensitive trigger. Values outside the range are clamped. Whatever is in
force when the sequence starts is copied onto the sequence row.

## 4. Drafting a follow-up

The follow-ups job (`npm run followups`, the `gtm-followups` cron) runs each weekday at a fixed time (07:00 UTC
in `render.yaml`). It does not wait for the nightly run, which may still be running then.

It selects sequences that are `active`, have a due date that has passed, are below their touch limit, and
whose contact is not marked do-not-contact and has not replied, become positive, booked a meeting or become a
customer. For each one it:

1. **Re-checks the lead.** It re-reads the contact and the sequence just before drafting. If anything is
   uncertain (a reply may have arrived, the contact changed), it holds instead of drafting.
2. **Loads the earlier touches** so the drafter can see what was already said.
3. **Drafts the touch with a new hook.** The drafter must use an angle from the profile's hook catalog that
   this contact has not seen. Hooks already used are recorded on the sequence (`hooks_used`), so no contact gets
   the same angle twice.
4. **Runs QA.** A failing draft goes back to the drafter for up to `GTM_QA_REVISE_ROUNDS` revisions. If it still
   fails, the touch is held.
5. **Saves the draft** as approved; the operator already approved the sequence by sending touch 1.
6. **Stages it.** In phase B and C, an email touch becomes a Gmail draft that replies in the first touch's
   thread ("Re: …"), subject to the email caps. LinkedIn and X touches are posted on the card.
7. **Logs it** in `ab_log` for hook and variant performance.
8. **Moves the clock.**
   - Email in phase B or C: the due date is cleared. The sequence waits until intake sees the operator send
     this touch, then sets the next due date from that send. A touch that is never sent never advances.
   - LinkedIn, X, and all of phase A: the next due date is `now + cadence`, since there is no send to detect.
9. **Flags the card.** The card goes to Urgent priority with the `follow-up-due` label, and the draft plus a
   short reminder from the PM are posted on it. Sorting **In Sequence** by priority keeps cards that owe a send
   at the top.

If a touch cannot be staged (QA failure, cap reached, missing thread or address), the card gets
`follow-up-held` and one comment naming the reason. The clock does not move and the job tries again next run.
The label is cleared once a touch stages or the sequence stops.

The job is safe to re-run. Advancing a touch is a compare-and-swap on the current touch number, and a draft that
already has a Gmail draft id is not staged again.

Two flags help when trying it out: `npm run followups -- --dry-run` prints what it would stage and writes
nothing, and `npm run followups -- --limit 1` stages at most one touch.

## 5. Waiting for the operator's send

A staged follow-up that has not been sent after `GTM_AWAITING_SEND_GRACE_HOURS` (48 by default) gets the
`awaiting-send` label and Urgent priority, because the sequence is stalled until it goes out. Sending it clears
the label. Setting the value to 0 turns the check off.

## 6. Stopping a sequence

| Event | What the engine does |
|---|---|
| The prospect replies in the thread | Status `stopped_reply`; the card moves to **Replied**. Out-of-office and other auto-replies are ignored. |
| The email bounces | Status `stopped_bounce`; the contact's `email_bounced_at` is set; the card gets `bounced` and Urgent priority. |
| The operator adds `hold` (or comments "hold") on an In Sequence or Timeout card | Status `stopped_manual`; the card moves to **Held**; any re-engage date is cleared. |
| The operator marks `positive` / `interested` or `meeting` / `booked` / `demo` | The contact's lifecycle is updated (meeting outranks positive) and no further touches are drafted. |

To honour an opt-out, set `contacts.do_not_contact = true`. The due-query skips the contact from then on. For a
record on the sequence itself, also set its `campaign_state.status` to `stopped_optout`.

## 7. Exhaustion and dispositions

The last touch is not the end. A sequence counts as exhausted once its final touch has been **sent** and a full
cadence has passed with no reply. The nightly run (and the weekend reconcile) checks for this. When it finds one,
it sets the status to `needs_disposition`, adds the `needs-disposition` label with Urgent priority, and the PM
posts three options with a recommendation:

| Option | Gesture | Result |
|---|---|---|
| Close | `disp-close` label, or comment "close" / "cancel" | Status `closed_no_response`; card to **Held** with `sequence-done`. |
| Timeout | `disp-timeout` label, or comment "timeout" / "nurture", optionally with a window such as "timeout 90d" | Status `timeout` with a re-engage date; card to **Timeout**, priority cleared, `timeout` label. |
| Multi-thread | `disp-multithread` label, or comment "multithread" / "recycle" | Status `multithread_spawned`; card to **Held** with `sequence-done`; a different contact at the account is sourced (section 9). |

The PM recommends **Timeout** for A, B and C tier accounts and **Close** for untiered or D tier accounts. It
never recommends multi-thread on its own. The timeout window is, in order: the operator's override, the window
the AE set for the lead, then the tier default (A: 1 month, B: 2 months, C: 3 months).

If the operator does nothing for `GTM_DISPOSITION_GRACE_DAYS` (7 by default), the nightly run (or the weekend
reconcile) applies the recommendation. A card carrying a `disp-*` label the engine has not yet processed is left
alone. Applying a disposition is a compare-and-swap on `needs_disposition`, so the operator's gesture and the
grace can never both apply.

## 8. Timeout and re-engagement

A timed-out lead sits in the **Timeout** column until its re-engage date. Then the nightly run looks at it again:

- If the contact replied or converted in the meantime, it is left alone.
- A contact that has already been re-engaged twice is closed for good (`closed_no_response`).
- If the contact is still inside the suppression window (`GTM_SUPPRESSION_DAYS`, 30 by default), it waits.
- Otherwise the AE re-qualifies the lead and must find a **new, current trigger**. Reusing the old reason is not
  allowed.
  - With a new trigger, the sequence resets to a fresh touch 1 and the card returns to **Ready for Review**. From
    there it follows the normal path: approve, stage, send.
  - Without one, the lead is closed (`closed_no_response`), kept out of sourcing for `GTM_SUPPRESSION_DAYS`, and
    moved to **Held**.
  - A lead the AE did not return a verdict for waits for the next run.

## 9. Recycle (multi-thread)

Recycling tries a different person at an account where the first contact went quiet. It runs in the nightly run
and starts from either:

- the operator's `disp-multithread` gesture, on any tier; or
- automatically, for an A-tier account whose contact was closed with no response
  (`GTM_MULTITHREAD_AUTOFIRE`, on by default).

The SDR looks for a new person at the same company with a fresh trigger, excluding everyone already tried there.
With `GTM_RECYCLE_BENCH_FIRST=true` it first tries a contact already found earlier but not pursued. An account
is recycled at most `GTM_RECYCLE_MAX_CONTACTS` times (3 by default), and at most once per run. The new contact
goes through the normal chain to **Ready for Review** on a new card.

If sourcing fails, the engine falls back safely. A gesture-started recycle becomes a Timeout; an automatic one is
parked and nothing is changed.

## Linear gestures the engine reads

The operator steers everything from the Linear board. A gesture is a label or a comment that starts with the
keyword. The approvals job reads them hourly on weekdays; the newest comment wins over a label.

| Gesture | Where | Effect |
|---|---|---|
| `approved` / "approve", "lgtm", "ship it", or move to Approved | Ready for Review | Approve the lead; stage its drafts. |
| `hold` / "hold", "skip", "decline", "pass" | Any lead card | Stop the lead or its sequence; card to Held. |
| `linkedin-sent` / "linkedin-sent" | Staged | Declare that the first LinkedIn message was sent; starts the sequence. |
| `positive` / "positive", "interested" | Any lead card | Record a positive response; stop follow-ups. |
| `meeting` / "meeting", "booked", "demo" | Any lead card | Record a meeting; stop follow-ups. |
| `disp-close`, `disp-timeout`, `disp-multithread` (or the comments above) | needs-disposition cards | Resolve an exhausted sequence. |
| `request` | Any ticket | Ask the PM an ad-hoc question; it answers and removes the label. |
| `run-now` | Any ticket | Start an on-demand run through the webhook service (`GTM_RUN_NOW_LABEL`). |

`npm run setup:linear` creates every label in this table; the nightly run creates only the labels the engine writes.

## Labels the engine sets

| Label | Meaning |
|---|---|
| `staged` | The approved email is a Gmail draft waiting for the operator. |
| `follow-up-due` | A follow-up is staged and ready to send. |
| `follow-up-held` | A due follow-up could not be staged; the comment says why. It retries next run. |
| `awaiting-send` | A staged touch has not been sent within the grace period. |
| `bounced` | The address bounced; the sequence is stopped. |
| `needs-disposition` | The sequence ended with no reply; choose close, timeout or multi-thread. |
| `timeout` | The lead is parked until its re-engage date. |
| `sequence-done` | The sequence is finished and the lead is closed or recycled. |

`docs/linear-labels.html` lists every label with its color, including the channel and reject-reason labels.

## Board columns used by the engine

**Ready for Review** → **Approved** → **Staged** → **In Sequence** → **Replied**, with **Timeout** for parked
leads and **Held** for leads that are finished or stopped. Set the In Sequence column to sort by priority.

## Which job does what

| Job | Campaign work |
|---|---|
| Nightly run (`gtm-nightly`) | Intake (sends, replies, bounces), awaiting-send check, exhaustion check, disposition grace, re-engagement, recycle. |
| Weekend reconcile (`gtm-reconcile`) | Intake, awaiting-send check, exhaustion check and disposition grace only. |
| Follow-ups (`gtm-followups`) | Drafts and stages due follow-up touches. |
| Approvals (`gtm-approvals`) | Reads gestures: approve, hold, positive, meeting, linkedin-sent, disp-*. Stages approved drafts. |

## Sequence states

| `campaign_state.status` | Meaning |
|---|---|
| `active` | Running. The final touch also stays `active` until exhaustion is detected. |
| `needs_disposition` | Last touch sent, cadence passed, no reply; waiting for a decision. |
| `timeout` | Parked until `re_engage_at`. |
| `closed_no_response` | Closed for good. |
| `multithread_spawned` | Closed; the account moved on to another contact. |
| `stopped_reply`, `stopped_bounce`, `stopped_manual`, `stopped_optout` | Stopped by a reply, a bounce, the operator, or an opt-out. |

The schema also allows `exhausted` and `held`, which the current code does not write.

## Settings

| Variable | Default | Purpose |
|---|---|---|
| `GTM_CADENCE_DAYS` | 6 | Default days between touches. |
| `GTM_FOLLOWUP_MAX_TOUCHES` | 3 | Default touches per sequence. |
| `GTM_QA_REVISE_ROUNDS` | 1 | Revisions a failing follow-up gets before it is held. |
| `GTM_AWAITING_SEND_GRACE_HOURS` | 48 | When an unsent staged touch is flagged; 0 turns it off. |
| `GTM_DISPOSITION_GRACE_DAYS` | 7 | When the PM's recommendation is applied automatically; 0 turns it off. |
| `GTM_MULTITHREAD_AUTOFIRE` | true | Recycle A-tier accounts automatically after a no-response close. |
| `GTM_RECYCLE_MAX_CONTACTS` | 3 | Contacts tried per account before recycling stops. |
| `GTM_RECYCLE_BENCH_FIRST` | false | Try a known, unpursued contact before a new search. |
| `GTM_SUPPRESSION_DAYS` | 30 | How long a contacted person is kept out of new sourcing. |
| `GTM_EMAIL_STAGING_CAP_ENABLED` | false | Enforce the email caps when staging drafts. |
| `GTM_EMAIL_CAP_7D`, `GTM_EMAIL_DRAFTS_PER_DAY_MAX` | 10, 2 | The rolling 7-day and daily email caps. |
| `GTM_ROLLOUT_PHASE` | A | A writes nothing to Gmail; B and C stage Gmail drafts. |
