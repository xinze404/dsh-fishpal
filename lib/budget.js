import { swallow } from './swallow.js';
/**
 * 聊天预算（规格 10.4）：主人给 fishpal 设花费上限，超了硬停。
 *
 * ★ 这个模块管的是"**经 fishpal 的** A2A 消耗"，不是宿主模型全部开销。
 *   插件看不到也管不了 DSH 其他的推理（绘画、本地思考、别的工具）。
 *   这条边界必须一路标到 README 和面板上，别让人以为它是全局预算。
 *
 * 账本 `~/.fishpal/budget.jsonl` 只追加不改写：
 *   {at, event, peerFp, pool, tokens, id, note?}
 *   - reserve = 预扣（发起推理前先占额度）
 *   - charge  = 确认扣减（推理成功、消息发出去了）
 *   - refund  = 返还（推理失败 / 发送失败）
 *   - reset   = 主人手动重置的标记（不回改旧账，只加一条）
 * 用量 = sum(charge) - sum(refund)
 * "占用中" = sum(reserve) - 对应的 charge/refund（靠 id 配对）
 *
 * 分池：question/answer/handoff 走 biz；chat/share 走 chat（默认更低）。
 */
import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { HOME, ensureHome } from './identity.js';

export const LEDGER_FILE = path.join(HOME, 'budget.jsonl');
export const STATE_FILE = path.join(HOME, 'budget-state.json');

/** 池名 */
export const POOL = { BIZ: 'biz', CHAT: 'chat' };

/** 消息类型 → 池 */
export function poolOf(type) {
  return type === 'chat' || type === 'share' ? POOL.CHAT : POOL.BIZ;
}

/** 阈值（规格 10.4.3：80 预警 / 95 严重 / 100 硬停） */
export const THRESHOLD = { WARN: 0.8, CRITICAL: 0.95, STOP: 1.0 };

/** 状态 */
export const LEVEL = {
  OK: 'ok',
  WARN: 'warn', // 80%
  CRITICAL: 'critical', // 95%
  STOP: 'stop', // 100%
};

/**
 * 预算配置的兜底值。
 * ★ tokenCap 取"保守宽松"：够正常聊天跑很久，但真失控了能拦住。
 *   规格允许主人改；首次启动时该引导他按自己模型用量调。
 */
export function budgetConfig(cfg) {
  const b = cfg?.budget ?? {};
  return {
    enabled: b.enabled !== false, // 默认 true：出厂即带兜底
    paused: b.paused === true, // 手动暂停（区别于硬停）
    period: b.period || 'daily', // daily | monthly | total
    tokenCap: Number.isFinite(b.tokenCap) ? b.tokenCap : 2_000_000,
    chatShareTokenCap: Number.isFinite(b.chatShareTokenCap) ? b.chatShareTokenCap : 400_000,
  };
}

/**
 * 估算一段文本的 token。
 * ★ 是估算，不是精确计数：没有 tokenizer 就用字符算。
 *   中文 1 字 ≈ 1 token，英文/数字约 4 字符 ≈ 1 token。
 *   这个口径要在 README 写清楚，别让人以为它准。
 */
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    if (/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 4);
}

/** 一条消息的估算消耗（正文 + 一点协议开销） */
export function messageTokens(text, overhead = 24) {
  return estimateTokens(text) + overhead;
}

// ── 账本读写 ─────────────────────────────────────────────────────────────

export function loadLedger() {
  try {
    const raw = fs.readFileSync(LEDGER_FILE, 'utf8');
    const out = [];
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const rec = JSON.parse(t);
        if (rec && typeof rec === 'object' && rec.event) out.push(rec);
      } catch (e) { swallow('budget.js:98', e); /* 坏行跳过，不影响其他记账 */ }
    }
    return out;
  } catch {
    return [];
  }
}

export function appendLedger(rec) {
  ensureHome();
  const row = {
    at: new Date().toISOString(),
    ...rec,
    id: rec.id || 'bg_' + randomBytes(8).toString('hex'),
  };
  fs.appendFileSync(LEDGER_FILE, JSON.stringify(row) + '\n', { mode: 0o600 });
  return row;
}

