/**
 * X4：日志模板对账（2026-12-04）。
 *
 * 清单原文：「日志模板对账」。
 *
 * ★ 为什么需要它：同一个事件在不同代码路径里被写成不同的话，
 *   ——「投递失败」其实「已排队」、「拦下」和「拒收」是同一件事、
 *   同一条消息在不同地方叫「收到」和「已收」……
 *   这些话分开看都对，**放在一起对账才看得出不一致**。
 *   今天修的「投递失败 → 已排队等投」就是靠人眼看日志发现的，这个脚本把那次人眼变成一次扫描。
 *
 * ★ 它不改代码、只报告。改不改由人判断 —— 有些"不该统一"（比如不同模块各自的话）。
 *
 * 用法：node scripts/log-audit.mjs
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const LIB = path.join(ROOT, 'lib');

/** 同一个事件可能用到的不同说法 —— 每组里应该只留一种（或者明确说明为什么两种）。 */
const GROUPS = [
  {
    name: '投递结果',
    why: '「失败」和「排队」是两件完全不同的事，混用会让看日志的人以为消息丢了',
    words: ['投递失败', '已排队', '排队等投', '投递成功', '已投递', '投递不出去', '送不出'],
  },
  {
    name: '拒收 / 拦下',
    why: '「拦下」是主动拒绝（闸门），「收不了」是被动失败 —— 两个不同的动作',
    words: ['拦下', '拒收', '拒掉', '退回', '不接收'],
  },
  {
    name: '收到消息',
    why: '同一件事的多种写法，检索时搜不到',
    words: ['收到', '已收', '接收', '来消息'],
  },
  {
    name: '读不出来 / 坏了',
    why: '「坏了」和「读不出来」一个是数据问题一个是 IO 问题',
    words: ['读不出来', '读取失败', '解析失败', '坏了', '损坏', '读不了'],
  },
  {
    name: '过期',
    why: '「过期」和「超时」是两种不同的淘汰原因',
    words: ['过期', '超时', '超时淘汰', '作废'],
  },
];

/** 收集所有 log(...) 里的字符串字面量（含模板串）。 */
function collectLogStrings(file) {
  const src = fs.readFileSync(file, 'utf8');
  const out = [];
  // 粗略但够用：找 log( 后面到配对括号之间的内容
  const re = /\blog\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    let i = m.index + m[0].length;
    let depth = 1;
    const start = i;
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      else if (ch === "'" || ch === '"' || ch === '`') {
        // 跳过字符串
        const q = ch;
        i += 1;
        while (i < src.length && src[i] !== q) {
          if (src[i] === '\\') i += 1;
          i += 1;
        }
      }
      i += 1;
    }
    const body = src.slice(start, i - 1);
    if (body.trim()) out.push({ file: path.basename(file), line: lineOf(src, m.index), body });
  }
  return out;
}

function lineOf(src, idx) {
  let n = 1;
  for (let i = 0; i < idx; i += 1) if (src[i] === '\n') n += 1;
  return n;
}

function main() {
  const files = fs.readdirSync(LIB).filter((f) => f.endsWith('.js'));
  const all = [];
  for (const f of files) {
    try {
      all.push(...collectLogStrings(path.join(LIB, f)));
    } catch {
      /* 单个文件读不了不该让整次对账失败 */
    }
  }

  console.log(`扫了 ${files.length} 个文件，${all.length} 条 log(...) 调用\n`);

  let multi = 0;
  for (const g of GROUPS) {
    const hits = [];
    for (const w of g.words) {
      const found = all.filter((x) => x.body.includes(w));
      if (found.length) hits.push({ word: w, count: found.length, where: found.map((x) => `${x.file}:${x.line}`) });
    }
    // 只有一种说法 = 一致；两种以上才值得看
    if (hits.length > 1) {
      multi += 1;
      console.log(`⚠️  ${g.name}：发现 ${hits.length} 种说法`);
      console.log(`    为什么该看：${g.why}`);
      for (const h of hits) {
        console.log(`    · 「${h.word}」×${h.count}  ${h.place ?? ''}`);
        console.log(`        ${[...new Set(h.where)].slice(0, 4).join('  ')}${h.where.length > 4 ? ' …' : ''}`);
      }
      console.log('');
    } else if (hits.length === 1) {
      console.log(`✅ ${g.name}：只用「${hits[0].word}」（${hits[0].count} 处）`);
    } else {
      console.log(`·  ${g.name}：一处都没找到（可能已经不这么写了）`);
    }
  }

  // 顺带报一下有多少条 log 带了未插值的模板变量名（容易写错字段）
  const suspicious = all.filter((x) => /\$\{\s*(?:e|err|error)\??\.(?:message|msg)\s*\?\?\s*(?:e|err|error)\s*\}/.test(x.body));
  console.log('');
  if (suspicious.length) {
    console.log(`提示：${suspicious.length} 处写了 \`\${e?.message ?? e}\` —— 这只在 catch 里对，别的上下文里会打出 [object Object]`);
  }

  console.log(`\n结论：${multi} 组存在多种说法，需要人看一遍决定要不要统一。`);
  console.log('（这个脚本只报告，不改代码 —— 有些说法分属不同模块，本来就不该统一。）');
}

main();
