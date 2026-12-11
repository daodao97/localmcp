import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request } from 'express';

interface RegisteredClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

interface AuthCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  expiresAt: number;
}

interface TokenRecord {
  clientId: string;
  expiresAt: number;
}

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_S = 24 * 60 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CSRF_TTL_MS = 10 * 60 * 1000;

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function extractTokenFromInput(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const segments = parsed.pathname.split('/').filter(Boolean);
      const last = segments.at(-1);
      if (last) return last;
    } catch {}
  }
  return trimmed;
}

export function isValidRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.hash) return false;
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

function renderAuthorizePage(params: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  csrf: string;
  error?: string;
}): string {
  const errBlock = params.error
    ? `<p style="color:#b91c1c;background:#fef2f2;border:1px solid #fecaca;padding:10px 12px;border-radius:6px;margin:0 0 16px;font-size:14px;">${escapeHtml(params.error)}</p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize LocalMCP</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:40px 16px;">
  <main style="max-width:420px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:24px;box-shadow:0 4px 16px rgba(15,23,42,.06);">
    <h1 style="font-size:20px;margin:0 0 8px;">Authorize LocalMCP</h1>
    <p style="font-size:14px;color:#475569;margin:0 0 18px;"><strong>${escapeHtml(params.clientName)}</strong> requests access to your local machine via LocalMCP. Paste your access token or full MCP URL to approve.</p>
    ${errBlock}
    <form method="POST" action="">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="csrf" value="${escapeHtml(params.csrf)}" />
      <label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px;" for="token">Access Token or MCP URL</label>
      <input id="token" name="token" type="password" autocomplete="off" required placeholder="Paste token or https://.../mcp/..." style="width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:6px;font-size:14px;margin-bottom:16px;" />
      <button type="submit" style="width:100%;padding:10px 14px;background:#0f172a;color:#fff;border:none;border-radius:6px;font-size:14px;font-weight:600;cursor:pointer;">Approve Access</button>
    </form>
  </main>
</body>
</html>`;
}

