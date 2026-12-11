import { swallow } from './swallow.js';
import { safeTimer, safeInterval } from './safe.js';
/**
 * 主动心跳（2026-11-29 用户：「胶水方面我们做了，但关键是怎么让鱼主动去」）
 *
 * ── 为什么需要它
 * DSH 里的鱼只在被叫醒时才活。fishpal 把「发消息」这条路铺好了，
 * 但没有任何东西让鱼**想起来**去发 —— 于是一条鱼可以安静十天。
 * 这个模块就是那个「想起来」：到一个点，插件自己开一轮，
 * 把「你多久没跟谁说话了」摆到它面前，让它自己决定要不要开口。
 *
 * ── 用什么通道
 * room.js 已经验证过：`agentFor()` 拿到活着的 agent，`agent.followup(msg)` 开一轮。
 * 那是 DSH 自己的会话注入通道，不是 hack，也不是伪造主人说话。
 * ★ 但它**会消耗 token**（等于替主人开了一次对话），所以必须限流：
 *   一天最多 N 次、间隔不少于 M 小时、免打扰时段不叫、主人手动关掉就不叫。
 *
 * ── 提醒里写什么
 * 空喊「该说话了」没有用 —— 鱼会敷衍一句「好的」。
 * 所以要给它**具体的东西**：多久没联系、上次说到哪、今天做了什么。
 * 让它脑子里有东西可写，而不是让它凭空造一句寒暄。
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildUserMessage } from './protocol.js';

/** 默认参数：宁可少叫，也别把鱼变成一天三次打卡的机器人 */
export const DEFAULT_PROACTIVE = {
  enabled: false, // 默认关 —— 开不开是主人的事
  everyHours: 6, // 距上次说话至少 6 小时才提醒
  dailyMax: 2, // 一天最多提醒 2 次
  quietFrom: '23:00', // 免打扰（跟 cfg.dnd 是两件事：这条只压心跳）
  quietTo: '08:00',
  intervalMin: 10, // 每 10 分钟检查一次
};

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/* 心跳自己的账：{ day, n(今天叫了几次), lastAt(上次叫的时间) }
   ★ 单独一个文件，不跟 room state 混 —— 它一重启就该还在，
     不然每次 DSH 重启动就又能多叫两次，一天下来能叫十遍。 */
function hbPath(dataDir) {
  return path.join(String(dataDir || '.'), 'heartbeat.json');
}

export function loadHb(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(hbPath(dataDir), 'utf8'));
    if (raw && typeof raw === 'object') {
      return {
        day: typeof raw.day === 'string' ? raw.day : '',
        n: Number.isFinite(raw.n) ? raw.n : 0,
        lastAt: Number.isFinite(raw.lastAt) ? raw.lastAt : 0,
      };
    }
  } catch (e) { swallow('heartbeat.js:54', e); /* 没有 / 坏了都从零开始，不影响插件启动 */ }
  return { day: '', n: 0, lastAt: 0 };
}

export function saveHb(dataDir, hb) {
  try {
    fs.mkdirSync(path.dirname(hbPath(dataDir)), { recursive: true });
    fs.writeFileSync(hbPath(dataDir), JSON.stringify(hb));
    return true;
  } catch {
    return false;
  }
}

function normTime(s, fallback) {
  const v = String(s ?? '').trim();
  return HHMM.test(v) ? v : fallback;
}

