import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import express from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Workspace } from '../src/workspace.js';
import { loadSkills } from '../src/skills/loader.js';
import { loadInstructions } from '../src/instructions.js';
import { AuditLogger } from '../src/audit.js';
import { config } from '../src/config.js';

async function temp(t: any) {
  const root = await mkdtemp(join(tmpdir(), 'localmcp-enh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('read-only mode exposes only read-only tools and blocks writes, shell and external execution', async t => {
  const root = await temp(t);
  await writeFile(join(root, 'note.txt'), 'safe content');
  const cfgPath = join(root, 'localmcp.json');
  await writeFile(cfgPath, JSON.stringify({
    workspaces: { main: root },
    defaultWorkspace: 'main',
    features: { files: true, shell: true, processes: true },
  }));

  const client = new Client({ name: 'ro-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/index.js'), 'stdio', '--read-only'],
    env: { LOCALMCP_CONFIG: cfgPath },
    stderr: 'pipe',
  });
  await client.connect(transport);
  t.after(() => client.close());

  const tools = await client.listTools();
  assert.equal(tools.tools.length, 6);
  assert.ok(tools.tools.every(tool => tool.annotations?.readOnlyHint === true));
  for (const forbidden of ['write_file', 'edit_file', 'manage_path', 'run_command', 'manage_process', 'call_mcp_tool']) {
    assert.ok(!tools.tools.some(tool => tool.name === forbidden), `${forbidden} must not be exposed`);
    const res: any = await client.callTool({ name: forbidden, arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /read-only/i);
  }

  const info: any = await client.callTool({ name: 'workspace_info', arguments: {} });
  const parsedInfo = JSON.parse(info.content[0].text);
  assert.equal(parsedInfo.readOnly, true);
  assert.equal(parsedInfo.shell, false);
  assert.equal(parsedInfo.processes, false);
  assert.equal(parsedInfo.workspaces.length, 1);

  const listed: any = await client.callTool({ name: 'list_files', arguments: { stat: true, path: 'note.txt' } });
  assert.equal(JSON.parse(listed.content[0].text).type, 'file');
  const ranged: any = await client.callTool({ name: 'read_file', arguments: { path: 'note.txt', startLine: 1, endLine: 1 } });
  assert.equal(JSON.parse(ranged.content[0].text).content, 'safe content');
  const readRes: any = await client.callTool({ name: 'read_file', arguments: { path: 'note.txt' } });
  assert.equal(readRes.isError, undefined);
  assert.equal(JSON.parse(readRes.content[0].text).content, 'safe content');
});

test('audit logger records safe metadata without leaking contents and rotates on size limit', async t => {
  const root = await temp(t);
  const auditPath = join(root, 'audit.jsonl');
  const cfgPath = join(root, 'localmcp.json');
  await writeFile(cfgPath, JSON.stringify({
    workspaces: { main: root },
    defaultWorkspace: 'main',
    features: { files: true, shell: false },
    audit: { enabled: true, path: auditPath, maxBytes: 4096 },
  }));

  const client = new Client({ name: 'audit-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/index.js'), 'stdio'],
    env: { LOCALMCP_CONFIG: cfgPath },
    stderr: 'pipe',
  });
  await client.connect(transport);
  t.after(() => client.close());

  await client.callTool({ name: 'write_file', arguments: { path: 'secret.txt', content: 'TOP_SECRET_VALUE_12345' } });
  await client.callTool({ name: 'read_file', arguments: { path: '../escape' } });
  await client.close();

  const raw = await readFile(auditPath, 'utf8');
  assert.ok(!raw.includes('TOP_SECRET_VALUE_12345'), 'Audit log must never contain file content');
  const lines = raw.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].tool, 'write_file');
  assert.equal(lines[0].ok, true);
  assert.equal(lines[0].summary.path, 'secret.txt');
  assert.equal(lines[1].tool, 'read_file');
  assert.equal(lines[1].ok, false);
  assert.match(lines[1].error, /outside workspace/i);

  // Unit test size rotation directly.
  const rotPath = join(root, 'rot.jsonl');
  const logger = new AuditLogger({ enabled: true, path: rotPath, maxBytes: 4096 });
  for (let i = 0; i < 40; i++) {
    logger.log({ ts: new Date().toISOString(), tool: 'read_file', ok: true, durationMs: 1, summary: { path: `file-${i}-${'x'.repeat(80)}.txt` } });
  }
  await logger.flush();
  const rotated = await readFile(`${rotPath}.1`, 'utf8');
  assert.ok(rotated.length > 0);
});

