// Pins account-identity.ts against the documented cases in db/migrations/0005's gtm_account_identity SQL
// function — the pipeline's in-memory grouping must agree with the DB's generated column, or "the same
// company" could mean two different things depending on which side of the fence you ask.

import { describe, it, expect } from 'vitest';
import { normalizeDomainIdentity, normalizeNameIdentity, accountIdentity } from './account-identity';

describe('normalizeDomainIdentity', () => {
  it('lowercases + trims', () => {
    expect(normalizeDomainIdentity('  Example.COM  ')).toBe('example.com');
  });
  it('strips a leading scheme://', () => {
    expect(normalizeDomainIdentity('https://example.com')).toBe('example.com');
    expect(normalizeDomainIdentity('http://example.com')).toBe('example.com');
  });
  it('strips trailing /path?query', () => {
    expect(normalizeDomainIdentity('example.com/careers?utm=x')).toBe('example.com');
  });
  it('strips a leading www.', () => {
    expect(normalizeDomainIdentity('www.example.com')).toBe('example.com');
  });
  it('strips a leading *.', () => {
    expect(normalizeDomainIdentity('*.example.com')).toBe('example.com');
  });
  it('strips a repeated leading www./*. run', () => {
    expect(normalizeDomainIdentity('www.www.example.com')).toBe('example.com');
  });
  it('combines scheme + www + path in one pass', () => {
    expect(normalizeDomainIdentity('https://www.Example.com/path?x=1')).toBe('example.com');
  });
  it('blank/undefined/null → null', () => {
    expect(normalizeDomainIdentity('')).toBeNull();
    expect(normalizeDomainIdentity('   ')).toBeNull();
    expect(normalizeDomainIdentity(undefined)).toBeNull();
    expect(normalizeDomainIdentity(null)).toBeNull();
  });
});

describe('normalizeNameIdentity', () => {
  it('lowercases + trims + collapses internal whitespace', () => {
    expect(normalizeNameIdentity('  Northwind   Labs  Inc  ')).toBe('northwind labs inc');
  });
  it('blank/undefined/null → null', () => {
    expect(normalizeNameIdentity('')).toBeNull();
    expect(normalizeNameIdentity('   ')).toBeNull();
    expect(normalizeNameIdentity(undefined)).toBeNull();
    expect(normalizeNameIdentity(null)).toBeNull();
  });
});

describe('accountIdentity — domain → name → fallback precedence', () => {
  it('domain wins when present, even with a company name also present', () => {
    expect(accountIdentity('https://www.Northwind.example', 'Northwind Labs', 'ref1')).toBe('northwind.example');
  });
  it('falls back to normalized company name when domain is blank', () => {
    expect(accountIdentity(undefined, '  Northwind  Labs  ', 'ref1')).toBe('northwind labs');
    expect(accountIdentity('', 'Northwind Labs', 'ref1')).toBe('northwind labs');
  });
  it('falls back to id:<fallbackId> when BOTH domain and name are blank (never collapses distinct accounts)', () => {
    expect(accountIdentity(undefined, undefined, 'ref1')).toBe('id:ref1');
    expect(accountIdentity('', '', 'ref2')).toBe('id:ref2');
    expect(accountIdentity(undefined, undefined, 'ref1')).not.toBe(accountIdentity(undefined, undefined, 'ref2'));
  });
  it('two different local refs for the SAME domain fold into ONE identity (the two-SDR-segment case)', () => {
    expect(accountIdentity('northwind.example', 'Northwind (b2b_software segment)', 'b2b_software:northwind')).toBe(
      accountIdentity('northwind.example', 'Northwind Labs Inc', 'fintech:northwind'),
    );
  });
  it('two different local refs for the SAME name (no domain) fold into ONE identity', () => {
    expect(accountIdentity(undefined, 'Northwind Labs', 'b2b_software:northwind')).toBe(accountIdentity(undefined, ' northwind   labs ', 'fintech:northwind'));
  });
});
