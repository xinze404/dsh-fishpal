/**
 * 保护模式（陌生人防护）+ 交互档位（规格 6.3 / 6.4 / 6.5）。
 *
 * 一句话：**新配对的好友默认是陌生人，它的消息不该直接喂给鱼。**
 * 在主人点「同意阅读」之前，鱼读不到陌生人的任何内容。
 *
 * 三层判断，顺序不能换（保护模式 > 档位 > 具体类型）：
 *   1. 拉黑 → 直接拒
 *   2. 信任级别（stranger / trusted）
 *   3. 交互档位（chat-only / advise）
 */
import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';
import os from 'node:os';

const HOME = () => process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
const FRIENDS_FILE = () => path.join(HOME(), 'friends.json');
const QUARANTINE_FILE = () => path.join(HOME(), 'quarantine.jsonl');

/** 信任级别。stranger = 保护模式 ON，新人默认。 */
export const TRUST = { STRANGER: 'stranger', TRUSTED: 'trusted' };

/** 交互档位。出厂 chat-only，advise 要主人手动开。 */
export const LEVEL = { CHAT_ONLY: 'chat-only', ADVISE: 'advise' };

/** 保护模式 ON 时允许出站的消息类型。 */
const GUARD_OUTBOUND = new Set(['chat', 'share']);
/** chat-only 档位下允许的消息类型。 */
const CHAT_ONLY_TYPES = new Set(['chat', 'share']);
/** 不走会话注入、只留元数据的类型（handoff 只留元数据）。 */
const METADATA_ONLY = new Set(['handoff']);

const EMPTY_FRIENDS = () => ({ version: 1, peers: {} });

// ── friends.json ──────────────────────────────────────────────────────────

