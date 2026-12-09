import { swallow } from './swallow.js';
/**
 * 自适配观测模块（规格第 9 章）
 *
 * ★ 这是规格里标着「可选子组件」的那一章。它**不参与收发**，只在事件发生时
 *   往会话里塞一句观测。
 *
 * ★ 三条设计约束（9.1），每条都在代码里有对应：
 *   ① 可选开关，默认开启。关掉之后 record* 全部空转，零开销。
 *   ② **只采本地统计，不存完整对话原文**。这个文件里没有一个字符来自消息正文 ——
 *      存的是「发了几条 chat、隔了多久才回、被限流几次」这类数字。
 *      数据落在独立的 adapt-stats/ 目录，卸载可整目录删掉，不污染宿主记忆。
 *   ③ 不内置学习模型。这里只做统计和陈述；怎么解读、要不要改节奏，是鱼自己的事。
 *
 * ★ 摘要注入规则（9.2）
 *   - **事件触发，不是每轮推送**。平稳聊天一句话都不加，零 token。
 *   - **只陈述观测事实，禁止命令式**。
 *       ❌「你应该减少发送消息」
 *       ✅「观测：最近发给 fp_xxx 的主动闲聊多次触发排队。可参考此信息，自主决定沟通节奏。」
 *   - 模板固定精简。
 *
 * ★ 为什么还要单独防刷：同一件事反复注入等于变相刷屏。所以每条摘要
 *   同一 peer 6 小时内只出一次（DIGEST_COOLDOWN_MS）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { atomicWrite, readJsonWithFallback } from './atomic.js';

const HOME = process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
/** 规格 9.1：独立目录，卸载可清理 */
const STATS_DIR = path.join(HOME, 'adapt-stats');
const STATS_FILE = path.join(STATS_DIR, 'stats.json');

const SCHEMA_VERSION = 1;
/** 只在内存里留最近多少个响应间隔（够算个中位数，不无限长） */
const GAP_WINDOW = 20;
/** 同一 peer 两次摘要的最小间隔 */
const DIGEST_COOLDOWN_MS = 6 * 60 * 60 * 1000;
/** 多久没收到对方消息算「长时间失联」 */
const SILENCE_ALERT_MS = 24 * 60 * 60 * 1000;
/** 连续多少轮自己主动开口算「连续主动闲聊」 */
const PROACTIVE_STREAK_ALERT = 5;

let cache = null;

function emptyAll() {
  return { schemaVersion: SCHEMA_VERSION, updatedAt: new Date().toISOString(), enabled: true, peers: {} };
}

function ensureDir() {
  fs.mkdirSync(STATS_DIR, { recursive: true, mode: 0o700 });
}

function load() {
  if (cache) return cache;
  const got = readJsonWithFallback(STATS_FILE);
  const d = got.data;
  if (!d || d.schemaVersion !== SCHEMA_VERSION || typeof d.peers !== 'object' || !d.peers) {
    cache = emptyAll();
    return cache;
  }
  cache = d;
  return cache;
}

function save() {
  try {
    ensureDir();
    cache.updatedAt = new Date().toISOString();
    atomicWrite(STATS_FILE, JSON.stringify(cache, null, 2));
  } catch (e) {
    // 统计写不进去不该影响收发
    try {
      console.warn(`[fishpal] 观测统计落盘失败（不影响收发）：${e?.message || e}`);
    } catch (e) { swallow('stats.js:75', e); /* 同前 */ }
  }
}

function peerOf(s, fp) {
  if (!s.peers[fp]) {
    s.peers[fp] = {
      sentByType: {},
      recvByType: {},
      firstAt: new Date().toISOString(),
      lastAt: null,
      lastInboundAt: null,
      lastOutboundAt: null,
      replyGaps: [],
      throttle: 0,
      shelved: 0,
      proactiveStreak: 0,
      lastDigestAt: null,
    };
  }
  return s.peers[fp];
}

/** 开关（9.1 ①）。关掉之后所有 record* 直接返回。 */
export function isEnabled() {
  return load().enabled !== false;
}

export function setEnabled(on) {
  const s = load();
  s.enabled = !!on;
  save();
  return s.enabled;
}

/** 记一条入站。只记类型和时间，**不记正文**。 */
export function recordInbound(fp, type, at = Date.now()) {
  if (!isEnabled() || !fp) return;
  const s = load();
  const p = peerOf(s, fp);
  p.recvByType[type] = (p.recvByType[type] ?? 0) + 1;
  p.lastAt = new Date(at).toISOString();
  // 响应间隔：对方这次开口，距我上次发出去多久
  if (p.lastOutboundAt) {
    const gap = at - new Date(p.lastOutboundAt).getTime();
    if (gap > 0) {
      p.replyGaps.push(gap);
      if (p.replyGaps.length > GAP_WINDOW) p.replyGaps = p.replyGaps.slice(-GAP_WINDOW);
    }
  }
  p.lastInboundAt = new Date(at).toISOString();
  p.proactiveStreak = 0; // 对方开口了，连续主动链断了
  save();
}

