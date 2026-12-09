import { swallow } from './swallow.js';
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
import { safeRename } from './atomic.js';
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

/**
 * thread_id 的形状判定（B5，2026-12-04）。
 *
 * ★ 为什么不是「不合形状就一律不认识」：
 *   查过真数据 —— 现在线上跑着的 thread_id 是 `session-<uuid>`（因为
 *   `fishpal_send` 里 `routeKey = args.thread_id || fromSid`，没带就用会话 id 顶上）。
 *   一刀切会把**现存的每一条路由**判成不认识，直接断掉。
 *
 *   所以分三档：
 *     formal  — `fp_t_<32hex>`，规格要求的形状，正常路由
 *     legacy  — 可打印、长度合理、没有路径/控制字符的老 id，**接受但标记**，
 *               让 fishpal_thread 能把它列成「不合规范」催着改
 *     invalid — 超长、带控制字符、带路径分隔/上跳，这一档才真拒绝
 *
 *   判据是「这个字符串能不能安全地当键用」，不是「它长得像不像规格」。
 */
export const THREAD_ID_KIND = Object.freeze({
  FORMAL: 'formal',
  LEGACY: 'legacy',
  INVALID: 'invalid',
});

const FORMAL_THREAD_RE = /^fp_t_[0-9a-f]{32}$/;
const MAX_THREAD_LEN = 128;

/**
 * @param {unknown} tid
 * @returns {{kind: string, reason?: string}}
 */
export function classifyThreadId(tid) {
  if (typeof tid !== 'string' || !tid) return { kind: THREAD_ID_KIND.INVALID, reason: '空' };
  if (tid.length > MAX_THREAD_LEN) return { kind: THREAD_ID_KIND.INVALID, reason: `超长（${tid.length} > ${MAX_THREAD_LEN}）` };
  // 控制字符 / 换行 / NUL —— 这些进日志和 JSON 键都会出岔子
  if (/[\u0000-\u001f\u007f]/.test(tid)) return { kind: THREAD_ID_KIND.INVALID, reason: '含控制字符' };
  // 路径分隔和上跳 —— thread_id 不该像路径
  if (/[\\/]/.test(tid) || tid.includes('..')) return { kind: THREAD_ID_KIND.INVALID, reason: '像路径（含分隔符或上跳）' };
  if (FORMAL_THREAD_RE.test(tid)) return { kind: THREAD_ID_KIND.FORMAL };
  return { kind: THREAD_ID_KIND.LEGACY, reason: '不合 fp_t_<32hex> 规范，仍接受' };
}

/** 形状合不合法（formal 和 legacy 都算能用，invalid 不能用） */
export function isUsableThreadId(tid) {
  return classifyThreadId(tid).kind !== THREAD_ID_KIND.INVALID;
}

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
  } catch (e) { swallow('router.js:97', e); /* Windows 上尽力而为 */ }
  safeRename(tmp, p);
}

function appendUnroutable(entry) {
  try {
    fs.mkdirSync(path.dirname(unroutablePath()), { recursive: true });
    fs.appendFileSync(unroutablePath(), JSON.stringify(entry) + '\n');
  } catch (e) { swallow('router.js:107', e); /* 落盘失败不该让主流程崩 */ }
}

/** 登记一个 thread（fishpal_send 带 thread_id 时调） */
export function registerThread(threadId, { sessionId = null, now = new Date(), note = '' } = {}) {
  if (!threadId) return { ok: false, error: 'threadId 空' };
  // ★ B5：形状不能用就不登记。legacy 照收（否则现存的 session-* 全废），
  //   但在 note 里留一句，fishpal_thread list 时看得见。
  const shape = classifyThreadId(String(threadId));
  if (shape.kind === THREAD_ID_KIND.INVALID) {
    return { ok: false, error: `thread_id 形状不能用：${shape.reason}` };
  }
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
    // ★ 形状标签：formal 是规格要求的，legacy 是历史遗留（催着改，但不拦）
    shape: shape.kind,
  };
  writeJson(threadsPath(), db);
  return { ok: true, thread: db.threads[threadId] };
}

/** 查一个 thread 有没有效 */
export function lookupThread(threadId) {
  if (!threadId) return null;
  // ★ B5：形状不能用的直接当「不认识」—— 不让脏键进 JSON 查询
  const shape = classifyThreadId(String(threadId));
  if (shape.kind === THREAD_ID_KIND.INVALID) return null;
  const db = readJson(threadsPath(), { threads: {} });
  return db.threads?.[threadId] || null;
}

/**
 * 自动过期（B7，2026-12-04）。
 *
 * 规格：一条 thread 安静超过 24 小时 → ARCHIVED。之后带它的来信转 unroutable。
 *
 * ★ 为什么要自动过期，而不是只靠 fishpal_thread archive：
 *   手动挡等于永远不会发生。会话轮换本来就在每 20 轮换一次屋，
 *   老 thread 不清理就会一直占着「同 peer 唯一活跃 thread」那个判定位，
 *   把本该投房间的新来信拽进一间早就没人看的屋。
 *
 * ★ 只动 ACTIVE 的。ARCHIVED / DESTROYED 已经是终态，不重新计时、不覆盖。
 * ★ 判据用 `lastAt`（最后一次有往来），不是 `createdAt` —— 一个开了三天
 *   但一直在用的 thread 不该过期。
 *
 * @param {object} opts
 * @param {number} opts.maxIdleMs  静默多久算过期，默认 24 小时
 * @param {Date}   opts.now        注入当前时间（测试用）
 * @returns {{expired: string[], checked: number}}
 */