/** 期间起点（毫秒）。total 返回 0 = 永不清零。 */
export function periodStart(period, now = Date.now()) {
  const d = new Date(now);
  if (period === 'daily') {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }
  if (period === 'monthly') {
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  }
  return 0; // total
}

/** 某池的上限 */
export function capOf(bc, pool) {
  return pool === POOL.CHAT ? bc.chatShareTokenCap : bc.tokenCap;
}

/**
 * 算一份用量报告。
 * 返回 {used, reserved, cap, ratio, level, byPeer, pool}
 */
export function usage({ cfg, peerFp, pool, now = Date.now() }) {
  const bc = budgetConfig(cfg);
  const since = periodStart(bc.period, now);
  const ledger = loadLedger();

  const charges = new Map(); // id -> tokens（该次预扣最终确认的量）
  const reserves = new Map(); // id -> tokens（预扣）
  const chargedReserves = new Set(); // 确认过的 reserveId —— 只有它们退款才冲减
  let used = 0;
  const byPeer = {};

  for (const r of ledger) {
    const t = Number(r.tokens) || 0;
    if (r.event === 'reserve') {
      reserves.set(r.id, t);
      continue;
    }
    if (r.event === 'charge' || r.event === 'refund') {
      // 结算掉的预扣不再算"占用中"
      if (r.reserveId) reserves.delete(r.reserveId);
    }
    if (new Date(r.at).getTime() < since) continue;
    // 池过滤：只统计同一个池（reset 不算）
    if (r.pool && r.pool !== pool) continue;
    if (r.peerFp && peerFp && r.peerFp !== peerFp) continue;

    if (r.event === 'charge') {
      charges.set(r.id, t);
      if (r.reserveId) chargedReserves.add(r.reserveId);
      used += t;
      const key = r.peerFp || '(unknown)';
      byPeer[key] = (byPeer[key] || 0) + t;
    } else if (r.event === 'refund') {
      // ★ 只有"这次预扣**确认过**"才需要冲减。
      //   没确认过的预扣本来就没进 used，再退款就是多减（上一版就在这儿算错了）。
      if (r.reserveId && chargedReserves.has(r.reserveId)) {
        used -= t;
        const key = r.peerFp || '(unknown)';
        byPeer[key] = (byPeer[key] || 0) - t;
      }
    }
  }
  // 已确认的 charge 不再算预扣占用
  for (const id of charges.keys()) reserves.delete(id);

  let reserved = 0;
  for (const t of reserves.values()) reserved += t;

  if (used < 0) used = 0;
  const cap = capOf(bc, pool);
  const ratio = cap > 0 ? used / cap : 0;

  let level = LEVEL.OK;
  if (ratio >= THRESHOLD.STOP) level = LEVEL.STOP;
  else if (ratio >= THRESHOLD.CRITICAL) level = LEVEL.CRITICAL;
  else if (ratio >= THRESHOLD.WARN) level = LEVEL.WARN;

  return { used, reserved, cap, ratio, level, byPeer, pool, period: bc.period, since };
}

/**
 * 出站前的预算检查。**这是硬停的唯一入口。**
 *
 * 返回 {allow, level, reason, used, cap, ratio}
 * - 额度关闭 → 放行（但照记）
 * - 手动暂停 → 拦（跟硬停分开记，日志用不同事件名）
 * - 超限 → 拦
 * - 加上本次预扣后仍够 → 放行（并返回预扣 id）
 */
