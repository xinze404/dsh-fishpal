/**
 * 上下文管理（规格 11.4）
 *
 * 规格原文：「注入消息带 thread_id + type；活跃 thread 保留原文，不活跃压缩成摘要；
 * ack / handoff_result 在压缩时丢弃。」
 *
 * ★ 这段话管的是**上下文长度**，不是存档。mailbox 是账本，一条都不删；
 *   这里压的是"要送进模型的那一份"。
 *
 * ★ 三条分界
 *   ① thread_id + type：已经由 protocol.wrapForInjection 写进消息包裹了。
 *   ② 活跃 thread 保原文：最近 ACTIVE_WINDOW_MS 内动过的 thread，原样给。
 *   ③ 不活跃压摘要：超过这个窗口的，压成一行「谁 · 几条 · 从什么时候到什么时候」。
 *      原文还在 mailbox 里，要细看随时能翻 —— **压缩不等于删除**。
 *
 * ★ 为什么只丢 ack
 *   ack 是"收到了"的回执，对理解对话内容没有贡献，占位置纯属浪费；
 *   而且 ack 本来就没进过会话（index.js 里早 return），这里再兜一道。
 *
 *   ★ 2026-12-10 修（评审第 7 轮）：**handoff_result 之前被误归到这里，是真 bug。**
 *     它不是回执 —— protocol.js 把 handoff / handoff_result 都判成 'followup'（要**唤醒**宿主），
 *     它在 RELIABLE_TYPES 里，ui.js 还把它当「交接单」带正文渲染。
 *     把它丢掉 = 断线期间对面干完活回传的结果，直接消失：mailbox 里有，会话里没有，
 *     AI 也不会被叫醒。现在移出，按正常消息处理。
 */

/** 多久没动过的 thread 算不活跃 */
const ACTIVE_WINDOW_MS = 10 * 60 * 1000;

/** 压缩时直接丢掉的类型 */
import { isSystemNotice } from './protocol.js';

export const DROP_ON_COMPACT = new Set(['ack']);

/**
 * 这条消息在压缩时该不该**丢弃**（不是压成摘要，是扔）。
 *
 * ★ 2026-12-10（评审第 9 轮）：**systemNotice 也要丢。**
 *   摘要投失败时 deliver 会把它入队；下一轮 compact 看到它 thread_id:null、
 *   type:'chat'，就把它当"未归属会话的一条普通消息"**压进新摘要** ——
 *   于是出现"摘要的摘要"，而且摘要正文里的换行会把 ·
 *   列表从中间断开。它是本地临时产物，重投没有意义。
 */
export function isDiscardable(m) {
  if (!m) return false;
  // ★ 系统摘要用 Symbol 标记（见 protocol.js markSystemNotice）——
  //   这里是本地模块间传对象，Symbol 正常带得过来；网线来的对象过不了入站白名单。
  return DROP_ON_COMPACT.has(m.type) || isSystemNotice(m);
}

/** thread 最后活跃时间（只在内存里，重启重新算 —— 没必要落盘） */
const lastSeen = new Map();

/** 记一次活跃。收消息、发消息都该调。 */
export function touch(threadId, now = Date.now()) {
  if (!threadId) return;
  lastSeen.set(String(threadId), now);
}

/** 这个 thread 还活跃吗。没登记过的算不活跃（宁可压，不撑爆上下文）。 */
export function isActive(threadId, now = Date.now()) {
  if (!threadId) return false;
  const t = lastSeen.get(String(threadId));
  if (!t) return false;
  return now - t <= ACTIVE_WINDOW_MS;
}

/** 这条该不该在压缩时丢掉。 */
export function shouldDrop(msg) {
  // ★ 2026-12-10：走 isDiscardable —— ack **和系统摘要**都丢。
  //   摘要投失败会被 deliver 入队，下一轮 compact 会把它当普通消息再压一遍，
  //   出现"摘要的摘要"，换行还会把 · 列表从中间断开。
  return isDiscardable(msg);
}

function fmtTime(iso) {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '时间不详';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch {
    return '时间不详';
  }
}

/**
 * 把一组消息按 thread 分组，活跃的留原文，不活跃的压成一行。
 *
 * @param {Array<{thread_id?:string, threadId?:string, type:string, from?:string,
 *                text?:string, at?:string}>} messages 时间正序
 * @param {object} [opts]
 * @param {boolean} [opts.keepDropped] 调试用：不丢弃 ack/handoff_result
 * @returns {{ active: Array, digest: Array<string>, dropped: number }}
 */
export function compact(messages, opts = {}) {
  const active = [];
  const idle = new Map(); // threadId -> { count, firstAt, lastAt, lastText }
  let dropped = 0;

  for (const m of messages) {
    if (!opts.keepDropped && shouldDrop(m)) {
      dropped += 1;
      continue;
    }
    const tid = m.thread_id ?? m.threadId;
    if (tid && isActive(tid)) {
      active.push(m);
      continue;
    }
    // 没有 thread_id 的、或者 thread 已经不活跃的，都进摘要桶
    const key = tid ? String(tid) : '__no_thread__';
    const cur = idle.get(key) ?? { count: 0, firstAt: m.at, lastAt: m.at, lastText: '' };
    cur.count += 1;
    cur.lastAt = m.at;
    if (m.text) cur.lastText = String(m.text).slice(0, 40);
    idle.set(key, cur);
  }

  const digest = [];
  for (const [key, v] of idle) {
    const who = key === '__no_thread__' ? '未归属会话' : `会话 ${key}`;
    const span =
      fmtTime(v.firstAt) === fmtTime(v.lastAt)
        ? `${fmtTime(v.firstAt)}`
        : `${fmtTime(v.firstAt)}–${fmtTime(v.lastAt)}`;
    const tail = v.lastText ? `，最近一句「${v.lastText}${v.lastText.length >= 40 ? '…' : ''}」` : '';
    digest.push(`${who}：${v.count} 条（${span}）${tail}`);
  }

  return { active, digest, dropped };
}

/** 清空活跃登记（测试用、或主人手动重置）。 */
export function reset() {
  lastSeen.clear();
}

/** 当前登记了哪些 thread（给界面看）。 */
export function listTracked(now = Date.now()) {
  const out = [];
  for (const [id, at] of lastSeen) {
    out.push({ threadId: id, lastAt: new Date(at).toISOString(), active: now - at <= ACTIVE_WINDOW_MS });
  }
  return out.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
}
