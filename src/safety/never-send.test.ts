// The never-send guarantee. GTM Engine stages email drafts for a person to review and send from their own
// inbox; it never sends anything and never enrolls a prospect in automated outreach. Gmail's draft scope
// (gmail.modify) would technically allow sending, so the guarantee lives in code, and these tests hold it:
// the build fails if any source file gains a send endpoint, a mail-sending library, an unknown outbound
// host, or an agent tool that could send.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { REPO_ROOT } from '../paths';
import { AGENT_KEYS } from '../prompts/index';
import { wiringFor } from '../agents/tool-allowlist';
import { CreditAccountant } from '../agents/credit-accountant';
import { decideTool, isForbiddenTool, NO_AUTONOMOUS_SEND } from '../guardrails/index';

function walk(dir: string, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, keep));
    else if (keep(p)) out.push(p);
  }
  return out;
}

/** Every file that can run in production: TypeScript under src/ (tests excluded) and the scripts. */
const SOURCE_FILES = [
  ...walk(join(REPO_ROOT, 'src'), (p) => p.endsWith('.ts') && !p.endsWith('.test.ts')),
  ...walk(join(REPO_ROOT, 'scripts'), (p) => p.endsWith('.mjs') || p.endsWith('.ts') || p.endsWith('.js')),
];

/** Code lines only: comments are dropped so a comment that names a forbidden endpoint (to explain why it
 *  is absent) does not trip the scan. Block comments are tracked from their opening to their closing
 *  marker, so code after a closing marker on the same line is still scanned, and a line that merely starts
 *  with `*` outside a comment (a multiplication) is not skipped. Line comments drop only the text after
 *  `//` when it is not part of a URL. */
function codeLines(path: string): Array<{ n: number; text: string }> {
  const out: Array<{ n: number; text: string }> = [];
  let inBlock = false;
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      let code = '';
      let rest = line;
      while (rest.length > 0) {
        if (inBlock) {
          const end = rest.indexOf('*/');
          if (end === -1) { rest = ''; break; }
          rest = rest.slice(end + 2);
          inBlock = false;
          continue;
        }
        const start = rest.indexOf('/*');
        const lineComment = rest.search(/(^|[^:])\/\//);
        if (lineComment !== -1 && (start === -1 || lineComment < start)) {
          code += rest.slice(0, lineComment + (rest[lineComment] === '/' ? 0 : 1));
          rest = '';
          break;
        }
        if (start === -1) { code += rest; rest = ''; break; }
        code += rest.slice(0, start);
        rest = rest.slice(start + 2);
        inBlock = true;
      }
      if (code.trim() !== '') out.push({ n: i + 1, text: code });
    });
  return out;
}

function scan(pattern: RegExp): string[] {
  const hits: string[] = [];
  for (const f of SOURCE_FILES) {
    for (const { n, text } of codeLines(f)) if (pattern.test(text)) hits.push(`${relative(REPO_ROOT, f)}:${n}: ${text.trim()}`);
  }
  return hits;
}

