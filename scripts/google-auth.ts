/**
 * One-time Google sign-in for potluck sheets. Run: npm run google:auth
 * Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env (a "Desktop app" OAuth client).
 * Prints the GOOGLE_REFRESH_TOKEN line to paste into .env.
 */
import { config as loadDotenv } from 'dotenv';

// .env is the source of truth: it beats leftover variables from the shell or Windows settings.
loadDotenv({ override: true });
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { GOOGLE_SCOPE, GOOGLE_TOKEN_URL } from '../src/google/sheets.js';

const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
if (!clientId || !clientSecret) {
  console.error('Put GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env first (see README → Potluck sheets).');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname !== '/') return void res.writeHead(404).end();
  const code = url.searchParams.get('code');
  if (url.searchParams.get('state') !== state || !code) {
    res.writeHead(400, { 'content-type': 'text/plain' }).end(`Sign-in didn't work: ${url.searchParams.get('error') ?? 'bad state'}`);
    return;
  }
  const r = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: 'authorization_code' }),
  });
  const body = (await r.json()) as { refresh_token?: string; error?: string; error_description?: string };
  if (!body.refresh_token) {
    res.writeHead(500, { 'content-type': 'text/plain' }).end('No refresh token came back. Check the terminal.');
    console.error('\nGoogle said:', body.error ?? r.status, body.error_description ?? '');
  } else {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Done! Go back to the terminal. You can close this tab.');
    console.log('\nAdd this line to your .env, then restart the bot:\n');
    console.log(`GOOGLE_REFRESH_TOKEN=${body.refresh_token}\n`);
  }
  server.close();
});

let redirect = '';
server.listen(0, '127.0.0.1', () => {
  const port = (server.address() as { port: number }).port;
  redirect = `http://127.0.0.1:${port}`;
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: 'code',
    scope: GOOGLE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state,
  }).toString();
  console.log('Open this link, sign in with the Google account that should own the potluck sheets, and allow access:\n');
  console.log(auth.toString());
});
