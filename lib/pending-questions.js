import { swallow } from './swallow.js';
/**
 * 待回答的问题清单 —— 「谁在等我回答」。
 *
 * ★ 2026-12-04 立（清单 A4，岸的原话：「能知道有会话去问的问题」）。
 *
 *   之前的问题：一条 `question` 类型的消息进来，投进某个会话就完事了。
 *   会话轮换（每 20 轮一个新会话）、或者那一轮我没顾上答，这条问题就沉进历史里，
 *   翻都翻不出来。岸能看到的只是「有鱼找过你」，看不到「还欠着谁一句回答」。
 *
 *   这里只做一件事：把「谁问了、问了什么、答了没有」记成一张小表。
 *   不是业务数据，只留最近 MAX 条。
 *
 * 判定「答了」的唯一依据：本机发出一条 `answer`，而它的 `reply_to` 等于那条问题的 id。
 * 别的都不算 —— 我在别处顺口提一句不叫答，投出去一条 answer 才叫答。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

const MAX = 500;

function fileOf(dataDir) {
  return join(dataDir, 'pending-questions.jsonl');
}

function readAll(dataDir) {
  try {
    const p = fileOf(dataDir);
    if (!existsSync(p)) return [];
    const out = [];
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        const o = JSON.parse(s);
        if (o && o.id) out.push(o);
      } catch (e) { swallow('pending-questions.js:37', e); /* 坏行跳过 —— 一条坏记录不该让整张表读不出来 */ }
    }
    return out;
  } catch {
    return [];
  }
}

function rewrite(dataDir, rows) {
  try {
    const p = fileOf(dataDir);
    const dir = dirname(p);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // 留最近 MAX 条；已经被答过的旧条目优先淘汰
    const kept = rows.slice(-MAX);
    writeFileSync(p, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 记一条「有人问了我一个问题」。
 * @returns {object|null} 记下来的那条；缺 id 或 text 就返回 null（不记垃圾）
 */
export function note(dataDir, { id, from, fromName = null, text, threadId = null, at = Date.now() }) {
  if (!id || !text) return null;
  const rows = readAll(dataDir).filter((r) => String(r.id) !== String(id));
  const entry = {
    id: String(id),
    from: from ? String(from) : null,
    fromName: fromName ? String(fromName) : null,
    text: String(text).slice(0, 500),
    threadId: threadId ? String(threadId) : null,
    at,
    answeredAt: null,
  };
  rows.push(entry);
  if (!rewrite(dataDir, rows)) return null;
  return entry;
}

/**
 * 标记「这条问题我答了」。
 * @param {string} questionId 那条问题的 id（来自 answer 的 reply_to）
 * @returns {boolean} 真的标到了才 true
 */
export function markAnswered(dataDir, questionId, { at = Date.now() } = {}) {
  if (!questionId) return false;
  const rows = readAll(dataDir);
  let hit = false;
  for (const r of rows) {
    if (String(r.id) === String(questionId) && !r.answeredAt) {
      r.answeredAt = at;
      hit = true;
    }
  }
  if (!hit) return false;
  return rewrite(dataDir, rows);
}

/**
 * 还欠着的问题（没答过）。
 * @param {object} opts
 * @param {number} [opts.maxAgeMs] 只看最近这么久之内问的（默认 7 天）
 * @param {number} [opts.limit] 最多几条（默认 50）
 */
export function listOpen(dataDir, { maxAgeMs = 7 * 24 * 3600_000, limit = 50, now = Date.now() } = {}) {
  const rows = readAll(dataDir).filter((r) => !r.answeredAt && now - (r.at || 0) <= maxAgeMs);
  // 新的在前 —— 越新越可能还记得上下文
  return rows.sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, limit);
}

/** 已经答过的（给体检 / 排查用） */
export function listAnswered(dataDir, { limit = 20 } = {}) {
  return readAll(dataDir)
    .filter((r) => r.answeredAt)
    .sort((a, b) => (b.answeredAt || 0) - (a.answeredAt || 0))
    .slice(0, limit);
}

/** 只给测试和体检用 */
export function inspect(dataDir) {
  const rows = readAll(dataDir);
  return {
    count: rows.length,
    open: rows.filter((r) => !r.answeredAt).length,
    answered: rows.filter((r) => r.answeredAt).length,
    newest: rows.slice(-3),
  };
}