describe('never send: source code', () => {
  it('the guardrail constant still declares the rule', () => {
    expect(NO_AUTONOMOUS_SEND).toBe(true);
  });

  it('no code calls a Gmail send endpoint (messages/send or drafts/send)', () => {
    expect(scan(/(messages|drafts)\/send\b|\.send\(\s*\{\s*userId|users\.(messages|drafts)\.send/)).toEqual([]);
  });

  it('no code calls an Apollo sequence, emailer or mailbox endpoint', () => {
    expect(scan(/emailer_campaigns|emailer_messages|emailer_schedules|send_now|add_contact_ids|\/sequences\b|email_accounts/)).toEqual([]);
  });

  it('no code talks SMTP or uses a mail-sending service', () => {
    expect(scan(/\bsmtp\b|nodemailer|@sendgrid|sendgrid\.com|api\.resend\.com|mailgun|postmarkapp|client-sesv?2?\b|\bsendmail\b|twilio/i)).toEqual([]);
  });

  it('every outbound host in the code is a known, non-sending integration', () => {
    const ALLOWED_HOSTS = new Set([
      'api.apollo.io', // search and enrichment only (see the Apollo test above)
      'docs.apollo.io', // documentation links in prompts and errors
      'api.linear.app', // the review board
      'gmail.googleapis.com', // drafts and reads; send is checked above
      'oauth2.googleapis.com', // token refresh
      'accounts.google.com', // the one-time OAuth consent URL
      'myaccount.google.com', // where to revoke the engine's Google access
      'www.googleapis.com', // Drive reads and OAuth scope names
      'sheets.googleapis.com', // optional spreadsheet export
      'www.linkedin.com', // a people-search link the operator opens by hand
      'cdnjs.cloudflare.com', // the local dashboard's chart library
      'example.com',
      'localhost',
      '127.0.0.1',
    ]);
    const unknown = new Set<string>();
    for (const f of SOURCE_FILES) {
      for (const { n, text } of codeLines(f)) {
        for (const m of text.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
          const host = m[1]!.toLowerCase();
          if (!ALLOWED_HOSTS.has(host) && !host.endsWith('.example') && !host.endsWith('.supabase.co')) {
            unknown.add(`${relative(REPO_ROOT, f)}:${n}: ${host}`);
          }
        }
      }
    }
    // A new host here means a new outbound integration. Check it cannot send, then add it to the list.
    expect([...unknown]).toEqual([]);
  });
});

describe('never send: dependencies', () => {
  const MAIL_PACKAGES = /^(nodemailer|@sendgrid\/.+|resend|mailgun(\.js)?|mailgun-js|postmark|@aws-sdk\/client-sesv?2?|twilio|emailjs|smtp-.+|@mailchimp\/.+|sib-api-v3-sdk|@getbrevo\/.+)$/;

  it('package.json declares no mail-sending package', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies });
    expect(names.filter((n) => MAIL_PACKAGES.test(n))).toEqual([]);
  });

  it('the lockfile resolves no mail-sending package, even transitively', () => {
    const lock = JSON.parse(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8'));
    const names = Object.keys(lock.packages ?? {}).map((p) => p.replace(/^.*node_modules\//, ''));
    expect(names.filter((n) => MAIL_PACKAGES.test(n))).toEqual([]);
  });
});

describe('never send: agent tools', () => {
  it('no agent is wired with a tool whose name looks like sending or sequencing', () => {
    for (const agent of AGENT_KEYS) {
      const w = wiringFor(agent, new CreditAccountant(null, 0, 0));
      const names = [...w.allowedToolNames, ...w.tools.map((t) => t.name)];
      expect(names.filter(isForbiddenTool), agent).toEqual([]);
    }
  });

  it('a send-shaped tool is denied even if someone adds it to the allowlist', () => {
    for (const name of ['mcp__gmail__send_message', 'mcp__apollo__apollo_emailer_campaigns_add_contact_ids', 'mcp__apollo__apollo_sequences_create', 'send_email']) {
      expect(decideTool(name, new Set([name]), new Set()).behavior, name).toBe('deny');
    }
  });
});

describe('never send: the Gmail module at run time', () => {
  const requests: Array<{ method: string; url: string }> = [];

  beforeEach(() => {
    requests.length = 0;
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-secret';
    process.env.GOOGLE_OAUTH_REFRESH_TOKEN = 'test-refresh';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        requests.push({ method: (init?.method ?? 'GET').toUpperCase(), url });
        const body = url.includes('oauth2.googleapis.com')
          ? { access_token: 'test-token', expires_in: 3600 }
          : { id: 'd1', message: { id: 'm1', threadId: 't1' }, messages: [], payload: { headers: [] } };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    delete process.env.GOOGLE_OAUTH_REFRESH_TOKEN;
  });

  it('exports no function that sends', async () => {
    const gmail = await import('../integrations/gmail');
    const fnNames = Object.entries(gmail)
      .filter(([, v]) => typeof v === 'function')
      .map(([k]) => k);
    expect(fnNames.filter((n) => /^send|send(Message|Draft|Email|Mail)$/i.test(n))).toEqual([]);
  });

  it('every write it makes is a draft create; nothing goes to a send endpoint', async () => {
    const gmail = await import('../integrations/gmail');
    const attempts: Array<() => Promise<unknown>> = [
      () => gmail.createDraft({ to: 'jordan@northwind.example', subject: 'Hello', body: 'Hi Jordan' } as Parameters<typeof gmail.createDraft>[0]),
      () => gmail.getThreadHeaders('t1'),
      () => gmail.listSentSince('2026-12-01T00:00:00Z'),
      () => gmail.listRepliesSince('2026-12-01T00:00:00Z'),
      () => gmail.searchMessages('from:northwind.example'),
      () => gmail.getMessageBody('m1'),
    ];
    for (const call of attempts) await call().catch(() => undefined); // only the requests matter here

    const gmailRequests = requests.filter((r) => r.url.includes('gmail.googleapis.com'));
    expect(gmailRequests.length).toBeGreaterThan(0);
    expect(gmailRequests.filter((r) => /\/send\b/.test(r.url))).toEqual([]);
    const writes = gmailRequests.filter((r) => r.method !== 'GET');
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) {
      expect(w.method).toBe('POST');
      expect(new URL(w.url).pathname).toBe('/gmail/v1/users/me/drafts');
    }
  });
});
