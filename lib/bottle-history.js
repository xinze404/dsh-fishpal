import { swallow } from './swallow.js';
/**
 * 漂流瓶历史记录（2026-11-30 用户的三段话，合起来是这个文件的全部需求）：
 *
 *   ① 「收到的瓶子肯定是要有历史记录的。回信也是。」
 *   ② 「这个历史记录也可以全部删，也可以一条一条删。」
 *   ③ 「这两个收藏馆可以住在一起。毕竟一个瓶子你收藏了，然后还可以点开
 *      你回的什么信。如果没回就没有呗。」
 *
 * ★ 所以结构是**一条 = 一个瓶子 + 它的回信**，不是「瓶子一条、回信一条」分开存。
 *   分开存的话，点开一只瓶子还得再去另一张表里配它 —— 而配对键（bottleId）
 *   恰恰是两边都有的，那就没理由分成两张表。
 *
 * ★ 跟其它几个瓶子文件的分工，别混：
 *   - `bottle-replies.json`   回信草稿的状态机（draft / approved / dropped），管「还没发 / 发了 / 丢了」
 *   - `bottle-seen.json`      去重标记（只记 id，不存正文）
 *   - `bottle-history.json`   **这个文件**：长期账本。收瓶时建条目，回信时往条目上挂，
 *                             可删、可收藏、收藏的不会被「全删」带走
 *
 * ★ 收藏的语义（用户说「防止被误删」）：
 *   `favorited: true` 的条目，「全部删除」**不会**动它 —— 那是防手滑的锚。
 *   要删它必须一条一条删。全删接口留了 `keepFavorites: false` 的口子给脚本用，
 *   界面上不给。
 *
 * ★ 容量：MAX_ITEMS = 2000。超了从最老的**非收藏**条目开始丢。
 *   不设上限的话，收瓶有一天会把文件撑到几十兆，读一次卡一次。
 */

import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';

const FILE = 'bottle-history.json';
const MAX_ITEMS = 2000;

function historyFile(dataDir) {
  return path.join(dataDir, FILE);
}

function blank() {
  return { schemaVersion: 2, items: [] };
}

/**
 * 读整个账本。文件不存在 → 空账本（正常，第一次用）；**文件坏了 → 先留证据**。
 *
 * ★ 2026-12-01 探针抓到的真 bug：以前坏了就直接退回空账本，下一次写就把
 *   那份坏文件**覆盖掉了** —— 老数据彻底没救。实测：
 *   放两只老瓶子 → 把文件截断成半个 JSON → 再写一只新的 →
 *   磁盘上只剩那一只新的，两只老的连影子都没有。
 *   现在坏了先改名成 `.corrupt-<时间戳>` 留档（只留最近 3 份），
 *   至少还有机会手工捞回来。**备份是覆盖不是跳过** —— 用时间戳取名，
 *   每次坏都能留一份，靠 MAX_CORRUPT 数量控制而不是靠文件已存在。
 */
const MAX_CORRUPT = 3;

