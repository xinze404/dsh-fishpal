import { swallow } from './swallow.js';
/**
 * 密钥加密导出 / 导入（规格 3.6）
 *
 * 导出包 = 密码加密 + SHA256 + Ed25519 签名。
 *
 * ★ 边界要说清：这个签名防的是**传输损坏和低级篡改**，不是防伪造。
 *   能重签的人（拿到你私钥的人）也能造一个能导入的包——签名验证的是
 *   「包没被改过」，不是「包是你给的」。所以文档里必须写：不要导入来源不明的备份。
 *
 * 包结构（导出成 JSON 文本）：
 *   {
 *     format: "fishpal-backup",
 *     v: 1,
 *     exportedAt, fp,         // 身份 ID（公开，不加密，用来提示这是谁的备份）
 *     kdf: { salt, n, r, p },  // scrypt 参数
 *     iv, tag, ciphertext,     // AES-256-GCM 加密的 identity.json 全文
 *     sha256,                  // 对上面除 sha256 之外全部字段的 canonical JSON 取哈希
 *     signature                // 对本机 Ed25519 签 sha256 的签名（导入方可以验「没改过」）
 *   }
 *
 * 密码 **只在内存里**，绝不落盘、绝不打日志。
 */

import fs from 'node:fs';
import { safeRename } from './atomic.js';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const HOME = () => process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
const identityPath = () => path.join(HOME(), 'identity.json');
const cfgPath = () => path.join(HOME(), 'config.json');

export const BACKUP_FORMAT = 'fishpal-backup';
export const BACKUP_VERSION = 1;
export const MIN_PASSWORD_LEN = 8;

/** scrypt 参数：够慢但不至于让导出等太久（2026 年机器上约 100ms） */
const SCRYPT = { n: 2 ** 15, r: 8, p: 1, keylen: 32 };

/** 熵不够的密码直接拒——不是道德判断，是长度 8 以下暴力成本太低 */
const WEAK_PATTERNS = [/^12345678$/, /^password/i, /^qwerty/i, /^(.)\1{7,}$/];

function canonical(obj) {
  // 排序键 + 无空格，保证同一份内容哈希稳定
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.keys(v)
        .sort()
        .reduce((acc, k) => {
          acc[k] = sort(v[k]);
          return acc;
        }, {});
    }
    return v;
  };
  return JSON.stringify(sort(obj));
}

function deriveKey(password, salt) {
  return crypto.scryptSync(Buffer.from(password, 'utf8'), Buffer.from(salt, 'hex'), SCRYPT.keylen, {
    N: SCRYPT.n,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 128 * SCRYPT.n * SCRYPT.r * 2,
  });
}

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * 导出加密备份。
 *
 * @param {{password: string, now?: Date}} args
 * @returns {{ok: boolean, backup?: object, error?: string}}
 */
