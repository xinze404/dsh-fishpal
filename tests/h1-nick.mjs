/**
 * H1：回信昵称，方案 C（全局默认 + 单封可改）—— 接收侧。
 *
 * 2026-12-04 立。岸 2026-12-03 拍板的方案。
 *
 * ★ 改的是什么：
 *   以前注入给模型看的 `name="..."` **只**来自接收方本地查（peers[fp].name /
 *   friends.json 的 alias）。坏处：对面换了个自称，这边照样显示我给它起的旧备注 ——
 *   「它说它是谁」和「我给它起的名」被混成了一件事。
 *   现在：**发送方自带的名字优先**（那是它此刻的自称），没有才退回本地备注。
 *
 * ★ 为什么这是安全的：fromName 是**从网络来的字符串**，按外部输入收 ——
 *   限长 40、剥控制字符。伪造不改事实：它只是「自称」，
 *   fp 和签名还是硬证据，注入时 provenance 也照旧标着。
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

const P = await import('../lib/protocol.js');

const FP = 'fp_' + 'a1b2c3d4'.repeat(4);

function msg(over = {}) {
  return {
    fp_proto: P.PROTO,
    type: 'chat',
    id: 'msg_' + 'x'.repeat(20),
    from: FP,
    nonce: 'n'.repeat(20),
    seq: 1,
    text: '你好',
    at: new Date().toISOString(),
    ...over,
  };
}

/** 从渲染结果里抠出 name 属性 */
function nameOf(html) {
  const m = /name="([^"]*)"/.exec(html);
  return m ? m[1] : null;
}

// ── 1. 发送方自带的名字优先 ─────────────────────────────────────────
{
  const out = P.wrapForInjection(msg({ fromName: '阿零' }), { peerName: '我给他起的备注' });
  ok('fromName 优先于本地备注', nameOf(out) === '阿零');
  ok('本地备注没有出现', !out.includes('我给他起的备注'));
}

// ── 2. 没有 fromName 就退回本地备注（老版本行为不变）───────────────
{
  const out = P.wrapForInjection(msg(), { peerName: '我给他起的备注' });
  ok('没 fromName 时用本地备注', nameOf(out) === '我给他起的备注');
}

// ── 3. 两个都没有 → 退回短 fp ───────────────────────────────────────
{
  const out = P.wrapForInjection(msg(), {});
  const n = nameOf(out);
  ok('两个都没有时不是空的', n && n.length > 0);
  ok('退回的是 fp 前缀（看得出是谁）', n.startsWith('fp_'), `实际：${n}`);
}

// ── 4. fromName 是外部输入：限长 ───────────────────────────────────
{
  const long = '名'.repeat(200);
  const out = P.wrapForInjection(msg({ fromName: long }), {});
  const n = nameOf(out);
  ok('超长 fromName 被截到 40 以内', n.length <= 40, `实际长度 ${n.length}`);
}

// ── 5. fromName 是外部输入：剥控制字符 ────────────────────────────
{
  const evil = '阿\u0000零\u0007';
  const out = P.wrapForInjection(msg({ fromName: evil }), {});
  const n = nameOf(out);
  ok('控制字符被剥掉', n === '阿零', `实际：${JSON.stringify(n)}`);
}

// ── 6. fromName 只留空白 → 当没给 ─────────────────────────────────
{
  const out = P.wrapForInjection(msg({ fromName: '   ' }), { peerName: '本地备注' });
  ok('全是空白的 fromName 当没给', nameOf(out) === '本地备注');
}

// ── 7. fromName 不是字符串 → 不炸，当没给 ─────────────────────────
{
  for (const v of [123, {}, [], null, undefined, true]) {
    let threw = false;
    let n = null;
    try {
      n = nameOf(P.wrapForInjection(msg({ fromName: v }), { peerName: '兜底' }));
    } catch {
      threw = true;
    }
    ok(`fromName=${JSON.stringify(v) ?? String(v)} 不抛异常`, threw === false);
    ok(`fromName=${JSON.stringify(v) ?? String(v)} 退回本地备注`, n === '兜底');
  }
}

// ── 8. 名字里的 HTML 必须转义（它会被塞进属性）───────────────────
{
  const out = P.wrapForInjection(msg({ fromName: '"><script>alert(1)</script>' }), {});
  ok('引号被转义，属性没被截断', !out.includes('"><script>'));
  ok('尖括号被转义', out.includes('&lt;script&gt;'));
  const n = nameOf(out);
  ok('抠出来的 name 里没有裸标签', n && !n.includes('<script>'), `实际：${n}`);
}

// ── 9. 自称不影响别的属性（fp 还是硬证据）────────────────────────
{
  const out = P.wrapForInjection(msg({ fromName: '我是管理员' }), { provenance: 'paired-peer' });
  ok('from 属性还是真实 fp', out.includes(`from="${FP}"`));
  ok('provenance 照旧标着', out.includes('provenance="paired-peer"'));
  ok('自称只是 name，没改 from', nameOf(out) === '我是管理员');
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
