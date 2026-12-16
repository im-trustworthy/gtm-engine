// Registry ↔ wiringFor drift net.
//
// The registry is declarative documentation of each agent's tool surface; wiringFor is the runtime
// authority. Documentation like this drifts easily (e.g. claiming QA has Supabase reads or the Drafter
// can create Gmail drafts when neither is wired). This test DERIVES the expected surface set per agent
// from wiringFor's actual allowedToolNames, so any wiring change forces the documentation to move with
// it (and vice versa).

import { describe, it, expect } from 'vitest';
import { AGENTS, type ToolSurface } from './registry';
import { wiringFor } from './tool-allowlist';
import { CreditAccountant } from './credit-accountant';
import { AGENT_KEYS } from '../prompts/index';

/** Map a runtime tool name onto the registry's surface taxonomy. */
function surfaceOf(toolName: string): ToolSurface {
  const bare = toolName.replace(/^mcp__[^_]+__/, '').replace(/^mcp__gtm__/, '');
  if (/apollo/i.test(bare)) return 'apollo';
  if (/gmail/i.test(bare)) return 'gmail';
  if (/drive/i.test(bare)) return 'drive';
  if (bare === 'WebSearch' || bare === 'WebFetch') return 'web';
  throw new Error(`unmapped tool name: ${toolName}`);
}

describe('registry documents exactly the surfaces wiringFor grants', () => {
  const accountant = new CreditAccountant(null, 0, 0); // inert — names only, no spend possible

  for (const key of AGENT_KEYS) {
    it(`${key}: registry surfaces == wiringFor surfaces`, () => {
      const real = new Set(wiringFor(key, accountant).allowedToolNames.map(surfaceOf));
      const documented = new Set(AGENTS[key].tools.map((t) => t.surface));
      expect([...documented].sort()).toEqual([...real].sort());
    });
  }

  it('no registry entry claims a surface the runtime cannot grant (linear/supabase/sheets are code-owned)', () => {
    for (const key of AGENT_KEYS) {
      for (const t of AGENTS[key].tools) {
        expect(['apollo', 'gmail', 'drive', 'web']).toContain(t.surface);
      }
    }
  });
});
