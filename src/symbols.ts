import { extname } from 'node:path';

export interface CodeSymbol {
  name: string;
  kind: 'class' | 'function' | 'method' | 'interface' | 'type' | 'enum' | 'struct' | 'trait' | 'section';
  startLine: number;
  endLine: number;
  signature: string;
}

const CONTROL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'else', 'do', 'try', 'finally',
  'return', 'throw', 'new', 'delete', 'typeof', 'void', 'await', 'yield', 'case', 'default',
]);

function trimSig(line: string, max = 120): string {
  const s = line.trim();
  return s.length > max ? s.slice(0, max - 3) + '...' : s;
}

function countBraces(line: string): { open: number; close: number } {
  let open = 0, close = 0;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') open++;
    else if (ch === '}') close++;
  }
  return { open, close };
}

function findBraceBlockEnd(lines: string[], startIdx: number): number {
  let depth = 0;
  let sawOpen = false;
  for (let i = startIdx; i < lines.length; i++) {
    const { open, close } = countBraces(lines[i]);
    if (open > 0) sawOpen = true;
    depth += open - close;
    if (sawOpen && depth <= 0) return i + 1;
    if (!sawOpen && i > startIdx + 4) break;
    if (!sawOpen && /;\s*$/.test(lines[i])) return i + 1;
  }
  return startIdx + 1;
}

