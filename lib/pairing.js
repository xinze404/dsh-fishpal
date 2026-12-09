import { swallow } from './swallow.js';
/**
 * 配对状态机（规格 3.2 / 3.3）。
 *
 * 跟 v0.5 以前的做法差在哪：**以前的 SAS 是拿身份长期密钥算的，而且没有"中止"这个动作。**
 * 规格要的是：每次配对生成**临时** X25519，用完销毁；SAS 用临时公钥算；
 * 带外核对不一致就退订、删 pending、删临时密钥，并明说"可能有人冒充"。
 *
 * 流程（A = 发起方，B = 应答方）：
 *
 *   B: fishpal_request(A_fp)
 *      → pairingId = 16 字节随机
 *      → 临时 X25519 对
 *      → 发 {type:'pair-request', pairingId, from, signingPub, tmpPk, ts}，整体 Ed25519 签名
 *      → 订阅 fishpal/pair/<pairingId>
 *
 *   A: 收到请求 → 验签（用报文里的 signingPub）→ 生成自己的临时 X25519
 *      → shared = ECDH(自己的临时私钥, B 的临时公钥)
 *      → SAS = HKDF(shared, "fishpal-sas-v1" ‖ 排序后两把临时公钥, 6 字节) → 12 位十六进制
 *      → 回 {type:'pair-response', ...}
 *
 *   B: 收到应答 → 验签 → 自己也算一遍 SAS → 两个人都看到同一串 12 位
 *
 *   A/B: 带外核对（微信、当面、打电话）→ 一致就 fishpal_accept，不一致就 fishpal_abort
 *
 * ★ 验签只证明"报文没被改、是持那把私钥的人发的"，**不证明"那个人就是你以为的那条鱼"**。
 *   认人这一步只有带外核对 SAS 能做。这一点必须跟用户说清楚，不能让他以为签名就等于认识。
 */
import { generateKeyPairSync, randomBytes, createPublicKey, createPrivateKey, hkdfSync } from 'node:crypto';
import { safeRename } from './atomic.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { signPayload, verifyPayload } from './crypto.js';

const HOME = () => process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
const PENDING_FILE = () => path.join(HOME(), 'pending.json');

/** 配对主题前缀。一次性，用完退订。 */
export const PAIR_TOPIC_PREFIX = 'fishpal/pair/';

/** 临时密钥的 DER 编码（base64），跟身份密钥同一种格式，方便复用 crypto 层。 */
function exportKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

/** 生成一次性配对 ID（16 字节 → 32 位十六进制）。 */
export function newPairingId() {
  return randomBytes(16).toString('hex');
}

export function pairTopic(pairingId) {
  return PAIR_TOPIC_PREFIX + pairingId;
}

// ── SAS ───────────────────────────────────────────────────────────────────

/**
 * 按规格算 SAS：HKDF(shared, info = "fishpal-sas-v1" ‖ 排序后的两把临时公钥, 6 字节) → 12 位十六进制。
 *
 * **排序**是关键：双方算出来的字节流必须一样，否则两边 SAS 永远对不上。
 * 排序按 base64 字符串比较，不按谁先谁后 —— 谁发起不影响结果。
 */
export function computeSas(sharedSecret, tmpPubA, tmpPubB) {
  const sorted = [tmpPubA, tmpPubB].sort();
  const info = Buffer.concat([
    Buffer.from('fishpal-sas-v1', 'utf8'),
    Buffer.from(sorted[0], 'utf8'),
    Buffer.from(sorted[1], 'utf8'),
  ]);
  const out = Buffer.from(hkdfSync('sha256', sharedSecret, Buffer.alloc(0), info, 6));
  return out.toString('hex'); // 6 字节 = 12 位十六进制
}

/**
 * 手填配对用的**确认码**（2026-12-02 补）。
 *
 * ★ 它跟 SAS 长得一样（12 位十六进制），但**不是同一个东西**，别混：
 *   - SAS 用两把**一次性临时公钥**算，配完销毁 —— 中间人换不了，换了码就对不上。
 *   - 确认码用两把**长期交换公钥**算 —— 它只能证明「我们两个说的是一对人」，
 *     **证明不了「配对这一刻没人在中间换过公钥」**。
 *
 * 为什么补这个：手填配对（`applyPairing`）压根不生成临时密钥，
 * 所以 `computeSas` 在这条路上没有输入、永远算不出东西。界面上要么显示
 * 「短码还没算出来」（让人以为在等对面）、要么显示对面的码（两边对不上）。
 * 补一个确认码，至少让两边能对一下是不是同一对人。
 *
 * ★ info 前缀用 `fishpal-confirm-v1`，跟 SAS 的 `fishpal-sas-v1` 分开 ——
 *   同一个 shared 在两种前缀下不会算出同一个码，避免「以为在比 SAS 其实在比确认码」。
 *
 * @param {Buffer} sharedSecret  X25519(我的交换私钥, 对方交换公钥)
 * @param {string} myExchangePub 我的长期交换公钥（base64）
 * @param {string} peerExchangePub 对方的长期交换公钥（base64）
 */
