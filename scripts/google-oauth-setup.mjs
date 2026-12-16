// google-oauth-setup.mjs: one-time Google consent that produces the OAuth refresh token GTM Engine uses.
//
// Prerequisite: an OAuth client of type "Desktop app" in your own Google Cloud project, with the Gmail,
// Sheets and Drive APIs enabled.
//
// Usage: put the client's id and secret in .env, then run from the repo root:
//   GOOGLE_OAUTH_CLIENT_ID=<your-client-id>.apps.googleusercontent.com
//   GOOGLE_OAUTH_CLIENT_SECRET=<your-client-secret>
//
//   node --env-file=.env scripts/google-oauth-setup.mjs
//
// Sign in as the mailbox the drafts should land in (GTM_REVIEW_EMAIL). The script opens the consent page;
// after you allow access it prints the three GOOGLE_OAUTH_* lines for your .env.
// No dependencies (Node 18+ built-ins). It runs locally; never commit what it prints.
//
// Scopes requested:
//   gmail.modify    lets the engine create drafts and read replies. Google's scope would also allow
//                   sending; the engine never sends, which is enforced in code and by
//                   src/safety/never-send.test.ts.
//   spreadsheets    used only by the optional sheet export (GTM_CRM_SHEET_ID).
//   drive.readonly  used only by the optional meeting-transcript module (GTM_DRIVE_TRANSCRIPTS_ENABLED).

import http from 'node:http';
import { exec } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error(
    'Missing GOOGLE_OAUTH_CLIENT_ID or GOOGLE_OAUTH_CLIENT_SECRET.\n' +
      'Add both to .env (from a "Desktop app" OAuth client), then run from the repo root:\n' +
      '  node --env-file=.env scripts/google-oauth-setup.mjs',
  );
  process.exit(1);
}

const PORT = 53682;
// Loopback only: the callback server listens on 127.0.0.1, so nothing else on the network can reach it.
const REDIRECT = `http://127.0.0.1:${PORT}`;
// `state` ties the callback to this run, so a redirect this script did not start is refused.
const STATE = randomBytes(24).toString('base64url');
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive.readonly', // optional meeting-transcript context for the AE
].join(' ');

const authUrl =
  'https://accounts.google.com/o/oauth2/v2/auth?' +
  new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    response_type: 'code',
    scope: SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    state: STATE,
  }).toString();

const server = http.createServer(async (req, res) => {
  const params = new URL(req.url, REDIRECT).searchParams;
  const code = params.get('code');
  if (!code) {
    res.end('Waiting for Google redirect…');
    return;
  }
  if (params.get('state') !== STATE) {
    res.statusCode = 400;
    res.end('This response does not belong to this sign-in. Run the script again.');
    return;
  }
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT,
        grant_type: 'authorization_code',
      }),
    });
    const tok = await r.json();
    res.end('Done — close this tab and return to the terminal.');
    if (tok.refresh_token) {
      console.log('\n✅ Put these in your .env (the first two are already there):\n');
      console.log(`GOOGLE_OAUTH_CLIENT_ID=${CLIENT_ID}`);
      console.log(`GOOGLE_OAUTH_CLIENT_SECRET=${CLIENT_SECRET}`);
      console.log(`GOOGLE_OAUTH_REFRESH_TOKEN=${tok.refresh_token}\n`);
    } else {
      console.error('\n⚠ No refresh_token in the response:', tok);
      console.error('Fix: revoke at https://myaccount.google.com/permissions, then re-run this script.');
    }
  } catch (e) {
    console.error('Token exchange failed:', e);
  } finally {
    server.close();
    process.exit(0);
  }
});

// The command that opens a URL in the default browser on this platform.
const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';

server.listen(PORT, '127.0.0.1', () => {
  console.log('Opening the Google consent page in your browser.');
  console.log('If it does not open, paste this URL manually:\n\n' + authUrl + '\n');
  exec(`${opener} "${authUrl}"`, () => {}); // a missing opener is fine: the URL is printed above
});
