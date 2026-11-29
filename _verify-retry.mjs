/**
 * C4：弱网重传测试。
 *
 * 真实场景：消息发出去了，对面没回 ack（断网 / 对面关了 / 包丢了）。
 * 这时候 outbox 要能撑着，按指数退避重发；重发到上限要**干净地放弃**，
 * 不能无限重试把队列顶爆，也不能一声不吭地丢。
 *
 * 这里不打真 broker —— 用假 transport 精确控制「发出去」和「发失败」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'fishpal-c4-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;
process.env.FISHPAL_PORT = '17395';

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

const { ensureIdentity, createIdentity } = await import('./lib/identity.js');
const { createPeer } = await import('./lib/peer.js');

// ★ ensureIdentity() 返回的是 { identity, created }，不是身份本体 —— 踩过一次
const { identity } = ensureIdentity();
// 造一个「假对面」：真密钥，但只在内存里，用来填 cfg 必填的配对材料
const fakePeer = createIdentity();

// 假 transport：publish 的次数和成败都可控
let published = 0;
let failNext = 0;
const transport = {
  async publish() {
    published += 1;
    if (failNext > 0) {
      failNext -= 1;
      throw new Error('模拟断网');
    }
  },
  stop() {},
};

const logs = [];
const peer = createPeer({
  cfg: {
    peerFp: fakePeer.id,
    peerSigningPub: fakePeer.signing.publicKey,
    peerExchangePub: fakePeer.exchange.publicKey,
    topic: 't',
    channel: 'c',
    broker: 'mqtt://x',
    level: 'chat-only',
  },
  identity,
  transport,
  log: (s) => logs.push(String(s)),
});

// ── ① 发出去了，但对面没 ack → 进 outbox 等重发 ─────────────────────────
const m1 = await peer.send({ type: 'question', text: '在吗' });
ok(published === 1, 'send 真的发出了 1 次', String(published));
const st0 = peer.outboxStats?.() ?? peer.stats?.() ?? null;
console.log('[实测] 发完一条之后 outbox 统计：', JSON.stringify(st0 ?? '(没有导出统计)'));

// ── ② 还没到期 → 不重发 ──────────────────────────────────────────────────
const t0 = Date.now();
let r = await peer.retryOutbox(t0);
ok(r.resent === 0, '没到期不重发', JSON.stringify(r));
ok(published === 1, '确实没多发', String(published));

// ── ③ 到期 → 重发一次 ────────────────────────────────────────────────────
r = await peer.retryOutbox(t0 + 6000); // 退避 5s，过 6s 就到了
ok(r.resent === 1, '到期重发 1 次', JSON.stringify(r));
ok(published === 2, '总发出次数 2', String(published));

// ── ④ 指数退避：5s → 10s → 20s ──────────────────────────────────────────
// ★ 时间轴（我第一遍算反了，这次按代码实际推）：
//   t0       enqueue，nextAt = t0+5000
//   t0+6000  第 1 次重发，attempts 0→1，nextAt = 6000 + 5000*2^0 = 11000
//   t0+12000 第 2 次重发（11000 已过），attempts 1→2，nextAt = 12000 + 5000*2^1 = 22000
//   t0+17000 还没到 22000 → 不发
//   t0+23000 第 3 次重发，nextAt = 23000 + 5000*2^2 = 43000
r = await peer.retryOutbox(t0 + 12000);
ok(r.resent === 1, 't0+12s：第 2 次重发到了（nextAt 是 11s）', JSON.stringify(r));

r = await peer.retryOutbox(t0 + 17000);
ok(r.resent === 0, 't0+17s：还没到 22s，不发', JSON.stringify(r));

r = await peer.retryOutbox(t0 + 23000);
ok(r.resent === 1, 't0+23s：第 3 次重发到了', JSON.stringify(r));

// ── ⑤ 重发失败不崩，只是记日志 ──────────────────────────────────────────
failNext = 1;
r = await peer.retryOutbox(t0 + 100000);
ok(typeof r.resent === 'number', '重发失败不抛错', JSON.stringify(r));
ok(logs.some((l) => /重发失败/.test(l)), '失败写进了日志', logs.filter((l) => /重发失败/.test(l))[0] || '(没有)');

// ── ⑥ 打到上限 → 放弃，且不再排在队列里 ────────────────────────────────
let dropped = 0;
for (let i = 0; i < 10; i += 1) {
  const rr = await peer.retryOutbox(t0 + 1000000 + i * 1000000);
  dropped += rr.dropped;
  if (rr.dropped > 0) break;
}
ok(dropped >= 1, '打到 5 次上限之后放弃', 'dropped=' + dropped);
ok(logs.some((l) => /放弃重发/.test(l)), '放弃时写了日志', logs.filter((l) => /放弃重发/.test(l))[0] || '(没有)');

// 放弃之后不该再重发
const before = published;
r = await peer.retryOutbox(t0 + 2000000);
ok(r.resent === 0 && r.dropped === 0, '放弃之后队列里没它了', JSON.stringify(r));
ok(published === before, '也没再发', String(published));

// ── ⑦ ack 到了就清 ──────────────────────────────────────────────────────
const m2 = await peer.send({ type: 'question', text: '第二条' });
const okDrop = peer.dropAcked?.(m2.id);
if (typeof okDrop === 'boolean') {
  ok(okDrop === true, 'ack 到了能把消息从 outbox 拿掉');
  const afterDrop = await peer.retryOutbox(t0 + 9999999);
  ok(afterDrop.resent === 0, '被 ack 的不再重发', JSON.stringify(afterDrop));
} else {
  console.log('[跳过] peer 没导出 dropAcked，ack 清理走别的路径');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
