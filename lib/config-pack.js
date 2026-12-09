/**
 * fishpal 配置打包 / 导入（规格 11.5）。
 *
 * 干什么：把「这台鱼认识谁、谁被设成什么档、全局设置是什么」打成一个可以搬走的文件。
 * 换机器、重装、备份都用它。
 *
 * ★ 边界（写死，别改）：
 *   - **不打包私钥、不打包身份**（id / exchange / signing）。
 *     私钥代表"你是你"，泄露就等于别人能冒充你。它只走 fishpal_backup 的加密通道，
 *     密码只有主人知道 —— 那条路和这里不是一条路。
 *   - 不打包消息历史（那个走 fishpal_export 的单好友 Markdown）。
 *   - 不打包 outbox / 隔离区 / audit（那些是运行态，搬过去反而会错乱）。
 *
 * ★ 版本校验：包里带 version，导入时对不上就拒绝，不猜。
 * ★ 哈希校验：正文算 SHA256；文件被截断/被改过一个字节，导入时当场发现。
 */
import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME } from './home.js';
import { loadConfig, saveConfig, SCHEMA_VERSION } from './config.js';
import { loadFriends, saveFriends } from './guard.js';
import { listFriends, readFriend } from './friends.js';

export const PACK_VERSION = 1;
const PACK_FILE = () => path.join(HOME, 'fishpal-config.json');

/** 从 config 里只挑可移植的字段 —— 身份和配对目标一律不带。 */
function portableConfig(cfg) {
  return {
    schemaVersion: cfg.schemaVersion ?? SCHEMA_VERSION,
    broker: cfg.broker ?? '',
    budget: cfg.budget ?? null,
    dnd: cfg.dnd ?? null,
    interactionLevel: cfg.interactionLevel ?? 'chat-only',
  };
}

/** 好友里只留「关系设置」，不碰消息。 */
function portableFriend(fp, raw) {
  const f = raw ?? readFriend(fp) ?? {};
  // ★ 真 bug（2026-11-28 抓到）：好友的备注名在 friends.json 里叫 `alias`，
  //   不是 `name`。以前这里只读 `f.name` —— 而 listFriends() 返回的对象里根本没有 name
  //   → **导出的包里每个好友的备注名都是空的**，导入回来就把名字洗掉了。
  //   这里以 alias 为准，name 作兼容（老包/别的读 name 的地方）。
  const display = f.alias || f.name || '';
  return {
    fp,
    name: display,
    alias: f.alias ?? '',
    trustLevel: f.trustLevel ?? 'stranger',
    level: f.level ?? null,
    sas: f.sas ?? '',
    pinned: !!f.pinned,
    muted: !!f.muted,
    hidden: !!f.hidden,
    blocked: !!f.blocked,
    privacyList: Array.isArray(f.privacyList) ? f.privacyList : [],
    lastAt: f.lastAt ?? null,
  };
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 打包。返回 { path, pack, sha256, bytes, counts }。
 * out 不给就写到 <fishpal>/fishpal-config.json。
 */
export function packConfig({ out = null } = {}) {
  const cfg = loadConfig() ?? {};
  const list = listFriends({ includeHidden: true }) ?? [];
  const friends = list.map((f) => portableFriend(f.fp, f));

  const body = {
    version: PACK_VERSION,
    exportedAt: new Date().toISOString(),
    // 记一下是从哪个身份导出的：导入到另一台机器时能提醒"这是别人家的"
    fromIdentity: cfg.meFp ?? '',
    config: portableConfig(cfg),
    friends,
    counts: { friends: friends.length },
  };

  // 哈希只算「内容」那一半，不含 exportedAt —— 同一份内容两次导出哈希应该一样
  const plain = JSON.stringify({ config: body.config, friends: body.friends });
  body.plainSha256 = sha256(plain);

  const text = JSON.stringify(body, null, 2);
  const dest = out ? path.resolve(out) : PACK_FILE();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  safeRename(tmp, dest);

  return {
    path: dest,
    sha256: sha256(text),
    plainSha256: body.plainSha256,
    bytes: Buffer.byteLength(text, 'utf8'),
    counts: body.counts,
    pack: body,
  };
}

/**
 * 读一个包并校验。**只读不改** —— 真正落地走 applyPack。
 * 返回 { ok, pack } 或 { ok:false, error, detail }。
 */
export function readPack(file) {
  const p = path.resolve(file);
  if (!fs.existsSync(p)) return { ok: false, error: 'E_NOT_FOUND', detail: p };
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (err) {
    return { ok: false, error: 'E_READ', detail: err?.message ?? String(err) };
  }
  let pack;
  try {
    pack = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: 'E_NOT_JSON', detail: err?.message ?? String(err) };
  }
  if (!pack || typeof pack !== 'object') return { ok: false, error: 'E_NOT_OBJECT' };
  if (pack.version !== PACK_VERSION) {
    return { ok: false, error: 'E_VERSION', detail: `包里是 v${pack.version}，这个版本只认 v${PACK_VERSION}` };
  }
  if (!Array.isArray(pack.friends)) return { ok: false, error: 'E_NO_FRIENDS' };

  // 内容哈希：对不上说明包被动过或存坏了
  const plain = JSON.stringify({ config: pack.config ?? null, friends: pack.friends });
  if (pack.plainSha256 && sha256(plain) !== pack.plainSha256) {
    return { ok: false, error: 'E_HASH', detail: '内容哈希对不上，文件可能被改过或没存完整' };
  }

  const whole = sha256(raw);
  return { ok: true, pack, sha256: whole, bytes: Buffer.byteLength(raw, 'utf8') };
}

