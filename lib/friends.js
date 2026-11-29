/**
 * 好友抽屉的写操作（规格 11.3 / 12.x）
 *
 * 抽屉里能改的：备注名、信任级别、档位、好友独立隐私清单、置顶、静音、拉黑、软删、
 *               手动解除熔断。
 *
 * ★ 一条硬原则：**软删 ≠ 拉黑 ≠ 解绑。** 三个是不同的东西：
 *   软删（hidden）：只是从列表里收起来，来信照收、照进隔离、照能看历史
 *   拉黑（blocked）：来信直接拒，出站也拒，历史还在
 *   解绑（unpair）：切断信任链路，配置清空——见 unpair.js
 *   混成一个就等于「清空列表 = 删好友 = 断交」，那太粗暴了。
 */

import { loadFriends, saveFriends, peerEntry, TRUST, LEVEL } from './guard.js';

/** 能被改的字段白名单。别的键一律不认。 */
export const EDITABLE = Object.freeze([
  'alias', // 备注名
  'trustLevel', // stranger / trusted
  'level', // advise / chat-only
  'pinned', // 置顶
  'muted', // 静音
  'hidden', // 软删（从列表收起）
  'blocked', // 拉黑
  'privacyList', // 好友独立隐私清单
  'cooldownClear', // 手动解除熔断（写 true 会清掉冷却，然后自动复位）
  'note', // 自由备注
  'lastReadAt', // 读到哪了（ISO 时间）。未读数按「比它新的消息有几条」算
]);

const BOOL_FIELDS = new Set(['pinned', 'muted', 'hidden', 'blocked']);

function ensurePeer(friends, fp) {
  friends.peers = friends.peers || {};
  if (!friends.peers[fp]) friends.peers[fp] = {};
  return friends.peers[fp];
}

/**
 * 改一个好友的设置。
 *
 * @param {string} fp 好友身份
 * @param {object} patch 要改的字段（只认 EDITABLE 里的）
 * @returns {{ok: boolean, changed?: string[], peer?: object, error?: string}}
 */
export function updateFriend(fp, patch = {}) {
  if (!fp || !String(fp).startsWith('fp_')) return { ok: false, error: '不是有效的 fingerprint' };
  if (!patch || typeof patch !== 'object') return { ok: false, error: 'patch 不是对象' };

  const bad = Object.keys(patch).filter((k) => !EDITABLE.includes(k));
  if (bad.length) return { ok: false, error: `这些字段不能改：${bad.join(', ')}` };

  const friends = loadFriends();
  const e = ensurePeer(friends, fp);
  const changed = [];

  for (const [k, v] of Object.entries(patch)) {
    if (BOOL_FIELDS.has(k)) {
      const next = v === true;
      if (e[k] !== next) {
        e[k] = next;
        changed.push(k);
      }
      continue;
    }
    if (k === 'trustLevel') {
      if (v !== TRUST.STRANGER && v !== TRUST.TRUSTED) {
        return { ok: false, error: `trustLevel 只能是 stranger 或 trusted，收到 ${v}` };
      }
      if (e.trustLevel !== v) {
        e.trustLevel = v;
        changed.push(k);
      }
      continue;
    }
    if (k === 'level') {
      if (v !== LEVEL.ADVISE && v !== LEVEL.CHAT_ONLY && v !== null) {
        return { ok: false, error: `level 只能是 advise / chat-only / null` };
      }
      if (e.level !== v) {
        e.level = v;
        changed.push(k);
      }
      continue;
    }
    if (k === 'privacyList') {
      if (!Array.isArray(v)) return { ok: false, error: 'privacyList 必须是数组' };
      if (v.length > 200) return { ok: false, error: 'privacyList 最多 200 条' };
      const clean = v.map((s) => String(s || '').trim()).filter(Boolean);
      if (clean.some((s) => s.length > 200)) return { ok: false, error: '每条隐私词最多 200 字' };
      e.privacyList = clean;
      changed.push(k);
      continue;
    }
    if (k === 'cooldownClear') {
      // 这个不存文件——它是个动作，由调用方处理（loop.clearCooldown）
      continue;
    }
    // alias / note
    const s = String(v ?? '').slice(0, 100);
    if (e[k] !== s) {
      e[k] = s;
      changed.push(k);
    }
  }

  if (changed.length) saveFriends(friends);

  return { ok: true, changed, peer: peerEntry(friends, fp), fp };
}

