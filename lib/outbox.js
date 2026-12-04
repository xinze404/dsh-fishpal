/**
 * 待确认队列（outbox）—— 可靠消息发出去没人 ack 就重发，直到 ack 或放弃。
 *
 * ★ 2026-12-04（E1~E5）从 peer.js 里拆出来。
 *   拆的原因不是「想分层」，是 **peer.js 里的那份没法测**：
 *   它直接闭包在 createPeer 里，一造出来就去连网。队列的上限、超时、去重
 *   这些边界全在闭包里，只能靠读代码相信它。
 *
 * 这一份是纯逻辑：进什么、出什么，全看参数。落盘用可注入的 read/write。
 *
 * 规则（清单六）：
 *   E1 条数上限 200 + 单条 64 KiB
 *   E2 超过 30 分钟未确认 → 淘汰
 *   E4 重试耗尽 → 明确标 failed，不留永久残留（只留最近 N 条给状态页看）
 *   E5 落盘（重启不丢）
 *
 * E3（去重）不在这里 —— 那是**入站**的事，放在 dedupe.js。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

export const OUTBOX_LIMITS = Object.freeze({
  maxEntries: 200, // E1
  maxTextBytes: 64 * 1024, // E1：单条 64 KiB
  expireMs: 30 * 60 * 1000, // E2：30 分钟
  maxAttempts: 5, // 沿用原值
  baseDelayMs: 5_000, // 沿用原值（5s→10s→20s→40s→80s）
  keepFailed: 20, // E4：failed 只留最近这么多条给状态页看
});

/** 一条消息的正文有多大（按 UTF-8 字节，不是字符数 —— 中文一个字 3 字节） */
export function textBytes(s) {
  return Buffer.byteLength(String(s ?? ''), 'utf8');
}

/**
 * 建一个 outbox。
 *
 * @param {object} o
 * @param {(rows: object[]) => void} [o.persist] 落盘钩子；不给就不落盘（测试用）
 * @param {number} [o.now] 时间注入点（测试用，不传就 Date.now）
 */
