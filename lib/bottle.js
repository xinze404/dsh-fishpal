import { swallow } from './swallow.js';
/**
 * 漂流瓶（手册 v2.0 第六章，独立实验分支，默认关闭）。
 *
 * ★ 为什么是「草稿队列」而不是「点一下直接发」：
 *   手册 6.4 写死了「鱼起草 → 主人审阅 → 放行才发」。所以这个模块只负责
 *   **存草稿、算报文、记账**，真正发出去的那一步在 index.js 的闸门里。
 *   页面上的「发出去」按钮调的是 approve，不是 send。
 *
 * ★ 匿名密钥跟正式身份**严格隔离**（6.2.2）：
 *   瓶子用单独一对 X25519 + Ed25519，存在 bottle-key.json；
 *   正式 fp（fp_xxx）永远不进任何瓶子报文 —— 否则「匿名」就是句谎话。
 *
 * ★ 群号不进报文（6.2.1）：它只在 UI 上展示，写在这里的任何函数都不会带上它。
 */

import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { signPayload, verifyPayload } from './crypto.js';
import { newBottleKey, bottleKeyOf, sealReplyText, openReplyText } from './bottle-crypto.js';
import * as pow from './bottle-pow.js';

export const MAX_TEXT_CHARS = 500;
export const MAX_DRAFTS = 50;
/** 瓶子保质期（天）。过了就当它漂走了 —— 不占地方，也不让人看见一句陈年的话。 */
export const BOTTLE_TTL_DAYS = 7;

// ── 安全模型（2026-11-29 用户定的规格）──────────────────────────────────
//   ★ 字段白名单（规格一.3）：只认这些，别的字段**丢弃**（不是拒收报文）。
//     这样以后加新字段，老版本不认识也不至于把整只瓶子扔掉。
const BOTTLE_FIELDS = new Set([
  'type',
  'ver',
  'bottle_id',
  'text',
  'enable_locate',
  'qq_nick',
  'anon_pub',
  'anon_sign_pub',
  'sent_at',
  'expire_at',
  'nonce', // PoW 的解
  'signature',
]);
/** 时间戳窗口（规格一.4）：±15 分钟，防重放 */
const CLOCK_SKEW_MS = 15 * 60_000;

function keyFile(dataDir) {
  return path.join(dataDir, 'bottle-key.json');
}
function draftFile(dataDir) {
  return path.join(dataDir, 'bottles.json');
}

/**
 * 匿名身份：懒生成、只读。
 * ★ 用 crypto.generateKeyPairSync 直接建，不 import identity.js ——
 *   那边一碰就会落正式身份，而瓶子**不许**碰正式身份。
 */
export function ensureAnonIdentity(dataDir) {
  const f = keyFile(dataDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (parsed?.exchange?.public && parsed?.signing?.public) return parsed;
  } catch (e) { swallow('bottle.js:66', e); /* 没有就建 */ }
  const ex = crypto.generateKeyPairSync('x25519');
  const sg = crypto.generateKeyPairSync('ed25519');
  const id = {
    schemaVersion: 1,
    id: 'bp_' + crypto.randomBytes(16).toString('hex'), // bp_ = bottle，跟正式 fp_ 一眼分得开
    exchange: {
      public: ex.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      private: ex.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    },
    signing: {
      public: sg.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      private: sg.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    },
    createdAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(id, null, 2), { encoding: 'utf8', mode: 0o600 });
    safeRename(tmp, f);
  } catch (e) { swallow('bottle.js:89', e); /* 存不下也不能让调用方崩 —— 走内存里的这份 */ }
  return id;
}

/**
 * 只读匿名身份：没建过就返回 null，**绝不顺手创建**。
 *
 * ★ 为什么要跟 ensureAnonIdentity 分开（2026-11-29）：
 *   收瓶子的时候要用它判断「这条是不是我自己发的」。
 *   如果那里调 ensure 版，一台从没发过瓶子的机器只要收到一只别人的瓶子，
 *   就会凭空生成一把匿名私钥 —— 那是没必要的副作用，也让「有没有发过」这件事失真。
 */
export function loadAnonIdentity(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(keyFile(dataDir), 'utf8'));
    if (parsed?.exchange?.public && parsed?.signing?.public) return parsed;
  } catch (e) { swallow('bottle.js:107', e); /* 没有就是没有 */ }
  return null;
}

/**
 * 校验一只从公共池捡到的瓶子（纯函数，不落盘、不要 dataDir）。
 *
 * ★ 顺序不能换：
 *   ① 解析 → ② 结构 → ③ **验签** → ④ 排自己 → ⑤ 排过期。
 *   为什么验签必须在「排自己」之前：不验签的话，谁都能把 anon_sign_pub 伪装成
 *   我的公钥，让这条被当成「自己发的」悄悄丢掉 —— 那是拿丢弃当攻击面。
 *   先验签，再谈内容。
 *
 * @param {string} raw         MQTT 收到的原始字符串
 * @param {string|null} mySignPub 本机的匿名签名公钥（没建过身份就传 null）
 * @returns {{ok:true, packet:object} | {ok:false, reason:string}}
 */
