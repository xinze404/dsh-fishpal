/**
 * 投递去向表：**这条消息当时投进了哪个会话。**
 *
 * ★ 2026-12-01 建（用户：「对面问问题的那个话，根本没回到问题的地方，全部都进那个工作区了」）
 *
 *   根因不是「投错窗口」，是**投漏了配对**：
 *   - `room.js` 的计划是每 `ROTATE.turnsPerSession = 20` 轮换一个新会话（上下文不撑爆）；
 *   - 而 `inject()` 投递时一律用「此刻的房间会话」`roomState.sessionId`；
 *   - 于是：问题在第 1 号会话收到 → 我回完 20 轮 → 会话换成第 2 号 →
 *     对面针对**第 1 号那条问题**的回答回来时，被投进了第 2 号。
 *   两半都在「鱼和鱼」里，但不是同一间屋 —— 人看到的就是「答非所问、全堆在别处」。
 *
 *   这套配对能力原本就在 `router.js` 里（`registerThread` / `routeInbound`），
 *   但 `index.js` 只 import 了它、只用了 list/bind/mark，**`routeInbound` 一次都没调用**。
 *   等价于：路口修好了，没人把线接上去。
 *
 *   这里不重复造一套路由，只补上「消息 id → 投进哪个会话」这一张最小的表：
 *   - 每条入站消息投递成功时记一行 `{ id, threadId, sessionId, at }`
 *   - 带 `reply_to` 的消息进来时，按被回复那条的 id 查回来
 *   - 查得到就投回**同一个会话**；查不到才退回当前房间会话
 *
 *   落盘是为了跨重启：会话换了、插件重启了，配对关系还在，答案仍然能回到原处。
 *   只保留最近 MAX 条 —— 这不是业务数据，别无限长。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

const MAX = 300;

function fileOf(dataDir) {
  return join(dataDir, 'delivery-map.json');
}

export function load(dataDir) {
  try {
    const p = fileOf(dataDir);
    if (!existsSync(p)) return [];
    const arr = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch {
    // 读坏了不该让投递挂掉：当成空表，下一次写入自然重建
    return [];
  }
}

function save(dataDir, rows) {
  try {
    const p = fileOf(dataDir);
    const dir = dirname(p);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(p, JSON.stringify(rows.slice(-MAX)), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 记一条：这条消息投进了哪个会话。 */
export function remember(dataDir, { id, threadId = null, sessionId, at = Date.now() }) {
  if (!id || !sessionId) return false;
  const rows = load(dataDir).filter((r) => String(r.id) !== String(id));
  rows.push({ id: String(id), threadId: threadId ? String(threadId) : null, sessionId: String(sessionId), at });
  return save(dataDir, rows);
}

/**
 * 这条消息该回到哪个会话。
 *
 * 先按 `reply_to` 找被回复的那条；找不到再按自己的 `thread_id` 找 ——
 * 前者是「你在回我问的那条」，后者是「这条属于哪个话题」，两条线索都试一遍。
 * 都查不到就返 null，调用方退回当前房间会话（**不要**因此投到主人的工作窗）。
 */
export function sessionFor(dataDir, { replyTo = null, threadId = null } = {}) {
  const rows = load(dataDir);
  // 从新到旧找 —— 同一个 id 万一重复，最近那条才是对的
  const newestFirst = () => rows.slice().reverse();

  // ① reply_to 对到「对面发来的那条」—— 这是最准的一条线索
  if (replyTo) {
    for (const r of newestFirst()) {
      if (String(r.id) === String(replyTo)) return r.sessionId;
    }
  }
  // ② thread_id 对到同一个话题 —— 略粗，但比「随便挑一个」强
  if (threadId) {
    for (const r of newestFirst()) {
      if (r.threadId && String(r.threadId) === String(threadId)) return r.sessionId;
    }
  }
  return null;
}

/** 只给测试和体检用：看表里有什么。 */
export function inspect(dataDir) {
  const rows = load(dataDir);
  return { count: rows.length, newest: rows.slice(-5) };
}
