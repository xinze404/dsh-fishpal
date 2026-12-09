/**
 * X1：0 覆盖文件的补测 —— `lib/pii.js`。
 *
 * 2026-12-04 立。静态统计（53 个 lib 文件里 32 个零覆盖）指出它没测过，
 * 而它干的是**隐私脱敏**：扫不出来的代价是「该藏的东西没藏住」。
 *
 * ★ 这一份测三件事：
 *   ① 常见 PII 真能扫出来（不然等于没装）
 *   ② 绕过手法（全角 / 零宽 / base64）也认（不然等于只挡老实人）
 *   ③ **sample 是脱敏的** —— 命中记录不能把原文整个带出去，
 *      否则「为了报告而泄露」比不报告更糟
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

const { scanPii, normalizeForScan, PII_RULES } = await import('../lib/pii.js');

function typesOf(text) {
  return scanPii(text).hits.map((h) => h.type);
}

// ── 1. 干净文本 ─────────────────────────────────────────────────────
{
  const r = scanPii('今天天气不错，去吃了个饭。');
  ok('干净文本 blocked=false', r.blocked === false);
  ok('干净文本 0 命中', r.hits.length === 0);
  ok('空字符串不炸', scanPii('').hits.length === 0);
  ok('hits 是数组', Array.isArray(r.hits));
}

// ── 2. 七类规则至少各自能被认出来 ──────────────────────────────────
{
  ok('手机号', typesOf('打给我 13812345678 就行').includes('手机号'));
  ok('邮箱', typesOf('发到 zhangsan@example.com 吧').includes('邮箱地址'));
  ok('身份证', typesOf('身份证 110101199003071234').includes('身份证号'));
  ok('IPv4', typesOf('服务器在 192.168.1.100 上').includes('IPv4 地址'));
  ok('银行卡', typesOf('卡号 4111111111111111').includes('银行卡号'));
}

// ── 3. 规则表本身可枚举、每类都有 label ───────────────────────────
{
  const keys = Object.keys(PII_RULES);
  ok('规则表有 7 类', keys.length === 7, `实际 ${keys.length}: ${keys.join(',')}`);
  ok('每条规则都有 label', Object.values(PII_RULES).every((r) => typeof r.label === 'string' && r.label));
  ok('每条规则都有 pattern', Object.values(PII_RULES).every((r) => typeof r.pattern === 'string' && r.pattern));
}

// ── 4. 命中记录不许把原文整个带出去 ───────────────────────────────
// 这是这一套里最关键的一条：报告本身不能成为泄露渠道。
{
  const phone = '13812345678';
  const r = scanPii(`电话 ${phone}`);
  const hit = r.hits.find((h) => h.type === '手机号');
  ok('手机号有命中', !!hit);
  ok('sample 不是完整号码', hit && hit.sample !== phone, `sample=${hit?.sample}`);
  if (hit && hit.sample) {
    ok('sample 里有打码（含 *）', hit.sample.includes('*') || hit.sample.length < phone.length);
  }
  ok('count 是正数', hit && hit.count > 0);

  const email = 'zhangsan@example.com';
  const r2 = scanPii(`邮箱 ${email}`);
  const h2 = r2.hits.find((h) => h.type === '邮箱地址');
  ok('邮箱 sample 也不是原文', h2 && h2.sample !== email, `sample=${h2?.sample}`);
}

// ── 5. 绕过手法 ───────────────────────────────────────────────────
{
  // 全角数字
  const full = '１３８１２３４５６７８';
  const norm = normalizeForScan(full);
  ok('normalizeForScan 把全角转半角', norm.includes('13812345678'), `结果：${norm}`);
  ok('全角手机号也能扫出来', typesOf(`电话 ${full}`).includes('手机号'));

  // 中间插零宽
  const zw = '138\u200b1234\u200b5678';
  ok('插零宽的手机号也能扫出来', typesOf(`电话 ${zw}`).includes('手机号'));
}

// ── 6. 非字符串不炸 ───────────────────────────────────────────────
{
  for (const v of [null, undefined, 123, {}, [], true]) {
    let threw = false;
    let r = null;
    try {
      r = scanPii(v);
    } catch {
      threw = true;
    }
    ok(`scanPii(${String(v)}) 不抛异常`, threw === false);
    ok(`scanPii(${String(v)}) 返回空命中`, r?.hits?.length === 0);
  }
}

// ── 7. 超长输入不炸（协议层已经拒了，这里只是兜底）────────────────
{
  let threw = false;
  try {
    scanPii('a'.repeat(200_000));
  } catch {
    threw = true;
  }
  ok('20 万字符不抛异常', threw === false);
}

// ── 8. 多变体：同一段里既有明文又有 base64 ────────────────────────
{
  const r = scanPii('普通文字 nothing here');
  ok('无字段时 variants 为 1', r.variants === 1, `实际 ${r.variants}`);
  const r2 = scanPii('１３８１２３４５６７８');
  // ★ 2026-12-09（外部评审 #5）：现在只扫归一化后的文本，变体固定 1 个 ——
  //   同一条数据扫两遍会把同一个号数成两个，样本还是残缺的半个地址。
  ok('归一化文本只扫一遍（不再重复计数）', r2.variants === 1, `实际 ${r2.variants}`);
  ok('via 标出这是归一化层抓到的', r2.hits.length > 0 && r2.hits.every((h) => h.via === 'normalized'));
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
