import { readFileSync } from 'fs';
import { createServer } from 'http';
import { randomBytes, createHash } from 'crypto';

const clientFile = process.argv[2];

if (!clientFile) {
  console.error('Usage: node gmail-oauth.mjs /path/to/client_secret.json');
  process.exit(1);
}

const config = JSON.parse(readFileSync(clientFile, 'utf8'));
const client = config.installed;

if (!client?.client_id) {
  console.error('Expected a Google OAuth Desktop App client JSON.');
  process.exit(1);
}

const verifier = randomBytes(48).toString('base64url');
const challenge = createHash('sha256')
  .update(verifier)
  .digest('base64url');

const state = randomBytes(24).toString('hex');

const server = createServer(async (req, res) => {
  const callbackUrl = new URL(req.url, 'http://127.0.0.1');

  if (callbackUrl.pathname !== '/callback') {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  if (callbackUrl.searchParams.get('state') !== state) {
    res.writeHead(400);
    res.end('Invalid state');
    server.close();
    return;
  }

  const code = callbackUrl.searchParams.get('code');

  if (!code) {
    res.writeHead(400);
    res.end('Authorization code missing');
    server.close();
    return;
  }

  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: client.client_id,
        client_secret: client.client_secret,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri,
      }),
    });

    const tokens = await tokenResponse.json();

    if (!tokenResponse.ok) {
      console.error(tokens);
      res.writeHead(500);
      res.end('Token exchange failed. Check terminal.');
      server.close();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Authorization successful. You can close this tab.');

    console.log('\nGMAIL_REFRESH_TOKEN:\n');
    console.log(tokens.refresh_token ?? 'NO REFRESH TOKEN RETURNED');

    server.close();
  } catch (err) {
    console.error(err);
    res.writeHead(500);
    res.end('Unexpected error');
    server.close();
  }
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;

  globalThis.redirect_uri = `http://127.0.0.1:${port}/callback`;

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');

  authUrl.search = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/gmail.readonly',
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });

  console.log('\nOpen this URL in your browser:\n');
  console.log(authUrl.toString());
  console.log('\nWaiting for Google authorization...');
});
