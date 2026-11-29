// 串门留叶子 —— 纯视觉痕迹。
//
// 规则（2026-11-29 岸定）：
//   · 新增报文类型 `visit`
//   · 对方收到**不叫醒**、不进会话、不进未读、不弹窗、不加红点
//     —— 靠 protocol 的 CONTROL_TYPES 拿这个语义（primitiveFor 返回 null）
//   · 打开面板时鱼缸背景多一个静态小叶子，点开显示「XX的鱼来过」
//   · 点击后清除
//
// 为什么单独一个文件：这条链路只有一个职责 —— 记住「谁来过」，
// 且**绝不**让任何东西叫醒对方。把「沉默」这件事收在一处，比散在 index.js 里好几段
// if 好审。
//
// 存储：~/.fishpal/visits.json（跟 friends.json 同目录 —— 都是「关系」类痕迹，
// 跟 room.json / mailbox 那类「内容」分开）。
//
// 两组时间常数含义**不同**，别混：
//   VISIT_TTL_MS   —— 读取时过滤，超过就算陈旧，不再显示叶子
//   ANNOUNCE_GAP_MS —— 发送节流，同一个好友这么久内只广播一次
// 少了后者，每次刷新面板都发一遍，对方那边叶子会被我自己刷爆。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = () => process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
const FILE = () => path.join(HOME(), 'visits.json');

/** 7 天内算「近期」。过了就不在界面上露头了（文件里留着，等自然被裁掉） */
export const VISIT_TTL_MS = 7 * 24 * 3600 * 1000;
/** 同一个好友 6 小时内只广播一次 */
export const ANNOUNCE_GAP_MS = 6 * 3600 * 1000;
/** 最多留 50 条，按时间新旧裁 */
const MAX_KEEP = 50;

function empty() {
  return { items: [], announced: {} };
}

export function loadVisits() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    if (!raw || typeof raw !== 'object') return empty();
    const items = Array.isArray(raw.items) ? raw.items : [];
    const announced = raw.announced && typeof raw.announced === 'object' ? raw.announced : {};
    return {
      items: items
        .filter((x) => x && typeof x.from === 'string' && x.from)
        .map((x) => ({
          from: String(x.from),
          name: typeof x.name === 'string' ? x.name : '',
          at: Number(x.at) || 0,
        })),
      announced,
    };
  } catch {
    return empty();
  }
}

function save(st) {
  fs.mkdirSync(HOME(), { recursive: true });
  const items = [...st.items]
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_KEEP);
  // 原子写：先 tmp 再 rename。跟 loop.saveState 一样有 Windows EPERM 的可能，
  // 所以也带短重试 —— 这里丢一次记录不要紧，但**别把整个面板搞崩**。
  const out = { items, announced: st.announced || {} };
  const tmp = FILE() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
  let lastErr = null;
  for (let i = 0; i < 5; i += 1) {
    try {
      fs.renameSync(tmp, FILE());
      return out;
    } catch (e) {
      lastErr = e;
      const code = String((e && e.code) || '');
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8 * (i + 1));
      } catch {
        /* 睡不了就直接重试 */
      }
    }
  }
  throw lastErr;
}

/**
 * 记一条来访。同一个好友只保留最新那一条 ——
 * 「XX的鱼来过」是状态，不是流水账；留十条同一个人的没意义。
 */
export function recordVisit({ from, name = '', at = Date.now() }) {
  const fp = String(from || '').trim();
  if (!fp) return null;
  const st = loadVisits();
  const rest = st.items.filter((x) => x.from !== fp);
  rest.push({ from: fp, name: String(name || ''), at: Number(at) || Date.now() });
  return save({ ...st, items: rest });
}

/** 近期（VISIT_TTL_MS 内）的来访，新的在前 */
export function recentVisits(now = Date.now()) {
  const cutoff = now - VISIT_TTL_MS;
  return loadVisits()
    .items.filter((x) => x.at >= cutoff)
    .sort((a, b) => b.at - a.at);
}

/** 还有没有没被点掉的叶子 */
export function hasLeaf(now = Date.now()) {
  return recentVisits(now).length > 0;
}

/** 「点击后清除」—— 只清叶子，**不清 announced**。
 *  否则点完立刻又能广播一轮，对方那边会被我自己反复刷。 */
export function clearVisits() {
  const st = loadVisits();
  return save({ ...st, items: [] });
}

/** 这个好友现在该不该收我的 visit 广播（6 小时节流） */
export function shouldAnnounce(fp, now = Date.now()) {
  const key = String(fp || '');
  if (!key) return false;
  const st = loadVisits();
  const last = Number(st.announced[key]) || 0;
  return now - last >= ANNOUNCE_GAP_MS;
}

/** 记下「刚给这个好友广播过」，压住 6 小时 */
export function markAnnounced(fp, now = Date.now()) {
  const key = String(fp || '');
  if (!key) return null;
  const st = loadVisits();
  const announced = { ...st.announced, [key]: Number(now) || Date.now() };
  // announced 也要裁：只留还在 7 天窗口里的，别让它无限涨
  const cutoff = (Number(now) || Date.now()) - VISIT_TTL_MS * 2;
  for (const k of Object.keys(announced)) {
    if (!(Number(announced[k]) >= cutoff)) delete announced[k];
  }
  return save({ ...st, announced });
}

/** 给 UI 用：近期来访的显示形状 */
export function leafForUi(now = Date.now()) {
  const list = recentVisits(now);
  return {
    count: list.length,
    items: list.map((x) => ({
      name: x.name || x.from.slice(0, 8),
      at: x.at,
      // 「XX的鱼来过」—— 名字里已经带「的鱼」就不再叠一层
      line: /的鱼$/.test(x.name || '') ? `${x.name}来过` : `${x.name || x.from.slice(0, 8)}的鱼来过`,
    })),
  };
}
