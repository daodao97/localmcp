import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface AuditConfig {
  enabled: boolean;
  path: string;
  maxBytes: number;
}

export interface AuditEntry {
  ts: string;
  tool: string;
  workspace?: string;
  ok: boolean;
  durationMs: number;
  summary?: Record<string, unknown>;
  error?: string;
}

function truncate(value: unknown, limit = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length > limit ? value.slice(0, limit) + '…' : value;
}

export function summarizeToolArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  const keys = Object.keys(args).filter(k => k !== 'workspace');
  if (keys.length) summary.argKeys = keys;
  if (typeof args.action === 'string') summary.action = truncate(args.action, 40);
  if (typeof args.path === 'string') summary.path = truncate(args.path, 300);
  if (typeof args.symbol === 'string') summary.symbol = truncate(args.symbol, 120);
  if (args.outline === true) summary.outline = true;
  if (args.raw === true) summary.raw = true;
  if (typeof args.from === 'string') summary.from = truncate(args.from, 300);
  if (typeof args.to === 'string') summary.to = truncate(args.to, 300);
  if (typeof args.pattern === 'string') summary.pattern = truncate(args.pattern, 120);
  if (typeof args.query === 'string') summary.query = truncate(args.query, 120);
  if (typeof args.name === 'string') summary.name = truncate(args.name, 120);
  if (typeof args.server === 'string') summary.server = truncate(args.server, 120);
  if (tool === 'call_mcp_tool' && typeof args.tool === 'string') summary.mcpTool = truncate(args.tool, 120);
  if (typeof args.command === 'string') summary.command = truncate(args.command, 200);
  if (typeof args.cwd === 'string') summary.cwd = truncate(args.cwd, 200);
  if (typeof args.processId === 'string') summary.processId = args.processId;
  return summary;
}

export class AuditLogger {
  private queue = Promise.resolve();

  constructor(private cfg: AuditConfig) {}

  get enabled() { return this.cfg.enabled; }

  log(entry: AuditEntry) {
    if (!this.cfg.enabled) return;
    const line = JSON.stringify(entry) + '\n';
    this.queue = this.queue.then(async () => {
      await mkdir(dirname(this.cfg.path), { recursive: true, mode: 0o700 });
      try {
        const info = await stat(this.cfg.path);
        if (info.size + Buffer.byteLength(line) > this.cfg.maxBytes) {
          await rename(this.cfg.path, `${this.cfg.path}.1`);
        }
      } catch (error: any) {
        if (error.code !== 'ENOENT') throw error;
      }
      await appendFile(this.cfg.path, line, { encoding: 'utf8', mode: 0o600 });
    }).catch(error => {
      console.error('LocalMCP audit log error:', error instanceof Error ? error.message : String(error));
    });
  }

  flush() { return this.queue; }
}