export function expireThreads({ maxIdleMs = 24 * 60 * 60 * 1000, now = new Date() } = {}) {
  const db = readJson(threadsPath(), { threads: {} });
  const all = db.threads || {};
  const expired = [];
  let checked = 0;
  for (const [tid, t] of Object.entries(all)) {
    if (!t || t.status !== THREAD_STATE.ACTIVE) continue;
    checked += 1;
    const last = Date.parse(t.lastAt || t.createdAt || '');
    // 时间读不出来的不判过期 —— 「空」不是「过期」，拿不准就不动
    if (!Number.isFinite(last)) continue;
    if (now.getTime() - last > maxIdleMs) {
      t.status = THREAD_STATE.ARCHIVED;
      t.archivedAt = now.toISOString();
      t.archiveReason = 'idle-timeout';
      expired.push(tid);
    }
  }
  if (expired.length) writeJson(threadsPath(), db);
  return { expired, checked };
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
 * ★ 2026-12-04（A3）：没带 `thread_id` 时不再直接进 bg。
 *   以前第一句就 `return { route: ROUTE.BG, reason: '没带 thread_id' }` ——
 *   于是一条「只是忘了带编号」的回信，全被当成新话题扔进 bg 会话，
 *   原会话里的人永远等不到那句回答。清单 A3 的原话：先反查，找不到才 bg。
 *
 *   反查分两阶段，都从外面注入（router 不 import delivery-map，免得两套路由打架）：
 *     ① `resolveReplyThread(replyTo)` → thread_id：最准，「你在回我那条」
 *     ② `listActiveThreads()` → thread 列表：**只在这个 peer 恰好只有一条活跃时**认。
 *        两条以上就返 bg —— 猜错 = 把 A 的话投进 B 的屋，比投 bg 更伤。
 *
 * @param {object} msg 已经验签通过的消息
 * @param {object} [opts]
 * @param {(replyTo: string) => (string|null)} [opts.resolveReplyThread] 阶段 ① 的注入点
 * @param {() => object[]} [opts.listActiveThreads] 阶段 ② 的注入点（不给则跳过）
 * @returns {{route: string, thread?: object, reason: string}}
 */
export function routeInbound(msg, opts = {}) {
  const tid = msg?.thread_id;
  const isAnswer = msg?.type === 'answer';

  // 没带 thread_id —— 先反查，反查不到才进 bg 会话
  if (!tid) {
    // ① reply_to 对到本机出站过的那条 → 它属于哪个 thread
    const replyTo = msg?.reply_to ?? msg?.replyTo ?? null;
    if (replyTo && typeof opts.resolveReplyThread === 'function') {
      try {
        const viaReply = opts.resolveReplyThread(replyTo);
        if (viaReply) {
          const t = lookupThread(viaReply);
          if (t && t.sessionId && t.status !== THREAD_STATE.ARCHIVED && t.status !== THREAD_STATE.DESTROYED) {
            return { route: ROUTE.THREAD, thread: t, reason: `没带 thread_id，按 reply_to 反查到 ${viaReply}` };
          }
        }
      } catch (e) { swallow('router.js:242', e); /* 反查失败 = 当作没查到，继续走后面的阶段，绝不因为反查挂了而卡住投递 */ }
    }

    // ② 同一个 peer 只有一条活跃 thread → 认它
    if (msg?.from && typeof opts.listActiveThreads === 'function') {
      try {
        const all = opts.listActiveThreads() || [];
        const mine = all.filter(
          (t) =>
            t &&
            String(t.peer ?? t.from ?? '') === String(msg.from) &&
            t.sessionId &&
            t.status !== THREAD_STATE.ARCHIVED &&
            t.status !== THREAD_STATE.DESTROYED
        );
        if (mine.length === 1) {
          return { route: ROUTE.THREAD, thread: mine[0], reason: '没带 thread_id，同 peer 只有一条活跃 thread' };
        }
        if (mine.length > 1) {
          // 分不清是哪个话题 —— 不猜，交给 bg（那里至少不会把 A 的话送到 B 面前）
          return { route: ROUTE.BG, reason: `没带 thread_id，同 peer 有 ${mine.length} 条活跃 thread，分不清` };
        }
      } catch (e) { swallow('router.js:266', e); /* 同上：兜底线索失败不该阻断投递 */ }
    }

    return { route: ROUTE.BG, reason: '没带 thread_id，反查也没找到' };
  }

  const t = lookupThread(tid);

  // thread_id 形状不能用 —— 这一条要排在「本机不认识」前面，
  // 否则日志里全是「不认识」，看不出真正原因是「这个键本身不该存在」。
  if (classifyThreadId(String(tid)).kind === THREAD_ID_KIND.INVALID) {
    return {
      route: ROUTE.UNROUTABLE,
      reason: `thread_id 形状不能用（${classifyThreadId(String(tid)).reason}）：${String(tid).slice(0, 40)}`,
    };
  }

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