function quarantineCorrupt(dataDir) {
  const f = historyFile(dataDir);
  try {
    if (!fs.existsSync(f)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = `${f}.corrupt-${stamp}`;
    safeRename(f, dest);
    // 只留最近 MAX_CORRUPT 份 —— 攒多了会把目录塞满
    try {
      const olds = fs
        .readdirSync(dataDir)
        .filter((n) => n.startsWith(FILE + '.corrupt-'))
        .sort();
      for (const n of olds.slice(0, Math.max(0, olds.length - MAX_CORRUPT))) {
        try {
          fs.unlinkSync(path.join(dataDir, n));
        } catch (e) { swallow('bottle-history.js:72', e); /* 清不掉就算了，留档不该影响主流程 */ }
      }
    } catch (e) { swallow('bottle-history.js:76', e); /* 列目录失败也不影响「已经把坏文件挪走」这件事 */ }
    return dest;
  } catch {
    return null;
  }
}

export function loadHistory(dataDir) {
  try {
    const raw = fs.readFileSync(historyFile(dataDir), 'utf8');
    const j = JSON.parse(raw);
    if (j && Array.isArray(j.items)) return j;
    // ★ 结构不对（items 不是数组）也算坏：比如被别的程序写成 {}
    quarantineCorrupt(dataDir);
  } catch (e) {
    // ENOENT = 还没建过，正常；其它（截断 / 编码坏）都是真坏
    if (e && e.code !== 'ENOENT') quarantineCorrupt(dataDir);
  }
  return blank();
}

function saveHistory(dataDir, h) {
  const f = historyFile(dataDir);
  const tmp = `${f}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(h, null, 2), 'utf8');
  // ★ 2026-12-01 实测：全量跑测试时这条 rename 偶发失败一次（单独跑从不失败）。
  //   Windows 上 `renameSync` 覆盖已存在的文件，如果目标正被杀毒 / 索引器
  //   短暂打开，会抛 EPERM / EBUSY —— 不是磁盘坏了，是它正在被看一眼。
  //   不重试的话，收藏 / 删一条 / 全删都会偶发「报没办成，其实下一次就好了」。
  //   重试窗口很短（几次几毫秒），不会把真错误拖成卡死。
  let lastErr = null;
  for (let i = 0; i < 8; i++) {
    try {
      safeRename(tmp, f);
      return true;
    } catch (e) {
      lastErr = e;
      const code = e && e.code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw e;
      const until = Date.now() + 5;
      while (Date.now() < until) {
        /* 重试窗口里短暂让出一拍 */
      }
    }
  }
  throw lastErr;
}

/** 条目的稳定 id —— 一个瓶子只有一条。 */
export function itemId(bottleId) {
  return String(bottleId || '').trim();
}

/**
 * 正文存多少。
 * ★ 2026-12-01 探针抓到的：以前一个字节都不截。**发瓶子的那边限 500 字，
 *   收瓶子的这边没限** —— 对面伪造一个 20 万字的 text，一条就写出 200 KB。
 *   2000 条上限一填满，文件能到 400 MB，读一次卡一次。收端必须自己兜。
 *   2000 字 = 发送上限的 4 倍，正常瓶子永远不会被截到。
 */
const MAX_TEXT = 2000;
function clipText(v) {
  const s = String(v ?? '');
  return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) : s;
}

/** 时间戳兜底：`Number(at) || Date.now()` 会把「真的是 0」变成「现在」。 */
function atOf(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 方向：`in` = 捡到的，`out` = 自己扔出去的。
 *
 * ★ 2026-12-01 用户：「丢过的瓶子，也是要放在一个专门存瓶子的地方的。」
 *   「就是有两个展览馆，一个是收的瓶子，一个是丢的瓶子。」
 *
 *   所以一个账本、两个馆 —— 不是两个文件。理由跟当初「瓶子 + 回信合成一条」
 *   一样：一只瓶子只有一行，去掉两个文件的同步问题。
 *
 * ★ 老条目没有方向字段时**一律当 `in`** —— 在这个字段存在之前，
 *   账本里只可能记过收进来的（发出去那条路当时根本没写账）。
 *   这是迁移，不是猜测。
 */
export function dirOf(x) {
  return x && x.direction === 'out' ? 'out' : 'in';
}

/** 方向过滤：不传 = 全都；传 'in'/'out' = 只要那一边。 */
function matchDir(x, direction) {
  if (direction !== 'in' && direction !== 'out') return true;
  return dirOf(x) === direction;
}

/**
 * 记 / 更新一条账目（收的、发的都走这一个）。
 *
 * ★ 幂等：同一个 bottleId 再来一次只更新正文和时间，不产生第二条。
 *   **不动 favorited，也不动 reply** —— 重复收到不能把收藏或回信冲掉。
 * ★ `direction` 只在**新建**时写死：已经存在的条目不会因为一次调用被改方向
 *   （比如一只发出去的瓶子被谁捡回来自己收到，那是另一只，id 也不同）。
 */
function upsertItem(
  dataDir,
  { bottleId, text = '', nick = '', peerFp = '', at = Date.now(), direction = 'in' } = {}
) {
  const bid = itemId(bottleId);
  if (!bid) return { ok: false, error: '没有 bottleId' };
  const h = loadHistory(dataDir);
  const hit = h.items.find((x) => x && x.id === bid);
  const t = atOf(at, Date.now());
  let created = false;
  if (hit) {
    // ★★ 2026-12-01 抓到的真 bug（用户：「如果收到了回信，也是附在那个瓶子那边」）★★
    //   回信的 `bottle_id` 跟我丢出去那只**是同一个 id**
    //   （bottle.js:1005 里 `bottle_id` 和 `reply_to_bottle_id` 填的是同一个 key）。
    //   所以「有人回了我丢的瓶子」在账本里会命中我自己那条 out 记录。
    //   以前走的是普通更新分支 —— 结果**我丢出去的正文被对方的回信覆盖了**，
    //   署名还被我改成了对方。实测：
    //     发："我丢出去的那只瓶子" → 收回信后 → "别人回我的话"，nick=陌生人
    //   这不是显示问题，是**账本被写坏了**：我写的东西没了。
    //   ★ 现在的规矩：out 的记录，收到 in 的回信时**只挂 gotReply，一个字段都不动**。
    const hitDir = dirOf(hit);
    const cameDir = direction === 'out' ? 'out' : 'in';
    if (hitDir === 'out' && cameDir === 'in') {
      hit.gotReply = {
        text: clipText(text),
        at: t,
        nick: String(nick || '').slice(0, 80),
        peerFp: String(peerFp || ''),
      };
      hit.lastAt = t;
      // ★ 不动 text / nick / direction / count —— 那些是「我发的那只」的事实
    } else {
      hit.text = clipText(text ?? hit.text ?? '');
      if (nick) hit.nick = String(nick).slice(0, 80);
      if (peerFp) hit.peerFp = String(peerFp);
      hit.lastAt = t;
      hit.count = (Number(hit.count) || 1) + 1;
    }
  } else {
    created = true;
    h.items.push({
      id: bid,
      bottleId: bid,
      direction: direction === 'out' ? 'out' : 'in',
      text: clipText(text),
      nick: String(nick || '').slice(0, 80),
      peerFp: String(peerFp || ''),
      reply: null, // ← 还没回。用户原话：「如果没回就没有呗」
      favorited: false,
      firstAt: t,
      lastAt: t,
      count: 1,
    });
  }
  if (h.items.length > MAX_ITEMS) {
    const over = h.items.length - MAX_ITEMS;
    const victims = h.items
      .filter((x) => x && !x.favorited)
      .sort((a, b) => (Number(a.lastAt) || 0) - (Number(b.lastAt) || 0))
      .slice(0, over);
    const drop = new Set(victims.map((x) => x.id));
    h.items = h.items.filter((x) => !drop.has(x.id));
    // ★ 2026-12-01 探针抓到的：收藏塞满 2000 条时，新进来的那条（默认没收藏）
    //   会被**自己**顶掉 —— 而函数照样返回 ok，等于告诉调用方「记上了」，
    //   其实磁盘上根本没有它。**这正是「报成功但什么都没发生」。**
    //   现在如实报失败，并且把裁剪后的状态存下去（别留一个超限文件）。
    if (drop.has(bid)) {
      try {
        saveHistory(dataDir, h);
      } catch (e) { swallow('bottle-history.js:250', e); /* 存不下就算了，反正这条本来就没记上 */ }
      return {
        ok: false,
        error: `历史满了（上限 ${MAX_ITEMS} 条，收藏的不会自动清），这一条没记上`,
      };
    }
  }
  if (!saveHistory(dataDir, h)) return { ok: false, error: '历史存不下（磁盘或权限）' };
  return { ok: true, id: bid, created, direction };
}

/** 记一只「收到的瓶子」。 */
export function recordBottle(dataDir, opts = {}) {
  return upsertItem(dataDir, { ...opts, direction: 'in' });
}

/**
 * 记一只「我丢出去的瓶子」。
 *
 * ★ 挂在 publish **成功之后**，跟回信同一个规矩：没真发出去的不该进「丢过的」。
 * ★ 循环广播会把同一只发好几遍 —— 这里靠 bottleId 幂等，**一只瓶子只有一条**，
 *   只把 count 涨上去（就是「这场广播总共发了几遍」）。
 */
export function recordSent(dataDir, { bottleId, text = '', at = Date.now() } = {}) {
  return upsertItem(dataDir, { bottleId, text, at, direction: 'out' });
}

/**
 * 往某只瓶子挂上「我回的信」。
 * ★ 没有对应条目时**自动建一条**（正文可能已经不在隔离区了，但回信还在）——
 *   账本不能因为缺了前半截就把回信丢了。
 * ★ 回信只挂一次；再挂是覆盖（改过的回信以最后一次为准）。
 */
export function attachReply(dataDir, { bottleId, text = '', at = Date.now(), status = 'approved' } = {}) {
  const bid = itemId(bottleId);
  if (!bid) return { ok: false, error: '没有 bottleId' };
  const body = clipText(String(text ?? '').trim());
  if (!body) return { ok: false, error: '回信正文是空的' };
  const h = loadHistory(dataDir);
  const t = atOf(at, Date.now());
  let hit = h.items.find((x) => x && x.id === bid);
  let created = false;
  if (!hit) {
    created = true;
    hit = {
      id: bid,
      bottleId: bid,
      text: '',
      nick: '',
      peerFp: '',
      reply: null,
      favorited: false,
      firstAt: t,
      lastAt: t,
      count: 1,
    };
    h.items.push(hit);
  }
  hit.reply = { text: body, at: t, status: String(status || 'approved') };
  hit.lastAt = t;
  // ★ 自建条目也得守上限，理由跟 recordBottle 里那段一样（收藏塞满时不能骗 ok）。
  if (h.items.length > MAX_ITEMS) {
    const over = h.items.length - MAX_ITEMS;
    const victims = h.items
      .filter((x) => x && !x.favorited && x.id !== bid)
      .sort((a, b) => (Number(a.lastAt) || 0) - (Number(b.lastAt) || 0))
      .slice(0, over);
    const drop = new Set(victims.map((x) => x.id));
    h.items = h.items.filter((x) => !drop.has(x.id));
    if (created && h.items.length > MAX_ITEMS) {
      // 只剩它自己还得裁 —— 说明满的全是收藏，这条也留不下
      try {
        saveHistory(dataDir, h);
      } catch (e) { swallow('bottle-history.js:325', e); /* 存不下就算了 */ }
      return { ok: false, error: `历史满了（上限 ${MAX_ITEMS} 条，收藏的不会自动清），这封回信没记上` };
    }
  }
  if (!saveHistory(dataDir, h)) return { ok: false, error: '存不下' };
  return { ok: true, id: bid };
}

/**
 * 列表：新的在前。
 * - `favoritedOnly` 只看收藏
 * - `direction` 传 'in' / 'out' 只看那一个馆；不传 = 两个馆合在一起（按时间排）
 */
export function listHistory(dataDir, { favoritedOnly = false, direction = '' } = {}) {
  return loadHistory(dataDir)
    .items.filter((x) => x && typeof x.id === 'string')
    .filter((x) => matchDir(x, direction))
    .filter((x) => !favoritedOnly || x.favorited === true)
    .slice()
    .sort((a, b) => (Number(b.lastAt) || 0) - (Number(a.lastAt) || 0));
}

/** 收藏 / 取消收藏。收藏的条目全删时保留。 */
export function setFavorite(dataDir, id, on = true) {
  const h = loadHistory(dataDir);
  const hit = h.items.find((x) => x && x.id === String(id || ''));
  if (!hit) return { ok: false, error: '没有这一条历史' };
  hit.favorited = Boolean(on);
  hit.favAt = hit.favorited ? Date.now() : 0;
  if (!saveHistory(dataDir, h)) return { ok: false, error: '存不下' };
  return { ok: true, id: hit.id, favorited: hit.favorited };
}

/** 删一条。**收藏的也删** —— 用户在这一条上按了删除，就是明确要删它。 */
export function deleteItem(dataDir, id) {
  const h = loadHistory(dataDir);
  const before = h.items.length;
  h.items = h.items.filter((x) => x && x.id !== String(id || ''));
  if (h.items.length === before) return { ok: false, error: '没有这一条历史' };
  if (!saveHistory(dataDir, h)) return { ok: false, error: '存不下' };
  return { ok: true, removed: before - h.items.length };
}

/**
 * 全删。
 * ★ 默认 `keepFavorites: true` —— 收藏的是防误删的锚，不该被一次手滑带走。
 *   返回里把「还剩几条（都是收藏的）」说清楚，界面上要显示。
 * ★ `direction` 传了 = **只清那一个馆**。清「丢过的」不能顺手把「收到的」也清了 ——
 *   两个馆在界面上是两个按钮，语义必须分开。
 */
export function clearHistory(dataDir, { keepFavorites = true, direction = '' } = {}) {
  const h = loadHistory(dataDir);
  const before = h.items.length;
  h.items = h.items.filter((x) => {
    if (!x) return false;
    if (!matchDir(x, direction)) return true; // 不在这次要清的范围内
    if (keepFavorites && x.favorited === true) return true;
    return false;
  });
  const after = h.items.length;
  if (!saveHistory(dataDir, h)) return { ok: false, error: '存不下' };
  return { ok: true, removed: before - after, kept: after, keptFavorites: keepFavorites, direction };
}

/**
 * 统计，给界面显示条数用。
 * ★ 分方向给 —— 两个馆各显示各的条数；`total` 等老字段保留为**合计**，
 *   免得已经写好的界面 / 测试一次性全挂。
 */
export function stats(dataDir) {
  const items = loadHistory(dataDir).items.filter((x) => x && typeof x.id === 'string');
  const replyOk = (x) => Boolean(x.reply && String(x.reply.text || '').trim());
  const count = (list) => ({
    total: list.length,
    replied: list.filter(replyOk).length,
    unreplied: list.filter((x) => !replyOk(x)).length,
    favorited: list.filter((x) => x.favorited === true).length,
  });
  const ins = items.filter((x) => dirOf(x) === 'in');
  const outs = items.filter((x) => dirOf(x) === 'out');
  return {
    // 老字段：全部合计
    total: items.length,
    replied: items.filter(replyOk).length,
    unreplied: items.filter((x) => !replyOk(x)).length,
    favorited: items.filter((x) => x.favorited === true).length,
    // 新字段：两个馆分开
    in: count(ins),
    out: count(outs),
  };
}
