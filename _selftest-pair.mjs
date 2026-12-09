/**
 * 配对状态机自测（规格 3.2 / 3.3）。
 *
 * 重点验四件事：
 *   ① 双方各自算的 SAS 必须一模一样（排序那一步错了就永远对不上）
 *   ② 报文签名/验签往返，篡改必须验不过
 *   ③ 时间窗、字段缺失、公钥格式烂 → 明确拒绝，不是崩
 *   ④ pending 里的临时私钥：完成或中止后必须真的没了
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TMP = path.join(os.tmpdir(), 'fishpal-pair-test-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;

const P = await import('./lib/pairing.js');
const C = await import('./lib/crypto.js');

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label);
  }
};

// ★ 2026-12-09：pending 从「一个 pending.json」改成「pending/<pairingId>.json」
//   （两笔配对不再互相覆盖）。这里跟着改成按目录判断，而不是查那个已经不存在的文件。
const hasPending = (dir) => {
  try {
    const d = path.join(dir, 'pending');
    return fs.existsSync(d) && fs.readdirSync(d).some((n) => n.endsWith('.json'));
  } catch { return false; }
};

// 造密钥：X25519 用于 ECDH，Ed25519 用于签名
const { generateKeyPairSync } = await import('node:crypto');

function mkKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    priv: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}
function mkSign() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    priv: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

const myId = mkSign(); // 我
const peerId = mkSign(); // 对面
const myTmp = mkKeys();
const peerTmp = mkKeys();
// 长期 X25519 公钥（配对后通信用它；跟临时密钥是两样东西）
const myX = mkKeys();
const peerX = mkKeys();

// 双方各自算 SAS：我的私钥 + 对面公钥 / 对面私钥 + 我的公钥
const sharedMe = C.deriveSharedKey(myTmp.priv, peerTmp.pub);
const sharedPeer = C.deriveSharedKey(peerTmp.priv, myTmp.pub);
ok(Buffer.compare(sharedMe, sharedPeer) === 0, 'ECDH 两边算出的 shared 一样');

const sasMe = P.computeSas(sharedMe, myTmp.pub, peerTmp.pub);
const sasPeer = P.computeSas(sharedPeer, peerTmp.pub, myTmp.pub);
ok(sasMe === sasPeer, 'SAS 两边一致（参数顺序不影响）');
ok(/^[0-9a-f]{12}$/.test(sasMe), 'SAS 是 12 位十六进制');
console.log('       SAS = ' + sasMe);

// 参数顺序反了也要一样（排序是为了这个）
ok(
  P.computeSas(sharedMe, peerTmp.pub, myTmp.pub) === sasMe,
  'SAS 与「谁在前」无关（排序生效）',
);

// 换一把公钥，SAS 必须变（这是防 MITM 的根）
const otherTmp = mkKeys();
ok(P.computeSas(sharedMe, myTmp.pub, otherTmp.pub) !== sasMe, '换了临时公钥 → SAS 变');

// ── ② 报文签名/验签 ───────────────────────────────────────────────────────
const { newPairingId } = P;
const pid = newPairingId();
ok(/^[0-9a-f]{32}$/.test(pid), 'pairingId 是 32 位十六进制');

const req = P.buildPairMessage({
  type: 'pair-request',
  pairingId: pid,
  from: 'fp_' + 'a'.repeat(32),
  signingPub: myId.pub,
  signingPriv: myId.priv,
  exchangePub: myX.pub,
  tmpPk: myTmp.pub,
});
ok(typeof req.sig === 'string' && req.sig.length > 0, '报文带签名');
ok(P.verifyPairMessage(req).ok === true, '正常报文验签通过');

// 篡改
const tampered = { ...req, from: 'fp_' + 'b'.repeat(32) };
const t2 = P.verifyPairMessage(tampered);
ok(t2.ok === false && t2.code === 'E_PAIR_SIGNATURE', '篡改 from → 验签失败');

const badTmp = { ...req, tmpPk: otherTmp.pub };
ok(P.verifyPairMessage(badTmp).ok === false, '换掉临时公钥 → 验签失败');

// 过期
const old = { ...req };
ok(P.verifyPairMessage(old, Date.now() + 10 * 60_000).code === 'E_PAIR_EXPIRED', '时间戳超窗 → E_PAIR_EXPIRED');

// 字段缺失 / 类型错 / 公钥烂
ok(P.verifyPairMessage(null).code === 'E_PAIR_SHAPE', 'null → E_PAIR_SHAPE');
ok(P.verifyPairMessage({ ...req, type: 'bogus' }).code === 'E_PAIR_TYPE', '未知类型 → E_PAIR_TYPE');
ok(P.verifyPairMessage({ ...req, pairingId: 'short' }).code === 'E_PAIR_SHAPE', 'pairingId 格式错 → E_PAIR_SHAPE');
ok(P.verifyPairMessage({ ...req, tmpPk: 'bm90LWEta2V5' }).code === 'E_PAIR_KEY', '公钥不是合法 DER → E_PAIR_KEY');

// ── ③ 完整流程：request → response → SAS ──────────────────────────────────
{
  // 清干净
  P.clearPending();

  // 我是发起方
  const r = P.startRequest({
    myFp: 'fp_' + 'c'.repeat(32),
    peerFp: 'fp_' + 'd'.repeat(32),
    signingPub: myId.pub,
    signingPriv: myId.priv,
    exchangePub: myX.pub,
  });
  ok(r.type === 'pair-request', 'startRequest 产出 pair-request');
  const p1 = P.loadPending();
  ok(p1 && p1.role === 'requester', 'pending 记成 requester');
  ok(!!p1.myTmpPriv, 'pending 里有临时私钥');
  ok(p1.myTmpPub === r.tmpPk, 'pending 的临时公钥跟报文里那把一致');

  // 对面收到，回一条
  const resp = P.respondToRequest({
    request: r,
    myFp: 'fp_' + 'd'.repeat(32),
    signingPub: peerId.pub,
    signingPriv: peerId.priv,
    exchangePub: peerX.pub,
    deriveSharedKey: C.deriveSharedKey,
  });
  ok(resp.type === 'pair-response', 'respondToRequest 产出 pair-response');
  ok(P.verifyPairMessage(resp).ok === true, '应答报文验签通过');
  const p2 = P.loadPending();
  ok(p2.role === 'responder', 'pending 改成 responder（被覆盖了）');

  // ★ 这里暴露一个设计问题：pending 只能存一个，双方在同一台机器上跑会互相覆盖。
  //   真机上是两台机器，不受影响；但测试里要分开验证，所以下面重来一遍、用两个 HOME。
}

// 用两个独立 HOME 模拟两台机器
function withHome(name, fn) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  const old = process.env.FISHPAL_HOME;
  process.env.FISHPAL_HOME = dir;
  try {
    return fn(dir);
  } finally {
    process.env.FISHPAL_HOME = old;
  }
}

const dirA = path.join(TMP, 'machineA');
const dirB = path.join(TMP, 'machineB');
fs.mkdirSync(dirA, { recursive: true });
fs.mkdirSync(dirB, { recursive: true });

// A（发起）
process.env.FISHPAL_HOME = dirA;
const reqFromA = P.startRequest({
  myFp: 'fp_' + 'e'.repeat(32),
  peerFp: 'fp_' + 'f'.repeat(32),
  signingPub: myId.pub,
  signingPriv: myId.priv,
  exchangePub: myX.pub,
});

// B（应答）
process.env.FISHPAL_HOME = dirB;
const respFromB = P.respondToRequest({
  request: reqFromA,
  myFp: 'fp_' + 'f'.repeat(32),
  signingPub: peerId.pub,
  signingPriv: peerId.priv,
  exchangePub: peerX.pub,
  deriveSharedKey: C.deriveSharedKey,
});
const bCtx = P.loadPending();

// A 收到应答
process.env.FISHPAL_HOME = dirA;
const fin = P.finishOnResponse({ response: respFromB, deriveSharedKey: C.deriveSharedKey });
ok(fin.ok === true, 'finishOnResponse 成功');
ok(fin.sas === bCtx.sas, '★ 两边最终 SAS 完全一致（端到端）');
console.log('       端到端 SAS = ' + fin.sas);

// A 落配置
const consumed = P.consumePending();
ok(consumed && consumed.role === 'requester', 'consumePending 拿到 requester 材料');
ok(consumed.peerFp === 'fp_' + 'f'.repeat(32), 'consumePending 的 peerFp 对');
ok(consumed.peerSigningPub === peerId.pub, 'consumePending 的签名公钥对');
ok(hasPending(dirA) === false, '★ 完成后 pending 真的删了（临时私钥没了）');

// B 那边也落
process.env.FISHPAL_HOME = dirB;
const consumedB = P.consumePending();
ok(consumedB && consumedB.role === 'responder', 'B 侧 consumePending 也能拿材料');
ok(hasPending(dirB) === false, 'B 完成后 pending 也删了');

// ── ④ 失败清理（规格 3.3）─────────────────────────────────────────────────
process.env.FISHPAL_HOME = dirA;
P.startRequest({
  myFp: 'fp_' + '1'.repeat(32),
  peerFp: 'fp_' + '2'.repeat(32),
  signingPub: myId.pub,
  signingPriv: myId.priv,
});
ok(hasPending(dirA) === true, '中止前 pending 存在');
P.clearPending();
ok(hasPending(dirA) === false, 'clearPending 之后文件没了');

// 没有 pending 时收 response
process.env.FISHPAL_HOME = dirA;
const noPending = P.finishOnResponse({ response: respFromB, deriveSharedKey: C.deriveSharedKey });
ok(noPending.ok === false && noPending.code === 'E_PAIR_NO_PENDING', '没有 pending 时收 response → 明确报错');

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
console.log('临时目录：' + TMP);
process.exit(fail ? 1 : 0);
