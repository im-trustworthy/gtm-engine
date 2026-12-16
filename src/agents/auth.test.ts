import { describe, expect, it } from 'vitest';
import { AuthRefusal, checkAuthStartup, resolveAuthFrom } from './auth';

// Placeholder values only; nothing here is a real credential.
const KEY = 'placeholder-api-key';
const TOKEN = 'placeholder-oauth-token';
const BASE = { PATH: '/usr/bin', HOME: '/home/gtm' };

const refusal = (fn: () => unknown): AuthRefusal => {
  try {
    fn();
  } catch (e) {
    if (e instanceof AuthRefusal) return e;
    throw e;
  }
  throw new Error('expected an AuthRefusal');
};

const resolve = (env: Record<string, string>) => resolveAuthFrom(env, checkAuthStartup(env), 'drafter');

describe('startup checks', () => {
  it('defaults to api mode when GTM_AUTH_MODE is unset', () => {
    expect(checkAuthStartup({ ...BASE, ANTHROPIC_API_KEY: KEY }).mode).toBe('api');
  });

  it('refuses when the selected mode has no credential, naming the variable it needs', () => {
    expect(refusal(() => checkAuthStartup({ ...BASE })).message).toMatch(/^ANTHROPIC_API_KEY is not set, but GTM_AUTH_MODE is "api"/);
    expect(refusal(() => checkAuthStartup({ ...BASE, GTM_AUTH_MODE: 'subscription' })).message).toMatch(
      /^CLAUDE_CODE_OAUTH_TOKEN is not set, but GTM_AUTH_MODE is "subscription"/,
    );
  });

  it('treats a whitespace-only credential as unset', () => {
    expect(refusal(() => checkAuthStartup({ ...BASE, ANTHROPIC_API_KEY: '   ' })).message).toMatch(/ANTHROPIC_API_KEY is not set/);
  });

  it('in subscription mode, refuses an API key that is also set', () => {
    const err = refusal(() => checkAuthStartup({ ...BASE, GTM_AUTH_MODE: 'subscription', ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_OAUTH_TOKEN: TOKEN }));
    expect(err.message).toMatch(/^ANTHROPIC_API_KEY is set, but GTM_AUTH_MODE is "subscription"/);
  });

  it('in api mode, allows an OAuth token that is also set (it is never passed to the SDK)', () => {
    expect(checkAuthStartup({ ...BASE, ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_OAUTH_TOKEN: TOKEN }).mode).toBe('api');
  });

  it('refuses an invalid GTM_AUTH_MODE', () => {
    for (const mode of ['API', 'oauth', 'both']) {
      expect(refusal(() => checkAuthStartup({ ...BASE, GTM_AUTH_MODE: mode, ANTHROPIC_API_KEY: KEY })).message).toMatch(/GTM_AUTH_MODE must be/);
    }
  });

  it('never puts a credential value in a message', () => {
    const err = refusal(() => checkAuthStartup({ ...BASE, GTM_AUTH_MODE: 'subscription', ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_OAUTH_TOKEN: TOKEN }));
    expect(err.message).not.toContain(KEY);
    expect(err.message).not.toContain(TOKEN);
  });
});

describe('per-call environment', () => {
  it('api mode hands the SDK only the API key, never other secrets', () => {
    const auth = resolve({ ...BASE, ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_OAUTH_TOKEN: TOKEN, SUPABASE_SERVICE_ROLE_KEY: 'other-secret' });
    expect(auth.mode).toBe('api');
    expect(auth.env.ANTHROPIC_API_KEY).toBe(KEY);
    expect(auth.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(auth.env).not.toHaveProperty('SUPABASE_SERVICE_ROLE_KEY');
    expect(auth.env).toMatchObject(BASE);
  });

  it('subscription mode hands the SDK only the OAuth token', () => {
    const auth = resolve({ ...BASE, GTM_AUTH_MODE: 'subscription', CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ANTHROPIC_AUTH_TOKEN: 'x' });
    expect(auth.mode).toBe('subscription');
    expect(auth.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(auth.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(auth.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
  });

  it('passes locale variables through and tags the client app', () => {
    const auth = resolve({ ...BASE, ANTHROPIC_API_KEY: KEY, LC_ALL: 'en_US.UTF-8' });
    expect(auth.env.LC_ALL).toBe('en_US.UTF-8');
    expect(auth.env.CLAUDE_AGENT_SDK_CLIENT_APP).toMatch(/^gtm-engine\//);
  });

  it('refuses at call time if the credential disappeared after startup', () => {
    const startup = checkAuthStartup({ ...BASE, ANTHROPIC_API_KEY: KEY });
    expect(refusal(() => resolveAuthFrom({ ...BASE }, startup, 'qa')).message).toMatch(/ANTHROPIC_API_KEY is not set, but qa runs in "api" mode/);
  });

  it('returns a fresh env object per call, since the SDK writes into it', () => {
    const env = { ...BASE, ANTHROPIC_API_KEY: KEY };
    expect(resolve(env).env).not.toBe(resolve(env).env);
  });
});
