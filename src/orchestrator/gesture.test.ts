// isOperatorGesture — the single shared predicate GTM_PM_REVIEW_QUEUE uses to exclude a comment the
// approvals lane owns (approve/hold/positive/meeting/linkedin-sent/disp-*/adopt-unadopt) from being treated
// as a free-text ask. Each individual regex is also exercised by approvals.test.ts / requests.test.ts (they
// import the same constants from this module); this file covers the union predicate directly, one gesture
// family at a time.

import type { IssueCommentRef } from '../integrations/linear';
import { describe, it, expect } from 'vitest';
import { isOperatorGesture, AGENT_HEADING, APPROVE_CMD, HOLD_CMD, POSITIVE_CMD, MEETING_CMD, LINKEDIN_SENT_CMD, ADOPT_GESTURE_RE, parseApproveCommand, isOperatorAuthor, scopeCommentsToOperators } from './gesture';

describe('isOperatorGesture — every gesture family', () => {
  const positives = [
    'approve',
    'approved',
    'lgtm',
    'ship it',
    'hold',
    'skip',
    'decline',
    'pass',
    'positive',
    'interested',
    'meeting',
    'booked',
    'demo',
    'linkedin-sent',
    'linkedin sent',
    'disp-close',
    'close',
    'cancel',
    'disp-timeout',
    'disp-timeout 90d',
    'timeout 2mo',
    'disp-multithread',
    'multi-thread',
    'recycle',
    'adopt R-abc123',
    'unadopt R-abc123',
    'adopt CONS-abc123',
    'adopt X-abc123',
  ];
  it.each(positives)('%s → recognized as a gesture', (body) => {
    expect(isOperatorGesture(body)).toBe(true);
  });

  it('tolerates leading bold/code-span wrapping (the tolerant strip every parser applies)', () => {
    // The strip is LEADING-only (`^[*_\`~\s]+`); a trailing */`  is non-word so \b still matches after it,
    // but a trailing `_` (word-char) would defeat \b — every sibling parser in this codebase
    // (approve/hold/etc.) shares that property.
    expect(isOperatorGesture('**approve**')).toBe(true);
    expect(isOperatorGesture('`hold`')).toBe(true);
  });

  it('a leading-keyword match still requires the LEAD, not a mid-sentence mention', () => {
    expect(isOperatorGesture('we should approve this once the trigger looks fresher')).toBe(false);
    expect(isOperatorGesture('I would hold off, but not yet')).toBe(false);
  });

  it('ordinary free-text prose is not a gesture', () => {
    expect(isOperatorGesture('can you pull the latest headcount numbers for this account?')).toBe(false);
    expect(isOperatorGesture('this trigger looks stale, please re-check')).toBe(false);
  });

  it('a malformed adopt id (bad hex, wrong prefix) is not recognized', () => {
    expect(isOperatorGesture('adopt R-zzzzzz')).toBe(false); // z is not hex
    expect(isOperatorGesture('adopt Q-abc123')).toBe(false); // not a known prefix
  });

  it('AGENT_HEADING and isOperatorGesture are orthogonal — callers filter agent posts BEFORE this check', () => {
    // isOperatorGesture takes a raw comment body; it doesn't itself know "agent post" vs "operator comment"
    // — every caller (approvals.ts, requests.ts) filters AGENT_HEADING out first (a heading that happens to
    // also contain a gesture word is excluded by THAT filter, not by isOperatorGesture).
    expect(AGENT_HEADING.test('**PM — approved this draft**')).toBe(true);
  });
});

describe('the individual exported regexes — sanity (each is the SAME instance approvals.ts imports)', () => {
  it('APPROVE_CMD / HOLD_CMD', () => {
    expect(APPROVE_CMD.test('approve + edits: tighten the subject')).toBe(true);
    expect(HOLD_CMD.test('hold — wrong trigger')).toBe(true);
  });
  it('POSITIVE_CMD / MEETING_CMD', () => {
    expect(POSITIVE_CMD.test('interested, keep going')).toBe(true);
    expect(MEETING_CMD.test('booked for Tuesday')).toBe(true);
  });
  it('LINKEDIN_SENT_CMD', () => {
    expect(LINKEDIN_SENT_CMD.test('linkedin-sent')).toBe(true);
    expect(LINKEDIN_SENT_CMD.test('linkedin sent this morning')).toBe(true);
  });
  it('ADOPT_GESTURE_RE tolerates a bracket/backtick-wrapped id', () => {
    expect(ADOPT_GESTURE_RE.test('adopt [R-abc123]')).toBe(true);
    expect(ADOPT_GESTURE_RE.test('adopt `R-abc123`')).toBe(true);
  });
});

