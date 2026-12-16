// Agent → prompt-file map.
//
// Every agent's system prompt lives at `prompts/<agentKey>.md`, named exactly after its AgentKey. To add
// an agent, add its key to AGENT_KEYS and create `prompts/<key>.md`; the map below derives from the key,
// and the wiring test in prompts.test.ts fails if the file is missing.
//
// The prompt files are seller-agnostic. The seller's specifics reach agents as input fields read from the
// profile (src/profile), and the one template token, {{company}}, is filled in by
// src/agents/prompt-loader.ts. The Apollo toolkit lives in `grounding/` (see src/grounding/registry.ts).
//
// Path constants only; no file is read here.

import { resolve } from 'node:path';
import { REPO_ROOT } from '../paths';

export type AgentKey = 'pm' | 'sdr' | 'ae' | 'drafter' | 'qa' | 'analyst' | 'calibration';

export const AGENT_KEYS: AgentKey[] = ['pm', 'sdr', 'ae', 'drafter', 'qa', 'analyst', 'calibration'];

/** Root of the per-agent prompt files (`prompts/<agentKey>.md`). */
export const PROMPTS_DIR = resolve(REPO_ROOT, 'prompts');

/** Absolute path to each agent's prompt file, derived from the convention above. */
export const PROMPT_PATHS: Record<AgentKey, string> = Object.fromEntries(
  AGENT_KEYS.map((key) => [key, resolve(PROMPTS_DIR, `${key}.md`)]),
) as Record<AgentKey, string>;
