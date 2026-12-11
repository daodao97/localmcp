import { readdir, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export interface Skill {
  name: string;
  description?: string;
  path: string;
  instructions: string;
}

export function defaultSkillDirs(): string[] {
  const home = homedir();
  return [
    resolve(home, '.agents', 'skills'),
    resolve(home, '.claude', 'skills'),
    resolve(home, '.codex', 'skills'),
    resolve(home, '.cursor', 'skills'),
  ];
}

function extractDescription(instructions: string): string | undefined {
  let body = instructions;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(instructions);
  if (fm) {
    const descMatch = /^description:\s*(.+)$/m.exec(fm[1]);
    if (descMatch) {
      const value = descMatch[1].trim().replace(/^['"]|['"]$/g, '').trim();
      if (value) return value;
    }
    body = instructions.slice(fm[0].length);
  }
  return body.split(/\r?\n/).find(line => line.trim() && !line.trim().startsWith('#'))?.trim();
}

export async function loadSkills(
  dirOrDirs: string | string[],
  enabled?: string[],
  options?: { discover?: boolean },
): Promise<Skill[]> {
  const dirs = [
    ...(Array.isArray(dirOrDirs) ? dirOrDirs : [dirOrDirs]),
    ...(options?.discover ? defaultSkillDirs() : []),
  ];
  const seenDirs = new Set<string>();
  const seenSkills = new Set<string>();
  const out: Skill[] = [];

  for (const rawDir of dirs) {
    let dir: string;
    try { dir = await realpath(rawDir); } catch { continue; }
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);

    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (seenSkills.has(entry.name)) continue;
      if (enabled && !enabled.includes(entry.name)) continue;
      const skillPath = resolve(dir, entry.name, 'SKILL.md');
      try {
        const instructions = await readFile(skillPath, 'utf8');
        seenSkills.add(entry.name);
        out.push({
          name: entry.name,
          description: extractDescription(instructions),
          path: skillPath,
          instructions,
        });
      } catch {}
    }
  }
  return out;
}
