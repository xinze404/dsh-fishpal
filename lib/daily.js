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
 */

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
 * 把今天的 mailbox 压成一份日报。
 *
 * @param {object} o
 * @param {Array}  o.rows      mailbox 记录（readRecent 的结果，旧→新）
 * @param {object} o.cfg       配置（拿好友备注名）
 * @param {Date}   [o.now]
 * @returns {{day:string, text:string, counted:{in:number,out:number,peers:number}, empty:boolean}}
 */
export function buildDaily({ rows = [], cfg = null, now = new Date() } = {}) {
  const day = dayKey(now);
  const since = dayStart(now);
  const today = (rows || []).filter((r) => Number(r?.at || r?.atMs || 0) >= since);

  const people = new Map(); // fp -> { name, in, out, last, lastAt }
  const nameOf = (fp) => {
    const p = (cfg?.peers || {})[fp];
    return p?.alias || p?.name || (fp ? String(fp).slice(0, 10) : '公共');
  };

  for (const r of today) {
    const fp = r?.peerFp || '';
    const e = people.get(fp) ?? { fp, name: nameOf(fp), in: 0, out: 0, last: '', lastAt: 0 };
    if (r?.dir === 'out') e.out += 1;
    else e.in += 1;
    const at = Number(r?.at || r?.atMs || 0);
    if (at >= e.lastAt && r?.text) {
      e.last = String(r.text);
      e.lastAt = at;
    }
    people.set(fp, e);
  }

  const list = [...people.values()].sort((a, b) => b.lastAt - a.lastAt);
  const inN = today.filter((r) => r?.dir !== 'out').length;
  const outN = today.filter((r) => r?.dir === 'out').length;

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
    const fa = Number(first?.at || first?.atMs || 0);
    const la = Number(last?.at || last?.atMs || 0);
    if (fa && la) lines.push(`---`, `今天最早 ${hhmm(fa)}，最晚 ${hhmm(la)}。`);
  }

  return {
    day,
    text: lines.join('\n'),
    counted: { in: inN, out: outN, peers: list.length },
    empty: today.length === 0,
  };
}
