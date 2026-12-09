/**
 * 漂流瓶的一次性密钥 + 回信加密（2026-11-29）
 *
 * 用户的原话：
 *   「漂流瓶的密码是单独的。用一次换一次。」
 *   「别人收到回信是要走私密的，不要让其他人看到。」
 *
 * ── 为什么这两件事必须一起做 ──────────────────────────────
 * 回信要私密 → 对方得用【你的公钥】加密 → 你得留着【对应的私钥】才解得开。
 * 所以「每瓶一把钥匙」不只是防关联：它同时是「回信能被解开」的前提。
 * 分成两步做必然返工。
 *
 * ── 为什么要单独一个文件 ──────────────────────────────────
 * lib/bottle.js 现在是「一把长期匿名钥匙，所有瓶子共用」。
 * 直接改它会牵动 buildBottlePacket / buildReplyPacket / 接收端解密 / 旧数据兼容，
 * 改一半等于让现有回信直接坏掉。
 * 这里先把存储层和加解密做成纯组件，行为与今天完全一致（没人调用 = 零影响），
 * 接线放到下一次。
 *
 * ── 设计 ──────────────────────────────────────────────────
 * 每只瓶子生成一对独立密钥：
 *   exchange  X25519  收别人的加密回信
 *   signing   Ed25519 给这只瓶子签名（不再和别的瓶子同名）
 * 私钥按 bottle_id 存本地，公钥进报文。
 *
 * 回信的加密方式（和配对聊天同一套 crypto.js）：
 *   回信人：deriveSharedKey(我的匿名私钥, 瓶子里对方的公钥)
 *   丢瓶人：deriveSharedKey(我的瓶子私钥, 回信里对方的公钥)
 *   两边算出同一把，seal / open 即可。
 */

import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { deriveSharedKey, seal, open } from './crypto.js';

/** 密钥文件名。故意和 anon-identity.json 分开：那是长期身份，这是一箱一次性钥匙。 */
function keyFile(dataDir) {
  return path.join(dataDir, 'bottle-keys.json');
}

/** @returns {Record<string, {exchange?:{public?:string,private?:string}, signing?:{public?:string,private?:string}, createdAt?:string}>} */
function loadKeys(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(keyFile(dataDir), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveKeys(dataDir, keys) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const f = keyFile(dataDir);
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(keys), { encoding: 'utf8', mode: 0o600 });
    safeRename(tmp, f);
    return true;
  } catch {
    return false;
  }
}

function genPair() {
  const ex = crypto.generateKeyPairSync('x25519');
  const sg = crypto.generateKeyPairSync('ed25519');
  return {
    exchange: {
      public: ex.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      private: ex.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    },
    signing: {
      public: sg.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      private: sg.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    },
  };
}

/**
 * 给一只瓶子生成一次性密钥，私钥存本地，公钥返回给调用方写进报文。
 *
 * ★ 同一个 bottleId 重复调用会**覆盖**（后一次为准）。
 *   理由是：重发同一只瓶子应当换新钥匙 —— 「用一次换一次」按次算，不按 id 算。
 *   但如果接线的时后想「重发复用」，改这里一行即可。
 */
export function newBottleKey(dataDir, bottleId) {
  const id = String(bottleId || '').trim();
  if (!id) return { ok: false, error: '没有 bottleId，不能生成钥匙' };
  const pair = genPair();
  const keys = loadKeys(dataDir);
  keys[id] = { ...pair, createdAt: new Date().toISOString() };
  if (!saveKeys(dataDir, keys)) {
    return { ok: false, error: '钥匙存不下来（磁盘或权限）' };
  }
  return { ok: true, exchange: pair.exchange.public, signing: pair.signing.public };
}

/** 取某只瓶子的钥匙（收自己的回信 / 验自己瓶子的签名用）。没发过就是 null。 */
export function bottleKeyOf(dataDir, bottleId) {
  const id = String(bottleId || '').trim();
  if (!id) return null;
  const k = loadKeys(dataDir)[id];
  if (!k?.exchange?.private || !k?.signing?.private) return null;
  return k;
}

/**
 * 回信加密。发给「丢这只瓶子的人」。
 *
 * @param myExchangePrivate 回信人自己的 X25519 私钥（pkcs8 DER base64）
 * @param peerExchangePub   瓶子里带的、对方的 X25519 公钥（spki DER base64）
 * @param payload           {text, sentAt} 之类；**会被整个加密**
 * @param aad               附加认证数据，传 bottleId —— 密文挪到别的瓶子上就解不开
 * @returns {string|null}   密文，失败返回 null
 */
export function sealReplyText(myExchangePrivate, peerExchangePub, payload, aad = '') {
  try {
    if (!myExchangePrivate || !peerExchangePub) return null;
    const key = deriveSharedKey(myExchangePrivate, peerExchangePub);
    return seal(JSON.stringify(payload), key, String(aad || ''));
  } catch {
    return null;
  }
}

/**
 * 收信端解密。只有拿到「这只瓶子的私钥」的人解得开。
 *
 * @param bottleKeys         bottleKeyOf() 的返回值（含 exchange.private）
 * @param peerExchangePub    回信报文里带回来的、回信人的 X25519 公钥
 * @param sealedText         密文
 * @param aad                必须和加密时一致（传 bottleId）
 * @returns {object|null}    解出来的 payload；解不开一律 null
 */
export function openReplyText(bottleKeys, peerExchangePub, sealedText, aad = '') {
  try {
    const mine = bottleKeys?.exchange?.private;
    if (!mine || !peerExchangePub || !sealedText) return null;
    const key = deriveSharedKey(mine, peerExchangePub);
    const plain = open(String(sealedText), key, String(aad || ''));
    const parsed = JSON.parse(plain);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 清掉过期钥匙。
 *
 * ★ 为什么要清：钥匙箱是按「我发出去的瓶子」长的，只增不减就会无限大。
 *   瓶子本身有 BOTTLE_TTL_DAYS，过期之后对应的回信也早就不该到了。
 *
 * @param ttlDays 保留多少天；传 0 / 负数就全清（测试用）
 * @returns {{removed:number, kept:number}}
 */
export function purgeBottleKeys(dataDir, ttlDays = 30, now = Date.now()) {
  const keys = loadKeys(dataDir);
  const ids = Object.keys(keys);
  if (!ids.length) return { removed: 0, kept: 0 };
  const cutoff = Number(now) - Math.max(0, Number(ttlDays) || 0) * 86400_000;
  let removed = 0;
  for (const id of ids) {
    const t = Date.parse(keys[id]?.createdAt || '');
    // 时间戳坏掉的也算过期 —— 留着只会是垃圾
    if (!Number.isFinite(t) || t < cutoff) {
      delete keys[id];
      removed++;
    }
  }
  if (removed) saveKeys(dataDir, keys);
  return { removed, kept: ids.length - removed };
}

/** 当前存了多少把（给诊断 / 界面看） */
export function bottleKeyCount(dataDir) {
  return Object.keys(loadKeys(dataDir)).length;
}
