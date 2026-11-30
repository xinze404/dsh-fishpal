/**
 * 回信「送没送到」的待确认记录
 *
 * ★ 2026-11-29 岸要的样子：
 *   「不用每时每刻，就是隔一段时间再发一次，看一下有没有收到，有点试探的感觉就行。」
 *
 * 所以这里不是高频重试，是**几个拉开的档位**：
 *   第 1 次（刚发）→ 30 秒 → 第 2 次 → 2 分钟 → 第 3 次 → 5 分钟 → 第 4 次 → 放弃。
 * 跨度约七分半，最多碰四次池子。再没回音就标「可能没送到」——不再骚扰。
 *
 * ★ 为什么不学 p2p 那套 5/10/20/40/80 秒：
 *   那是点对点、一次一条；这里是公共池广播，每多一遍所有人都多收一份。
 *   密着重发是拿别人的带宽换自己的心安。
 *
 * 存储：<dataDir>/bottle-reply-pending.json
 *   { [bottleId]: { at, attempts, nextAt, state: 'waiting'|'given_up' } }
 */
import path from 'node:path';
import { atomicWrite, readJsonWithFallback } from './atomic.js';

const FILE = (dataDir) => path.join(dataDir, 'bottle-reply-pending.json');

/**
 * 每次重发前等多久。索引 = 已经发过几次之后再等这么久。
 *
 * ★ 2026-11-30 按《后续开发手册 v1.0》§5.3 改：
 *     "60 分钟后第一次重试，再失败 120 分钟后第二次重试；
 *      自动重试共 2 次（含原始发送最多 3 次尝试）"
 *
 *   之前（2026-11-29 那版）是 30 秒 / 2 分 / 5 分 —— 那是即时聊天的节奏，
 *   跟漂流瓶"慢社交"的定位不符。漂流瓶不是在线等回话，
 *   发出去一天没人回才是常态；三分钟就重发等于在催。
 */
export const RETRY_AFTER_MS = [60 * 60_000, 120 * 60_000];

/** 最多一共发几次（含第一次）：1 次原始 + 2 次自动重试 = 3 */
export const MAX_ATTEMPTS = RETRY_AFTER_MS.length + 1;

/**
 * 记录最多留多久 —— 过了这个点不管送没送到都不再管它。
 * ★ 跟着重发节奏放大：最后一步要等 120 分钟，再加上缓冲。
 *   原来是 2 小时，不够用了。
 */
export const PENDING_TTL_MS = 8 * 3600_000;

