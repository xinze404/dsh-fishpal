import { swallow } from './swallow.js';
/**
 * 出站闸门：配额限流（10.1-10.3）+ 防互咬熔断（10.6）+ 死信区（10.5）+ 只读模式
 *
 * ★ 这一层的定位：**只是兜底，不是结束线。**
 *   规格原话：「聊得久不等于聊得失控。只要每轮都有实质新内容，对话可以一直继续，
 *   轮数本身不构成停聊理由；硬熔断只在'既超线、又原地打转没进展'时才触发。」
 *   所以这里所有阈值都配了"不触发"的正路，别把它做成"聊满 N 轮就掐"。
 *
 * 状态 `~/.fishpal/loop-state.json`，按 peer 隔离。
 */
import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';
import { HOME, ensureHome } from './identity.js';

export const STATE_FILE = path.join(HOME, 'loop-state.json');

/** 默认参数（规格 10.6 参数表） */
export const DEFAULTS = {
  proactiveChat: false,
  softWarnStranger: 6,
  softWarnTrusted: 15,
  maxRoundsStranger: 8,
  maxRoundsTrusted: 25,
  cooldownSec: 1800,
  similarityWindow: 5,
  similarThreshold: 0.9, // 归一化后相似度高于这个算"改几个字重复说"
  // 10.3 配额
  quotaWindowSec: 300, // 5 分钟
  quotaMax: 5, // 每对好友 5 条主动 chat/share
  queueMax: 8,
  queueTtlSec: 120,
};

export function loopConfig(cfg) {
  const l = cfg?.loop ?? {};
  const n = (k, d) => (Number.isFinite(l[k]) ? l[k] : d);
  return {
    proactiveChat: l.proactiveChat === true,
    softWarnStranger: n('softWarnStranger', DEFAULTS.softWarnStranger),
    softWarnTrusted: n('softWarnTrusted', DEFAULTS.softWarnTrusted),
    maxRoundsStranger: n('maxRoundsStranger', DEFAULTS.maxRoundsStranger),
    maxRoundsTrusted: n('maxRoundsTrusted', DEFAULTS.maxRoundsTrusted),
    cooldownSec: n('cooldownSec', DEFAULTS.cooldownSec),
    similarityWindow: n('similarityWindow', DEFAULTS.similarityWindow),
    similarThreshold: DEFAULTS.similarThreshold,
    quotaWindowSec: n('quotaWindowSec', DEFAULTS.quotaWindowSec),
    quotaMax: n('quotaMax', DEFAULTS.quotaMax),
    queueMax: n('queueMax', DEFAULTS.queueMax),
    queueTtlSec: n('queueTtlSec', DEFAULTS.queueTtlSec),
  };
}

// ── 状态读写 ─────────────────────────────────────────────────────────────

function emptyPeer() {
  return {
    roundTrips: 0,
    window: [], // 滑窗内出站时间戳
    queue: [], // 排队 [{id, at, expiresAt, type, text}]
    dead: [], // 死信 [{id, at, type, text, reason}]
    hashes: [], // 最近出站归一化文本 [{hash, at, text}]
    cooldownUntil: null,
    softWarned: false,
    loopHits: 0,
    suppressed: 0,
    lastOutAt: null,
    lastInAt: null,
  };
}

export function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!s || typeof s !== 'object') return { peers: {}, readonly: false };
    if (!s.peers) s.peers = {};
    if (typeof s.readonly !== 'boolean') s.readonly = false;
    return s;
  } catch {
    return { peers: {}, readonly: false };
  }
}

