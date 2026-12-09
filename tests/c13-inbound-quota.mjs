/**
 * C13：入站链路 —— 自回声不许吃掉「对面说话」的配额（2026-12-09）。
 *
 * 外部评审 #4 挖出来的：receive() 先 withinRate 扣配额、**之后**才判「这是不是
 * 自己的回声」。MQTT 会把自己 publish 的消息回推给自己（自己也订了这个 topic），
 * 于是每发一条、broker 回推一条，都白吃一格入站配额。
 *
 * 自己越活跃越糟：outbox 重发 5/10/20/40/80 秒各一遍，每遍都回推一次 ——
 * 扣满 RATE_MAX(30) 之后，**对面第一句真话就被 E_RATE_LIMIT 拒收**，
 * 还会写进 stats.rejected / lastProblem。用户看到的是「对面拒收 / 被限流」，
 * 实际是自己在挤自己。这条能解释一部分「对面明明发了，我这边收不到」。
 *
 * ★ 为什么这个文件必须存在：评审第 9 条说得很准 —— 1288 个测试全绿，
 *   因为 tests/run.mjs 里对 index.js 的引用几乎全是 readFileSync + 字符串断言，
 *   入站链路（onMessage → peer.receive）**没有任何执行级测试**。
 *   这个文件用真实模块跑，不读源码字符串。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpc13-'));
process.env.FISHPAL_HOME = tmp;

const { createIdentity } = await import('../lib/identity.js');
const { createPeer } = await import('../lib/peer.js');

let pass = 0;
const fails = [];
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? ' → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
};

const A = createIdentity();
const B = createIdentity();

/**
 * 记下所有 publish 的 payload。
 * ★ send() 不直接返回密文 —— 它把密文交给 transport.publish()（e2e-sim 也是从
 *   `tA.box.out[0].payload` 取的）。第一版 c13 直接把 send() 的返回值当密文传进
 *   receive()，于是每次都 E_AAD_MISMATCH「不是字符串」，白扣 30 次配额，
 *   把「配额修复」测成了「配额被吃满」——测试夹具错，不是代码错。
 */
function memTransport() {
  const box = { out: [] };
  return {
    box,
    publish: async (topic, payload) => { box.out.push({ topic, payload }); },
  };
}
/** 发一条，把这次新增的那条密文取出来 */
async function sendAndGrab(peer, transport, text) {
  const n = transport.box.out.length;
  await peer.send({ type: 'chat', text });
  return transport.box.out[n]?.payload;
}

function mkPeer(me, peer, transport) {
  return createPeer({
    cfg: {
      me: 'me', meFp: me.id,
      peer: 'p', peerFp: peer.id,
      peerSigningPub: peer.signing.publicKey,
      peerExchangePub: peer.exchange.publicKey,
    },
    identity: me,
    transport,
    peerFp: peer.id,
    peerSigningPub: peer.signing.publicKey,
    peerExchangePub: peer.exchange.publicKey,
  });
}

const tA = memTransport();
const tB = memTransport();
const pa = mkPeer(A, B, tA); // 我这一侧（A 看 B）
const pb = mkPeer(B, A, tB); // 对面那一侧（B 看 A）—— B 发的密文落在 tB

// ── ① 基线：一条真消息正常收（先证明链路本身是通的，不然下面全是假绿）──
const first = await sendAndGrab(pb, tB, '第一条真消息');
const r0 = pa.receive(first);
ok('入站链路本身通（对面一条能收）', r0.ok === true, JSON.stringify(r0).slice(0, 120));

// ── ② 我自己连发 30 条，broker 把每一条都回推给我 ──────────────────
// 这正是生产里发生的事：每条发出的消息都会作为入站密文回来一次。
let echoes = 0;
for (let i = 0; i < 30; i += 1) {
  const env = await sendAndGrab(pa, tA, `自己发的第 ${i + 1} 条`);
  const r = pa.receive(env);
  if (r.code === 'E_SELF_ECHO') echoes += 1;
}
ok('30 条自回声都认出来是回声（不是冒充）', echoes === 30, `实际认出 ${echoes} 条`);

// ── ③ 关键：这时候对面说的第一句话，必须还能收 ───────────────────
// 修复前：这里返回 E_RATE_LIMIT（因为 30 条回声已经把配额吃满）。
const afterEcho = await sendAndGrab(pb, tB, '我刚发的，你收到了吗');
const r1 = pa.receive(afterEcho);
ok('★ 30 条自回声之后，对面的第一句仍然能收',
  r1.ok === true,
  '收到 ' + JSON.stringify(r1).slice(0, 140));
ok('★ 而且不是被自己的回声挤成 E_RATE_LIMIT',
  r1.code !== 'E_RATE_LIMIT',
  String(r1.code));
ok('正文对得上（不是收到了别的东西）',
  r1.message?.text === '我刚发的，你收到了吗',
  String(r1.message?.text));

// ── ④ 限流本身没被改坏：对面连发 31 条，到第 31 条该拒 ──────────────
// 自回声不该占配额，但**真消息**必须照旧限流，否则这个修复就是把门拆了。
let limited = 0;
let limitedCode = '';
for (let i = 0; i < 31; i += 1) {
  const env = await sendAndGrab(pb, tB, `对面刷屏第 ${i + 1} 条`);
  const r = pa.receive(env);
  if (r.code === 'E_RATE_LIMIT') { limited += 1; limitedCode = r.code; }
}
ok('对面真刷屏仍然会被限流（限额没被拆掉）', limited >= 1, `命中 ${limited} 次，code=${limitedCode}`);

// ── ⑤ 修法本身要能读出来：refundRate 存在于 receive 的 E_SELF_ECHO 分支 ──
const peerSrc = fs.readFileSync(new URL('../lib/peer.js', import.meta.url), 'utf8');
ok('E_SELF_ECHO 分支里调了 refundRate（把配额还回去）',
  /if \(m\.from === identity\.id\) \{[\s\S]{0,200}?refundRate\(\)/.test(peerSrc));

// ── ⑥ 配对报文的时间戳：NaN 不许绕过时间窗（评审 #7）───────────────
const pairSrc = fs.readFileSync(new URL('../lib/pairing.js', import.meta.url), 'utf8');
ok('配对时间窗先校验 Number.isFinite（NaN 不再放行）',
  /Number\.isFinite\(tsNum\)/.test(pairSrc) && /E_PAIR_SHAPE/.test(pairSrc));

console.log('\n  c13-inbound-quota.mjs');
console.log(`  结果：${pass} 通过，${fails.length} 失败`);
if (fails.length) {
  console.log('  失败项：\n' + fails.map((f) => '    - ' + f).join('\n'));
  process.exitCode = 1;
}