test('multi-dir skill loader parses YAML frontmatter and instructions load into MCP server initialize', async t => {
  const root = await temp(t);
  const primary = join(root, 'primary-skills');
  const extra = join(root, 'extra-skills');
  await mkdir(join(primary, 'shared'), { recursive: true });
  await mkdir(join(extra, 'shared'), { recursive: true });
  await mkdir(join(extra, 'eco'), { recursive: true });

  await writeFile(join(primary, 'shared', 'SKILL.md'), '---\nname: shared\ndescription: Primary override\n---\n# Shared\nPrimary body.');
  await writeFile(join(extra, 'shared', 'SKILL.md'), '---\ndescription: Should be shadowed\n---\nSecondary body.');
  await writeFile(join(extra, 'eco', 'SKILL.md'), '---\nname: eco\ndescription: "Ecosystem skill"\n---\n# Eco\nEco body.');

  const skills = await loadSkills([primary, extra]);
  assert.deepEqual(skills.map(s => ({ name: s.name, description: s.description })), [
    { name: 'shared', description: 'Primary override' },
    { name: 'eco', description: 'Ecosystem skill' },
  ]);

  const guideFile = join(root, 'AGENTS.md');
  await writeFile(guideFile, '# Rules\nAlways run tests before merging.');
  const loaded = await loadInstructions({ text: 'Global preamble', files: [guideFile], discover: false, maxBytes: 4096 }, root, skills);
  assert.ok(loaded.text?.includes('Global preamble'));
  assert.ok(loaded.text?.includes('Always run tests before merging.'));
  assert.ok(loaded.text?.includes('eco: Ecosystem skill'));
  assert.equal(loaded.files.length, 1);

  const cfgPath = join(root, 'localmcp.json');
  await writeFile(cfgPath, JSON.stringify({
    workspaces: { main: root },
    features: { shell: false },
    skills: { dir: primary, dirs: [extra] },
    instructions: { text: 'Follow workspace guide.', files: [guideFile] },
  }));
  const client = new Client({ name: 'inst-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/index.js'), 'stdio'],
    env: { LOCALMCP_CONFIG: cfgPath },
    stderr: 'pipe',
  });
  await client.connect(transport);
  t.after(() => client.close());
  const serverInstructions = client.getInstructions() || '';
  assert.ok(serverInstructions.includes('Follow workspace guide.'));
  assert.ok(serverInstructions.includes('Always run tests before merging.'));
  assert.ok(serverInstructions.includes('shared: Primary override'));
});

