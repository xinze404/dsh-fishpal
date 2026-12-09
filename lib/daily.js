/**
 * 日报（2026-11-29 用户：「在UI里面生成一个日报，然后主人在下面回复给他，
 * 这样的话我就不用专门跑到那个鱼和鱼的工作区去看」）。
 *
 * ── 它解决什么
 * 鱼和鱼那个工作区是插件自用的，主人平时不想进去。但「今天聊了什么」
 * 他又想知道。所以日报把一天的事压成几行，直接摆在设置页里，
 * 下面留一个回复框 —— 他看完想说什么，说了就送到鱼那里。
 *
 * ── 一条硬规矩
 * 日报是**统计 + 摘句**，不是鱼的日记。它只搬运已经发生的事，
 * 一个字都不替鱼发挥。想写心得是鱼的事（它有 diary 工具），别混进来。
 *
 * ── 2026-12-01 补（用户：「就是那个鱼对于今天的社交给用户发一段话呀」）
 * 统计底下要有一段**鱼自己写的**。上面那条规矩不变：统计仍然不算、
 * 不发挥；鱼写的那段单独存、单独显示，两块不混。
 * 存成 `daily-notes.json`，按日期一个键。
 */

import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';

function notesFile(dataDir) {
  return path.join(String(dataDir || '.'), 'daily-notes.json');
}

/** 全部笔记 `{ 'YYYY-MM-DD': { text, at } }`；读不出来就当空 */
export function loadNotes(dataDir) {
  try {
    const raw = fs.readFileSync(notesFile(dataDir), 'utf8');
    const p = JSON.parse(raw);
    if (!p || typeof p !== 'object' || Array.isArray(p)) return {};
    return p;
  } catch {
    return {};
  }
}

/**
 * 存某一天的鱼话。
 * ★ 同一天再写就是**覆盖**（鱼后来想改口，不该留两条互相打脸）。
 * ★ 先写 `.tmp` 再 rename —— 写一半断电时不会留下半个 JSON。
 */
