import { Assembly, frames, parseFrame } from '../src/relay-protocol';

interface Env { RELAY: DurableObjectNamespace; MCP_TOKEN_HASH?: string; AGENT_TOKEN_HASH?: string }

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_S = 24 * 60 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CSRF_TTL_MS = 10 * 60 * 1000;

const json = (data: unknown, status = 200, extraHeaders?: Record<string, string>) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...extraHeaders } });

const sha256Bytes = async (value: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
const sha256 = async (value: string) => Array.from(await sha256Bytes(value), b => b.toString(16).padStart(2, '0')).join('');
const sha256Base64Url = async (value: string) => {
  const bytes = await sha256Bytes(value);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function authorized(token: string, expected?: string) {
  if (!expected || !/^[a-f0-9]{64}$/.test(expected) || token.length > 256) return false;
  return safeEqual(await sha256(token), expected);
}

function randomHex(bytes = 32) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  return Array.from(data, b => b.toString(16).padStart(2, '0')).join('');
}

function randomBase64Url(bytes = 32) {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  let binary = '';
  for (const b of data) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function escapeHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function extractTokenFromInput(input: string) {
  const trimmed = input.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const last = parsed.pathname.split('/').filter(Boolean).at(-1);
      if (last) return last;
    } catch {}
  }
  return trimmed;
}