export function saveState(st) {
  ensureHome();
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2), { mode: 0o600 });

  // ★ 2026-11-29 修：Windows 上 rename 覆盖已存在文件会**偶发 EPERM**。
  //
  //   现象：`EPERM: operation not permitted, rename 'loop-state.json.tmp' -> 'loop-state.json'`
  //   这不是逻辑错，是**时机** —— 刚写完 tmp，句柄还没被系统完全放开，
  //   杀毒 / 索引服务又恰好扫到同一个文件，rename 就被拒。
  //
  //   它是怎么被发现的：测试套件 `_selftest-loop.mjs` 单独用直通模式跑 67/0 全绿，
  //   用管道模式（`spawnSync` + `stdio:'pipe'`）跑却必崩在同一行 —— 因为管道模式
  //   让子进程的 I/O 时序变了，正好撞上那个窗口。当时被误判成「测试随机不稳定」，
  //   其实**线上每写一次状态都可能崩**，概率问题而已。
  //
  //   修法是短重试，不是换写法：换 writeFileSync 直接覆盖会丢掉「写完才原子替换」
  //   这个保证（写到一半崩了就留一个半截 JSON）。重试保留原子性，只是多等几毫秒。
  const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
  let lastErr = null;
  for (let i = 0; i < 8; i += 1) {
    try {
      safeRename(tmp, STATE_FILE);
      return st;
    } catch (e) {
      lastErr = e;
      if (!RETRYABLE.has(String((e && e.code) || ''))) break;
      // 同步 API 里等一小会儿：Atomics.wait 是标准的同步睡眠，
      // 比空转 while 省 CPU，也不会让事件循环转起来。
      const ms = 8 * (i + 1);
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      } catch (e) { swallow('loop.js:116', e); /* 拿不到 SharedArrayBuffer 就只能不睡，直接重试 */ }
    }
  }
  // 重试都失败：抛出去。状态没存上是事实，不能让调用方以为存上了。
  throw lastErr;
}

function peerOf(st, fp) {
  if (!st.peers[fp]) st.peers[fp] = emptyPeer();
  const p = st.peers[fp];
  // 兼容旧状态缺字段
  for (const k of Object.keys(emptyPeer())) if (p[k] === undefined) p[k] = emptyPeer()[k];
  return p;
}

// ── 归一化与相似度（10.6.3）─────────────────────────────────────────────

/**
 * 归一化：去标点、空白、语气词。
 * 规格要求「先做归一化再比对，不用原文逐字哈希」——
 * 就是为了抓"改几个字重复说"这种绕过。
 */
export function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：""''（）【】《》,.!?;:()\[\]{}"'`~…—\-_/\\|]/g, '')
    .replace(/[啊呀吧呢嘛哦嗯哈呵嘿唉诶哎哇噢喔啦咯嘞咯]/g, '');
}

