// getIssueAttribution reads an issue's creator, labels and history for label attribution. Linear pages
// history newest first; the reader follows the cursor and reports `complete: false` past its cap.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('./http', () => ({ resilientFetch: fetchMock }));

import { getIssueAttribution, getViewer } from './linear';

const OP = { id: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b', email: 'sam@brightwater.example' };
const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) });
const page = (nodes: unknown[], hasNextPage: boolean, endCursor: string | null = null) =>
  ok({ issue: { creator: OP, labels: { nodes: [{ id: 'lb_req', name: 'request' }] }, history: { nodes, pageInfo: { hasNextPage, endCursor } } } });

beforeEach(() => {
  process.env.LINEAR_API_KEY = 'test-key';
  fetchMock.mockReset();
});

describe('getIssueAttribution', () => {
  it('maps history entries and follows the cursor to the end', async () => {
    fetchMock
      .mockResolvedValueOnce(page([{ createdAt: '2026-01-03T00:00:00Z', actor: OP, addedLabelIds: null, updatedDescription: true, descriptionUpdatedBy: [OP], fromTitle: null, toTitle: null, toState: { name: 'Approved' } }], true, 'c1'))
      .mockResolvedValueOnce(page([{ createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-04T00:00:00Z', actor: null, addedLabelIds: ['lb_req'], updatedDescription: null, descriptionUpdatedBy: null, fromTitle: 'a', toTitle: 'b' }], false));
    const a = await getIssueAttribution('iss_1');
    expect(a.complete).toBe(true);
    expect(a.creator).toEqual(OP);
    expect(a.labels).toEqual([{ id: 'lb_req', name: 'request' }]);
    expect(a.history).toEqual([
      { createdAt: '2026-01-03T00:00:00Z', updatedAt: '2026-01-03T00:00:00Z', actor: OP, addedLabelIds: [], updatedDescription: true, descriptionEditors: [OP], titleChanged: false, toStateName: 'Approved' },
      { createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-04T00:00:00Z', actor: null, addedLabelIds: ['lb_req'], updatedDescription: false, descriptionEditors: [], titleChanged: true, toStateName: null },
    ]);
    const second = JSON.parse(fetchMock.mock.calls[1]![1].body);
    expect(second.variables).toEqual({ id: 'iss_1', after: 'c1' });
    expect(second.query).toMatch(/history\(first: 50, after: \$after\)/);
    expect(second.query).toMatch(/toState \{ name \}/);
  });

  it('stops at the cap and reports the history as incomplete', async () => {
    const node = { createdAt: '2026-01-02T00:00:00Z', actor: OP, addedLabelIds: [], updatedDescription: false };
    fetchMock.mockResolvedValue(page(Array.from({ length: 50 }, () => node), true, 'more'));
    const a = await getIssueAttribution('iss_1', 100);
    expect(a.complete).toBe(false);
    expect(a.history).toHaveLength(100);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws when the issue cannot be read', async () => {
    fetchMock.mockResolvedValue(ok({ issue: null }));
    await expect(getIssueAttribution('missing')).rejects.toThrow(/not found/);
  });
});

describe('getViewer', () => {
  it('returns the API key\'s own user', async () => {
    fetchMock.mockResolvedValue(ok({ viewer: { id: 'engine-id', email: null } }));
    expect(await getViewer()).toEqual({ id: 'engine-id', email: null });
  });
});
