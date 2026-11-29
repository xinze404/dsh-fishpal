/**
 * thread_id 路由（规格 6.2 / 6.3）
 *
 * 核心句：**thread_id 是本端路由线索，不在对端创建会话，只原样透传回来回源。**
 *
 * 四条规则（规格原文 358-361）：
 *   ① 入站消息带**本地存在且有效**的 thread_id → 投递到该 thread 对应的原始业务会话
 *   ② 无有效业务 thread_id → 投 bg 会话
 *   ③ thread 对应会话已销毁/归档 → 标记 unroutable 落盘，**不唤醒任何会话**
 *   ④ answer 的 thread_id 不存在/未知 → 拒绝 followup，转 unroutable 信箱
 *
 * ★ 为什么要有 ③④：wake 一个已经没了的会话，等于把消息投进黑洞——
 *   对方以为回了，鱼这边永远收不到。宁可明确标 unroutable 让人来找。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = () => process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
const threadsPath = () => path.join(HOME(), 'threads.json');
const unroutablePath = () => path.join(HOME(), 'unroutable.jsonl');

/** thread 状态 */
export const THREAD_STATE = Object.freeze({
  ACTIVE: 'active',
  ARCHIVED: 'archived',
  DESTROYED: 'destroyed',
});

/** 路由结果 */
export const ROUTE = Object.freeze({
  THREAD: 'thread', // 投到指定业务会话
  BG: 'bg', // 投 bg 会话
  UNROUTABLE: 'unroutable', // 落盘等人工
});

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(p, obj) {
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* Windows 上尽力而为 */
  }
  fs.renameSync(tmp, p);
}

function appendUnroutable(entry) {
  try {
    fs.mkdirSync(path.dirname(unroutablePath()), { recursive: true });
    fs.appendFileSync(unroutablePath(), JSON.stringify(entry) + '\n');
  } catch {
    /* 落盘失败不该让主流程崩 */
  }
}

/** 登记一个 thread（fishpal_send 带 thread_id 时调） */
export function registerThread(threadId, { sessionId = null, now = new Date(), note = '' } = {}) {
  if (!threadId) return { ok: false, error: 'threadId 空' };
  const db = readJson(threadsPath(), { threads: {} });
  db.threads = db.threads || {};
  const exist = db.threads[threadId];
  db.threads[threadId] = {
    threadId,
    sessionId: sessionId || exist?.sessionId || null,
    createdAt: exist?.createdAt || now.toISOString(),
    lastAt: now.toISOString(),
    status: THREAD_STATE.ACTIVE,
    note: note || exist?.note || '',
  };
  writeJson(threadsPath(), db);
  return { ok: true, thread: db.threads[threadId] };
}

/** 查一个 thread 有没有效 */
export function lookupThread(threadId) {
  if (!threadId) return null;
  const db = readJson(threadsPath(), { threads: {} });
  return db.threads?.[threadId] || null;
}

/** 标记 thread 的状态（会话归档/销毁时调） */
export function markThread(threadId, status, { now = new Date() } = {}) {
  const db = readJson(threadsPath(), { threads: {} });
  const t = db.threads?.[threadId];
  if (!t) return { ok: false, error: '没有这个 thread' };
  t.status = status;
  t.markedAt = now.toISOString();
  writeJson(threadsPath(), db);
  return { ok: true, thread: t };
}

export function listThreads({ status = null } = {}) {
  const db = readJson(threadsPath(), { threads: {} });
  const all = Object.values(db.threads || {});
  return status ? all.filter((t) => t.status === status) : all;
}

/**
 * 决定一条入站消息该投到哪。
 *
 * @param {object} msg 已经验签通过的消息
 * @returns {{route: string, thread?: object, reason: string}}
 */
export function routeInbound(msg) {
  const tid = msg?.thread_id;
  const isAnswer = msg?.type === 'answer';

  // 没带 thread_id —— 按规格 ② 进 bg 会话
  if (!tid) {
    return { route: ROUTE.BG, reason: '没带 thread_id' };
  }

  const t = lookupThread(tid);

  // thread_id 在本机不存在
  if (!t) {
    return {
      route: ROUTE.UNROUTABLE,
      reason: isAnswer ? `answer 的 thread_id ${tid} 本机不认识` : `thread_id ${tid} 本机不认识`,
    };
  }

  // thread 对应会话已经没了
  if (t.status === THREAD_STATE.ARCHIVED || t.status === THREAD_STATE.DESTROYED) {
    return { route: ROUTE.UNROUTABLE, thread: t, reason: `thread ${tid} 已${t.status === THREAD_STATE.ARCHIVED ? '归档' : '销毁'}` };
  }

  // 有会话 id 才算真能动
  if (!t.sessionId) {
    return { route: ROUTE.UNROUTABLE, thread: t, reason: `thread ${tid} 没登记会话 id，没地方投` };
  }

  return { route: ROUTE.THREAD, thread: t, reason: '有效业务线程' };
}

/**
 * 记一条 unroutable 进信箱（规格：标记 unroutable 落盘，不唤醒任何 Agent 会话）
 */
export function noteUnroutable(msg, reason) {
  const entry = {
    at: new Date().toISOString(),
    id: msg?.id || null,
    from: msg?.from || null,
    type: msg?.type || null,
    thread_id: msg?.thread_id || null,
    reply_to: msg?.reply_to || null,
    text: String(msg?.text || '').slice(0, 2000),
    reason,
  };
  appendUnroutable(entry);
  return entry;
}

/** 读 unroutable 信箱 */
export function listUnroutable({ limit = 50 } = {}) {
  try {
    const rows = fs
      .readFileSync(unroutablePath(), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    return rows.slice(-limit);
  } catch {
    return [];
  }
}

/** 清掉 unroutable（确认处理完了） */
export function clearUnroutable() {
  try {
    if (fs.existsSync(unroutablePath())) fs.unlinkSync(unroutablePath());
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}