test('workspace search supports both rg JSON acceleration and JS fallback identically', async t => {
  const root = await temp(t);
  const ws = new Workspace(root);
  await ws.write('src/hello.txt', 'alpha\n中文 needle here\nomega', false);
  await ws.write('src/other.ts', 'export const x = 1;', false);

  // 1. Explicit JS fallback path.
  const prevRg = process.env.LOCALMCP_RG_BIN;
  process.env.LOCALMCP_RG_BIN = '0';
  try {
    const jsFound = await ws.findFiles('.', '*.ts', 10);
    assert.deepEqual(jsFound.matches, ['src/other.ts']);
    const jsSearch = await ws.search('.', 'needle', false, false, 10, 1);
    assert.equal(jsSearch.matches.length, 1);
    assert.equal(jsSearch.matches[0].path, 'src/hello.txt');
    assert.equal(jsSearch.matches[0].line, 2);
    assert.equal(jsSearch.matches[0].column, 4);
    assert.deepEqual(jsSearch.matches[0].before, ['alpha']);
    assert.deepEqual(jsSearch.matches[0].after, ['omega']);
  } finally {
    if (prevRg === undefined) delete process.env.LOCALMCP_RG_BIN;
    else process.env.LOCALMCP_RG_BIN = prevRg;
  }

  // 2. Mock rg binary exercising rg --files and rg --json parsing + boundary check.
  const fakeRg = join(root, 'fake-rg.mjs');
  await writeFile(fakeRg, `#!/usr/bin/env node
import { join } from 'node:path';
const args = process.argv.slice(2);
const target = args[args.length - 1];
if (args.includes('--files')) {
  console.log(join(target, 'src/other.ts'));
  console.log('/outside/should-be-ignored.ts');
  process.exit(0);
}
const file = join(target, 'src/hello.txt');
const emit = obj => console.log(JSON.stringify(obj));
emit({ type: 'begin', data: { path: { text: file } } });
emit({ type: 'context', data: { line_number: 1, lines: { text: 'alpha\\n' } } });
// UTF-8 byte offset of 'needle' in '中文 needle here' is 7 (3+3+1), JS char index is 3 -> column 4.
emit({ type: 'match', data: { line_number: 2, lines: { text: '中文 needle here\\n' }, submatches: [{ start: 7, end: 13 }] } });
emit({ type: 'context', data: { line_number: 3, lines: { text: 'omega\\n' } } });
emit({ type: 'end', data: { path: { text: file } } });
process.exit(0);
`);
  await chmod(fakeRg, 0o755);

  process.env.LOCALMCP_RG_BIN = fakeRg;
  try {
    const rgFound = await ws.findFiles('.', '*.ts', 10);
    assert.deepEqual(rgFound.matches, ['src/other.ts']);
    const rgSearch = await ws.search('.', 'needle', false, false, 10, 1);
    assert.equal(rgSearch.matches.length, 1);
    assert.equal(rgSearch.matches[0].path, 'src/hello.txt');
    assert.equal(rgSearch.matches[0].line, 2);
    assert.equal(rgSearch.matches[0].column, 4);
    assert.deepEqual(rgSearch.matches[0].before, ['alpha']);
    assert.deepEqual(rgSearch.matches[0].after, ['omega']);
  } finally {
    if (prevRg === undefined) delete process.env.LOCALMCP_RG_BIN;
    else process.env.LOCALMCP_RG_BIN = prevRg;
  }
});

