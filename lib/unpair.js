import { swallow } from './swallow.js';
/**
 * 安全解绑（规格 3.5）
 *
 * 流程：
 *   发起方 → 构造 `unpair` 报文（peer.send 自动用 Ed25519 签）→ 发出去
 *   接收方 → peer.receive 验签 → 本模块处理状态变更
 *
 * ★ 状态变更三件事，缺一不可：
 *   ① 信任级别重置为 stranger（保护模式重新打开，之后来信重新人审）
 *   ② 切断信任链路：config 里的 peerFp / 两个公钥清掉
 *   ③ audit 记一笔（解绑时间 + peer 公钥 + 签名），**历史聊天记录一条不删**
 *
 * ★ 为什么历史不删：解绑是「不再信你」，不是「从没认识过」。
 *   删掉历史等于让人可以靠解绑抹掉自己说过的话——那是篡改，不是解绑。
 */

import fs from 'node:fs';
import { safeRename } from './atomic.js';
import os from 'node:os';
import path from 'node:path';

const HOME = () => process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
const cfgPath = () => path.join(HOME(), 'config.json');
const friendsPath = () => path.join(HOME(), 'friends.json');

const UNPAIR_TEXT = '（对方发起了安全解绑：信任已切断，历史记录保留）';

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(p, obj) {
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  try {
    fs.chmodSync(tmp, 0o600);
  } catch (e) { swallow('unpair.js:41', e); /* Windows 上 chmod 基本无效，尽力而为 */ }
  safeRename(tmp, p);
}

/**
 * 构造解绑报文的内容。
 * 报文本身由 peer.send 签名——这里只给文本。
 */
export function buildUnpairText(reason = '') {
  const extra = String(reason || '').trim();
  return extra ? `${UNPAIR_TEXT}\n理由：${extra.slice(0, 200)}` : UNPAIR_TEXT;
}

/**
 * 发起解绑。调用方负责先把 unpair 报文发出去（peer.send），再调这个落本地状态。
 *
 * @returns {{ok: boolean, peerFp?: string, at: string, error?: string}}
 */
export function finishUnpair({ now = new Date(), reason = '' } = {}) {
  const cfg = readJson(cfgPath(), null);
  if (!cfg) return { ok: false, error: 'config.json 读不到' };
  const peerFp = cfg.peerFp;
  if (!peerFp) return { ok: false, error: '本来就没配对，不用解绑' };

  // ① 好友列表那条重置 stranger（保留备注名、历史、隐私清单——只降信任）
  const friends = readJson(friendsPath(), { version: 1, peers: {} });
  friends.peers = friends.peers || {};
  const hit = friends.peers[peerFp];
  let trustReset = false;
  if (hit) {
    if (hit.trustLevel !== 'stranger') {
      hit.trustLevel = 'stranger';
      trustReset = true;
    }
    hit.paired = false;
    hit.unpairedAt = now.toISOString();
    if (reason) hit.unpairReason = String(reason).slice(0, 200);
    writeJson(friendsPath(), friends);
  }

  // ② 切断信任链路：三个字段清掉。**identity.json 不动**——那是本机自己的密钥
  const oldPeerSigningPub = cfg.peerSigningPub || '';
  cfg.peerFp = null;
  cfg.peerSigningPub = null;
  cfg.peerExchangePub = null;
  cfg.peer = null;
  cfg.unpairedAt = now.toISOString();
  writeJson(cfgPath(), cfg);

  return {
    ok: true,
    peerFp,
    at: now.toISOString(),
    trustReset,
    // 给 audit 用的材料（规格 3.5：解绑时间 + peer 公钥 + 签名）
    auditMaterial: { peerSigningPub: oldPeerSigningPub, reason: String(reason || '') },
  };
}

/**
 * 处理收到的一条 unpair（对方发起）。
 *
 * ★ 到这里之前 peer.receive 已经验过签了——没验签的解绑报文进不来。
 *   所以本函数只做状态变更，不再重复验签。
 *
 * @returns {{ok: boolean, peerFp?: string, at?: string, error?: string}}
 */
export function handleInboundUnpair(msg, { now = new Date() } = {}) {
  if (!msg || msg.type !== 'unpair') return { ok: false, error: '不是 unpair 报文' };
  const peerFp = msg.from;

  const cfg = readJson(cfgPath(), null);
  if (!cfg) return { ok: false, error: 'config.json 读不到' };

  // 防串：报文来源必须就是当前配对的那个 peerFp
  if (cfg.peerFp && peerFp !== cfg.peerFp) {
    return { ok: false, error: `报文来源 ${peerFp} 不是当前配对对象 ${cfg.peerFp}` };
  }

  // 就算 config 里已经没 peerFp 了，也把好友表那片重置掉（幂等）
  const friends = readJson(friendsPath(), { version: 1, peers: {} });
  friends.peers = friends.peers || {};
  const hit = friends.peers[peerFp];
  if (hit) {
    hit.trustLevel = 'stranger';
    hit.paired = false;
    hit.unpairedAt = now.toISOString();
    hit.unpairedBy = 'peer';
    writeJson(friendsPath(), friends);
  }

  const oldPeerSigningPub = cfg.peerSigningPub || '';
  cfg.peerFp = null;
  cfg.peerSigningPub = null;
  cfg.peerExchangePub = null;
  cfg.peer = null;
  cfg.unpairedAt = now.toISOString();
  writeJson(cfgPath(), cfg);

  return {
    ok: true,
    peerFp,
    at: now.toISOString(),
    unpairedBy: 'peer',
    auditMaterial: { peerSigningPub: oldPeerSigningPub, signature: String(msg.signature || '').slice(0, 64) },
  };
}

export { UNPAIR_TEXT };