export function verifyBottlePacket(raw, mySignPub, now = Date.now()) {
  let pkt;
  try {
    pkt = JSON.parse(String(raw ?? ''));
  } catch {
    return { ok: false, reason: '不是 JSON' };
  }
  if (!pkt || typeof pkt !== 'object' || Array.isArray(pkt)) return { ok: false, reason: '不是对象' };
  if (pkt.type !== 'bottle') return { ok: false, reason: `type 是 ${pkt.type}` };
  if (pkt.ver !== 1) return { ok: false, reason: `ver 是 ${pkt.ver}` };

  const { signature, ...rawBody } = pkt;
  if (typeof rawBody.anon_sign_pub !== 'string' || !rawBody.anon_sign_pub) {
    return { ok: false, reason: '没有签名公钥' };
  }
  if (typeof signature !== 'string' || !signature) {
    return { ok: false, reason: '没有签名' };
  }

  // ① 字段白名单（规格一.3）：额外自定义字段**丢弃**，但不丢整条报文。
  //    ★ 注意这里是「从 body 里挑」，不是「拒绝报文」—— 以后加新字段，
  //      老版本不认识、也不会因此拒收，兼容性是这么留的。
  const body = {};
  for (const k of BOTTLE_FIELDS) if (k in rawBody) body[k] = rawBody[k];

  // ② 正文与大小分级（规格一.1 / 一.2）：纯文本、64KB 硬上限
  if (typeof body.text !== 'string' || !body.text.trim()) return { ok: false, reason: '没有正文' };
  const size = pow.difficultyFor(body.text);
  if (!size.ok) return { ok: false, reason: size.reason, bytes: size.bytes };

  // ③ 验签 —— ★ 用**原始**对象验，不能用过滤后的 body。
  //   签名签的是发送端发出去的那个对象，我这边丢掉扩展字段再验就一定对不上。
  //   （2026-11-29：这条顺序搞反过一次，删字段和验签谁先谁后是硬约束）
  let sigOk = false;
  try {
    sigOk = verifyPayload(JSON.stringify(rawBody), signature, rawBody.anon_sign_pub);
  } catch (e) {
    // ★ 2026-11-29：这里原来是个空 catch —— 它把「verifyPayload 没 import」这种
    //   程序错误也吞成「签名对不上」。实测代价：函数写完忘了 import，10 条断言里
    //   4 条红，报的全是「签名对不上」，我查了三轮才查到 import 上。
    //   现在把原因带出去：报文坏了和代码坏了，日志里必须分得开。
    return { ok: false, reason: `验签出错：${e?.message ?? e}` };
  }
  if (!sigOk) return { ok: false, reason: '签名对不上' };

  // 走到这里，这条确实是 anon_sign_pub 那把钥匙发的、中途没被改过
  if (mySignPub && rawBody.anon_sign_pub === mySignPub) {
    return { ok: false, reason: '这是我自己发的' };
  }

  // ④ 时间戳窗口（规格一.4）：±15 分钟，防重放。
  //    ★ 2026-12-09（外部评审 #8）：上一版把这两个字段改成「必填」，
  //      但协议版本还是 ver:1、0.10.3 及更早的对端发的报文不带 expire_at ——
  //      跨版本直接互收断了，日志只说「缺 expire_at」，用户会以为是网络问题。
  //      现在改成：**照收，但降级要看得见** ——
  //      返回里带 timeChecked 标记，缺哪个字段就标哪个 false，UI/日志能看出
  //      「这只瓶子没带时间戳，防重放没生效」，而不是静默当没事。
  //      （跟 bottle.js:608 那条注释统一：没有 expire_at 的老报文按「不知道过期时间」处理。）
  const sentMs = Date.parse(body.sent_at || '');
  const sentChecked = Number.isFinite(sentMs);
  if (sentChecked) {
    const skew = Math.abs(now - sentMs);
    if (skew > CLOCK_SKEW_MS) {
      return {
        ok: false,
        reason: `发送时间偏了 ${Math.round(skew / 60_000)} 分钟（窗口 ±${CLOCK_SKEW_MS / 60_000} 分钟），拒收`,
        skewMs: skew,
      };
    }
  }

  // ⑤ 过期（老字段，跟时间窗口不重复：这个管「瓶子本身过期了」）
  const expParsed = Date.parse(body.expire_at || '');
  const expChecked = Number.isFinite(expParsed) && expParsed > 0;
  if (expChecked && expParsed < now) {
    return { ok: false, reason: '过期了' };
  }

  // ⑥ PoW（规格三.3）—— ★ 难度由**接收端**按正文长度自己算，
  //   绝不看报文里声明了什么：报文能写「难度 0」，那我这边就等于没设防。
  const pw = pow.verifyPow({
    bottleId: body.bottle_id,
    text: body.text,
    anonPub: body.anon_pub,
    nonce: body.nonce,
    difficulty: size.difficulty,
  });
  if (!pw.ok) {
    return { ok: false, reason: `PoW 没过：${pw.reason}`, powBits: pw.bits, powNeed: size.difficulty };
  }

  return {
    ok: true,
    packet: body,
    powBits: pw.bits,
    difficulty: size.difficulty,
    // ★ 2026-12-09：这两个 false 表示「对端没带这个字段，对应那层检查没生效」。
    //   不是拒收理由，但必须让上层看得见 —— 静默跳过才是问题。
    timeChecked: { sentAt: sentChecked, expireAt: expChecked },
  };
}

export function loadDrafts(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(draftFile(dataDir), 'utf8'));
    if (Array.isArray(parsed?.drafts)) return parsed.drafts;
  } catch (e) { swallow('bottle.js:232', e); /* 空 */ }
  return [];
}

export function saveDrafts(dataDir, drafts) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = draftFile(dataDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, drafts }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    safeRename(tmp, draftFile(dataDir));
    return true;
  } catch {
    return false;
  }
}

// ── 拉黑：被举报的匿名身份，永久拒收它的瓶子 ──────────────────────────
//   ★ 记的是匿名签名公钥（`anon_sign_pub`），不是 fp —— 漂流瓶本来就不带正式 fp。
//     换一把匿名密钥就是换一个人，所以拉黑只能挡「用同一把钥匙继续发」。

function blockedFile(dataDir) {
  return path.join(dataDir, 'bottle-blocked.json');
}

export function loadBlocked(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(blockedFile(dataDir), 'utf8'));
    if (Array.isArray(parsed?.blocked)) return parsed.blocked;
  } catch (e) { swallow('bottle.js:265', e); /* 空 */ }
  return [];
}

function saveBlocked(dataDir, blocked) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = blockedFile(dataDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, blocked }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    safeRename(tmp, blockedFile(dataDir));
    return true;
  } catch {
    return false;
  }
}

/** 这个匿名公钥是不是被拉黑了 */
export function isAnonBlocked(dataDir, anonSignPub) {
  const key = String(anonSignPub || '').trim();
  if (!key) return false;
  return loadBlocked(dataDir).some((b) => b && b.pub === key);
}

/** 拉黑一个匿名公钥。重复拉黑不报错，只刷新时间。 */
export function blockAnon(dataDir, anonSignPub, { reason = '' } = {}) {
  const key = String(anonSignPub || '').trim();
  if (!key) return { ok: false, error: '没有匿名公钥，拉不了' };
  const blocked = loadBlocked(dataDir);
  const old = blocked.find((b) => b && b.pub === key);
  if (old) {
    old.at = new Date().toISOString();
    if (reason) old.reason = reason;
  } else {
    blocked.push({
      pub: key,
      at: new Date().toISOString(),
      reason: String(reason || '').slice(0, 100),
    });
  }
  if (!saveBlocked(dataDir, blocked)) return { ok: false, error: '存不下来' };
  return { ok: true, count: blocked.length };
}

