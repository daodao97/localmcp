import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { Skill } from './skills/loader.js';

export interface InstructionsConfig {
  text?: string;
  files: string[];
  discover: boolean;
  maxBytes: number;
}

export interface LoadedInstructions {
  text?: string;
  files: string[];
  truncated: boolean;
}

export function defaultInstructionFiles(baseDir: string): string[] {
  const home = homedir();
  return [
    resolve(baseDir, 'GUIDE.md'),
    resolve(baseDir, 'AGENTS.md'),
    resolve(home, '.agents', 'AGENTS.md'),
    resolve(home, '.claude', 'CLAUDE.md'),
    resolve(home, '.codex', 'AGENTS.md'),
  ];
}

export async function loadInstructions(
  cfg: InstructionsConfig | undefined,
  baseDir: string,
  skills: Skill[] = [],
): Promise<LoadedInstructions> {
  if (!cfg) return { files: [], truncated: false };
  const candidates = [...cfg.files, ...(cfg.discover ? defaultInstructionFiles(baseDir) : [])];
  const seen = new Set<string>();
  const loadedFiles: string[] = [];
  const parts: string[] = [];
  let bytes = 0;
  let truncated = false;

  const pushPart = (chunk: string) => {
    if (!chunk.trim() || truncated) return;
    const sep = parts.length ? '\n\n' : '';
    const candidate = sep + chunk.trim();
    const len = Buffer.byteLength(candidate);
    if (bytes + len <= cfg.maxBytes) {
      parts.push(candidate);
      bytes += len;
      return;
    }
    const remaining = cfg.maxBytes - bytes;
    if (remaining > 64) {
      let cut = Buffer.from(candidate).subarray(0, remaining - 24).toString('utf8');
      cut = cut.replace(/\uFFFD+$/, '');
      parts.push(cut + '\n[truncated]');
      bytes = cfg.maxBytes;
    }
    truncated = true;
  };

  if (cfg.text) pushPart(cfg.text);

  for (const file of candidates) {
    let real: string;
    try { real = await realpath(file); } catch { continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    let content: string;
    try { content = await readFile(real, 'utf8'); } catch { continue; }
    if (!content.trim()) continue;
    loadedFiles.push(real);
    pushPart(`<!-- ${real} -->\n${content}`);
    if (truncated) break;
  }

  if (skills.length && !truncated) {
    const list = skills.map(s => `- ${s.name}${s.description ? `: ${s.description}` : ''}`).join('\n');
    pushPart(`Available local skills (use read_skill to load full instructions):\n${list}`);
  }

  return {
    text: parts.length ? parts.join('') : undefined,
    files: loadedFiles,
    truncated,
  };
}