function extractMarkdown(lines: string[]): CodeSymbol[] {
  const headings: Array<{ level: number; name: string; startLine: number; signature: string }> = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(`{3,}|~{3,})/.test(lines[i])) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(lines[i]);
    if (m) headings.push({ level: m[1].length, name: m[2].trim(), startLine: i + 1, signature: trimSig(lines[i]) });
  }
  return headings.map((h, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) { endLine = headings[j].startLine - 1; break; }
    }
    return { name: h.name, kind: 'section', startLine: h.startLine, endLine: Math.max(h.startLine, endLine), signature: h.signature };
  });
}

function extractPython(lines: string[]): CodeSymbol[] {
  const out: CodeSymbol[] = [];
  const stack: Array<{ name: string; indent: number; index: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    while (stack.length && indent <= stack[stack.length - 1].indent) {
      const done = stack.pop()!;
      let end = i;
      while (end > done.index + 1 && !lines[end - 1].trim()) end--;
      out[done.index].endLine = end;
    }
    const cls = /^class\s+([A-Za-z_]\w*)/.exec(trimmed);
    if (cls) {
      const parent = stack.map(s => s.name).join('.');
      const name = parent ? `${parent}.${cls[1]}` : cls[1];
      const index = out.length;
      out.push({ name, kind: 'class', startLine: i + 1, endLine: lines.length, signature: trimSig(line) });
      stack.push({ name: cls[1], indent, index });
      continue;
    }
    const fn = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
    if (fn) {
      const parent = stack.map(s => s.name).join('.');
      const name = parent ? `${parent}.${fn[1]}` : fn[1];
      const index = out.length;
      out.push({ name, kind: parent ? 'method' : 'function', startLine: i + 1, endLine: lines.length, signature: trimSig(line) });
      stack.push({ name: fn[1], indent, index });
    }
  }
  for (const done of stack) {
    let end = lines.length;
    while (end > done.index + 1 && !lines[end - 1].trim()) end--;
    out[done.index].endLine = end;
  }
  return out;
}

function extractBraceLanguage(lines: string[], ext: string): CodeSymbol[] {
  const out: CodeSymbol[] = [];
  const containers: Array<{ name: string; endLine: number }> = [];
  const isTsJs = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext);
  const isGo = ext === '.go';
  const isRust = ext === '.rs';

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    while (containers.length && lineNo > containers[containers.length - 1].endLine) containers.pop();
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;

    let kind: CodeSymbol['kind'] | null = null;
    let rawName: string | null = null;
    let isContainer = false;

    if (isTsJs) {
      const mClass = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
      const mIface = /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
      const mType = /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/.exec(trimmed);
      const mEnum = /^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(trimmed);
      const mFunc = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(trimmed);
      const mArrow = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/.exec(trimmed);
      const mFnExpr = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?function\b/.exec(trimmed);
      const mMethod = containers.length
        ? /^(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::[^{;]+)?\{/.exec(trimmed)
        : null;

      if (mClass) { kind = 'class'; rawName = mClass[1]; isContainer = true; }
      else if (mIface) { kind = 'interface'; rawName = mIface[1]; }
      else if (mType) { kind = 'type'; rawName = mType[1]; }
      else if (mEnum) { kind = 'enum'; rawName = mEnum[1]; }
      else if (mFunc) { kind = 'function'; rawName = mFunc[1]; }
      else if (mArrow) { kind = 'function'; rawName = mArrow[1]; }
      else if (mFnExpr) { kind = 'function'; rawName = mFnExpr[1]; }
      else if (mMethod && !CONTROL_KEYWORDS.has(mMethod[1])) { kind = 'method'; rawName = mMethod[1]; }
    } else if (isGo) {
      const mType = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/.exec(trimmed);
      const mMethod = /^func\s+\([^)]*\*?([A-Za-z_]\w*)\)\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
      const mFunc = /^func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(trimmed);
      if (mType) { kind = mType[2] === 'interface' ? 'interface' : 'struct'; rawName = mType[1]; }
      else if (mMethod) { kind = 'method'; rawName = `${mMethod[1]}.${mMethod[2]}`; }
      else if (mFunc) { kind = 'function'; rawName = mFunc[1]; }
    } else if (isRust) {
      const mStruct = /^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/.exec(trimmed);
      const mEnum = /^(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/.exec(trimmed);
      const mTrait = /^(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/.exec(trimmed);
      const mImpl = /^impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:<>]*\s+for\s+)?([A-Za-z_]\w*)/.exec(trimmed);
      const mFn = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/.exec(trimmed);
      if (mStruct) { kind = 'struct'; rawName = mStruct[1]; }
      else if (mEnum) { kind = 'enum'; rawName = mEnum[1]; }
      else if (mTrait) { kind = 'trait'; rawName = mTrait[1]; isContainer = true; }
      else if (mImpl) {
        const endLine = findBraceBlockEnd(lines, i);
        containers.push({ name: mImpl[1], endLine });
        continue;
      } else if (mFn) { kind = containers.length ? 'method' : 'function'; rawName = mFn[1]; }
    } else {
      const mClass = /^(?:(?:public|private|protected|internal|final|abstract|sealed|data|open|static)\s+)*(class|interface|enum|struct|protocol|actor)\s+([A-Za-z_]\w*)/.exec(trimmed);
      const mFunc = /^(?:(?:public|private|protected|internal|static|final|override|virtual|async|inline|extern|func|fun)\s+)*(?:[A-Za-z_][\w<>[\]*&:,?]*\s+)?([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:->[^{;]+)?\{/.exec(trimmed);
      if (mClass) {
        kind = (mClass[1] === 'interface' || mClass[1] === 'enum' || mClass[1] === 'struct') ? mClass[1] : 'class';
        rawName = mClass[2];
        isContainer = true;
      } else if (mFunc && !CONTROL_KEYWORDS.has(mFunc[1])) {
        kind = containers.length ? 'method' : 'function';
        rawName = mFunc[1];
      }
    }

    if (!kind || !rawName) continue;
    const endLine = findBraceBlockEnd(lines, i);
    const parent = containers.length && !rawName.includes('.') ? containers.map(c => c.name).join('.') : '';
    const name = parent ? `${parent}.${rawName}` : rawName;
    out.push({ name, kind, startLine: lineNo, endLine, signature: trimSig(line) });
    if (isContainer) containers.push({ name: rawName, endLine });
  }
  return out;
}

export function extractSymbols(filePath: string, content: string, maxSymbols = 200): CodeSymbol[] {
  const lines = content.split('\n');
  const ext = extname(filePath).toLowerCase();
  let symbols: CodeSymbol[];
  if (ext === '.md' || ext === '.mdx') symbols = extractMarkdown(lines);
  else if (ext === '.py') symbols = extractPython(lines);
  else symbols = extractBraceLanguage(lines, ext);
  return symbols.slice(0, maxSymbols);
}

export function resolveSymbol(symbols: CodeSymbol[], query: string): CodeSymbol {
  const exact = symbols.filter(s => s.name === query);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new Error(`Ambiguous symbol '${query}': ${exact.map(s => `${s.name} (L${s.startLine}-L${s.endLine})`).join(', ')}`);
  }

  const suffix = symbols.filter(s => s.name.endsWith(`.${query}`));
  if (suffix.length === 1) return suffix[0];
  if (suffix.length > 1) {
    throw new Error(`Ambiguous symbol '${query}'; qualify with parent: ${suffix.map(s => `${s.name} (L${s.startLine}-L${s.endLine})`).join(', ')}`);
  }

  const lower = query.toLowerCase();
  const ci = symbols.filter(s => s.name.toLowerCase() === lower || s.name.toLowerCase().endsWith(`.${lower}`));
  if (ci.length === 1) return ci[0];
  if (ci.length > 1) {
    throw new Error(`Ambiguous symbol '${query}': ${ci.map(s => `${s.name} (L${s.startLine}-L${s.endLine})`).join(', ')}`);
  }

  const sample = symbols.slice(0, 30).map(s => s.name).join(', ');
  throw new Error(`Symbol '${query}' not found.${sample ? ` Available symbols: ${sample}${symbols.length > 30 ? ', ...' : ''}` : ''}`);
}