/** 取消拉黑（记错人了、或者想再给一次机会） */
export function unblockAnon(dataDir, anonSignPub) {
  const key = String(anonSignPub || '').trim();
  const blocked = loadBlocked(dataDir);
  const next = blocked.filter((b) => !(b && b.pub === key));
  if (next.length === blocked.length) return { ok: false, error: '本来就没拉黑' };
  if (!saveBlocked(dataDir, next)) return { ok: false, error: '存不下来' };
  return { ok: true, count: next.length };
}

// ── 漂流档案（2026-11-29）──────────────────────────────────────────────
//
// 「档案」跟「收到的瓶子」是两件事，用户在规格里说得很清楚：
//   · 收到的 = **被动的**：谁发过什么，按时间排，会被 expire / 进隔离区 / 被清掉
//   · 档案   = **主动的**：我捡到一只好的，点了「存念」，它进一个**永不清理**的列表
//
// 所以这里刻意不跟 quarantine / drafts 走同一条路：
//   ① 独立文件（favorites.json），谁的清理逻辑都碰不到它
//   ② 没写任何 TTL / prune —— 存了就是存了，只有人自己点「不再存」才消失
//   ③ 存的是**当时那份快照**（正文 + 昵称 + 时间），不是引用 ——
//      引用会随隔离区清理而指向空气，那就不是「档案」了。
function favoritesFile(dataDir) {
  return path.join(dataDir, 'favorites.json');
}

/** 读全部存念，新的在前。坏文件当空处理，别让界面打不开。 */
export function loadFavorites(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(favoritesFile(dataDir), 'utf8'));
    const list = Array.isArray(parsed && parsed.favorites) ? parsed.favorites : [];
    return list
      .filter((x) => x && typeof x.id === 'string' && x.id)
      .map((x) => ({
        id: String(x.id),
        text: typeof x.text === 'string' ? x.text : '',
        nick: typeof x.nick === 'string' ? x.nick : '',
        savedAt: Number(x.savedAt) || 0,
        fromBottleId: typeof x.fromBottleId === 'string' ? x.fromBottleId : '',
      }))
      .sort((a, b) => b.savedAt - a.savedAt);
  } catch {
    return [];
  }
}

function saveFavorites(dataDir, favorites) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = favoritesFile(dataDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, favorites }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    safeRename(tmp, favoritesFile(dataDir));
    return true;
  } catch {
    return false;
  }
}

/**
 * 存念一只瓶子。★ 同一只瓶子重复存不重复入档（id 一样就覆盖成最新的那份快照）。
 * @returns {{ok:boolean, count?:number, error?:string}}
 */
export function addFavorite(dataDir, { text, nick = '', fromBottleId = '' } = {}) {
  const body = String(text || '').trim();
  if (!body) return { ok: false, error: '空的，存不下来' };
  const all = loadFavorites(dataDir);
  const id = String(fromBottleId || '').trim() || `fav_${Date.now().toString(36)}`;
  const rest = all.filter((x) => x.id !== id);
  rest.push({ id, text: body, nick: String(nick || '').slice(0, 40), savedAt: Date.now(), fromBottleId: String(fromBottleId || '') });
  if (!saveFavorites(dataDir, rest)) return { ok: false, error: '存不下来' };
  return { ok: true, count: rest.length };
}

/** 从档案里拿掉一条（「不再存了」）。★ 这是唯一能让存念消失的方式。 */
export function removeFavorite(dataDir, id) {
  const key = String(id || '').trim();
  if (!key) return { ok: false, error: '要删哪条？' };
  const all = loadFavorites(dataDir);
  const next = all.filter((x) => x.id !== key);
  if (next.length === all.length) return { ok: false, error: '档案里没有这一条' };
  if (!saveFavorites(dataDir, next)) return { ok: false, error: '删不掉' };
  return { ok: true, count: next.length };
}

/** 给界面用：档案列表 + 哪几条已经在档案里（渲染那个「已存念」按钮状态） */
export function favoritesForUi(dataDir) {
  const list = loadFavorites(dataDir);
  return { count: list.length, items: list, ids: list.map((x) => x.id) };
}

/**
 * 从隔离队列里按 id 取一只瓶子的正文（存念用）。
 *
 * ★ 为什么要有这个函数，而不是让界面把正文一起送上来（2026-11-29）：
 *   界面上那份正文是**解包出来给人看的**，界面能改 DOM 就能改它。
 *   让「存念」信界面送来的正文，等于给了一个「把任意字符串塞进永久档案」的入口。
 *   所以正文只从本机的隔离队列取 —— 那里是收消息时写下的原始快照。
 *
 * ★ 取不到就是取不到（瓶子被清理了 / 旧版本没 id），返回 {ok:false} 让人看见，
 *   不许回退成「那用界面送来那份吧」—— 那正是上面要挡住的那条路。
 *
 * @param {Array} quarantine 隔离队列（每项 {id, text, ...}，text 是收到的原始报文 JSON）
 * @returns {{ok:true, text:string, nick:string} | {ok:false, error:string}}
 */
export function resolveBottleBody(quarantine, id) {
  const want = String(id || '');
  if (!want) return { ok: false, error: '没给瓶子 id' };
  const list = Array.isArray(quarantine) ? quarantine : [];
  const rec = list.find((q) => q && String(q.id) === want);
  if (!rec) return { ok: false, error: '找不到这只瓶子（可能已经被清理了）' };
  let pkt = null;
  try {
    pkt = JSON.parse(String(rec.text || '{}'));
  } catch {
    return { ok: false, error: '这只瓶子的正文读不出来（报文坏了）' };
  }
  const body = String((pkt && pkt.text) || '').trim();
  if (!body) return { ok: false, error: '这只瓶子里没有正文' };
  return { ok: true, text: body, nick: String((pkt && pkt.qq_nick) || '') };
}

/** 飘出去的瓶子只该留个记号，正文该丢 —— 但草稿阶段要留着给人看 */
const DONE_KEEP_DAYS = 7;

function pruneDone(drafts) {
  const now = Date.now();
  const cut = now - DONE_KEEP_DAYS * 86400_000;
  return drafts.filter((d) => {
    if (!d) return false;
    // ★ 草稿有保质期：过了就当它漂走了。不过期的草稿一直留着等人处理。
    //   注意这里也挡住「放行」—— decide() 走的就是这个函数，过期草稿找不到就放不出去。
    if (d.status === 'draft') {
      return !(Number(d.expiresAt || 0) > 0 && now > Number(d.expiresAt));
    }
    return Number(d.decidedAt || d.createdAt || 0) > cut;
  });
}