test('external remote HTTP MCP server connects through gateway with custom headers', async t => {
  const root = await temp(t);
  const app = express();
  app.use(express.json());
  app.post('/remote-mcp', async (req, res) => {
    if (req.headers.authorization !== 'Bearer remote-secret-123') {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const server = new Server({ name: 'remote-fixture', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'ping_remote', description: 'Remote ping', inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'], additionalProperties: false } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async request => ({
      content: [{ type: 'text', text: `pong:${(request.params.arguments as any)?.msg}` }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    await transport.close();
    await server.close();
  });

  const listener = await new Promise<ReturnType<typeof app.listen>>(resolveListen => {
    const s = app.listen(0, '127.0.0.1', () => resolveListen(s));
  });
  t.after(() => new Promise<void>(r => listener.close(() => r())));
  const addr = listener.address();
  assert.ok(addr && typeof addr !== 'string');
  const remoteUrl = `http://127.0.0.1:${addr.port}/remote-mcp`;

  // Verify config schema rejects invalid mixed/missing mcpServers.
  const oldCfg = process.env.LOCALMCP_CONFIG;
  const badPath = join(root, 'bad-mcp.json');
  try {
    await writeFile(badPath, JSON.stringify({ mcpServers: { bad: { command: 'x', url: remoteUrl } } }));
    process.env.LOCALMCP_CONFIG = badPath;
    await assert.rejects(config(), /command|url/i);
    await writeFile(badPath, JSON.stringify({ mcpServers: { bad: { url: 'ftp://example.com/mcp' } } }));
    await assert.rejects(config(), /http/i);
  } finally {
    if (oldCfg === undefined) delete process.env.LOCALMCP_CONFIG;
    else process.env.LOCALMCP_CONFIG = oldCfg;
  }

  const cfgPath = join(root, 'localmcp.json');
  await writeFile(cfgPath, JSON.stringify({
    workspaces: { main: root },
    features: { shell: false },
    mcpServers: {
      remote: {
        enabled: true,
        transport: 'http',
        url: remoteUrl,
        headers: { Authorization: 'Bearer remote-secret-123' },
      },
    },
  }));

  const client = new Client({ name: 'remote-gw-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/index.js'), 'stdio'],
    env: { LOCALMCP_CONFIG: cfgPath },
    stderr: 'pipe',
  });
  await client.connect(transport);
  t.after(() => client.close());

  const servers: any = await client.callTool({ name: 'list_mcp_tools', arguments: {} });
  assert.deepEqual(JSON.parse(servers.content[0].text), { servers: [{ name: 'remote' }] });
  const tools: any = await client.callTool({ name: 'list_mcp_tools', arguments: { server: 'remote' } });
  assert.equal(JSON.parse(tools.content[0].text).tools[0].name, 'ping_remote');
  const called: any = await client.callTool({ name: 'call_mcp_tool', arguments: { server: 'remote', tool: 'ping_remote', arguments: { msg: 'hello' } } });
  assert.equal(called.isError, undefined);
  assert.equal(called.content[0].text, 'pong:hello');

  // Verify consolidated edit_file (line edits + sha256), manage_path (mkdir/move/delete), list_files (tree/pattern), read_skill (list).
  await client.callTool({ name: 'write_file', arguments: { path: 'dir/a.txt', content: 'l1\nl2\nl3' } });
  const hash = createHash('sha256').update('l1\nl2\nl3').digest('hex');
  const patched: any = await client.callTool({ name: 'edit_file', arguments: { path: 'dir/a.txt', expectedSha256: hash, edits: [{ startLine: 2, endLine: 2, replacement: 'L2' }] } });
  assert.equal(patched.isError, undefined);
  assert.equal(await readFile(join(root, 'dir/a.txt'), 'utf8'), 'l1\nL2\nl3');
  const tree: any = await client.callTool({ name: 'list_files', arguments: { maxDepth: 3 } });
  assert.ok(JSON.parse(tree.content[0].text).entries.some((e: any) => e.path === 'dir/a.txt'));
  const glob: any = await client.callTool({ name: 'list_files', arguments: { pattern: '*.txt' } });
  assert.ok(JSON.parse(glob.content[0].text).matches.includes('dir/a.txt'));
  assert.equal((await client.callTool({ name: 'manage_path', arguments: { action: 'mkdir', path: 'dst' } })).isError, undefined);
  assert.equal((await client.callTool({ name: 'manage_path', arguments: { action: 'move', from: 'dir/a.txt', to: 'dst/a.txt' } })).isError, undefined);
  assert.equal((await client.callTool({ name: 'manage_path', arguments: { action: 'delete', path: 'dst/a.txt' } })).isError, undefined);
  const skillList: any = await client.callTool({ name: 'read_skill', arguments: {} });
  assert.ok(Array.isArray(JSON.parse(skillList.content[0].text).skills));
});

test('local HTTP OAuth 2.1 (PKCE) discovery, DCR, authorization, refresh and MCP access', async t => {
  const root = await temp(t);
  await writeFile(join(root, 'hello.txt'), 'oauth-ok');
  const token = 'd'.repeat(64);
  const port = 22000 + Math.floor(Math.random() * 15000);
  const child = spawn(process.execPath, [resolve('dist/index.js'), 'http', '--oauth'], {
    env: {
      ...process.env,
      LOCALMCP_CONFIG: '/nonexistent/localmcp-test.json',
      LOCALMCP_ROOT: root,
      LOCALMCP_SHELL: '0',
      LOCALMCP_PORT: String(port),
      LOCALMCP_TOKEN: token,
    },
    stdio: 'ignore',
  });
  t.after(() => child.kill('SIGTERM'));

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(ready);

  // 1. Unauthenticated /mcp returns 401 with WWW-Authenticate resource_metadata.
  const unauth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate') || '', /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);

  // 2. Discovery metadata.
  const prm: any = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
  assert.equal(prm.resource, `${base}/mcp`);
  assert.deepEqual(prm.authorization_servers, [base]);
  const asm: any = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(asm.token_endpoint, `${base}/oauth/token`);

  // 3. DCR rejects invalid redirect URI and accepts localhost redirect URI.
  const badReg = await fetch(asm.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }),
  });
  assert.equal(badReg.status, 400);

  const redirectUri = 'http://127.0.0.1:9999/callback';
  const regRes = await fetch(asm.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test Client', redirect_uris: [redirectUri] }),
  });
  assert.equal(regRes.status, 201);
  const reg: any = await regRes.json();

  // 4. Authorize GET + POST (PKCE S256).
  const verifier = 'v'.repeat(48);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authUrl = new URL(asm.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', reg.client_id);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', 'xyz');
  const formHtml = await (await fetch(authUrl)).text();
  const csrf = /name="csrf" value="([a-f0-9]+)"/.exec(formHtml)?.[1];
  assert.ok(csrf);

  // Wrong token returns 401 with refreshed CSRF.
  const badSubmit = await fetch(asm.authorization_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
    body: new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirectUri, code_challenge: challenge, state: 'xyz', csrf, token: 'wrong' }),
    redirect: 'manual',
  });
  assert.equal(badSubmit.status, 401);
  const retryHtml = await badSubmit.text();
  const retryCsrf = /name="csrf" value="([a-f0-9]+)"/.exec(retryHtml)?.[1];
  assert.ok(retryCsrf);

  // Valid token pasted as full MCP URL succeeds and redirects with code.
  const okSubmit = await fetch(asm.authorization_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
    body: new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirectUri, code_challenge: challenge, state: 'xyz', csrf: retryCsrf, token: `${base}/mcp/${token}` }),
    redirect: 'manual',
  });
  assert.equal(okSubmit.status, 302);
  const location = new URL(okSubmit.headers.get('location')!);
  assert.equal(location.searchParams.get('state'), 'xyz');
  const code = location.searchParams.get('code')!;
  assert.ok(code);

  // 5. Token exchange with valid PKCE verifier, and replay fails.
  const tokenRes = await fetch(asm.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: reg.client_id, redirect_uri: redirectUri, code, code_verifier: verifier }),
  });
  assert.equal(tokenRes.status, 200);
  const tokens: any = await tokenRes.json();
  assert.ok(tokens.access_token && tokens.refresh_token);

  const replay = await fetch(asm.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: reg.client_id, redirect_uri: redirectUri, code, code_verifier: verifier }),
  });
  assert.equal(replay.status, 400);

  // 6. Connect real MCP SDK client using Bearer access_token.
  const client = new Client({ name: 'oauth-mcp-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
  }));
  t.after(() => client.close());
  const read: any = await client.callTool({ name: 'read_file', arguments: { path: 'hello.txt' } });
  assert.equal(JSON.parse(read.content[0].text).content, 'oauth-ok');

  // 7. Refresh token rotation.
  const refreshRes = await fetch(asm.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: tokens.refresh_token }),
  });
  assert.equal(refreshRes.status, 200);
  const refreshed: any = await refreshRes.json();
  assert.ok(refreshed.access_token && refreshed.access_token !== tokens.access_token);
});

