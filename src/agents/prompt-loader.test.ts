// The prompt loader fills the one template token, {{company}}, from the profile's company.md, and fails
// with a clear message when it cannot.

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_KEYS, PROMPT_PATHS, type AgentKey } from '../prompts/index';
import { ProfileError } from '../profile/index';
import { fillPromptTemplate, loadAllPrompts, loadPrompt, promptTokens } from './prompt-loader';

const tempDirs: string[] = [];
/** A throwaway profile folder holding only a company.md with the given text (or nothing at all). */
function profileWithCompanyDoc(text: string | null): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'gtm-profile-'));
  tempDirs.push(dir);
  if (text !== null) writeFileSync(join(dir, 'company.md'), text);
  return { GTM_PROFILE_DIR: dir };
}
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const raw = (key: AgentKey): string => readFileSync(PROMPT_PATHS[key], 'utf8');
const templated = AGENT_KEYS.filter((k) => raw(k).includes('{{company}}'));
const untemplated = AGENT_KEYS.filter((k) => !raw(k).includes('{{'));

describe('fillPromptTemplate', () => {
  it('replaces every {{company}}, with or without inner spaces', () => {
    expect(fillPromptTemplate('{{company}} sells; ask {{ company }}.', { company: 'Fernway Analytics' })).toBe(
      'Fernway Analytics sells; ask Fernway Analytics.',
    );
  });

  it('inserts the name literally, even when it contains $ replacement patterns', () => {
    expect(fillPromptTemplate('We are {{company}}.', { company: 'Cash $& Co' })).toBe('We are Cash $& Co.');
  });

  it('rejects any token other than {{company}}, naming it', () => {
    expect(() => fillPromptTemplate('Hi {{operator}} from {{company}}', { company: 'X' }, 'ae.md')).toThrow(
      /ae\.md uses unknown template token\(s\) \{\{operator\}\}/,
    );
  });

  it('promptTokens lists each distinct token once', () => {
    expect(promptTokens('{{company}} {{ company }} {{other}} plain text')).toEqual(['company', 'other']);
    expect(promptTokens('no tokens here')).toEqual([]);
  });
});

describe('loadPrompt', () => {
  it('fills {{company}} with the seller name from the active profile', () => {
    expect(templated.length).toBeGreaterThan(0);
    const env = profileWithCompanyDoc('---\nname: Fernway Analytics\n---\n\n# Fernway Analytics\n');
    for (const key of templated) {
      const text = loadPrompt(key, env);
      expect(text, key).toContain('Fernway Analytics');
      expect(text.includes('{{'), `${key}: unresolved token`).toBe(false);
    }
  });

  it('fails with a clear error when company.md has no name', () => {
    const env = profileWithCompanyDoc('# A company doc without front matter\n');
    const key = templated[0]!;
    expect(() => loadPrompt(key, env)).toThrow(ProfileError);
    expect(() => loadPrompt(key, env)).toThrow(/names the seller with \{\{company\}\}.*"name:" line/);
  });

  it('fails with a clear error when company.md is missing', () => {
    const env = profileWithCompanyDoc(null);
    expect(() => loadPrompt(templated[0]!, env)).toThrow(/Profile file missing/);
  });

  it('does not read the profile for a prompt with no tokens', () => {
    const env = profileWithCompanyDoc(null);
    for (const key of untemplated) expect(loadPrompt(key, env)).toBe(raw(key));
  });

  it('loadAllPrompts returns every agent, rendered', () => {
    const env = profileWithCompanyDoc('---\nname: Fernway Analytics\n---\n');
    const all = loadAllPrompts(env);
    expect(Object.keys(all).sort()).toEqual([...AGENT_KEYS].sort());
    for (const key of AGENT_KEYS) expect(all[key].includes('{{'), key).toBe(false);
  });
});
