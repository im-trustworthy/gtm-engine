// Live smoke test for the Gmail integration. Run: npm run gmail-smoke [-- review@yourdomain.example]
//
// Exercises the real gmail.ts code paths against your account: lists recent sent + inbound, and creates
// ONE draft titled "[GTM Engine smoke test]" addressed to the review address. NOTHING IS EVER SENT:
// this code only reads and creates a draft (createDraft stages it; delete it after), and nothing here
// calls a send.
//
// The review address comes from the first CLI argument, else GTM_REVIEW_EMAIL. There is no default: with
// neither set, the script exits with an error before touching Gmail.

import 'dotenv/config';
import { googleConfigured, createDraft, listSentSince, listRepliesSince } from './integrations/gmail';

/** The review address: first CLI argument, else GTM_REVIEW_EMAIL. Empty string when neither is set. */
function reviewAddress(): string {
  const fromArg = process.argv.slice(2).find((a) => !a.startsWith('-'));
  return (fromArg ?? process.env.GTM_REVIEW_EMAIL ?? '').trim();
}

async function main(): Promise<void> {
  const to = reviewAddress();
  if (!to) {
    console.error(
      '❌ No review address. Set GTM_REVIEW_EMAIL in .env or pass one: npm run gmail-smoke -- review@yourdomain.example',
    );
    process.exitCode = 1;
    return;
  }
  if (!googleConfigured()) {
    console.error('❌ Google OAuth env not set — add GOOGLE_OAUTH_CLIENT_ID/SECRET/REFRESH_TOKEN to .env.');
    process.exitCode = 1;
    return;
  }
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();

  const sent = await listSentSince(since);
  console.log(`✅ listSentSince(7d): ${sent.length} message(s)` + (sent[0] ? ` — latest to ${sent[0].to}` : ''));

  const replies = await listRepliesSince(since);
  console.log(`✅ listRepliesSince(7d): ${replies.length} inbound` + (replies.length ? ` — e.g. ${replies.slice(0, 2).map((r) => r.from).join(', ')}` : ''));

  const d = await createDraft({
    to,
    subject: '[GTM Engine smoke test] please delete',
    body: 'This is a GTM Engine smoke-test draft. Nothing was sent. You can delete this draft.',
  });
  console.log(`✅ createDraft OK → draft id ${d.gmailDraftId} (open Gmail → Drafts to confirm, then delete it)`);
}

main().catch((e) => {
  console.error('❌ gmail smoke failed:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
