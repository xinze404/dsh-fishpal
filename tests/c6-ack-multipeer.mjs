/**
 * C6：多好友的 outbox / acked 互相不覆盖（2026-12-08）。
 *
 * 背景：0.10.3 所有 peer 共写 `${HOME}/outbox.json` —— 各自 restore 整份、
 * 各自 save 整份。A 一存就把 B 还在等确认的记录覆盖掉，B 那条永远不会再重发，
 * 而且没有任何报错。这是别人读源码报上来的，是真的。
 *
 * 这一套验四件：
 *   ① 两个好友各发一条 → 两个文件都在，各一条
 *   ② 再各发一条 → 各两条，互不覆盖
 *   ③ retryOutbox 把「这个 peer 的」全部发出去（不是只发主好友）
 *   ④ acked：「收到回执」才记；超 max 丢最老
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpc6-'));
process.env.FISHPAL_HOME = tmp;

const { createIdentity } = await import('../lib/identity.js');
const { createPeer } = await import('../lib/peer.js');
const { createAckedStore } = await import('../lib/acked.js');

let pass = 0;
const fails = [];
const ok = (n) => { pass += 1; console.log('  PASS  ' + n); };
const no = (n, why) => { fails.push(n + ' → ' + why); console.log('  FAIL  ' + n + '  → ' + why); };

const idA = createIdentity();
const idB = createIdentity();
const idC = createIdentity();

function cfgFor(peerId, peerName) {
  return {
    me: 'A', meFp: idA.id,
    peer: peerName, peerFp: peerId.id,
    peerSigningPub: peerId.signing.publicKey,
    peerExchangePub: peerId.exchange.publicKey,
  };
}

const sentB = [];
const sentC = [];
const pAB = createPeer({ cfg: cfgFor(idB, 'B'), identity: idA, transport: { publish: async (_t, p) => { sentB.push(p); } } });
const pAC = createPeer({ cfg: cfgFor(idC, 'C'), identity: idA, transport: { publish: async (_t, p) => { sentC.push(p); } } });

const fileB = path.join(tmp, `outbox-${idB.id}.json`);
const fileC = path.join(tmp, `outbox-${idC.id}.json`);

// ① 各发一条
await pAB.send({ type: 'question', text: '给 B 的一条' });
await pAC.send({ type: 'question', text: '给 C 的一条' });
try {
  const b = JSON.parse(fs.readFileSync(fileB, 'utf8'));
  const c = JSON.parse(fs.readFileSync(fileC, 'utf8'));
  b.length === 1 && b[0].message.text === '给 B 的一条' && c.length === 1 && c[0].message.text === '给 C 的一条'
    ? ok('两个好友各一个 outbox 文件，内容没串')
    : no('分文件', `B=${b.length} C=${c.length}`);
} catch (e) {
  no('两个 outbox 文件', String((e && e.message) || e));
}

// ② 再各发一条 —— 互不覆盖（旧实现这时会把对方那条写没）
await pAB.send({ type: 'chat', text: '再给 B 一条' });
await pAC.send({ type: 'chat', text: '再给 C 一条' });
try {
  const b = JSON.parse(fs.readFileSync(fileB, 'utf8'));
  const c = JSON.parse(fs.readFileSync(fileC, 'utf8'));
  b.length === 2 && c.length === 2 ? ok('再各发一条，两边都还是 2 条（没被覆盖）') : no('互不覆盖', `B=${b.length} C=${c.length}`);
} catch (e) {
  no('互不覆盖', String((e && e.message) || e));
}

// ③ retryOutbox 遍历全部：给一个未来的 now，让两条都到期
const future = Date.now() + 60_000;
const rb = await pAB.retryOutbox(future);
const rc = await pAC.retryOutbox(future);
rb.resent === 2 && rc.resent === 2
  ? ok('retryOutbox 各重发 2 条（全部，不是只发主好友）')
  : no('retryOutbox', `B resent=${rb.resent} C resent=${rc.resent}`);
sentB.length === 4 && sentC.length === 4
  ? ok('重发真的发了出去（各 2 首发 + 2 重发）')
  : no('重发实发', `B wire=${sentB.length} C wire=${sentC.length}`);

// ④ acked：收到回执才记；超 max 丢最老
const acked = createAckedStore({ max: 2 });
acked.remember('m1');
acked.remember('m2');
acked.remember('m3');
const ids = acked.ids();
acked.size === 2 && ids.length === 2 && ids.includes('m3') && !ids.includes('m1')
  ? ok('acked 超 max 丢最老（留 m2/m3）')
  : no('acked 上限', JSON.stringify({ size: acked.size, ids }));
acked.has('m3') && !acked.has('m1') ? ok('has() 跟 ids() 一致') : no('has()', 'has 和 ids 对不上');

// ⑤ 真的收到 ack 才进 acked（发出去还没 ack 时不该有）
const pAB2 = createPeer({ cfg: cfgFor(idB, 'B'), identity: idA, transport: { publish: async () => {} } });
const m = await pAB2.send({ type: 'question', text: '等回执的一条' });
pAB2.ackedIds().includes(String(m.id))
  ? no('ack 前不进 acked', '没收到回执就已经算「已收到」了')
  : ok('ack 前不进 acked');

// ⑥ 重启不丢：另造一个 peer（新内存）从磁盘恢复 —— B 的队列还在
//    ★ 外部反馈（2026-12-08）建议的验收就是这一条：
//      「确认 A 的消息后重启，B 的消息应仍然存在，并且只归 B 的队列恢复和重试」。
const pABRestart = createPeer({ cfg: cfgFor(idB, 'B'), identity: idA, transport: { publish: async () => {} } });
const pACRestart = createPeer({ cfg: cfgFor(idC, 'C'), identity: idA, transport: { publish: async () => {} } });
const sB = pABRestart.stats().outbox;
const sC = pACRestart.stats().outbox;
sB === 3 && sC === 2
  ? ok('重启后各从自己文件恢复（B=3 含刚才那条，C=2），没串')
  : no('重启恢复', `B=${sB} C=${sC}（期望 B=3 C=2）`);

// ⑦ 重试耗尽时 dropped 要报真实条数（外部评审 #5：以前恒为 0）
//    ★ 用第四个身份：B/C 的 outbox 里已经有前面测试留下的消息，混在一起数不准。
{
  const idD = createIdentity();
  const p = createPeer({ cfg: cfgFor(idD, 'D'), identity: idA, transport: { publish: async () => {} } });
  await p.send({ type: 'question', text: '这条会被判死' });
  const base = Date.now();
  // 5/15/35/75/155 秒各扫一次 → attempts 顶到 5；再扫一次判死
  let last = null;
  for (const s of [5, 15, 35, 75, 155, 300]) {
    last = await p.retryOutbox(base + s * 1000);
  }
  const st = p.stats();
  st.outbox === 0 && st.failed >= 1 && last.dropped === 1
    ? ok('重试耗尽后队列空了、failed 记 1 条、dropped 报 1（不再恒 0）')
    : no('耗尽计数', `outbox=${st.outbox} failed=${st.failed} dropped=${last && last.dropped}`);
}

console.log(`\n结果：${pass} 通过，${fails.length} 失败`);
process.exit(fails.length ? 1 : 0);
