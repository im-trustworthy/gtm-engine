// One run-now label starts one run: the webhook latches the ticket when its run starts and takes the label
// off, so an unrelated edit to the still-labelled ticket does not start another run.

import { describe, it, expect, vi } from 'vitest';

vi.mock('../integrations/linear', () => ({ getIssueLabelIds: vi.fn(), setIssueLabels: vi.fn() }));

import { RunNowLatch, clearRunNowLabel, decideRunNow, runNowAttribution, runNowMatch } from './run-now';

const LABEL_ID = '0b9e7c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const issue = (o: { id?: string; labels?: string[]; labelIds?: string[]; type?: string } = {}) => ({
  type: o.type ?? 'Issue',
  data: { id: o.id ?? 'iss_1', labels: (o.labels ?? []).map((name) => ({ name })), labelIds: o.labelIds ?? [] },
});

describe('runNowMatch', () => {
  it('matches a hydrated label name, case-insensitively, and reads the issue id', () => {
    expect(runNowMatch(issue({ labels: ['Run-Now', 'intake'] }), 'run-now', '')).toMatchObject({ matched: true, issueId: 'iss_1' });
  });
  it('matches an id-only payload only when the label id is configured', () => {
    expect(runNowMatch(issue({ labelIds: [LABEL_ID] }), 'run-now', LABEL_ID).matched).toBe(true);
    expect(runNowMatch(issue({ labelIds: [LABEL_ID] }), 'run-now', '').matched).toBe(false);
  });
  it('never matches a non-Issue event', () => {
    expect(runNowMatch(issue({ type: 'Comment', labels: ['run-now'] }), 'run-now', '').matched).toBe(false);
  });
});

describe('decideRunNow — one label, one run', () => {
  const labelled = runNowMatch(issue({ labels: ['run-now'] }), 'run-now', '');
  const unlabelled = runNowMatch(issue({ labels: ['intake'] }), 'run-now', '');

  it('starts on the first create or update that carries the label', () => {
    const latch = new RunNowLatch();
    expect(decideRunNow(labelled, 'update', latch)).toBe('start');
    expect(decideRunNow(labelled, 'create', latch)).toBe('start');
    expect(decideRunNow(labelled, 'remove', latch)).toBe('ignore');
  });

  it('an unrelated edit after the run started does not start another', () => {
    const latch = new RunNowLatch();
    expect(decideRunNow(labelled, 'update', latch)).toBe('start');
    latch.hold('iss_1');
    expect(decideRunNow(labelled, 'update', latch)).toBe('already-started');
  });

  it('removing the label releases the latch, and adding it again starts a new run', () => {
    const latch = new RunNowLatch();
    latch.hold('iss_1');
    expect(decideRunNow(unlabelled, 'update', latch)).toBe('ignore');
    expect(latch.has('iss_1')).toBe(false);
    expect(decideRunNow(labelled, 'update', latch)).toBe('start');
  });

  it('a latch on one ticket does not block another', () => {
    const latch = new RunNowLatch();
    latch.hold('iss_1');
    expect(decideRunNow(runNowMatch(issue({ id: 'iss_2', labels: ['run-now'] }), 'run-now', ''), 'update', latch)).toBe('start');
  });

  it('stays bounded, dropping the oldest ticket first', () => {
    const latch = new RunNowLatch(2);
    latch.hold('a');
    latch.hold('b');
    latch.hold('c');
    expect([latch.has('a'), latch.has('b'), latch.has('c')]).toEqual([false, true, true]);
  });
});

describe('clearRunNowLabel', () => {
  const api = (labels: Array<{ id: string; name: string }>) => ({
    getIssueLabelIds: vi.fn().mockResolvedValue(labels),
    setIssueLabels: vi.fn().mockResolvedValue(undefined),
  });

  it('removes the label by name and keeps the rest', async () => {
    const a = api([{ id: 'l1', name: 'Run-Now' }, { id: 'l2', name: 'intake' }]);
    expect(await clearRunNowLabel('iss_1', 'run-now', '', a)).toBe('removed');
    expect(a.setIssueLabels).toHaveBeenCalledWith('iss_1', ['l2']);
  });

  it('removes the label by its configured id', async () => {
    const a = api([{ id: LABEL_ID, name: 'trigger' }, { id: 'l2', name: 'intake' }]);
    expect(await clearRunNowLabel('iss_1', 'run-now', LABEL_ID, a)).toBe('removed');
    expect(a.setIssueLabels).toHaveBeenCalledWith('iss_1', ['l2']);
  });

  it('writes nothing when the label is already gone', async () => {
    const a = api([{ id: 'l2', name: 'intake' }]);
    expect(await clearRunNowLabel('iss_1', 'run-now', '', a)).toBe('absent');
    expect(a.setIssueLabels).not.toHaveBeenCalled();
  });

  it('passes a Linear error to the caller', async () => {
    const a = { getIssueLabelIds: vi.fn().mockRejectedValue(new Error('linear 500')), setIssueLabels: vi.fn() };
    await expect(clearRunNowLabel('iss_1', 'run-now', '', a)).rejects.toThrow('linear 500');
  });
});

describe('runNowAttribution', () => {
  const OP = { id: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b', email: null };
  const STRANGER = { id: 'not-listed', email: 'robin@elsewhere.example' };
  const OPS = [OP.id];
  const LABEL = { id: 'lb_run', name: 'run-now' };
  const hist = (creator: typeof OP | typeof STRANGER, adds: Array<typeof OP | typeof STRANGER>) => ({
    getIssueAttribution: async () => ({
      creator, labels: [LABEL], complete: true,
      history: adds.map((actor) => ({ createdAt: '2026-01-02T00:00:00Z', actor, addedLabelIds: [LABEL.id], updatedDescription: false, descriptionEditors: [], titleChanged: false })),
    }),
  });

  it('accepts everything without the allowlist, without reading history', async () => {
    const api = { getIssueAttribution: vi.fn() };
    expect(await runNowAttribution('iss_1', 'update', 'run-now', '', [], api)).toEqual({ ok: true });
    expect(api.getIssueAttribution).not.toHaveBeenCalled();
  });

  it('accepts a label an operator added, and refuses one a stranger added', async () => {
    expect(await runNowAttribution('iss_1', 'update', 'run-now', '', OPS, hist(STRANGER, [OP]))).toEqual({ ok: true });
    expect((await runNowAttribution('iss_1', 'update', 'run-now', '', OPS, hist(OP, [STRANGER]))).ok).toBe(false);
  });

  it('on an update, a label with no history entry is refused even when an operator created the ticket', async () => {
    expect(await runNowAttribution('iss_1', 'update', 'run-now', '', OPS, hist(OP, []))).toMatchObject({ ok: false, reason: expect.stringContaining('does not show who added') });
    expect(await runNowAttribution('iss_1', 'create', 'run-now', '', OPS, hist(OP, []))).toEqual({ ok: true });
  });

  it('matches the label by its configured id, and fails closed on a read error or a missing ticket id', async () => {
    expect(await runNowAttribution('iss_1', 'update', 'go-now', 'lb_run', OPS, hist(STRANGER, [OP]))).toEqual({ ok: true });
    const broken = { getIssueAttribution: async () => { throw new Error('linear 500'); } };
    expect(await runNowAttribution('iss_1', 'update', 'run-now', '', OPS, broken)).toMatchObject({ ok: false, reason: expect.stringContaining('linear 500') });
    expect((await runNowAttribution('', 'update', 'run-now', '', OPS, hist(OP, [OP]))).ok).toBe(false);
  });
});
