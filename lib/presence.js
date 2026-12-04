// 在线状态 —— 只管「对面 DSH 进程在不在」，不管「鱼回不回话」。
//
// ★ 2026-11-30 晚，用户提的第一版方案是「启动时发探活，对方回信就算在线」，
//   然后他自己指出了漏洞：「万一对方收到了没回，显示却是不在线」。
//   对，而且更糟 ——「不回」至少有三种原因，只有一种是不在线：
//     ① DSH 开着，鱼在忙别的事   → 在线
//     ② DSH 开着，鱼睡了/潜水     → 在线
//     ③ DSH 关了                 → 离线
//   三种里两种是「在线但不回」。用「回没回」判在线，错的那一侧比对的还多。
//
// 所以分成三层，本文件只管第一层：
//   ① 连接层（本文件）  对面 DSH 在不在      ← 「在线」只由这一层决定
//   ② 活跃层            最近一次真收到消息   ← 「多久没说话」，index.js 用 lastAt
//   ③ 送达层            我发的对方收到没     ← 已有 ACK 机制
//
// 实现靠 MQTT 的两件原生能力（不新增协议）：
//   · 连上时往 presenceTopic(fp) 发 {"online":true}，带 retain —— broker 存住最新状态
//   · 连接时把 {"online":false} 注册成遗嘱（will）—— 异常掉线由 broker 代发
//   · 正常关闭要自己发一次 false（正常退出会发 DISCONNECT，broker 就不发遗嘱了）
//
// 四态，不是一个绿点。第四个「不知道」很重要：
//   从没收到过任何状态时显示离线，是最容易骗人的一种 —— 那只是「我还没见过它」。

export const STATE = {
  ONLINE: 'online', // 收到 online:true，且还新鲜
  AWAY: 'away', // 收到过 online:true，但太久没更新（可能断了、遗嘱还没来）
  OFFLINE: 'offline', // 收到 online:false（遗嘱或正常关闭）
  UNKNOWN: 'unknown', // 从没收到过它的任何状态 —— 不猜
};

/** 超过这么久没收到 online:true，就从 ONLINE 降成 AWAY。 */
export const STALE_MS = 10 * 60_000;

/** 一条状态多久算「刚播的」—— 超过就别拿它往外说。 */
export const FRESH_MS = 2 * 60_000;

/**
 * ★ 惰性探测（用户 2026-11-30 晚定的方案，比「一直发心跳」省得多）：
 *   平时一条都不发；只有「界面还亮着在线、但其实很久没有新证据」时才探一次。
 *   探的时候插件层直接回 pong，不进会话、不唤醒模型 —— 鱼在睡也能回。
 */
export const PROBE = {
  /** 距上次确认超过这么久才探（用户原话：不要太频繁） */
  AFTER_MS: 5 * 60_000,
  /** 发出去之后等多久算没回 */
  TIMEOUT_MS: 8_000,
  /** 一天最多探几次（对面一直不回时别刷） */
  MAX_PER_DAY: 20,
};

export function presenceTopic(fp) {
  return 'fishpal/presence/' + String(fp || '').replace(/[^A-Za-z0-9_-]/g, '');
}

/** presence topic 反解出 fp（订阅 presence/+ 时用）。不是这个形状就返回 null。 */
export function fpFromTopic(topic) {
  const m = /^fishpal\/presence\/([A-Za-z0-9_-]+)$/.exec(String(topic || ''));
  return m ? m[1] : null;
}

export function buildPacket(fp, online, ts) {
  return JSON.stringify({ fp: String(fp || ''), online: !!online, ts: Number(ts) || 0 });
}

/**
 * 解包一条 presence 报文。不是 presence 报文就返回 null —— 上层据此跳过，
 * 不要「解析失败当离线」（那会把别人的普通消息误判成掉线）。
 */
export function parsePacket(raw) {
  let p = null;
  try {
    p = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!p || typeof p !== 'object') return null;
  if (typeof p.fp !== 'string' || !p.fp) return null;
  if (typeof p.online !== 'boolean') return null;
  return { fp: p.fp, online: p.online, ts: Number(p.ts) || 0 };
}