export function loadFriends() {
  try {
    const raw = fs.readFileSync(FRIENDS_FILE(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return EMPTY_FRIENDS();
    if (!parsed.peers || typeof parsed.peers !== 'object') parsed.peers = {};
    return { version: parsed.version ?? 1, peers: parsed.peers };
  } catch {
    return EMPTY_FRIENDS();
  }
}

export function saveFriends(friends) {
  const file = FRIENDS_FILE();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(friends, null, 2), 'utf8');
  safeRename(tmp, file); // 原子替换：tmp 写完再改名，不会留半个文件
}

/**
 * 取一个 peer 的条目。**没有条目 = 陌生人的默认值**，这一步不能省 ——
 * 新配对的 peer 在 friends.json 里还不存在，不能因此当成信任。
 */
export function peerEntry(friends, fp) {
  const e = friends?.peers?.[fp] ?? {};
  return {
    trustLevel: e.trustLevel === TRUST.TRUSTED ? TRUST.TRUSTED : TRUST.STRANGER,
    level: e.level === LEVEL.ADVISE || e.level === LEVEL.CHAT_ONLY ? e.level : null,
    blocked: e.blocked === true,
    note: typeof e.note === 'string' ? e.note : '',
  };
}

/** 保护模式是否开启。陌生人 = 开。 */
export function guardModeOn(friends, fp) {
  return peerEntry(friends, fp).trustLevel === TRUST.STRANGER;
}

/** 有效档位：好友级覆盖优先，否则全局默认，再否则 chat-only。 */
export function effectiveLevel(cfg, friends, fp) {
  const own = peerEntry(friends, fp).level;
  if (own) return own;
  const global = cfg?.interactionLevel;
  return global === LEVEL.ADVISE ? LEVEL.ADVISE : LEVEL.CHAT_ONLY;
}

// ── 出站判断 ──────────────────────────────────────────────────────────────

/**
 * 能不能发。
 * @returns {{ok:boolean, code?:string, why?:string}}
 */
export function checkOutbound({ cfg, friends, peerFp, type }) {
  const entry = peerEntry(friends, peerFp);
  if (entry.blocked) {
    return { ok: false, code: 'E_BLOCKED', why: '你把这个好友拉黑了' };
  }
  // ① 保护模式先于档位（规格 6.3：stranger 下 advise 也不放宽）
  if (entry.trustLevel === TRUST.STRANGER && !GUARD_OUTBOUND.has(type)) {
    return {
      ok: false,
      code: 'E_GUARD_MODE',
      why: `陌生人只能收 chat/share，${type} 要先把 TA 标成信任朋友`,
    };
  }
  // ② 档位
  const level = effectiveLevel(cfg, friends, peerFp);
  if (level === LEVEL.CHAT_ONLY && !CHAT_ONLY_TYPES.has(type)) {
    return {
      ok: false,
      code: 'E_LEVEL_RESTRICTED',
      why: `当前档位 chat-only，${type} 要切到 advise 才发得出去`,
    };
  }
  return { ok: true };
}

// ── 入站判断 ──────────────────────────────────────────────────────────────

/**
 * 这条消息进来怎么处理。
 * @param {object} o
 * @param {boolean} o.isSelfInvitedAnswer 是否在回应本机主动发出的 question
 * @returns {{action:'inject'|'quarantine'|'reject', code?:string, why?:string}}
 */
export function checkInbound({ cfg, friends, peerFp, type, isSelfInvitedAnswer = false }) {
  const entry = peerEntry(friends, peerFp);
  if (entry.blocked) {
    return { action: 'reject', code: 'E_BLOCKED', why: '对方已被拉黑' };
  }
  // ⓪ 漂流瓶一律先进隔离区（手册 6.4：fish 起草 → 主人审阅 → 放行）。
  //
  // ★ 这条**故意放在保护模式之前**，也就是"连信任好友的瓶子也要审"。
  //   理由：瓶子是匿名发的（bp_ 身份），正文里没有可核对的身份线索，
  //   而且它想干的事就是"让对面的人看见一段没人担保的话"。
  //   信任级别管的是"这条鱼会不会害我"，管不了"这只瓶子是谁写的"。
  //   走 inject 就等于把审阅权让给了发瓶子那一侧 —— 那和手册是反的。
  if (type === 'bottle' || type === 'bottle_reply') {
    return {
      action: 'quarantine',
      code: 'E_BOTTLE_REVIEW',
      why:
        type === 'bottle'
          ? `漂流瓶（来自 ${peerFp.slice(0, 12)}…）先进隔离区，等你放行`
          : `漂流瓶的单条回复（来自 ${peerFp.slice(0, 12)}…）先进隔离区，等你放行`,
    };
  }
  // ① 保护模式：陌生人一律先进隔离区
  //    例外只有一种 —— 回应本机主动 question 的 answer（自邀回复），按常规路由放行
  if (entry.trustLevel === TRUST.STRANGER) {
    if (type === 'answer' && isSelfInvitedAnswer) {
      return { action: 'inject', code: 'auto-released', why: '自邀回复，按常规路由放行' };
    }
    return {
      action: 'quarantine',
      code: 'E_GUARD_MODE',
      why: `陌生人（${peerFp.slice(0, 12)}…）的 ${type}，等你审阅`,
    };
  }
  // ② 信任朋友：按档位过滤
  const level = effectiveLevel(cfg, friends, peerFp);
  if (level === LEVEL.CHAT_ONLY && !CHAT_ONLY_TYPES.has(type)) {
    return {
      action: 'reject',
      code: 'E_LEVEL_RESTRICTED',
      why: `档位 chat-only，不收 ${type}`,
    };
  }
  // ③ handoff 只留元数据
  if (METADATA_ONLY.has(type)) {
    return { action: 'quarantine', code: 'handoff-meta', why: 'handoff 只留元数据' };
  }
  return { action: 'inject' };
}

// ── 隔离区 ────────────────────────────────────────────────────────────────

/**
 * 隔离消息的状态（规格 6.4）：
 *   quarantined  待审
 *   auto-released 自邀回复自动放行（落信箱留痕，不进隔离区）
 *   released     主人同意阅读
 *   archived     主人拒绝阅读
 */
export const QSTATE = {
  PENDING: 'quarantined',
  RELEASED: 'released',
  ARCHIVED: 'archived',
  // ★ 过期归档（规格 11.5「隔离区老化」）：待审太久没人管，自动归档。
  //   和 archived 分开记 —— archived 是「主人主动拒绝」，expired 是「没人顾得上」。
  //   混成一个，以后就分不清是主人判过还是系统替人判的。
  EXPIRED: 'expired',
};

/** 追加一条待审消息。原文落盘，鱼读不到。 */
export function quarantineMessage(msg) {
  const file = QUARANTINE_FILE();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rec = {
    at: new Date().toISOString(),
    state: QSTATE.PENDING,
    id: msg.id,
    type: msg.type,
    from: msg.from,
    text: typeof msg.text === 'string' ? msg.text : '',
    threadId: msg.thread_id ?? null,
    replyTo: msg.reply_to ?? null,
    seq: msg.seq,
  };
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
  return rec;
}

/** 读全部隔离记录（最新在前）。文件坏了跳过坏行，不整个崩。 */
export function listQuarantine({ state = null, limit = 200 } = {}) {
  let raw = '';
  try {
    raw = fs.readFileSync(QUARANTINE_FILE(), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const r = JSON.parse(s);
      if (state && r.state !== state) continue;
      out.push(r);
    } catch {
      // 坏行跳过 —— 一行坏了不该让整个信箱看不见
    }
  }
  return out.reverse().slice(0, limit);
}

/** 改一条隔离记录的状态。返回改后的记录，找不到返回 null。 */
export function setQuarantineState(id, nextState) {
  const file = QUARANTINE_FILE();
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split('\n');
  let hit = null;
  const kept = [];
  for (const line of lines) {
    const s = line.trim();
    if (!s) {
      kept.push(line);
      continue;
    }
    let rec;
    try {
      rec = JSON.parse(s);
    } catch {
      kept.push(line); // 坏行原样留着，不因为改一条就丢掉别的
      continue;
    }
    // 只改第一条匹配的：同 id 理论上唯一，但真出现重复也不该全改
    if (!hit && rec.id === id) {
      rec.state = nextState;
      rec.decidedAt = new Date().toISOString();
      hit = rec;
    }
    kept.push(JSON.stringify(rec));
  }
  if (!hit) return null;
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, kept.join('\n'), 'utf8');
  safeRename(tmp, file);
  return hit;
}

