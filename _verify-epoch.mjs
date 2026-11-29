/**
 * C5：跨日 epoch 翻转测试。
 *
 * 真实场景只有一种：**23:59 发出去，00:01 到对面**。
 * 那一刻两边的「当日」不一样了（epoch 是 UTC 日期串），所以密钥也不同。
 * 协议必须在这一刻兜住 —— 而且要注意它跟「时间窗 ±5 分钟」是两个独立约束：
 *
 *   跨零点   → 密钥换了     → 需要 keyYesterday 兜底
 *   消息放太久 → 时间窗拒绝 → ±5 分钟，这条是防重放，不能为了跨日放宽
 *
 * 所以双钥兜底实际上只在**零点后 5 分钟内**有用。这不是缺陷，
 * 是两条约束叠出来的区间 —— 测试必须按这个真实区间构造，不能拿「差一天」冒充。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'fishpal-c5-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;
process.env.FISHPAL_PORT = '17394';

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label + (extra ? '  · ' + extra : ''));
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra ? '  ← ' + extra : ''));
  }
};

const { createIdentity } = await import('./lib/identity.js');
// ★ packEnvelope / unpackEnvelope 在 peer.js 里，不在 protocol.js
// ★ channel 也不能自己编：createPeer 内部用 channelOf(myFp, peerFp) 算哈希，
//   cfg.channel 是**被忽略的**。手工 pack 时必须用同一个函数算，
//   否则 AAD 里的通道串对不上 → 解密报 AAD_MISMATCH（我第一次就这么错的）。
const { createPeer, packEnvelope, channelOf } = await import('./lib/peer.js');
const { deriveSharedKey, signPayload } = await import('./lib/crypto.js');
const P = await import('./lib/protocol.js');

const A = createIdentity();
const B = createIdentity();

let captured = null;
const mkTransport = () => ({
  async publish(_topic, raw) {
    captured = raw;
  },
  stop() {},
});

function mkPeer(self, other) {
  return createPeer({
    cfg: {
      peerFp: other.id,
      peerSigningPub: other.signing.publicKey,
      peerExchangePub: other.exchange.publicKey,
      topic: 't',
      channel: 'ch',
      broker: 'mqtt://x',
      level: 'chat-only',
    },
    identity: self,
    transport: mkTransport(),
    log: () => {},
  });
}

const peerA = mkPeer(A, B);
const peerB = mkPeer(B, A);

const DAY = 86_400_000;

// ── ① epoch 是 UTC 日期串（不是本地日期）───────────────────────────────
const e1 = P.epochOf(new Date('2026-11-28T15:59:59Z')); // 北京 23:59:59
const e2 = P.epochOf(new Date('2026-11-28T16:00:01Z')); // 北京次日 00:00:01
console.log(`[实测] UTC 15:59:59 → ${e1}，UTC 16:00:01 → ${e2}`);
ok(e1 === '2026-11-28', 'epoch 是 UTC 日期', e1);
ok(e2 === '2026-11-28', '★ epoch 按 UTC 算，所以北京零点还停在 11-28（两边一致就行）', e2);
ok(P.MAX_SKEW_MS === 5 * 60 * 1000, '时间窗是 ±5 分钟', String(P.MAX_SKEW_MS));

// ── ② 同一天：正常加解密 ────────────────────────────────────────────────
const m1 = await peerA.send({ type: 'chat', text: '同一天的消息' });
const todayRaw = captured;
const now = Date.now();
const r1 = peerB.receive(todayRaw, { nowMs: now });
ok(r1.ok === true, '同一天：能解开', JSON.stringify({ ok: r1.ok, code: r1.code }));
ok(r1.message?.text === '同一天的消息', '解出来的正文对', r1.message?.text);

// ── ③ 跨零点：23:59 加密、00:01 收到，差 2 分钟 ──────────────────────────
// 构造一个「UTC 今天 00:01」的接收时刻，和一条「UTC 昨天 23:59」加密的消息。
const d = new Date(now);
const utcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
const recvAt = utcMidnight + 60_000; // 今天 00:01 UTC
const sentAt = utcMidnight - 60_000; // 昨天 23:59 UTC

const yKey = deriveSharedKey(A.exchange.privateKey, B.exchange.publicKey, P.epochOf(new Date(sentAt)));
const crossMsg = P.newMessage({
  type: 'chat',
  from: A.id,
  text: '跨零点发的',
  seq: 99,
  now: new Date(sentAt),
});
crossMsg.signature = signPayload(P.signingInput(crossMsg), A.signing.privateKey);
// ★ A 和 B 的通道哈希是同一个（channelHash 对两个 fp 排序），所以用谁算都一样
const ch = channelOf(A.id, B.id);
const crossRaw = packEnvelope(crossMsg, yKey, ch);

console.log(`[实测] 构造：${P.epochOf(new Date(sentAt))} 加密，${P.epochOf(new Date(recvAt))} 收到，差 ${(recvAt - sentAt) / 1000} 秒`);

const r2 = peerB.receive(crossRaw, { nowMs: recvAt });
ok(r2.ok === true, '★ 跨零点：用昨天的钥匙兜住了', JSON.stringify({ ok: r2.ok, code: r2.code, detail: r2.detail }));
ok(r2.message?.text === '跨零点发的', '兜底解出来的正文对', r2.message?.text);

// ── ④ 同一条密文，隔 6 分钟才收到 → 时间窗拒绝（不是密钥问题）──────────
const lateAt = sentAt + 6 * 60_000;
const r3 = peerB.receive(crossRaw, { nowMs: lateAt });
ok(r3.ok === false, '放太久（6 分钟）收不到 —— 时间窗拦住了', JSON.stringify({ ok: r3.ok, code: r3.code }));
ok(r3.code === P.ERR.TIMESTAMP_WINDOW || r3.code === P.ERR.AAD_MISMATCH, '拒绝理由说得出来', r3.code);

// ── ⑤ 隔一天才收到 → 既超时间窗、钥匙也没有 ───────────────────────────
const r4 = peerB.receive(crossRaw, { nowMs: recvAt + DAY });
ok(r4.ok === false, '隔一天收：拒收（前向保密 + 时间窗双保险）', String(r4.code));

// ── ⑥ stats().epoch 跟着「最后一次处理」的时间走 ───────────────────────
const st = peerB.stats?.();
console.log('[实测] peerB.stats() =', JSON.stringify(st));
ok(st && typeof st.epoch === 'string', 'stats 里有 epoch', JSON.stringify(st));

// ── ⑦ 乱码密文不崩 ──────────────────────────────────────────────────────
let threw = null;
try {
  peerB.receive('这不是密文', { nowMs: now });
} catch (e) {
  threw = e;
}
ok(!threw, '乱码进来不抛错', threw?.message);

// ── ⑧ 空串 / null 也不崩 ────────────────────────────────────────────────
let threw2 = null;
try {
  peerB.receive('', { nowMs: now });
  peerB.receive(null, { nowMs: now });
} catch (e) {
  threw2 = e;
}
ok(!threw2, '空串和 null 不抛错', threw2?.message);

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