test('read_file supports symbol slicing, outline, multi-language blocks and knownSha256 skip', async t => {
  const root = await temp(t);
  await writeFile(join(root, 'demo.ts'), [
    'export class Greeter {',
    '  private prefix = "{not a brace}";',
    '  async greet(name: string) {',
    '    return `${this.prefix}:${name}`;',
    '  }',
    '}',
    '',
    'export const helper = (n: number) => {',
    '  return n * 2;',
    '};',
  ].join('\n'));
  await writeFile(join(root, 'app.py'), [
    'class Service:',
    '    def ping(self):',
    '        return "pong"',
    '',
    'async def run():',
    '    return 42',
  ].join('\n'));
  await writeFile(join(root, 'guide.md'), [
    '# Title',
    'Intro',
    '## Install',
    '```sh',
    '# comment inside code block',
    'npm i localmcp',
    '```',
    '## Usage',
    'Run it.',
  ].join('\n'));

  const cfgPath = join(root, 'localmcp.json');
  await writeFile(cfgPath, JSON.stringify({ workspaces: { main: root }, features: { shell: false } }));

  const client = new Client({ name: 'symbol-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/index.js'), 'stdio'],
    env: { LOCALMCP_CONFIG: cfgPath },
    stderr: 'pipe',
  });
  await client.connect(transport);
  t.after(() => client.close());
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<any>;

  // Outline mode returns symbol list without file body.
  const outline = JSON.parse((await call('read_file', { path: 'demo.ts', outline: true })).content[0].text);
  assert.equal(outline.content, undefined);
  assert.deepEqual(outline.symbols.map((s: any) => s.name), ['Greeter', 'Greeter.greet', 'helper']);

  // Symbol slicing on TS class method (both short and qualified) & arrow function.
  const method = JSON.parse((await call('read_file', { path: 'demo.ts', symbol: 'greet' })).content[0].text);
  assert.equal(method.symbol, 'Greeter.greet');
  assert.equal(method.startLine, 3);
  assert.equal(method.endLine, 5);
  assert.match(method.content, /return `\$\{this\.prefix\}:\$\{name\}`;/);

  // Conditional knownSha256 skips unchanged content.
  const skipped = JSON.parse((await call('read_file', { path: 'demo.ts', symbol: 'greet', knownSha256: method.sha256 })).content[0].text);
  assert.equal(skipped.unchanged, true);
  assert.equal(skipped.content, undefined);

  // Edit with expectedSha256 from symbol read, then old knownSha256 returns fresh slice.
  const edited = await call('edit_file', { path: 'demo.ts', expectedSha256: method.sha256, oldText: 'n * 2', newText: 'n * 3' });
  assert.equal(edited.isError, undefined);
  const refreshed = JSON.parse((await call('read_file', { path: 'demo.ts', symbol: 'helper', knownSha256: method.sha256 })).content[0].text);
  assert.equal(refreshed.unchanged, undefined);
  assert.match(refreshed.content, /n \* 3/);
  assert.notEqual(refreshed.sha256, method.sha256);

  // Python & Markdown slicing.
  const pyMethod = JSON.parse((await call('read_file', { path: 'app.py', symbol: 'Service.ping' })).content[0].text);
  assert.equal(pyMethod.startLine, 2);
  assert.equal(pyMethod.endLine, 3);
  assert.match(pyMethod.content, /return "pong"/);

  const mdSec = JSON.parse((await call('read_file', { path: 'guide.md', symbol: 'Install' })).content[0].text);
  assert.equal(mdSec.startLine, 3);
  assert.equal(mdSec.endLine, 7);
  assert.match(mdSec.content, /npm i localmcp/);
  assert.ok(!mdSec.content.includes('Run it.'));

  // Missing symbol & conflicting arguments report clear errors.
  const missing = await call('read_file', { path: 'demo.ts', symbol: 'nonexistent' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Available symbols:.*Greeter/);
  const conflict = await call('read_file', { path: 'demo.ts', outline: true, symbol: 'helper' });
  assert.equal(conflict.isError, true);
});