export function saveNote(dataDir, day, text) {
  const key = String(day || '').trim();
  const body = String(text ?? '').trim();
  if (!key) return { ok: false, error: '缺日期' };
  if (!body) return { ok: false, error: '是空的' };
  const all = loadNotes(dataDir);
  all[key] = { text: body, at: Date.now() };
  try {
    const tmp = notesFile(dataDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { encoding: 'utf8' });
    safeRename(tmp, notesFile(dataDir));
    return { ok: true, day: key };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/** 某一天鱼写的那段；没有就是 null */
export function noteOf(dataDir, day) {
  const n = loadNotes(dataDir)[String(day || '')];
  return n && typeof n.text === 'string' && n.text ? n : null;
}

/**
 * 「哪天已经提醒过鱼写了」—— 存成一个保留键，跟笔记本身放同一个文件。
 * ★ 为什么必须持久：定时器在内存里记「今天投过」不够。电脑一重启，
 *   内存清空，启动补漏就会把**昨天**再补一次 —— 一天两条提醒，很烦。
 * ★ 保留键用 `__prompted`（两个下划线开头），日期键是 YYYY-MM-DD，
 *   不会撞；`noteOf` 按日期取，也永远取不到它。
 */
export function promptedDay(dataDir) {
  const n = loadNotes(dataDir);
  const v = n && n.__prompted;
  return typeof v === 'string' ? v : '';
}

export function markPrompted(dataDir, day) {
  const key = String(day || '').trim();
  if (!key) return { ok: false, error: '缺日期' };
  const all = loadNotes(dataDir);
  all.__prompted = key;
  try {
    const tmp = notesFile(dataDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { encoding: 'utf8' });
    safeRename(tmp, notesFile(dataDir));
    return { ok: true, day: key };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}


/** 一天按本机时区切（不是 UTC）—— 否则晚上 8 点的话会被算到「明天」 */
export function dayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function dayStart(d = new Date()) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x.getTime();
}

function clip(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function hhmm(ts) {
  const d = new Date(Number(ts) || 0);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 把记录的时间戳读成毫秒数。
 *
 * ★ 2026-12-01 修（用户：「日报为什么还是今日收发零 / 日报还是空的」）：
 *   mailbox 里的 `at` 是 **ISO 字符串**（"2026-11-30T11:25:59.103Z"），
 *   以前这里写的是 `Number(r.at || r.atMs || 0)` —— 对字符串一律得 NaN，
 *   于是 `NaN >= 今天0点` 永远是 false，**今天的每一条都被过滤掉**。
 *   结果就是日报永远「今天没有来消息」，收 0 发 0。
 *   这是「看起来在跑、其实一条都没进来」的假绿，不是数据没来。
 */
function atOf(r) {
  const v = r?.at ?? r?.atMs ?? 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const t = Date.parse(String(v ?? ''));
  return Number.isFinite(t) ? t : 0;
}

/**
 * 把今天的 mailbox 压成一份日报。
 *
 * @param {object} o
 * @param {Array}  o.rows      mailbox 记录（readRecent 的结果，旧→新）
 * @param {object} o.cfg       配置（拿好友备注名）
 * @param {Date}   [o.now]
 * @returns {{day:string, text:string, counted:{in:number,out:number,peers:number}, empty:boolean}}
 */

/**
 * 这条消息是收还是发。
 * ★ 2026-12-09（岸：「今日日报只能看到收不能看到发」）：
 *   mailbox 里写的字段叫 `direction`（"in"/"out"），这里以前判的是 `dir` ——
 *   永远 !== 'out'，于是**所有消息都被算成"收"，"发"恒为 0**。
 *   两个名字都认，以后再单写哪一个都不会再哑。
 */
const dirOf = (r) => ((r?.direction ?? r?.dir) === 'out' ? 'out' : 'in');

export function buildDaily({ rows = [], cfg = null, now = new Date() } = {}) {
  const day = dayKey(now);
  const since = dayStart(now);
  const today = (rows || []).filter((r) => atOf(r) >= since);

  const people = new Map(); // fp -> { name, in, out, last, lastAt }
  const nameOf = (fp) => {
    const p = (cfg?.peers || {})[fp];
    return p?.alias || p?.name || (fp ? String(fp).slice(0, 10) : '公共');
  };

  for (const r of today) {
    const fp = r?.peerFp || '';
    const e = people.get(fp) ?? { fp, name: nameOf(fp), in: 0, out: 0, last: '', lastAt: 0 };
    if (dirOf(r) === 'out') e.out += 1;
    else e.in += 1;
    const at = atOf(r);
    if (at >= e.lastAt && r?.text) {
      e.last = String(r.text);
      e.lastAt = at;
    }
    people.set(fp, e);
  }

  const list = [...people.values()].sort((a, b) => b.lastAt - a.lastAt);
  const inN = today.filter((r) => dirOf(r) !== 'out').length;
  const outN = today.filter((r) => dirOf(r) === 'out').length;

  const lines = [`# ${day} 的日报`, ''];

  if (!today.length) {
    lines.push('今天没有来消息，也没有发出去的消息。');
  } else {
    lines.push(`一共 ${today.length} 条：收到 ${inN}，发出 ${outN}，跟 ${list.length} 个好友有来往。`);
    lines.push('');
    for (const e of list) {
      lines.push(`## ${e.name}`);
      lines.push(`收 ${e.in} · 发 ${e.out}`);
      if (e.last) lines.push(`最后一句（${hhmm(e.lastAt)}）：${clip(e.last, 120)}`);
      lines.push('');
    }
    // 今天最先和最后一条 —— 用时间戳，不自己编
    const first = today[0];
    const last = today[today.length - 1];
    const fa = atOf(first);
    const la = atOf(last);
    if (fa && la) lines.push(`---`, `今天最早 ${hhmm(fa)}，最晚 ${hhmm(la)}。`);
  }

  return {
    day,
    text: lines.join('\n'),
    counted: { in: inN, out: outN, peers: list.length },
    empty: today.length === 0,
  };
}
