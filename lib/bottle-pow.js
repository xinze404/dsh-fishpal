/**
 * 漂流瓶工作量证明（PoW）
 *
 * ★ 2026-11-29 用户定的安全模型第三节第 3 条：
 *   「每条漂流瓶独立 PoW，报文附带 nonce，接收节点验证哈希谜题。」
 *
 * 目的不是防某一个人，是**抬高批量刷屏的单价**：
 * 发一只瓶子要花 0.5～2 秒 CPU，发一千只就是 500～2000 秒。
 * 正常用户扔瓶子本来就慢（一天 5 只），这点开销感觉不到；
 * 刷屏的人每多刷一只都要再算一次。
 *
 * ★ 难度按正文长度分级（规格第一条第 2 款）：
 *   ≤16KB   → 18 比特，期望约 26 万次哈希
 *   16～64KB → 22 比特，期望约 420 万次哈希
 *   >64KB   → 直接拒绝，不算 PoW
 *
 * ★ **耗时是随机变量，不是固定值 —— 这一点别写成死数字。**
 *   2026-11-29 实测（同一台机器）：
 *     18 比特：376ms / 346,162 次
 *     20 比特：1485ms / 1,385,879 次
 *     22 比特：284ms / 282,898 次   ← 运气极好，28 万次就中了
 *   22 比特的期望是 420 万次（约 4～5 秒），但方差极大：
 *   可能 0.3 秒出结果，也可能十几秒。所以这里**不承诺任何固定耗时**，
 *   只给预算上限（budgetMs），超了就说「没算完」，不假装成功。
 *   长文多算，是因为长文占的带宽和别人的阅读时间都更多。
 *
 * ★ 校验端只算**一次**哈希 —— 生成才是慢的，验证是快的。
 *   这一点很重要：收端不会因为别人发瓶子而卡。
 */
import { createHash } from 'node:crypto';

/** 正文大小分档（字节，UTF-8） */
export const SIZE_TIERS = [
  { maxBytes: 16 * 1024, difficulty: 18 },
  { maxBytes: 64 * 1024, difficulty: 22 },
];

/** 绝对上限：超过就不收了，也不给算 */
export const MAX_BOTTLE_BYTES = 64 * 1024;

/**
 * 这段正文该用多少难度。
 * @param {string} text
 * @returns {{ok:true, difficulty:number, bytes:number} | {ok:false, reason:string, bytes:number}}
 */
export function difficultyFor(text) {
  const s = String(text ?? '');
  const bytes = Buffer.byteLength(s, 'utf8');
  if (bytes > MAX_BOTTLE_BYTES) {
    return { ok: false, bytes, reason: `正文 ${(bytes / 1024).toFixed(1)}KB，超过 64KB 硬上限` };
  }
  for (const t of SIZE_TIERS) {
    if (bytes <= t.maxBytes) return { ok: true, difficulty: t.difficulty, bytes };
  }
  // 走不到这里（上面已经拦了 >MAX），兜底给最高档
  return { ok: true, difficulty: SIZE_TIERS[SIZE_TIERS.length - 1].difficulty, bytes };
}

/** 哈希里前导零比特数 */
export function leadingZeroBits(hex) {
  const buf = Buffer.from(String(hex), 'hex');
  let bits = 0;
  for (const byte of buf) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    // 找这个字节里最高位的 1 在第几位
    bits += Math.clz32(byte) - 24;
    break;
  }
  return bits;
}

/**
 * PoW 的被签内容。★ 必须和验证端完全一致，差一个字符就通不过。
 * 用 bottleId 做域隔离：同一段文字换个瓶子发，nonce 不能复用。
 */
export function powBase({ bottleId, text, anonPub }) {
  return `fishpal-bottle-pow-v1|${String(bottleId || '')}|${String(anonPub || '')}|${String(text || '')}`;
}

/** 单次校验：算一次哈希，看前导零够不够 */
export function verifyPow({ bottleId, text, anonPub, nonce, difficulty }) {
  const d = Number(difficulty);
  if (!Number.isFinite(d) || d <= 0) return { ok: false, reason: '难度不合法' };
  if (!Number.isFinite(Number(nonce)) || Number(nonce) < 0) return { ok: false, reason: '没有 nonce' };
  const base = powBase({ bottleId, text, anonPub });
  const h = createHash('sha256').update(`${base}|${Number(nonce)}`).digest('hex');
  const bits = leadingZeroBits(h);
  if (bits < d) {
    return { ok: false, reason: `PoW 不够（${bits} < ${d} 比特）`, bits, need: d };
  }
  return { ok: true, bits };
}

/**
 * 解题。★ 异步 —— 每算一批就让出事件循环，否则发送端界面会僵。
 *
 * @param {string} text
 * @param {{bottleId:string, anonPub:string, difficulty?:number, budgetMs?:number}} opts
 * @returns {Promise<{ok:true, nonce:number, difficulty:number, ms:number, tries:number}
 *                 | {ok:false, reason:string, ms:number, tries:number}>}
 */
export async function solvePow(text, opts = {}) {
  const t0 = Date.now();
  const auto = difficultyFor(text);
  if (!auto.ok) return { ok: false, reason: auto.reason, ms: 0, tries: 0 };
  const difficulty = Number(opts.difficulty) || auto.difficulty;
  const bottleId = String(opts.bottleId || '');
  const anonPub = String(opts.anonPub || '');
  const budgetMs = Number(opts.budgetMs) || 15_000; // 按 22 比特最坏情况留余量
  const base = powBase({ bottleId, text, anonPub });
  const prefix = Buffer.from(base, 'utf8');

  let tries = 0;
  let nonce = 0;
  // 每批 4096 次哈希一次让出 —— 换得够勤，界面不卡；换得够少，开销不明显
  for (;;) {
    for (let i = 0; i < 4096; i++) {
      const h = createHash('sha256')
        .update(prefix)
        .update('|')
        .update(String(nonce + i))
        .digest('hex');
      if (leadingZeroBits(h) >= difficulty) {
        return { ok: true, nonce: nonce + i, difficulty, ms: Date.now() - t0, tries: tries + i + 1 };
      }
    }
    tries += 4096;
    nonce += 4096;
    if (Date.now() - t0 > budgetMs) {
      return { ok: false, reason: `算了 ${budgetMs}ms 还没出结果（难度 ${difficulty}）`, ms: Date.now() - t0, tries };
    }
    // 让出事件循环一次
    await new Promise((r) => setImmediate(r));
  }
}
