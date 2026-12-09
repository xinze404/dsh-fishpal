import { swallow } from './swallow.js';
/**
 * fishpal 身份模块
 *
 * 两套密钥，严格分开：
 *   exchange  X25519   —— 只用于 ECDH 协商（v0.1 暂未用，先留好）
 *   signing   Ed25519  —— 签名 / 验签
 *
 * 身份存在 ~/.fishpal/identity.json，目录 0700、文件 0600。
 * 重装插件不丢身份；只有手动删文件才会重新生成。
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { safeRename } from './atomic.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ★ 目录来源统一到 home.js。之前这里和 state.js 各算一遍 HOME，
//   两边一旦不一致就会出现「身份在 A、消息在 B」——不报错，但永远对不上。
import { HOME, ensureHome } from './home.js';
export { HOME, ensureHome };
export const IDENTITY_FILE = path.join(HOME, 'identity.json');

function exportPair(kind) {
  const { publicKey, privateKey } = generateKeyPairSync(kind);
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

/** 新建一份身份（不落盘）。 */
export function createIdentity() {
  return {
    schemaVersion: 1,
    id: 'fp_' + randomBytes(16).toString('hex'),
    exchange: exportPair('x25519'),
    signing: exportPair('ed25519'),
    createdAt: new Date().toISOString(),
  };
}

/** 读身份；没有或损坏都返回 null。 */
export function loadIdentity() {
  try {
    const parsed = JSON.parse(fs.readFileSync(IDENTITY_FILE, 'utf8'));
    if (parsed?.schemaVersion !== 1) return null;
    if (!parsed.id || !parsed.exchange?.privateKey || !parsed.signing?.privateKey) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 原子写身份（0600）。 */
export function saveIdentity(identity) {
  ensureHome();
  const tmp = IDENTITY_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(identity, null, 2), { mode: 0o600 });
  safeRename(tmp, IDENTITY_FILE);
  try {
    fs.chmodSync(IDENTITY_FILE, 0o600);
  } catch (e) { swallow('identity.js:62', e); /* Windows 上 chmod 基本无效，忽略 */ }
}

/** 有就读，没有就生成。 */
export function ensureIdentity() {
  const existing = loadIdentity();
  if (existing) return { identity: existing, created: false };
  const fresh = createIdentity();
  saveIdentity(fresh);
  return { identity: fresh, created: true };
}