// The approve rule: the keyword alone on its line (punctuation, emphasis or emoji allowed), or followed by
// a separator that introduces a note. Anything else, and any note that opens with a conditional, is not an
// approval: approving is the one gesture that moves a draft toward the outbox, so ambiguity reads as "no".
describe('parseApproveCommand — what counts as an approval', () => {
  it.each([
    ['approve', ''],
    ['Approved.', ''],
    ['**LGTM!**', ''],
    ['ship it', ''],
    ['lgtm 👍', ''],
    ['approve + edits: tighten the subject', 'edits: tighten the subject'],
    ['approve: nice angle', 'nice angle'],
    ['approve — swap the CTA for a question', 'swap the CTA for a question'],
    ['approve\nI will tweak the sign-off in Gmail', 'I will tweak the sign-off in Gmail'],
  ])('%j approves with note %j', (body, note) => {
    expect(parseApproveCommand(body)).toEqual({ note });
  });

  it.each([
    'approve once you fix the subject',
    'approve if the trigger is still live',
    'approve after legal signs off',
    'approved by legal?',
    'approve this one too',
    'approve - but fix the subject first',
    'approve: once the subject is fixed',
    'approve + only after the trigger is re-checked',
    'approve\nonce the subject line is fixed',
    'lgtm when the CTA is softer',
    'we should approve this',
  ])('%j is not an approval', (body) => {
    expect(parseApproveCommand(body)).toBeNull();
  });

  it('a conditional approve is not a gesture either, so the PM Review queue can treat it as an ask', () => {
    expect(isOperatorGesture('approve once you fix the subject')).toBe(false);
    expect(isOperatorGesture('approve + edits: tighten the subject')).toBe(true);
  });

  it('hold stays a plain leading keyword (a missed hold would let an older approve stand)', () => {
    expect(HOLD_CMD.test('hold off until they reply')).toBe(true);
    expect(isOperatorGesture('hold off until they reply')).toBe(true);
  });
});

describe('isOperatorAuthor / scopeCommentsToOperators — GTM_OPERATOR_LINEAR_USERS', () => {
  const OP_ID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  const op = { body: 'approve', createdAt: '2026-01-02T00:00:00Z', userName: 'Robin Operator', userId: OP_ID, userEmail: 'robin@brightwater.example' };
  const other = { body: 'approve', createdAt: '2026-01-03T00:00:00Z', userName: 'Robin Operator', userId: '00000000-0000-4000-8000-000000000000', userEmail: 'casey@brightwater.example' };
  const agent = { body: '**PM — request handled ✅**', createdAt: '2026-01-04T00:00:00Z', userName: 'GTM Bot', userId: '11111111-1111-4111-8111-111111111111', userEmail: 'bot@brightwater.example' };
  const bot = { body: 'approve', createdAt: '2026-01-05T00:00:00Z', userName: null, userId: null, userEmail: null };

  it('an empty list lets every author through, and returns the issue unchanged', () => {
    expect(isOperatorAuthor(other, [])).toBe(true);
    const issue = { comments: [op, other, bot] };
    expect(scopeCommentsToOperators(issue, [])).toBe(issue);
  });

  it('matches the user id or the email, case-insensitively; never the display name', () => {
    expect(isOperatorAuthor(op, [OP_ID])).toBe(true);
    expect(isOperatorAuthor(op, ['robin@brightwater.example'])).toBe(true);
    expect(isOperatorAuthor({ ...op, userEmail: 'Robin@Brightwater.Example' }, ['robin@brightwater.example'])).toBe(true);
    // `other` shares the operator's display name, which anyone can set: it must not match.
    expect(isOperatorAuthor(other, [OP_ID, 'robin@brightwater.example'])).toBe(false);
  });

  it('a comment with no user (an integration or bot) never matches a non-empty list', () => {
    expect(isOperatorAuthor(bot, [OP_ID])).toBe(false);
  });

  it('keeps listed operators and agent-headed posts, drops everyone else, and records the fetched count', () => {
    const scoped = scopeCommentsToOperators<{ comments: IssueCommentRef[]; fetchedCommentCount?: number }>({ comments: [op, other, agent, bot] }, [OP_ID]);
    expect(scoped.comments).toEqual([op, agent]);
    expect(scoped.fetchedCommentCount).toBe(4);
  });

  it('a non-operator comment wearing an agent heading is kept, but no gesture reader treats it as a gesture', () => {
    const fake = { ...other, body: '**PM — approve**' };
    const scoped = scopeCommentsToOperators({ comments: [fake] }, [OP_ID]);
    expect(scoped.comments).toEqual([fake]);
    expect(AGENT_HEADING.test(fake.body)).toBe(true); // every gesture reader skips agent headings first
  });
});