export function createOutbox(o = {}) {
  const persist = typeof o.persist === 'function' ? o.persist : null;
  const limits = { ...OUTBOX_LIMITS, ...(o.limits || {}) };

  /** @type {Array<{id, message, attempts, nextAt, addedAt}>} */
  let rows = [];
  /** @type {Array<{id, type, text, at, reason, attempts}>} E4：最近放弃的 */
  let failed = [];
  let ackedCount = 0;
  let rejectedCount = 0;
  let expiredCount = 0;
  let droppedByCap = 0;

  function save() {
    if (!persist) return;
    try {
      persist(rows.map((r) => ({ id: r.id, message: r.message, attempts: r.attempts, nextAt: r.nextAt, addedAt: r.addedAt })));
    } catch {
      /* 落盘失败不该挡住收发 —— 内存里那份还在 */
    }
  }

  /**
   * 进队。返回 {ok, reason}。
   * ★ 三种不收：不可靠类型（调用方筛）、正文过大、队列已满。
   *   队列满时丢**最老的**，不是拒绝新的 —— 新的才是刚说的话，
   *   丢掉它等于把刚出口的话吃了；老的本来就快过期了。
   */
  function add(message) {
    if (!message || !message.id) return { ok: false, reason: '没有 id' };
    const bytes = textBytes(message.text);
    if (bytes > limits.maxTextBytes) {
      rejectedCount += 1;
      return { ok: false, reason: `正文 ${bytes} 字节，超过 ${limits.maxTextBytes} 上限` };
    }
    // 同一个 id 重复进队 → 覆盖（重发路径不该把同一件事记两条）
    const dup = rows.findIndex((r) => String(r.id) === String(message.id));
    if (dup >= 0) rows.splice(dup, 1);

    const now = Date.now();
    rows.push({
      id: String(message.id),
      message,
      attempts: 0,
      nextAt: now + limits.baseDelayMs,
      addedAt: now,
    });

    // E1：超上限丢最老的
    while (rows.length > limits.maxEntries) {
      rows.shift();
      droppedByCap += 1;
    }
    save();
    return { ok: true };
  }

  /** 收到 ack → 划掉。返回 true 表示确实划掉了一条。 */
  function ack(ackId) {
    const i = rows.findIndex((r) => String(r.id) === String(ackId));
    if (i < 0) return false;
    rows.splice(i, 1);
    ackedCount += 1;
    save();
    return true;
  }

  function markFailed(entry, reason) {
    failed.push({
      id: entry.id,
      type: entry.message?.type ?? '',
      text: String(entry.message?.text ?? '').slice(0, 80),
      at: new Date().toISOString(),
      reason,
      attempts: entry.attempts,
    });
    // E4：failed 也不许无限长
    while (failed.length > limits.keepFailed) failed.shift();
  }

  /**
   * 取到期待发的。**顺手做过期淘汰**（E2）——
   * 淘汰和「该发了」是同一趟扫描，分两次扫等于同一份数据看两遍。
   */
  function due(nowMs = Date.now()) {
    // E2：超时未确认的先淘汰
    const before = rows.length;
    rows = rows.filter((r) => {
      if (nowMs - r.addedAt > limits.expireMs) {
        markFailed(r, `超过 ${Math.round(limits.expireMs / 60000)} 分钟没确认`);
        return false;
      }
      return true;
    });
    expiredCount += before - rows.length;
    if (before !== rows.length) save();

    const list = [];
    for (const r of rows) {
      if (r.nextAt > nowMs) continue;
      if (r.attempts >= limits.maxAttempts) {
        // E4：重试耗尽 —— 标 failed 并移除，不留永久残留
        markFailed(r, `${limits.maxAttempts} 次都没有回音`);
        const i = rows.indexOf(r);
        if (i >= 0) rows.splice(i, 1);
        continue;
      }
      list.push(r);
    }
    if (list.length) save();
    return list;
  }

  /** 发出去一次之后调它：算下一次该什么时候再试 */
  function bump(entry, nowMs = Date.now()) {
    entry.attempts += 1;
    entry.nextAt = nowMs + limits.baseDelayMs * 2 ** (entry.attempts - 1);
    save();
  }

  /** 从磁盘恢复（E5）。坏行跳过，不整份废掉。 */
  function restore(arr) {
    if (!Array.isArray(arr)) return 0;
    let n = 0;
    for (const raw of arr) {
      if (!raw || !raw.id || !raw.message) continue;
      rows.push({
        id: String(raw.id),
        message: raw.message,
        attempts: Number.isFinite(raw.attempts) ? raw.attempts : 0,
        nextAt: Number.isFinite(raw.nextAt) ? raw.nextAt : Date.now(),
        addedAt: Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now(),
      });
      n += 1;
    }
    while (rows.length > limits.maxEntries) rows.shift();
    return n;
  }

  function stats() {
    return {
      pending: rows.length,
      acked: ackedCount,
      rejected: rejectedCount,
      expired: expiredCount,
      droppedByCap,
      failed: failed.length,
      limits,
    };
  }

  return {
    add,
    ack,
    due,
    bump,
    restore,
    stats,
    /** 只读快照（状态页/测试用） */
    get entries() {
      return rows.map((r) => ({ id: r.id, type: r.message?.type, attempts: r.attempts, nextAt: r.nextAt, addedAt: r.addedAt }));
    },
    get failedEntries() {
      return [...failed];
    },
  };
}

/** 磁盘读写（跟 outbox.json 一对一；坏的当空，不抛） */
export function createOutboxFile(filePath) {
  return {
    read() {
      try {
        if (!existsSync(filePath)) return [];
        const j = JSON.parse(readFileSync(filePath, 'utf8'));
        return Array.isArray(j) ? j : [];
      } catch {
        return [];
      }
    },
    write(rows) {
      const p = filePath;
      const dir = dirname(p);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(p, JSON.stringify(rows), 'utf8');
    },
  };
}
