// Per-agent model + reasoning-effort policy.
//
// This is the one place to vary model or reasoning effort by task (e.g. SDR/Drafter on high, AE
// scoring on medium, a cheap pass on low). Every agent currently runs the same default model at HIGH
// effort, overridable with GTM_AGENT_MODEL / GTM_AGENT_EFFORT. Model selection is independent of
// auth (see src/agents/auth.ts).

import type { AgentKey } from '../prompts/index';
import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';

export interface ModelChoice {
  model: string;
  effort: EffortLevel;
}

const DEFAULT_MODEL = process.env.GTM_AGENT_MODEL ?? 'claude-opus-4-8';
const DEFAULT_EFFORT = (process.env.GTM_AGENT_EFFORT as EffortLevel) ?? 'high';

/**
 * Resolve the model + effort for a given agent. Currently uniform (default model, high effort). To vary
 * it, branch on `agent` (and task signals) here, e.g. return { model, effort: 'medium' } for the AE, or a
 * smaller model for mechanical passes, without touching any phase code.
 */
export function modelFor(_agent: AgentKey): ModelChoice {
  return { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT };
}

/** The default policy, for display in startup banners / self-check. */
export function defaultModelChoice(): ModelChoice {
  return { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT };
}