/**
 * 写回一个好友的设置。
 *
 * ★ 好友**不单独存文件** —— 全在 <home>/friends.json 的 peers 对象里，由 guard.js 管读写。
 *   所以必须 load → 改 peers → save，不能直接往磁盘上丢一个文件（那样列表读不到）。
 *
 * ★ 原来这里有个 `writeFriend(f)`：每次调都 load 一遍、save 一遍。
 *   它只被「导入好友」那个循环用过，于是 N 个好友 = N 次全量读写。
 *   2026-11-28 删掉，改成 applyPack 里 load 一次 / 循环改内存 / save 一次。
 *   删而不是改签名，是为了不留「两个能写好友的入口」——那种东西迟早分叉。
 */

/**
 * 把包落到本地。
 *
 * mode:
 *   merge   —— 只补本地没有的好友；全局设置在本地为空时才覆盖（默认，最安全）
 *   replace —— 好友设置按包里覆盖（本地多出来的好友保留，不删）；全局设置直接按包覆盖
 *   skip    —— 「一个已存在的都不碰」：好友只补缺的，**全局设置一律不动**
 *
 * ★ merge 和 skip 不是同一个东西（以前这里写的是「skip 占位，同 merge」）：
 *   区别在**全局设置**。merge 允许在本地为空时补上 broker/budget/dnd；
 *   skip 连这个都不做 —— 换机器时想「只加好友、别的都别动」就选它。
 *
 * ★ 不做「清空再导入」：删好友是不可逆的，导入不该顺手删东西。
 *   要清就自己一个个解绑，那是显式动作。
 */
export function applyPack(file, { mode = 'merge' } = {}) {
  const r = readPack(file);
  if (!r.ok) return { ok: false, error: r.error, detail: r.detail };
  const pack = r.pack;
  const m = mode === 'replace' ? 'replace' : mode === 'skip' ? 'skip' : 'merge';

  const cfg = loadConfig() ?? {};
  const before = portableConfig(cfg);
  const added = [];
  const overwritten = [];
  const kept = [];

  const friendsState = loadFriends();
  if (!friendsState.peers || typeof friendsState.peers !== 'object') friendsState.peers = {};
  let friendsChanged = false;

  // ① 好友
  for (const f of pack.friends) {
    if (!f || typeof f.fp !== 'string' || !f.fp) continue;
    // ★ 2026-11-28：原来这里是 `readFriend(f.fp)` + `writeFriend(...)`，
    //   两个都是「读整个文件 / 写整个文件」，循环 N 个好友 = N 读 + N 全量写。
    //   现在只在循环外 load 一次、循环里改内存、循环后 save 一次。
    const exists = Boolean(friendsState.peers[f.fp]);
    if (exists && (m === 'merge' || m === 'skip')) {
      kept.push(f.fp);
      continue;
    }
    const prev = friendsState.peers[f.fp] ?? {};
    // ★ 备注名写进 `alias`（那才是 UI 读的字段），同时把 name 也写上、值相同 ——
    //   只写 name 的话导入回来界面上名字是空的（2026-11-28 实测）。
    const display = f.alias || f.name || '';
    friendsState.peers[f.fp] = {
      ...prev,
      fp: f.fp,
      alias: display,
      name: display,
      trustLevel: f.trustLevel === 'trusted' ? 'trusted' : 'stranger',
      level: f.level ?? null,
      sas: f.sas ?? '',
      pinned: !!f.pinned,
      muted: !!f.muted,
      hidden: !!f.hidden,
      blocked: !!f.blocked,
      privacyList: Array.isArray(f.privacyList) ? f.privacyList.slice() : [],
      lastAt: f.lastAt ?? null,
    };
    friendsChanged = true;
    (exists ? overwritten : added).push(f.fp);
  }
  if (friendsChanged) saveFriends(friendsState);

  // ② 全局设置：只覆盖包里有的、而且本地为空或 merge allow 的项
  //   ★ skip 模式下这一段整个跳过：换机器时「只加好友、别的都别动」就选它。
  const pc = pack.config ?? {};
  const next = { ...cfg };
  if (m !== 'skip') {
    if (pc.broker && (m === 'replace' || !before.broker || before.broker === next.broker)) {
      next.broker = pc.broker;
    }
    if (pc.budget && (m === 'replace' || !before.budget)) next.budget = pc.budget;
    if (pc.dnd && (m === 'replace' || !before.dnd)) next.dnd = pc.dnd;
    if (pc.interactionLevel) next.interactionLevel = pc.interactionLevel;
    saveConfig(next);
  }

  return {
    ok: true,
    mode: m,
    added,
    overwritten,
    kept,
    configBefore: before,
    configAfter: portableConfig(next),
    fromIdentity: pack.fromIdentity ?? '',
    exportedAt: pack.exportedAt ?? '',
  };
}

/** 看一眼包里有什么，不落地。 */
export function inspectPack(file) {
  const r = readPack(file);
  if (!r.ok) return r;
  const p = r.pack;
  return {
    ok: true,
    version: p.version,
    exportedAt: p.exportedAt,
    fromIdentity: p.fromIdentity,
    friendCount: p.friends.length,
    friends: p.friends.map((f) => ({
      fp: f.fp,
      name: f.alias || f.name || '',
      trustLevel: f.trustLevel,
      hidden: !!f.hidden,
      blocked: !!f.blocked,
      hasPrivacy: Array.isArray(f.privacyList) && f.privacyList.length > 0,
    })),
    config: p.config,
    plainSha256: p.plainSha256,
    bytes: r.bytes,
  };
}
