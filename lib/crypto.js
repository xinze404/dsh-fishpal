/**
 * fishpal 加密模块
 *
 * AES-256-GCM，输出格式固定三段：`iv.tag.ciphertext`，每段 base64。
 * AAD 用来把消息绑到「哪条通道 + 谁发的」，防止跨通道重放。
 *
 * 密钥不直接用配置文件里的 hex，先过 HKDF 派生子密钥，
 * 这样同一个共享密钥可以派生出不同用途的钥匙（v0.1 只用一条）。
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, sign, verify, createPublicKey, createPrivateKey, diffieHellman, createHash } from 'node:crypto';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;

/**
 * 从共享密钥派生 32 字节子密钥。
 * @param {string} secretHex 64 位十六进制共享密钥
 * @param {string} [info] 用途标签
 * @returns {Buffer}
 */
export function deriveKey(secretHex, info = 'fishpal-msg-v1') {
  const secret = Buffer.from(secretHex, 'hex');
  if (secret.length < 16) throw new Error('共享密钥至少 32 位十六进制');
  const out = hkdfSync('sha256', secret, Buffer.from('fishpal'), Buffer.from(info), 32);
  return Buffer.from(out);
}

/**
 * 加密。
 * @param {string} plaintext
 * @param {Buffer} key
 * @param {string} [aad] 附加认证数据（不加密，但被校验）
 * @returns {string} `iv.tag.ciphertext`
 */
export function seal(plaintext, key, aad = '') {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), body.toString('base64')].join('.');
}

/**
 * 解密。任何一段不对、AAD 不匹配、被篡改，都抛错——绝不返回半截明文。
 */
export function open(sealed, key, aad = '') {
  if (typeof sealed !== 'string') throw new Error('密文必须是字符串');
  const parts = sealed.split('.');
  if (parts.length !== 3) throw new Error('密文格式应为 iv.tag.body');
  const [ivHex, tagHex, bodyHex] = parts;
  const iv = Buffer.from(ivHex, 'base64');
  const tag = Buffer.from(tagHex, 'base64');
  const body = Buffer.from(bodyHex, 'base64');
  if (iv.length !== IV_LEN) throw new Error('iv 长度不对');
  if (tag.length !== TAG_LEN) throw new Error('tag 长度不对');

  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

/** 生成一份新的 64 位十六进制共享密钥。 */
export function newSecret() {
  return randomBytes(32).toString('hex');
}

/**
 * Ed25519 签名（base64）。
 * @param {Buffer|string} data
 * @param {string} privateKeyDerBase64
 */
export function signPayload(data, privateKeyDerBase64) {
  const key = createPrivateKey({ key: Buffer.from(privateKeyDerBase64, 'base64'), format: 'der', type: 'pkcs8' });
  return sign(null, Buffer.from(data), key).toString('base64');
}

/**
 * Ed25519 验签。
 * @returns {boolean}
 */
export function verifyPayload(data, signatureBase64, publicKeyDerBase64) {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyDerBase64, 'base64'), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(data), key, Buffer.from(signatureBase64, 'base64'));
  } catch {
    return false;
  }
}

/**
 * X25519 ECDH —— 会话密钥就在这里算出来。
 *
 * ★ 这是整个协议的关键：两边各自用「自己的 X25519 私钥 + 对方的 X25519 公钥」
 *   算出一个相同的 32 字节共享秘密。这串值**从头到尾没有上过网**，
 *   公钥可以随便公开，私钥永远不出本机。
 *
 * ★ 前向保密（epoch）：hkdf 的 info 里掺进"今天"这个日期串，
 *   于是每天派生出一把不同的 AES 子密钥。昨天的私钥泄漏了，
 *   也解不开今天的消息——这就是"有限前向保密"。
 *
 * @param {string} myPrivateDerBase64  自己的 X25519 私钥（pkcs8 DER base64）
 * @param {string} peerPublicDerBase64 对方的 X25519 公钥（spki DER base64）
 * @param {string|null} epoch          日期串如 '2026-11-27'；null = 基础密钥（算 SAS 用）
 * @returns {Buffer} 32 字节 AES 密钥
 */
export function deriveSharedKey(myPrivateDerBase64, peerPublicDerBase64, epoch = null) {
  const privateKey = createPrivateKey({
    key: Buffer.from(myPrivateDerBase64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = createPublicKey({
    key: Buffer.from(peerPublicDerBase64, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const shared = diffieHellman({ privateKey, publicKey });
  const info = epoch ? `fishpal-aes-v1:${epoch}` : 'fishpal-aes-v1';
  const out = hkdfSync('sha256', shared, Buffer.from('fishpal-ecdh'), Buffer.from(info), 32);
  return Buffer.from(out);
}

/**
 * SAS 短码：共享密钥的 SHA256 前 12 位十六进制。
 * 两边算出来必须一模一样；不一致 = 中间有人换了公钥，配对必须中止。
 */
export function sasCode(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}