test('run_command integrates rtk rewrite, raw bypass and deny handling', async t => {
  const root = await temp(t);
  const fakeRtk = join(root, 'rtk');
  await writeFile(fakeRtk, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'rewrite') {
  const cmd = args.slice(1).join(' ');
  if (cmd === 'git status') { process.stdout.write('rtk git status\\n'); process.exit(3); }
  if (cmd === 'forbidden') { process.stdout.write('Blocked by policy\\n'); process.exit(2); }
  process.exit(1);
}
if (args[0] === 'git' && args[1] === 'status') {
  process.stdout.write('COMPACT_GIT_STATUS');
  process.exit(0);
}
process.exit(1);
`);
  await chmod(fakeRtk, 0o755);

  const cfgPath = join(root, 'localmcp.json');
  await writeFile(cfgPath, JSON.stringify({ workspaces: { main: root }, features: { shell: true, rtk: true } }));

  const client = new Client({ name: 'rtk-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/index.js'), 'stdio'],
    env: { LOCALMCP_CONFIG: cfgPath, LOCALMCP_RTK_BIN: fakeRtk },
    stderr: 'pipe',
  });
  await client.connect(transport);
  t.after(() => client.close());
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<any>;

  // Rewritten command runs through fake rtk and sets rtk: true.
  const compacted = JSON.parse((await call('run_command', { command: 'git status' })).content[0].text);
  assert.equal(compacted.exitCode, 0);
  assert.equal(compacted.output, 'COMPACT_GIT_STATUS');
  assert.equal(compacted.rtk, true);

  // Passthrough command (exit 1) runs unchanged without rtk flag.
  const plain = JSON.parse((await call('run_command', { command: 'printf ok' })).content[0].text);
  assert.equal(plain.output, 'ok');
  assert.equal(plain.rtk, undefined);

  // raw: true bypasses rtk rewrite completely (even for 'forbidden' or 'git status').
  const rawRes = JSON.parse((await call('run_command', { command: 'printf raw_ok', raw: true })).content[0].text);
  assert.equal(rawRes.output, 'raw_ok');
  assert.equal(rawRes.rtk, undefined);

  // Deny rule (exit 2) returns tool error with policy message.
  const denied = await call('run_command', { command: 'forbidden' });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /Blocked by policy/);
});
