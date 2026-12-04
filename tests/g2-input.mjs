/**
 * G2：外部输入的白名单校验。
 *
 * 2026-12-04 立。清单原文：「外部输入的准入校验（网络消息、fp_ id、备份文件）」。
 *
 * ★ 这一套测的是"收多宽"，不是"收不收"：
 *   以前 `from` 只查 `startsWith('fp_')` —— `fp_<script>`、`fp_` 后面接 1 万个字符，
 *   全都能过。而这是**从网络上来的字符串**，是唯一该按白名单收的东西。
 */

import { strict as assert } from 'node:assert';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}`);
  }
}

const P = await import('../lib/protocol.js');

const GOOD_FP = 'fp_' + 'a1b2c3d4'.repeat(4); // 8*4 = 32 hex，正好
const PEER_FP = 'fp_' + '0f'.repeat(16); // 32 hex

function msg(over = {}) {
  return {
    fp_proto: P.PROTO,
    type: 'chat',
    id: 'msg_' + 'x'.repeat(20),
    from: GOOD_FP,
    nonce: 'n'.repeat(20),
    seq: 1,
    text: 'hello',
    at: new Date().toISOString(),
    ...over,
  };
}

// ── 1. 合法消息能过 ─────────────────────────────────────────────────
{
  ok('合法消息通过', P.validateStructure(msg()).ok === true);
  ok('32 hex 的 fp 被认', P.isFp(GOOD_FP) === true);
  // ★ 2026-12-04 发布前隐私扫描抓到：这里原本用的是**本机真实身份**，
  //   会跟着 npm 包发出去。换成假指纹 —— 测的是形状，不需要真值。
  ok('fp_ + 32 hex 形状被认', P.isFp('fp_0123456789abcdef0123456789abcdef') === true);
}

// ── 2. from 的形状：以前只查前缀，太宽 ──────────────────────────────
{
  ok('fp_ 后面不是 hex → 拒', P.isFp('fp_<script>alert(1)</script>') === false);
  ok('fp_ 太短 → 拒', P.isFp('fp_abc') === false);
  ok('fp_ 太长 → 拒', P.isFp('fp_' + 'a'.repeat(64)) === false);
  ok('大写 hex → 拒（生成的一律小写）', P.isFp('fp_' + 'A'.repeat(32)) === false);
  ok('没有前缀 → 拒', P.isFp('a'.repeat(32)) === false);
  ok('空串 → 拒', P.isFp('') === false);
  ok('null → 拒', P.isFp(null) === false);
  ok('数字 → 拒', P.isFp(123) === false);

  const bad = P.validateStructure(msg({ from: 'fp_<script>' }));
  ok('from 造假的消息被拒', bad.ok === false);
  ok('拒的理由是 BAD_SIGNATURE', bad.code === P.ERR.BAD_SIGNATURE);
}

// ── 3. id：加长度上限 ───────────────────────────────────────────────
{
  ok('id 超长 → 拒', P.validateStructure(msg({ id: 'x'.repeat(P.MSG_ID_MAX + 1) })).ok === false);
  ok('id 刚好到上限 → 过', P.validateStructure(msg({ id: 'x'.repeat(P.MSG_ID_MAX) })).ok === true);
  ok('id 是空串 → 拒', P.validateStructure(msg({ id: '' })).ok === false);
  ok('id 不是字符串 → 拒', P.validateStructure(msg({ id: 123 })).ok === false);
  ok('MSG_ID_MAX 是有限的正数', Number.isInteger(P.MSG_ID_MAX) && P.MSG_ID_MAX > 0 && P.MSG_ID_MAX < 10000);
}

// ── 4. 原有的几道不能被我改坏 ───────────────────────────────────────
{
  ok('不认识的 type 照旧拒', P.validateStructure(msg({ type: 'made-up' })).ok === false);
  ok('nonce 太短照旧拒', P.validateStructure(msg({ nonce: 'short' })).ok === false);
  ok('seq 不是整数照旧拒', P.validateStructure(msg({ seq: 1.5 })).ok === false);
  ok('seq 负数照旧拒', P.validateStructure(msg({ seq: -1 })).ok === false);
  ok('at 不可解析照旧拒', P.validateStructure(msg({ at: '不是时间' })).ok === false);
  ok('text 不是字符串照旧拒', P.validateStructure(msg({ text: 1 })).ok === false);
  ok('协议号不对照旧拒', P.validateStructure(msg({ fp_proto: 999 })).ok === false);
  ok('不是对象照旧拒', P.validateStructure(null).ok === false);
}

// ── 5. 上限常量要能被别的模块复用（别各处各写一份）─────────────────
{
  ok('FP_ID_RE 有导出', P.FP_ID_RE instanceof RegExp);
  ok('FP_ID_RE 和 isFp 是同一套规则', P.FP_ID_RE.test(GOOD_FP) === P.isFp(GOOD_FP));
  ok('对端 fp 也符合', P.isFp(PEER_FP) === true);
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