/** ★ readJsonWithFallback 返回 { data, source }，必须取 .data —— 这坑今天踩过一次 */
function load(dataDir) {
  const got = readJsonWithFallback(FILE(dataDir));
  const data = got?.data;
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

function save(dataDir, obj) {
  atomicWrite(FILE(dataDir), JSON.stringify(obj, null, 2));
}

/** 回信刚发出去：记一笔，等 30 秒看有没有 ACK */
export function addPending(dataDir, bottleId, { now = Date.now() } = {}) {
  const id = String(bottleId || '');
  if (!id) return { ok: false, error: '没有 bottleId' };
  const all = load(dataDir);
  const t = Number(now) || Date.now();
  // ★ 已经有记录就不覆盖：重发时不能把 attempts 清零，否则会无限重发
  if (!all[id]) {
    all[id] = { at: new Date(t).toISOString(), attempts: 1, nextAt: t + RETRY_AFTER_MS[0], state: 'waiting' };
    save(dataDir, all);
  }
  return { ok: true };
}

/** 收到 ACK —— 从待确认里划掉，**并留一笔历史** */
export function markAcked(dataDir, bottleId) {
  const id = String(bottleId || '');
  if (!id) return { ok: false };
  const all = load(dataDir);
  if (!all[id]) return { ok: true, already: false };
  delete all[id];
  save(dataDir, all);
  // ★ 2026-11-30（岸：「已送达 / 可能没送到」两个状态要做出来）：
  //   以前 ACK 一到就删干净，界面因此永远只有一个「等确认」。
  //   但删掉的是**记录**，不是**事实** —— 这只信确实送到了。
  //   所以划掉 pending 之后要留一笔，界面才说得出「送到了」。
  //   ★ 措辞有边界：这只是「收到了 ACK 回执」，不等于「人读了」。
  recordHistory(dataDir, { bottleId: id, state: 'acked' });
  return { ok: true, already: true };
}

/** 这只回信还在等确认吗（给界面用） */
export function isPending(dataDir, bottleId) {
  return Boolean(load(dataDir)[String(bottleId || '')]);
}

/** 全部待确认的（给界面/诊断用） */
export function listPending(dataDir) {
  return load(dataDir);
}

// ── 已结案的历史（ACK 到了 / 放弃了）──────────────────────────────────
// ★ 界面要能分出三样：等确认 / 已送达 / 可能没送到。
//   前两样靠 pending + history 拼，第三样是「放弃了」那条历史。

const HISTORY_FILE = (dataDir) => path.join(dataDir, 'bottle-ack-history.json');

/** 历史最多留多久 —— 一周外的没人再关心 */
export const HISTORY_TTL_MS = 7 * 24 * 3600_000;

/** 历史最多留几条 —— 防止无限长 */
export const MAX_HISTORY = 200;

function loadHistory(dataDir) {
  const got = readJsonWithFallback(HISTORY_FILE(dataDir));
  const arr = got?.data;
  return Array.isArray(arr) ? arr : [];
}

function saveHistory(dataDir, arr) {
  atomicWrite(HISTORY_FILE(dataDir), JSON.stringify(arr, null, 2));
}

/**
 * 记一笔结案。state：
 *   'acked'    —— 收到 ACK 回执（≠ 人读过）
 *   'given_up' —— 重试用完还没回音，标「可能没送到」
 *   'expired'  —— 等太久自己过期了，同样归进「可能没送到」
 */
export function recordHistory(dataDir, { bottleId, state, now = Date.now() }) {
  const id = String(bottleId || '');
  if (!id) return { ok: false };
  const t = Number(now) || Date.now();
  const arr = loadHistory(dataDir);
  // 同一个 id 只留一条最新的
  const next = arr.filter((r) => r && r.bottleId !== id);
  next.push({ bottleId: id, state: String(state || 'acked'), at: new Date(t).toISOString(), atMs: t });
  // ★ 超上限从头砍（最老的先走）—— 新记录一定留着
  const trimmed = next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
  saveHistory(dataDir, trimmed);
  return { ok: true, kept: trimmed.length };
}

/** 全部已结案的（新→旧） */
export function listHistory(dataDir) {
  return loadHistory(dataDir)
    .filter((r) => r && r.bottleId)
    .sort((a, b) => (Number(b.atMs) || 0) - (Number(a.atMs) || 0));
}

/** 清过期的历史（启动时顺手） */
export function purgeHistory(dataDir, ttlMs = HISTORY_TTL_MS, now = Date.now()) {
  const arr = loadHistory(dataDir);
  if (!arr.length) return { removed: 0, kept: 0 };
  const cutoff = Number(now) - Math.max(0, Number(ttlMs) || 0);
  const kept = arr.filter((r) => {
    const t = Number(r?.atMs) || Date.parse(r?.at || '');
    return Number.isFinite(t) && t >= cutoff;
  });
  if (kept.length !== arr.length) saveHistory(dataDir, kept);
  return { removed: arr.length - kept.length, kept: kept.length };
}

/**
 * 找出「到点了该再试一次」的那些。
 * @returns {string[]} bottleId 列表
 */
export function listDue(dataDir, now = Date.now()) {
  const all = load(dataDir);
  const t = Number(now) || Date.now();
  const due = [];
  for (const [id, rec] of Object.entries(all)) {
    if (!rec || rec.state !== 'waiting') continue;
    if (Number(rec.nextAt) <= t) due.push(id);
  }
  return due;
}

/**
 * 重发之后推进档位。
 * ★ attempts 已经到头 = 标记放弃，不再出现在 listDue 里。
 */
export function bumpAttempt(dataDir, bottleId, { now = Date.now() } = {}) {
  const id = String(bottleId || '');
  const all = load(dataDir);
  const rec = all[id];
  if (!rec) return { ok: false };
  const t = Number(now) || Date.now();
  const next = Number(rec.attempts || 0) + 1;
  if (next >= MAX_ATTEMPTS) {
    rec.state = 'given_up';
    rec.attempts = next;
    rec.nextAt = 0;
    rec.gaveUpAt = new Date(t).toISOString();
  } else {
    rec.attempts = next;
    rec.nextAt = t + RETRY_AFTER_MS[Math.min(next - 1, RETRY_AFTER_MS.length - 1)];
  }
  save(dataDir, all);
  return { ok: true, attempts: rec.attempts, state: rec.state };
}

/** 清过期记录（启动 + 每次扫描时顺手） */
export function purgePending(dataDir, ttlMs = PENDING_TTL_MS, now = Date.now()) {
  const all = load(dataDir);
  const ids = Object.keys(all);
  if (!ids.length) return { removed: 0, kept: 0 };
  const cutoff = Number(now) - Math.max(0, Number(ttlMs) || 0);
  let removed = 0;
  for (const id of ids) {
    const t = Date.parse(all[id]?.at || '');
    // 时间戳坏掉的也当过期 —— 留着只会是垃圾
    if (!Number.isFinite(t) || t < cutoff) {
      // ★ 清掉之前先记一笔：这只到底是「放弃了」还是「等太久过期了」，
      //   界面要能说成「可能没送到」，而不是凭空消失。
      const st = all[id]?.state === 'given_up' ? 'given_up' : 'expired';
      recordHistory(dataDir, { bottleId: id, state: st, now });
      delete all[id];
      removed++;
    }
  }
  if (removed) save(dataDir, all);
  return { removed, kept: ids.length - removed };
}
