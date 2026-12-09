/**
 * C18：签名面覆盖整个信封 + context.compact 真的被调用。
 *
 * 两条都是「写了但没生效」的形状：
 *   ① signingInput 只覆盖 id/thread_id/from/sha256(text) → 改 type/at/context 不破签名
 *   ② context.compact 写好了（含 touch/isActive），但 lib 里**零调用** → 等于死代码
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpc18-'));
process.env.FISHPAL_HOME = tmp;

const C = await import('../lib/crypto.js');
const P = await import('../lib/protocol.js');
const ctx = await import('../lib/context.js');
const { createIdentity } = await import('../lib/identity.js');

let pass = 0;
const fails = [];
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? ' → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
};

const me = createIdentity();
const sk = me.signing.privateKey;
const pk = me.signing.publicKey;

// ══════════════════════ ① signingInputV2 覆盖整个信封 ══════════════════════

const base = P.newMessage({ type: 'chat', from: me.id, text: '你好', seq: 1 });
const sig2 = C.signPayload(P.signingInputV2(base), sk);
const v2ok = (m) => C.verifyPayload(P.signingInputV2(m), sig2, pk);

ok('原样的信封：v2 验签通过', v2ok(base) === true);

// 每一处改一个字段，都必须让签名挂掉 —— 这是这次修的核心
const mutations = [
  ['type', 'question'],
  ['at', '2020-01-01T00:00:00.000Z'],
  ['thread_id', 'a-different-thread'],
  ['reply_to', 'some-other-id'],
  ['context', '被塞进别的上下文'],
  ['seq', 99999],
  ['epoch', '1999-01-01'],
  ['interrupt', true],
  ['nonce', 'deadbeef'],
];
for (const [field, val] of mutations) {
  const tampered = { ...base, [field]: val };
  ok(`★ 改 ${field} → v2 验签必须失败`, v2ok(tampered) === false, '居然还是通过了');
}

// 改 text 也要挂（v1 只算 hash，v2 也覆盖）
ok('★ 改 text → v2 验签失败', v2ok({ ...base, text: '被改了' }) === false);

// origin / fromName 是「自称」，**故意不进签名面**
const sigB = C.signPayload(P.signingInputV2(base), sk);
ok('改 origin（自称标签）不破坏 v2 签名', C.verifyPayload(P.signingInputV2({ ...base, origin: '别的窗' }), sigB, pk) === true);
ok('改 fromName（回信昵称）不破坏 v2 签名', C.verifyPayload(P.signingInputV2({ ...base, fromName: '别名' }), sigB, pk) === true);

// 规范性：字段顺序固定、缺失一律 null → 同一个信封永远同一个串
ok('signingInputV2 是确定性的（同输入同输出）', P.signingInputV2(base) === P.signingInputV2({ ...base }));
ok('缺字段的信封也能算（不抛）', typeof P.signingInputV2({}) === 'string');
ok('分隔符不靠字符拼接（text 里带 | 不会造歧义）',
  P.signingInputV2({ ...base, text: 'a|b' }) !== P.signingInputV2({ ...base, text: 'a', thread_id: 'b' }));

// ══════════════════════ ② 双签与降级攻击 ══════════════════════

const withBoth = { ...base };
withBoth.signature = sig2;
withBoth.signature_v1 = C.signPayload(P.signingInput(base), sk);
withBoth.sig_v = 2;

ok('新版消息同时带 signature 和 signature_v1', !!withBoth.signature && !!withBoth.signature_v1);
ok('新版消息 sig_v = 2', withBoth.sig_v === 2);
ok('newMessage 不预填 sig_v（否则只签 v1 的地方会被误判）', base.sig_v === null, String(base.sig_v));

// 降级攻击：把 sig_v 和 signature_v1 都删掉，逼接收方走 v1 —— signature 是 v2 签的，v1 必然对不上
const downgraded = { ...withBoth };
downgraded.sig_v = null;
delete downgraded.signature_v1;
ok('★ 降级攻击（删 sig_v + signature_v1）→ v1 验签失败',
  C.verifyPayload(P.signingInput(downgraded), downgraded.signature, pk) === false,
  '降级成功了');

// 老消息（只有 v1 签名、没有 sig_v）仍然能验 —— 兼容
const legacy = P.newMessage({ type: 'chat', from: me.id, text: '老版本发的', seq: 2 });
legacy.signature = C.signPayload(P.signingInput(legacy), sk);
ok('老消息（只有 v1 签名）仍能验过 —— 兼容', C.verifyPayload(P.signingInput(legacy), legacy.signature, pk) === true);

// ══════════════════════ ③ context.compact 真的被调用 ══════════════════════

// 行为：活跃 thread 留原文，不活跃压摘要
ctx.reset();
ctx.touch('t-active');
const nowIso = (offsetMin) => new Date(Date.now() - offsetMin * 60_000).toISOString();
const msgs = [
  { id: '1', thread_id: 't-active', type: 'chat', text: '刚说的', at: nowIso(1) },
  { id: '2', thread_id: 't-old', type: 'chat', text: '很久以前', at: nowIso(120) },
  { id: '3', thread_id: 't-old', type: 'ack', text: '回执', at: nowIso(119) },
  { id: '4', type: 'chat', text: '没有会话', at: nowIso(200) },
];
const out = ctx.compact(msgs);
ok('活跃 thread 的消息留在 active 里', out.active.length === 1 && out.active[0].id === '1', JSON.stringify(out.active.map((m) => m.id)));
ok('ack 在压缩时被丢掉', out.dropped === 1, String(out.dropped));

// ★ 2026-12-10（评审第 7 轮）：handoff_result 曾被误归进 DROP_ON_COMPACT ——
//   它不是回执，protocol.js 把它判成 'followup'（要唤醒宿主），ui.js 当交接单渲染。
//   丢掉它 = 断线期间对面干完活回传的结果直接消失（mailbox 有、会话没有、不唤醒）。
const msgs2 = [
  { id: 'a', thread_id: 't-active', type: 'chat', text: '刚说的', at: nowIso(1) },
  { id: 'b', thread_id: 't-active', type: 'handoff_result', text: '活干完了', at: nowIso(1) },
];
ctx.reset();
ctx.touch('t-active');
const out2 = ctx.compact(msgs2);
ok('★ handoff_result **不**被丢掉（活跃 thread）',
  out2.dropped === 0 && out2.active.some((m) => m.type === 'handoff_result'),
  `dropped=${out2.dropped} active=${JSON.stringify(out2.active.map((m) => m.type))}`);
ok('★ DROP_ON_COMPACT 里只有 ack', ctx.DROP_ON_COMPACT.size === 1 && ctx.DROP_ON_COMPACT.has('ack'),
  JSON.stringify([...ctx.DROP_ON_COMPACT]));
ok('不活跃的压成摘要', out.digest.length >= 1, String(out.digest.length));
ok('摘要里带条数', out.digest.some((d) => /\d+ 条/.test(d)), JSON.stringify(out.digest));

// 静态：lib 里真的有调用点（以前是零调用）
const idx = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
ok('★ index.js 里 context.compact 有真实调用（以前零调用）', /context\.compact\(/.test(idx), '还是没人调');
ok('调用点在 flushPendingInjects 里（补投前先压）',
  /function flushPendingInjects\(\)[\s\S]{0,3000}context\.compact\(/.test(idx), '不在补投里');
ok('压缩失败不挡投递（try/catch 包住，退回逐条投）',
  /try\s*\{[\s\S]{0,200}context\.compact\([\s\S]{0,200}\}\s*catch/.test(idx), '没有兜底');

// context 模块的导出仍然完整
ok('context.tail 导出在（touch/isActive/compact 都还活着）',
  ['touch', 'isActive', 'compact', 'shouldDrop', 'reset'].every((k) => typeof ctx[k] === 'function'));

console.log('');
if (fails.length) {
  console.log('失败：');
  for (const f of fails) console.log('  ✗ ' + f);
  console.log(`结果：${pass} 通过，${fails.length} 失败`);
  process.exit(1);
}
console.log(`结果：${pass} 通过，0 失败`);
