/**
 * 验证：自己发的回声被静默跳过，对面发的照常收。
 * 2026-11-28 —— 修 E_BAD_SIGNATURE 污染 stats 那个 bug 之后写的。
 *
 * 原理：MQTT 会把你自己 publish 的消息也推回给你（你也订阅了这个 topic）。
 * 假 transport 的 publish 拿到的是**密文 raw**，正好可以立刻喂回 receive，
 * 这就是真实的回声行为。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-echo-'));
process.env.FISHPAL_HOME = tmp;

const root = process.cwd();
const lib = (f) => pathToFileURL(path.join(root, 'lib', f)).href;
const peerMod = await import(lib('peer.js'));
const idMod = await import(lib('identity.js'));

let pass = 0, fail = 0;
const ok = (n, c, d = '') => {
  if (c) { pass++; console.log(`  PASS  ${n}`); }
  else { fail++; console.log(`  FAIL  ${n}${d ? '  ' + d : ''}`); }
};

// ── 造两个身份 ────────────────────────────────────────────────
const dirA = path.join(tmp, 'a'); fs.mkdirSync(dirA, { recursive: true });
const dirB = path.join(tmp, 'b'); fs.mkdirSync(dirB, { recursive: true });
const A = idMod.createIdentity();
const B = idMod.createIdentity();
process.env.FISHPAL_HOME = tmp;   // 让 state 不落进 a/b

const cfg = { me: 'fish', meFp: A.id, peerFp: B.id };

// ── 假 transport：publish 把密文记下来（模拟回声来源）──────────
let captured = null;
const fakeT = {
  publish: async (topic, sealed) => { captured = sealed; },
  start() {}, stop() {}, addTopic() {}, removeTopic() {},
  topics: [], connected: true, lastProblem: null,
};

const peerA = peerMod.createPeer({
  cfg,
  identity: A,
  transport: fakeT,
  peerFp: B.id,
  peerSigningPub: B.signing.publicKey,
  peerExchangePub: B.exchange.publicKey,
});
const peerB = peerMod.createPeer({
  cfg: { me: 'fish', meFp: B.id, peerFp: A.id },
  identity: B,
  transport: {
    publish: async (topic, sealed) => { captured = sealed; },
    start() {}, stop() {}, addTopic() {}, removeTopic() {},
    topics: [], connected: true, lastProblem: null,
  },
  peerFp: A.id,
  peerSigningPub: A.signing.publicKey,
  peerExchangePub: A.exchange.publicKey,
});

console.log('=== ① 自己发的回声 ===');
await peerA.send({ type: 'chat', text: '我自己发的一条' });
ok('捕获到密文', typeof captured === 'string' && captured.length > 0);
const r1 = peerA.receive(captured);
ok('返回值 ok=false', r1.ok === false, JSON.stringify(r1));
ok('code = E_SELF_ECHO', r1.code === 'E_SELF_ECHO', String(r1.code));
ok('带 silent 标记', r1.silent === true, String(r1.silent));

console.log('');
console.log('=== ② 对面发来的（同一个 peer 要照常收）===');
await peerB.send({ type: 'chat', text: '我是对面发的' });
ok('捕获到密文', typeof captured === 'string' && captured.length > 0);
const r2 = peerA.receive(captured);
ok('ok = true', r2.ok === true, JSON.stringify({ ok: r2.ok, code: r2.code, detail: r2.detail }));
ok('拿到正文', r2.message && r2.message.text === '我是对面发的', JSON.stringify(r2.message?.text));
ok('没有 silent', r2.silent === undefined);

console.log('');
console.log('=== ③ 第三方冒充（不能 silent 放过去）===');
// 用 B 的身份发，但让 A 的那个 peer 以为对面是别人 —— 换个 peer 实例收
const peerA2 = peerMod.createPeer({
  cfg,
  identity: A,
  transport: fakeT,
  peerFp: 'fp_someoneelse00000000000000000000',
  peerSigningPub: B.signing.publicKey,
  peerExchangePub: B.exchange.publicKey,
});
// A2 的 channel 跟 A 不同，解不开 B 发给 A 的密文（AAD 不匹配）——
// 这条只验证「解不开时不静默」，真正的冒充测试在下面
await peerB.send({ type: 'chat', text: '给 A 的' });
const r3 = peerA2.receive(captured);
ok('不是 silent', r3.silent === undefined, JSON.stringify({ code: r3.code, silent: r3.silent }));
ok('仍然 ok=false', r3.ok === false);

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
process.exit(fail ? 1 : 0);