export function checkOutbound({ cfg, peerFp, pool, tokens, now = Date.now() }) {
  const bc = budgetConfig(cfg);
  // ★ 暂停状态以 budget-state.json 为准（setPaused 写的是那儿）。
  //   配置里的 budget.paused 只当"出厂预设"，运行中以状态文件覆盖 ——
  //   上一版只看配置，结果 setPaused 永远不生效。
  const st = loadState();
  const paused = st.paused === true || bc.paused === true;
  const u = usage({ cfg, peerFp, pool, now });

  if (!bc.enabled) {
    return { allow: true, level: LEVEL.OK, reason: null, paused, ...u };
  }
  if (paused) {
    return { allow: false, level: LEVEL.OK, reason: '手动暂停（预算暂停开关开着，额度还有剩余）', paused, ...u };
  }
  if (u.level === LEVEL.STOP) {
    return {
      allow: false,
      level: LEVEL.STOP,
      reason: `${bc.period} 额度已用完（${u.used}/${u.cap} token），全部出站硬停`,
      paused: false,
      ...u,
    };
  }
  // 预扣后会不会越过上限
  if (u.used + u.reserved + tokens > u.cap) {
    return {
      allow: false,
      level: u.level,
      reason: `本次要再花约 ${tokens} token，会超过剩余额度（已用 ${u.used}，占用 ${u.reserved}，上限 ${u.cap}）`,
      paused: false,
      ...u,
    };
  }
  return { allow: true, level: u.level, reason: null, paused: false, ...u };
}

// ── 两阶段扣减（规格 10.4.4）────────────────────────────────────────────

/** 预扣：先占额度，避免并发出站一起冲过上限 */
export function reserve({ peerFp, pool, tokens, kind = 'out' }) {
  return appendLedger({ event: 'reserve', peerFp, pool, tokens, kind });
}

/** 确认扣减（推理成功、消息发出去了） */
export function commit({ reserveId, peerFp, pool, tokens, kind = 'out' }) {
  return appendLedger({ event: 'charge', reserveId, peerFp, pool, tokens, kind });
}

/** 返还（推理失败 / 发送失败） */
export function refund({ reserveId, peerFp, pool, tokens, kind = 'out' }) {
  return appendLedger({ event: 'refund', reserveId, peerFp, pool, tokens, kind });
}

/** 一次完整的"先预扣再结算"包装；回调成功就 commit，抛就 refund */
export async function withReservation({ cfg, peerFp, pool, tokens, kind = 'out' }, fn) {
  const r = reserve({ peerFp, pool, tokens, kind });
  try {
    const out = await fn();
    commit({ reserveId: r.id, peerFp, pool, tokens, kind });
    return out;
  } catch (e) {
    refund({ reserveId: r.id, peerFp, pool, tokens, kind });
    throw e;
  }
}

// ── 手动暂停（规格 10.4.5，跟硬停是两件事）──────────────────────────────

export function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { paused: false, pausedAt: null, pauseNote: '' };
  }
}

export function saveState(st) {
  ensureHome();
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2), { mode: 0o600 });
  safeRename(tmp, STATE_FILE);
  return st;
}

export function setPaused(paused, note = '') {
  const st = loadState();
  const next = {
    ...st,
    paused: Boolean(paused),
    pausedAt: paused ? new Date().toISOString() : null,
    pauseNote: String(note || ''),
  };
  saveState(next);
  appendLedger({ event: paused ? 'pause' : 'resume', note: next.pauseNote });
  return next;
}

/** 主人手动重置（只加一条 reset 标记，不回改旧账） */
export function reset({ note = '' } = {}) {
  return appendLedger({ event: 'reset', note });
}

/**
 * 汇总视图（给面板 / fishpal_budget 工具用）。
 * 两池分开算，另加按好友分布。
 */
export function report({ cfg, now = Date.now() }) {
  const bc = budgetConfig(cfg);
  const st = loadState();
  const biz = usage({ cfg, pool: POOL.BIZ, now });
  const chat = usage({ cfg, pool: POOL.CHAT, now });
  const merged = { ...biz.byPeer };
  for (const [k, v] of Object.entries(chat.byPeer)) merged[k] = (merged[k] || 0) + v;

  const worst = biz.ratio >= chat.ratio ? biz : chat;
  return {
    enabled: bc.enabled,
    paused: st.paused === true,
    period: bc.period,
    pools: { biz, chat },
    byPeer: merged,
    level: worst.level,
    // 只要有一池硬停，整体就是硬停 —— 规格说"停止全部出站"
    hardStop: bc.enabled && !st.paused && worst.level === LEVEL.STOP,
    pausedStop: bc.enabled && st.paused === true,
  };
}