/**
 * 存一份草稿。
 * @returns {{ok:true, draft:object} | {ok:false, error:string}}
 */
export function createDraft(dataDir, { text, enableLocate = false, qqNick = '' } = {}) {
  const body = String(text ?? '').trim();
  if (!body) return { ok: false, error: '瓶子不能是空的' };
  if (body.length > MAX_TEXT_CHARS) {
    return { ok: false, error: `太长了（${body.length} 字），最多 ${MAX_TEXT_CHARS} 字` };
  }
  // ★ v0.9.0：字节上限（和私聊同一条线）。字数没超也可能字节超 —— 中文一字 3 字节。
  {
    const bytes = Buffer.byteLength(body, 'utf8');
    const MAX_BYTES = 64 * 1024;
    if (bytes > MAX_BYTES) {
      return {
        ok: false,
        error: `消息超出单条上限（${(bytes / 1024).toFixed(1)}KB > ${MAX_BYTES / 1024}KB），请精简内容。`,
      };
    }
  }
  const nick = String(qqNick ?? '').trim();
  // ★ 昵称和「允许被找到」是两件事，2026-11-28 用户纠正过：
  //   带群昵称只是让人知道「是我」，不等于把位置也交出去。
  //   （以前这里强制「留昵称必须勾定位」，是错的。）
  if (nick.length > 20) return { ok: false, error: '昵称最多 20 字' };

  const drafts = pruneDone(loadDrafts(dataDir));
  const live = drafts.filter((d) => d.status === 'draft');
  if (live.length >= MAX_DRAFTS) {
    return { ok: false, error: `待审的草稿太多了（${live.length} 条），先处理掉几条` };
  }
  const d = {
    id: 'bd_' + crypto.randomBytes(8).toString('hex'),
    text: body,
    enableLocate: Boolean(enableLocate),
    qqNick: nick || null,
    status: 'draft',
    createdAt: Date.now(),
    // ★ 保质期：过了就当它漂走了，不再出现在待审里，也不会被放行。
    expiresAt: Date.now() + BOTTLE_TTL_DAYS * 86400_000,
  };
  drafts.push(d);
  if (!saveDrafts(dataDir, drafts)) return { ok: false, error: '草稿存不下（磁盘或权限问题）' };
  return { ok: true, draft: d };
}

export function listDrafts(dataDir) {
  return pruneDone(loadDrafts(dataDir))
    .filter((d) => d && d.status === 'draft')
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** 最近的处置记录（放行 / 丢弃），给界面上看 */
export function recentDecisions(dataDir, limit = 5) {
  return pruneDone(loadDrafts(dataDir))
    .filter((d) => d && d.status !== 'draft')
    .sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0))
    .slice(0, limit);
}

/**
 * 放行前补「署名」信息（主人填）。
 *
 * ★ 为什么署名归主人、正文归鱼：
 *   正文是鱼说的话（只读、主人不代笔）；
 *   但「要不要告诉对方我是谁、我在群里叫什么」是**主人的社交决定** ——
 *   它决定对方能不能顺着昵称去群里找到他。这个只能他自己填。
 * ★ 群号不在这里设：群是全项目固定的一个（cfg.qqGroup），主人不用每次填。
 */
export function setDraftMeta(dataDir, id, { enableLocate, qqNick } = {}) {
  const drafts = pruneDone(loadDrafts(dataDir));
  const d = drafts.find((x) => x && x.id === id && x.status === 'draft');
  if (!d) return { ok: false, error: '没有这条草稿（可能已经被处理过了）' };
  if (typeof enableLocate === 'boolean') d.enableLocate = enableLocate;
  if (typeof qqNick === 'string') d.qqNick = qqNick.trim().slice(0, 20);
  if (!saveDrafts(dataDir, drafts)) return { ok: false, error: '存不下来' };
  return { ok: true, draft: d };
}

/**
 * 打回一条瓶子草稿（带主人的审批意见）。
 *
 * ★ 打回 ≠ 丢弃。丢弃是「这条不要了」，打回是「照我的意见重写」——
 *   所以草稿和意见都留着，鱼下次读得到。主人只审不代笔：正文是鱼写的，
 *   他不改字，只写一句「这里别说这个」。
 */
export function rejectDraft(dataDir, id, note = '') {
  const drafts = pruneDone(loadDrafts(dataDir));
  const d = drafts.find((x) => x && x.id === id && x.status === 'draft');
  if (!d) return { ok: false, error: '没有这条草稿（可能已经被处理过了）' };
  d.status = 'rejected';
  d.note = String(note ?? '').slice(0, 300);
  d.decidedAt = Date.now();
  if (!saveDrafts(dataDir, drafts)) return { ok: false, error: '存不下来' };
  return { ok: true, draft: d };
}

/** 被打回的瓶子草稿（含主人的意见，鱼要读它才知道怎么改） */
export function listRejectedDrafts(dataDir, { limit = 10 } = {}) {
  return pruneDone(loadDrafts(dataDir))
    .filter((d) => d && d.status === 'rejected')
    .sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0))
    .slice(0, limit);
}

/**
 * 把「被主人打回的草稿」排成一段话，塞进鱼每次碰瓶子时的返回里。
 *
 * ★ 为什么不靠投递：DSH 的 tool context 不传 sessionId，插件认不出鱼是在哪个
 *   会话里写的瓶子，所以「投给正在做的那边」做不到。改成「一碰就看见」——
 *   鱼不管在哪个窗口动手，只要调 fishpal_bottle，这段就在它眼前。
 * ★ 空数组返回空串：没被打回时整段不该出现，别留个没有内容的标题。
 */
export function formatRejectHint(rejected = []) {
  if (!Array.isArray(rejected) || !rejected.length) return '';
  const lines = [`⚠ 有 ${rejected.length} 只瓶子被主人打回了 —— 先看这个，再写新的：`];
  rejected.forEach((d, i) => {
    const said = d.note ? `他说的：${d.note}` : '（他没留意见，只说了不要这条）';
    const full = String(d.text ?? '');
    const body = full.slice(0, 60) + (full.length > 60 ? '…' : '');
    lines.push(`${i + 1}. ${said}`, `   被打回的是：「${body}」`);
  });
  lines.push('打回 ≠ 丢弃：正文归你，照这个意见重写一只，别去改他只是提意见的地方。');
  return '\n\n' + lines.join('\n');
}

