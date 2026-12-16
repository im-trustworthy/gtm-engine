# Database schema and migrations

GTM Engine keeps its operational state in Postgres on Supabase: runs, accounts, contacts, drafts,
suppression, the A/B log, the email-cap counter, learnings, campaign (follow-up) state and the Apollo
credit ledger. The backend connects with `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`.

## Migrations

`migrations/` holds forward-only SQL files, numbered `0001` to `0026`. Apply them **in filename order**
to an empty project, **once each**. They are not all safe to re-run: for example, `0022` recreates two
functions from `0008` with a different return type, so applying `0008` again afterwards fails.
`npm run setup:db` records each file it applies in `gtm_meta.schema_migrations` and skips it next time.

| Files | What they set up |
|---|---|
| `0001`–`0002` | The core tables (`run_state`, `accounts`, `contacts`, `dedupe`, `ab_log`, `sent_emails`, `learnings`), extensions, indexes, and Row Level Security |
| `0003`–`0012` | Linear ticket identity, per-run memory, the `drafts` table, account identity dedupe, the Apollo credit ledger and playbook, outcome-rate functions, Gmail draft and thread ids, the "sendable only if approved" check, and the contact lifecycle funnel |
| `0013`–`0016` | The follow-up engine: `campaign_state`, the touch number, per-lead cadence, and exhaustion / re-engagement state |
| `0017`–`0026` | Run metrics, RLS and function hardening, the atomic learnings append, bounce and opt-out stop states, the sent-based hook rates, `draft_edits`, and moving `pg_trgm` into the `extensions` schema |

`0024` is intentionally a no-op; see the comment in the file. Never edit a migration that has already
been applied to a database you care about; add a new numbered file instead.

## Applying them to a new Supabase project

Create a project, then use whichever of these you prefer.

**`npm run setup:db`** (needs `psql` on your PATH). Put the project's Postgres connection string in `.env`
as `DATABASE_URL` (Project Settings → Database; the session pooler string works from networks without
IPv6), then:

```sh
npm run setup:db -- --dry-run   # list applied and pending migrations
npm run setup:db                # apply the pending ones, in order
```

It records applied migrations in `gtm_meta.schema_migrations`, so running it again applies only new files.
`npm run setup:db -- --print` prints every migration as one script instead. The script also creates
`gtm_meta.schema_migrations` and records each migration in it, so a later `npm run setup:db` skips them.

**SQL editor.** Open the project's SQL editor and paste the output of `npm run setup:db -- --print`,
then run it once. You can also run each file in order by hand.

Running the files by hand (in the SQL editor, or with the `psql` loop or the Supabase CLI below) does
not record them in `gtm_meta.schema_migrations`, so a later `npm run setup:db` would try to apply them
again and fail. If you start that way, keep applying new migrations the same way.

**psql.** Use the same connection string directly:

```sh
export DATABASE_URL='postgresql://postgres.<project-ref>:<password>@<pooler-host>:5432/postgres'
for f in db/migrations/*.sql; do
  echo "applying $f"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f" || break
done
```

**Supabase CLI.** The CLI expects migrations in `supabase/migrations/` with a timestamp prefix. Copy the
files there with names that keep the same order, link the project and push:

```sh
supabase init        # once, if the repo has no supabase/ folder
supabase link --project-ref <project-ref>
mkdir -p supabase/migrations
i=0
for f in db/migrations/*.sql; do
  i=$((i + 1))
  cp "$f" "supabase/migrations/$(printf '20000101%06d' "$i")_$(basename "$f" .sql | cut -d_ -f2-).sql"
done
supabase db push
```

After applying, check the result:

- The Table Editor lists `run_state`, `accounts`, `contacts`, `dedupe`, `ab_log`, `sent_emails`,
  `learnings`, `run_memory`, `drafts`, `apollo_credit_ledger`, `apollo_playbook`, `campaign_state`,
  `run_metrics` and `draft_edits`.
- *Advisors → Security* reports no `rls_disabled_in_public` errors.

`0026` moves `pg_trgm` into the `extensions` schema, which every Supabase project has. On plain Postgres,
run `create schema if not exists extensions;` first.

## Access model

Row Level Security is enabled on every table with no policies. The backend uses the service-role key,
which bypasses RLS, so the anon and authenticated keys can read nothing. If you ever add a client-side
access path, add explicit policies for it.

The service-role key can read and write everything, including prospect data. Keep it in your secret
store, never in the repo.

## Backups

The Supabase free plan has no managed backups or point-in-time recovery. If you run on it, schedule your
own `pg_dump`, for example:

```sh
pg_dump "$DATABASE_URL" --schema=public --format=custom --file="gtm-$(date +%F).dump"
pg_restore --list "gtm-$(date +%F).dump" > /dev/null   # integrity check
```

The dump holds prospect data: encrypt it before storing it anywhere shared. To restore a single table
after a bad data change:

```sh
pg_restore -d "$TARGET_DATABASE_URL" --data-only --table=drafts gtm-<date>.dump
```

A restored database has the schema as of the dump. If newer migrations exist, apply them in order before
pointing the engine at it.

## The two queries the indexes are built for

- **Email cap:** `count(*) from sent_emails where sent_at >= now() - interval '7 days' and status in ('staged','sent')`
- **Live suppression:** `select … from dedupe where dedupe_key = $1 and (expires_at is null or expires_at > now())`

`now()` is applied at query time, never inside an index predicate (it is not immutable).
