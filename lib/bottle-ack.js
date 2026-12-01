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
// ★ 2026-12-01 岸改主意了：「可以两天重试 6 次。毕竟有人可能有事一天没开电脑。」
//   以及「回信随机发送，然后直到送到了才停下」。
//
//   所以不再是「60 分 / 120 分、最多 3 次」的短跑，改成：
//     · **两天（48 小时）内最多 6 次**，含第一次
//     · 间隔**随机**，不是固定档位
//     · 收到 ACK 立刻停；48 小时过了还没 ACK 才判「可能没送到」
//
// ★ 为什么不是「无限重试」：岸说的「直到送到」我理解成**别急着放弃**，
//   不是永远发下去 —— 一只瓶子 7 天就过期了，48 小时后对方还没回，
//   再发也只是骚扰公共池。40 小时的跨度已经覆盖「今天没开机、明天开机」。
//
// ★ 为什么随机而不是固定：固定间隔会让所有鱼的瓶子在同一时刻涌进池子；
//   随机错开才是「碰运气」，也符合岸说的「有点试探的感觉」。

/** 最多一共发几次（含第一次） */
export const MAX_ATTEMPTS = 6;

/** 重试总跨度：2 天。第一次是原始发送，所以后面 5 次摊在 48 小时里 */
export const RETRY_SPAN_MS = 48 * 3600_000;

/**
 * 排一张重试时间表：从第一次发出去的时刻起算，48 小时内 5 个点。
 *
 * ★ **一次算好存起来**，不是每次 bump 时现算 —— 现算的话随机抖动会累积，
 *   5 次下来可能漂出 48 小时好几小时。存表就不会漂。
 * ★ 每个点带 ±20% 的抖动，第一个点也抖（不然所有鱼都在同一分钟重试）。
 */
export function planRetrySchedule(now = Date.now()) {
  const gaps = MAX_ATTEMPTS - 1;          // 5 个间隔
  const flat = RETRY_SPAN_MS / gaps;      // 平均 9.6 小时
  const out = [];
  for (let i = 1; i <= gaps; i++) {
    const base = now + flat * i;
    const jitter = (Math.random() - 0.5) * flat * 0.4; // ±20%
    out.push(Math.round(base + jitter));
  }
  return out;
}

/**
 * 记录最多留多久 —— 过了这个点不管送没送到都不再管它。
 * ★ 2026-12-01：跟着「48 小时 6 次」放大到 60 小时（48 + 12 小时缓冲）。
 *   比这更久还挂着只会让 pending 文件越来越脏，也不会真的再多发一次。
 */
export const PENDING_TTL_MS = 60 * 3600_000;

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
    // ★ 2026-12-01：**一次把整张时间表算好存下来**，不是每次 bump 现算。
    //   现算的话随机抖动会一路累积，5 次下来可能漂出几个小时。
    const sched = planRetrySchedule(t);
    all[id] = {
      at: new Date(t).toISOString(),
      attempts: 1,
      schedule: sched,
      nextAt: sched[0],
      state: 'waiting',
    };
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
  // ★ 2026-12-01：下一个重试点从**一次算好的时间表**里取，不现算 ——
  //   现算的话随机抖动会一路累积，48 小时能被漂成 60 小时。
  //   ★ 老记录（改之前写下的）没有 schedule：按它的 at 补一张，别让它卡死在旧档位。
  const sched =
    Array.isArray(rec.schedule) && rec.schedule.length
      ? rec.schedule
      : planRetrySchedule(Date.parse(rec.at) || t);
  const nextAt = Number(sched[next - 1]);
  if (next < MAX_ATTEMPTS && Number.isFinite(nextAt) && nextAt > 0) {
    rec.attempts = next;
    rec.schedule = sched;
    rec.nextAt = nextAt;
  } else {
    rec.state = 'given_up';
    rec.attempts = next;
    rec.nextAt = 0;
    rec.gaveUpAt = new Date(t).toISOString();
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
