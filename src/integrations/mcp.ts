// External integration manifest: a typed list, not a client.
//
// Lists the four external services the engine depends on and the env vars that hold their
// credentials. `npm run check` (src/index.ts) prints each entry's id and authEnv; nothing reads the
// other fields, which only describe the integration. The engine talks to these services over direct
// REST and GraphQL (apollo.ts, linear.ts, supabase.ts, gmail.ts, drive.ts, sheet-generator.ts) and
// opens no MCP connection to any of them; no *_MCP_URL variable is read.
//
// Every service is authenticated server-side from env secrets.
//
// SAFETY: returns config objects only. No client is constructed, nothing connects.

export type McpTransport = 'http' | 'stdio';

export interface McpServerSkeleton {
  id: 'apollo' | 'linear' | 'supabase' | 'google';
  transport: McpTransport;
  /** Name reserved for an MCP server URL. Descriptive only: nothing reads this variable. */
  urlEnv?: string;
  /** env var(s) holding the auth secret(s). Never inline a secret here. */
  authEnv: string[];
  /** What the engine does with this service. Descriptive only. */
  scopes: string[];
  status: 'skeleton';
  /** How the engine reaches this service. */
  note: string;
}

/**
 * The four external services the engine needs: Apollo, Linear, Supabase, Google
 * (Gmail / Sheets / Drive). No endpoint is configured here; the integration modules hold them.
 */
export function buildMcpServers(): McpServerSkeleton[] {
  return [
    {
      id: 'apollo',
      transport: 'http',
      urlEnv: 'APOLLO_MCP_URL',
      authEnv: ['APOLLO_API_KEY'],
      scopes: ['people.search (free)', 'orgs.search, enrich, jobs, news, people.match (paid, metered by the CreditAccountant)'],
      status: 'skeleton',
      note: 'Direct REST with APOLLO_API_KEY. Paid calls go through the CreditAccountant (run budget 0 in Phase A). Sequence and send endpoints are never called.',
    },
    {
      id: 'linear',
      transport: 'http',
      urlEnv: 'LINEAR_MCP_URL',
      authEnv: ['LINEAR_API_KEY'],
      scopes: ['issues.read', 'issues.create', 'issues.transition', 'webhook:run-now (on-demand trigger)'],
      status: 'skeleton',
      note: 'Direct GraphQL with LINEAR_API_KEY. The run-now webhook trigger is optional (see src/webhook.ts).',
    },
    {
      id: 'supabase',
      transport: 'http',
      urlEnv: 'SUPABASE_MCP_URL',
      authEnv: ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
      scopes: ['run_state', 'accounts', 'contacts', 'dedupe', 'ab_log', 'sent_emails', 'learnings'],
      status: 'skeleton',
      note: 'Direct REST through supabase-js with the service-role key. SUPABASE_URL is https://<project-ref>.supabase.co.',
    },
    {
      id: 'google',
      transport: 'http',
      urlEnv: 'GOOGLE_MCP_URL',
      authEnv: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REFRESH_TOKEN'],
      scopes: ['gmail.drafts.create', 'gmail.read (reconciliation)', 'sheets.write (one-way mirror)'],
      status: 'skeleton',
      note: 'Direct REST, authenticated with the OAuth client and the refresh token from scripts/google-oauth-setup.mjs. Never calls Gmail send.',
    },
  ];
}
