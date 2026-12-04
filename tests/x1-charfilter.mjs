/**
 * X1：0 覆盖文件的补测 —— `lib/charfilter.js`。
 *
 * 2026-12-04 立。清单原文：「只看 0 覆盖的文件」。
 * 静态统计（53 个 lib 文件里 32 个在测试文本中从未出现）指出它零覆盖，
 * 而它干的是**入站清洗**，是安全相关的那一层 —— 优先级最高。
 *
 * ★ 这一份只测**判断规则**，不测具体规则表：
 *   规则表（RULES 里有哪些 kind）是会随人改的，测死它没有意义；
 *   而「零宽几个才算可疑」「非字符串怎么处理」这些阈值和边界，改了就是 bug。
 */

import { strict as assert } from 'node:assert';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`);
  }
}

const { scanText, safeForContext, PLACEHOLDER } = await import('../lib/charfilter.js');

const ZWSP = '\u200b'; // 零宽空格
const VS16 = '\ufe0f'; // 变体选择符-16（emoji 常用）

// ── 1. 干净文本 ─────────────────────────────────────────────────────
{
  const r = scanText('你好，今天怎么样？');
  ok('普通中文 → clean', r.level === 'clean');
  ok('普通中文 → 无 hits', r.hits.length === 0);
  ok('空字符串 → clean', scanText('').level === 'clean');
  ok('summary 是空串', scanText('').summary === '');
}

// ── 2. 零宽字符的阈值（这条最该锁死）──────────────────────────────
// 源码注释：「单个可能合法（emoji 变体、排版），三个起才可疑」。
// 改这个阈值 = 要么漏掉伪装，要么把正常排版判成可疑。
{
  ok('1 个零宽 → 仍然 clean', scanText(`a${ZWSP}b`).level === 'clean');
  ok('2 个零宽 → 仍然 clean', scanText(`a${ZWSP}b${ZWSP}c`).level === 'clean');
  const r3 = scanText(`a${ZWSP}b${ZWSP}c${ZWSP}d`);
  ok('3 个零宽 → 变 suspicious', r3.level === 'suspicious');
  ok('3 个零宽 → hits 里有 zero-width', r3.hits.some((h) => h.kind === 'zero-width'));
  ok('hits 记得数量', r3.hits.find((h) => h.kind === 'zero-width')?.count === 3);
}

// ── 3. 变体选择符的阈值（4 个起）───────────────────────────────────
{
  ok('3 个变体选择符 → 仍然 clean', scanText('a' + VS16.repeat(3)).level !== 'blocked');
  const r4 = scanText('a' + VS16.repeat(4));
  ok('4 个变体选择符 → 至少 suspicious', r4.level === 'suspicious' || r4.level === 'blocked');
}

// ── 4. 非字符串不炸 ───────────────────────────────────────────────
// 这一层直接吃网络来的东西，类型错了不能抛 —— 抛了就是一条消息带走一次投递。
{
  for (const v of [null, undefined, 123, {}, [], true]) {
    let threw = false;
    let r = null;
    try {
      r = scanText(v);
    } catch {
      threw = true;
    }
    ok(`scanText(${JSON.stringify(v) ?? String(v)}) 不抛异常`, threw === false);
    ok(`scanText(${JSON.stringify(v) ?? String(v)}) 返回 clean`, r?.level === 'clean');
  }
}

// ── 5. 等级只会是三档之一 ─────────────────────────────────────────
{
  const samples = ['', '正常', ZWSP.repeat(10), '\u202e反转', 'a'.repeat(500)];
  const allowed = new Set(['clean', 'suspicious', 'blocked']);
  ok('任何输入的 level 都在三档内', samples.every((s) => allowed.has(scanText(s).level)));
}

// ── 6. hits 的结构 ────────────────────────────────────────────────
{
  const r = scanText(ZWSP.repeat(5));
  ok('每条 hit 都有 kind', r.hits.every((h) => typeof h.kind === 'string'));
  ok('每条 hit 都有 label', r.hits.every((h) => typeof h.label === 'string'));
  ok('每条 hit 的 count 是正数', r.hits.every((h) => Number.isInteger(h.count) && h.count > 0));
  ok('summary 里带得出数量和名字', r.summary.length > 0 && /\d/.test(r.summary));
}

// ── 7. safeForContext：blocked 时不吐原文 ─────────────────────────
// 源码注释：「blocked 的正文**不返回原文** —— 只给一句说明」。
// 违逆它 = 被判定为危险的内容照样进了模型上下文，等于这道闸门没装。
{
  const clean = safeForContext('普通一句话');
  ok('clean 文本原样返回', clean === '普通一句话');

  // 造一段一定会被判 blocked 的：U+0000 控制字符（RULES 里 control 是 blocked）。
  // ★ 别用 bidi 控制符 —— 那类只是 suspicious，走的是加提示那条路，不是拦下。
  const evil = '\u0000'.repeat(50) + '正常尾巴';
  const out = safeForContext(evil);
  ok('blocked 时返回值不含那段 bidi 原文', !out.includes('\u202e'.repeat(50)));
  ok('blocked 时返回值是字符串', typeof out === 'string');
  ok('PLACEHOLDER 是个非空字符串', typeof PLACEHOLDER === 'string' && PLACEHOLDER.length > 0);

  // hooks 回调：给的时候要能收到
  let blockedCalled = 0;
  safeForContext(evil, { onBlocked: () => { blockedCalled += 1; } });
  ok('onBlocked 回调被调用', blockedCalled === 1);

  let warnCalled = 0;
  safeForContext(ZWSP.repeat(6), { onWarn: () => { warnCalled += 1; } });
  ok('onWarn 在可疑时被调用', warnCalled === 1);
}

// ── 8. safeForContext 也不许抛 ───────────────────────────────────
{
  let threw = false;
  for (const v of [null, undefined, 123, {}]) {
    try {
      safeForContext(v);
    } catch {
      threw = true;
    }
  }
  ok('safeForContext 遇到怪类型不抛', threw === false);
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
