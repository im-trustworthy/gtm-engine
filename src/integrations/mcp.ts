// External integration manifest — a typed SKELETON, not a client.
//
// Lists the four external services the engine depends on and the env vars that hold their
// credentials (the startup self-check prints this). Provider MCP endpoints change, so none are
// hard-coded: each one is an env placeholder to confirm against the provider's own docs. The
// engine itself talks to these services over direct REST (apollo.ts, linear.ts, supabase.ts,
// gmail.ts, drive.ts).
//
// Personal connector auth (for example a person's own Claude.ai connectors) does not carry over to
// a deployed engine; every service is authenticated server-side from env secrets.
//
// SAFETY: returns config objects only. No client is constructed, nothing connects.

export type McpTransport = 'http' | 'stdio';

export interface McpServerSkeleton {
  id: 'apollo' | 'linear' | 'supabase' | 'google';
  transport: McpTransport;
  /** env var holding the server URL (http) — confirm the real endpoint from provider docs. */
  urlEnv?: string;
  /** env var(s) holding the auth secret(s). Never inline a secret here. */
  authEnv: string[];
  /** Least-privilege intent for this server. */
  scopes: string[];
  status: 'skeleton';
  /** What to confirm before wiring a live MCP connection for this service. */
  note: string;
}

/**
 * The four external services the engine needs: Apollo, Linear, Supabase, Google
 * (Gmail / Sheets / Drive). Endpoints are intentionally left as env placeholders.
 */
export function buildMcpServers(): McpServerSkeleton[] {
  return [
    {
      id: 'apollo',
      transport: 'http',
      urlEnv: 'APOLLO_MCP_URL',
      authEnv: ['APOLLO_API_KEY'],
      scopes: ['orgs.search', 'people.search', 'tasks.create', 'enrich (code-gated; default budget 0)'],
      status: 'skeleton',
      note: 'Confirm Apollo MCP endpoint + auth from Apollo docs. Never wire an auto-send sequence.',
    },
    {
      id: 'linear',
      transport: 'http',
      urlEnv: 'LINEAR_MCP_URL',
      authEnv: ['LINEAR_API_KEY'],
      scopes: ['issues.read', 'issues.create', 'issues.transition', 'webhook:run-now (on-demand trigger)'],
      status: 'skeleton',
      note: 'Confirm Linear MCP endpoint + auth. The run-now webhook trigger is optional (see src/webhook.ts).',
    },
    {
      id: 'supabase',
      transport: 'http',
      urlEnv: 'SUPABASE_MCP_URL',
      authEnv: ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
      scopes: ['run_state', 'accounts', 'contacts', 'dedupe', 'ab_log', 'sent_emails', 'learnings'],
      status: 'skeleton',
      note: 'Use the project ref from SUPABASE_URL (https://<project-ref>.supabase.co). Confirm MCP auth.',
    },
    {
      id: 'google',
      transport: 'http',
      urlEnv: 'GOOGLE_MCP_URL',
      authEnv: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REFRESH_TOKEN'],
      scopes: ['gmail.drafts.create', 'gmail.read (reconciliation)', 'sheets.write (one-way mirror)'],
      status: 'skeleton',
      note: 'Authenticates with the OAuth client and the refresh token from scripts/google-oauth-setup.mjs. Never exposes Gmail send.',
    },
  ];
}
