// Prompt loader.
//
// Reads an agent's system prompt from `prompts/<agent>.md` and fills in its template tokens. The only
// token is {{company}}, replaced with the seller's name from the front matter of the profile's
// company.md, so the prompt files themselves never name a seller. Everything else a prompt needs about
// the seller arrives as agent input (companyDoc, audiencesDoc, voiceDoc, rubric, hookCatalog, ...).
//
// Reads local files only: no network, no agent calls.

import { readFileSync, existsSync } from 'node:fs';
import { AgentKey, PROMPT_PATHS, AGENT_KEYS } from '../prompts/index';
import { ProfileError, loadCompanyMeta } from '../profile/index';

type Env = Readonly<Record<string, string | undefined>>;

/** The template tokens a prompt file may use. */
export const PROMPT_TOKENS = ['company'] as const;
export type PromptToken = (typeof PROMPT_TOKENS)[number];

const TOKEN_PATTERN = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** Every distinct `{{name}}` token in a prompt text, in order of first appearance. */
export function promptTokens(text: string): string[] {
  return [...new Set([...text.matchAll(TOKEN_PATTERN)].map((m) => m[1]!))];
}

/** Throw when `tokens` holds anything but the supported tokens, so a typo fails at load time. */
function assertKnownTokens(tokens: string[], source: string): void {
  const unknown = tokens.filter((t) => !(PROMPT_TOKENS as readonly string[]).includes(t));
  if (unknown.length > 0) {
    const list = unknown.map((t) => `{{${t}}}`).join(', ');
    throw new Error(`${source} uses unknown template token(s) ${list}; the only supported token is {{company}}.`);
  }
}

/**
 * Replace every `{{company}}` in `text` with the seller name. Any other token is an error instead of
 * reaching the model as literal braces. `source` names the file in errors.
 */
export function fillPromptTemplate(text: string, values: Record<PromptToken, string>, source = 'prompt'): string {
  assertKnownTokens(promptTokens(text), source);
  // A replacer function, not a replacement string, so a name containing "$" is inserted literally.
  return text.replace(TOKEN_PATTERN, (_match, name: PromptToken) => values[name]);
}

/**
 * Load one agent's system prompt with its tokens filled in. The seller name is read only when the
 * prompt uses `{{company}}`, so a prompt without tokens loads even before a profile exists.
 */
export function loadPrompt(agent: AgentKey, env: Env = process.env): string {
  const path = PROMPT_PATHS[agent];
  if (!existsSync(path)) {
    throw new Error(`Prompt file missing for "${agent}": ${path}`);
  }
  const raw = readFileSync(path, 'utf8');
  const tokens = promptTokens(raw);
  assertKnownTokens(tokens, path);
  if (!tokens.includes('company')) return raw;

  let company: string;
  try {
    company = loadCompanyMeta(env).name;
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new ProfileError(`Prompt "${agent}" names the seller with {{company}}, but the seller name could not be read: ${detail}`);
  }
  return fillPromptTemplate(raw, { company }, path);
}

/** Load every agent's prompt; useful for a self-check that every file resolves and renders. */
export function loadAllPrompts(env: Env = process.env): Record<AgentKey, string> {
  const out = {} as Record<AgentKey, string>;
  for (const key of AGENT_KEYS) out[key] = loadPrompt(key, env);
  return out;
}

/** Verify every prompt file exists without reading it. Returns the keys whose file is missing. */
export function checkPromptFiles(): AgentKey[] {
  return AGENT_KEYS.filter((key) => !existsSync(PROMPT_PATHS[key]));
}