function decide(dataDir, id, status) {
  const drafts = pruneDone(loadDrafts(dataDir));
  const d = drafts.find((x) => x && x.id === id && x.status === 'draft');
  if (!d) return { ok: false, error: '没有这条草稿（可能已经被处理过了）' };
  d.status = status;
  d.decidedAt = Date.now();
  saveDrafts(dataDir, drafts);
  return { ok: true, draft: d };
}

export function dropDraft(dataDir, id) {
  return decide(dataDir, id, 'dropped');
}

/**
 * 算出要发出去的报文。
 *
 * ★ 这份报文里**没有** fp_xxx、没有 QQ 群号、没有 IP。
 *   只有：正文、是否留位置、昵称（可选）、匿名公钥、签名。
 */
export async function buildBottlePacket(dataDir, id, now = new Date().toISOString()) {
  const drafts = loadDrafts(dataDir);
  const d = drafts.find((x) => x && x.id === id && x.status === 'draft');
  if (!d) return { ok: false, error: '没有这条草稿' };

  // ★ 2026-11-29（用户：「漂流瓶的密码是单独的，用一次换一次」）：
  //   每只瓶子一把新钥匙，私钥按 bottle_id 存本地。
  //   原来这里用的是 ensureAnonIdentity 的**长期**密钥 —— 所有瓶子同一把，
  //   别人能把「这些瓶子是同一个人扔的」串起来。
  //   匿名只是「不知道你是谁」，不等于「不能把你干的事连起来」。
  const made = newBottleKey(dataDir, d.id);
  if (!made.ok) return { ok: false, error: made.error };
  const mine = bottleKeyOf(dataDir, d.id);
  if (!mine) return { ok: false, error: '瓶子的钥匙没存下来，这只先别发（存盘失败）' };
  // ★ 过期时间也写进报文（手册 6.7 的风控）：
  //   收方不用回头问发送方就知道这只瓶子还值不值得看。
  //   算不出来就别硬编一个 —— 没有 expire_at 的老报文按「不知道过期时间」处理，
  //   那是事实，不是「永不过期」。
  const sentMs = Date.parse(now);
  // ★ 2026-12-01 用户：「选了那个显示群昵称的选项，但没有出现在正文里呀。」
  //   上一版把署名只放在 qq_nick 字段里，收件方 UI 把它排在正文下面一行，
  //   看着就像「选了没生效」。现在直接把署名拼进正文末尾 ——
  //   旧版本收件方也看得见（它读的就是 text），不用等对方升级。
  //   ⚠️ PoW 必须用**拼好之后**的正文，否则收方验不过。
  const signLine = String(d.qqNick || '').trim() ? `\n\n用户在QQ群的昵称：${String(d.qqNick).trim()}` : '';
  const bodyText = String(d.text ?? '') + signLine;
  const payload = {
    type: 'bottle',
    ver: 1,
    // ★ 2026-11-28：瓶子要有自己的 id，否则「回这一只」无从引用。
    //   用草稿 id（bd_…）：它在本机唯一，而且已经生成好了。
    bottle_id: String(d.id || ''),
    text: bodyText,
    enable_locate: Boolean(d.enableLocate),
    qq_nick: d.qqNick || null,
    // ★ 这只瓶子自己的公钥 —— 不是长期身份那把。
    //   别人拿到它才能加密回信，而且和其他瓶子不可关联。
    anon_pub: mine.exchange.public,
    anon_sign_pub: mine.signing.public,
    sent_at: now,
    expire_at: Number.isFinite(sentMs)
      ? new Date(sentMs + BOTTLE_TTL_DAYS * 86400_000).toISOString()
      : null,
  };
  // ★ 2026-11-29（安全模型三.3）：发之前先算 PoW。
  //   ★ 这步是 async 的 —— 算力证明要跑几百毫秒到几秒，同步算会把界面冻住。
  //   ★ nonce 必须在**签名之前**放进去：签名签的是整个 payload，
  //     先签后补 nonce 就等于签名作废。
  const solved = await pow.solvePow(bodyText, { bottleId: d.id, anonPub: mine.exchange.public });
  if (!solved.ok) {
    return { ok: false, error: `算力证明没算出来：${solved.reason}。这只先别发。` };
  }
  payload.nonce = solved.nonce;

  let signature;
  try {
    signature = signPayload(JSON.stringify(payload), mine.signing.private);
  } catch (e) {
    return { ok: false, error: '签名失败：' + (e?.message ?? e) };
  }
  return { ok: true, draft: d, packet: { ...payload, signature }, powMs: solved.ms, powTries: solved.tries };
}

// ── 发送限流（手册 6.7）────────────────────────────────────────────────
//   「单设备单日瓶子上限」+「同一匿名身份短时间投递上限」两条。
//   ★ 本机只有一对匿名密钥，所以两条落在同一个计数器上：
//     一天最多 DAILY_MAX 只，且两只之间至少隔 MIN_GAP_MIN 分钟。
//   ★ 计数只记**真的发出去**的（发失败不占额度），
//     否则一次网络抖动就白吃掉当天的一份配额。
//   ★ 日界按**本地日期**算，不按 UTC —— 主人眼里的「今天」是本地的今天。

export const DEFAULT_DAILY_MAX = 5;
export const DEFAULT_MIN_GAP_MIN = 10;
/** 计数留多久：够判「今天」「刚才」，又不至于把文件养肥 */
const SENT_KEEP_DAYS = 30;

function sentFile(dataDir) {
  return path.join(dataDir, 'bottle-sent.json');
}

function dayKey(ms) {
  const d = new Date(Number(ms) || 0);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function loadSent(dataDir) {
  let list = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(sentFile(dataDir), 'utf8'));
    if (Array.isArray(parsed?.sent)) list = parsed.sent;
  } catch (e) { swallow('bottle.js:691', e); /* 空 */ }
  const cut = Date.now() - SENT_KEEP_DAYS * 86400_000;
  return list.filter((s) => s && Number(s.at) > cut);
}

function saveSent(dataDir, list) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = sentFile(dataDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, sent: list }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    safeRename(tmp, sentFile(dataDir));
    return true;
  } catch {
    return false;
  }
}

/**
 * 现在还能不能发一只瓶子。
 * @returns {{ok:boolean, usedToday:number, dailyMax:number, remaining:number,
 *            minGapMin:number, waitSec:number, nextAllowedAt:number, reason:string|null}}
 */