export function exportBackup({ password, now = new Date() } = {}) {
  const pw = String(password || '');
  if (pw.length < MIN_PASSWORD_LEN) {
    return { ok: false, error: `密码至少 ${MIN_PASSWORD_LEN} 位（太短暴力成本太低）` };
  }
  if (WEAK_PATTERNS.some((re) => re.test(pw))) {
    return { ok: false, error: '这个密码太常见了，换一个' };
  }

  const identityRaw = fs.existsSync(identityPath()) ? fs.readFileSync(identityPath(), 'utf8') : null;
  if (!identityRaw) return { ok: false, error: 'identity.json 不存在，还没生成身份，没什么可备份的' };

  let identity;
  try {
    identity = JSON.parse(identityRaw);
  } catch {
    return { ok: false, error: 'identity.json 坏了，先修好再备份' };
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const iv = crypto.randomBytes(12);
  const key = deriveKey(pw, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  // 明文 = identity.json 全文（含私钥）。这就是为什么要密码。
  const plaintext = Buffer.from(identityRaw, 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const body = {
    format: BACKUP_FORMAT,
    v: BACKUP_VERSION,
    exportedAt: now.toISOString(),
    fp: identity.id,
    kdf: { salt, n: SCRYPT.n, r: SCRYPT.r, p: SCRYPT.p },
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    ciphertext: ciphertext.toString('base64'),
  };

  const sha = crypto.createHash('sha256').update(canonical(body)).digest('hex');
  body.sha256 = sha;

  // 签名：用本机签名私钥对 sha256 签，导入方至少能验「包没被改过」
  let signature = null;
  try {
    const signingPriv = identity?.signing?.privateKey;
    if (signingPriv) {
      const priv = crypto.createPrivateKey(
        typeof signingPriv === 'string'
          ? { key: Buffer.from(signingPriv, 'base64'), format: 'der', type: 'pkcs8' }
          : signingPriv,
      );
      signature = crypto.sign(null, Buffer.from(sha, 'hex'), priv).toString('base64');
    }
  } catch (e) { swallow('backup.js:139', e); /* 签名是可选的加值项，签不出来不要挡住导出 */ }
  body.signature = signature;

  return { ok: true, backup: body, fp: identity.id };
}

/**
 * 导入前校验包结构（不碰密码、不写文件）。
 *
 * @returns {{ok: boolean, error?: string, fp?: string, exportedAt?: string}}
 */
export function verifyBackupShape(backup) {
  if (!backup || typeof backup !== 'object') return { ok: false, error: '不是一份备份' };
  if (backup.format !== BACKUP_FORMAT) return { ok: false, error: `不是 fishpal 备份（format=${backup.format}）` };
  if (backup.v !== BACKUP_VERSION) return { ok: false, error: `备份版本 ${backup.v} 不认识（本机只认 ${BACKUP_VERSION}）` };
  for (const k of ['kdf', 'iv', 'tag', 'ciphertext', 'sha256']) {
    if (!backup[k]) return { ok: false, error: `缺字段 ${k}，备份不完整` };
  }
  if (typeof backup.kdf.salt !== 'string') return { ok: false, error: 'kdf.salt 不对' };
  if (typeof backup.kdf.n !== 'number' || backup.kdf.n < 2 ** 14) {
    return { ok: false, error: 'kdf 参数太弱，拒绝导入' };
  }

  // SHA256：把除 sha256 / signature 之外的字段重算一遍
  const { sha256, signature, ...rest } = backup;
  const recomputed = crypto.createHash('sha256').update(canonical(rest)).digest('hex');
  if (recomputed !== sha256) {
    return { ok: false, error: 'SHA256 对不上——包被改过或者传坏了，拒绝导入' };
  }

  return { ok: true, fp: backup.fp, exportedAt: backup.exportedAt, hasSignature: !!signature };
}

/**
 * 解密备份，拿到 identity 对象。**不写盘**——写盘由调用方决定。
 *
 * @returns {{ok: boolean, identity?: object, error?: string}}
 */
export function decryptBackup(backup, password) {
  const shape = verifyBackupShape(backup);
  if (!shape.ok) return { ok: false, error: shape.error };

  const pw = String(password || '');
  if (!pw) return { ok: false, error: '要给密码' };

  let identity;
  try {
    const key = crypto.scryptSync(Buffer.from(pw, 'utf8'), Buffer.from(backup.kdf.salt, 'hex'), SCRYPT.keylen, {
      N: backup.kdf.n,
      r: backup.kdf.r,
      p: backup.kdf.p,
      maxmem: 128 * Math.max(backup.kdf.n, SCRYPT.n) * Math.max(backup.kdf.r, SCRYPT.r) * 2,
    });
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(backup.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(backup.tag, 'hex'));
    const plain = Buffer.concat([decipher.update(Buffer.from(backup.ciphertext, 'base64')), decipher.final()]);
    identity = JSON.parse(plain.toString('utf8'));
  } catch {
    // GCM 认证失败 = 密码错 或 内容被改。两者都别说破是哪一种（不给试探线索）
    return { ok: false, error: '解密失败：密码不对，或者包被改过' };
  }

  if (!identity || typeof identity !== 'object' || !identity.id) {
    return { ok: false, error: '解出来的内容不像 fishpal 身份（缺 id）' };
  }
  if (!identity.signing?.privateKey || !identity.exchange?.privateKey) {
    return { ok: false, error: '解出来的身份缺私钥，不是完整备份' };
  }
  return { ok: true, identity };
}

/**
 * 真正落盘：把解出来的身份写进去。
 *
 * ★ 覆盖前先备份旧的——万一导入错了还能退回来。
 *
 * @returns {{ok: boolean, backedUpOldPath?: string, error?: string}}
 */
export function installIdentity(identity, { now = new Date() } = {}) {
  const p = identityPath();
  let oldPath = null;
  if (fs.existsSync(p)) {
    oldPath = `${p}.before-import-${now.getTime()}`;
    fs.copyFileSync(p, oldPath);
  }
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(identity, null, 2));
  try {
    fs.chmodSync(tmp, 0o600);
  } catch (e) { swallow('backup.js:230', e); /* Windows 上尽力而为 */ }
  safeRename(tmp, p);

  // 配套清掉 config 里跟旧身份绑定的东西？**不清**——peerFp 是配对关系，跟本机身份无关。
  // 但 meFp 要更新成本机新身份，否则 status 会显示旧的自己。
  const cfg = readJson(cfgPath(), null);
  if (cfg) {
    cfg.meFp = identity.id;
    const tmp2 = cfgPath() + '.tmp-' + process.pid;
    fs.writeFileSync(tmp2, JSON.stringify(cfg, null, 2));
    try {
      fs.chmodSync(tmp2, 0o600);
    } catch (e) { swallow('backup.js:244', e); /* 同上 */ }
    safeRename(tmp2, cfgPath());
  }

  return { ok: true, backedUpOldPath: oldPath || undefined, fp: identity.id };
}
