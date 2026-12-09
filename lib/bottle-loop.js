import { swallow } from './swallow.js';
/**
 * 漂流瓶循环广播的**持久排期**。
 *
 * ★ 为什么要有这个文件（2026-12-01 用户：「我估计重起了也会断」）：
 *   原来那版是在 approve 的时候用 `setTimeout` 把后续几遍挂在内存里 ——
 *   DSH 一重启，全部作废。实测日志里「循环已排定」一条都没有，说明它从来没跑完过。
 *
 * ★ 现在的事实源是**磁盘**，不是内存：
 *   - 排期写进 bottle-loop.json（`{ bottles: [{ bottleId, raw, rounds: [ts, ...] }] }`）
 *   - `due()` 每次返回「到点了还没发」的那几条
 *   - `consume()` 发出去之后把那一跳从 rounds 里删掉
 *   - 跑完了（rounds 空）整条瓶子从文件里消失
 *   - 启动时 `due()` 会把「错过的那几跳」一并返回 —— 重启不再丢
 *
 * ★ 报文只存一份（`raw`），几跳共用；rounds 里只存时间戳。
 *   一只瓶子 6 遍，报文约 500 字节，存一份就够，不按遍数翻倍。
 *
 * ★ 过期：超过 expire_at（报文里那个）的排期直接丢掉 —— 瓶子自己已经过期了，
 *   再发出去对面也不会收（verifyBottlePacket 会挡）。
 */
import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';

const FILE = 'bottle-loop.json';
const MAX_BOTTLES = 200; // 防文件无限长

function fileOf(dataDir) {
  return path.join(dataDir, FILE);
}

function readAll(dataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(dataDir), 'utf8'));
    if (j && Array.isArray(j.bottles)) return j.bottles;
  } catch (e) { swallow('bottle-loop.js:36', e); /* 没有就是没有 */ }
  return [];
}

function writeAll(dataDir, bottles) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const list = bottles.slice(0, MAX_BOTTLES);
    const tmp = fileOf(dataDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, bottles: list }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    safeRename(tmp, fileOf(dataDir));
    return true;
  } catch {
    return false;
  }
}

/**
 * 记一只瓶子的整份排期。
 * @param {string} dataDir
 * @param {{ bottleId: string, raw: string, rounds: number[], expireAt?: number }} entry
 *   rounds = 后续每一跳的**绝对时间戳**（毫秒）；不含首发（首发当场发，不进排期）
 */
