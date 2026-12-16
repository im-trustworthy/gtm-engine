// enactDisposition: CAS-flip a surfaced sequence to its terminal/parked state, then (only on a
// winning flip) move + relabel the card + post the PM confirmation. Pins the close/timeout board treatment, the
// CAS-miss skip (no board, no double-post), the no-card path, and the auto-grace note. resolveDisposition (the
// DB CAS) is mocked so the enactment glue is exercised in isolation; its CAS is unit-tested in supabase.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mResolve } = vi.hoisted(() => ({ mResolve: vi.fn() }));
// disposition-enact.ts imports ONLY resolveDisposition from supabase — mock just that (no importOriginal, which
// would load the real client module). Avoids a spurious unhandled-rejection vitest attributes across tests.
vi.mock('../integrations/supabase', () => ({ resolveDisposition: mResolve }));

import { enactDisposition } from './disposition-enact';

const fakeCoord = () => ({
  transition: vi.fn().mockResolvedValue(undefined),
  setPriority: vi.fn().mockResolvedValue(undefined),
  addLabel: vi.fn().mockResolvedValue(true),
  removeLabel: vi.fn().mockResolvedValue(true),
  postWork: vi.fn().mockResolvedValue(true),
});

beforeEach(() => mResolve.mockReset());

describe('enactDisposition — enactment', () => {
  it('CLOSE (won flip): card → Held + None + sequence-done, posts the PM close note; returns true', async () => {
    mResolve.mockResolvedValue(1);
    const coord = fakeCoord();
    const ok = await enactDisposition(coord as never, { contactId: 'c1', linearIssueId: 'iss_1', kind: 'close' }, []);
    expect(ok).toBe(true);
    expect(mResolve).toHaveBeenCalledWith({ contactId: 'c1', kind: 'close', reEngageAtIso: undefined, reEngageMonths: undefined });
    expect(coord.transition).toHaveBeenCalledWith('iss_1', 'Held');
    expect(coord.setPriority).toHaveBeenCalledWith('iss_1', 0);
    expect(coord.addLabel).toHaveBeenCalledWith('iss_1', 'sequence-done');
    // all three stale board flags are dropped, not just needs-disposition
    for (const l of ['needs-disposition', 'follow-up-due', 'awaiting-send']) expect(coord.removeLabel).toHaveBeenCalledWith('iss_1', l);
    // the disp-* answer labels are CONSUMED on a winning flip so none can replay next cycle
    for (const l of ['disp-close', 'disp-timeout', 'disp-multithread']) expect(coord.removeLabel).toHaveBeenCalledWith('iss_1', l);
    expect(coord.postWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('PM — Sequence closed'), expect.any(String));
  });

  it('TIMEOUT (won flip): card → Timeout + None + timeout label, posts the re-engage date; returns true', async () => {
    mResolve.mockResolvedValue(1);
    const coord = fakeCoord();
    const ok = await enactDisposition(coord as never, { contactId: 'c1', linearIssueId: 'iss_1', kind: 'timeout', reEngageAtIso: '2026-08-25T00:00:00.000Z', reEngageMonths: 2 }, []);
    expect(ok).toBe(true);
    expect(coord.transition).toHaveBeenCalledWith('iss_1', 'Timeout');
    expect(coord.addLabel).toHaveBeenCalledWith('iss_1', 'timeout');
    // the disp-* answer labels are consumed on the timeout path too (not re-applied)
    for (const l of ['disp-close', 'disp-timeout', 'disp-multithread']) expect(coord.removeLabel).toHaveBeenCalledWith('iss_1', l);
    expect(coord.postWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('PM — Timeout'), expect.stringContaining('2026-08-25'));
  });

  it('MULTI-THREAD (won flip): card → Held + None + sequence-done (like Close), posts the recycle note naming the account; returns true', async () => {
    mResolve.mockResolvedValue(1);
    const coord = fakeCoord();
    const ok = await enactDisposition(coord as never, { contactId: 'c1', linearIssueId: 'iss_1', kind: 'multithread', account: 'Northwind Labs' }, []);
    expect(ok).toBe(true);
    expect(mResolve).toHaveBeenCalledWith({ contactId: 'c1', kind: 'multithread', reEngageAtIso: undefined, reEngageMonths: undefined });
    expect(coord.transition).toHaveBeenCalledWith('iss_1', 'Held'); // old card retired like a Close
    expect(coord.setPriority).toHaveBeenCalledWith('iss_1', 0);
    expect(coord.addLabel).toHaveBeenCalledWith('iss_1', 'sequence-done');
    for (const l of ['needs-disposition', 'follow-up-due', 'awaiting-send']) expect(coord.removeLabel).toHaveBeenCalledWith('iss_1', l);
    // the recycle note (NOT the close note), and it names the account
    expect(coord.postWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('PM — Multi-thread'), expect.stringContaining('Northwind Labs'));
    expect(coord.postWork).not.toHaveBeenCalledWith('iss_1', expect.stringContaining('Sequence closed'), expect.any(String));
  });

  it('a CAS miss (flip 0 — already resolved / grace-vs-gesture race) → NO board move, returns false', async () => {
    mResolve.mockResolvedValue(0);
    const coord = fakeCoord();
    const ok = await enactDisposition(coord as never, { contactId: 'c1', linearIssueId: 'iss_1', kind: 'close' }, []);
    expect(ok).toBe(false);
    expect(coord.transition).not.toHaveBeenCalled();
    expect(coord.postWork).not.toHaveBeenCalled();
    expect(coord.removeLabel).not.toHaveBeenCalled(); // no consumption on a lost flip (didn't act)
  });

  it('no Linear card: flips in the DB (returns true) but posts nothing', async () => {
    mResolve.mockResolvedValue(1);
    const coord = fakeCoord();
    const ok = await enactDisposition(coord as never, { contactId: 'c1', linearIssueId: null, kind: 'close' }, []);
    expect(ok).toBe(true);
    expect(coord.transition).not.toHaveBeenCalled();
  });

  it('auto=true (grace) annotates the PM note as auto-applied', async () => {
    mResolve.mockResolvedValue(1);
    const coord = fakeCoord();
    await enactDisposition(coord as never, { contactId: 'c1', linearIssueId: 'iss_1', kind: 'timeout', reEngageAtIso: '2026-08-25T00:00:00.000Z', reEngageMonths: 2, auto: true }, []);
    expect(coord.postWork).toHaveBeenCalledWith('iss_1', expect.any(String), expect.stringContaining('auto-applied'));
  });

  it('a resolve throw is swallowed to false (logged), never bubbles', async () => {
    mResolve.mockRejectedValueOnce(new Error('db blip'));
    const coord = fakeCoord();
    const gaps: string[] = [];
    await expect(enactDisposition(coord as never, { contactId: 'c1', linearIssueId: 'iss_1', kind: 'close' }, gaps)).resolves.toBe(false);
    expect(gaps.some((g) => g.includes('db blip'))).toBe(true);
    expect(coord.transition).not.toHaveBeenCalled();
  });
});
