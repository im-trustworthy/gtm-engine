// searchPeople response-mapping unit test — pins that the FREE People Search linkedin_url is captured
// onto ApolloPerson.linkedinUrl, with the documented fallbacks. resilientFetch is
// mocked so no live Apollo call is made.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./http', () => ({ resilientFetch: vi.fn() }));

import { resilientFetch } from './http';
import { searchPeople } from './apollo';

const fetchMock = resilientFetch as unknown as ReturnType<typeof vi.fn>;
const okJson = (json: unknown) => ({ ok: true, status: 200, json: async () => json }) as unknown as Response;

beforeEach(() => {
  fetchMock.mockReset();
  process.env.APOLLO_API_KEY = 'test-key';
});

describe('searchPeople — linkedin_url is captured FREE onto linkedinUrl', () => {
  it('maps linkedin_url straight through', async () => {
    fetchMock.mockResolvedValue(
      okJson({
        people: [
          { id: 'p1', first_name: 'Sam', last_name_obfuscated: 'R.', title: 'VP', has_email: true, linkedin_url: 'https://linkedin.com/in/sam' },
        ],
      }),
    );
    const people = await searchPeople({ personTitles: ['VP'] });
    expect(people[0]!.linkedinUrl).toBe('https://linkedin.com/in/sam');
  });

  it('falls back to `linkedin`, then undefined when neither is present', async () => {
    fetchMock.mockResolvedValue(
      okJson({
        people: [
          { id: 'p2', first_name: 'Lee', last_name_obfuscated: 'K.', title: 'Dir', has_email: false, linkedin: 'https://linkedin.com/in/lee' },
          { id: 'p3', first_name: 'Ana', last_name_obfuscated: 'M.', title: 'Mgr', has_email: false },
        ],
      }),
    );
    const people = await searchPeople({ personTitles: ['Dir'] });
    expect(people[0]!.linkedinUrl).toBe('https://linkedin.com/in/lee');
    expect(people[1]!.linkedinUrl).toBeUndefined();
  });
});

describe('searchPeople — free People Search retries a transient stall (idempotent mode)', () => {
  it('calls resilientFetch in idempotent mode with the tighter per-attempt timeout', async () => {
    fetchMock.mockResolvedValue(okJson({ people: [] }));
    await searchPeople({ personTitles: ['VP'] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const opts = fetchMock.mock.calls[0]![2] as { mode: string; timeoutMs: number };
    // FREE + idempotent ⇒ resilientFetch retries timeout/5xx (a charging POST would be 'at-most-once'),
    // on a 45s/attempt clock so a stall recovers inside the SDR budget instead of hanging to the hard kill.
    expect(opts.mode).toBe('idempotent');
    expect(opts.timeoutMs).toBe(45_000);
  });
});