export function plan(dataDir, { bottleId, raw, rounds, expireAt = 0 } = {}) {
  const id = String(bottleId || '').trim();
  if (!id || !raw) return { ok: false, error: '缺 bottleId 或报文' };
  const ts = (Array.isArray(rounds) ? rounds : []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  const bottles = readAll(dataDir).filter((b) => b && b.bottleId !== id);
  if (ts.length) bottles.unshift({ bottleId: id, raw, rounds: ts, expireAt: Number(expireAt) || 0 });
  return writeAll(dataDir, bottles)
    ? { ok: true, count: ts.length }
    : { ok: false, error: '排期文件写不进去（磁盘或权限）' };
}

/**
 * 到点了、该发的那些。
 *
 * ★ 2026-12-01 修「重启补发风暴」：以前这里把**所有**到期的跳一次全吐出来，
 *   `index.js` 那边就 `for` 逐条 `await publish()` —— 零间隔连发。
 *   DSH 关一夜，一只瓶子 6 遍全错过 → 一口气发 6 个一模一样的瓶子出去。
 *   现在每只瓶子**一次最多给 maxPerBottle 跳**（默认 1），剩下的留给下一分钟。
 *   补发慢一点没关系，风暴会把 broker 打出限流。
 *
 * ★ 同一条规则：错过太久的（默认 6 小时以上）直接丢掉 —— 瓶子本身早该过期了，
 *   这会儿补发出去对方也只会当过期件退掉，白白占流量。
 *
 * @param {string} dataDir
 * @param {number} now
 * @param {{ maxPerBottle?: number, dropAfterMs?: number }} [opts]
 * @returns {{ bottleId: string, raw: string, at: number, overdue: boolean }[]}
 *   overdue=true 表示这一跳在重启期间错过了（现在补发）
 */
export function due(dataDir, now = Date.now(), { maxPerBottle = 1, dropAfterMs = 6 * 60 * 60 * 1000 } = {}) {
  const out = [];
  const cap = Math.max(1, Number(maxPerBottle) || 1);
  const drop = Math.max(0, Number(dropAfterMs) || 0);
  for (const b of readAll(dataDir)) {
    if (!b || !b.bottleId || !b.raw) continue;
    const exp = Number(b.expireAt) || 0;
    if (exp && exp < now) continue; // 瓶子本身过期了，不必再发
    // 到期的跳按时间排，久远的先丢，只留前 cap 条
    const ready = (b.rounds || [])
      .map((x) => Number(x) || 0)
      .filter((t) => t && t <= now)
      .filter((t) => !drop || now - t <= drop)
      .sort((a, c) => a - c);
    for (const t of ready.slice(0, cap)) {
      out.push({ bottleId: b.bottleId, raw: b.raw, at: t, overdue: now - t > 60_000 });
    }
  }
  return out;
}

/**
 * 某一跳发完了 —— 从排期里划掉。划空了整条瓶子就消失。
 *
 * ★ 2026-12-01 修：以前是 `filter((x) => Number(x) !== t)` —— 按**值**删。
 *   两跳时间戳万一撞上（随机排期取整到秒，撞一下不稀奇），一次删掉两条
 *   却只发了一条，那一跳就永远丢了。现在只删**第一条**匹配的。
 *
 * @returns {{ ok: boolean, left: number }}
 */
export function consume(dataDir, bottleId, at) {
  const id = String(bottleId || '').trim();
  const t = Number(at) || 0;
  let left = 0;
  const bottles = readAll(dataDir)
    .map((b) => {
      if (!b || b.bottleId !== id) return b;
      const rounds = [...(b.rounds || [])];
      const i = rounds.findIndex((x) => Number(x) === t);
      if (i >= 0) rounds.splice(i, 1); // 只删这一条，同值的其它跳留着
      left = rounds.length;
      return rounds.length ? { ...b, rounds } : null;
    })
    .filter(Boolean);
  writeAll(dataDir, bottles);
  return { ok: true, left };
}

/** 丢掉某只瓶子的全部排期（瓶子被删 / 撤回 / 手动取消时用）。 */
export function cancel(dataDir, bottleId) {
  const id = String(bottleId || '').trim();
  const before = readAll(dataDir);
  const after = before.filter((b) => b && b.bottleId !== id);
  if (after.length === before.length) return { ok: false, error: '没有这只瓶子的排期' };
  writeAll(dataDir, after);
  return { ok: true };
}

/** 清掉过期的整条记录（瓶子 expire_at 已经过了的）—— 每次扫描顺手调一次。 */
export function purgeExpired(dataDir, now = Date.now()) {
  const before = readAll(dataDir);
  const after = before.filter((b) => {
    if (!b) return false;
    const exp = Number(b.expireAt) || 0;
    if (!exp) return true;
    return exp >= now;
  });
  if (after.length !== before.length) writeAll(dataDir, after);
  return { removed: before.length - after.length, left: after.length };
}

/** 给设置页 / 诊断看的现状。 */
export function status(dataDir, now = Date.now()) {
  const list = readAll(dataDir);
  const all = [];
  for (const b of list) {
    for (const at of b.rounds || []) all.push(Number(at) || 0);
  }
  all.sort((a, b) => a - b);
  return {
    bottles: list.length,
    rounds: all.length,
    nextAt: all.find((t) => t > now) || 0,
    overdue: all.filter((t) => t <= now).length,
  };
}