function isValidRedirectUri(uri: string) {
  try {
    const parsed = new URL(uri);
    if (parsed.hash) return false;
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch { return false; }
}

function renderAuthorizePage(params: { clientName: string; clientId: string; redirectUri: string; codeChallenge: string; state: string; csrf: string; error?: string }) {
  const errBlock = params.error
    ? `<p style="color:#b91c1c;background:#fef2f2;border:1px solid #fecaca;padding:10px 12px;border-radius:6px;margin:0 0 16px;font-size:14px;">${escapeHtml(params.error)}</p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>Authorize LocalMCP</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:40px 16px;">
  <main style="max-width:420px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:24px;box-shadow:0 4px 16px rgba(15,23,42,.06);">
    <h1 style="font-size:20px;margin:0 0 8px;">Authorize LocalMCP</h1>
    <p style="font-size:14px;color:#475569;margin:0 0 18px;"><strong>${escapeHtml(params.clientName)}</strong> requests access to your local machine via LocalMCP. Paste your MCP URL or access token to approve.</p>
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

async function bodyText(request: Request, limit: number) {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel(); throw new Error('Request too large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(bytes);
}

function relay(env: Env, deviceId: string) { return env.RELAY.get(env.RELAY.idFromName(deviceId)); }

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz' && request.method === 'GET') {
      return json({ ok: true, service: 'localmcp-relay', registration: true, oauth: true });
    }

    // OAuth 2.1 Discovery (RFC 9728 & RFC 8414) scoped per device.
    const prmMatch = /^\/\.well-known\/oauth-protected-resource\/mcp\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (prmMatch && request.method === 'GET') {
      const deviceId = prmMatch[1];
      return json({
        resource: `${url.origin}/mcp/${deviceId}`,
        authorization_servers: [`${url.origin}/oauth/${deviceId}`],
        bearer_methods_supported: ['header'],
      });
    }
    const asmMatch = /^\/(?:\.well-known\/oauth-authorization-server\/oauth\/([0-9a-f-]{36})|oauth\/([0-9a-f-]{36})\/\.well-known\/oauth-authorization-server)$/.exec(url.pathname);
    if (asmMatch && request.method === 'GET') {
      const deviceId = asmMatch[1] || asmMatch[2];
      return json({
        issuer: `${url.origin}/oauth/${deviceId}`,
        authorization_endpoint: `${url.origin}/oauth/${deviceId}/authorize`,
        token_endpoint: `${url.origin}/oauth/${deviceId}/token`,
        registration_endpoint: `${url.origin}/oauth/${deviceId}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
      });
    }

    // Device-scoped OAuth endpoints.
    const oauthMatch = /^\/oauth\/([0-9a-f-]{36})\/(register|authorize|token)$/.exec(url.pathname);
    if (oauthMatch) {
      const [, deviceId, action] = oauthMatch;
      const reqOrigin = request.headers.get('Origin');
      if (action === 'authorize' && request.method === 'POST' && reqOrigin && reqOrigin !== url.origin) {
        return json({ error: 'Origin not allowed' }, 403);
      }
      if (action !== 'authorize' && reqOrigin) return json({ error: 'Origin not allowed' }, 403);
      const internal = new URL(`https://relay.internal/oauth/${action}`);
      internal.search = url.search;
      const headers = new Headers();
      const ct = request.headers.get('Content-Type');
      if (ct) headers.set('Content-Type', ct);
      const body = request.method === 'POST' ? await bodyText(request, 32 * 1024).catch(() => null) : undefined;
      if (request.method === 'POST' && body === null) return json({ error: 'Request too large' }, 400);
      return relay(env, deviceId).fetch(new Request(internal.href, { method: request.method, headers, body, redirect: 'manual' }));
    }

    if (request.headers.has('Origin')) return json({ error: 'Origin not allowed' }, 403);

    if (url.pathname === '/register' && request.method === 'POST') {
      const deviceId = crypto.randomUUID(), agentToken = randomHex(), mcpToken = randomHex();
      const r = await relay(env, deviceId).fetch(new Request('https://relay.internal/register', {
        method: 'POST',
        headers: { 'x-agent-hash': await sha256(agentToken), 'x-mcp-hash': await sha256(mcpToken) },
      }));
      if (!r.ok) return json({ error: 'Registration failed' }, 500);
      return json({
        deviceId,
        agentToken,
        mcpToken,
        workerUrl: url.origin,
        mcpUrl: `${url.origin}/mcp/${deviceId}/${mcpToken}`,
        oauthUrl: `${url.origin}/mcp/${deviceId}`,
      }, 201);
    }

    const agentMatch = /^\/agent\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (agentMatch) {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return json({ error: 'WebSocket required' }, 426);
      const token = request.headers.get('Authorization')?.replace(/^Bearer /, '') || '';
      return relay(env, agentMatch[1]).fetch(new Request('https://relay.internal/agent', {
        headers: { Upgrade: 'websocket', 'x-localmcp-agent-token': token },
      }));
    }

    // OAuth-authenticated device MCP endpoint (no secret token in URL).
    const mcpOAuthMatch = /^\/mcp\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (mcpOAuthMatch) {
      const deviceId = mcpOAuthMatch[1];
      const resourceMetadata = `${url.origin}/.well-known/oauth-protected-resource/mcp/${deviceId}`;
      const authHeader = request.headers.get('Authorization') || '';
      const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      if (!bearerToken) {
        return json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': `Bearer resource_metadata="${resourceMetadata}"` });
      }
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
      if (!request.headers.get('Content-Type')?.toLowerCase().includes('application/json')) return json({ error: 'JSON required' }, 415);
      let body: string;
      try { body = await bodyText(request, 2 * 1024 * 1024); JSON.parse(body); } catch { return json({ error: 'Invalid JSON or body exceeds 2 MiB' }, 400); }
      const headers = new Headers({
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'x-localmcp-oauth-bearer': bearerToken,
        'x-localmcp-resource-metadata': resourceMetadata,
      });
      const version = request.headers.get('MCP-Protocol-Version');
      if (version) headers.set('MCP-Protocol-Version', version);
      return relay(env, deviceId).fetch(new Request('https://relay.internal/mcp', { method: 'POST', headers, body }));
    }

    const mcpMatch = /^\/mcp\/([0-9a-f-]{36})\/([a-f0-9]{64})$/.exec(url.pathname);
    if (mcpMatch) {
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
      if (!request.headers.get('Content-Type')?.toLowerCase().includes('application/json')) return json({ error: 'JSON required' }, 415);
      let body: string;
      try { body = await bodyText(request, 2 * 1024 * 1024); JSON.parse(body); } catch { return json({ error: 'Invalid JSON or body exceeds 2 MiB' }, 400); }
      const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'x-localmcp-mcp-token': mcpMatch[2] });
      const version = request.headers.get('MCP-Protocol-Version');
      if (version) headers.set('MCP-Protocol-Version', version);
      return relay(env, mcpMatch[1]).fetch(new Request('https://relay.internal/mcp', { method: 'POST', headers, body }));
    }

    // Legacy single-user self-hosted routes.
    const bearer = request.headers.get('Authorization')?.replace(/^Bearer /, '') || '';
    if (url.pathname === '/agent') {
      if (!await authorized(bearer, env.AGENT_TOKEN_HASH)) return new Response(null, { status: 404 });
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return json({ error: 'WebSocket required' }, 426);
      return relay(env, 'local').fetch(new Request('https://relay.internal/agent', { headers: { Upgrade: 'websocket', 'x-localmcp-legacy': '1' } }));
    }
    const legacy = /^\/mcp(?:\/([a-f0-9]{64}))?$/.exec(url.pathname);
    if (!legacy || !await authorized(legacy[1] || bearer, env.MCP_TOKEN_HASH)) return new Response(null, { status: 404 });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    let body: string;
    try { body = await bodyText(request, 2 * 1024 * 1024); JSON.parse(body); } catch { return json({ error: 'Invalid JSON or body exceeds 2 MiB' }, 400); }
    const headers = new Headers({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'x-localmcp-legacy': '1' });
    const version = request.headers.get('MCP-Protocol-Version');
    if (version) headers.set('MCP-Protocol-Version', version);
    return relay(env, 'local').fetch(new Request('https://relay.internal/mcp', { method: 'POST', headers, body }));
  },
};