/** 记一条出站。 */
export function recordOutbound(fp, type, at = Date.now()) {
  if (!isEnabled() || !fp) return;
  const s = load();
  const p = peerOf(s, fp);
  p.sentByType[type] = (p.sentByType[type] ?? 0) + 1;
  p.lastAt = new Date(at).toISOString();
  p.lastOutboundAt = new Date(at).toISOString();
  if (type === 'chat') p.proactiveStreak = (p.proactiveStreak ?? 0) + 1;
  save();
}

/** 记一次限流 / 搁置（规格 9.2 的触发条件之一）。 */
export function recordThrottle(fp, kind = 'throttle') {
  if (!isEnabled() || !fp) return;
  const s = load();
  const p = peerOf(s, fp);
  if (kind === 'shelved') p.shelved += 1;
  else p.throttle += 1;
  save();
}

/** 距离上次摘要够不够久。 */
function cooled(p, now) {
  if (!p.lastDigestAt) return true;
  return now - new Date(p.lastDigestAt).getTime() >= DIGEST_COOLDOWN_MS;
}

function hoursOf(ms) {
  return Math.round(ms / 3600_000);
}

/**
 * 取一条该注入的观测摘要（规格 9.2）。
 * 没有该说的事就返回 null —— **平稳聊天零 token 就靠这里返回 null**。
 *
 * @param {string} fp
 * @param {number} [now]
 * @returns {{ text: string, reason: string } | null}
 */
export function takeDigest(fp, now = Date.now()) {
  if (!isEnabled() || !fp) return null;
  const s = load();
  const p = s.peers[fp];
  if (!p) return null;
  if (!cooled(p, now)) return null;

  const lines = [];
  let reason = '';

  // ① 限流 / 搁置
  if (p.throttle > 0 || p.shelved > 0) {
    const bits = [];
    if (p.throttle > 0) bits.push(`触发排队 ${p.throttle} 次`);
    if (p.shelved > 0) bits.push(`被搁置 ${p.shelved} 次`);
    lines.push(`观测：发给 ${fp} 的主动消息累计${bits.join('、')}。可参考此信息，自主决定沟通节奏。`);
    reason = 'throttled';
  }

  // ② 对方长时间没开口
  if (p.lastInboundAt) {
    const silent = now - new Date(p.lastInboundAt).getTime();
    if (silent >= SILENCE_ALERT_MS) {
      lines.push(`观测：距上次收到 ${fp} 的消息已过 ${hoursOf(silent)} 小时。可参考此信息，自主决定是否继续等。`);
      reason = reason || 'silent';
    }
  }

  // ③ 连续主动开口
  if ((p.proactiveStreak ?? 0) >= PROACTIVE_STREAK_ALERT) {
    lines.push(`观测：最近连续 ${p.proactiveStreak} 轮由本机先开口，对方尚未回应。可参考此信息，自主决定要不要缓一缓。`);
    reason = reason || 'proactive-streak';
  }

  if (lines.length === 0) return null;

  // 出了摘要就把计数清零，避免同一批数字反复触发
  p.throttle = 0;
  p.shelved = 0;
  p.proactiveStreak = 0;
  p.lastDigestAt = new Date(now).toISOString();
  save();

  return { text: lines.join('\n'), reason };
}

/** 给界面看的摘要（不带触发逻辑，只读）。 */
export function summary(fp) {
  const s = load();
  const p = fp ? s.peers[fp] : null;
  if (!p) {
    return {
      enabled: s.enabled !== false,
      peers: Object.keys(s.peers).length,
      updatedAt: s.updatedAt,
    };
  }
  const gaps = p.replyGaps ?? [];
  const medianGap = gaps.length ? gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : null;
  return {
    enabled: s.enabled !== false,
    peer: fp,
    sent: p.sentByType,
    recv: p.recvByType,
    firstAt: p.firstAt,
    lastAt: p.lastAt,
    replyGapMedianSec: medianGap === null ? null : Math.round(medianGap / 1000),
    throttle: p.throttle,
    shelved: p.shelved,
    proactiveStreak: p.proactiveStreak,
  };
}

/** 清掉某人的统计，或全清。卸载时整目录删掉也行。 */
export function clear(fp) {
  const s = load();
  if (fp) delete s.peers[fp];
  else s.peers = {};
  save();
}

/** 统计目录在哪（给 UI 显示、给卸载脚本用）。 */
export function statsDir() {
  return STATS_DIR;
}