export function computeConfirmCode(sharedSecret, myExchangePub, peerExchangePub) {
  if (!sharedSecret || !myExchangePub || !peerExchangePub) return null;
  const sorted = [String(myExchangePub), String(peerExchangePub)].sort();
  const info = Buffer.concat([
    Buffer.from('fishpal-confirm-v1', 'utf8'),
    Buffer.from(sorted[0], 'utf8'),
    Buffer.from(sorted[1], 'utf8'),
  ]);
  const out = Buffer.from(hkdfSync('sha256', sharedSecret, Buffer.alloc(0), info, 6));
  return out.toString('hex');
}

// ── 报文 ──────────────────────────────────────────────────────────────────

/**
 * 签名覆盖的字段：顺序固定，只挑协议相关的，不覆盖签名本身。
 *
 * ★ exchangePub 是**长期** X25519 公钥（配对完成后通信就用它），
 *   跟 tmpPk（一次性、用完销毁）是两样东西，别混。
 */
export function signInput(msg) {
  return JSON.stringify({
    v: 1,
    type: msg.type,
    pairingId: msg.pairingId,
    from: msg.from,
    signingPub: msg.signingPub,
    exchangePub: msg.exchangePub,
    tmpPk: msg.tmpPk,
    ts: msg.ts,
  });
}

/** 造一条配对报文（已签名）。 */
export function buildPairMessage({ type, pairingId, from, signingPub, signingPriv, exchangePub, tmpPk }) {
  const ts = Date.now();
  const body = { type, pairingId, from, signingPub, exchangePub, tmpPk, ts };
  body.sig = signPayload(signInput(body), signingPriv);
  return body;
}

/**
 * 验一条配对报文。
 * @returns {{ok:boolean, code?:string, detail?:string}}
 */
export function verifyPairMessage(msg, nowMs = Date.now(), maxSkewMs = 5 * 60_000) {
  if (!msg || typeof msg !== 'object') return { ok: false, code: 'E_PAIR_SHAPE', detail: '报文不是对象' };
  for (const k of ['type', 'pairingId', 'from', 'signingPub', 'exchangePub', 'tmpPk', 'ts', 'sig']) {
    if (typeof msg[k] !== 'string' && typeof msg[k] !== 'number') {
      return { ok: false, code: 'E_PAIR_SHAPE', detail: `缺字段 ${k}` };
    }
  }
  if (msg.type !== 'pair-request' && msg.type !== 'pair-response') {
    return { ok: false, code: 'E_PAIR_TYPE', detail: `未知类型 ${msg.type}` };
  }
  if (!/^[0-9a-f]{32}$/.test(msg.pairingId)) {
    return { ok: false, code: 'E_PAIR_SHAPE', detail: 'pairingId 不是 32 位十六进制' };
  }
  // 时间窗：配对报文也是一次性的，放太久的重放没有意义
  if (Math.abs(nowMs - Number(msg.ts)) > maxSkewMs) {
    return { ok: false, code: 'E_PAIR_EXPIRED', detail: `时间戳超窗（${Math.round((nowMs - msg.ts) / 1000)} 秒）` };
  }
  // 公钥能被 Node 解出来，才算格式对 —— 不等到 ECDH 那一步才炸
  try {
    createPublicKey({ key: Buffer.from(msg.tmpPk, 'base64'), format: 'der', type: 'spki' });
    createPublicKey({ key: Buffer.from(msg.signingPub, 'base64'), format: 'der', type: 'spki' });
  } catch {
    return { ok: false, code: 'E_PAIR_KEY', detail: '公钥格式不对' };
  }
  if (!verifyPayload(signInput(msg), msg.sig, msg.signingPub)) {
    return { ok: false, code: 'E_PAIR_SIGNATURE', detail: '验签失败' };
  }
  return { ok: true };
}

// ── pending 记录（规格 3.3：失败要删干净）────────────────────────────────

/**
 * pending.json 结构：
 *   { pairingId, role:'requester'|'responder', peerFp, peer,
 *     myTmpPriv, myTmpPub, peerTmpPub, peerSigningPub, sas, at }
 *
 * ★ myTmpPriv **只活在 pending 里**，配对完成或中止就必须删掉。
 */
