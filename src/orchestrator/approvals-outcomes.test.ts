// Outcome gesture reader: positive/meeting detection on a Linear ticket — a SEPARATE axis from
// approve/hold. Pure function over the issue signal; integrations are mocked only to keep the import inert.

import { describe, it, expect, vi } from 'vitest';

vi.mock('../integrations/supabase', () => ({
  getContactByLinearIssueId: vi.fn(), setApprovalForContact: vi.fn(), getApprovedEmailDraftsForContact: vi.fn(),
  setDraftGmailDraftId: vi.fn(), setContactWorkEmail: vi.fn(), updateAbLogOutcome: vi.fn(),
}));
vi.mock('../integrations/gmail', () => ({ createDraft: vi.fn() }));
vi.mock('../integrations/apollo', () => ({ enrichEmail: vi.fn() }));

import { outcomeGestureFor } from './approvals';

type Issue = Parameters<typeof outcomeGestureFor>[0];
type Comment = { body: string; createdAt: string };
const mkIssue = (o: { labels?: string[]; comments?: Comment[] }): Issue =>
  ({
    id: 'i1', identifier: 'GTM-1', title: 'Acme — Jordan', stateName: 'In Review', url: '',
    labels: (o.labels ?? []).map((name, i) => ({ id: `l${i}`, name })),
    comments: o.comments ?? [],
  }) as unknown as Issue;

describe('outcomeGestureFor — positive/meeting only, independent of approve/hold', () => {
  it('reads a leading "positive" comment', () => {
    expect(outcomeGestureFor(mkIssue({ comments: [{ body: 'positive — they replied warmly', createdAt: '2026-06-23T10:00:00Z' }] }))).toBe('positive');
  });

  it('reads a "meeting" comment', () => {
    expect(outcomeGestureFor(mkIssue({ comments: [{ body: 'meeting booked for Tuesday', createdAt: '2026-06-23T10:00:00Z' }] }))).toBe('meeting');
  });

  it('reads positive / meeting labels', () => {
    expect(outcomeGestureFor(mkIssue({ labels: ['positive'] }))).toBe('positive');
    expect(outcomeGestureFor(mkIssue({ labels: ['meeting'] }))).toBe('meeting');
  });

  it('meeting outranks positive when both labels are present', () => {
    expect(outcomeGestureFor(mkIssue({ labels: ['positive', 'meeting'] }))).toBe('meeting');
  });

  it('the newest outcome comment wins; a non-gesture newest comment is skipped to an older gesture', () => {
    expect(
      outcomeGestureFor(
        mkIssue({
          comments: [
            { body: 'positive', createdAt: '2026-06-23T09:00:00Z' },
            { body: 'meeting', createdAt: '2026-06-23T11:00:00Z' },
          ],
        }),
      ),
    ).toBe('meeting');
    expect(
      outcomeGestureFor(
        mkIssue({
          comments: [
            { body: 'positive', createdAt: '2026-06-23T09:00:00Z' },
            { body: 'thanks, will review', createdAt: '2026-06-23T11:00:00Z' },
          ],
        }),
      ),
    ).toBe('positive');
  });

  it("ignores the agents' own posts (bold role heading) even if they contain the word", () => {
    expect(outcomeGestureFor(mkIssue({ comments: [{ body: '**PM — APPROVED ✅** strong positive fit', createdAt: '2026-06-23T10:00:00Z' }] }))).toBeNull();
  });

  it('an approve/hold gesture is NOT an outcome (different axis)', () => {
    expect(outcomeGestureFor(mkIssue({ comments: [{ body: 'approve + edits: tighten the open', createdAt: '2026-06-23T10:00:00Z' }] }))).toBeNull();
    expect(outcomeGestureFor(mkIssue({ labels: ['approved'] }))).toBeNull();
  });

  it('returns null when there is no gesture', () => {
    expect(outcomeGestureFor(mkIssue({ comments: [{ body: 'looks interesting', createdAt: '2026-06-23T10:00:00Z' }] }))).toBeNull();
  });
});
