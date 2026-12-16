// Apply db/migrations to a Postgres database (normally a Supabase project), in order.
//
//   npm run setup:db                 apply every pending migration (needs DATABASE_URL and psql)
//   npm run setup:db -- --dry-run    list applied and pending migrations, change nothing
//   npm run setup:db -- --print      print all migrations as one script, for the Supabase SQL editor
//
// DATABASE_URL is the Postgres connection string from Supabase (Project Settings → Database →
// Connection string, "URI"). It is a different value from SUPABASE_URL, which the engine uses at run time.
//
// Applied migrations are recorded in gtm_meta.schema_migrations. That schema is not exposed through the
// Supabase API, so the record is invisible to the anon and service keys. Each migration runs in its own
// transaction together with its record row, so a failed migration leaves nothing half-applied.

import 'dotenv/config';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from '../paths';

export const MIGRATIONS_DIR = resolve(REPO_ROOT, 'db/migrations');
const NAME_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;

/** Migration file names in apply order. Throws on a malformed name or a gap in the numbering. */
export function listMigrations(dir = MIGRATIONS_DIR): string[] {
  const names = readdirSync(dir).filter((f) => f.endsWith('.sql'));
  for (const n of names) {
    if (!NAME_RE.test(n)) throw new Error(`Unexpected migration file name: ${n} (want NNNN_lower_snake.sql)`);
  }
  names.sort();
  names.forEach((n, i) => {
    const num = Number(n.slice(0, 4));
    if (num !== i + 1) throw new Error(`Migration numbering has a gap or duplicate at ${n} (expected ${String(i + 1).padStart(4, '0')})`);
  });
  return names;
}

/** Every migration as one script, each preceded by a header comment naming its file. */
export function printableScript(dir = MIGRATIONS_DIR): string {
  return listMigrations(dir)
    .map((n) => `-- ════ ${n} ════\n${readFileSync(resolve(dir, n), 'utf8').trimEnd()}\n`)
    .join('\n');
}

export function pendingMigrations(all: string[], applied: Iterable<string>): string[] {
  const done = new Set(applied);
  return all.filter((n) => !done.has(n));
}

const TRACKING_SQL =
  'create schema if not exists gtm_meta; ' +
  'create table if not exists gtm_meta.schema_migrations (name text primary key, applied_at timestamptz not null default now());';

function psql(url: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync('psql', ['-d', url, '-v', 'ON_ERROR_STOP=1', '-X', '-q', ...args], { encoding: 'utf8' });
  if (r.error) return { ok: false, out: '', err: r.error.message };
  return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function fail(message: string): never {
  process.stderr.write(`setup:db: ${message}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const all = listMigrations();

  if (args.has('--print')) {
    process.stdout.write(printableScript());
    return;
  }

  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    fail(
      'DATABASE_URL is not set.\n' +
        '  Set it to your Supabase Postgres connection string (Project Settings → Database → URI) and rerun,\n' +
        '  or run `npm run setup:db -- --print > schema.sql` and paste schema.sql into the Supabase SQL editor.',
    );
  }
  if (spawnSync('psql', ['--version']).error) {
    fail('psql was not found on PATH. Install the PostgreSQL client, or use `npm run setup:db -- --print`.');
  }

  const setup = psql(url, ['-c', TRACKING_SQL]);
  if (!setup.ok) fail(`could not create the migration record table: ${setup.err.trim()}`);
  const listed = psql(url, ['-At', '-c', 'select name from gtm_meta.schema_migrations']);
  if (!listed.ok) fail(`could not read applied migrations: ${listed.err.trim()}`);
  const applied = listed.out.split('\n').map((s) => s.trim()).filter(Boolean);
  const pending = pendingMigrations(all, applied);

  process.stdout.write(`${applied.length} applied, ${pending.length} pending\n`);
  if (args.has('--dry-run')) {
    for (const n of pending) process.stdout.write(`  pending  ${n}\n`);
    return;
  }

  for (const n of pending) {
    const r = psql(url, ['--single-transaction', '-f', resolve(MIGRATIONS_DIR, n), '-c', `insert into gtm_meta.schema_migrations (name) values ('${n}')`]);
    if (!r.ok) fail(`${n} failed; nothing from it was applied.\n${r.err.trim()}`);
    process.stdout.write(`  applied  ${n}\n`);
  }
  process.stdout.write('Database is up to date.\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
}
