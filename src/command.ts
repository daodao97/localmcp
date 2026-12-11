import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface CommandOptions {
  rtk?: boolean;
}

export interface CommandResult {
  exitCode: number | null;
  signal: string | null;
  output: string;
  timedOut: boolean;
  truncated: boolean;
  rtk?: boolean;
}

export function resolveRtkBin(): string | null {
  const configured = process.env.LOCALMCP_RTK_BIN;
  if (configured === '0' || configured === 'false') return null;
  if (configured) return configured;

  const ext = process.platform === 'win32' ? '.exe' : '';
  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  const candidates = [
    ...pathDirs.map(dir => resolve(dir, `rtk${ext}`)),
    resolve(homedir(), '.local', 'bin', `rtk${ext}`),
    resolve(homedir(), '.cargo', 'bin', `rtk${ext}`),
    ...(process.platform !== 'win32' ? ['/opt/homebrew/bin/rtk', '/usr/local/bin/rtk'] : []),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function rewriteWithRtk(
  command: string,
  cwd: string,
): Promise<{ command: string; rewritten: boolean; rtkDir?: string }> {
  const rtkBin = resolveRtkBin();
  if (!rtkBin) return { command, rewritten: false };
  const rtkDir = dirname(rtkBin);
  try {
    const { stdout } = await execFileAsync(rtkBin, ['rewrite', command], {
      cwd,
      timeout: 3000,
      windowsHide: true,
    });
    const next = stdout.trim();
    if (next && next !== command) return { command: next, rewritten: true, rtkDir };
    return { command, rewritten: false };
  } catch (error: any) {
    const code = error?.code;
    if (code === 3) {
      const next = String(error.stdout || '').trim();
      if (next && next !== command) return { command: next, rewritten: true, rtkDir };
      return { command, rewritten: false };
    }
    if (code === 2) {
      const msg = String(error.stdout || error.stderr || '').trim();
      throw new Error(msg || 'Command blocked by rtk deny rule');
    }
    // Exit code 1 (no rewrite) or ENOENT/timeout: gracefully run original command.
    return { command, rewritten: false };
  }
}

export async function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  options?: CommandOptions,
): Promise<CommandResult> {
  const useRtk = options?.rtk ?? false;
  const resolved = useRtk ? await rewriteWithRtk(command, cwd) : { command, rewritten: false };
  const env = { ...process.env };
  if (resolved.rewritten && resolved.rtkDir) {
    const existing = env.PATH || '';
    const parts = existing.split(delimiter).filter(Boolean);
    if (!parts.includes(resolved.rtkDir)) {
      env.PATH = existing ? `${resolved.rtkDir}${delimiter}${existing}` : resolved.rtkDir;
    }
  }

  return new Promise<CommandResult>((resolveResult, reject) => {
    const child = spawn(resolved.command, {
      cwd,
      env,
      shell: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = Buffer.alloc(0), timedOut = false, truncated = false;
    const stop = () => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const collect = (chunk: Buffer) => {
      const remaining = 256 * 1024 - output.length;
      if (chunk.length > remaining) truncated = true;
      output = Buffer.concat([output, chunk.subarray(0, Math.max(0, remaining))]);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      stop();
      resolveResult({
        exitCode,
        signal,
        output: output.toString('utf8'),
        timedOut,
        truncated,
        ...(resolved.rewritten ? { rtk: true } : {}),
      });
    });
  });
}
