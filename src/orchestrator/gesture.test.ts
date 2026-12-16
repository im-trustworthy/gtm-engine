// isOperatorGesture — the single shared predicate GTM_PM_REVIEW_QUEUE uses to exclude a comment the
// approvals lane owns (approve/hold/positive/meeting/linkedin-sent/disp-*/adopt-unadopt) from being treated
// as a free-text ask. Each individual regex is also exercised by approvals.test.ts / requests.test.ts (they
// import the same constants from this module); this file covers the union predicate directly, one gesture
// family at a time.

import { describe, it, expect } from 'vitest';
import { isOperatorGesture, AGENT_HEADING, APPROVE_CMD, HOLD_CMD, POSITIVE_CMD, MEETING_CMD, LINKEDIN_SENT_CMD, ADOPT_GESTURE_RE } from './gesture';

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
