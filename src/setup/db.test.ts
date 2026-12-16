import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { listMigrations, pendingMigrations, printableScript, splitPassword } from './db';

describe('the shipped migrations', () => {
  it('are numbered 0001 upward with no gaps', () => {
    const names = listMigrations();
    expect(names.length).toBeGreaterThan(0);
    expect(names[0]).toMatch(/^0001_/);
    expect(names.at(-1)!.slice(0, 4)).toBe(String(names.length).padStart(4, '0'));
  });

  it('print as one script, in order, each under its own header', () => {
    const script = printableScript();
    const headers = [...script.matchAll(/^-- ════ (\S+) ════$/gm)].map((m) => m[1]);
    expect(headers).toEqual(listMigrations());
  });

  it('create the tracking table and record each migration, so setup:db later skips them', () => {
    const script = printableScript();
    const create = script.indexOf('create table if not exists gtm_meta.schema_migrations');
    expect(create).toBeGreaterThanOrEqual(0);
    for (const name of listMigrations()) {
      const header = script.indexOf(`-- ════ ${name} ════`);
      const record = script.indexOf(`values ('${name}') on conflict (name) do nothing;`);
      expect(create).toBeLessThan(header);
      expect(header, name).toBeLessThan(record);
    }
  });
});

describe('listMigrations', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'gtm-mig-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('sorts by number and ignores non-SQL files', () => {
    writeFileSync(join(dir, '0002_b.sql'), '');
    writeFileSync(join(dir, '0001_a.sql'), '');
    writeFileSync(join(dir, 'README.md'), '');
    expect(listMigrations(dir)).toEqual(['0001_a.sql', '0002_b.sql']);
  });

  it('rejects a gap in the numbering', () => {
    writeFileSync(join(dir, '0001_a.sql'), '');
    writeFileSync(join(dir, '0003_c.sql'), '');
    expect(() => listMigrations(dir)).toThrow(/gap or duplicate at 0003_c\.sql/);
  });

  it('rejects a malformed name', () => {
    writeFileSync(join(dir, '1_init.sql'), '');
    expect(() => listMigrations(dir)).toThrow(/Unexpected migration file name/);
  });
});

describe('pendingMigrations', () => {
  it('keeps order and skips what is already applied', () => {
    expect(pendingMigrations(['0001_a.sql', '0002_b.sql', '0003_c.sql'], ['0002_b.sql'])).toEqual(['0001_a.sql', '0003_c.sql']);
  });
});

describe('splitPassword', () => {
  it('moves the password out of the connection string', () => {
    const r = splitPassword('postgresql://app:s3cr%40t@db.example:5432/postgres?sslmode=require');
    expect(r.password).toBe('s3cr@t');
    expect(r.url).toBe('postgresql://app@db.example:5432/postgres?sslmode=require');
  });

  it('leaves a string without a password, or one it cannot parse, as it is', () => {
    expect(splitPassword('postgresql://app@db.example/postgres')).toEqual({ url: 'postgresql://app@db.example/postgres', password: null });
    expect(splitPassword('host=db.example dbname=postgres')).toEqual({ url: 'host=db.example dbname=postgres', password: null });
  });
});
