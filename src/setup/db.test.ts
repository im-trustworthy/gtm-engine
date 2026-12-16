import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { listMigrations, pendingMigrations, printableScript } from './db';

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