export function checkSendQuota(
  dataDir,
  { now = Date.now(), dailyMax = DEFAULT_DAILY_MAX, minGapMin = DEFAULT_MIN_GAP_MIN } = {},
) {
  const max = Math.max(1, Number(dailyMax) || DEFAULT_DAILY_MAX);
  const gapMin = Math.max(0, Number(minGapMin) || 0);
  const gapMs = gapMin * 60_000;
  const sent = loadSent(dataDir);
  const today = dayKey(now);
  const usedToday = sent.filter((s) => dayKey(s.at) === today).length;
  const lastAt = sent.reduce((m, s) => Math.max(m, Number(s.at) || 0), 0);
  const base = {
    usedToday,
    dailyMax: max,
    remaining: Math.max(0, max - usedToday),
    minGapMin: gapMin,
    lastAt: lastAt || null,
  };

  if (usedToday >= max) {
    const d = new Date(now);
    const tomorrow = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
    return {
      ...base,
      ok: false,
      waitSec: Math.max(0, Math.ceil((tomorrow - now) / 1000)),
      nextAllowedAt: tomorrow,
      reason: `今天已经发过 ${usedToday} 只了（上限 ${max} 只/天），明天再说吧`,
    };
  }
  if (lastAt && now - lastAt < gapMs) {
    const next = lastAt + gapMs;
    const waitSec = Math.max(0, Math.ceil((next - now) / 1000));
    return {
      ...base,
      ok: false,
      waitSec,
      nextAllowedAt: next,
      reason: `刚发过一只，再等 ${Math.ceil(waitSec / 60)} 分钟（最短间隔 ${gapMin} 分钟）`,
    };
  }
  return { ...base, ok: true, waitSec: 0, nextAllowedAt: 0, reason: null };
}

/** 记一笔「真的发出去了」。发失败时**不要**调这个。 */
export function recordSent(dataDir, { now = Date.now(), draftId = '' } = {}) {
  const sent = loadSent(dataDir);
  sent.push({ at: Number(now) || Date.now(), draft: String(draftId || '') });
  if (!saveSent(dataDir, sent)) return { ok: false, error: '记不下发送记录（磁盘或权限问题）' };
  return { ok: true, count: sent.length };
}

// ── 昵称记忆（手册 6.7 的风控剩余项）─────────────────────────────────
//   「同一把匿名钥匙上次自称什么」——记下来，下次它不带名字时才能提示
//   「这只可能是那个叫 X 的」。★ 只是提示，不是身份：换一把钥匙就是换一个人，
//   昵称谁都能填，它不能当证据用。

function nickFile(dataDir) {
  return path.join(dataDir, 'bottle-nicks.json');
}

/** 最多记多少把钥匙，防文件无限长 */
const MAX_NICKS = 200;

export function loadNicks(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(nickFile(dataDir), 'utf8'));
    if (parsed?.nicks && typeof parsed.nicks === 'object') return parsed.nicks;
  } catch (e) { swallow('bottle.js:786', e); /* 空 */ }
  return {};
}

function saveNicks(dataDir, nicks) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    // 只留最近的 MAX_NICKS 个
    const entries = Object.entries(nicks)
      .filter(([, v]) => v && Number(v.at) > 0)
      .sort((a, b) => Number(b[1].at) - Number(a[1].at))
      .slice(0, MAX_NICKS);
    const tmp = nickFile(dataDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, nicks: Object.fromEntries(entries) }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    safeRename(tmp, nickFile(dataDir));
    return true;
  } catch {
    return false;
  }
}

/** 记一次「这把钥匙自称 X」。空值一律不记 —— 不把空白当成一个人。 */
export function rememberNick(dataDir, anonSignPub, nick, { now = Date.now() } = {}) {
  const key = String(anonSignPub || '').trim();
  const n = String(nick || '').trim().slice(0, 20);
  if (!key || !n) return { ok: false, error: '缺公钥或昵称' };
  const nicks = loadNicks(dataDir);
  nicks[key] = { nick: n, at: Number(now) || Date.now() };
  if (!saveNicks(dataDir, nicks)) return { ok: false, error: '记不下来（磁盘或权限）' };
  return { ok: true, nick: n };
}

/** 这把钥匙上次自称什么。没记过返回 null。 */
export function nickOf(dataDir, anonSignPub) {
  const key = String(anonSignPub || '').trim();
  if (!key) return null;
  const hit = loadNicks(dataDir)[key];
  return hit && hit.nick ? hit.nick : null;
}

/** 放行：标记 + 返回报文（真正发出去的是调用方） */
export async function approveDraft(dataDir, id, now) {
  const built = await buildBottlePacket(dataDir, id, now);
  if (!built.ok) return built;
  const r = decide(dataDir, id, 'approved');
  if (!r.ok) return r;
  return { ok: true, draft: r.draft, packet: built.packet };
}

// ══ 单条临时回复（bottle_reply）═════════════════════════════════════
//
// ★ 这是「QQ 邮箱漂流瓶回信」那种一次性通道：
//   一只瓶子 + 最多一条回信，回完通道永久关闭，**不建好友会话、不进好友列表、
//   不绑 thread**。它的存在只为「说一句」，不是「开始聊」。
//
// ★ 为什么必须写死「一条」：不封顶的匿名通道等于一条免费、无审核的私信管道，
//   最后一定会变成骚扰入口。上限本身才是安全设计。
//
// ★ 回信也走草稿 → 主人放行（跟瓶子同一个规矩）。鱼写的句子主人没看过就发出去，
//   那等于把「审阅」这一步让给了对端。

/** 回信字数上限。比瓶子短 —— 这是「说一句」，不是「写一封信」。 */
export const REPLY_MAX_CHARS = 300;
/** 回信单独限流：不跟发瓶共用额度（两件事的风险不一样） */
export const REPLY_DAILY_MAX = 10;
export const REPLY_MIN_GAP_MIN = 3;

function replyFile(dataDir) {
  return path.join(dataDir, 'bottle-replies.json');
}

export function loadReplies(dataDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(replyFile(dataDir), 'utf8'));
    if (Array.isArray(parsed?.replies)) return parsed.replies;
  } catch (e) { swallow('bottle.js:866', e); /* 空 */ }
  return [];
}

function saveReplies(dataDir, replies) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    // 只留最近 300 条：回信记录是给日志/回溯用的，不是长期档案
    const keep = replies.slice(-300);
    const tmp = replyFile(dataDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, replies: keep }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    safeRename(tmp, replyFile(dataDir));
    return true;
  } catch {
    return false;
  }
}