/**
 * 从一个**已经加载好**的 friends 对象里读某个好友的设置。
 *
 * ★ 为什么要这个内部版本（2026-11-28 加的）：
 *   `listFriends` 原来是
 *     const friends = loadFriends();
 *     entries.map(([fp]) => ({ fp, ...readFriend(fp) }))
 *   而 `readFriend` 内部又 `loadFriends()` 一次 —— **每个好友都重读一遍整个文件**。
 *   N 个好友 = N+1 次 readFileSync + JSON.parse，是 O(n²)。
 *   实测 200 个好友列出要 20.6 ms。改成传已加载的对象，一次就够。
 */
function readFriendFrom(friends, fp) {
  const e = friends.peers?.[fp] ?? {};
  const base = peerEntry(friends, fp);
  return {
    ...base,
    alias: typeof e.alias === 'string' ? e.alias : '',
    pinned: e.pinned === true,
    muted: e.muted === true,
    hidden: e.hidden === true,
    privacyList: Array.isArray(e.privacyList) ? e.privacyList : [],
    paired: e.paired !== false,
    unpairedAt: e.unpairedAt || null,
    lastAt: e.lastAt || null,
    // ★ 读到哪了（ISO 时间）。未读数 = 比它新的消息条数。
    //   没记录过（老数据 / 从没点开过）就当 ''，那所有消息都算未读 —— 这是对的，
    //   第一次点开之前它们确实都没读过。
    lastReadAt: typeof e.lastReadAt === 'string' ? e.lastReadAt : '',
  };
}

/**
 * 记下「这个好友已经读到什么时候了」。
 *
 * ★ 为什么不在这里算未读数：算数要读 mailbox（几百上千行），而这里只该碰
 *   friends.json。分开之后，UI 打开某个好友时只写一个小文件，不重读全量消息。
 *
 * @param {string} fp 好友身份
 * @param {string} [at] 读到的时间点（ISO），默认现在
 */
export function markPeerRead(fp, at) {
  const when = at || new Date().toISOString();
  return updateFriend(fp, { lastReadAt: when });
}

/** 读一个好友的完整设置（比 peerEntry 多抽屉用的字段） */
export function readFriend(fp) {
  return readFriendFrom(loadFriends(), fp);
}

/** 列出所有好友（抽屉用） */
export function listFriends({ includeHidden = false } = {}) {
  const friends = loadFriends();
  const out = Object.entries(friends.peers || {}).map(([fp]) => ({ fp, ...readFriendFrom(friends, fp) }));
  return includeHidden ? out : out.filter((f) => !f.hidden);
}

/**
 * 「软删」= 从列表收起来。**不是删数据、不是拉黑。**
 * 它保留全部历史、隐私清单、备注，来信照常处理。
 */
export function softDelete(fp) {
  return updateFriend(fp, { hidden: true });
}

/** 恢复软删 */
export function restore(fp) {
  return updateFriend(fp, { hidden: false });
}

/**
 * 真正从 friends.json 里移除一条。
 * ★ 只在「确定这个人永远不会再出现在列表里」时用。
 *   常规的“不想看见”用 softDelete，不要用这个。
 */
export function purge(fp) {
  const friends = loadFriends();
  if (!friends.peers?.[fp]) return { ok: false, error: '没有这个好友' };
  delete friends.peers[fp];
  saveFriends(friends);
  return { ok: true, fp };
}

/**
 * 一键重置为「跟随全局默认」（规格 11.5）。
 *
 * ★ 只清**跟着全局走**的那几项，不动主人自己的偏好。
 *   清掉：档位（level → null 跟随全局）、独立隐私清单（privacyList → []）、
 *         信任级别（trustLevel → stranger，最保守）。
 *   保留：备注名、置顶、静音、软删、拉黑、解除熔断时间。
 *   —— 后者是主人亲手给这个人打的标，重置参数不该把它们一起抹掉。
 *      「参数调乱了想复原」和「忘了这人是谁」是两件事。
 */
export function resetFriend(fp) {
  if (!fp || !String(fp).startsWith('fp_')) return { ok: false, error: '不是有效的 fingerprint' };

  const friends = loadFriends();
  if (!friends.peers?.[fp]) return { ok: false, error: '没有这个好友' };
  const e = friends.peers[fp];

  const changed = [];
  // 档位回到 null = 跟随全局
  if (e.level !== null && e.level !== undefined) {
    e.level = null;
    changed.push('level');
  }
  // 独立隐私清单清空 = 用全局清单
  if (Array.isArray(e.privacyList) && e.privacyList.length) {
    e.privacyList = [];
    changed.push('privacyList');
  }
  // 信任级别回到最保守
  if (e.trustLevel !== TRUST.STRANGER) {
    e.trustLevel = TRUST.STRANGER;
    changed.push('trustLevel');
  }

  if (changed.length) saveFriends(friends);
  return { ok: true, fp, changed, peer: readFriend(fp) };
}
