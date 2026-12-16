// apollo_people_search tool handler — a thrown searchPeople (e.g. an Apollo timeout that survived the
// HTTP retry) must come back as a RECOVERABLE tool result, not escape the handler and stall the agent
// loop. This is the in-tool half of keeping an SDR run alive through Apollo errors (the salvage in
// run-agent is the other half).
// We drive the REAL searchPeople and mock only the HTTP layer, so the handler↔searchPeople wiring is real.

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// SDK tool() is mocked to a plain object so `.handler` is our RAW callback (the real tool() wraps it).
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  tool: (name: string, description: string, inputSchema: unknown, handler: unknown) => ({ name, description, inputSchema, handler }),
}));
// Mock the HTTP layer so searchPeople's fetch is controllable (no live Apollo call).
vi.mock('../integrations/http', () => ({ resilientFetch: vi.fn() }));

import { apolloPeopleSearchTool } from './tools';
import { resilientFetch } from '../integrations/http';

const fetchMock = resilientFetch as unknown as Mock;
const handler = (apolloPeopleSearchTool as unknown as { handler: (a: unknown, extra?: unknown) => Promise<any> }).handler;
const textOf = (res: any): string => res.content[0].text as string;
const okJson = (json: unknown) => ({ ok: true, status: 200, json: async () => json }) as unknown as Response;

beforeEach(() => {
  fetchMock.mockReset();
  process.env.APOLLO_API_KEY = 'test-key';
});

describe('apollo_people_search handler', () => {
  it('returns a recoverable error result (does NOT throw) when the Apollo call fails', async () => {
    fetchMock.mockRejectedValue(new Error('The operation was aborted (timeout)'));
    const res = await handler({ person_titles: ['VP Marketing'] }); // must resolve, not reject
    const text = textOf(res);
    expect(text).toMatch(/failed/i);
    expect(text).toMatch(/recoverable/i);
    expect(text).toMatch(/submit_result/); // tells the agent it can still submit what it has
  });

  it('refuses an all-empty query before calling Apollo', async () => {
    const res = await handler({});
    expect(textOf(res)).toMatch(/Refused/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the people payload on success', async () => {
    fetchMock.mockResolvedValue(okJson({ people: [{ id: 'p1', first_name: 'Jordan', last_name_obfuscated: 'M.', title: 'VP', has_email: true }] }));
    const res = await handler({ person_titles: ['VP'] });
    const parsed = JSON.parse(textOf(res));
    expect(parsed.count).toBe(1);
    expect(parsed.people[0].id).toBe('p1');
  });
});