/** 这只瓶子回过没有（只有 approved 才算回过；草稿不算，还能改） */
export function hasReplied(dataDir, bottleId) {
  const key = String(bottleId || '');
  if (!key) return false;
  return loadReplies(dataDir).some((r) => r && r.bottleId === key && r.status === 'approved');
}

/** 这只瓶子的回复记录（含草稿），给界面用 */
export function replyOf(dataDir, bottleId) {
  const key = String(bottleId || '');
  if (!key) return null;
  return loadReplies(dataDir).find((r) => r && r.bottleId === key) || null;
}

/** 待放行的回信草稿 */
export function listReplyDrafts(dataDir) {
  return loadReplies(dataDir).filter((r) => r && r.status === 'draft');
}

/**
 * 建一条回信草稿。
 * ★ 已经回过（approved）的瓶子一律拒绝 —— 这是「一条通道只说一句」的硬闸门，
 *   放在这里而不是只放在界面上：界面的置灰能被绕过，后端不行。
 */
export function createReplyDraft(dataDir, { bottleId, text, toAnonPub = '', qqNick = '', enableLocate = false } = {}) {
  const key = String(bottleId || '').trim();
  if (!key) return { ok: false, error: '不知道回哪只瓶子（缺 bottleId）' };
  const body = String(text ?? '').trim();
  if (!body) return { ok: false, error: '回信不能是空的' };
  if (body.length > REPLY_MAX_CHARS) {
    return { ok: false, error: `太长了（${body.length} 字），回一句最多 ${REPLY_MAX_CHARS} 字` };
  }
  if (hasReplied(dataDir, key)) {
    return { ok: false, error: '这只瓶子已经回过了，临时通道已关闭（一只瓶子只能说一句）' };
  }
  const replies = loadReplies(dataDir);
  const draft = replies.find((r) => r && r.bottleId === key && r.status === 'draft');
  const rec = {
    bottleId: key,
    text: body,
    toAnonPub: String(toAnonPub || ''),
    // ★ 2026-12-01 用户：「回信应该也可以这样子」—— 署名跟瓶子同一套。
    //   瓶子早就有 qqNick/enableLocate，回信一直一个字段都没有。
    qqNick: String(qqNick || '').trim().slice(0, 20),
    enableLocate: Boolean(enableLocate),
    status: 'draft',
    createdAt: Date.now(),
  };
  if (draft) {
    // 再写一次就是改草稿 —— 只有还没放行的才允许改
    draft.text = body;
    draft.toAnonPub = rec.toAnonPub;
    draft.qqNick = rec.qqNick;
    draft.enableLocate = rec.enableLocate;
    draft.createdAt = rec.createdAt;
  } else {
    replies.push(rec);
  }
  if (!saveReplies(dataDir, replies)) return { ok: false, error: '回信存不下（磁盘或权限问题）' };
  return { ok: true, reply: rec };
}

/**
 * 改一条回信草稿的「署名」设置（★ 2026-12-01 用户：「回信也应该可以这样子」）。
 * ★ 跟瓶子一个道理：正文是鱼写的、只读，署名归主人，放行时一起提交。
 */
export function setReplyMeta(dataDir, bottleId, { qqNick, enableLocate } = {}) {
  const key = String(bottleId || '').trim();
  const replies = loadReplies(dataDir);
  const rec = replies.find((r) => r && r.bottleId === key && r.status === 'draft');
  if (!rec) return { ok: false, error: '没有这条回信草稿（可能已经放过或丢掉了）' };
  if (typeof enableLocate === 'boolean') rec.enableLocate = enableLocate;
  if (typeof qqNick === 'string') rec.qqNick = qqNick.trim().slice(0, 20);
  if (!saveReplies(dataDir, replies)) return { ok: false, error: '存不下来' };
  return { ok: true, reply: rec };
}

export function dropReply(dataDir, bottleId) {
  const key = String(bottleId || '');
  const replies = loadReplies(dataDir);
  const hit = replies.find((r) => r && r.bottleId === key && r.status === 'draft');
  if (!hit) return { ok: false, error: '没有这条回信草稿' };
  hit.status = 'dropped';
  hit.decidedAt = Date.now();
  if (!saveReplies(dataDir, replies)) return { ok: false, error: '存不下来' };
  return { ok: true, reply: hit };
}

/** 回信的发送限流（跟瓶子分开算） */
export function checkReplyQuota(
  dataDir,
  { now = Date.now(), dailyMax = REPLY_DAILY_MAX, minGapMin = REPLY_MIN_GAP_MIN } = {},
) {
  const max = Math.max(1, Number(dailyMax) || REPLY_DAILY_MAX);
  const gapMin = Math.max(0, Number(minGapMin) || 0);
  const gapMs = gapMin * 60_000;
  const sent = loadReplies(dataDir).filter((r) => r && r.status === 'approved' && Number(r.sentAt) > 0);
  const today = dayKey(now);
  const usedToday = sent.filter((r) => dayKey(r.sentAt) === today).length;
  const lastAt = sent.reduce((m, r) => Math.max(m, Number(r.sentAt) || 0), 0);
  const base = {
    usedToday,
    dailyMax: max,
    remaining: Math.max(0, max - usedToday),
    minGapMin: gapMin,
    lastAt: lastAt || null,
  };
  if (usedToday >= max) {
    const d = new Date(now);
    const tomorrow = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    return {
      ...base,
      ok: false,
      waitSec: Math.ceil((tomorrow - now) / 1000),
      nextAllowedAt: tomorrow,
      reason: `今天已经回过 ${usedToday} 条（上限 ${max} 条/天）`,
    };
  }
  if (lastAt && now - lastAt < gapMs) {
    const next = lastAt + gapMs;
    const waitSec = Math.max(0, Math.ceil((next - now) / 1000));
    return { ...base, ok: false, waitSec, nextAllowedAt: next, reason: `刚回过一条，再等 ${Math.ceil(waitSec / 60)} 分钟` };
  }
  return { ...base, ok: true, waitSec: 0, nextAllowedAt: 0, reason: null };
}

/**
 * 算出要发出去的 bottle_reply 报文。
 * ★ 跟瓶子报文一样：**不含正式 fp、不含群号**。签名用那对匿名密钥。
 * ★ 报文里带 is_temp_channel / has_replied —— 收方一眼看出「这条没有后续」，
 *   不会把它当成聊天开头继续回。
 */
