import { describe, it, expect, vi } from 'vitest';

// guardrails/index.ts imports findSuppression from the supabase integration; mock it so the unit test
// never touches a live client.
vi.mock('../integrations/supabase', () => ({ findSuppression: vi.fn() }));
vi.mock('../agents/auth', () => ({ initAuth: vi.fn() }));

import { assertAgentAuth, NO_AUTONOMOUS_SEND, isForbiddenTool, FORBIDDEN_TOOL_PATTERN, decideTool, isSuppressed, isSsrfBlockedUrl, canStartRun } from './index';
import { findSuppression } from '../integrations/supabase';
import { initAuth } from '../agents/auth';

const mockFindSuppression = findSuppression as unknown as ReturnType<typeof vi.fn>;
const mockInitAuth = initAuth as unknown as ReturnType<typeof vi.fn>;

describe('assertAgentAuth', () => {
  it('returns the auth mode the startup check resolved', () => {
    mockInitAuth.mockReturnValueOnce({ mode: 'api' });
    expect(assertAgentAuth()).toBe('api');
    mockInitAuth.mockReturnValueOnce({ mode: 'subscription' });
    expect(assertAgentAuth()).toBe('subscription');
  });

  it('propagates a refusal so the entrypoint stops before any agent runs', () => {
    mockInitAuth.mockImplementationOnce(() => {
      throw new Error('ANTHROPIC_API_KEY is not set, but GTM_AUTH_MODE is "api".');
    });
    expect(() => assertAgentAuth()).toThrow(/ANTHROPIC_API_KEY is not set/);
  });
});

describe('no-send guardrail', () => {
  it.each([
    'mcp__gtm_pipeline__apollo_emailer_campaigns_add_contact_ids',
    'apollo_sequences_create',
    'apollo_emailer_campaigns_approve',
    'gmail_send_message',
    'mailbox_create',
    'domain_buy',
    'purchase_credits',
  ])('DENIES send-path tool: %s', (name) => {
    expect(isForbiddenTool(name)).toBe(true);
  });

  it.each([
    'mcp__gtm_pipeline__apollo_people_search',
    'mcp__gtm_pipeline__submit_result',
    'WebSearch',
    'WebFetch',
    'apollo_organizations_enrich',
    'apollo_people_match',
    'create_draft', // a Gmail DRAFT is allowed — drafting is not sending
    'gmail_search_threads', // read-only inbox search — NOT a send; "mailbox" deliberately avoided
    'drive_read_link', // read-only Drive read
  ])('ALLOWS non-send tool: %s', (name) => {
    expect(isForbiddenTool(name)).toBe(false);
  });

  it('is case-insensitive', () => {
    expect(isForbiddenTool('APOLLO_SEND')).toBe(true);
    expect(FORBIDDEN_TOOL_PATTERN.test('SEQUENCE_ENROLL')).toBe(true);
  });
});

describe('decideTool — the canUseTool enforcement boundary (no-send + least-privilege)', () => {
  const SUBMIT = 'mcp__gtm_pipeline__submit_result';
  const allow = new Set([SUBMIT, 'WebSearch', 'mcp__gtm_pipeline__apollo_people_search']);
  const empty = new Set<string>();

  it('forbidden wins over the allowlist: a send tool is denied even when explicitly allowed', () => {
    const allowWithSend = new Set([...allow, 'apollo_emailer_campaigns_add_contact_ids']);
    const d = decideTool('apollo_emailer_campaigns_add_contact_ids', allowWithSend, empty);
    expect(d.behavior).toBe('deny');
    if (d.behavior === 'deny') expect(d.message).toMatch(/Guardrail blocked/);
  });

  it('denies a name in the deny set', () => {
    expect(decideTool('WebSearch', allow, new Set(['WebSearch'])).behavior).toBe('deny');
  });

  it('allows an allowlisted, non-forbidden tool', () => {
    expect(decideTool('WebSearch', allow, empty)).toEqual({ behavior: 'allow' });
  });

  it('allows submit_result when allowlisted', () => {
    expect(decideTool(SUBMIT, allow, empty)).toEqual({ behavior: 'allow' });
  });

  it('default-denies a tool in neither allow nor deny (least privilege)', () => {
    const d = decideTool('Bash', allow, empty);
    expect(d.behavior).toBe('deny');
    if (d.behavior === 'deny') expect(d.message).toMatch(/Least-privilege: tool not in allowlist/);
  });

  it('denies a send tool via the regex layer even with an empty deny set', () => {
    expect(decideTool('gmail_send_message', allow, empty).behavior).toBe('deny');
  });
});