function pruneMap<K, V extends { expiresAt: number }>(map: Map<K, V>, maxEntries: number) {
  const now = Date.now();
  for (const [k, v] of map) {
    if (v.expiresAt <= now) map.delete(k);
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function mountLocalOAuth(app: Express, expectedToken: string) {
  const expectedHash = sha256Hex(expectedToken);
  const clients = new Map<string, RegisteredClient>();
  const codes = new Map<string, AuthCode>();
  const accessTokens = new Map<string, TokenRecord>();
  const refreshTokens = new Map<string, TokenRecord>();
  const csrfTokens = new Map<string, { expiresAt: number }>();

  const originFor = (req: Request): string => {
    if (process.env.LOCALMCP_PUBLIC_URL) {
      try { return new URL(process.env.LOCALMCP_PUBLIC_URL).origin; } catch {}
    }
    const host = req.get('host') || '127.0.0.1';
    return `${req.protocol}://${host}`;
  };

  const urlencoded = express.urlencoded({ extended: false, limit: '32kb' });
  const jsonParser = express.json({ limit: '32kb' });

  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => {
    const origin = originFor(req);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
    });
  });

  app.get('/.well-known/oauth-authorization-server', (req, res) => {
    const origin = originFor(req);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
    });
  });

  app.post('/oauth/register', jsonParser, (req, res) => {
    const body = req.body || {};
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u: unknown) => typeof u === 'string') : [];
    if (!redirectUris.length || redirectUris.length > 10 || !redirectUris.every(isValidRedirectUri)) {
      res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must contain valid https or localhost http URLs' });
      return;
    }
    if (clients.size >= 200) {
      const oldest = clients.keys().next().value;
      if (oldest) clients.delete(oldest);
    }
    const clientId = randomBytes(16).toString('hex');
    const clientName = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : 'MCP Client';
    clients.set(clientId, { clientId, clientName, redirectUris });
    res.status(201).setHeader('Cache-Control', 'no-store').json({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });

  app.get('/oauth/authorize', (req, res) => {
    const responseType = String(req.query.response_type || '');
    const clientId = String(req.query.client_id || '');
    const redirectUri = String(req.query.redirect_uri || '');
    const codeChallenge = String(req.query.code_challenge || '');
    const codeChallengeMethod = String(req.query.code_challenge_method || '');
    const state = String(req.query.state || '');

    const client = clients.get(clientId);
    if (!client || !client.redirectUris.includes(redirectUri)) {
      res.status(400).send('Invalid client_id or redirect_uri');
      return;
    }
    if (responseType !== 'code' || codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      res.status(400).send('response_type=code and PKCE S256 code_challenge are required');
      return;
    }
    pruneMap(csrfTokens, 200);
    const csrf = randomBytes(24).toString('hex');
    csrfTokens.set(csrf, { expiresAt: Date.now() + CSRF_TTL_MS });
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(renderAuthorizePage({ clientName: client.clientName, clientId, redirectUri, codeChallenge, state, csrf }));
  });

  app.post('/oauth/authorize', urlencoded, (req, res) => {
    const origin = originFor(req);
    const reqOrigin = req.headers.origin;
    if (reqOrigin && reqOrigin !== origin) {
      res.status(403).send('Origin not allowed');
      return;
    }
    const body = req.body || {};
    const clientId = String(body.client_id || '');
    const redirectUri = String(body.redirect_uri || '');
    const codeChallenge = String(body.code_challenge || '');
    const state = String(body.state || '');
    const csrf = String(body.csrf || '');
    const submittedToken = extractTokenFromInput(String(body.token || ''));

    const client = clients.get(clientId);
    if (!client || !client.redirectUris.includes(redirectUri) || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      res.status(400).send('Invalid authorization request');
      return;
    }
    const csrfRecord = csrfTokens.get(csrf);
    csrfTokens.delete(csrf);
    if (!csrfRecord || csrfRecord.expiresAt <= Date.now()) {
      res.status(400).send('Authorization form expired; please retry');
      return;
    }

    if (!submittedToken || !safeEqual(sha256Hex(submittedToken), expectedHash)) {
      const nextCsrf = randomBytes(24).toString('hex');
      csrfTokens.set(nextCsrf, { expiresAt: Date.now() + CSRF_TTL_MS });
      res.status(401)
        .setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'")
        .setHeader('Cache-Control', 'no-store')
        .type('html')
        .send(renderAuthorizePage({
          clientName: client.clientName,
          clientId,
          redirectUri,
          codeChallenge,
          state,
          csrf: nextCsrf,
          error: 'Invalid access token. Please check your LocalMCP token and try again.',
        }));
      return;
    }

    pruneMap(codes, 200);
    const code = randomBytes(32).toString('base64url');
    codes.set(code, { clientId, redirectUri, codeChallenge, expiresAt: Date.now() + CODE_TTL_MS });
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', state);
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, target.href);
  });

  app.post('/oauth/token', urlencoded, jsonParser, (req, res) => {
    const body = req.body || {};
    const grantType = String(body.grant_type || '');
    const clientId = String(body.client_id || '');
    res.setHeader('Cache-Control', 'no-store');

    if (grantType === 'authorization_code') {
      const code = String(body.code || '');
      const redirectUri = String(body.redirect_uri || '');
      const codeVerifier = String(body.code_verifier || '');
      const record = codes.get(code);
      codes.delete(code);
      if (!record || record.expiresAt <= Date.now() || record.clientId !== clientId || record.redirectUri !== redirectUri) {
        res.status(400).json({ error: 'invalid_grant' });
        return;
      }
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier) || !safeEqual(sha256Base64Url(codeVerifier), record.codeChallenge)) {
        res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
        return;
      }
    } else if (grantType === 'refresh_token') {
      const refresh = String(body.refresh_token || '');
      const hash = sha256Hex(refresh);
      const record = refreshTokens.get(hash);
      refreshTokens.delete(hash);
      if (!record || record.expiresAt <= Date.now() || (clientId && record.clientId !== clientId)) {
        res.status(400).json({ error: 'invalid_grant' });
        return;
      }
    } else {
      res.status(400).json({ error: 'unsupported_grant_type' });
      return;
    }

    pruneMap(accessTokens, 500);
    pruneMap(refreshTokens, 500);
    const accessToken = randomBytes(32).toString('base64url');
    const nextRefresh = randomBytes(32).toString('base64url');
    accessTokens.set(sha256Hex(accessToken), { clientId, expiresAt: Date.now() + ACCESS_TTL_S * 1000 });
    refreshTokens.set(sha256Hex(nextRefresh), { clientId, expiresAt: Date.now() + REFRESH_TTL_MS });
    res.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: nextRefresh,
    });
  });

  return {
    verifyAccessToken(token: string): boolean {
      if (!token || token.length > 256) return false;
      const hash = sha256Hex(token);
      const record = accessTokens.get(hash);
      if (!record) return false;
      if (record.expiresAt <= Date.now()) {
        accessTokens.delete(hash);
        return false;
      }
      return true;
    },
    wwwAuthenticate(req: Request): string {
      return `Bearer resource_metadata="${originFor(req)}/.well-known/oauth-protected-resource"`;
    },
  };
}