export async function buildReplyPacket(dataDir, bottleId, now = new Date().toISOString()) {
  const key = String(bottleId || '').trim();
  const replies = loadReplies(dataDir);
  const rec = replies.find((r) => r && r.bottleId === key && r.status === 'draft');
  if (!rec) return { ok: false, error: '没有这条回信草稿（可能已经放过或丢掉了）' };
  const anon = ensureAnonIdentity(dataDir);
  // ★ 2026-11-29：正文加密。拿不到对方公钥就**发不出去**，绝不退化成明文 ——
  //   发一条「看上去加密了其实没有」的回信，比不发更坏。
  const peerPub = String(rec.toAnonPub || '');
  if (!peerPub) {
    return { ok: false, error: '这只瓶子没带对方的公钥，加密不了（旧版瓶子回不了）' };
  }
  // ★ 2026-12-01 用户：「还有这个回信应该也可以这样子。」
  //   回信正文是加密的（sealed），署名也一起封进去 ——
  //   收件方解密后看到的就是带落款的整段话。
  const replySign = String(rec.qqNick || '').trim()
    ? `\n\n用户在QQ群的昵称：${String(rec.qqNick).trim()}`
    : '';
  const sealed = sealReplyText(
    anon.exchange.private,
    peerPub,
    { text: String(rec.text ?? '') + replySign, sentAt: now },
    key
  );
  if (!sealed) return { ok: false, error: '加密失败（对方的公钥可能不合法）' };
  const sentMs = Date.parse(now);
  const payload = {
    type: 'bottle_reply',
    // ★ 2026-11-29（用户：「别人收到回信是要走私密的，不要让其他人看到」）：
    //   ver 2 = 正文加密。用【我的匿名私钥】+【瓶子里对方的公钥】做 ECDH，
    //   密文只有原丢瓶人拿他自己那只瓶子的私钥才解得开。
    //   ★ 拿不到对方公钥就**发不出去**，绝不退化成明文 —— 那等于骗人。
    ver: 2,
    bottle_id: key,
    reply_to_bottle_id: key,
    is_temp_channel: true,
    has_replied: true,
    // ★ 2026-12-01：署名跟瓶子同一个规矩 —— 明文放在报文外层，
    //   正文本身还是加密的（sealed），署名只是「谁回的」，不是内容。
    qq_nick: String(rec.qqNick || '').trim() || null,
    enable_locate: Boolean(rec.enableLocate),
    sealed, // 密文，代替 ver 1 的明文 text
    anon_pub: anon.exchange.public,
    anon_sign_pub: anon.signing.public,
    sent_at: now,
    expire_at: Number.isFinite(sentMs)
      ? new Date(sentMs + BOTTLE_TTL_DAYS * 86400_000).toISOString()
      : null,
  };
  // ★ 2026-11-29（安全模型四.2）：回信也得算 PoW。
  //   ★ base 用**密文** sealed —— 收方在解密之前手里只有密文，
  //     用明文当 base 的话他根本验不了（拿不到明文）。
  const solved = await pow.solvePow(sealed, { bottleId: key, anonPub: anon.exchange.public });
  if (!solved.ok) {
    return { ok: false, error: `回信的算力证明没算出来：${solved.reason}` };
  }
  payload.nonce = solved.nonce;

  let signature;
  try {
    signature = signPayload(JSON.stringify(payload), anon.signing.private);
  } catch (e) {
    return { ok: false, error: '签名失败：' + (e?.message ?? e) };
  }
  return { ok: true, reply: rec, packet: { ...payload, signature }, powMs: solved.ms };
}

/**
 * 打回一条回信草稿（带主人的审批意见）。
 * ★ 跟瓶子草稿同一个道理：主人审的是「发不发」，不是「改成什么」。
 *   意见写下来，鱼下一次自己重写 —— 界面不给主人输入正文的地方。
 */
export function rejectReply(dataDir, bottleId, note = '') {
  const key = String(bottleId || '');
  const replies = loadReplies(dataDir);
  const rec = replies.find((r) => r && r.bottleId === key && r.status === 'draft');
  if (!rec) return { ok: false, error: '没有这条回信草稿' };
  rec.status = 'rejected';
  rec.note = String(note ?? '').slice(0, 300);
  rec.decidedAt = Date.now();
  if (!saveReplies(dataDir, replies)) return { ok: false, error: '存不下来' };
  return { ok: true, reply: rec };
}

/** 被打回的回信（含主人的意见） */
export function listRejectedReplies(dataDir, { limit = 10 } = {}) {
  return loadReplies(dataDir)
    .filter((r) => r && r.status === 'rejected')
    .sort((a, b) => (b.decidedAt || 0) - (a.decidedAt || 0))
    .slice(0, limit);
}

/**
 * 把「被主人打回的回信」排成一段话。
 *
 * ★ 跟 formatRejectHint 一个道理（插件不知道鱼在哪个会话，所以靠「一碰就看见」），
 *   但回信有一处不同：一只瓶子只说一句，通道发完就关 ——
 *   打回之后那条回信就作废了，鱼得照意见重写一条，而不是「改改原来那句」。
 *   这句差别必须写出来，不然鱼会以为还能回去编辑。
 * ★ 空数组返回空串：没被打回时整段不该出现。
 */
export function formatReplyRejectHint(replies = []) {
  if (!Array.isArray(replies) || !replies.length) return '';
  const lines = [`⚠ 有 ${replies.length} 条回信被主人打回了 —— 先看这个，再写新的：`];
  replies.forEach((r, i) => {
    const said = r.note ? `他说的：${r.note}` : '（他没留意见，只说了不要这条）';
    const full = String(r.text ?? '');
    const body = full.slice(0, 60) + (full.length > 60 ? '…' : '');
    lines.push(`${i + 1}. ${said}`, `   被打回的是：「${body}」`);
  });
  lines.push('回信打回 ≠ 那只瓶子也没了：瓶子还在，但一只瓶子只说一句，照意见重写一条。');
  return '\n\n' + lines.join('\n');
}

/** 把一条回信标成「已回」（通道从此关闭）。★ 发成功之后才调它。 */
export function markReplyApproved(dataDir, bottleId, { now = Date.now() } = {}) {
  const key = String(bottleId || '');
  const replies = loadReplies(dataDir);
  const rec = replies.find((r) => r && r.bottleId === key && r.status === 'draft');
  if (!rec) return { ok: false, error: '没有这条回信草稿' };
  rec.status = 'approved';
  rec.decidedAt = Number(now) || Date.now();
  rec.sentAt = Number(now) || Date.now();
  if (!saveReplies(dataDir, replies)) return { ok: false, error: '存不下来' };
  return { ok: true, reply: rec };
}

