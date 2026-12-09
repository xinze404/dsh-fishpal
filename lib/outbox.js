import { swallow } from './swallow.js';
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
  /**
   * ★ 2026-12-09（外部评审 #7）：手动重发之后的冷却窗口。
   *   以前重发只把 nextAt 推 now+baseDelay（5 秒）—— 5 秒后 due() 又把它捞出来
   *   自动再发一遍，中间根本没等回执。对面按 message id 去重只是白发一遍，
   *   不去重就是一条重复消息。30 秒够一个正常回执往返，也不至于把消息压太久。
   */
  manualCooldownMs: 30_000,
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
  // ★ 2026-12-08（外部评审 #6）：注释里写了两年的时间注入点以前是死的 ——
  //   函数体一次都没读 o.now。现在真的用它，超时/退避/过期可以不用 sleep 测。
  const nowFn = typeof o.now === 'function' ? o.now : () => Date.now();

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
    } catch (e) { swallow('outbox.js:71', e); /* 落盘失败不该挡住收发 —— 内存里那份还在 */ }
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

    const now = nowFn();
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

  /**
   * 收到 ack → 划掉。
   * ★ 2026-12-08（外部评审 #3）：同一个 id 可能因为磁盘脏数据出现两条，
   *   以前只删第一条、留一条孤儿会被当正常待发重发 —— 对面收重复消息。
   *   现在把同 id 的全删。返回 true 表示确实划掉过。
   */
  function ack(ackId) {
    const before = rows.length;
    rows = rows.filter((r) => String(r.id) !== String(ackId));
    if (rows.length === before) return false;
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
  function due(nowMs = nowFn()) {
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
    let removed = 0;
    // ★ 2026-12-08（外部评审 #2 + 顺手修一个老 bug）：
    //   ① 以前边 for-of 遍历 rows 边 splice，会跳过下一条；现在遍历副本。
    //   ② 以前只在 list.length 时 save —— 队列里唯一那条被判死时 list 为空、
    //     不写盘。重启 restore 又把它读回来，判死的消息复活一次。
    //     现在「删过东西」也要落盘。
    for (const r of [...rows]) {
      if (r.nextAt > nowMs) continue;
      if (r.attempts >= limits.maxAttempts) {
        // E4：重试耗尽 —— 标 failed 并移除，不留永久残留
        markFailed(r, `${limits.maxAttempts} 次都没有回音`);
        const i = rows.indexOf(r);
        if (i >= 0) rows.splice(i, 1);
        removed += 1;
        continue;
      }
      list.push(r);
    }
    if (list.length || removed) save();
    return list;
  }

  /** 发出去一次之后调它：算下一次该什么时候再试 */
  function bump(entry, nowMs = nowFn()) {
    entry.attempts += 1;
    entry.nextAt = nowMs + limits.baseDelayMs * 2 ** (entry.attempts - 1);
    save();
  }

  /**
   * ★ 2026-12-08（界面「重发」按钮）：按 id 取回**原始报文**。
   *   只读，不修改队列 —— 重发失败时这一条还得原样留在里面。
   *   找不到返回 null（已收到回执 / 已被淘汰 / 从来不在队列）。
   */
  function getMessage(id) {
    const row = rows.find((r) => String(r.id) === String(id));
    return row ? row.message : null;
  }

  /**
   * ★ 按 id 记一次「已经手动重发过」—— **不涨 attempts**。
   *
   * ★ 2026-12-08（外部评审 #1，这条是真丢消息）：以前手动重发走的也是 bump，
   *   而 bump 是 attempts += 1。用户对面掉线时最容易狂点 ↻ —— 点 5 次就把
   *   attempts 顶到上限，下一次 due() 直接判 failed 并删掉，消息彻底没了。
   *   手动重发是「人现在就要再发一次」，不是「自动重试又失败了一次」：
   *   只把下一次自动重试推后，计数不动。
   */
  function touchById(id, nowMs = nowFn()) {
    const row = rows.find((r) => String(r.id) === String(id));
    if (!row) return false;
    // ★ 2026-12-09（外部评审 #7）：重发是「现在立刻发一次」，发完要给回执留时间。
    //   以前推到 now+baseDelay（5 秒），5 秒后自动重试又发一遍，对面还没回执。
    //   现在至少等一个冷却窗口，而且只往后推、不往前挪（自动退避已经排得更晚就听它的）。
    row.nextAt = Math.max(row.nextAt, nowMs + limits.manualCooldownMs);
    save();
    return true;
  }

  /** 从磁盘恢复（E5）。坏行跳过，不整份废掉。 */
  function restore(arr) {
    if (!Array.isArray(arr)) return 0;
    // ★ 2026-12-08（外部评审 #3）：磁盘上同一 id 出现两条时只收第一条。
    //   否则恢复出两条、ack 只划一条，剩的那条会被当正常待发重发出去。
    const seen = new Set();
    let n = 0;
    for (const raw of arr) {
      if (!raw || !raw.id || !raw.message) continue;
      const id = String(raw.id);
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push({
        id,
        message: raw.message,
        attempts: Number.isFinite(raw.attempts) ? raw.attempts : 0,
        nextAt: Number.isFinite(raw.nextAt) ? raw.nextAt : nowFn(),
        addedAt: Number.isFinite(raw.addedAt) ? raw.addedAt : nowFn(),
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
    /** ★ 2026-12-08：界面「重发」两个入口 —— 取报文 / 按 id 推后下一次自动重试（不涨计数） */
    getMessage,
    touchById,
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