/** 待审条数 —— 给状态工具和红点用。 */
export function pendingCount() {
  return listQuarantine({ state: QSTATE.PENDING, limit: 10000 }).length;
}

/**
 * 隔离区老化（规格 11.5）：待审超过 N 天的自动归档。
 *
 * ★ 只动 `quarantined`（待审）的，已经 released / archived 的一个不碰 ——
 *   主人已经表过态的东西，不该被"过期"再改一次。
 * ★ 过期 ≠ 主人拒绝。状态记成 `expired` 而不是 `archived`，
 *   以后翻记录还能分清"他判过"和"没人顾得上"。
 *
 * @param {object} opts
 * @param {number} opts.days  多少天算过期（默认 7，规格值）
 * @param {Date}   opts.now   当前时间（测试用，可注入）
 * @returns {{expired: number, ids: string[]}}
 */
export function expireQuarantine({ days = 7, now = new Date() } = {}) {
  const file = QUARANTINE_FILE();
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { expired: 0, ids: [] };
  }

  const cutoff = now.getTime() - Number(days) * 24 * 60 * 60 * 1000;
  const ids = [];
  const kept = [];

  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) {
      kept.push(line);
      continue;
    }
    let rec;
    try {
      rec = JSON.parse(s);
    } catch {
      kept.push(line); // 坏行原样留着，不因为清旧账就丢掉别的
      continue;
    }

    // 只处理"待审"这一种状态
    if (rec.state === QSTATE.PENDING) {
      const at = Date.parse(rec.at);
      if (Number.isFinite(at) && at < cutoff) {
        rec.state = QSTATE.EXPIRED;
        rec.expiredAt = now.toISOString();
        ids.push(rec.id);
      }
    }
    kept.push(JSON.stringify(rec));
  }

  if (!ids.length) return { expired: 0, ids: [] };

  // 原子替换：先写 .tmp 再 rename，中途崩了也不会留下半个文件
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, kept.join('\n'), 'utf8');
  safeRename(tmp, file);
  return { expired: ids.length, ids };
}

/**
 * ��ҳ����һ�Ѽ�¼���г�һҳ����˵�塸���ж���û��ʾ����
 *
 * �� 2026-11-29 �������յ���Ʈƿ̫������ô�죿��
 *   ���������̺ͽ��涼����ƿ����һ���� 570 �ֽڡ�����ֻ�� 40 ������
 *   ������������ fishpal_review list �Ѵ���**ȫ��**�̳�����
 *   200 �� �� 200 �� = �����֣�һ�ξͰ���������ĳű���Ȼ����˭Ҳ������
 *
 * ��̫�ࡹ�������ݶ��ˣ���һ�θ����ˡ�
 *
 * �߽綼�����������ɢ�����ô���
 *   limit �Ƿ� / <= 0  �� Ĭ�� 20
 *   limit ��������      �� �ⶥ��Ĭ�� 100��
 *   offset �Ƿ� / ����  �� 0
 *   offset ��������     �� page Ϊ�ա�more Ϊ 0��oob=true�����÷�Ҫ˵�˻�������ɸ��ģ�
 *
 * @param {Array} list
 * @param {object} opts
 * @param {number} opts.limit
 * @param {number} opts.offset
 * @param {number} opts.maxLimit
 * @returns {{page: Array, more: number, total: number, offset: number, limit: number, oob: boolean}}
 */
export function pageOf(list, { limit = 20, offset = 0, maxLimit = 100 } = {}) {
  const all = Array.isArray(list) ? list : [];
  const total = all.length;

  const lim = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.min(Math.floor(Number(limit)), maxLimit)
    : 20;
  const off = Number.isFinite(Number(offset)) && Number(offset) > 0
    ? Math.floor(Number(offset))
    : 0;

  if (off >= total) {
    return { page: [], more: 0, total, offset: off, limit: lim, oob: total > 0 };
  }

  const page = all.slice(off, off + lim);
  return {
    page,
    more: total - (off + page.length),
    total,
    offset: off,
    limit: lim,
    oob: false,
  };
}
