// PM-hold → board routing category mapping. The PM picks the specific claim category; 'other'/absent
// collapses to a generic pm-hold.

import { describe, it, expect } from 'vitest';
import { pmHoldToCategory } from './review';

describe('pmHoldToCategory', () => {
  it('undefined / "other" → generic pm-hold (Canceled)', () => {
    expect(pmHoldToCategory(undefined)).toBe('pm-hold');
    expect(pmHoldToCategory('other')).toBe('pm-hold');
  });
  it('specific PM categories pass through unchanged', () => {
    expect(pmHoldToCategory('hallucination')).toBe('hallucination');
    expect(pmHoldToCategory('unsupported-claim')).toBe('unsupported-claim');
    expect(pmHoldToCategory('stale-trigger')).toBe('stale-trigger');
  });
});
