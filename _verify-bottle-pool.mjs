/**
 * 2026-11-29 · 验收：漂流瓶改成真广播。
 *
 * 用户的原话：「做成广播呀。」
 *
 * 原来瓶子只发给已配对的对端 —— 那叫私信，不叫漂流瓶。
 * 现在走公共 topic `fishpal/bottle/pool`：谁装了 fishpal 谁就可能捡到。
 *
 * ★ 跟上次验 agentFor 一个路子：能真跑的就真跑，别套 mock。
 *   `verifyBottlePacket` 是导出的纯函数，直接喂报文就行。
 *
 * 安全面在这里验（这是广播模式最关键的部分）：
 *   公共池上谁都能发，所以**收下来之前必须验签** —— 否则谁都能冒充别人扔瓶子。
 */
import crypto from 'node:crypto';
import * as P from './lib/protocol.js';
import * as bottle from './lib/bottle.js';
import * as pow from './lib/bottle-pow.js';
import { signPayload } from './lib/crypto.js';

let pass = 0;
let fail = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    fails.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? '  → ' + detail : ''}`);
  }
}

/** 造一对匿名签名密钥（跟 ensureAnonIdentity 里那把同构） */
function mkAnon() {
  const kp = crypto.generateKeyPairSync('ed25519');
  return {
    signPub: kp.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    signPriv: kp.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
  };
}

/** 按 buildBottlePacket 的结构造一份报文
 *  ★ 2026-11-29 安全模型：报文必须带 PoW，nonce 要在签名之前进 payload。
 *    加了这个之后这里也变 async —— 测试真的在算力，不是假装。
 */
async function mkPacket(anon, over = {}) {
  const payload = {
    type: 'bottle',
    ver: 1,
    bottle_id: 'bd_test01',
    text: '漂着的一句话',
    enable_locate: false,
    qq_nick: null,
    anon_pub: 'X_PUB_PLACEHOLDER',
    anon_sign_pub: anon.signPub,
    sent_at: new Date().toISOString(),
    expire_at: null,
    ...over,
  };
  const solved = await pow.solvePow(payload.text, {
    bottleId: payload.bottle_id,
    anonPub: payload.anon_pub,
  });
  if (!solved.ok) throw new Error('PoW 没算出来：' + solved.reason);
  payload.nonce = solved.nonce;
  const signature = signPayload(JSON.stringify(payload), anon.signPriv);
  return { ...payload, signature };
}

console.log('=== 漂流瓶广播 ===\n');

/* ① 常量存在且是公共 topic */
{
  ok('BOTTLE_POOL_TOPIC 存在且指向公共池', P.BOTTLE_POOL_TOPIC === 'fishpal/bottle/pool', String(P.BOTTLE_POOL_TOPIC));
}

/* ② 正常报文：验签通过 */
{
  const me = mkAnon();      // 我自己的匿名钥（从没发过）
  const them = mkAnon();    // 别人的
  const pkt = await mkPacket(them);
  const r = bottle.verifyBottlePacket(JSON.stringify(pkt), null);
  ok('别人发的正常瓶子 → 收下', r.ok === true, r.ok ? '' : r.reason);
  ok('收下时正文原样带回', r.ok && r.packet.text === '漂着的一句话', r.ok ? '' : '');
}

/* ③ 自己发的回声要丢掉（MQTT 会把自己 publish 的推回来） */
{
  const mine = mkAnon();
  const pkt = await mkPacket(mine);
  const r = bottle.verifyBottlePacket(JSON.stringify(pkt), mine.signPub);
  ok('自己发的瓶子 → 丢掉（不当成别人的）', r.ok === false && r.reason.includes('自己'), r.ok ? '竟然收下了' : r.reason);
}

/* ④ 篡改正文 → 签名对不上 */
{
  const them = mkAnon();
  const pkt = await mkPacket(them);
  pkt.text = '被改过的内容';
  const r = bottle.verifyBottlePacket(JSON.stringify(pkt), null);
  ok('正文被改过 → 签名对不上（拒收）', r.ok === false && r.reason.includes('签名'), r.ok ? '竟然收下了' : r.reason);
}

/* ⑤ 换一把签名公钥冒充别人 → 拒收 */
{
  const real = mkAnon();
  const attacker = mkAnon();
  const pkt = await mkPacket(real);
  // 攻击者把 anon_sign_pub 换成自己的，但签名还是真主儿签的
  pkt.anon_sign_pub = attacker.signPub;
  const r = bottle.verifyBottlePacket(JSON.stringify(pkt), null);
  ok('换签名公钥冒充 → 验签失败（拒收）', r.ok === false, r.ok ? '竟然收下了' : r.reason);
}

/* ⑥ 过期瓶子 → 丢掉 */
{
  const them = mkAnon();
  const pkt = await mkPacket(them, { expire_at: new Date(Date.now() - 86400_000).toISOString() });
  const r = bottle.verifyBottlePacket(JSON.stringify(pkt), null);
  ok('过期瓶子 → 丢掉', r.ok === false && r.reason.includes('过期'), r.ok ? '竟然收下了' : r.reason);
}

/* ⑦ 没签名的 → 丢掉 */
{
  const them = mkAnon();
  const pkt = await mkPacket(them);
  delete pkt.signature;
  const r = bottle.verifyBottlePacket(JSON.stringify(pkt), null);
  ok('没有签名 → 丢掉', r.ok === false, r.ok ? '竟然收下了' : r.reason);
}

/* ⑧ 空正文 / 不是 JSON → 丢掉（公共池上会有垃圾） */
{
  const them = mkAnon();
  const empty = await mkPacket(them, { text: '   ' });
  const r1 = bottle.verifyBottlePacket(JSON.stringify(empty), null);
  const r2 = bottle.verifyBottlePacket('这不是 json', null);
  ok('空正文 → 丢掉', r1.ok === false, r1.ok ? '竟然收下了' : r1.reason);
  ok('不是 JSON → 丢掉', r2.ok === false, r2.ok ? '竟然收下了' : r2.reason);
}

/* ⑨ 源码断言：发送端确实走公共池，不再要求配对 */
{
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('./lib/index.js', import.meta.url), 'utf8');
  ok(
    '发送走 transport.publish(P.BOTTLE_POOL_TOPIC, …)',
    /transport\.publish\(\s*P\.BOTTLE_POOL_TOPIC/.test(src),
    '没找到 publish 调用'
  );
  ok(
    '发送不再用 tgt.peer.send 发瓶子',
    !/tgt\.peer\.send\(\{\s*type:\s*'bottle'/.test(src),
    '还在走点对点'
  );
  ok(
    'onMessage 开头给公共池分流了',
    /topic === P\.BOTTLE_POOL_TOPIC/.test(src),
    '没找到分流'
  );
  ok(
    '传输层不再因为「没配对」就整个不启动',
    !/if \(!isPaired\(cfg\)\) \{\s*log\('未配对，传输层不启动'\);\s*return;/.test(src),
    '还留着早退'
  );
}

console.log('\n────────────────────────────');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail) {
  console.log('\n失败明细：');
  for (const f of fails) console.log(`  · ${f.name}\n    ${f.detail}`);
  process.exitCode = 1;
}