interface Pending { socket: WebSocket; assembly: Assembly; resolve: (response: Response) => void; timer: ReturnType<typeof setTimeout> }
interface StoredClient { clientId: string; clientName: string; redirectUris: string[] }
interface StoredCode { clientId: string; redirectUri: string; codeChallenge: string; expiresAt: number }
interface StoredToken { clientId: string; expiresAt: number }

export class McpRelay {
  private pending = new Map<string, Pending>();
  constructor(private ctx: DurableObjectState) { ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); }

  private async handleOAuth(request: Request, url: URL): Promise<Response> {
    const mcpHash = await this.ctx.storage.get<string>('mcpHash');
    if (!mcpHash) return json({ error: 'Device not registered' }, 404);

    if (url.pathname === '/oauth/register' && request.method === 'POST') {
      let body: any;
      try { body = JSON.parse(await request.text()); } catch { return json({ error: 'invalid_client_metadata' }, 400); }
      const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.filter((u: unknown) => typeof u === 'string') : [];
      if (!redirectUris.length || redirectUris.length > 10 || !redirectUris.every(isValidRedirectUri)) {
        return json({ error: 'invalid_redirect_uri' }, 400);
      }
      const clientId = randomHex(16);
      const clientName = typeof body?.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : 'MCP Client';
      const client: StoredClient = { clientId, clientName, redirectUris };
      await this.ctx.storage.put(`oauth:client:${clientId}`, client);
      return json({
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }, 201);
    }

    if (url.pathname === '/oauth/authorize' && request.method === 'GET') {
      const responseType = url.searchParams.get('response_type') || '';
      const clientId = url.searchParams.get('client_id') || '';
      const redirectUri = url.searchParams.get('redirect_uri') || '';
      const codeChallenge = url.searchParams.get('code_challenge') || '';
      const codeChallengeMethod = url.searchParams.get('code_challenge_method') || '';
      const state = url.searchParams.get('state') || '';
      const client = await this.ctx.storage.get<StoredClient>(`oauth:client:${clientId}`);
      if (!client || !client.redirectUris.includes(redirectUri)) return new Response('Invalid client_id or redirect_uri', { status: 400 });
      if (responseType !== 'code' || codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
        return new Response('response_type=code and PKCE S256 code_challenge are required', { status: 400 });
      }
      const csrf = randomHex(24);
      await this.ctx.storage.put(`oauth:csrf:${csrf}`, Date.now() + CSRF_TTL_MS);
      return new Response(renderAuthorizePage({ clientName: client.clientName, clientId, redirectUri, codeChallenge, state, csrf }), {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
        },
      });
    }

    if (url.pathname === '/oauth/authorize' && request.method === 'POST') {
      const form = new URLSearchParams(await request.text());
      const clientId = form.get('client_id') || '';
      const redirectUri = form.get('redirect_uri') || '';
      const codeChallenge = form.get('code_challenge') || '';
      const state = form.get('state') || '';
      const csrf = form.get('csrf') || '';
      const submittedToken = extractTokenFromInput(form.get('token') || '');
      const client = await this.ctx.storage.get<StoredClient>(`oauth:client:${clientId}`);
      if (!client || !client.redirectUris.includes(redirectUri) || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
        return new Response('Invalid authorization request', { status: 400 });
      }
      const csrfExp = await this.ctx.storage.get<number>(`oauth:csrf:${csrf}`);
      await this.ctx.storage.delete(`oauth:csrf:${csrf}`);
      if (!csrfExp || csrfExp <= Date.now()) return new Response('Authorization form expired; please retry', { status: 400 });

      if (!await authorized(submittedToken, mcpHash)) {
        const nextCsrf = randomHex(24);
        await this.ctx.storage.put(`oauth:csrf:${nextCsrf}`, Date.now() + CSRF_TTL_MS);
        return new Response(renderAuthorizePage({
          clientName: client.clientName,
          clientId,
          redirectUri,
          codeChallenge,
          state,
          csrf: nextCsrf,
          error: 'Invalid access token. Please check your LocalMCP token and try again.',
        }), {
          status: 401,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
          },
        });
      }

      const code = randomBase64Url(32);
      const codeRecord: StoredCode = { clientId, redirectUri, codeChallenge, expiresAt: Date.now() + CODE_TTL_MS };
      await this.ctx.storage.put(`oauth:code:${await sha256(code)}`, codeRecord);
      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      if (state) target.searchParams.set('state', state);
      return new Response(null, { status: 302, headers: { Location: target.href, 'Cache-Control': 'no-store' } });
    }

    if (url.pathname === '/oauth/token' && request.method === 'POST') {
      const raw = await request.text();
      const ct = request.headers.get('Content-Type')?.toLowerCase() || '';
      let params: Record<string, string> = {};
      if (ct.includes('application/json')) {
        try { params = JSON.parse(raw) || {}; } catch { return json({ error: 'invalid_request' }, 400); }
      } else {
        for (const [k, v] of new URLSearchParams(raw)) params[k] = v;
      }
      const grantType = String(params.grant_type || '');
      const clientId = String(params.client_id || '');
      let tokenClientId = clientId;

      if (grantType === 'authorization_code') {
        const code = String(params.code || '');
        const redirectUri = String(params.redirect_uri || '');
        const codeVerifier = String(params.code_verifier || '');
        const codeKey = `oauth:code:${await sha256(code)}`;
        const record = await this.ctx.storage.get<StoredCode>(codeKey);
        await this.ctx.storage.delete(codeKey);
        if (!record || record.expiresAt <= Date.now() || record.clientId !== clientId || record.redirectUri !== redirectUri) {
          return json({ error: 'invalid_grant' }, 400);
        }
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier) || !safeEqual(await sha256Base64Url(codeVerifier), record.codeChallenge)) {
          return json({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
        }
        tokenClientId = record.clientId;
      } else if (grantType === 'refresh_token') {
        const refresh = String(params.refresh_token || '');
        const refreshKey = `oauth:refresh:${await sha256(refresh)}`;
        const record = await this.ctx.storage.get<StoredToken>(refreshKey);
        await this.ctx.storage.delete(refreshKey);
        if (!record || record.expiresAt <= Date.now() || (clientId && record.clientId !== clientId)) {
          return json({ error: 'invalid_grant' }, 400);
        }
        tokenClientId = record.clientId;
      } else {
        return json({ error: 'unsupported_grant_type' }, 400);
      }

      const accessToken = randomBase64Url(32);
      const nextRefresh = randomBase64Url(32);
      await this.ctx.storage.put(`oauth:access:${await sha256(accessToken)}`, { clientId: tokenClientId, expiresAt: Date.now() + ACCESS_TTL_S * 1000 } satisfies StoredToken);
      await this.ctx.storage.put(`oauth:refresh:${await sha256(nextRefresh)}`, { clientId: tokenClientId, expiresAt: Date.now() + REFRESH_TTL_MS } satisfies StoredToken);
      return json({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TTL_S,
        refresh_token: nextRefresh,
      });
    }

    return new Response(null, { status: 405 });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/oauth/')) return this.handleOAuth(request, url);
    if (url.pathname === '/register') {
      const agentHash = request.headers.get('x-agent-hash'), mcpHash = request.headers.get('x-mcp-hash');
      if (!agentHash || !mcpHash) return json({ error: 'Invalid registration' }, 400);
      await this.ctx.storage.put({ agentHash, mcpHash });
      return json({ ok: true });
    }
    const legacy = request.headers.get('x-localmcp-legacy') === '1';
    if (url.pathname === '/agent') {
      if (!legacy) {
        const expected = await this.ctx.storage.get<string>('agentHash');
        if (!await authorized(request.headers.get('x-localmcp-agent-token') || '', expected)) return new Response(null, { status: 404 });
      }
      if (this.ctx.getWebSockets('agent').length) return json({ error: 'An agent is already connected' }, 409);
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], ['agent']);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (!legacy) {
      const oauthBearer = request.headers.get('x-localmcp-oauth-bearer');
      const expected = await this.ctx.storage.get<string>('mcpHash');
      if (oauthBearer !== null) {
        let ok = await authorized(oauthBearer, expected);
        if (!ok && oauthBearer.length <= 256) {
          const accessKey = `oauth:access:${await sha256(oauthBearer)}`;
          const record = await this.ctx.storage.get<StoredToken>(accessKey);
          if (record && record.expiresAt > Date.now()) ok = true;
          else if (record) await this.ctx.storage.delete(accessKey);
        }
        if (!ok) {
          const meta = request.headers.get('x-localmcp-resource-metadata') || '';
          return json({ error: 'unauthorized' }, 401, meta ? { 'WWW-Authenticate': `Bearer resource_metadata="${meta}"` } : undefined);
        }
      } else {
        if (!await authorized(request.headers.get('x-localmcp-mcp-token') || '', expected)) return new Response(null, { status: 404 });
      }
    }
    const socket = this.ctx.getWebSockets('agent')[0];
    if (!socket) return json({ error: 'Local agent offline. Start localmcp.' }, 503);
    if (this.pending.size) return json({ error: 'Local agent busy. Do not automatically retry write operations.' }, 429);
    const id = crypto.randomUUID(), body = await request.text();
    return new Promise<Response>(resolve => {
      const timer = setTimeout(() => this.finish(id, json({ error: 'Local execution timed out; outcome may be unknown.' }, 504)), 130000);
      this.pending.set(id, { socket, assembly: new Assembly(), resolve, timer });
      try {
        for (const frame of frames(id, { body, protocolVersion: request.headers.get('MCP-Protocol-Version') })) socket.send(frame);
      } catch {
        this.finish(id, json({ error: 'Agent connection lost; outcome may be unknown.' }, 502));
      }
    });
  }

  private finish(id: string, response: Response) {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    pending.resolve(response);
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    try {
      if (typeof message !== 'string') throw new Error('Text frames required');
      const frame = parseFrame(message), pending = this.pending.get(frame.id);
      if (!pending || pending.socket !== socket) return;
      const complete = pending.assembly.push(frame);
      if (!complete) return;
      const data = complete.value as { status: number; body: string };
      if (!data || !Number.isInteger(data.status) || typeof data.body !== 'string') throw new Error('Invalid agent response');
      if (![202, 204, 205, 304].includes(data.status)) JSON.parse(data.body);
      this.finish(frame.id, new Response([204, 205, 304].includes(data.status) ? null : data.body, { status: data.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }));
    } catch {
      socket.close(1008, 'Invalid relay response');
      this.failSocket(socket);
    }
  }

  private failSocket(socket: WebSocket) {
    for (const [id, p] of this.pending) {
      if (p.socket === socket) this.finish(id, json({ error: 'Local agent disconnected; execution outcome may be unknown.' }, 502));
    }
  }

  webSocketClose(socket: WebSocket) { this.failSocket(socket); try { socket.close(1000, 'Closed'); } catch {} }
  webSocketError(socket: WebSocket) { this.failSocket(socket); try { socket.close(1011, 'Connection failed'); } catch {} }
}
