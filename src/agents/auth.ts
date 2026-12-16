// Which Claude credential an agent call uses. GTM_AUTH_MODE picks `api` (ANTHROPIC_API_KEY, the
// default) or `subscription` (CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`).
//
// The check runs once at startup: the selected mode must have its credential, and in subscription mode
// an API key that is also set is refused, so a stray key can never be picked up silently and billed.
// Each call then gets an environment holding exactly one credential, because the Agent SDK's `env`
// option replaces the CLI subprocess environment rather than merging into it.
//
// Error messages name variables, never their values.

import type { AgentKey } from '../prompts/index';

export type AuthMode = 'api' | 'subscription';

type Env = Readonly<Record<string, string | undefined>>;

const CREDENTIAL: Record<AuthMode, 'ANTHROPIC_API_KEY' | 'CLAUDE_CODE_OAUTH_TOKEN'> = {
  api: 'ANTHROPIC_API_KEY',
  subscription: 'CLAUDE_CODE_OAUTH_TOKEN',
};

/** Variables that could carry a Claude credential; none pass through except the one the call selects. */
const CREDENTIAL_VARS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'];

/**
 * Non-secret variables the CLI subprocess may need. Everything else (Supabase, Gmail, Linear, Apollo keys)
 * stays out of the agent's process; agents never need them.
 */
const PASSTHROUGH = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'TZ',
  'TERM',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'CLAUDE_CONFIG_DIR',
]);

const CLIENT_APP = 'gtm-engine/0.1.0';

export class AuthRefusal extends Error {
  override readonly name = 'AuthRefusal';
}

export interface ResolvedAuth {
  mode: AuthMode;
  /** The complete environment for the SDK's `env` option: passthrough variables plus one credential. */
  env: Record<string, string>;
}

export interface AuthStartup {
  /** GTM_AUTH_MODE, or `api` when it is unset. */
  mode: AuthMode;
}

const isSet = (v: string | undefined): v is string => typeof v === 'string' && v.trim() !== '';

/** Validate GTM_AUTH_MODE and the credentials it needs. Throws AuthRefusal. */
export function checkAuthStartup(env: Env): AuthStartup {
  const raw = env.GTM_AUTH_MODE?.trim() ?? '';
  const mode = raw === '' ? 'api' : raw;
  if (mode !== 'api' && mode !== 'subscription') {
    throw new AuthRefusal('GTM_AUTH_MODE must be "api" or "subscription" (unset means "api").');
  }

  const name = CREDENTIAL[mode];
  if (!isSet(env[name])) {
    throw new AuthRefusal(`${name} is not set, but GTM_AUTH_MODE is "${mode}". Set ${name} in the environment.`);
  }
  if (mode === 'subscription' && isSet(env.ANTHROPIC_API_KEY)) {
    throw new AuthRefusal(
      'ANTHROPIC_API_KEY is set, but GTM_AUTH_MODE is "subscription". ' +
        'Unset ANTHROPIC_API_KEY so the engine cannot bill the API by mistake.',
    );
  }
  return { mode };
}

/**
 * Pure resolution for one call; `resolveAuth` is the cached process-wide wrapper. Returns a fresh env
 * object every time: the SDK adds its own variables to the object it is given.
 */
export function resolveAuthFrom(env: Env, startup: AuthStartup, agentKey?: AgentKey): ResolvedAuth {
  const { mode } = startup;
  const credential = env[CREDENTIAL[mode]];
  if (!isSet(credential)) throw new AuthRefusal(`${CREDENTIAL[mode]} is not set, but ${agentKey ?? 'this call'} runs in "${mode}" mode.`);

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (PASSTHROUGH.has(k) || k.startsWith('LC_')) && !CREDENTIAL_VARS.includes(k)) out[k] = v;
  }
  out[CREDENTIAL[mode]] = credential;
  out.CLAUDE_AGENT_SDK_CLIENT_APP = CLIENT_APP;
  return { mode, env: out };
}

let startupState: AuthStartup | undefined;

/** Run the startup check against process.env once; later calls return the cached result. */
export function initAuth(): AuthStartup {
  startupState ??= checkAuthStartup(process.env);
  return startupState;
}

/** The auth mode and SDK environment for a call by `agentKey`. */
export function resolveAuth(agentKey?: AgentKey): ResolvedAuth {
  return resolveAuthFrom(process.env, initAuth(), agentKey);
}
