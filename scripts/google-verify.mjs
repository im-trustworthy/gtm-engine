// google-verify.mjs: confirm the Google OAuth credentials in .env work (Gmail, and the sheet if configured).
// Read-only: it refreshes a token, reads the mailbox profile and the sheet title. It sends nothing.
//
// Run from the repo root:
//   node --env-file=.env scripts/google-verify.mjs
// (Node 20+ loads .env with --env-file. Or export the GOOGLE_OAUTH_* variables and run it without the flag.)

const {
  GOOGLE_OAUTH_CLIENT_ID,
  GOOGLE_OAUTH_CLIENT_SECRET,
  GOOGLE_OAUTH_REFRESH_TOKEN,
  GTM_CRM_SHEET_ID,
} = process.env;

for (const [name, v] of Object.entries({ GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_OAUTH_REFRESH_TOKEN })) {
  if (!v) {
    console.error(`❌ Missing ${name} in .env — add the three lines the setup script printed.`);
    process.exit(1);
  }
}

// 1) Refresh-token → access-token (proves client id/secret + refresh token are valid).
const tokRes = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    client_id: GOOGLE_OAUTH_CLIENT_ID,
    client_secret: GOOGLE_OAUTH_CLIENT_SECRET,
    refresh_token: GOOGLE_OAUTH_REFRESH_TOKEN,
    grant_type: 'refresh_token',
  }),
});
const tok = await tokRes.json();
if (!tok.access_token) {
  console.error('❌ Token refresh FAILED:', tok);
  process.exit(1);
}
console.log('✅ Token refresh OK');
console.log('   scopes:', tok.scope);

// 2) Gmail read access (users.getProfile — read-only).
const prof = await (await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
  headers: { Authorization: `Bearer ${tok.access_token}` },
})).json();
if (prof.emailAddress) {
  console.log(`✅ Gmail OK — ${prof.emailAddress} (${prof.messagesTotal} messages, ${prof.threadsTotal} threads)`);
} else {
  console.error('❌ Gmail check FAILED (is the gmail.modify scope granted?):', prof);
}

// 3) Sheets read access (optional: only when GTM_CRM_SHEET_ID is set and the sheet is shared with this account).
if (GTM_CRM_SHEET_ID) {
  const sheet = await (await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${GTM_CRM_SHEET_ID}?fields=properties.title`,
    { headers: { Authorization: `Bearer ${tok.access_token}` } },
  )).json();
  if (sheet.properties?.title) console.log(`✅ Sheets OK — "${sheet.properties.title}"`);
  else console.error('⚠ Sheets check failed (confirm GTM_CRM_SHEET_ID + that the sheet is shared with you):', sheet);
} else {
  console.log('ℹ GTM_CRM_SHEET_ID not set — skipping the Sheets check (the sheet export is optional).');
}
