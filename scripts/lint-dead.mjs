#!/usr/bin/env node
/**
 * lint-dead.mjs —— 扫「看起来做了、其实没做」的四类痕迹。
 *
 * 为什么写它：2026-12-03 一晚上抓到 4 个 bug，其中 3 个是同一个形状 ——
 *   日志说做了、代码里其实没做。空 try（轮转计数从未执行）、
 *   空 catch（错误被吞）、投递失败不记原因、写了没调的函数。
 * 这类东西测试抓不到（覆盖率也抓不到，因为代码「执行过」了），
 * 只能靠静态扫描 + 人看清单。
 *
 * 四类检查：
 *   1. 空 try 块        —— try 里只有空块或注释
 *   2. 空 catch 块      —— catch 里只有空块或注释
 *   3. 定义了没调用的顶层函数
 *   4. export 了但没人 import 的符号
 *
 * 用法：
 *   node scripts/lint-dead.mjs              扫 lib/*.js
 *   node scripts/lint-dead.mjs --all        扫 lib/ + scripts/
 *   node scripts/lint-dead.mjs --json       机器可读
 *   node scripts/lint-dead.mjs --quiet      只打印有问题的文件
 *
 * 退出码：0 = 干净，1 = 有命中（方便挂 CI）。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, basename, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json');
const QUIET = args.includes('--quiet');
const SCAN_ALL = args.includes('--all');

// ────────────────────────────── 词法：去掉注释，但保留字符串 ──────────────────────────────
// 不做完整 JS 解析 —— 只要能把注释抹成空格、把字符串内容挡住，
// 括号配平就不会被 `// )` 或 `"{"` 这类东西骗到。
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];

    // 行注释
    if (c === '/' && c2 === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    // 块注释
    if (c === '/' && c2 === '*') {
      out += '  '; i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < n) { out += '  '; i += 2; }
      continue;
    }
    // 字符串：原样保留（配平需要知道它在字符串里），但内容替换成空格便于搜索
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += quote; i++;
      while (i < n) {
        const d = src[i];
        if (d === '\\') { out += '  '; i += 2; continue; }
        if (d === quote) { out += quote; i++; break; }
        out += d === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// 字符串内容抹成空格（保留引号），用于「这块是不是空的」判断
function blankStrings(stripped) {
  let out = '';
  let i = 0;
  const n = stripped.length;
  while (i < n) {
    const c = stripped[i];
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += quote; i++;
      while (i < n) {
        const d = stripped[i];
        if (d === '\\') { out += '  '; i += 2; continue; }
        if (d === quote) { out += quote; i++; break; }
        out += d === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// 找 `{` 的配对 `}`，返回配对位置（找不到返回 -1）
function matchBrace(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// 从 idx 往后找第一个非空白非注释字符（这里 text 已去注释，只需跳空白）
function nextMeaningful(text, idx) {
  for (let i = idx; i < text.length; i++) {
    if (!/\s/.test(text[i])) return i;
  }
  return -1;
}

// 行号
function lineOf(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

// ────────────────────────────── 检查 1/2：空 try / 空 catch ──────────────────────────────
function findEmptyBlocks(raw, file) {
  const hits = [];
  const noComments = stripComments(raw);
  const blanked = blankStrings(noComments);

  // try { ... }
  const tryRe = /\btry\s*\{/g;
  let m;
  while ((m = tryRe.exec(noComments)) !== null) {
    const openIdx = noComments.indexOf('{', m.index);
    const closeIdx = matchBrace(noComments, openIdx);
    if (closeIdx < 0) continue;
    const inner = blanked.slice(openIdx + 1, closeIdx);
    if (inner.trim() === '') {
      hits.push({
        kind: 'empty-try',
        file,
        line: lineOf(noComments, m.index),
        message: '空 try 块 —— 里面的代码从未执行过',
        snippet: raw.split('\n')[lineOf(noComments, m.index) - 1]?.trim() ?? '',
      });
    }
  }

  // catch (e) { ... }
  const catchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
  while ((m = catchRe.exec(noComments)) !== null) {
    const openIdx = noComments.indexOf('{', m.index);
    const closeIdx = matchBrace(noComments, openIdx);
    if (closeIdx < 0) continue;
    const inner = blanked.slice(openIdx + 1, closeIdx);
    if (inner.trim() === '') {
      hits.push({
        kind: 'empty-catch',
        file,
        line: lineOf(noComments, m.index),
        message: '空 catch 块 —— 错误被静默吞掉',
        snippet: raw.split('\n')[lineOf(noComments, m.index) - 1]?.trim() ?? '',
      });
    }
  }
  return hits;
}

// ────────────────────────────── 检查 3：定义了没调用的顶层函数 ──────────────────────────────
const CALL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof',
  'function', 'await', 'new', 'delete', 'void', 'in', 'of', 'do', 'else', 'try', 'throw', 'yield']);

function findUncalledFunctions(raw, file) {
  const hits = [];
  const noComments = stripComments(raw);
  // 只找顶层（行首缩进 0）的、**非 export** 的 function 声明。
  // export 的跳过 —— 它们是给外部用的，本文件不调用是正常的；
  // 而且 index.js 里大量 `import * as X` 命名空间导入，静态查不出用了哪个符号。
  const lines = noComments.split('\n');
  const rawLines = raw.split('\n');

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    // 顶层 function foo( 或 async function foo( —— 前面不能有 export
    const m = line.match(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/);
    if (!m) continue;
    const name = m[1];
    if (CALL_KEYWORDS.has(name)) continue;

    // 找这个函数体结束（从这一行开始配平）
    let bodyOpen = -1;
    let depth = 0;
    let bodyClose = -1;
    for (let j = li; j < lines.length; j++) {
      const l = lines[j];
      for (let k = 0; k < l.length; k++) {
        if (l[k] === '{') {
          if (bodyOpen < 0) bodyOpen = 1;
          depth++;
        } else if (l[k] === '}') {
          depth--;
          if (bodyOpen > 0 && depth === 0) { bodyClose = j; break; }
        }
      }
      if (bodyClose >= 0) break;
    }
    if (bodyClose < 0) continue;

    const declaredLine = li;
    // 调用统计用**原文 raw** 而不是去注释后的文本：
    // 模板字符串里的 `${hhmm(x)}` 是调用，但 stripComments 会把模板内容抹成空格，
    // 用 noComments 统计会把模板里的调用全漏掉（daily.js 的 hhmm/clip 就是这么误报的）。
    // 代价：字符串字面量里出现的 "name(" 也算调用 —— 方向是漏报而不是误报，可接受。
    // ★ 2026-12-08（外部评审 #16）：以前只数 `name(`，于是 `map(normalize)`、
    //   `validate: luhnValid` 这种**当值传递**的引用全被当成死函数 —— 误报会让人
    //   删掉正在用的函数。现在先数词边界出现次数：只要文件里还提到这个名字（不是声明那行），
    //   就不报「死函数」；真正一个字符都没再出现的才报。
    const callRe = new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\s*\\(`, 'g');
    let calls = 0;
    let cm;
    while ((cm = callRe.exec(raw)) !== null) {
      const cl = lineOf(raw, cm.index);
      // 排除声明那一行本身
      if (cl === declaredLine + 1) continue;
      calls++;
    }
    const refRe = new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\b`, 'g');
    let refs = 0;
    while ((cm = refRe.exec(raw)) !== null) {
      if (lineOf(raw, cm.index) === declaredLine + 1) continue;
      refs++;
    }
    if (refs === 0) {
      hits.push({
        kind: 'uncalled-fn',
        file,
        line: li + 1,
        name,
        message: `顶层函数 ${name}() 定义了但全文件没有任何引用`,
        snippet: rawLines[li]?.trim() ?? '',
      });
    }
  }
  return hits;
}

// ────────────────────────────── 检查 4：export 了但没人 import ──────────────────────────────
function collectExports(file, raw) {
  const noComments = stripComments(raw);
  const out = [];
  const lines = noComments.split('\n');
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    let m = line.match(/^export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/);
    if (m) { out.push({ name: m[1], line: li + 1, kind: 'function' }); continue; }
    m = line.match(/^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/);
    if (m) { out.push({ name: m[1], line: li + 1, kind: 'const' }); continue; }
    m = line.match(/^export\s+class\s+([A-Za-z_$][\w$]*)/);
    if (m) { out.push({ name: m[1], line: li + 1, kind: 'class' }); continue; }
    // export { a, b, c }
    m = line.match(/^export\s*\{([^}]*)\}/);
    if (m) {
      for (const part of m[1].split(',')) {
        const p = part.trim();
        if (!p) continue;
        const asMatch = p.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
        out.push({ name: asMatch ? asMatch[2] : p.split(/\s+/)[0], line: li + 1, kind: 'named' });
      }
    }
  }
  return out;
}

function findUnusedExports(files, exportsByFile) {
  const hits = [];
  // 把「所有文件的 import 语句」汇总成一个文本，用来查符号是否被 import 过
  const importCorpus = [];
  for (const f of files) {
    let src = '';
    try { src = readFileSync(f, 'utf8'); } catch { continue; }
    const noComments = stripComments(src);
    // 收集 import { a, b } from 和 import X from 和 import * as X
    const re = /import\s+(?:([A-Za-z_$][\w$]*)\s*,\s*)?(?:\{([^}]*)\}|([A-Za-z_$][\w$]*))?\s*(?:\*\s*as\s+([A-Za-z_$][\w$]*))?\s*from\s*['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(noComments)) !== null) {
      if (m[4]) importCorpus.push(m[4]);
      if (m[2]) for (const part of m[2].split(',')) {
        const p = part.trim();
        if (!p) continue;
        const asMatch = p.match(/^([\w$]+)\s+as\s+([\w$]+)$/);
        importCorpus.push(asMatch ? asMatch[2] : p);
      }
      if (m[3]) importCorpus.push(m[3]);
      if (m[1]) importCorpus.push(m[1]);
    }
  }
  const corpus = importCorpus.join(' ');

  for (const [file, exps] of Object.entries(exportsByFile)) {
    for (const e of exps) {
      // 在 import 汇总里找这个符号（词边界）
      const re = new RegExp(`(^|[^\\w$])${e.name.replace(/[$]/g, '\\$')}([^\\w$]|$)`);
      if (!re.test(corpus)) {
        hits.push({
          kind: 'unused-export',
          file,
          line: e.line,
          name: e.name,
          message: `export 了 ${e.name}，但全库没有任何 import（入口文件/index 除外）`,
        });
      }
    }
  }
  return hits;
}

// ────────────────────────────── 主流程 ──────────────────────────────
function walk(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) walk(full, out);
    else if (extname(name) === '.js' && !name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

const scanDirs = [join(ROOT, 'lib')];
if (SCAN_ALL) scanDirs.push(join(ROOT, 'scripts'));

const files = [];
for (const d of scanDirs) walk(d, files);

const allHits = [];
const exportsByFile = {};

for (const file of files) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { continue; }
  const rel = relative(ROOT, file);
  allHits.push(...findEmptyBlocks(raw, rel));
  allHits.push(...findUncalledFunctions(raw, rel));
  const exps = collectExports(file, raw);
  if (exps.length) exportsByFile[rel] = exps;
}

// export 检查默认**关闭**：这个代码库大量 `import * as P from './protocol.js'`，
// 从 import 语句里看不出用了哪个符号，静态分析只能报假警。
// 想查时加 --exports（当参考，别当结论）。
const CHECK_EXPORTS = args.includes('--exports');
if (CHECK_EXPORTS) {
  const allLibFiles = walk(join(ROOT, 'lib'));
  allHits.push(...findUnusedExports(allLibFiles, exportsByFile));
}

// ────────────────────────────── 输出 ──────────────────────────────
if (JSON_OUT) {
  console.log(JSON.stringify(allHits, null, 2));
  process.exit(allHits.length ? 1 : 0);
}

// ────────────────────────────── 基线（2026-12-09）──────────────────────────────
// 外部评审 #2：115 处空 catch 把整条命令判成失败（exit 1），要进 CI 门禁永远是红的。
// 做法：scripts/lint-baseline.json 记下「已知有这么多」，只有**超出基线**才失败。
// 清理掉一些之后，跑 --write-baseline 把数字降下来，门禁就越来越紧。
const BASELINE_FILE = join(ROOT, 'scripts', 'lint-baseline.json');
const WRITE_BASELINE = args.includes('--write-baseline');
let baseline = null;
if (!WRITE_BASELINE) {
  try {
    baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'));
  } catch {
    /* 没有基线文件 = 老行为（有任何命中就红） */
  }
}
// --json 模式在上面提前 return 了；走到这里说明是人看的输出

