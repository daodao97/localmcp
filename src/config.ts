import { realpath, stat, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import type { McpServerConfig } from './mcp/loader.js';
import type { AuditConfig } from './audit.js';
import type { InstructionsConfig } from './instructions.js';

const mcpEntrySchema = z.object({
  enabled: z.boolean().optional().default(true),
  transport: z.enum(['stdio', 'http', 'sse']).optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().url().refine(v => /^https?:\/\//i.test(v), 'URL must use http or https').optional(),
  headers: z.record(z.string(), z.string()).optional(),
}).strict().superRefine((val, ctx) => {
  const hasCommand = Boolean(val.command);
  const hasUrl = Boolean(val.url);
  if (hasCommand === hasUrl) {
    ctx.addIssue({ code: 'custom', message: 'MCP server must specify either command (stdio) or url (http/sse)' });
    return;
  }
  if (hasCommand && (val.transport === 'http' || val.transport === 'sse' || val.headers)) {
    ctx.addIssue({ code: 'custom', message: 'stdio MCP server cannot use http/sse transport or headers' });
  }
  if (hasUrl && (val.transport === 'stdio' || val.args || val.env)) {
    ctx.addIssue({ code: 'custom', message: 'http/sse MCP server cannot use stdio transport, args, or env' });
  }
});

export const localMcpConfigSchema = z.object({
  root: z.string().optional(),
  workspaces: z.record(z.string().min(1), z.string().min(1)).optional(),
  defaultWorkspace: z.string().min(1).optional(),
  features: z.object({
    files: z.boolean().optional().default(true),
    shell: z.boolean().optional().default(true),
    processes: z.boolean().optional().default(true),
    readOnly: z.boolean().optional().default(false),
    rtk: z.boolean().optional().default(true),
  }).strict().optional().default({ files: true, shell: true, processes: true, readOnly: false, rtk: true }),
  skills: z.object({
    dir: z.string().optional().default('skills'),
    dirs: z.array(z.string().min(1)).optional(),
    discover: z.boolean().optional().default(false),
    enabled: z.array(z.string().min(1)).optional(),
  }).strict().optional().default({ dir: 'skills', discover: false }),
  instructions: z.object({
    text: z.string().max(65536).optional(),
    files: z.array(z.string().min(1)).optional().default([]),
    discover: z.boolean().optional().default(false),
    maxBytes: z.number().int().min(1024).max(262144).optional().default(32768),
  }).strict().optional(),
  audit: z.object({
    enabled: z.boolean().optional().default(false),
    path: z.string().min(1).optional().default('audit.jsonl'),
    maxBytes: z.number().int().min(4096).max(100 * 1024 * 1024).optional().default(5 * 1024 * 1024),
  }).strict().optional(),
  auth: z.object({
    oauth: z.boolean().optional().default(false),
  }).strict().optional(),
  mcpServers: z.record(z.string(), mcpEntrySchema).optional().default({}),
}).strict();

type FileConfig = z.infer<typeof localMcpConfigSchema>;

export interface Config {
  root: string;
  workspaces: Record<string, string>;
  defaultWorkspace: string;
  files: boolean;
  shell: boolean;
  processes: boolean;
  readOnly: boolean;
  rtk: boolean;
  port: number;
  token?: string;
  oauth: boolean;
  skillsDir: string;
  skillDirs: string[];
  discoverSkills: boolean;
  enabledSkills?: string[];
  instructions?: InstructionsConfig;
  audit: AuditConfig;
  mcpServers: Record<string, McpServerConfig>;
  configFile?: string;
  configBaseDir: string;
}

function parseConfig(raw: unknown, path: string): FileConfig {
  const result = localMcpConfigSchema.safeParse(raw);
  if (result.success) return result.data;
  const details = result.error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
  throw new Error(`Invalid LocalMCP config ${path}: ${details}`);
}

async function readConfig(): Promise<{ value: FileConfig; base: string; path?: string }> {
  const explicit = process.env.LOCALMCP_CONFIG;
  const path = explicit ? resolve(explicit) : resolve(homedir(), '.localmcp', 'localmcp.json');
  try {
    return { value: parseConfig(JSON.parse(await readFile(path, 'utf8')), path), base: dirname(path), path };
  } catch (e: any) {
    if (e instanceof SyntaxError) throw new Error(`Invalid JSON in LocalMCP config ${path}: ${e.message}`);
    if (e.code !== 'ENOENT') throw e;
    return { value: localMcpConfigSchema.parse({}), base: homedir() };
  }
}

export function configFilePath() {
  return resolve(process.env.LOCALMCP_CONFIG || resolve(homedir(), '.localmcp', 'localmcp.json'));
}

function expandPath(base: string, p: string) {
  return p === '~' || p.startsWith('~/') ? resolve(homedir(), p.slice(2)) : resolve(base, p);
}

export async function config(snapshot?: { content: string; path: string }): Promise<Config> {
  const loaded = snapshot
    ? { value: parseConfig(JSON.parse(snapshot.content), snapshot.path), base: dirname(snapshot.path), path: snapshot.path }
    : await readConfig();
  const c = loaded.value;
  const configured = c.workspaces && Object.keys(c.workspaces).length ? c.workspaces : { default: c.root || '.' };
  const rootOverride = process.env.LOCALMCP_ROOT;
  const expand = (p: string) => expandPath(loaded.base, p);

  const workspaces: Record<string, string> = {};
  for (const [name, p] of Object.entries(configured)) {
    const selected = rootOverride && name === (c.defaultWorkspace || Object.keys(configured)[0]) ? rootOverride : p;
    const root = await realpath(expand(selected));
    if (!(await stat(root)).isDirectory()) throw new Error(`Workspace '${name}' must be a directory`);
    workspaces[name] = root;
  }
  const defaultWorkspace = c.defaultWorkspace || Object.keys(workspaces)[0];
  if (!workspaces[defaultWorkspace]) throw new Error(`Unknown defaultWorkspace '${defaultWorkspace}'`);
  const root = workspaces[defaultWorkspace];
  const port = Number(process.env.LOCALMCP_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid LOCALMCP_PORT');

  const mcpServers: Record<string, McpServerConfig> = {};
  for (const [name, m] of Object.entries(c.mcpServers)) {
    if (!m.enabled) continue;
    if (m.url) {
      mcpServers[name] = { transport: m.transport === 'sse' ? 'sse' : 'http', url: m.url, headers: m.headers };
    } else if (m.command) {
      mcpServers[name] = { transport: 'stdio', command: m.command, args: m.args || [], env: m.env };
    }
  }

  const readOnly = process.env.LOCALMCP_READ_ONLY !== undefined
    ? process.env.LOCALMCP_READ_ONLY === '1'
    : c.features.readOnly;
  const shell = readOnly
    ? false
    : (process.env.LOCALMCP_SHELL !== undefined ? process.env.LOCALMCP_SHELL === '1' : c.features.shell);
  const processes = !readOnly && c.features.processes && shell;
  const rtk = process.env.LOCALMCP_RTK !== undefined
    ? process.env.LOCALMCP_RTK === '1'
    : c.features.rtk;

  const skillsDir = expand(c.skills.dir);
  const skillDirs = [skillsDir, ...(c.skills.dirs || []).map(expand)];

  const instructions: InstructionsConfig | undefined = c.instructions
    ? {
        text: c.instructions.text,
        files: c.instructions.files.map(expand),
        discover: c.instructions.discover,
        maxBytes: c.instructions.maxBytes,
      }
    : undefined;

  const auditEnabled = process.env.LOCALMCP_AUDIT !== undefined
    ? process.env.LOCALMCP_AUDIT === '1'
    : Boolean(process.env.LOCALMCP_AUDIT_LOG || c.audit?.enabled);
  const defaultAuditPath = resolve(loaded.path ? loaded.base : resolve(homedir(), '.localmcp'), c.audit?.path || 'audit.jsonl');
  const audit: AuditConfig = {
    enabled: auditEnabled,
    path: process.env.LOCALMCP_AUDIT_LOG ? expand(process.env.LOCALMCP_AUDIT_LOG) : defaultAuditPath,
    maxBytes: c.audit?.maxBytes ?? 5 * 1024 * 1024,
  };

  const oauth = process.env.LOCALMCP_OAUTH !== undefined
    ? process.env.LOCALMCP_OAUTH === '1'
    : Boolean(c.auth?.oauth);

  return {
    root,
    workspaces,
    defaultWorkspace,
    files: c.features.files,
    shell,
    processes,
    readOnly,
    rtk,
    port,
    token: process.env.LOCALMCP_TOKEN,
    oauth,
    skillsDir,
    skillDirs,
    discoverSkills: c.skills.discover,
    enabledSkills: c.skills.enabled,
    instructions,
    audit,
    mcpServers,
    configFile: loaded.path,
    configBaseDir: loaded.base,
  };
}