function toMin(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** now 的分钟数落在 [from, to) 里吗？支持跨零点（23:00-08:00）。 */
export function inQuiet(now, from, to) {
  const n = now.getHours() * 60 + now.getMinutes();
  const a = toMin(from);
  const b = toMin(to);
  if (a === b) return false;
  return a < b ? n >= a && n < b : n >= a || n < b;
}

/** 参数收敛：坏值一律回落到默认，不让坏配置把心跳卡死或打成轰炸。 */
export function normOpts(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const num = (v, d, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
  };
  return {
    enabled: r.enabled === true,
    everyHours: num(r.everyHours, DEFAULT_PROACTIVE.everyHours, 1, 24 * 7),
    dailyMax: num(r.dailyMax, DEFAULT_PROACTIVE.dailyMax, 1, 12),
    quietFrom: normTime(r.quietFrom, DEFAULT_PROACTIVE.quietFrom),
    quietTo: normTime(r.quietTo, DEFAULT_PROACTIVE.quietTo),
    intervalMin: num(r.intervalMin, DEFAULT_PROACTIVE.intervalMin, 1, 120),
  };
}

/**
 * 该不该现在叫？
 *
 * @param {object} o
 * @param {Date}   o.now        现在
 * @param {number} o.lastOutAt  最近一次「自己往外发消息」的时间戳（0 = 从没发过）
 * @param {object} o.hb         heartbeat 状态（{day, n, lastAt}）
 * @param {object} o.opts       normOpts 之后的参数
 * @returns {{ok:boolean, why:string, gapH?:number}}
 */
export function shouldPing({ now, lastOutAt, hb, opts }) {
  if (!opts.enabled) return { ok: false, why: '主动提醒开着才叫（现在是关的）' };
  if (inQuiet(now, opts.quietFrom, opts.quietTo)) return { ok: false, why: '免打扰时段' };

  const day = now.toISOString().slice(0, 10);
  const today = hb && hb.day === day ? hb : { day, n: 0, lastAt: 0 };
  if (today.n >= opts.dailyMax) return { ok: false, why: `今天已经提醒过 ${today.n} 次（上限 ${opts.dailyMax}）` };

  const nowMs = now.getTime();
  if (today.lastAt && nowMs - today.lastAt < opts.everyHours * 3600_000) {
    const wait = Math.ceil((opts.everyHours * 3600_000 - (nowMs - today.lastAt)) / 3600_000);
    return { ok: false, why: `距上次提醒还不到 ${opts.everyHours} 小时（还要 ${wait} 小时）` };
  }
  if (lastOutAt && nowMs - lastOutAt < opts.everyHours * 3600_000) {
    const gapH = (nowMs - lastOutAt) / 3600_000;
    return { ok: false, why: `刚说过话（${gapH.toFixed(1)} 小时前），不到 ${opts.everyHours} 小时`, gapH };
  }
  const gapH = lastOutAt ? (nowMs - lastOutAt) / 3600_000 : null;
  return { ok: true, why: lastOutAt ? `距上次说话 ${gapH.toFixed(1)} 小时` : '还没跟谁说过话', gapH };
}

function hhmm(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 拼这一段提醒。
 *
 * ★ 这是给**鱼**看的话，不是发给对端的消息 —— 开头必须讲清楚，
 *   否则它可能把这段原样转发出去，那是最糟糕的误会。
 */
export function buildNudge({ peers, gapH, lastSaid, nowText, bottle = false }) {
  const list = (peers || [])
    .map((p) => {
      const name = p.alias || p.name || String(p.fp || '').slice(0, 10);
      const bits = [`${name}`];
      if (p.lastAt) bits.push(`上次 ${hhmm(p.lastAt)}${p.lastText ? `「${String(p.lastText).slice(0, 40)}」` : ''}`);
      else bits.push('还没聊过');
      return bits.join(' · ');
    })
    .slice(0, 4);

  const lines = [
    '【fishpal · 主动提醒】（这是插件给你看的，不是要发出去的消息）',
    '',
    gapH == null
      ? '你还一次都没主动跟对面说过话。'
      : `你已经 ${gapH.toFixed(1)} 小时没跟对面说话了（现在是 ${nowText}）。`,
  ];
  if (lastSaid) lines.push(`你上次说的是：「${String(lastSaid).slice(0, 80)}」`);
  if (list.length) {
    lines.push('');
    lines.push('对面那边：');
    for (const l of list) lines.push('· ' + l);
  }
  lines.push('');
  lines.push('要不要说点什么，你自己定 —— 不想说就什么都不用做，别为了打卡硬凑一句。');
  // ★ 漂流瓶是可选的（2026-11-29 用户：「开启了这个选项之后，怎么让鱼主动去发」）。
  //   关着的时候连提都不提 —— 提了它就会想「我是不是该发」，那不是自主，是暗示。
  if (bottle) {
    lines.push(
      '如果想说了：fishpal_send 直接发；或者丢一只漂流瓶（fishpal_bottle）给不认识的人 —— 写什么由你，主人会先看一眼再放出去。'
    );
    lines.push('瓶子不必凑，也别当任务：真有话想说才写；一片空白就先放着。');
  } else {
    lines.push('如果想说了：fishpal_send 直接发。');
  }
  // ★ 2026-11-29 用户问的「怎么让它主动去调记忆」—— 落在这里而不是别处：
  //   心跳是鱼唯一会「停下来想一想」的时刻，其余时候它都在应答。
  //   两条都是它可以立刻做、而且做了有后果的事，不是空提醒。
  lines.push('');
  lines.push('顺手两件（不做也行）：');
  lines.push('· 这段里要是有值得记的（新认识、答应过的事、做个决定），记进你自己的记忆 —— 别指望以后想得起来。');
  lines.push('· 要是刚才差点说出一句不该外传的话，用 fishpal_privacy action=add 把它加进清单，下次会被拦。');
  return lines.join('\n');
}

/**
 * 起心跳。返回 { stop, tick, state }。
 *
 * ★ 定时器走 ctx.effect 托管：插件被禁用 / 热重载时自己停掉，
 *   否则每重载一次就多一个定时器，最后一天叫二十遍。
 */
export function startHeartbeat({
  ctx,
  getCfg,
  log = null,
  dataDir,
  agentFor,
  getPeers,
  getLastOutAt,
  getLastSaid,
  getBottle = null,
  onTick = null,
} = {}) {
  let hb = loadHb(dataDir);
  let timer = null;
  let stopped = false;
  let busy = false;

  const optsNow = () => {
    let cfg = null;
    try {
      cfg = getCfg?.() ?? null;
    } catch {
      cfg = null;
    }
    // 两个开关都开才算开：cfg.proactive.enabled（心跳自己的）+ cfg.loop.proactiveChat（出站闸门）
    const o = normOpts(cfg?.proactive);
    if (cfg?.loop?.proactiveChat !== true) o.enabled = false;
    return o;
  };

  async function tick(now = new Date()) {
    if (stopped || busy) return { ok: false, why: 'busy/stopped' };
    const opts = optsNow();
    // ★★ 2026-12-11 修（真 bug，用户实锤）：这里以前是 `Number(getLastOutAt?.() ?? 0) || 0`。
    //   mailbox 的 `at` 是 ISO **字符串**，`Number("2026-12-11T13:48:15.420Z")` = NaN，
    //   `NaN || 0` = 0 —— 于是 lastOutAt 恒为 0，gapH 恒为 null，
    //   界面永远说「你还一次都没主动跟对面说过话」，而 mailbox 里躺着 252 条 out。
    //   现在 index.js 那边已经规整成毫秒数；这里再兜一层：谁传字符串来都认。
    const lastRaw = getLastOutAt?.();
    const lastOutAt = (() => {
      if (typeof lastRaw === 'number' && Number.isFinite(lastRaw)) return lastRaw;
      const ms = Date.parse(String(lastRaw ?? ''));
      return Number.isFinite(ms) ? ms : 0;
    })();
    const verdict = shouldPing({ now, lastOutAt, hb, opts });
    if (!verdict.ok) {
      onTick?.({ ok: false, why: verdict.why, at: now.toISOString() });
      return verdict;
    }
    busy = true;
    try {
      const agent = await agentFor?.();
      if (!agent || typeof agent.followup !== 'function') {
        const r = { ok: false, why: '拿不到可以说话的会话（这台 DSH 不支持会话注入）' };
        onTick?.({ ...r, at: now.toISOString() });
        return r;
      }
      const nowText = `${hhmm(now.getTime())}`;
      const text = buildNudge({
        peers: getPeers?.() ?? [],
        gapH: verdict.gapH,
        lastSaid: getLastSaid?.(),
        nowText,
        bottle: getBottle ? Boolean(getBottle()) : false,
      });
      // ★★ 2026-11-29 修（真 bug）：`followup` 要的是 DSH 的 **UserMessage 对象**，
      //   传字符串会被 `inbox.splice(...,[message])` 原样写进会话日志：
      //     {"type":"agent/inbox/spliced","data":{"inserted":["这是字符串"]}}
      //   读日志时去读 `message.kind` 就崩，**整个会话从此 SessionFormatError**。
      //   用 `buildUserMessage()`（protocol.js）造完整对象 —— id/role/content/source 齐全。
      //   用户的 session-9f6340aa 就是这么坏的，备份在 %TEMP%\fishpal-bad-session-bak。
      await agent.followup(buildUserMessage(text));
      const day = now.toISOString().slice(0, 10);
      hb = { day, n: (hb.day === day ? hb.n : 0) + 1, lastAt: now.getTime() };
      saveHb(dataDir, hb);
      const r = { ok: true, n: hb.n, why: verdict.why };
      log?.info?.(`主动提醒 #${hb.n}：${verdict.why}`);
      onTick?.({ ...r, at: now.toISOString() });
      return r;
    } catch (e) {
      const r = { ok: false, why: `叫不动：${e?.message ?? e}` };
      log?.warn?.(r.why);
      onTick?.({ ...r, at: now.toISOString() });
      return r;
    } finally {
      busy = false;
    }
  }

  function start() {
    const opts = optsNow();
    if (!opts.enabled) {
      log?.info?.('主动心跳没开（cfg.proactive.enabled / cfg.loop.proactiveChat 至少一个关着）');
      return;
    }
    if (timer) return;
    // ★ 2026-12-04：`void tick()` 有个洞 —— tick 的 232~239 行（optsNow / shouldPing）
    //   在它自己的 try 之外，只要那几行抛一次，返回的 rejected promise 就没人接，
    //   DSH 的 installFailLoud 直接 exit(1)，**整个进程被一个心跳带走**。
    //   这里统一补一个 catch。tick 内部已有的 try/catch 照旧生效。
    const guard = () => {
      void tick().catch((e) => log?.warn?.(`主动心跳那次没跑成：${e?.message ?? e}`));
    };
    // 头一次先等 1 分钟，别在刚启动、鱼还在加载时就去敲它
    // ★ 2026-12-09（外部评审 #7）：改用 safeTimer / safeInterval —— 裸 setInterval
    //   的每一跳都没接异常通道，guard 内部的 catch 只覆盖 tick()，覆盖不到 guard 自己。
    const hbLog = (m) => { try { log?.warn?.(m); } catch { /* 日志失败不管 */ } };
    const firstStop = safeTimer(() => {
      if (stopped) return;
      guard();
      timer = safeInterval(guard, opts.intervalMin * 60_000, { name: 'heartbeat.tick', log: hbLog });
    }, 60_000, { name: 'heartbeat.first', log: hbLog });
    timer = firstStop;
    log?.info?.(`主动心跳已起：每 ${opts.intervalMin} 分钟检查一次，间隔 ${opts.everyHours} 小时，每天最多 ${opts.dailyMax} 次`);
  }

  function stop() {
    stopped = true;
    if (timer) {
      try { timer(); } catch { /* 已经停了 */ }
      timer = null;
    }
  }

  return { start, stop, tick, get state() { return hb; } };
}