export function createPresence({ now = () => Date.now() } = {}) {
  /** fp -> { online, ts } —— ts 是「我们收到它的时间」，不是报文里自称的时间。
   *  ★ 用收到时间而不是报文时间：报文里的 ts 是对方的钟，两台机器的钟不保证对得上；
   *    拿它算「多久没更新」会被时钟漂移骗。 */
  const seen = new Map();

  /** fp -> { id, at } —— 正在探、还没回的那些 */
  const probes = new Map();
  /**
   * ★ 收到过 pong 的 fp =「对方认 ping」。
   *   这一条是整个探测的**安全阀**：老版本收到不认识的 type 直接丢，
   *   要是不分青红皂白「没回 pong 就判离线」，所有旧版本好友都会被显示成离线。
   */
  const pongCapable = new Set();
  let dayKey = '';
  let dayCount = 0;

  function dayOf(ms) {
    const d = new Date(Number(ms) || now());
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  }

  function note(fp, online, atMs) {
    if (!fp) return null;
    const ts = Number(atMs) || now();
    const cur = seen.get(fp);
    // 旧报文本不该盖掉新报文：retain 重放时可能先给你一条很旧的。
    if (cur && ts < cur.ts) return cur;
    const entry = { online: !!online, ts };
    seen.set(fp, entry);
    return entry;
  }

  /** 收一条原始报文（订阅 presence/+ 时直接扔进来）。返回解出来的内容或 null。 */
  function ingest(raw, atMs) {
    const p = parsePacket(raw);
    if (!p) return null;
    note(p.fp, p.online, atMs);
    return p;
  }

  function entryOf(fp) {
    return seen.get(String(fp || '')) || null;
  }

  /**
   * 四态判定。★ 这是整个功能唯一该被信任的判据，所以单独一个纯函数。
   * 注意它**不看** messages / lastAt / 对方回没回话 —— 那些属于活跃层。
   */
  function stateOf(fp, atMs) {
    const e = entryOf(fp);
    if (!e) return STATE.UNKNOWN;
    if (e.online === false) return STATE.OFFLINE;
    const age = (Number(atMs) || now()) - e.ts;
    return age > STALE_MS ? STATE.AWAY : STATE.ONLINE;
  }

  /** 一条状态新鲜不新鲜（界面上给「多久前确认的」用）。 */
  function freshOf(fp, atMs) {
    const e = entryOf(fp);
    if (!e) return false;
    return (Number(atMs) || now()) - e.ts <= FRESH_MS;
  }

  function snapshot() {
    const out = {};
    for (const [fp, e] of seen) out[fp] = { online: e.online, ts: e.ts };
    return out;
  }

  /**
   * 现在该不该探一次？
   * ★ 只在「还亮着在线、但已经很久没有新证据」时才探 —— 平时一条都不发。
   *   已经判离线的不用探（人家明说了不在），正在探的也别叠。
   */
  function due(fp, atMs) {
    const at = Number(atMs) || now();
    const key = String(fp || '');
    const e = seen.get(key);
    // ★ 2026-12-04（用户：「在线，所有人都是灰的，不管他在不在」）：
    //   以前这里是 `if (!e || e.online === false) return { due: false }` ——
    //   **`!e`（从没收到过任何状态）也被判成「不探」**。于是死锁：
    //   从没收到过 → 不主动问 → 永远收不到 → 永远是 unknown（那个空心灰圈）。
    //   对方即使在线，只要它没主动播报过（老版本、或刚上线还没发），
    //   这边就永远灰着 —— 用户看到的就是「不管他在不在都是灰的」。
    //
    //   现在拆开：明确说了离线（online === false）才不探；
    //   **从没收到过也要问一次**（下面有 MAX_PER_DAY 兜底，不会变成刷屏）。
    if (e && e.online === false) return { due: false, reason: 'offline' };
    if (probes.has(key)) return { due: false, reason: 'in-flight' };
    // 只有「见过且还新鲜」才按住；没见过就没有 ts 可比，直接进到探测
    if (e && at - e.ts < PROBE.AFTER_MS) return { due: false, reason: 'fresh' };
    if (dayOf(at) !== dayKey) {
      dayKey = dayOf(at);
      dayCount = 0;
    }
    if (dayCount >= PROBE.MAX_PER_DAY) return { due: false, reason: 'daily-cap' };
    return { due: true, reason: e ? 'stale' : 'never-seen' };
  }

  /** 记一条「已经发出去了」—— 计数和超时结算都靠它。 */
  function markProbe(fp, id, atMs) {
    const at = Number(atMs) || now();
    if (dayOf(at) !== dayKey) {
      dayKey = dayOf(at);
      dayCount = 0;
    }
    dayCount += 1;
    probes.set(String(fp), { id: String(id || at), at });
  }

  /** 收到 pong：对方活着，而且从此知道它认 ping。 */
  function markPong(fp, atMs) {
    const key = String(fp || '');
    if (!key) return;
    pongCapable.add(key);
    probes.delete(key);
    note(key, true, atMs);
  }

  /**
   * 结算超时的探测。★ 两种结果必须分开，这是整件事最要紧的一处：
   *   · 对方以前回过 pong（认 ping）→ 这次没回 = 真不在 → 判离线
   *   · 从没回过 pong（可能旧版本不认）→ **不知道**，只降 AWAY，绝不判离线
   */
  function tick(atMs) {
    const at = Number(atMs) || now();
    const settled = [];
    for (const [key, p] of [...probes]) {
      if (at - p.at < PROBE.TIMEOUT_MS) continue;
      probes.delete(key);
      const supported = pongCapable.has(key);
      if (supported) note(key, false, at);
      settled.push({ fp: key, supported, verdict: supported ? STATE.OFFLINE : STATE.AWAY });
    }
    return settled;
  }

  function probeCapable(fp) {
    return pongCapable.has(String(fp || ''));
  }

  function pendingProbe(fp) {
    return probes.get(String(fp || '')) || null;
  }

  function clear() {
    seen.clear();
    probes.clear();
    pongCapable.clear();
  }

  return {
    note,
    ingest,
    entryOf,
    stateOf,
    freshOf,
    snapshot,
    clear,
    // ── 惰性探测 ──────────────────────────────────────────────────────────
    due,
    markProbe,
    markPong,
    tick,
    probeCapable,
    pendingProbe,
  };
}