describe('NO_AUTONOMOUS_SEND', () => {
  it('is a true literal marker', () => {
    expect(NO_AUTONOMOUS_SEND).toBe(true);
  });
});

describe('isSuppressed (suppression guardrail)', () => {
  it('is true when the dedupe table has hits', async () => {
    mockFindSuppression.mockResolvedValue([{ id: 1 }]);
    expect(await isSuppressed('northwind labs|jordan m.')).toBe(true);
  });
  it('is false when there are no hits', async () => {
    mockFindSuppression.mockResolvedValue([]);
    expect(await isSuppressed('northwind labs|jordan m.')).toBe(false);
  });
});

describe('isSsrfBlockedUrl — WebFetch SSRF denylist', () => {
  it.each([
    'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://localhost:4317/api/metrics',
    'http://127.0.0.1/',
    'https://127.0.0.1/',
    'http://10.0.0.5/',
    'http://192.168.1.1/admin',
    'http://172.16.0.9/',
    'http://172.31.255.255/',
    'http://100.64.0.1/', // CGNAT
    'http://[::1]/',
    'http://[fd00::1]/', // IPv6 ULA
    'http://[fe80::1]/', // IPv6 link-local
    'http://0.0.0.0/',
    'http://db.internal/',
    'http://printer.local/',
    'file:///etc/passwd',
    'gopher://169.254.169.254/',
    'not-a-url',
    '',
  ])('BLOCKS internal/metadata/odd target: %s', (url) => {
    expect(isSsrfBlockedUrl(url)).toBe(true);
  });

  it('blocks a non-string url (missing argument fails closed)', () => {
    expect(isSsrfBlockedUrl(undefined)).toBe(true);
    expect(isSsrfBlockedUrl(null)).toBe(true);
    expect(isSsrfBlockedUrl(42)).toBe(true);
  });

  it.each([
    'https://www.apollo.io/',
    'https://api.apollo.io/v1/x',
    'https://northwind.example/news/funding',
    'http://example.com/page',
    'https://sub.example.co.uk/path?q=1',
    'http://172.32.0.1/', // 172.32 is OUTSIDE the private 172.16-31 range → public
    'http://8.8.8.8/',
    'https://fdic.gov/', // names that merely START with fc/fd/fe80 are ordinary domains
    'https://www.fcbarcelona.com/',
    'https://[2606:4700:4700::1111]/', // a public IPv6 address
  ])('ALLOWS a legitimate external url: %s', (url) => {
    expect(isSsrfBlockedUrl(url)).toBe(false);
  });

  it.each([
    'http://[::ffff:169.254.169.254]/', // IPv4-mapped IPv6
    'http://[::ffff:127.0.0.1]:3000/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::a9fe:a9fe]/', // IPv4-compatible IPv6
    'http://[64:ff9b::a9fe:a9fe]/', // NAT64
    'http://[2002:a9fe:a9fe::1]/', // 6to4 wrapping 169.254.169.254
    'http://[fe90::1]/', // link-local beyond fe80::
    'http://[fec0::1]/', // site-local
    'http://localhost./', // trailing dot
    'http://foo.localhost/',
    'http://metadata.google.internal./',
    'http://169.254.169.254.nip.io/', // wildcard DNS to an embedded IP
    'http://198.18.0.1/', // benchmarking
    'http://224.0.0.1/', // multicast
    'http://255.255.255.255/',
    'http://2130706433/', // decimal 127.0.0.1
    'http://0x7f.1/', // hex short form
    'http://user:pw@example.com/', // credentials in the url
  ])('BLOCKS an encoded or less common private target: %s', (url) => {
    expect(isSsrfBlockedUrl(url)).toBe(true);
  });
});

describe('canStartRun — webhook trigger cooldown', () => {
  it('blocks while a run is in flight, regardless of cooldown', () => {
    expect(canStartRun(1_000_000, true, 0, 600_000)).toBe(false);
  });
  it('blocks a re-trigger within the cooldown of the last start', () => {
    expect(canStartRun(1_000_000, false, 1_000_000 - 60_000, 600_000)).toBe(false); // 60s after a start, 10m cooldown
  });
  it('allows once the cooldown has elapsed', () => {
    expect(canStartRun(1_000_000, false, 1_000_000 - 600_000, 600_000)).toBe(true);
  });
  it('allows the very first run (lastStartAt 0)', () => {
    expect(canStartRun(1_000_000, false, 0, 600_000)).toBe(true);
  });
  it('cooldown 0 disables the gate (only single-flight remains)', () => {
    expect(canStartRun(1_000_000, false, 1_000_000, 0)).toBe(true);
  });
});