const byKind = {
  'empty-try': '🕳  空 try',
  'empty-catch': '🕳  空 catch',
  'uncalled-fn': '💀 死函数',
  'unused-export': '📦 没人 import',
};

if (!QUIET) {
  console.log(`扫描 ${files.length} 个文件（${scanDirs.map(d => relative(ROOT, d)).join(', ')}）\n`);
}

const grouped = {};
for (const h of allHits) {
  (grouped[h.kind] ??= []).push(h);
}

if (WRITE_BASELINE) {
  const out = {};
  for (const [kind, list] of Object.entries(grouped)) out[kind] = list.length;
  const { writeFileSync } = await import('node:fs');
  writeFileSync(BASELINE_FILE, JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`基线已写入 ${relative(ROOT, BASELINE_FILE)}：${JSON.stringify(out)}`);
  process.exit(0);
}

let total = 0; // 超出基线的条数 —— 这个才是失败判据
for (const [kind, list] of Object.entries(grouped)) {
  const cap = baseline && Number.isFinite(baseline[kind]) ? baseline[kind] : 0;
  const over = Math.max(0, list.length - cap);
  total += over;
  console.log(`${byKind[kind] ?? kind}  ×${list.length}${baseline ? `（基线 ${cap}）` : ''}`);
  for (const h of list) {
    console.log(`  ${h.file}:${h.line}  ${h.message}`);
    if (h.snippet) console.log(`      ${h.snippet}`);
  }
  console.log('');
}

if (total === 0) {
  if (baseline) {
    const saved = Object.entries(baseline)
      .filter(([k, v]) => Number.isFinite(v) && v > 0 && !(grouped[k]?.length))
      .map(([k, v]) => `${k}=${v}`);
    console.log(`✅ 没超出基线${saved.length ? `（${saved.join('、')} 已经清零，可以 --write-baseline 把基线降下来）` : ''}。`);
  } else {
    console.log('✅ 没扫到「看起来做了、其实没做」的痕迹。');
  }
} else {
  console.log(`越基线 ${total} 处。逐条判断：是有意留的（加注释说明），还是忘了（修）。`);
}
process.exit(total ? 1 : 0);