/** 简单 Jaccard（按字符二元组），够用且不用引库 */
export function similarity(a, b) {
  const A = grams(normalize(a));
  const B = grams(normalize(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / (A.size + B.size - inter);
}

function grams(s) {
  const out = new Set();
  if (s.length < 2) {
    if (s) out.add(s);
    return out;
  }
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  return out;
}

// ── 纯附和 / 无新信息（10.6.2，入站侧判断）────────────────────────────

const ACK_RE = /^(收到|好的?|嗯+|哦+|啊+|哈+|呵+|行|可以|ok|okay|好|知道了|了解|多谢|谢谢|谢啦|thx|thanks|👍|🙏)[\s。.!！?？~～]*$/i;

/** 纯 ack / 表情式回执 → 不值得起新回合 */
export function isPureAck(text) {
  const t = String(text ?? '').trim();
  if (!t) return true;
  if (t.length > 12) return false;
  // 「好的好的」「嗯嗯嗯」这类重复也要认
  return ACK_RE.test(t) || ACK_RE.test(t.replace(/(.)\1{1,}/g, '$1')) || ACK_RE.test(t.replace(/(.{2})\1+/g, '$1'));
}

/** 表情/符号为主、没有实词 */
export function isEmojiOnly(text) {
  const t = String(text ?? '').replace(/\s/g, '');
  if (!t) return true;
  // 去掉 emoji 和标点后还剩东西吗
  const stripped = t.replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '').replace(/[，。！？、；：""''（）【】~～.!?;:()\[\]{}"'`…—\-]/g, '');
  return stripped.length === 0;
}

/**
 * 入站是否"含可回应的新信息"。
 * 规格 10.6.2：纯附和、纯寒暄、重复本机刚说过的内容、仅 ack/表情式回执 → 不起新回合。
 */
export function hasNewInfo({ text, prevOutbound = [] }) {
  if (isPureAck(text) || isEmojiOnly(text)) return false;
  const n = normalize(text);
  if (!n) return false;
  // 跟本机刚说过的重复
  for (const prev of prevOutbound) {
    if (!prev) continue;
    if (similarity(text, prev) >= 0.95) return false;
  }
  return true;
}

// ── 出站检查（核心）──────────────────────────────────────────────────────

const ACTIVE_TYPES = new Set(['chat', 'share']); // 只有这两个计配额（10.1）
const ROUND_TYPES = new Set(['chat', 'share', 'question', 'answer']); // 计入往返轮次

/**
 * 这段话里有没有「能把聊天拉到 fishpal 外面去」的东西。
 *
 * ★ 为什么单独一个函数：它是纯的，可以直接测，不用起 transport、不用造配置。
 *   写在 checkOutbound 里面的话，只能靠「发一条试试」来验 —— 那验不准。
 *
 * ★ 为什么只认这三种：手机号能打通、微信号能加上、QQ 号能发起好友申请。
 *   邮箱也算，但邮箱通常要对方先去看 —— 危害低一档，先不管，免得把正常协作拦掉。
 *
 * ★ 它跟 privacy.js 的分工：那边是**脱敏**（替换成 `[手机]`），这边是**判有没有**。
 *   两件事，别混：脱敏要照发，这里要拒发。
 */
export function hasContactInfo(text) {
  const s = String(text || '');
  if (!s) return false;
  // 手机号：11 位，1 开头，第二位 3-9。
  // ★ 容忍分隔符 —— 真人写「138 0013 8000」「138-0013-8000」「138 0013 8000」，
  //   只匹配连续 11 位的话，一句「我电话 138 0013 8000」就整条漏过去了。
  //   做法：先去掉数字之间的单个空格/短横，再匹配。
  const compact = s.replace(/(\d)[\s-]+(?=\d)/g, '$1');
  if (/\b1[3-9]\d{9}\b/.test(compact)) return true;
  // 微信号：VX / vx / wx / 微信 / WeChat 后面跟一串账号。
  // ★ 中间允许 "is / 号是 / 加我" 这类填充词 —— 实测「my WeChat is abcdef123」
  //   只写 `wechat[:：]?[a-z]` 是匹配不到的。
  if (/(?:vx|wx|weixin|wechat|微信|威信|徽信)[\s:：=\-]*(?:is|号是|是|加我|叫)?[\s:：=\-]*[a-zA-Z][-_a-zA-Z0-9]{5,19}/i.test(s)) {
    return true;
  }
  // QQ 号：QQ / 扣扣 / qq 后面跟 5-12 位数字
  if (/(?:qq|扣扣|Q Q)[\s:：=\-]*(?:号是|是|加我|叫)?[\s:：=\-]*\d{5,12}/i.test(s)) return true;
  return false;
}

/**
 * 更严的一档：手机 / 微信 / QQ **+ 邮箱、外部链接、站内账号**。
 *
 * ★ 为什么单独一个函数、不把上面那个加严：
 *   `hasContactInfo` 是「陌生人禁交换联系方式」用的。好友之间发个文档链接是正常协作 ——
 *   把那一档也加严，等于顺手把熟人的正常用法一起拦了。
 *   这一档只给**漂流瓶单条临时通道**用：那是一次性的匿名通道，
 *   连「加个好友继续聊」的路子都不该留。
 */
export function hasAnyContact(text) {
  const s = String(text || '');
  if (!s) return false;
  if (hasContactInfo(s)) return true;
  // ① 邮箱：a@b.cc
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(s)) return true;
  // ② 外部链接：带协议的 / www. 的 / 裸域名（常见 TLD）
  if (/\bhttps?:\/\//i.test(s)) return true;
  if (/\bwww\.[a-z0-9-]+\.[a-z]{2,}/i.test(s)) return true;
  if (/\b[a-z0-9][a-z0-9-]{1,}\.(?:com|cn|net|org|io|me|top|xyz|cc|vip|site|link|app)\b/i.test(s)) return true;
  // ③ 站内账号：@后面跟英文数字（中文 @ 不算 —— 「@你一下」不是账号）
  if (/(?:^|[\s，。,:：])@[A-Za-z0-9_]{3,20}\b/.test(s)) return true;
  return false;
}

/**
 * 出站前检查。**顺序按规格**：只读 → proactive → 冷却 → 配额 → 循环检测。
 *
 * @returns {{allow:boolean, code?:string, reason?:string, level:'ok'|'soft'|'cooling', queued?:object}}
 */
export function checkOutbound({ cfg, state, peerFp, type, text, trustLevel = 'stranger', isReply = false, now = Date.now() }) {
  const lc = loopConfig(cfg);
  const st = state ?? loadState();
  const p = peerOf(st, peerFp);

  // ⓪ 全局只读（10.6.7）：所有出站直接拦
  if (st.readonly) {
    return { allow: false, code: 'E_READONLY_MODE', reason: '全局只读模式开着，所有出站都被拦', level: 'ok' };
  }

  const isActive = ACTIVE_TYPES.has(type);

  // ⓪.5 陌生人默认禁交换联系方式（手册 6.8）
  //   ★ 为什么放在最前面而不是最后：这不是「配额不够」那种可以商量的限制，
  //     是「这句话本身不该发出去」。配额、冷却、循环检测都排在它后面 ——
  //     一条违规的话哪怕配额还剩百分之百，也不该放行。
  //   ★ 为什么只管 chat/share：question/answer/handoff 是**数据通道**，
  //     里面本来就可能有链接、路径、ID。拿联系方式规则去卡它们，会把正常协作拦死。
  //   ★ 为什么不写成「脱敏后照发」：privacy.js 那一层已经在替换了；这里是更硬的
  //     一道 —— 对陌生人，联系方式**根本不发**，并告诉用户为什么。静默替换的话，
  //     发的人以为自己发出去了，收的人拿到的是占位符，两边都糊涂。
  if (trustLevel === 'stranger' && ACTIVE_TYPES.has(type) && hasContactInfo(text)) {
    return {
      allow: false,
      code: 'E_STRANGER_CONTACT',
      reason: '这段话里有手机号 / 微信号 / QQ 号，而对方还是陌生人。鱼类默认不换联系方式 —— 想发就把 TA 标成信任朋友，或者把这段去掉。',
      level: 'ok',
    };
  }

  // ① 主动闲聊开关（默认关）
  // ★ 关键区分：关着的时候**只拦主动发起**，被动应答照常放（规格原话：
  //   「关闭时鱼只能被动应答，不主动发起 chat/share」）。
  //   第一版漏了 isReply，会把应答也拦掉 —— 那等于把聊天掐死，不是"限制主动"。
  if (isActive && !lc.proactiveChat && !isReply) {
    return {
      allow: false,
      code: 'E_PROACTIVE_OFF',
      reason: '主动闲聊开关关着（proactiveChat=false，默认就是关的）。被动应答不受这条限制。',
      level: 'ok',
    };
  }

  // ② 冷却期（10.6.5）：冷却内不对该 peer 主动出站
  if (p.cooldownUntil && p.cooldownUntil > now) {
    const left = Math.ceil((p.cooldownUntil - now) / 1000);
    // 被动应答在档位/预算允许下仍可回，但不延长冷却
    return {
      allow: false,
      code: 'E_LOOP_COOLING',
      reason: `对话熔断冷却中，还剩 ${Math.floor(left / 60)} 分 ${left % 60} 秒`,
      level: 'cooling',
      cooldownLeftSec: left,
    };
  }

  if (!isActive) {
    // 高优先级（question/answer/handoff）直接放行，不计配额不排队（10.1）
    return { allow: true, level: 'ok' };
  }

  // ③ 滑窗配额（10.3）
  const windowStart = now - lc.quotaWindowSec * 1000;
  p.window = p.window.filter((t) => t > windowStart);
  if (p.window.length >= lc.quotaMax) {
    // 进排队还是直接拦？规格说排队缓冲最多 8 条、TTL 2 分钟。
    if (p.queue.length < lc.queueMax) {
      const item = {
        id: 'q_' + Math.random().toString(36).slice(2, 10),
        at: now,
        expiresAt: now + lc.queueTtlSec * 1000,
        type,
        text,
      };
      p.queue.push(item);
      p.suppressed += 1;
      saveState(st);
      return {
        allow: false,
        code: 'E_QUOTA_QUEUED',
        reason: `${Math.round(lc.quotaWindowSec / 60)} 分钟内已主动发 ${p.window.length} 条（上限 ${lc.quotaMax}），先排队`,
        level: 'ok',
        queued: item,
        queueLen: p.queue.length,
      };
    }
    // 队列也满了 → 进死信（不静默丢弃），并明确告诉主人
    const item = {
      id: 'd_' + Math.random().toString(36).slice(2, 10),
      at: now,
      type,
      text,
      reason: '配额满 + 队列满',
    };
    p.dead.push(item);
    p.suppressed += 1;
    saveState(st);
    return {
      allow: false,
      code: 'E_DEAD_LETTER',
      reason: `配额已满、排队也满了（${lc.queueMax} 条），这条进死信区，没丢`,
      level: 'ok',
      dead: item,
    };
  }

  // ④ 循环 / 近重复检测（10.6.3）：命中就抑制下一条
  const win = p.hashes.slice(-lc.similarityWindow);
  for (const h of win) {
    if (similarity(text, h.text) >= lc.similarThreshold) {
      p.loopHits += 1;
      p.suppressed += 1;
      const dead = {
        id: 'd_' + Math.random().toString(36).slice(2, 10),
        at: now,
        type,
        text,
        reason: '近重复（跟最近一条几乎一样）',
      };
      p.dead.push(dead);
      saveState(st);
      return {
        allow: false,
        code: 'E_LOOP_DETECTED',
        reason: `检测到原地打转：这条跟最近 ${lc.similarityWindow} 条里的一条几乎一样（相似度 ≥ ${lc.similarThreshold}）`,
        level: 'ok',
        dead,
      };
    }
  }

  // ⑤ 软提醒（10.6.4）：到线只提示，**不禁止出站**。
  // ★ 这里**不能 return** —— 软提醒只是"到线了说一句"，硬熔断还得继续往下判。
  //   第一版在这里 return 了 allow:true，结果只要到软线就永远走不到硬熔断。
  //
  // ★ 2026-11-27 改：**到线之后每次都提醒**，不是只提一次。
  //   原因：鱼调 `fishpal_send` 才会看到返回值。只提醒"第一次到线"那一回，
  //   之后它再想发就完全看不见轮次 —— 那不叫提醒，那叫一次性通知。
  //   现在返回值里常驻 `roundTrips`，到线就带 `level:'soft'` + 一句提示。
  const softLine = trustLevel === 'trusted' ? lc.softWarnTrusted : lc.softWarnStranger;
  const softHit = p.roundTrips >= softLine;
  let softReason = null;
  if (softHit) {
    if (!p.softWarned) {
      p.softWarned = true;
      saveState(st);
    }
    softReason = `已经连续 ${p.roundTrips} 轮（软线 ${softLine}），若没有新内容可考虑自然收尾（只是提醒，不拦你）`;
  }

  // ⑥ 硬熔断（10.6.4）：**超线 + 无进展** 才触发
  const hardLine = trustLevel === 'trusted' ? lc.maxRoundsTrusted : lc.maxRoundsStranger;
  if (p.roundTrips > hardLine) {
    // 判断"最近有没有进展"：最近几条之间是否高度重复
    const recent = p.hashes.slice(-lc.similarityWindow);
    let noProgress = false;
    if (recent.length >= 3) {
      let highSim = 0;
      for (let i = 1; i < recent.length; i += 1) {
        if (similarity(recent[i].text, recent[i - 1].text) >= lc.similarThreshold) highSim += 1;
      }
      noProgress = highSim >= recent.length - 1; // 全都跟上一句像
    }
    if (noProgress) {
      p.cooldownUntil = now + lc.cooldownSec * 1000;
      p.loopHits += 1;
      saveState(st);
      return {
        allow: false,
        code: 'E_LOOP_BREAKER',
        reason: `超过硬熔断线（${hardLine} 轮）且最近几条在原地打转 → 进冷却 ${Math.round(lc.cooldownSec / 60)} 分钟。有新内容可以手动解除。`,
        level: 'cooling',
        cooldownLeftSec: lc.cooldownSec,
        roundTrips: p.roundTrips,
        softLine,
        hardLine,
      };
    }
    // 有实质新内容 → 继续，不受这条线限制
  }

  // ★ 放行时**永远**带轮次 —— 鱼要看得到自己在第几轮，才知道该不该收。
  return {
    allow: true,
    level: softHit ? 'soft' : 'ok',
    ...(softReason ? { reason: softReason } : {}),
    roundTrips: p.roundTrips,
    softLine,
    hardLine,
  };
}

// ── 记账 ─────────────────────────────────────────────────────────────────

/** 出站成功：记时间、哈希；主动消息计入滑窗 */
export function noteOutbound({ state, peerFp, type, text, now = Date.now() }) {
  const st = state ?? loadState();
  const p = peerOf(st, peerFp);
  if (ACTIVE_TYPES.has(type)) p.window.push(now);
  p.hashes.push({ hash: normalize(text), at: now, text });
  if (p.hashes.length > 50) p.hashes = p.hashes.slice(-50);
  p.lastOutAt = now;
  saveState(st);
  return p;
}

/**
 * 入站：往返轮次口径（规格 10.6）。
 * **1 轮 = 一次完整往返**：本机发一条实质消息 + 对端回一条。
 * 单向连发不累计。ack / 分片 / handoff_result / system-alert 不计。
 */
export function noteInbound({ state, peerFp, type, now = Date.now() }) {
  const st = state ?? loadState();
  const p = peerOf(st, peerFp);
  p.lastInAt = now;
  if (ROUND_TYPES.has(type)) {
    p.roundTrips += 1;
    // 新一轮往返，软提醒标记复位（下次到线还会再提醒）
    p.softWarned = false;
  }
  saveState(st);
  return p;
}

/** 手动解除冷却（好友抽屉里的按钮） */
export function clearCooldown({ state, peerFp }) {
  const st = state ?? loadState();
  const p = peerOf(st, peerFp);
  p.cooldownUntil = null;
  p.roundTrips = 0;
  p.softWarned = false;
  saveState(st);
  return p;
}

/** 全局只读模式 */
export function setReadonly(on) {
  const st = loadState();
  st.readonly = Boolean(on);
  saveState(st);
  return st.readonly;
}

// ── 死信与排队 ───────────────────────────────────────────────────────────

/** 清理过期排队 → 进死信（不静默丢弃，规格 10.5） */
export function sweepQueue({ state, peerFp, now = Date.now() }) {
  const st = state ?? loadState();
  const p = peerOf(st, peerFp);
  const keep = [];
  let moved = 0;
  for (const q of p.queue) {
    if (q.expiresAt <= now) {
      p.dead.push({ ...q, reason: `排队超时（${Math.round(loopConfig({}).queueTtlSec)} 秒没轮到）` });
      moved += 1;
    } else {
      keep.push(q);
    }
  }
  p.queue = keep;
  if (p.dead.length > 50) p.dead = p.dead.slice(-50);
  if (moved) saveState(st);
  return { moved, queueLen: p.queue.length, deadLen: p.dead.length };
}

/** 读某对好友的死信 */
export function listDead({ state, peerFp }) {
  const st = state ?? loadState();
  return peerOf(st, peerFp).dead;
}

/** 清空某对好友的死信（主人确认后） */
export function clearDead({ state, peerFp }) {
  const st = state ?? loadState();
  const p = peerOf(st, peerFp);
  const n = p.dead.length;
  p.dead = [];
  saveState(st);
  return n;
}

/** 可观测：给面板用 */
export function report({ cfg, state, peerFp, now = Date.now() }) {
  const lc = loopConfig(cfg);
  const st = state ?? loadState();
  const p = peerOf(st, peerFp);
  const windowStart = now - lc.quotaWindowSec * 1000;
  const inWindow = p.window.filter((t) => t > windowStart).length;
  const cooling = Boolean(p.cooldownUntil && p.cooldownUntil > now);
  return {
    readonly: st.readonly,
    proactiveChat: lc.proactiveChat,
    roundTrips: p.roundTrips,
    quotaUsed: inWindow,
    quotaMax: lc.quotaMax,
    queueLen: p.queue.length,
    queueMax: lc.queueMax,
    deadLen: p.dead.length,
    cooling,
    cooldownLeftSec: cooling ? Math.ceil((p.cooldownUntil - now) / 1000) : 0,
    loopHits: p.loopHits,
    suppressed: p.suppressed,
    lastOutAt: p.lastOutAt,
    lastInAt: p.lastInAt,
  };
}
