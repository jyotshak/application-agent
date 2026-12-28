/**
 * One-time Gmail setup — exchanges a Google OAuth consent for a long-lived refresh token
 * so the apply loop can read Greenhouse's emailed verification codes itself.
 *
 * You do the Google sign-in yourself, in your own browser. This script never sees your
 * Google password: it prints a consent URL, you approve read-only Gmail access, Google
 * hands *you* a one-time code, and you paste that back here. The scope is
 * `gmail.readonly` — this cannot send, modify, or delete mail.
 *
 * Before running, create the OAuth client (once, ~3 minutes):
 *   1. https://console.cloud.google.com/projectcreate — make a project (any name).
 *   2. APIs & Services > Library > search "Gmail API" > Enable.
 *   3. APIs & Services > OAuth consent screen > External > fill the required name/email
 *      fields > add yourself under "Test users" (keeps it in testing mode, which is fine).
 *   4. APIs & Services > Credentials > Create credentials > OAuth client ID >
 *      Application type: **Desktop app**.
 *   5. Copy the client ID and secret into .env:
 *        GMAIL_CLIENT_ID=...
 *        GMAIL_CLIENT_SECRET=...
 *
 * Then:
 *   npm run gmail-auth
 *
 * It prints a GMAIL_REFRESH_TOKEN line to add to .env. That token is long-lived; you
 * should not need to repeat this.
 */

import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { GMAIL_SCOPE } from '../apply/gmail.ts';

/**
 * The documented redirect for the Desktop-app client type. Google hands the code to the
 * user on-screen to copy, so nothing needs to listen on a local port.
 */
const REDIRECT_URI = 'urn:ietf:wg:oauth:2.0:oob';

async function main(): Promise<void> {
  const clientId = process.env['GMAIL_CLIENT_ID'];
  const clientSecret = process.env['GMAIL_CLIENT_SECRET'];
  if (!clientId || !clientSecret) {
    throw new Error('Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in .env first — see this file’s header for how to create them.');
  }

  const authUrl =
    'https://accounts.google.com/o/oauth2/v2/auth?' +
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      scope: GMAIL_SCOPE,
      // Both are required to actually get a refresh token back: `offline` requests one at
      // all, and `consent` forces the prompt even if you've approved this client before —
      // without it a repeat run returns only an access token and the script looks broken.
      access_type: 'offline',
      prompt: 'consent',
    }).toString();

  console.log('\n1. Open this URL in your browser and approve read-only Gmail access:\n');
  console.log(authUrl);
  console.log('\n2. Google will show you a one-time code. Paste it below.\n');

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const code = (await rl.question('Code: ')).trim();
  rl.close();
  if (!code) throw new Error('No code entered.');

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: REDIRECT_URI,
      grant_type: 'authorization_code',
    }),
  });

  if (!response.ok) {
    throw new Error(`Token exchange failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
  }
  const body = (await response.json()) as { refresh_token?: string };
  if (!body.refresh_token) {
    throw new Error('Google returned no refresh_token. Re-run — the consent prompt must appear for one to be issued.');
  }

  console.log('\nDone. Add this line to your .env:\n');
  console.log(`GMAIL_REFRESH_TOKEN=${body.refresh_token}\n`);
  console.log('Then restart the API server and codes will be read automatically.');
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