export function loadPending() {
  try {
    return JSON.parse(fs.readFileSync(PENDING_FILE(), 'utf8'));
  } catch {
    return null;
  }
}

export function savePending(p) {
  const file = PENDING_FILE();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2), { encoding: 'utf8', mode: 0o600 });
  safeRename(tmp, file);
}

/** 删掉 pending 和里面的临时私钥。规格 3.3 要求"删干净"，所以是覆盖写再删。 */
export function clearPending() {
  const file = PENDING_FILE();
  try {
    if (fs.existsSync(file)) {
      fs.writeFileSync(file, '{}', { encoding: 'utf8', mode: 0o600 });
      fs.unlinkSync(file);
    }
  } catch (e) { swallow('pairing.js:206', e); /* 删不掉也不该让调用方崩 */ }
}

// ── 角色动作 ──────────────────────────────────────────────────────────────

/**
 * 发起方（乙方视角）：造一个 pending，返回要发出去的报文。
 *
 * **pairingId 可以由外面传进来** —— 调用方要先知道主题名才能先订阅、再发布，
 * 否则对面回得快就会漏掉应答。不传就自己生成。
 */
export function startRequest({ myFp, peerFp, signingPub, signingPriv, exchangePub, pairingId: givenId }) {
  const keys = exportKeyPair();
  const pairingId = givenId || newPairingId();
  const msg = buildPairMessage({
    type: 'pair-request',
    pairingId,
    from: myFp,
    signingPub,
    signingPriv,
    exchangePub,
    tmpPk: keys.publicKey,
  });
  savePending({
    pairingId,
    role: 'requester',
    peerFp,
    myTmpPriv: keys.privateKey,
    myTmpPub: keys.publicKey,
    peerTmpPub: null,
    peerSigningPub: null,
    peerExchangePub: null,
    sas: null,
    at: new Date().toISOString(),
  });
  return msg;
}

/** 应答方（甲方视角）：收到请求，算出 SAS，返回要回出去的报文。 */
export function respondToRequest({ request, myFp, signingPub, signingPriv, exchangePub, deriveSharedKey }) {
  const keys = exportKeyPair();
  const shared = deriveSharedKey(keys.privateKey, request.tmpPk);
  const sas = computeSas(shared, keys.publicKey, request.tmpPk);
  const msg = buildPairMessage({
    type: 'pair-response',
    pairingId: request.pairingId,
    from: myFp,
    signingPub,
    signingPriv,
    exchangePub,
    tmpPk: keys.publicKey,
  });
  savePending({
    pairingId: request.pairingId,
    role: 'responder',
    peerFp: request.from,
    myTmpPriv: keys.privateKey,
    myTmpPub: keys.publicKey,
    peerTmpPub: request.tmpPk,
    peerSigningPub: request.signingPub,
    peerExchangePub: request.exchangePub,
    sas,
    at: new Date().toISOString(),
  });
  return msg;
}

/** 发起方收到应答：算自己的 SAS，跟待核对的那一串对。 */
export function finishOnResponse({ response, deriveSharedKey }) {
  const p = loadPending();
  if (!p || p.pairingId !== response.pairingId) {
    return { ok: false, code: 'E_PAIR_NO_PENDING', detail: '没有对应的 pending（可能超时或已经处理过）' };
  }
  if (p.role !== 'requester') {
    return { ok: false, code: 'E_PAIR_ROLE', detail: '这条 pending 是应答方，不该收 response' };
  }
  const shared = deriveSharedKey(p.myTmpPriv, response.tmpPk);
  const sas = computeSas(shared, p.myTmpPub, response.tmpPk);
  p.peerTmpPub = response.tmpPk;
  p.peerSigningPub = response.signingPub;
  p.peerExchangePub = response.exchangePub;
  p.sas = sas;
  savePending(p);
  return { ok: true, sas };
}

/**
 * 配对完成：把 peer 材料交给 config 层，然后**删掉 pending（含临时私钥）**。
 * 返回落配置需要的那几个字段。
 */
export function consumePending() {
  const p = loadPending();
  if (!p) return null;
  if (!p.peerTmpPub || !p.peerSigningPub || !p.peerExchangePub) return null;
  const out = {
    peerFp: p.peerFp,
    peerSigningPub: p.peerSigningPub,
    peerExchangePub: p.peerExchangePub,
    sas: p.sas,
    role: p.role,
  };
  clearPending();
  return out;
}
