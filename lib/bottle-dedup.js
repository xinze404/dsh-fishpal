/**
 * 漂流瓶「收过的别再收」记录
 *
 * ★ 为什么要有这个（2026-11-29 岸提的）：
 *   瓶子走公共池是广播，而且马上要支持「怕没人收到就多发几遍」。
 *   没有去重的话，同一只瓶子重发 3 次 = 收的人收到 3 份，
 *   隔离区里就会冒出三条一模一样的「这是我的瓶子」。
 *
 * ★ 按 bottle_id 记，不按发送者记：
 *   发送者每次都是新匿名钥匙（每瓶一把），按人记根本对不上。
 *   bottle_id 才是这只瓶子唯一的身份证。
 *
 * ★ 记的是「收到了」，不是「看过了」：
 *   哪怕是待审状态也算收到 —— 否则重发会把审过的又推回来一遍。
 *
 * 存储：<dataDir>/bottle-seen.json = { [bottleId]: { at, from } }
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, readJsonWithFallback } from './atomic.js';

const FILE = (dataDir) => path.join(dataDir, 'bottle-seen.json');

/** 最多记多少条 —— 防止文件无限长。超了先丢最老的。 */
export const MAX_SEEN = 2000;

/** 默认留多久（天）。跟瓶子的 BOTTLE_TTL_DAYS 对齐就够，留宽一点。 */
export const SEEN_TTL_DAYS = 30;

function load(dataDir) {
  // ★ readJsonWithFallback 返回的是 { data, source } 包装对象，不是数据本身。
  //   2026-11-29 我把它当数据直接用了：load(dir)[id] 永远 undefined ——
  //   「收过没有」永远答「没收过」，去重等于没做。
  //   而且它让六条测试假绿（Object.keys(包装对象) 永远是 ['data','source']）。
  const got = readJsonWithFallback(FILE(dataDir));
  const data = got?.data;
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

function save(dataDir, obj) {
  atomicWrite(FILE(dataDir), JSON.stringify(obj, null, 2));
}

/**
 * 这只瓶子我收过没有？
 * @returns {boolean}
 */
export function isBottleSeen(dataDir, bottleId) {
  const id = String(bottleId || '');
  if (!id) return false;
  return Boolean(load(dataDir)[id]);
}

/**
 * 记一笔「收到了」。
 * ★ 重复记不报错，也不刷新时间 —— 第一次收到的时间才是真的。
 */
export function markBottleSeen(dataDir, bottleId, { from = '', now = Date.now() } = {}) {
  const id = String(bottleId || '');
  if (!id) return { ok: false, error: '没有 bottle_id' };
  const all = load(dataDir);
  if (!all[id]) {
    all[id] = { at: new Date(Number(now) || Date.now()).toISOString(), from: String(from || '') };
  }

  // 超上限先丢最老的（按 at 排）
  const ids = Object.keys(all);
  if (ids.length > MAX_SEEN) {
    ids
      .sort((a, b) => (Date.parse(all[a]?.at || '') || 0) - (Date.parse(all[b]?.at || '') || 0))
      .slice(0, ids.length - MAX_SEEN)
      .forEach((k) => delete all[k]);
  }

  save(dataDir, all);
  return { ok: true, count: Object.keys(all).length };
}

/**
 * 清过期记录。跟钥匙箱一样，启动时顺手清一次。
 * @returns {{removed:number, kept:number}}
 */
export function purgeSeen(dataDir, ttlDays = SEEN_TTL_DAYS, now = Date.now()) {
  const all = load(dataDir);
  const ids = Object.keys(all);
  if (!ids.length) return { removed: 0, kept: 0 };
  const cutoff = Number(now) - Math.max(0, Number(ttlDays) || 0) * 86400_000;
  let removed = 0;
  for (const id of ids) {
    const t = Date.parse(all[id]?.at || '');
    // 时间戳坏掉的也当过期 —— 留着只会是垃圾
    if (!Number.isFinite(t) || t < cutoff) {
      delete all[id];
      removed++;
    }
  }
  if (removed) save(dataDir, all);
  return { removed, kept: ids.length - removed };
}

/** 现在记了多少条（给诊断用） */
export function seenCount(dataDir) {
  return Object.keys(load(dataDir)).length;
}
