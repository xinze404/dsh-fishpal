/**
 * 已收到回执的记录 —— 「这条消息，对面确认收到了」。
 *
 * ★ 2026-12-08 建（岸：「UI 里也可以在这个消息那边加一个已收到的后缀」）
 *
 *   为什么需要单独一张表：
 *   outbox 一收到 ack 就把那条删掉了（这是对的，它的使命完成了），
 *   于是 UI 反查时只能得到「不在 outbox 里」。可「不在 outbox 里」至少有三种情况：
 *     ① 真的收到 ack 了
 *     ② 这条类型本来就不需要 ack
 *     ③ 发失败了 / 过了 30 分钟被淘汰了
 *   以前这三种一律显示「已发出」，用户看不出对面到底收没收到。
 *
 *   outbox.js 里那句注释是对的：「不写『已送达』，因为 chat 类根本不进 outbox」。
 *   但 0.10.4 起 chat 也进 outbox 了，所以「已收到」可以实事求是地说出口 ——
 *   **只有真的收到 ack 时才写这张表**，其余路径一律不写。
 *
 * 只存 id 和时间，不存正文：这不是业务数据，UI 用完就够。
 * 每个 peer 一份文件（文件名叫 acked-<fp>.json），理由跟 outbox 一样 ——
 * 多好友共写一个文件会互相覆盖。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

const DEFAULT_MAX = 500;

/**
 * @param {object} o
 * @param {string} [o.filePath] 落盘路径；不给就是纯内存（测试用）
 * @param {number} [o.max] 最多留多少条（超了丢最老的）
 * @param {() => number} [o.now] 时间注入点（测试用）
 */
export function createAckedStore({ filePath = null, max = DEFAULT_MAX, now = () => Date.now() } = {}) {
  /** id -> 收到回执的时刻（Map 保留插入顺序，正好当 LRU 用） */
  const map = new Map();

  function load() {
    if (!filePath) return;
    try {
      if (!existsSync(filePath)) return;
      const arr = JSON.parse(readFileSync(filePath, 'utf8'));
      if (!Array.isArray(arr)) return;
      for (const r of arr) {
        if (r && r.id) map.set(String(r.id), Number(r.at) || 0);
      }
    } catch {
      // 读坏了当空表：这张表只是给人看的，坏了不该挡住收发
    }
  }

  function save() {
    if (!filePath) return;
    try {
      const arr = [...map.entries()].slice(-max).map(([id, at]) => ({ id, at }));
      const dir = dirname(filePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(filePath, JSON.stringify(arr), 'utf8');
    } catch {
      // 落盘失败：内存里那份还在，UI 这次照样能看到
    }
  }

  load();

  return {
    /** 记一条「收到回执」。重复记会把它挪到最近（等价于刷新时间）。 */
    remember(id) {
      const key = String(id ?? '');
      if (!key) return false;
      map.delete(key);
      map.set(key, now());
      while (map.size > max) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      save();
      return true;
    },
    has(id) {
      return map.has(String(id ?? ''));
    },
    at(id) {
      return map.get(String(id ?? '')) ?? null;
    },
    /** UI 用：一次把 id 全给出去 */
    ids() {
      return [...map.keys()];
    },
    get size() {
      return map.size;
    },
  };
}
