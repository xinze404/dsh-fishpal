import { swallow, setSwallowDataDir, swallowedStats } from './swallow.js';
/**
 * fishpal 插件入口（协议层对齐规格 v1.1 第五章）
 *
 * 数据流 —— 收发都按规格 12.1 的硬顺序，不调换：
 *
 * 接收：transport 收密文 → 拆信封 → AAD 校验 → 解密 → 结构校验 → 验签
 *       → 时间窗 → nonce/id 去重 → 方向性风险 → 注入（followup / steer / inject）
 *
 * 发送：Agent 调 fishpal_send → 档位/隐私/预算(占位) → build → sign → seal
 *       → publish
 *
 * ★ export const inject 必须声明，否则 Cordis 静默跳过整个插件。
 */
import { defineTool } from './toolshim.js';
import { ensureIdentity } from './identity.js';
import {
  loadConfig,
  saveConfig,
  createConfig,
  applyPairing,
  isPaired,
  isDndNow,
  setDnd as setDndConfig,
  setLocked as setLockedConfig,
  setProactive as setProactiveConfig,
  setBottle as setBottleConfig,
  // ★ 多人（2026-11-28）：一个人一条通道，peers 是目录
  listPeers,
  getPeer,
  upsertPeer,
  removePeer,
} from './config.js';
import { createPeer, channelOf, topicOf } from './peer.js';
import { deriveSharedKey, signPayload } from './crypto.js';
import * as pairing from './pairing.js';
import * as budget from './budget.js';
import * as loop from './loop.js';
import * as audit from './audit.js';
import * as unpair from './unpair.js';
import * as recall from './recall.js';
import * as backup from './backup.js';
import * as router from './router.js';
import * as deliveryMap from './delivery-map.js';
import * as pendingQ from './pending-questions.js';
import * as friends from './friends.js';
import * as exportMod from './export.js';
import * as configPack from './config-pack.js';
// ★ 2026-11-28：补上 scanOutbound —— 之前只有 loadPrivacyList 进了 import，
//   而 fishpal_send 的「脱敏档」和这次的漂流瓶回信都在调它。
//   命中脱敏规则时会直接 ReferenceError（不是拦下，是整条崩）——
//   真点火测出来的。
// ★ 2026-11-29：主动隐私清单要的四个写入口也在这里 ——
//   漏一个就是「工具注册了，一调就 ReferenceError」的静默故障。
import {
  createPreExecuteGuard,
  loadPrivacyList,
  loadWhitelist,
  scanOutbound,
  listPrivacy,
  addPrivacyItem,
  revisePrivacyItem,
  decidePrivacyItem,
} from './privacy.js';
import * as P from './protocol.js';
import { applyBlocklist } from './charfilter.js';

/**
 * 「最近投递」环形缓冲（H5，2026-12-04）。
 *
 * ★ 为什么要有它：现在想知道「刚才那条到底送没送到」只能翻日志、grep 时间戳。
 *   而这件事在状态页上一眼就该看得见 —— 尤其「已排队等投」和「投递失败」
 *   这两种结果长得像但意思完全不同（一个没丢、一个真丢了）。
 *
 * 只记**结果和元数据**，不记正文：这条记录会出现在界面上，也会进诊断工具，
 * 正文没必要跟着走。
 */
const RECENT_DELIVERY_MAX = 50;
const recentDeliveries = [];

/**
 * @param {{type:string, from:string, id:string, outcome:'delivered'|'queued'|'failed',
 *          reason?:string, suspicious?:boolean}} rec
 */
export function recordDelivery(rec) {
  recentDeliveries.push({ ...rec, at: new Date().toISOString() });
  if (recentDeliveries.length > RECENT_DELIVERY_MAX) {
    recentDeliveries.splice(0, recentDeliveries.length - RECENT_DELIVERY_MAX);
  }
}

/** 最近投递（新的在前）。n 不给就全给。 */
export function recentDeliveryList(n = RECENT_DELIVERY_MAX) {
  return recentDeliveries.slice(-n).reverse();
}
import { createTransport } from './transport.js';
import {
  createPresence,
  STATE as PRESENCE_STATE,
  sealedPresenceTopic,
  presenceSealKey,
  parseSealedPacket,
} from './presence.js';
import { renderUi, normalizeAvatar } from './ui.js';
import { startSettingsServer, BUDGET_PRESETS } from './localserver.js';
import * as guard from './guard.js';
import * as stateMod from './state.js';
// ★ 消息按好友分组（纯函数，测试和产品用同一份）
import { groupMessagesByPeer } from './mailbox-group.js';
import * as room from './room.js';
// ★ 2026-12-04：统一异常隔离。DSH 对插件里的 uncaught exception / unhandled rejection
//   是 exit(1)，一个没接住的定时器能带走整个进程（11-30、12-03 两次都是这么崩的）。
import { safeInterval as safeIntervalRaw, safeOn as safeOnRaw, safeTimer as safeTimerRaw } from './safe.js';

/** 统一带上 log 的 safeInterval —— 每个定时器一个名字，日志里能看出是谁 */
const safeInterval = (fn, ms, name) =>
  safeIntervalRaw(fn, ms, { name, log: (s) => log(s) });
const safeOn = (emitter, event, fn, name) =>
  safeOnRaw(emitter, event, fn, { name, log: (s) => log(s) });
const safeTimer = (fn, ms, name) => safeTimerRaw(fn, ms, { name, log: (s) => log(s) });
import { startHeartbeat } from './heartbeat.js';
import { buildDaily, saveNote, noteOf, dayKey, promptedDay, markPrompted } from './daily.js';
import * as bottle from './bottle.js';
import * as bottleCrypto from './bottle-crypto.js';
import * as bottleDedup from './bottle-dedup.js';
// ★ 2026-11-30（手册 §6 / §3.3 / §4.4）：漂流瓶的统一闸门。
//   开关、安全模式、出站 PII 预检、入站正文哈希去重全在里面 ——
//   散在三个文件里写，早晚有一处忘掉。
import * as gate from './bottle-gate.js';
import * as bottleAck from './bottle-ack.js';
// ★ 2026-12-01 用户：「收到的瓶子肯定是要有历史记录的。回信也是。」
//   一条 = 一个瓶子 + 它的回信（收藏馆合并成一块就看这个文件）。
import * as bottleHistory from './bottle-history.js';
import * as bottleLoop from './bottle-loop.js';

/**
 * 漂流瓶一次发几遍（2026-11-29 用户：「确保很多人收到也可以选择循环几次」）
 *
 * ★ 公共池没有回执 —— 发一次谁也不知道有没有人收到。
 *   同一份报文连发几遍，收的人靠 bottle-dedup 去重，只会看到一只。
 * ★ 不是越多越好：每多一遍，池子里就多一份同样大小的报文。
 *   3 遍足够覆盖「这一刻刚好没连上」的人；再多就是纯噪音。
 */
const BOTTLE_BROADCAST_COPIES = 3;
/** 两遍之间隔多久（毫秒）—— 太密等于一次发三份，起不到覆盖作用 */
const BOTTLE_BROADCAST_GAP_MS = 4000;
import * as report from './report.js';
import * as adapter from './adapter.js';
import { createLocalMemoryAdapter } from './memory-bridge.js';
import * as stats from './stats.js';
import * as context from './context.js';
import * as invite from './invite.js';
import * as visit from './visit.js';
import fs from 'node:fs';
import net from 'node:net';

/**
 * 官方 QQ 群号（手册 5.2：内置在插件里，只在 UI 固定展示）。
 *
 * ★ 为什么写死在代码里、不做成用户能改的开关：
 *   这个群是所有人「认识彼此」的唯一公共入口。一旦允许改，
 *   有人改成一个陌生群，或者两个人在不同的群里，
 *   整个「加好友链路」（5.6）就断了 —— 而且断得很安静，报不出错。
 * ★ 官方 QQ 群号是**有意公开**的「认识路径」：只在界面固定展示、只读、不进任何报文。
 *   它出现在包里是设计，不是泄露 —— 隐私扫描器会把群号标成红区（因为它能关联到人），
 *   但那套规则管的是「不该流出的东西」，管不着「本来就是入口的东西」。判据是用途，不是形态。
 *   config 里留了 `qqGroup` 可以覆盖，但那是运维动作，不是日常设置。
 */
const DEFAULT_QQ_GROUP = '1135785869';
import path from 'node:path';
import os from 'node:os';

export const name = 'fishpal';
export const inject = ['agents', 'tools', 'sessionController', 'workspaceRegistry'];

// ★ 2026-12-16：正在发、还没写进 bottle-sent.json 的瓶子 id。
//   公共池是广播：publish 一返回，自己发的报文就可能已经绕回来，
//   而 recordSent 要等 publish 之后才写盘 —— 闸门读文件时还是旧的，
//   于是自己丢的瓶子被打包成「捡到一只漂流瓶（等主人过目）」。
//   发送前先往这里放，发送落账后移除；闸门两边都认。
const inflightBottleIds = new Set();

const log = (m) => {
  const line = '[fishpal] ' + m;
  console.log(line);
  // ★ 2026-11-29：**同时落一份到文件**。以前只 console.log —— DSH 从 GUI 启动时
  //   这段输出根本看不到，于是「工作区没建出来」这种事只能靠猜、每猜一次要重启一次。
  //   改文件之后，任何一步失败都能事后翻，不用再靠「再重启一次看看」。
  //   超过 512KB 截掉前一半，不会无限长。
  try {
    // ★ 跟 dataDir() 用同一套解析顺序，否则日志和状态会分居两处 ——
    //   本机就踩过：状态在 D:\fishpal-data（用户级 FISHPAL_DATA_DIR），
    //   日志在 ~/.fishpal，于是「读 room.json 读了一整天旧文件」。
    const dir =
      process.env.FISHPAL_DATA_DIR ||
      path.join(process.env.USERPROFILE || process.env.HOME || '.', '.fishpal');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'fishpal.log');
    try {
      if (fs.statSync(file).size > 512 * 1024) {
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        fs.writeFileSync(file, lines.slice(Math.floor(lines.length / 2)).join('\n'), 'utf8');
      }
    } catch (e) { swallow('index.js:190', e); /* 首次没有这个文件 */ }
    fs.appendFileSync(file, new Date().toISOString() + ' ' + line + '\n', 'utf8');
  } catch (e) { swallow('index.js:194', e); /* 写不进日志不该影响任何功能 */ }
};

/**
 * 配对成功后把对端登记进好友列表（2026-11-28 补的）。
 *
 * ★ 为什么必须补这一步：`config.peerFp`（当前通信对象）和 `friends.json`（好友列表）
 *   是两套数据。以前 `fishpal_pair` 只写前者，结果面板、信任级别、隐私清单全对着
 *   一条**旧记录**，真正在用的那条反而不在列表里 —— 而且不报错，
 *   只是安静地不对，比报错难查。
 *
 * ★ 为什么只登记、不授权（2026-11-28 朋友指出的，我改了）：
 *   最初这版顺手写了 `trustLevel: 'trusted'` + `level: 'advise'`，
 *   把「配对」和「开门」捆成了一步。那是越界的 ——
 *   配对证明的只是「对面握着那把私钥」（SAS 核过），
 *   **不证明对面是谁**。自动设成 trusted 等于配对那一刻就拆了保护模式，
 *   用户再没有「让第一条消息先进隔离区看一眼」的机会。
 *   信任该由用户自己给（`fishpal_trust`），不该是配对的副作用。
 *
 *   所以这里**只置顶**。信任级别和档位一个都不碰：
 *   新条目会被 ensurePeer 建成空对象，peerEntry 兜底就是 stranger + 跟随全局，
 *   也就是「第一条消息先进隔离区」—— 这正是要的默认。
 *   已有条目走 patch 语义，不传的字段原样保留，不会把用户设过的信任冲掉。
 *
 * ★ 为什么吞掉异常：这一步失败不该让配对失败。通信本身已经建好了，
 *   好友条目是附加信息；为了附加信息把主流程带崩是本末倒置。
 *   写失败会留一行 warn，能查得到。
 */
function rememberPairedFriend(fp) {
  try {
    // 只置顶。trustLevel / level 都不传 —— 交给用户。
    const r = friends.updateFriend(String(fp), { pinned: true });
    if (!r || r.ok !== true) {
      log(`⚠️ 配对成功，但写好友列表没成功（不影响收发）：${r?.error ?? '未知原因'}`);
    }
  } catch (e) {
    log(`⚠️ 配对成功，但写好友列表抛错（不影响收发）：${e?.message ?? e}`);
  }
}

/**
 * 规格 13.1 版本自检。
 *
 * ★ 为什么要自己查：`engines.dsh` 是**声明性**字段，加载器不强制。写在 package.json
 *   里不等于真验过，所以得在 apply 开头看一眼。
 *
 * ★ 为什么不是照规格字面写（undefined 就 throw）：
 *   规格写的是 `const hostVersion = ctx.version`，并要求拿不到就拒绝加载。
 *   但 2026-11-27 在本机实测：profile 依赖里没有任何 cordis/基座包，已装插件
 *   **一个都没用** `ctx.version` —— 说明这代 DSH 没往 ctx 上挂版本号。
 *   照字面写 undefined→throw，会让插件在**所有**现有安装上直接起不来。
 *   那不是保护，是自残。
 *
 * ★ 2026-11-28 又改了一次（朋友在自己机器上抓到的，是个真会咬人的 bug）：
 *   上一版这里维护一份硬编码清单 `['0.2.1','0.2.2','0.2.1-rc.2']`，跟 package.json
 *   的 `engines.dsh = ">=0.2.1-rc.2 <0.3.0"` 是**两份真相**。宿主升到 0.2.1-rc.5，
 *   清单没跟上，apply 直接抛错 —— 22 个工具全不出现。
 *   更难看的是：报错说「只支持 A B C」，而它自己的 engines 声明明明容得下 rc.5。
 *
 *   两处一起改了：
 *   ① 不再维护清单。直接读 package.json 的 `engines.dsh` 当唯一真相源 ——
 *      一份数据只写一次，就不会自己跟自己打架。
 *   ② **不满足也不再抛错，只警告。** 加载时硬拒是最粗暴的闸门：插件全废，
 *      而用户手里没有任何可操作的办法（只能去搜环境变量）。
 *      rc 阶段真有不兼容，运行时自然会炸在具体那一句上 —— 那才是可定位的信号。
 *
 * 逃生舱照留：FISHPAL_SKIP_VERSION_CHECK=1（这时连警告都不打）。
 */

/** package.json 里声明的宿主范围。读不到就当没有约束。 */
function declaredDshRange() {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(raw);
    return pkg && pkg.engines && pkg.engines.dsh ? String(pkg.engines.dsh) : null;
  } catch {
    return null;
  }
}

/** 解析 X.Y.Z / X.Y.Z-pre.N。解析不了返回 null（＝不知道，别当成不合格）。 */
function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    String(v).trim(),
  );
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

/**
 * prerelease 段比较（semver 2.0 那条）：
 * 数字段按数字比、非数字段按字典序、数字段 < 非数字段、短的更小。
 */
function comparePre(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (xn) {
      return -1;
    } else if (yn) {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** 完整版本比较：主次补丁 → prerelease（带 pre 的比不带的**小**）。 */
function compareSemver(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  const aEmpty = a.pre.length === 0;
  const bEmpty = b.pre.length === 0;
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;
  return comparePre(a.pre, b.pre);
}

/**
 * 够用的 range 匹配：空格分隔的 AND，每项可带 >= <= > < = 前缀。
 *
 * ★ 故意不实现 semver 的「prerelease 排除」规则 —— 那条会把 `0.2.5-rc.1` 判成
 *   不满足 `>=0.2.1 <0.3.0`，跟这里的目的正好相反（我们要的是别误伤）。
 *   简化是有意的，不是漏了。
 *
 * @returns true / false / null（null = 解析不了，别下结论）
 */
function satisfiesRange(version, range) {
  const v = parseSemver(version);
  if (!v) return null;
  const terms = String(range).trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return null;
  for (const term of terms) {
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(term);
    if (!m) return null;
    const op = m[1] || '=';
    const target = parseSemver(m[2]);
    if (!target) return null;
    const c = compareSemver(v, target);
    const pass =
      op === '>='
        ? c >= 0
        : op === '<='
          ? c <= 0
          : op === '>'
            ? c > 0
            : op === '<'
              ? c < 0
              : c === 0;
    if (!pass) return false;
  }
  return true;
}

export function checkHostVersion(ctx) {
  let hostVersion;
  try {
    hostVersion = ctx && ctx.version;
  } catch {
    hostVersion = undefined;
  }

  const range = declaredDshRange();
  const bypass = process.env.FISHPAL_SKIP_VERSION_CHECK === '1';

  if (!hostVersion) {
    // 宿主不暴露版本（2026-11 这代就是这样）。不拦，只留痕 —— 拒绝对谁都没好处。
    log(`· 宿主没暴露版本号，跳过版本比对${range ? `（engines.dsh: ${range}）` : ''}`);
    return { ok: true, bypassed: 'no-host-version', range };
  }

  const v = String(hostVersion);

  if (bypass) {
    log(`⚠️ 版本自检被跳过（FISHPAL_SKIP_VERSION_CHECK=1），host=${v}`);
    return { ok: true, bypassed: 'env', hostVersion: v, range };
  }

  if (!range) {
    log(`· package.json 里没写 engines.dsh，跳过比对（host=${v}）`);
    return { ok: true, bypassed: 'no-range', hostVersion: v };
  }

  const verdict = satisfiesRange(v, range);
  if (verdict === true) return { ok: true, hostVersion: v, range };

  // ★ 关键：不满足也不抛错。
  //   加载时一刀切会让整包工具消失，而用户没有可操作的办法。警告足够 ——
  //   真有 API 不兼容，运行时会在具体那一句上炸，那比加载时拦掉更好定位。
  if (verdict === null) {
    log(`⚠️ 宿主版本「${v}」解析不了，跟 engines.dsh（${range}）没法比；照常加载。`);
    return { ok: true, unverified: true, hostVersion: v, range };
  }

  log(
    `⚠️ 宿主版本 ${v} 不在 engines.dsh（${range}）范围内 —— 照常加载，但这一组合没验过。` +
      '出问题先看这一行，再用 FISHPAL_SKIP_VERSION_CHECK=1 可静音。',
  );
  return { ok: true, outOfRange: true, hostVersion: v, range };
}

/** 出厂档位：规格 6.5，默认只允许闲聊 */
const DEFAULT_LEVEL = 'chat-only';
// ★ 2026-12-09（外部评审 #9）：这里原来有一张 LEVEL_ALLOWS（档位 → 允许的消息类型），
//   定义完全仓零引用 —— 是张死表。档位判定实际发生在 guard.js / friends.js 里。
//   留着它会让人以为改这张表就能改行为（改了没用），删掉。
//   要改「chat-only / advise 各能发什么」，去 guard.js 找真正那道闸。

function applyInner(ctx, config = {}) {
  // 规格 13.1：先查宿主版本。拿得到就精确比，拿不到警告放行（见 checkHostVersion）。
  checkHostVersion(ctx);

  // ── 身份 ────────────────────────────────────────────────────────────────
  const { identity, created } = ensureIdentity();
  log(`身份 ${identity.id}${created ? '（首次生成）' : ''}`);

  // ── 配置 ────────────────────────────────────────────────────────────────
  let cfg = loadConfig();
  if (!cfg) {
    cfg = createConfig({ me: process.env.FISHPAL_ME || config.me || 'fish', meFp: identity.id });
    saveConfig(cfg);
    log('没有配置，已生成空白配置（尚未配对）');
  }
  if (cfg.meFp !== identity.id) {
    log(`⚠️ 配置里的 meFp 与当前身份不一致（${cfg.meFp} vs ${identity.id}），以身份为准`);
    cfg.meFp = identity.id;
    saveConfig(cfg);
  }

  // ── 启动时清一次过期的 pending ──────────────────────────────────────────
  // ★ 2026-12-09 夜（第六轮评审 #3）：光靠「写路径清」有个洞 —— 配到一半就
  //   **再也不碰配对**的人（requester 超时没人应、陌生人请求你没理完），
  //   永远不会再走 savePending / selectPending，那笔带 myTmpPriv 的 json
  //   就一直躺在 %FISHPAL_HOME%\pending\ 里。启动时扫一遍兜底。
  //   同步做（几个文件的 stat + unlink）不影响启动；出错只记日志，绝不拦启动。
  try {
    const purged = pairing.purgeExpired();
    if (purged > 0) log(`清掉 ${purged} 笔过期的待确认配对（含临时私钥）`);
  } catch (e) {
    log(`⚠️ 启动时清理过期 pending 失败：${e?.message ?? e}`);
  }

  // ── 记忆适配：把 A2A 对话接进长期记忆（规格 8.2 / 8.3）───────────────
  // ★ 这就是「接口在，但没人来调」缺的那一半。以前 registerMemoryAdapter 只 export，
  //   没有任何一方注册 —— 界面永远显示「没接」，A2A 对话只留在 mailbox。
  //   现在默认接本地记忆桥（写 dsh-core-memory 的归档），走 remember/recall 契约。
  // ★ 不覆盖外部接入方：已经有别的插件调 registerMemoryAdapter 时，让它优先。
  // ★ 关掉：环境变量 FISHPAL_MEMORY_ADAPTER=off，或配置里 memoryAdapter:'off'。
  // ★ 测试/点火自动跳过：数据目录在系统临时目录里 = 这是自测环境，
  //   绝不能把样本写进真实记忆库（开发脚本大多把 FISHPAL_HOME 建在 tmp）。
  const fhRaw = process.env.FISHPAL_HOME || process.env.FISHPAL_DATA_DIR || path.join(os.homedir(), '.fishpal');

  // ★ 2026-12-09（外部评审 #1）：全库 100+ 处 swallow() 一个都没传 dataDir，
  //   于是「留个落点」只落在内存 Map 里，谁也没读过。这里设一次默认目录，
  //   之后每条被吞的错误都写 <数据目录>/swallowed.jsonl，调用点不用改。
  try {
    setSwallowDataDir(fhRaw);
  } catch (e) {
    log(`⚠️ 设置「被吞错误」落盘目录失败：${e?.message ?? e}`);
  }

  const inTempDir = path.resolve(fhRaw).startsWith(path.resolve(os.tmpdir()));
  // 点火脚本要验「真的接上了」，它会故意把数据目录建在 tmp —— 给它一个显式开关。
  const forceInTemp = process.env.FISHPAL_MEMORY_FORCE === '1';
  const memorySwitch =
    String(process.env.FISHPAL_MEMORY_ADAPTER || '').toLowerCase() !== 'off' &&
    String(cfg.memoryAdapter || '').toLowerCase() !== 'off' &&
    (forceInTemp || !inTempDir);
  if (memorySwitch && adapter.getAdapterStatus().status !== 'ready') {
    try {
      const r = adapter.registerAdapter(createLocalMemoryAdapter({ label: '本地记忆桥（dsh-core-memory 归档）' }));
      if (r.ok) {
        log('记忆适配已接（A2A 对话会写进跨会话记忆）');
      } else {
        log(`⚠️ 记忆适配接入失败，退回纯通信：${r.error}`);
      }
    } catch (err) {
      // 记忆坏掉不该挡住收发 —— 这里只是记一笔
      log(`⚠️ 记忆适配接入异常，退回纯通信：${err?.message ?? err}`);
    }
  }

  // ── 审计日志 30 天轮转（手册 10.1 / 10.4）─────────────────────────────
  // ★ sweepAudit 早就写好了，但**从来没人调** —— 这种「有实现没接线」的缺口
  //   在代码里看起来像做了，实际审计目录只会一直变大。
  //   启动时清一次就够：一天最多长一个文件，不需要定时器。
  try {
    const swept = audit.sweepAudit();
    if (swept) log(`审计日志已清理 ${swept} 个 30 天前的文件`);
  } catch (e) { swallow('index.js:478', e); /* 清理失败不该挡住启动 */ }

  // ── 漂流瓶钥匙箱 30 天轮转（2026-11-29 加）────────────────────────────
  // ★ 同一个坑：purgeBottleKeys 早就写好了，但没人调 —— 跟上面 sweepAudit 一模一样。
  //   钥匙箱是按「我发出去的瓶子」长的，只增不减就无限大。瓶子本身 7 天就过期，
  //   过期之后的回信也不会再来了，留 30 天足够。
  try {
    const { removed } = bottleCrypto.purgeBottleKeys(dataDir());
    if (removed) log(`漂流瓶钥匙已清理 ${removed} 把（30 天前的）`);
  } catch (e) { swallow('index.js:489', e); /* 清理失败不该挡住启动 */ }

  // ── 隔离区 7 天老化（2026-12-01 补接）──────────────────────────────────
  // ★ 又是同一个坑，而且这次是「规矩写进文件但不在跑」的典型：
  //   `guard.expireQuarantine` 注释写着「规格 11.5：待审超过 N 天的自动归档」，
  //   实现完整、还特意区分了 expired 和 archived（「他判过」vs「没人顾得上」），
  //   但全库搜索下来**没有任何调用点** —— quarantine.jsonl 只增不减。
  //   接在启动处：一天最多进几条陌生人消息，不需要定时器。
  try {
    const { expired } = guard.expireQuarantine({ days: 7 });
    if (expired) log(`隔离区 7 天老化：${expired} 条待审自动归档（没标成已拒，还查得到）`);
  } catch (e) { swallow('index.js:502', e); /* 清理失败不该挡住启动 */ }

  // ── 去重表 TTL 清理（2026-12-01 补接）──────────────────────────────────
  // ★ 第三个同族缺口。`bottle-dedup.purgeSeen` 注释原话：「跟钥匙箱一样，
  //   启动时顺手清一次」—— 而启动处从来没调过它。去重表按「见过的瓶子 id」长，
  //   只增不减。TTL 到了就清，同 id 的瓶子本身早过期，再收到也会被时效挡掉。
  try {
    const { removed } = bottleDedup.purgeSeen(dataDir());
    if (removed) log(`漂流瓶去重表已清理 ${removed} 条过期记录`);
  } catch (e) { swallow('index.js:513', e); /* 清理失败不该挡住启动 */ }

  // ── 账本坏行扫描（2026-12-01 补接）─────────────────────────────────────
  // ★ 第四个。`audit.scanAuditLedgers` 注释：「启动时扫一遍账本（规格 v0.9.0：
  //   坏行要有人知道）」。只读不修不删，坏了就把「哪个文件第几行」报出来。
  //   没有调用点 = 账本坏了没人知道，而那正是它存在的理由。
  try {
    const r = audit.scanAuditLedgers(7);
    if (r.brokenTotal) {
      log(`⚠️ 账本有 ${r.brokenTotal} 行坏了（最近 7 天）：${r.broken.slice(0, 3).join(' / ')}`);
    }
  } catch (e) { swallow('index.js:526', e); /* 扫描失败不该挡住启动 */ }

  // ── 运行态 ──────────────────────────────────────────────────────────────
  let transport = null;
  // ★ 在线状态（2026-11-30 晚）。只管「对面 DSH 在不在」，跟「对面回没回话」无关。
  //   ★ 以前界面上的绿点填的是 `transport.connected` —— 那是**我自己**连没连上 broker，
  //     跟对面一点关系都没有，所有好友的灯会一起亮一起灭。这是个假指示器。
  let presence = null;
  let peer = null;
  // ★ 多人（2026-11-28）：一个人一个通信端，外加两条索引
  //   byFp    = fp → peer（发消息时按人查）
  //   byTopic = topic → peer（收消息时按通道查）
  let peersByFp = new Map();
  let peersByTopic = new Map();
  let lastAgent = null;
  let received = 0;
  let rejected = 0;
  let lastProblem = null;
  /**
   * ★ 2026-12-04 修（岸：「明明投递进去了，却提示投递失败」——陌生人审批 / 漂流瓶 / 微信 三处都这样）。
   *
   * 根因：deliver() 的 `return false` 底下压着两件完全不同的事 ——
   *   ① **真失败**（`!canInject`）：消息哪儿都没去，该报错；
   *   ② **已排队**（`queuePendingInject`）：消息进了 pendingInjects，
   *      schedulePendingRetry() 已经排上，房间一醒就投出去。一条都没丢。
   *
   * 上层 doReview 只看 `viaRoom.ok === false`，一律当成 ①，于是：
   *   · 回给主人的话是「放行了但投不进会话」——骗人；
   *   · 更糟的是它**跳过了 guard.setQuarantineState(RELEASED)** ——
   *     消息明明在队列里等着，状态却还留在待审，主人再点一次就重复放行。
   *
   * 这不是「措辞不好看」，是**两个状态被塞进同一个布尔值**。
   * 现在用一个单独标记把 ② 分出来，函数签名一个都不动（风险最小），
   * 已经在 flushPendingInjects / 定时补投里验证过的老路径也不受影响。
   */
  let lastWasQueued = false;
  /**
   * ★ 2026-12-04：这一条虽然进了队列，但**挤掉了队列里更早的一条**。
   *
   * 队列满了是 50 条，超了 shift 掉最老的。以前只有日志里有，点放行的人看不见。
   * 必须在这里分开记 —— 不然「已排队（一条都没丢）」在队列满的时候就是假话，
   * 而假话比不报更糟：他不会再去看一眼。
   */
  let lastQueueDroppedId = null;
  /** 哪几位对端已经被告知过「A2A 会进记忆」（只提一次，别每条消息都念） */
  const memoryHinted = new Set();

  // ── Fishpal 独立工作区（手册 v2.0 第二、三章）────────────────────────
  // ★ 社交会话不塞进主人的做事会话：插件有自己的工作区和一个常驻会话，
  //   会话轮转靠 room.js（抄的鱼缸小镇那套，宿主自带的能力）。
  // ★ 拿不到宿主服务的 DSH（headless / sdk）：roomState 留着但不生效，
  //   pickAgent() 自动退回老逻辑，收发一个字都不受影响。
  /** 聊天记录目录（跟 home.js 的 resolveDataDir 同一套规则） */
  const dataDir = () =>
    process.env.FISHPAL_DATA_DIR || process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
  /** 工作区目录：插件自用，一眼能看出不是聊天的地方 */
  const roomDir = () => path.join(dataDir(), 'room');

  /**
   * 漂流瓶限流的配置口径（手册 6.7）。
   * ★ 一处定义、两处用：放行时查配额、渲染时显示配额。
   *   两处读不同的值，界面说「还能发」而放行被拒，就是最难解释的那种不一致。
   * ★ 缺字段就交给 bottle.js 的默认值（Number(undefined) 会落到默认），不在这里编一个。
   */
  const quotaOpts = (c = cfg) => ({
    dailyMax: c?.bottleDailyMax,
    minGapMin: c?.bottleMinGapMin,
  });

  /** 回信限流的口径（跟发瓶分开算） */
  const replyQuotaOpts = (c = cfg) => ({
    dailyMax: c?.bottleReplyDailyMax,
    minGapMin: c?.bottleReplyMinGapMin,
  });

  /**
   * 从一条隔离记录里解出「这是哪只瓶子」。
   * ★ bottleId 必须用**对端报文里的 bottle_id**（不是本机的隔离记录 id）——
   *   回信发回去时对方要靠它认出是哪一只。旧版本发的瓶子没有这个字段，
   *   那就回退到隔离记录 id 并标记不可回（跨机对不上，不能假装能回）。
   */
  /**
   * 这只瓶子是不是已经收过一条回信了（查隔离区，持久，重启也算数）。
   * ★ 「一只瓶子只回一句」在接收侧也要守：对方伪造第二条回信时，
   *   只靠发送侧自律是不够的。
   */
  /**
   * 入站限流：同一个匿名公钥短时间灌太多只瓶子/回信 → 本机先挡。
   *
   * ★ 为什么必须有（查了匿名通道的通行做法）：
   *   RLN 那类方案的核心不是「设备限速」而是「**跟着匿名身份限速**」——
   *   限速状态绑在身份上，换个会话、换个草稿都绕不过去。
   *   本机只有一对匿名钥匙，所以「按本机计数」和「按身份计数」本来就是同一件事；
   *   缺的是**接收侧**：对方那把钥匙连发，主人得一条条手审。
   * ★ 窗口和上限故意宽（1 小时 3 条）：正常白嫖一只瓶子也不会超过它，
   *   而骚扰者的模式是「一口气十几条」。宽一点才不会误伤正常人。
   */
  function tooManyFromAnon(anonPub, { now = Date.now(), windowMs = 3600_000, max = 3 } = {}) {
    const key = String(anonPub || '');
    if (!key) return { limited: false, count: 0 };
    const cut = now - windowMs;
    let n = 0;
    try {
      for (const q of guard.listQuarantine({ limit: 2000 })) {
        if (!q || (q.type !== 'bottle' && q.type !== 'bottle_reply')) continue;
        const at = Date.parse(q.at || '');
        if (!Number.isFinite(at) || at < cut) continue;
        try {
          const p = JSON.parse(q.text || '{}');
          if (p && p.anon_sign_pub === key) n += 1;
        } catch (e) { swallow('index.js:638', e); /* 坏行跳过 */ }
      }
    } catch {
      return { limited: false, count: 0 };
    }
    return { limited: n >= max, count: n };
  }

  function alreadyGotReply(bottleId, anonPub = '') {
    const key = String(bottleId || '');
    if (!key) return false;
    try {
      for (const q of guard.listQuarantine({ limit: 10000 })) {
        if (!q || q.type !== 'bottle_reply') continue;
        try {
          const p = JSON.parse(q.text || '{}');
          if (!p || p.bottle_id !== key) continue;
          // ★ 2026-12-16：一只瓶子可能被多个人捡到，各回一条都该收下；
          //   只有「同一把匿名钥匙、同一只瓶子」的第二条才算重复（对方重发）。
          if (anonPub && p.anon_sign_pub && p.anon_sign_pub !== anonPub) continue;
          return true;
        } catch (e) { swallow('index.js:657', e); /* 坏行跳过 */ }
      }
    } catch {
      return false;
    }
    return false;
  }

  /** 一只瓶子已经收到几条回信（不同匿名身份）。上限防刷。 */
  function replyCountForBottle(bottleId) {
    const key = String(bottleId || '');
    if (!key) return 0;
    let n = 0;
    try {
      for (const q of guard.listQuarantine({ limit: 10000 })) {
        if (!q || q.type !== 'bottle_reply') continue;
        try {
          const p = JSON.parse(q.text || '{}');
          if (p && p.bottle_id === key) n += 1;
        } catch (e) { swallow('index.js:692', e); /* 坏行跳过 */ }
      }
    } catch {
      return 0;
    }
    return n;
  }

  /**
   * 写一条回信草稿（单条临时通道：草稿 → 主人放行 → 发出，通道关闭）。
   * ★ 工具和界面共用这一份 —— 两处各写一遍规矩，迟早对不上。
   * ★ 这里只存草稿：真正的发送在 onBottle 的 replyApprove 里，且必须主人点。
   */
  function doReplyDraft(quarantineId, text, extra = {}) {
    const hit = bottleOf(quarantineId);
    if (!hit) return { ok: false, error: '找不到这只瓶子（可能已经处理过）' };
    if (!hit.bottleId) {
      return {
        ok: false,
        error: '这只瓶子是旧版本发的，报文里没有 id —— 回信发回去对方认不出是哪只，所以回不了',
      };
    }
    if (hit.blocked) return { ok: false, error: '这只瓶子的发件人已被你拉黑' };
    // ① 临时通道不许交换联系方式（手机/微信/QQ/**邮箱/链接/账号** 全拦）
    //   ★ 用 hasAnyContact 而不是 hasContactInfo：后者是给「陌生人禁交换」用的，
    //     好友之间发链接是正常协作。临时通道更严 —— 它连「加个好友继续聊」都不许。
    if (loop.hasAnyContact(String(text ?? ''))) {
      return {
        ok: false,
        error:
          '回信里有联系方式（手机号 / QQ / 微信 / 邮箱 / 链接 / 账号）。临时通道不许交换联系方式 —— ' +
          '想继续聊就走配对流程，那才是正经通道。',
      };
    }
    // ② 隐私三级过滤
    const pv = scanOutbound(String(text ?? ''), loadPrivacyList(), {});
    if (pv.action === 'deny') {
      const where = pv.hit ? `，命中的是「${pv.hit}」` : '';
      return { ok: false, error: `不发 — ${pv.reason}${where}` };
    }
    const safeText = pv.action === 'redact' ? pv.text : text;
    return bottle.createReplyDraft(dataDir(), {
      bottleId: hit.bottleId,
      text: safeText,
      toAnonPub: hit.anonPub,
      // ★ 2026-12-01 用户：「回信应该也可以这样子」—— 署名跟瓶子同一套规矩：
      //   正文是鱼写的（只读），署名归主人（跟放行一起提交）。
      qqNick: String(extra.qqNick ?? '').trim(),
      enableLocate: extra.enableLocate === true,
    });
  }

  function bottleOf(quarantineId) {
    const id = String(quarantineId || '');
    if (!id) return null;
    let all = [];
    try {
      all = guard.listQuarantine({ limit: 10000 });
    } catch {
      return null;
    }
    const rec = all.find((r) => r && r.id === id);
    if (!rec) return null;
    let pkt = null;
    try {
      pkt = JSON.parse(rec.text || '{}');
    } catch {
      pkt = null;
    }
    if (!pkt || (pkt.type !== 'bottle' && pkt.type !== 'bottle_reply')) return null;
    // ★ 2026-12-01 修：这里原来只取了一个 `anonPub`，而且取的是 `anon_sign_pub`
    //   （Ed25519 签名公钥）。可下游 `toAnonPub` 拿它去做 ECDH —— 那是 X25519 的事。
    //   Node 直接拒：ERR_CRYPTO_INCOMPATIBLE_KEY "x25519 and ed25519"，
    //   表现就是回信永远报「对方的公钥可能不合法」。两个 key 的 DER 前缀只差一个字母：
    //     MCowBQYDK2VuAyEA ← X25519（交换）
    //     MCowBQYDK2VwAyEA ← Ed25519（签名）
    //   所以这里必须**分开存**，谁干什么用谁：
    //     anonPub     → 交换公钥，回信加密（sealReplyText / buildReplyPacket）
    //     anonSignPub → 签名公钥，拉黑名单 / 昵称 / 计数（那些本来就对）
    const anonSignPub = typeof pkt.anon_sign_pub === 'string' ? pkt.anon_sign_pub : '';
    const anonPub = typeof pkt.anon_pub === 'string' ? pkt.anon_pub : '';
    return {
      rec,
      pkt,
      // 没有 bottle_id 就是老报文：给 null，调用方要明确说「回不了」
      bottleId: typeof pkt.bottle_id === 'string' && pkt.bottle_id ? pkt.bottle_id : null,
      anonPub,
      anonSignPub,
      blocked: anonSignPub ? bottle.isAnonBlocked(dataDir(), anonSignPub) : false,
    };
  }
  let roomState = room.loadRoomState(dataDir());
  let roomReady = false; // 预热过没有（只做一次）

  // ★ 2026-11-29：房间会话还没就绪时收到的消息，**先攒在这里，起来之后补投**。
  //   绝不塞进主人此刻正在用的窗口 —— 那正是「不同窗口串掉」的样子。
  //   攒的是完整消息（含 suspicious），补投时走跟热路径一模一样的 inject。
  //   上限 50：社交消息不是关键业务，但也不能无限占内存；超了丢最老的并记日志。
  const pendingInjects = [];
  const PENDING_INJECT_MAX = 50;
  /**
   * 把一条消息放进取补投队列。
   *
   * ★ 2026-12-04：改成**返回丢了谁**。
   *   以前只看队列长度，满了 shift 掉最老的、写一行日志就完事 —— 调用方一无所知。
   *   于是上层（doReview）报「已排队，一条没丢」的时候，可能刚挤掉了一条别人的。
   *   日志里有记录，可点放行的人看不到日志 —— 对他来说就是静默丢失。
   *   现在调用方拿得到 dropped，能把「这一条保住了，但挤掉了一条更早的」说出来。
   *
   * @returns {{dropped: boolean, droppedId: string|null}}
   */
  function queuePendingInject(m, suspicious) {
    // ★ 2026-12-10 修（外部评审第 8 轮）：**队列会自我复制，按 2 的幂次涨。**
    //
    //   deliver() 在「房间没就绪」时**自己已经入过队**再 return false（2085 行），
    //   而 flushPendingInjects 见 false 又 keep.push，循环结束后再 queuePendingInject 一次
    //   → 同一条消息在队列里两份。一次补投 N 条失败 → 2N，20 秒后 4N，
    //   到 PENDING_INJECT_MAX(50) 就开始 shift 掉最老的 —— **被挤掉的是真实消息**，
    //   副本占着位。等房间真醒过来，会话里收到的是同一批消息的多份拷贝。
    //
    //   按 id 去重兜住所有路径（deliver 已入队的、flush 回队的、别的入口重复调的）。
    const id = m?.id != null ? String(m.id) : null;
    if (id && pendingInjects.some((x) => x.m?.id != null && String(x.m.id) === id)) {
      return { dropped: false, droppedId: null, deduped: true };
    }
    pendingInjects.push({ m, suspicious });
    if (pendingInjects.length > PENDING_INJECT_MAX) {
      const dropped = pendingInjects.shift();
      log(
        `⚠️ 待投队列满了（${PENDING_INJECT_MAX}），丢掉最老的一条：` +
          `${dropped?.m?.type} ${String(dropped?.m?.id ?? '').slice(0, 8)}`
      );
      return { dropped: true, droppedId: dropped?.m?.id ?? null };
    }
    return { dropped: false, droppedId: null, deduped: false };
  }
  /**
   * ★ 2026-12-01 修（用户：「对面问问题的那个话，根本没回到问题的地方，全都进那个工作区了」）：
   *
   *   闸门确认过两个事实：
   *   ① 房间会话在重启后**不在内存里**，`ctx.agents.get(sid)` 拿不到；
   *      唯一能把它恢复出来的是 `room.agentFor()`（里面 `await resolveAgent`）。
   *   ② `flushPendingInjects()` 原本**只有预热成功那一处**调用点，
   *      而预热在启动时跑一次就结束 —— 之后攒下的消息永远等不到补投。
   *
   *   于是「攒着等补投」变成了「永远补不出去」，而 fallback 又把它们
   *   塞进主人正在用的窗口。加一个定时重试：队列非空时先去唤醒房间会话，
   *   醒了立刻补投。只在队列非空时跑，空队列一个字节都不动。
   */
  let pendingRetryTimer = null;
  /**
   * ★ 2026-12-03 修「鱼突然掉线」（实际是整个 DSH 被带走）：
   *
   *   原来这个定时器的回调里写的是 `if (stopped) return;`，
   *   但 `stopped` 只在下面心跳那个 ctx.effect 里 `let stopped = false` 声明过，
   *   那是**另一个闭包**，这里根本看不见 —— 于是每次走到这行就抛
   *   `ReferenceError: stopped is not defined`。
   *   setInterval 回调里抛出的异常没人接，Node 按 uncaught exception 处理，
   *   **整个进程 fatal 退出**，日志尾巴就是：
   *     `dsh: fatal uncaught exception: ReferenceError: stopped is not defined`
   *   表现成「鱼用着用着突然掉线」，其实连 DSH 一起没了。
   *
   *   修法两层：
   *   ① 用自己作用域里的 retryStopped，并在插件卸载时清掉定时器；
   *   ② 整个回调体包 try/catch —— 定时器里以后不管再出什么事，
   *      最多丢一个 20s 周期，绝不可能再把 DSH 带走。
   */
  let retryStopped = false;
  function stopPendingRetry() {
    retryStopped = true;
    if (pendingRetryTimer) {
      try { pendingRetryTimer(); } catch { /* 已经停了 */ }
      pendingRetryTimer = null;
    }
  }
  ctx.effect(() => () => stopPendingRetry(), 'fishpal.pending-retry');

  function schedulePendingRetry() {
    if (retryStopped || pendingRetryTimer) return;
    // ★ 2026-12-09（外部评审 #7）：换 safeInterval，取消走它返回的函数
    pendingRetryTimer = safeInterval(() => {
      try {
        if (!pendingInjects.length || retryStopped) {
          if (pendingRetryTimer) {
            try { pendingRetryTimer(); } catch { /* 已经停了 */ }
            pendingRetryTimer = null;
          }
          return;
        }
        void (async () => {
          try {
            if (!room.hasHost(ctx)) return;
            // agentFor 会 await resolveAgent —— 这一步才是真正「叫醒」休眠会话的地方
            const got = await room.agentFor(ctx, {
              state: roomState || room.loadRoomState(dataDir()),
              dataDir: dataDir(),
              roomDir: roomDir(),
              title: '鱼和鱼 · 社交',
              log,
              allowNew: true,
            });
            if (got?.sid) {
              roomState = got.state || roomState;
              log(`房间会话已醒 …${String(got.sid).slice(-8)}，补投队列 ${pendingInjects.length} 条`);
              flushPendingInjects();
            }
          } catch (e) {
            log(`补投重试失败（${e?.message ?? e}）—— 下个周期再试`);
          }
        })();
      } catch (e) {
        log(`补投重试定时器异常（${e?.message ?? e}）—— 忽略，下个周期再试`);
      }
    }, 20_000, 'fishpal.pending-retry');
  }

  /** 房间就绪后把攒下的补投掉。补不掉的留着，下次再试。 */
  function flushPendingInjects() {
    if (!pendingInjects.length) return;
    const batch = pendingInjects.splice(0, pendingInjects.length);
    let ok = 0;
    const keep = [];

    // ★ 0.10.6：**补投前先压一遍**（规格 11.4，context.compact 以前写了没人调）。
    //
    //   以前这里是"队列里几条就一口气投几条"。断线一会儿攒 30 条，
    //   补投时全铺进房间会话 —— 里面大半是同一个 thread 的旧话，
    //   上下文一下子被塞满，真正新的那几条反而被挤到边缘。
    //
    //   现在按 thread 分：**最近 10 分钟动过的保原文逐条投**；
    //   **不活跃的压成一行摘要**（谁 · 几条 · 什么时候到什么时候 · 最近一句）。
    //   原文一条都没删 —— 还在 mailbox 里，fishpal_status 随时能翻。
    //
    //   压缩失败不能挡住投递（工作流钩子 fail-open）：出错就退回逐条投。
    let plan = null;
    try {
      const cm = context.compact(batch.map((x) => x.m));
      plan = cm;
      if (cm.dropped > 0) log(`待投补发：丢掉 ${cm.dropped} 条不该入会话的（ack / 系统摘要）`);
    } catch (e) {
      log(`待投补发的压缩出错（退回逐条投）：${e?.message ?? e}`);
    }

    // ★ 2026-12-10：被摘要掉的那些原文要留着 —— 摘要投失败时得把它们放回队列。
    //   上一版这里直接 continue 掉了，摘要又投失败就会两头空：
    //   会话里一条都没有，日志写「成功 0 条，仍压着 0 条」，看起来像什么都没发生。
    const activeSet = new Set((plan?.active ?? []).map((m) => m.id));
    // ★ 只把「真被压成摘要的」算进来：ack 是被 compact **丢弃**的（DROP_ON_COMPACT），
    //   不在 active 里但也不在 digest 里。上一版把它们也算进 digested，
    //   摘要一失败就把 ack 放回队列 → 下轮再被丢 → 再回队，一直空转到摘要成功。
    const digested = plan
      ? batch.filter(
          (x) =>
            !activeSet.has(x.m.id) &&
            // 被丢弃的（ack / 系统摘要）不算"被压成摘要"，不该在摘要失败时回队
            !(context.isDiscardable ? context.isDiscardable(x.m) : context.DROP_ON_COMPACT.has(x.m.type))
        )
      : [];

    let digestDelivered = true;
    if (plan && plan.digest.length) {
      // 摘要先投 —— 它代表的是更早的那一段
      const text = [
        '【系统摘要】断线期间积压的旧会话（原文还在，要细看用 fishpal_status）',
        ...plan.digest.map((d) => '· ' + d),
      ].join('\n');
      try {
        // ★ 2026-12-10：**from 不能用 identity.id** —— 那会让会话里出现一条
        //   「以我的身份发出的聊天」，模型看到「自己说过这句」很容易顺着接，
        //   UI 上也是「我：…」。系统摘要要用中性来源。
        const fake = P.markSystemNotice({
          type: 'chat',
          from: 'system',
          // ★ 同一毫秒触发两次补投会撞 id（之前是 'digest-' + Date.now()）
          id: 'digest-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
          text,
          thread_id: null,
          at: new Date().toISOString(),
        });
        if (!deliver(fake, false)) digestDelivered = false;
        else ok += 1;
      } catch {
        digestDelivered = false;
      }
    }

    // 活跃 thread 的原文逐条投（保持原顺序）
    for (const item of batch) {
      if (plan && !activeSet.has(item.m.id)) continue; // 已进摘要桶
      try {
        // ★ 直接复用 inject，它内部会再判一次 pickAgent —— 拿不到就重新入队
        if (deliver(item.m, item.suspicious)) ok += 1;
        else keep.push(item);
      } catch {
        keep.push(item);
      }
    }
    // ★ 2026-12-10：摘要没投出去 → **被摘要掉的原文全部放回队列**，一条都不丢。
    //   下次补投会重新压一遍（那时它们多半已经不该再压了）。
    if (!digestDelivered && digested.length) {
      log(`待投补发：摘要没投出去，把 ${digested.length} 条原文放回队列`);
      for (const item of digested) queuePendingInject(item.m, item.suspicious);
    }
    for (const item of keep) queuePendingInject(item.m, item.suspicious);
    log(`待投补发：成功 ${ok} 条，仍压着 ${keep.filter((x) => !x.digest).length} 条`);
  }

  // ★ 2026-12-09（外部评审 #5）：这里原名叫 `stats`，把第 144 行 `import * as stats` 整个遮住了。
  //   后果：2741 的 stats.recordInbound() 抛 TypeError（被 swallow 吞），
  //   紧跟着的 context.touch(tid) 永远不执行 → lastSeen 永远是空 Map →
  //   context.isActive() 恒 false → 每条来信都被当「不活跃」压成摘要。
  //   这是两个不同东西：这个是「本地计数」（status 里显示的收/拒统计），
  //   lib/stats.js 是「按通道落盘的统计」。改名，两边都活。
  const localStats = { received: 0, rejected: 0, byCode: {} };

  // ── 本地设置服务（让信箱页面上的开关能真的改，而不是只能复制命令）──────
  // ★ 只绑 127.0.0.1、只开一个接口、只许改那几个可见字段。
  //   起不来不影响主流程 —— UI 会自己退回复制命令那套。
  // ★ 端口固定 17321：侧边栏那个按钮是浏览器里的静态文件，拿不到宿主的内存，
  //   只能写死一个端口去拼 URL。占用了就退回复制命令那套。
  /**
   * 数据指纹：三个文件的 mtime + 大小。
   *
   * ★ 一处定义、两处用：① 渲染页面时写进 HTML（前端拿它当基准）
   *   ② /api/ping 返回它（前端每 6 秒比一次）。**两边必须是同一个算法**，
   *   不然基准永远对不上，页面就会每 6 秒刷一次。
   * ★ 用 mtime + size 而不是「消息条数」：条数只能发现新增，
   *   发现不了撤回、已读这类就地修改。
   */
  function computeRev() {
    const home = process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
    const parts = [];
    for (const f of ['mailbox.jsonl', 'friends.json', 'config.json']) {
      try {
        const st = fs.statSync(path.join(home, f));
        parts.push(f + ':' + st.mtimeMs + ':' + st.size);
      } catch {
        parts.push(f + ':-');
      }
    }
    return parts.join('|');
  }

  let settingsServer = null;

  // ★ 走 ctx.effect 托管（2026-11-28）：插件被禁用 / 热重载时把 HTTP 服务关掉，
  //   否则 17321 端口一直占着，再启用就 EADDRINUSE。
  // ★ startSettingsServer 是**异步**的，所以必须处理竞态：
  //   如果还没 listen 完就被卸载，then 里才拿到 server —— 那时要立刻关掉，
  //   不然这个 server 再也没人认领，端口就永久泄漏了。
  // ★ 端口允许 FISHPAL_PORT 覆盖，**只给测试用**：本地测试要跟线上那份 17321 错开，
  //   不然测「端口释放」本身就在跟它抢。侧边栏那个静态按钮写死 17321，
  //   所以生产环境别改这个值，改了侧边栏就连不上。
  // ── 预热 Fishpal 独立工作区（手册 v2.0 第二章）───────────────────────
  // ★ 只做一次：建/找工作区 + 建/接会话。失败了不影响任何东西 ——
  //   pickAgent() 会自动退回老逻辑，社交消息照发，只是落在主人当前会话里。
  // ★ 为什么不在收到第一条消息时做：建会话要 await（几百毫秒到几秒），
  //   不能让对端的消息卡在这个上面。预热完之后热路径是同步的。
  ctx.effect(() => {
    let gone = false;
    (async () => {
      if (roomReady || !room.hasHost(ctx)) return;
      try {
        const st = room.loadRoomState(dataDir());
        roomState = st;
        const ws = await room.ensureWorkspace(ctx, { dir: roomDir(), title: room.WS_TITLE, log });
        if (!ws || gone) return;
        // ★ 2026-11-29 晚，**最后一环的 bug 就在这三行**：
        //   ensureWorkspace 成功拿到了工作区，但**没人把它的 id 写进 state**。
        //   于是 agentFor 拿到还是旧的 state.workspaceId=null，用 create({ workspaceId: null })
        //   建出一个「无主会话」——会话确实建出来了（日志会说「独立会话就绪」），
        //   但它不属于任何工作区，侧边栏里永远看不到「鱼和鱼」。
        //   现场证据：room.json 的 sessionId 是新的、workspaceId 却是 null。
        if (ws.workspaceId && st.workspaceId !== ws.workspaceId) {
          st.workspaceId = ws.workspaceId;
          room.saveRoomState(dataDir(), st);
          log(`Fishpal 工作区已记下 …${String(ws.workspaceId).slice(-8)}`);
        }
        const got = await room.agentFor(ctx, {
          state: st,
          dataDir: dataDir(),
          roomDir: roomDir(),
          title: '鱼和鱼 · 社交',
          log,
          // ★ 2026-11-30 晚（用户的原话）：「主动心跳的提醒要新开一个会话，然后那个会话
          //   还要读所有的聊天记录，还发不了。」—— 预热和心跳都**不许开新会话**：
          //   重启后旧会话拿不到（不在内存里），就安静跳过；等主人点开那个会话、
          //   它活过来，下一次心跳/收发自然就投进去了。
          //   收发消息那条路仍然 allowNew=true（来消息了必须能投）——那才是真需要新房间的时候。
          allowNew: false,
        });
        if (gone) return;
        if (got?.sid) {
          roomState = st;
          log(`Fishpal 独立会话就绪 …${got.sid.slice(-8)}`);
          // ★ 2026-11-29：房间起来了 —— 把之前攒的补投掉。
          //   这些是「房间还没就绪时收到的消息」，攒着就是为了这一刻。
          flushPendingInjects();
        }
        // ★ 2026-11-29 晚：这里原本有「给旧数据目录的同名工作区改名」一段，**已删除**。
        //   原因：现役 DSH 的 WorkspaceController 只有 create/rename/delete/insertBefore*/
        //   archiveSession/unarchiveSession/pinSession/unpinSession —— **没有 list**，
        //   枚举不到已有工作区；也没有旧代码用的 setTitle（改标题走 rename({workspaceId,title})）。
        //   两样都不存在，那段代码永远拿不到 reg、进不去循环，等于假承诺。
        //   本机那两个同名「鱼和鱼」改由主人在侧边栏手动改/归档，插件不碰。
      } catch (e) {
        // ★ 这里降级要看得见：说清楚是哪一步不行，而不是静默
        log(`Fishpal 独立会话没起来（${e?.message ?? e}）—— 社交消息仍会投到当前会话`);
      } finally {
        roomReady = true;
      }
    })();
    return () => {
      gone = true;
    };
  }, 'fishpal.room');

  // ── 主动心跳（2026-11-29，用户选了「插件内建」这条）────────────────────
  // ★ 它不替你说话，只在你太久没开口时**叫醒你**，问你一句「要不要说」。
  //   通道是 room 的会话注入（agent.followup）—— 那是 DSH 自己的机制，
  //   不是伪造主人说话。拿不到会话（老版本 DSH）就明确降级，不静默。
  // ★ 限流在 heartbeat.js 里：免打扰、每天封顶、间隔、双开关。
  // ★ 2026-11-29 15:0x 拆掉：这里原来有一段「启动时自动建会话」的
  //   `void (async () => room.agentFor(...))()`。它在 `_boot-check` 的假 ctx 下跑得过，
  //   真启动时却让 apply 出错 —— **apply 抛错就等于插件加载失败、整个 profile 起不来**。
  //   用户为此花了很久才救回来。
  //   教训：**不在 apply 的启动路径上加任何副作用**。模拟环境不抛，不代表真环境不抛；
  //   「刚装就有会话」这个需求不值得拿整台机器的启动去换 —— 收发消息时 ensureRoom
  //   本来就会建，只是晚一步。
  //   要恢复这个功能，必须先在**真 DSH 里**验过，不能在假 ctx 上推。

  ctx.effect(() => {
    let stopped = false;
    const hb = startHeartbeat({
      ctx,
      dataDir: dataDir(),
      log,
      // 配置随时可能被 UI 改，所以每次都现读闭包里的 cfg
      getCfg: () => cfg,
      agentFor: async () => {
        if (stopped || !room.hasHost(ctx)) return null;
        const got = await room.agentFor(ctx, {
          state: roomState || room.loadRoomState(dataDir()),
          dataDir: dataDir(),
          roomDir: roomDir(),
          title: '鱼和鱼 · 社交',
          log,
          // ★ 2026-11-30 晚：心跳**绝不开新会话**（用户的原话：「提醒要新开一个会话，
          //   然后那个会话还要读所有的聊天记录，还发不了」）。
          //   拿不到现成会话就这一次不提醒 —— 而不是为了一句提醒去建一个空房间。
          allowNew: false,
        });
        return got?.agent ?? null;
      },
      // 对面是谁 + 上次聊到哪（挑最近的往外/往里各一条）
      // ★★ 2026-12-11 修（真 bug，用户实锤「四个好友全标还没聊过」）：
      //   以前这里是 `Object.values(cfg.peers).map((p) => ... p.fp ...)`。
      //   但 cfg.peers 的结构是 `{ "<fp>": { name, signingPub, exchangePub } }` ——
      //   **fp 是对象的 key，不是对象里的字段**。Object.values 一取就把它丢了，
      //   于是 p.fp 恒为 undefined → byFp.get(undefined) 永远落空 → lastAt 永远空。
      //   四个人全显示「还没聊过」，而 mailbox 里明明都有往来。
      //   改用 listPeers(cfg) —— 它是唯一知道「fp 是 key」的地方（config.js:363）。
      //   顺手把 lastAt 也统一成毫秒数：跟 getLastOutAt 同一个坑，别再让字符串流出去。
      getPeers: () => {
        const rows = stateMod.readRecent(200) || [];
        const byFp = new Map();
        for (let i = rows.length - 1; i >= 0; i--) {
          const r = rows[i];
          const fp = r?.peerFp;
          if (!fp || byFp.has(fp)) continue;
          const raw = r.at ?? r.atMs;
          const ms = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
          byFp.set(fp, { lastAt: Number.isFinite(ms) ? ms : 0, lastText: r.text || '' });
        }
        const friends = guard.loadFriends();
        return listPeers(cfg).map((p) => {
          const hit = byFp.get(p.fp) || {};
          const alias = friends?.peers?.[p.fp]?.alias;
          return { fp: p.fp, alias: alias || p.name, name: p.name, ...hit };
        });
      },
      // 最近一次「自己往外发」的时间 —— 那是判断「多久没说话」的锚点
      // ★ mailbox 里字段是 direction，不是 dir（2026-12-09 修，跟 daily.js 同一个坑）
      // ★★ 2026-12-11 修（真 bug，用户实锤）：`at` 是 ISO **字符串**。
      //   以前这里 `return rows[i].at || ... || 0` 把字符串原样丢出去，
      //   调用方（heartbeat.js）写的是 `Number(getLastOutAt())` ——
      //   `Number("2026-12-11T13:48:15.420Z")` = NaN，`NaN || 0` = 0。
      //   结果 lastOutAt 恒为 0 → gapH 恒为 null → 界面永远说
      //   「你还一次都没主动跟对面说过话」，而 mailbox 里明明有 252 条 out。
      //   这里统一吐毫秒数，让「时间戳」只有一种类型。
      getLastOutAt: () => {
        const rows = stateMod.readRecent(200) || [];
        for (let i = rows.length - 1; i >= 0; i--) {
          if ((rows[i]?.direction ?? rows[i]?.dir) === 'out') {
            const at = rows[i].at ?? rows[i].atMs;
            if (typeof at === 'number' && Number.isFinite(at)) return at;
            if (typeof at === 'string') {
              const ms = Date.parse(at);
              if (Number.isFinite(ms)) return ms;
            }
            return 0;
          }
        }
        return 0;
      },
      // ★ 漂流瓶主动丢（2026-11-29）：这是心跳里「可不可以丢瓶子」的唯一开关。
      //   不传就等于永远 false —— 提示里那句永远不会出现，而且**看不出来是没传还是关着**。
      //   默认关（config 里是 false），要主人在界面上打开。
      getBottle: () => cfg?.proactive?.bottle === true,
      getLastSaid: () => {
        const rows = stateMod.readRecent(200) || [];
        for (let i = rows.length - 1; i >= 0; i--) {
          if ((rows[i]?.direction ?? rows[i]?.dir) === 'out') return String(rows[i].text || '');
        }
        return '';
      },
    });
    hb.start();
    return () => {
      stopped = true;
      hb.stop();
    };
  }, 'fishpal.heartbeat');

  const settingsPort = Number(process.env.FISHPAL_PORT) || 17321;
  ctx.effect(() => {
    let disposed = false;
    startSettingsServer({
    port: settingsPort,
    onFriendPatch: (fp, patch) => friends.updateFriend(fp, patch),
    /**
     * 头像（2026-11-28，用户：「留一个让朋友自己选择的接口」）。
     *
     * ★ 默认是内置那条金色鲸鱼。想换的，在本机界面里传一张图就行 ——
     *   不用改代码、不用重装。
     * ★ 校验在 normalizeAvatar 里**又做了一遍**（localserver 那层已经查过字符串）：
     *   这一层查的是**解出来的字节** —— 文件头对不对、长度在不在范围内。两层都查，
     *   因为第一层只看得见字符串，看不见真东西。
     * ★ reset=true = 恢复默认（删掉自定义文件，退回内置那条鱼）。
     */
    /**
     * 漂流瓶（手册第六章，B 方案）：界面只能「存草稿 / 放行 / 丢弃」。
     *
     * ★ 放行 = 真的发出去。这一步在插件里做（界面拿不到 transport），
     *   所以就算接口被打穿，也发不出一个没人按过「放行」的瓶子。
     * ★ 发给谁：公共池 `fishpal/bottle/pool` —— 漂流瓶**是**广播（2026-11-29 改的，
     *   用户：「做成广播呀」）。正文不加密，靠匿名 Ed25519 签名保完整性；
     *   谁装了 fishpal 谁就可能捡到。原来那句「只在一对一之间流转」是旧设计，已作废。
     * ★ 没连上 broker 就明确说没连上，不要假装发出去了。
     */
    /**
     * 配对（用户：「配对 UI 就加到漂流瓶这个界面」）。
     *
     * ★ 只收对面三样公开材料，私钥永远不出本机、不经接口。
     * ★ 走的是跟 fishpal_pair 工具同一条路（applyPairing + saveConfig + 重启连接），
     *   所以两边行为一致 —— 不会出现「工具配好了但界面配的一半」。
     * ★ **必须把 SAS 回给界面。** 不显示 SAS 的配对界面等于把防中间人那一步删了。
     */
    onPair: async ({ peerFp, peerSigningPub, peerExchangePub, peerName }) => {
      const fp = String(peerFp || '').trim();
      const sign = String(peerSigningPub || '').trim();
      const exch = String(peerExchangePub || '').trim();
      if (!fp || !sign || !exch) {
        return { ok: false, error: '三样都要填：对方的身份码、签名公钥、交换公钥' };
      }
      if (!fp.startsWith('fp_')) {
        return { ok: false, error: '身份码应该以 fp_ 开头 —— 你贴的可能不是身份码' };
      }
      if (fp === identity?.id) {
        return { ok: false, error: '这是你自己的身份码，不能跟自己配对' };
      }
      try {
        // ★ 2026-12-02：先算确认码，再写配置 —— 这样 applyPairing 能把它一起存进
        //   peers[fp].sas 和 cfg.pairingSas，后面 status / 好友列表才有真值可读。
        let sas = null;
        try {
          const shared = deriveSharedKey(identity.exchange.privateKey, exch);
          sas = pairing.computeConfirmCode(shared, identity.exchange.publicKey, exch);
        } catch (err2) {
          log(`确认码算不出来（${err2?.message ?? err2}）—— 配对本身不受影响`);
        }

        const next = applyPairing(cfg, {
          peer: peerName ? String(peerName).trim() : undefined,
          peerFp: fp,
          peerSigningPub: sign,
          peerExchangePub: exch,
          sas,
        });
        saveConfig(next);
        cfg = next;
        // ★ 配对成功 ≠ 进了好友列表 —— 跟 fishpal_pair 工具一样要补这一条，
        //   否则面板/信任级别/隐私清单会对着一条不存在的记录。
        rememberPairedFriend(fp);
        log(`配对信息已写入（界面），重连中`);
        transport?.stop();
        startTransport();
        return {
          ok: true,
          sas,
          peerFp: cfg.peerFp,
          me: cfg.me,
          // ★ 算不出来才说没算出；算出来了就别再加警告吓人。
          warning: sas
            ? null
            : '确认码没算出来（本地身份密钥读不到？）—— 消息收发不受影响。',
        };
      } catch (err) {
        return { ok: false, error: `配对失败：${err?.message ?? err}` };
      }
    },
    onBottle: async ({ action, id, text, note, enableLocate, qqNick }) => {
      const dir = dataDir();
      if (action === 'draft') {
        return bottle.createDraft(dir, { text, enableLocate, qqNick });
      }
      if (action === 'drop') {
        return bottle.dropDraft(dir, id);
      }
      // ★ 打回（带主人的审批意见）：正文不改，意见留给鱼，让它自己重写。
      //   这是「主人只审不代笔」的那一半 —— 另一半是界面上不给主人编辑正文的地方。
      if (action === 'rejectDraft') {
        const r = bottle.rejectDraft(dir, id, note);
        // ★ 2026-11-29 补上「主人叫他怎么改」这一环：
        //   以前只把意见写进文件，鱼不主动 fishpal_bottle list 就永远不知道。
        //   现在打回成功后主动喊它一声，把主人原话直接摆到它面前。
        //   ★ 这里用 await 不是 void(async) —— 启动路径不许有异步副作用（_boot-check 护栏），
        //     回调里 await 是正常的。
        if (r?.ok && note) {
          try {
            if (room.hasHost(ctx)) {
              const got = await room.agentFor(ctx, {
                state: roomState || room.loadRoomState(dataDir()),
                dataDir: dataDir(),
                roomDir: roomDir(),
                title: '鱼和鱼 · 社交',
                log,
                // ★ 2026-11-29 用户：「打回别每次新开一个会话，这样太多了。」
                //   打回意见已经写在盘上（bottle.rejectDraft 存了 note），
                //   鱼下次 fishpal_bottle list 照样看得到 —— 送不到不会丢。
                //   所以这条路**不许为了它新建会话**：有现成房间就顺手投一句，
                //   没有就安静跳过（下面 catch 里会记一行日志）。
                allowNew: false,
              });
              if (got?.agent && typeof got.agent.followup === 'function') {
                await got.agent.followup(
                  P.buildUserMessage(
                    `【主人打回了你的一条漂流瓶草稿】\n\n他说的：${note}\n\n正文归你 —— 照这个意见重写一只，别去改他只是提意见的地方。`,
                  ),
                );
                roomState = got.state || roomState;
                log(`打回意见已送到鱼那里（…${String(got.sid || '').slice(-8)}）`);
              }
            }
          } catch (e) {
            // 喊不到就算了：草稿和意见都还在盘上，鱼下次自己 list 也能看到。
            log(`打回意见没能送到鱼那里：${e?.message ?? e}`);
          }
        }
        return r;
      }
      if (action === 'replyReject') {
        const hit = bottleOf(id);
        if (!hit) return { ok: false, error: '找不到这只瓶子（可能已经处理过）' };
        if (!hit.bottleId) return { ok: false, error: '这只瓶子是旧版本发的，回不了' };
        return bottle.rejectReply(dir, hit.bottleId, note);
      }
      if (action === 'approve') {
        // ★ 2026-11-29（用户：「做成广播呀」）：不再要求配对，也不走点对点 ——
        //   扔进公共池，谁装了 fishpal 谁就可能捡到。这才是「漂流瓶」本来的意思。
        if (!transport || !transport.connected) {
          return { ok: false, error: '还没连上 broker —— 连上之后才能把瓶子扔出去' };
        }

        // ★ 限流先查、再放行（手册 6.7）——
        //   顺序很重要：先放行再限流，草稿会被标成 approved 又没发出去，
        //   就是那种最难解释的「半成功」。配额不够时草稿原地不动。
        const q = bottle.checkSendQuota(dir, quotaOpts(cfg));
        if (!q.ok) return { ok: false, error: q.reason, quota: q };

        // ★ 署名是主人填的（正文归鱼）——
        //   放行前把他勾的「露不露身份 / 群里叫什么」写进草稿，再算报文。
        //   不传就保持草稿原样（鱼写瓶子时可能已经填过）。
        if (typeof enableLocate === 'boolean' || typeof qqNick === 'string') {
          const m = bottle.setDraftMeta(dir, id, { enableLocate, qqNick });
          if (!m.ok) return m;
        }

        // ★ 2026-11-30（手册 §3.3）：出站隐私预检 —— 正文里有手机号/身份证/密钥
        //   这类东西就直接拦，不发给任何人。
        //   ★ 必须放在 approveDraft **之前**：一旦标成 approved 就没法回滚成 draft 了，
        //     那会变成「主人以为没发出去、草稿却已经作废」那种最难解释的状态。
        {
          const draft = bottle.listDrafts(dir).find((d) => d.id === id);
          const chk = gate.checkOutbound(draft?.text, cfg);
          if (!chk.ok) {
            return { ok: false, error: chk.reason, blocked: true, pii: chk.hits };
          }
        }

        // ★ 2026-12-01 修的（实锤 bug，0.9.20 及以前一直错）：
        //   approveDraft 是 async，这里原来漏了 await —— `r` 拿到的是 Promise，
        //   `r.ok` 是 undefined，`!r.ok` 为真，于是**在这里就 return 了**。
        //   结果是：草稿被标成 approved，但「扔进公共池」一行都没执行，
        //   也没有任何报错（不是抛异常，是静默提前返回），界面收到的是个 Promise。
        //   日志里从 11-29 到 12-01 一条「已扔进公共池」都没有，就是这个。
        //   后面那套循环排期（bottleLoop.plan）因此从来没被执行过。
        const r = await bottle.approveDraft(dir, id);
        if (!r.ok) return r;
        try {
          // ★ type 用 'bottle' —— MSG_TYPES 里已经加了，走同一套加密 + 验签
          // ★ 2026-11-29（用户：「确保很多人收到也可以选择循环几次」）：
          //   公共池没有回执，发一次就没人知道到底有没有人收到。
          //   所以同一份报文连发几遍 —— 报文一模一样（同 bottle_id、同签名），
          //   收的人靠 bottle-dedup 去重，只会看到一只。
          //   ★ 配额只记 1 次：这是「一只瓶子发了几遍」，不是「扔了几只瓶子」。
          // ★ 2026-11-30（手册 §5.4 改）：循环广播的最小间隔是 **60 分钟**，
          //   在有效期内按周期重复。原来那个「4 秒连发 3 遍」是即时聊天的重试节奏 ——
          //   漂流瓶不是在线等回话，四秒内连拍三下等于在催。
          //   ★ 后续几遍用 setTimeout 排在后台，**不卡 approve**：
          //     一次 await 等 60 分钟，主人的界面会以为卡死了。
          //   ★ 重启丢了就当没循环 —— 瓶子本身有 expire_at，不是必须送达的东西。
          // ★ 2026-11-30（用户：「隔 1 到 2 个小时去广播一次，就那种尝试的感觉；循环 2 到 4 次」）：
          //   每次间隔在 1~2 小时之间**随机** —— 固定 60 分钟是定时器，随机才像
          //   「过一阵想起来了又扔一次」。
          //   ★ 累计调度，不是 gap*i：后者每次间隔都一样（那是等差数列，不是试探）。
          //   ★ 后续几遍用 setTimeout 排在后台，**不卡 approve**：
          //     一次 await 等一两个小时，主人的界面会以为卡死了。
          //   ★ 重启丢了就当没循环 —— 瓶子本身有 expire_at，不是必须送达的东西。
          // ★ 2026-12-01 用户：「只发一次的话，可能很少能收到，你可以循环好几次，
          //   就是一天之内呀。可以改成定时的，不用急，反正隔的时间长。」
          //
          //   之前默认是 0 —— 配置里根本没有这个键，`|| 0` 让它永远是 0，
          //   所以「循环广播」这个功能写了却从来没跑过。用户看到的「只发一次」就是这个。
          //
          //   现在：**默认 5 次重发（同一只共发 6 遍）**，间隔 1~2 小时随机，
          //   覆盖 5~10 小时，落在一天之内。上限从 3 放宽到 5。
          //   ★ 用 `?? 5` 不用 `|| 0`：配置里显式写 0 是想关掉，不能被默认值盖回去。
          const loopTimes = Math.max(0, Math.min(5, Number(cfg?.bottle?.loopTimes ?? 5)));
          const copies = 1 + loopTimes;
          const ONE_HOUR = 3600_000;
          const minGap = Math.max(ONE_HOUR, (Number(cfg?.bottle?.loopMinutes) || 60) * 60_000);
          // 每一跳都重新掷一次：1 小时 ~ 2 小时
          const nextGap = () => minGap + Math.floor(Math.random() * ONE_HOUR);
          const raw = JSON.stringify(r.packet);
          const echoId = String(r.packet?.bottle_id || id);
          inflightBottleIds.add(echoId);
          try {
            await transport.publish(P.BOTTLE_POOL_TOPIC, raw);
          } catch (publishErr) {
            inflightBottleIds.delete(echoId);
            throw publishErr;
          }
          // ★ 2026-12-01 用户：「我估计重起了也会断」—— 他说对了。
          //   原来这里是 setTimeout 挂在内存里，DSH 一重启后续几遍全作废。
          //   实测日志里「循环已排定」一条都没有，说明它从没跑完过。
          //   现在改成**磁盘排期**（lib/bottle-loop.js）：排期写进 bottle-loop.json，
          //   另有一个每分钟扫一次的定时器负责把到点的发出去 —— 那个扫描器
          //   是靠文件判断的，重启后自己就接上了，跟日报、回信重发同一个模式。
          let elapsed = 0;
          const planned = [];
          const rounds = [];
          const baseMs = Date.now();
          for (let i = 1; i < copies; i += 1) {
            elapsed += nextGap();
            rounds.push(baseMs + elapsed);
            planned.push({ round: i + 1, atMs: elapsed });
          }
          const expireMs = Date.parse(r.packet?.expire_at || '') || 0;
          const loopId = r.packet?.bottle_id || id;
          const planRes = bottleLoop.plan(dir, {
            bottleId: loopId,
            raw,
            rounds,
            expireAt: expireMs,
          });
          if (!planRes.ok) log(`漂流瓶循环排期没写进去：${planRes.error}`);
          // ★ 2026-11-30：把「排了哪几次」当场记下来 ——
          //   以前只有每跳真发出去时才有日志，投完到第一跳之间是黑的，
          //   主人不知道到底排上了没有。现在投完就能看见整份计划。
          if (planned.length) {
            log(
              `漂流瓶循环已排定：共 ${copies} 次，后续 ${planned.length} 次在 ` +
                planned.map((p) => `第${p.round}次约${Math.round(p.atMs / 60000)}分钟后`).join('、'),
            );
          }
          // ★ 发成功才记配额：发失败不占额度（否则一次抖动白吃一份）
          bottle.recordSent(dir, { draftId: id });
          inflightBottleIds.delete(echoId);
          // ★ 2026-12-01 用户：「丢过的瓶子，也是要放在一个专门存瓶子的地方的。」
          //   挂在 publish **成功之后**，跟回信同一个规矩 —— 没真发出去的不进「丢过的」。
          //   bottleId 用报文里那个（`packet.bottle_id` 就是 draft.id），
          //   这样它跟对面收到的那只**是同一个 id**，以后对得上。
          try {
            bottleHistory.recordSent(dir, {
              bottleId: r.packet?.bottle_id || id,
              text: r.draft?.text || '',
            });
          } catch (e) {
            log(`丢出去的瓶子历史没记上：${e?.message ?? e}`);
          }
          log(copies > 1 ? `漂流瓶已扔进公共池（同一只发了 ${copies} 遍，收的人会去重）` : '漂流瓶已扔进公共池（谁捡到看缘分）');
          return { ok: true, sent: true, draftId: id, copies, quota: bottle.checkSendQuota(dir, quotaOpts(cfg)) };
        } catch (e) {
          // ★ 发失败了要说清楚：草稿已经标成 approved 但没发出去 ——
          //   这种"半成功"最坑人，必须让主人知道可以重来。
          log(`漂流瓶放行后发送失败：${e?.message ?? e}`);
          return {
            ok: false,
            error: `草稿已经放行，但发送失败：${e?.message ?? e}。重新放行一次就行。`,
          };
        }
      }
      // ── 漂流瓶的单条临时回复（bottle_reply）────────────────────────
      // ★ 一只瓶子只回一句，回完通道关闭 —— 这条闸门在后端，不只在界面上置灰。
      // ★ 回信跟瓶子同一条规矩：先存草稿，主人在界面上点放行才真的发出去。
      if (action === 'replyDraft') {
        // 检查（联系方式 / 隐私 / 旧瓶子 / 拉黑）都在 doReplyDraft 里 —— 工具也走同一份
        return doReplyDraft(id, text, { qqNick, enableLocate });
      }
      if (action === 'replyDrop') {
        const hit = bottleOf(id);
        if (!hit) return { ok: false, error: '找不到这只瓶子（可能已经处理过）' };
        if (!hit.bottleId) return { ok: false, error: '这只瓶子是旧版本发的，回不了' };
        return bottle.dropReply(dir, hit.bottleId);
      }

      if (action === 'replyApprove') {
        const hit = bottleOf(id);
        if (!hit) return { ok: false, error: '找不到这只瓶子' };
        if (!hit.bottleId) return { ok: false, error: '这只瓶子是旧版本发的，回不了' };
        // ★ 配额先查；★ 顺序是「先算报文 → 真发出去 → 才标记已回」。
        //   反过来的话：发失败也变成「已回复，通道关闭」——一只瓶子只有一次机会，
        //   那一次被网络吞掉就再也没有了。
        const rq = bottle.checkReplyQuota(dir, replyQuotaOpts(cfg));
        if (!rq.ok) return { ok: false, error: rq.reason, quota: rq };
        // ★ 2026-11-29（瓶子改广播）：回信也走公共池 ——
        //   扔瓶子的人和捡到的人本来就没配对，点对点根本发不出去。
        //   ★ 2026-11-29：回信正文**已加密**（ver 2）。跟瓶子不一样了 ——
        //     瓶子是广播（明文，故意的），回信只有原丢瓶人解得开。
        if (!transport || !transport.connected) {
          return { ok: false, error: '还没连上 broker —— 连上之后才能回信' };
        }
        // ★ 2026-12-01：署名跟放行一起提交 —— 必须在算报文之前写进草稿，
        //   否则 buildReplyPacket 读到的还是旧的（没有名字）。
        if (typeof qqNick === 'string' || typeof enableLocate === 'boolean') {
          const mm = bottle.setReplyMeta(dir, hit.bottleId, { qqNick, enableLocate });
          if (!mm.ok) return mm;
        }
        const built = await bottle.buildReplyPacket(dir, hit.bottleId);
        if (!built.ok) return built;
        try {
          // ★ 2026-12-01：先把回信正文取出来 —— markReplyApproved 会把草稿状态改掉，
          //   改完再找就找不准了。
          const rd = (bottle.loadReplies(dir) || []).find((r) => r && r.bottleId === hit.bottleId);
          const replyText = rd ? String(rd.text || '') : '';
          await transport.publish(P.BOTTLE_POOL_TOPIC, JSON.stringify(built.packet));
          bottle.markReplyApproved(dir, hit.bottleId);
          // ★ 2026-12-01 用户：「回信也是（要有历史记录）。」
          //   ★ 挂在 publish **成功之后** —— 发失败的回信还留在草稿里，
          //     历史不该提前写「这只有回信」。
          if (replyText.trim()) {
            try {
              bottleHistory.attachReply(dir, { bottleId: hit.bottleId, text: replyText, status: 'approved' });
            } catch (e) {
              log(`回信历史没记上：${e?.message ?? e}`);
            }
          }
          // ★ 2026-11-29（用户：「没送过去的话隔一段时间再发一次，看有没有收到」）：
          //   进「待确认」，30 秒后看有没有 ACK；没有就隔 2 分钟、5 分钟各再试一次。
          //   收到 ACK 就划掉，不再发。
          bottleAck.addPending(dir, hit.bottleId);
          log(`漂流瓶回信已发出（bottle ${hit.bottleId.slice(0, 10)}…），通道关闭，等对方确认`);
          return {
            ok: true,
            sent: true,
            bottleId: hit.bottleId,
            awaitingAck: true,
            quota: bottle.checkReplyQuota(dir, replyQuotaOpts(cfg)),
          };
        } catch (e) {
          log(`漂流瓶回信发送失败：${e?.message ?? e}`);
          return {
            ok: false,
            error: `回信没发出去：${e?.message ?? e}。草稿还在，稍后再点一次放行就行。`,
          };
        }
      }

      if (action === 'drafts') {
        return {
          ok: true,
          drafts: bottle.listDrafts(dir),
          recent: bottle.recentDecisions(dir),
          // ★ 被打回的单列一份：界面和鱼都直接看得到「哪条被打、主人说了什么」，
          //   不用自己去 recent 里翻。打回意见本来就存盘，这里只是把它抬到台面上。
          rejected: bottle.listRejectedDrafts(dir, { limit: 5 }),
          // ★ 回信的打回也单列（2026-11-29 用户问「其他审批通道也是吗」时补的）——
          //   以前只有瓶子那份，回信被打回只能在 recent 里翻，容易被漏掉。
          rejectedReplies: bottle.listRejectedReplies(dir, { limit: 5 }),
          replyQuota: bottle.checkReplyQuota(dir, replyQuotaOpts(cfg)),
        };
      }
      return { ok: false, error: `不认识的动作：${action}` };
    },
    // ★ 解黑（手册 11.4）：拉黑能点，解黑也得能点 ——
    //   只能拉不能解，误判就变成永久。这里只操作本机的 bottle-blocked.json。
    onUnblock: (pub) => bottle.unblockAnon(dataDir(), pub),
    // ★ 2026-12-01：拉黑也要能点（用户要的三个动作：收藏并给鱼看 / 丢弃 / 拉黑）。
    //   它只挡「这一把匿名钥匙」—— 对方换一把钥匙就是换个人，不是同一个真人被永久封死。
    onBlock: (pub) => bottle.blockAnon(dataDir(), pub),
    onAvatar: ({ data, reset }) => {
      const home = process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
      const file = path.join(home, 'avatar.img');
      if (reset) {
        try {
          fs.unlinkSync(file);
        } catch (e) {
          if (e?.code !== 'ENOENT') {
            return { ok: false, error: '删不掉自定义头像：' + (e?.message || e) };
          }
        }
        log('头像已恢复默认');
        return { ok: true, reset: true, note: '已恢复默认头像' };
      }
      const norm = normalizeAvatar(data);
      if (!norm) {
        return {
          ok: false,
          error: '只收 png / jpeg / webp 的图片，512 KB 以内；svg 不收（能带脚本）',
        };
      }
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(file, norm, 'utf8');
      log('头像已换成自定义的');
      return { ok: true, bytes: norm.length, note: '头像已换' };
    },
    /**
     * 全局设置写入（目前只有 interactionLevel）。
     *
     * ★ 为什么必须补这一条：`guard.effectiveLevel()` 一直读 `cfg.interactionLevel`，
     *   但全项目**没有一处写它** —— 好友抽屉里那个「跟随全局」跟的永远是代码默认值。
     *   补上之后「全局」才是个真东西：改了它，所有没单独设档位的好友一起变。
     */
    /**
     * 审阅门禁 —— 界面「同意阅读 / 拒绝阅读」点下去走这里。
     * ★ 和工具 fishpal_review 是同一个 doReview()，不是第二份实现。
     */
    // ★ 第三个参数要透传：举报要带 reason，漏了就成了「全都记成其他」——
    //   跟漏传 renderUi 参数是同一类静默降级（不报错、但功能永远不生效）。
    onReview: (id, action, opts) => doReview(id, action, opts),
    /**
     * 预算（2026-11-27，用户：「预算呢？用是能用的。」）
     *
     * ★ 后端本来就是全的 —— setPaused / reset / budgetConfig 都在，工具也能用。
     *   缺的只是**界面上那一行字点不动**。这条回调把四个动作接上。
     * ★ 换档写 cfg.budget.tokenCap / chatShareTokenCap —— 跟 fishpal_budget 的 set
     *   改的是同一对字段，不是第二份实现。
     * ★ 没有「关掉预算」这个动作 —— 那等于拆刹车，不归界面管。
     */
    onBudget: ({ action, preset }) => {
      if (action === 'pause') {
        budget.setPaused(true, '界面点击');
        log('预算手动暂停');
        return { ok: true, paused: true };
      }
      if (action === 'resume') {
        budget.setPaused(false, '界面点击');
        log('预算恢复');
        return { ok: true, paused: false };
      }
      if (action === 'reset') {
        budget.reset({ note: '界面点击' });
        log('预算已重置');
        return { ok: true };
      }
      if (action === 'preset') {
        const p = BUDGET_PRESETS[preset];
        if (!p) throw new Error('不认识的档位：' + preset);
        cfg.budget = {
          ...(cfg.budget || {}),
          tokenCap: p.tokenCap,
          chatShareTokenCap: p.chatShareTokenCap,
        };
        saveConfig(cfg);
        log('预算档位改成：' + p.label + '（' + p.tokenCap + ' / ' + p.chatShareTokenCap + '）');
        return { ok: true, tokenCap: p.tokenCap, chatShareTokenCap: p.chatShareTokenCap };
      }
      throw new Error('不认识的预算动作：' + action);
    },
    /**
     * 撤回（界面消息行上的「撤回」）。
     *
     * ★ 和工具 fishpal_recall 走的是同一套：canRecall 先判 → markRecallPending → 发报文。
     * ★ 页面能给的只有 messageId。「是不是自己发的」「对面读没读」全在这里判 ——
     *   这两个判断不能搬到页面上，否则改一行 JS 就能撤别人读过的消息。
     */
    onRecall: async ({ messageId }) => {
      if (!isPaired(cfg) || !peer) return { ok: false, error: '还没配对或没连上' };
      const can = recall.canRecall(messageId);
      if (!can.ok) return { ok: false, error: can.detail + '（' + can.code + '）' };
      recall.markRecallPending(messageId);
      try {
        await peer.send({ type: 'recall', text: 'request', replyTo: messageId });
        log('撤回请求已发出：' + messageId);
        return { ok: true };
      } catch (err) {
        // 发不出去就把 pending 复位 —— 否则这条以后永远显示「撤回中」，撤也撤不掉
        recall.applyRecallReceipt({ type: 'recall', reply_to: messageId, text: 'missing' });
        return { ok: false, error: '撤回请求没发出去：' + (err?.message || err) };
      }
    },
    /**
     * 重发（界面消息行「等回执」旁边的圆形箭头，2026-12-08）。
     *
     * ★ 跟撤回同一类边界：页面只能给 messageId。
     * ★ 判定「这条到底还在不在 outbox」在 peer.resendOutboxEntry 里 ——
     *   不在队列（已收到回执 / 已过期）就明确拒绝，不假装重发成功。
     */
    onResend: async ({ messageId }) => {
      if (!isPaired(cfg) || !peer) return { ok: false, error: '还没配对或没连上' };
      if (typeof peer.resendOutboxEntry !== 'function') {
        return { ok: false, error: '这个版本的 peer 没有重发入口（插件没更新到最新）' };
      }
      const r = await peer.resendOutboxEntry(messageId);
      if (r && r.ok) {
        return { ok: true };
      }
      return { ok: false, error: r?.error || '没发出去' };
    },
    /**
     * 已读水位（2026-12-08：从 GET /ui 搬过来的写入口，外部评审 #11）。
     * ★ GET 只读；点开谁由页面自己 POST 一次 {fp}。
     */
    onRead: ({ fp }) => {
      try {
        friends.markPeerRead(fp);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String(err?.message || err) };
      }
    },
    /**
     * 配置打包（界面上的「导出配置 / 导入配置」）。
     *
     * ★ 和工具 fishpal_config 是同一对函数：packConfig / applyPack。
     * ★ 导入这件事的边界：页面送来的是**一段文本**，不是路径。
     *   服务端把它落成临时文件、交给 config-pack 自己的校验（版本号、结构、SHA），
     *   验完立刻删。页面永远不碰路径，也就不可能借这个口子读别的文件。
     */
    onConfig: ({ action, content, mode }) => {
      if (action === 'export') {
        const r = configPack.packConfig({});
        log('配置包已导出：' + r.path + '（' + r.bytes + ' 字节）');
        return { ok: true, path: r.path, bytes: r.bytes, counts: r.counts };
      }
      const tmp = path.join(os.tmpdir(), 'fishpal-import-' + process.pid + '-' + Date.now() + '.json');
      try {
        fs.writeFileSync(tmp, content, 'utf8');
        const r = configPack.applyPack(tmp, { mode });
        if (!r.ok) return { ok: false, error: r.error + (r.detail ? ' · ' + r.detail : '') };
        log(
          '配置包已导入（' + r.mode + '）：新增 ' + r.added.length +
          '，覆盖 ' + r.overwritten.length + '，保留 ' + r.kept.length,
        );
        return {
          ok: true,
          mode: r.mode,
          added: r.added,
          overwritten: r.overwritten,
          kept: r.kept,
          fromIdentity: r.fromIdentity,
        };
      } finally {
        try {
          fs.unlinkSync(tmp);
        } catch (e) { swallow('index.js:1608', e); /* 删不掉也不致命，系统会清临时目录 */ }
      }
    },
    /**
     * 轮询指纹（2026-11-27，用户：「刷新总是会有一闪的这个东西」）。
     *
     * ★ 原来是页面每 6 秒 location.reload() —— UI 是服务端渲染的静态页，
     *   想看新消息只能重拉整页。代价：每 6 秒闪一下、滚动跳、输入框内容丢。
     * ★ 现在每 6 秒只问「变了没」：三个文件的 mtime + 大小拼成指纹。
     *   不变就什么都不做。变了才真刷新 —— 那时候内容确实新了，刷新是值得的。
     * ★ 为什么用 mtime + size 而不是「消息条数」：条数只能发现新增，
     *   发现不了「撤回」「已读」这类就地修改。mtime 一起变，一个都不漏。
     */
    onPing: () => computeRev(),
    /**
     * 主动隐私清单（2026-11-29）：主人在设置页对鱼提的条目下判断。
     *
     * ★ 只做三件事：批（accept）/ 否（reject）/ 打回要改（revise + note）。
     *   `decidePrivacyItem` 内部已经校验过状态机 —— 这里不再重复实现一遍，
     *   两处各写一套迟早对不上（这是这个项目栽过的坑）。
     */
    onPrivacy: ({ id, action, note, content }) => {
      const r = decidePrivacyItem(String(id || ''), { action, note, content });
      if (r.ok) log(`隐私清单 ${action}：${r.deleted ? '删掉了' : r.item?.content ?? ''}`);
      return r;
    },
    /**
     * 漂流档案（2026-11-29）：存念 / 不再存。
     *
     * ★ 只做两件事。**没有「清理」「过期」「批量」** ——
     *   档案的整个意思就是「除非我亲手拿掉，否则它一直在这儿」。
     *   加一个 TTL 或者「超过 N 条自动淘汰」，这个功能就白做了。
     */
    onFavorite: ({ action, id, text, nick, fromBottleId }) => {
      if (action === 'remove') {
        const r = bottle.removeFavorite(dataDir(), id);
        if (!r.ok) return r;
        log(`档案里拿掉一条（还剩 ${r.count} 条）`);
        return { ok: true, count: r.count };
      }
      // ★ 正文只从隔离队列取，不采信界面传来的 text —— 理由写在 bottle.resolveBottleBody。
      //   调用方显式带了 text 的（脚本 / 测试）才用它，界面永远走上面那条。
      let body = String(text || '').trim();
      let nickOut = String(nick || '').trim();
      let originId = String(fromBottleId || '');
      if (!body) {
        // ★ 2026-11-30 晚，真 bug（接口探针抓到的）：这里原来写的是
        //   `bottle.resolveBottleBody(quarantine, id)` —— `quarantine` 是**视图组装函数**里的
        //   局部变量，在 apply 这个闭包里根本不存在。于是「存念」一按就抛
        //   ReferenceError（POST /api/favorite 返回 "quarantine is not defined"），
        //   界面上的按钮等于死的。
        //   修法：现取。隔离队列最多一万条，按一次存念读一遍可忽略。
        const got = bottle.resolveBottleBody(guard.listQuarantine({ limit: 10000 }), id);
        if (!got.ok) return got;
        body = got.text;
        nickOut = nickOut || got.nick;
        originId = originId || String(id);
      }
      const r = bottle.addFavorite(dataDir(), { text: body, nick: nickOut, fromBottleId: originId || id });
      if (!r.ok) return r;
      log(`存念一只瓶子（档案里 ${r.count} 条）`);
      return { ok: true, count: r.count };
    },
    /**
     * 漂流瓶历史 / 收藏馆（2026-12-01）。
     *
     * ★ 用户的原话：「收到的瓶子肯定是要有历史记录的。回信也是。然后这个历史记录
     *   也可以全部删，也可以一条一条删。然后这个存在历史记录里面的瓶子也是可以
     *   进收藏馆的，防止被误删。」
     *   所以这里只做三件：收藏 / 删一条 / 全删。**不做「收下 / 丢弃 / 放行」**——
     *   那三件是收件箱的操作台（onBottle），历史是账本，两套状态机不能搅在一起。
     * ★ 全删默认保留收藏。收藏的意思就是「防误删」，一次「全删」把它带走就白做了。
     */
    onBottleHistory: ({ action, id, on, keepFavorites, direction }) => {
      const dir = dataDir();
      // 只认 in / out，别的一律当「没指定」= 两个馆一起动（保持老行为）
      const dirFilter = direction === 'in' || direction === 'out' ? direction : '';
      const label = dirFilter === 'in' ? '收到的馆' : dirFilter === 'out' ? '丢出去的馆' : '全部';
      if (action === 'favorite') {
        const r = bottleHistory.setFavorite(dir, id, on === true);
        if (!r.ok) return r;
        log(`漂流瓶历史：${on ? '收藏' : '取消收藏'} ${id}`);
        return r;
      }
      if (action === 'delete') {
        const r = bottleHistory.deleteItem(dir, id);
        if (!r.ok) return r;
        log(`漂流瓶历史：删掉一条 ${id}（剩 ${bottleHistory.stats(dir).total} 条）`);
        return r;
      }
      // ★ 2026-12-01 用户：「当然这个也是可以删的。」—— 两个馆各清各的。
      //   清「丢出去的」绝不能顺手带走「收到的」，所以方向必须一路传到底。
      const r = bottleHistory.clearHistory(dir, {
        keepFavorites: keepFavorites !== false,
        direction: dirFilter,
      });
      if (!r.ok) return r;
      const after = bottleHistory.stats(dir);
      log(
        `漂流瓶历史：清空${label}（清了 ${r.removed} 条，留下 ${after.total} 条，其中收藏 ${after.favorited} 条）`
      );
      return { ...r, stats: after };
    },
    /**
     * 日报下面那句回复（2026-11-29）。
     *
     * ★ 它不走 MQTT、不进出站闸门 —— 那句话是**主人对鱼说的**，
     *   不是发给好友的消息。用 followup 直接注入鱼那个会话就够了。
     * ★ 前缀写清楚「这是主人说的」，否则鱼可能把它当成对端来的消息回过去。
     */
    onDailyReply: async ({ text }) => {
      const t = String(text || '').trim();
      if (!t) return { ok: false, error: '没写字' };
      if (!room.hasHost(ctx)) return { ok: false, error: '这台 DSH 不支持会话注入，送不过去' };
      const got = await room.agentFor(ctx, {
        state: roomState || room.loadRoomState(dataDir()),
        dataDir: dataDir(),
        roomDir: roomDir(),
        title: '鱼和鱼 · 社交',
        log,
      });
      if (!got?.agent || typeof got.agent.followup !== 'function') {
        return { ok: false, error: '拿不到鱼的会话（它可能还没起来）' };
      }
      // ★★ 2026-11-29 修（真 bug，实证在会话日志里）：
      //   `followup()` 要的是 DSH 的 **UserMessage 对象**，传字符串会被
      //   `inbox.splice(...,[message])` 原样写进日志：
      //     {"type":"agent/inbox/spliced","data":{"inserted":["这是字符串"]}}
      //   读日志时去读 `message.kind` → `Cannot read properties of undefined` →
      //   **整个会话从此 SessionFormatError、加载失败**。
      //   用户的 session-9f6340aa 就是这么坏的（备份在 %TEMP%\fishpal-bad-session-bak）。
      //   修法就是用 `P.buildUserMessage()` —— 它造完整的 id/role/content/source。
      await got.agent.followup(
        P.buildUserMessage('【主人在日报下面说的话 —— 这是说给你的，不是对端来的消息】\n' + t),
      );
      log(`日报回复已送到鱼那里（会话 …${String(got.sid || '').slice(-8)}）`);
      return { ok: true, sessionId: got.sid || null };
    },
    onGlobalPatch: (patch) => {
      // ★ 2026-12-04（H2 + H1 方案 C）：回信昵称的全局默认。
      //   ★ 这里必须先 loadConfig 再 saveConfig —— 直接写内存里那份 cfg
      //     会把别处刚改的值冲掉（index.js:1723 那条教训）。
      if ('replyNick' in patch) {
        const fresh = loadConfig();
        if (!fresh) throw new Error('还没有配置');
        const raw = String(patch.replyNick ?? '').trim();
        if (raw.length > 40) throw new Error('回信昵称最多 40 字');
        if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error('回信昵称不能含控制字符');
        const next = { ...fresh };
        if (raw) next.replyNick = raw;
        else delete next.replyNick;
        saveConfig(next);
        cfg.replyNick = raw || undefined;
        log(raw ? `回信昵称改成：${raw}` : '回信昵称已清掉');
      }
      if ('interactionLevel' in patch) {
        const v = patch.interactionLevel;
        if (v !== 'chat-only' && v !== 'advise') {
          throw new Error('interactionLevel 只能是 chat-only / advise');
        }
        cfg.interactionLevel = v;
        saveConfig(cfg);
        log(`全局交互档位改成：${v}`);
      }
      // 免打扰（规格 11.5）。校验交给 config.js 的 setDnd —— 它会验时间格式。
      if ('dnd' in patch) {
        const d = patch.dnd;
        if (!d || typeof d !== 'object') throw new Error('dnd 必须是对象 {enabled, from, to}');
        // ★ 复用 setDnd：它内部 loadConfig/saveConfig/校验一次做完，
        //   这里不再自己拼一遍，免得两处格式校验迟早对不上。
        const next = setDndConfig({
          enabled: 'enabled' in d ? d.enabled : cfg.dnd?.enabled,
          from: 'from' in d ? d.from : cfg.dnd?.from,
          to: 'to' in d ? d.to : cfg.dnd?.to,
        });
        cfg.dnd = next.dnd;
        log(`免打扰：${cfg.dnd.enabled ? `开 ${cfg.dnd.from}-${cfg.dnd.to}` : '关'}`);
      }
      // 主动心跳（2026-11-29）：插件到点叫醒鱼，问它要不要主动说一句。
      // ★ 这里的 enabled 只管「心跳叫不叫」；真正发得出去还要看 loop.proactiveChat。
      //   两个开关分开是故意的 —— 主人可以先只让它提醒、自己盯着，再放开自动发。
      if ('proactive' in patch) {
        const p = patch.proactive;
        if (!p || typeof p !== 'object') throw new Error('proactive 必须是对象');
        const next = setProactiveConfig(p);
        cfg.proactive = next.proactive;
        log(`主动心跳：${cfg.proactive.enabled ? `开，每 ${cfg.proactive.everyHours} 小时最多 ${cfg.proactive.dailyMax} 次` : '关'}`);
      }
      // 漂流瓶收的开关（2026-11-29 用户：「可以选择搜，也可以选择不搜」）。
      // ★ 少了这一段，界面上那个按钮就是**点了静默无效** —— 不报错、也不生效，
      //   比报错难查得多（跟 setProactive 漏 bottle 是同一个坑）。
      if ('bottle' in patch) {
        const b = patch.bottle;
        if (!b || typeof b !== 'object') throw new Error('bottle 必须是对象 {receive}');
        const next = setBottleConfig({ receive: 'receive' in b ? b.receive : cfg.bottle?.receive });
        cfg.bottle = next.bottle;
        log(`漂流瓶：${cfg.bottle.receive ? '收' : '不收（收到的直接丢弃）'}`);
      }
      // 主动闲聊闸门（2026-11-29）：loop.proactiveChat —— 只开这一个键。
      // ★ loop 里还躺着冷却/配额/熔断阈值，那些是闸门的刻度，不是开关，界面上不给改。
      // ★ 这里**先 loadConfig() 再 saveConfig()**，不用内存里的 cfg：
      //   内存 cfg 是模块加载时读的那份，手改过 config.json 之后它就是旧的，
      //   直接 saveConfig(cfg) 会把旧值全量写回去（实测把 enabled 从 true 冲成 false）。
      if ('loop' in patch) {
        const l = patch.loop;
        if (!l || typeof l !== 'object') throw new Error('loop 必须是对象 {proactiveChat}');
        if ('proactiveChat' in l) {
          const fresh = loadConfig();
          fresh.loop = Object.assign({}, fresh.loop || {}, { proactiveChat: l.proactiveChat === true });
          saveConfig(fresh);
          cfg.loop = fresh.loop;
          log(`主动闲聊闸门：${cfg.loop.proactiveChat ? '开（可以主动发）' : '关（只被动应答）'}`);
        }
      }
      // 配置锁定（规格 11.5）
      if ('locked' in patch) {
        const next = setLockedConfig(patch.locked === true);
        cfg.locked = next.locked;
        log(`配置面板：${cfg.locked ? '已锁（只读）' : '未锁'}`);
      }
      return {
        interactionLevel: cfg.interactionLevel ?? null,
        dnd: cfg.dnd ?? null,
        bottle: cfg.bottle ?? null,
        locked: cfg.locked === true,
      };
    },
    // 惰性求值：这里只登记一个函数，真正取 HTML 是浏览器点开时才发生，
    // 那时下面的依赖都已经就位。
    // ★ 2026-11-28：吃一个 sel（来自 /ui?sel=fp），决定右栏显示谁的消息记录。
    //   不传就是 undefined → buildMailboxHtml 落回 cfg.peerFp。
    // ★ 2026-11-29：串门广播挂在这儿 —— 人打开面板，就是「真的来看了」。
    //   getUiHtml 只在 GET /ui 时被调（不是 6 秒一次的 ping），而且 6 小时节流在
    //   announceVisits 里兜着，不会因为多刷几次面板就刷爆对方的叶子。
    getUiHtml: (sel) => {
      announceVisits();
      return buildMailboxHtml(50, sel);
    },
  })
    .then((s) => {
      // ★ 竞态：还没 listen 完插件就被卸载了 —— 这个 server 没人认领，必须就地关掉，
      //   否则端口永久泄漏（下次启用直接 EADDRINUSE）。
      if (disposed) {
        try { s.close?.(); } catch (e) { swallow('index.js:1852', e); /* ignore */ }
        return;
      }
      settingsServer = s;
      // ★ 2026-12-01：默认端口被占时会自动往后挪一个 —— 日志里必须写**实际**端口，
      //   否则人按 17321 打开，看到的是别的实例的页面，会以为「改了没生效」。
      const drifted = s.port !== settingsPort;
      log(
        `设置服务已起：http://127.0.0.1:${s.port}/ui（只绑本机回环）` +
          (drifted ? ` —— ${settingsPort} 被别人占着，自动挪到这里` : '')
      );
    })
    .catch((err) => {
      log(`设置服务起不来：${err?.message || err} —— UI 会退回复制命令`);
    });

    // 卸载时：标记 + 关服务。close() 里会 server.close()，17321 立刻释放。
    return () => {
      disposed = true;
      try { settingsServer?.close?.(); } catch (e) { swallow('index.js:1871', e); /* ignore */ }
      settingsServer = null;
    };
  }, 'fishpal.settings-server');

  ctx.on('agent/created', (payload) => {
    if (payload?.agent) lastAgent = payload.agent;
  });

  /**
   * 往哪个会话投。
   *
   * ★ 2026-11-29 二次改：**不再猜**。
   *
   *   原来三层回退：① 房间会话 ② `lastAgent`（谁最后创建就投谁）
   *   ③ `ctx.agents.list()` 取最后一个。②③ 是猜 —— 猜的结果就是把鱼和鱼的
   *   消息塞进主人此刻正在干活的那个窗口里。用户要的「不同窗口不串」就是被这两层破坏的。
   *
   *   现在：**只认房间会话**。拿不到就返回 null，由 inject() 决定是入队等补投
   *   还是退回老逻辑（老逻辑只在宿主根本没有房间能力时才用，见 inject()）。
   *
   * @param {{ allowFallback?: boolean }} opts
   *   allowFallback=true：宿主没有房间能力（老版本 DSH）时才允许退回 ②③。
   *   只有 inject() 在确认 `!room.hasHost(ctx)` 之后才会传 true。
   */
  function pickAgent({ allowFallback = false, preferActive = false } = {}) {
    const sid = roomState?.sessionId;
    if (sid) {
      try {
        const a = ctx.agents?.get?.(sid);
        if (a) return a;
      } catch (e) { swallow('index.js:1903', e); /* 拿不到就往下走 */ }
    }
    // ★ 2026-11-30 用户：「瓶子发回的消息，也是发回到正在用的那个地方吧。」
    //   漂流瓶/回信走 preferActive：官房不在时落回「最近活跃的那个会话」——
    //   也就是你此刻开着的窗口。别人回你的瓶子是一件事，不该攒着、更不该
    //   为它另开一间房。
    //   ★ 只对 bottle / bottle_reply 开这个口子。chat / question / answer 这些
    //     仍然只认官房 —— 那才是 11-29「不同窗口不串」要保住的东西。
    if (preferActive && lastAgent) return lastAgent;
    if (!allowFallback) return null;
    if (lastAgent) return lastAgent;
    try {
      const list = ctx.agents?.list?.() ?? [];
      return list.length ? list[list.length - 1] : null;
    } catch {
      return null;
    }
  }

  /**
   * 这条 answer 是不是在回应**本机主动发出的 question**（规格 6.3 的豁免）。
   *
   * 判断依据只有一条：reply_to 能在本机 mailbox 的出站记录里对到一条 question。
   * 对不上就当普通陌生人 answer —— 继续隔离，不能因为"像是回复"就放进来。
   */
  function isSelfInvitedAnswer(m) {
    if (!m?.reply_to) return false;
    try {
      return stateMod
        .readRecent(200)
        .some((e) => e.direction === 'out' && e.type === 'question' && e.id === m.reply_to);
    } catch {
      return false; // 读不到历史就按"不是自邀"处理 —— 宁可多隔离一条，也不能误放
    }
  }

  /** 把一条通过全部校验的消息投进会话。 */
  /**
   * 投递一条入站消息。
   *
   * ★ 2026-12-04 改名：原来叫 inject —— 但 `inject` 在这个文件里有两个身份：
   *   136 行 `export const inject = [...]` 是 Cordis 的依赖声明，
   *   这里是同名局部函数。读代码时容易看串（「改 inject 是不是要动依赖？」）。
   *   现在叫 deliver，一眼能分出「投递动作」和「宿主依赖」。
   */
  function deliver(m, suspicious) {
    // ★ 2026-12-04：每次投递前先把「上一次是不是排队了」清掉。
    //   不清的话，上一条排队、这一条真失败，上层会把真失败读成「已排队」——
    //   反过来（本条排队读成失败）就是这次要修的那个 bug。
    lastWasQueued = false;
    lastQueueDroppedId = null;
    // ★ 2026-11-29：分两种情况，别混为一谈 ——
    //   ① 宿主**根本没有**会话注入能力（老版本 DSH）：只能退回老逻辑，
    //      否则这条消息永远发不出去，等于把功能阉了。
    //   ② 宿主有这个能力、但房间**这一刻**还没就绪（预热中 / 会话被归档）：
    //      攒起来等补投。**绝不塞进主人正在用的窗口** —— 那正是「串」。
    //
    // ★ 2026-12-01 修（用户：「对面问问题的那个话，根本没回到问题的地方，全都进那个工作区了」）
    //   以前判的是 allowFallback = !hostHasRoom，而 hostHasRoom 走 hasHost(ctx)：
    //   它只要有一刻拿不到会话服务就返 false，于是 pickAgent 落回 lastAgent
    //   （最近活跃的那个会话 = 正在干活的工作窗）。日志实锤：question 连投 38 次
    //   全是「→ 正在用的会话」，一次都没进过房间。
    //   **hasHost 会抖，ctx.agents 不会** —— 所以判据换成「宿主有没有会话表」。
    //   只要 ctx.agents 在，社交消息就不准落回当前窗口：拿不到房间就入队 + 定时叫醒补投。
    //   只有宿主真的没有 ctx.agents（老 DSH）才退回老逻辑。
    const canInject = Boolean(ctx.agents?.get);
    const isBottle = m.type === 'bottle' || m.type === 'bottle_reply';

    // ★ 2026-12-01 修（用户：「对面问问题的那个话，根本没回到问题的地方，全部都进那个工作区了」）
    //   房间会话每 20 轮就换一个新的（ROTATE.turnsPerSession），于是：
    //   问题投进 1 号会话 → 我回完 20 轮 → 换成 2 号 → 对面针对那条问题的回答回来，
    //   被投进 2 号。两半都在「鱼和鱼」，但不是同一间屋，人看到的就是「答非所问」。
    //   所以先查「这条是回谁的」——找到当初那条落在哪个会话，就投回同一个。
    let agent = null;
    let targetSid = null;
    try {
      const backSid = deliveryMap.sessionFor(dataDir(), {
        replyTo: m.reply_to ?? m.replyTo ?? null,
        threadId: m.thread_id ?? m.threadId ?? null,
        // ★ 2026-12-04（A3）第三线索：前两条都查不到时，按「这个 peer 最近落哪个屋」兜底。
        //   只在该 peer 唯一对应一个会话时才认（见 delivery-map.sessionFor 的注释）。
        peer: m.from ?? null,
      });
      if (backSid) {
        const a = ctx.agents?.get?.(backSid);
        if (a) {
          agent = a;
          targetSid = backSid;
        } else {
          // 那条消息当初的会话已经不在内存了 —— 不投错地方，先入队等它醒
          log(`↩️ 回信该回到 …${String(backSid).slice(-8)}，但那个会话没醒，先攒着`);
        }
      }
    } catch (e) { swallow('index.js:1998', e); /* 查表失败不影响正常投递 */ }

    // ★ allowFallback 只留给「宿主里连会话表都没有」这一种情况（老 DSH 兜底）。
    //   只要 ctx.agents 在，社交消息就不准落回 lastAgent —— 那是主人正在干活的窗口。
    //   bottle 仍然 preferActive（11-30 的约定：别人回你的瓶子该落在你开着的那间屋）。
    if (!agent) agent = pickAgent({ allowFallback: !canInject, preferActive: isBottle });
    if (!agent) {
      if (!canInject) {
        lastProblem = '当前没有活着的会话可投递';
        return false;
      }
      const q = queuePendingInject(m, suspicious);
      // ★ 2026-12-04：这一条**没丢** —— 它在队列里，schedulePendingRetry 也已经排上。
      //   把「已排队」和「真失败」分开记，上层（doReview 的回复文案 + 状态流转）才知道该说什么。
      //   以前这两种都只 return false，于是「排队」被读成「投不进去」。
      lastWasQueued = true;
      // 队列满时挤掉了更早的一条 —— 也得说，不然「一条都没丢」就是假话。
      if (q.dropped) lastQueueDroppedId = q.droppedId;
      lastProblem = 'Fishpal 房间会话还没就绪，消息已攒着等补投（没有塞进你正在用的窗口）';
      log(
        `⏳ 房间未就绪，攒一条待投：${m.type} ${String(m.id ?? '').slice(0, 8)}` +
          `（队列 ${pendingInjects.length}/${PENDING_INJECT_MAX}）`
      );
      // ★ 攒下的东西必须有人去捞：启动时预热只跑一次，之后没有任何补投触发点。
      schedulePendingRetry();
      return false;
    }
    // ★ 2026-11-28：给包裹带上发出时间（对端提的：没时间戳时双方会互相怀疑对方没发）
    // ★ 2026-12-01（用户：「如果有多好友同时聊天的话，鱼怎么分别出他们是谁？」）：
    //   以前只带 from=fp 指纹，几条鱼同时说话模型分不出谁是谁。这里查一次备注名塞进去。
    //   查不到就 null —— wrapForInjection 会退回 fp 短前缀，不会因为查名失败而挡住投递。
    let peerName = null;
    try {
      const fr = guard.loadFriends();
      const rec = fr?.peers?.[String(m.from)];
      peerName = rec?.alias || rec?.name || null;
      if (!peerName) {
        const cfgPeer = (cfg.peers || []).find((p) => p.fp === m.from);
        peerName = cfgPeer?.name || null;
      }
    } catch (e) { swallow('index.js:2040', e); /* 拿不到名字不影响投递 */ }
    let text = P.wrapForInjection(m, {
      suspicious,
      now: new Date().toISOString(),
      peerName,
    });

    // ── 「这条路的收发会进你的记忆」（2026-11-30 加）───────────────────
    // ★ 为什么要提：写记忆是插件自动做的，**鱼不需要做任何事**；但鱼不知道这件事，
    //   会有两个错位：① 它以为 A2A 是过路消息，说话不留神；② 想翻以前的 A2A，
    //   不知道用 memory_search —— recall 那半边接口写了却没人用。
    // ★ 只提一次（per 对端），不每条都念。没接上记忆时不提 —— 提了就是假的。
    try {
      if (
        // ★ 系统摘要不冒充对端：别再补一句「这条路的收发会自动进你的跨会话记忆」
        //   （评审第 8 轮：from:'system' 被当成一个"对端"，还会退回 fp 短前缀）
        !P.isSystemNotice(m) &&
        adapter.getAdapterStatus().status === 'ready' &&
        m.from &&
        !memoryHinted.has(String(m.from))
      ) {
        memoryHinted.add(String(m.from));
        text +=
          '\n\n（这条路的收发会自动进你的跨会话记忆。想翻以前的 A2A，' +
          '用 memory_search 搜关键词就行 —— 你不用为此做任何事。）';
      }
    } catch (e) { swallow('index.js:2065', e); /* 提一句失败绝不影响投递 */ }

    // ── 自适配观测（规格 9.2）─────────────────────────────────────────
    // 事件触发、不是每轮：平稳聊天 takeDigest 返回 null，这里就一个字节都不加。
    // 拼在同一条消息里而不是另发一条 —— 另发会多唤醒一次会话。
    try {
      const digest = P.isSystemNotice(m) ? null : stats.takeDigest(m.from);
      if (digest) text = text + '\n\n' + digest.text;
    } catch (e) { swallow('index.js:2075', e); /* 观测失败绝不影响投递 */ }

    // ★ 必须是完整的 UserMessage（id + role + content + source）。
    // 只传 { content, source } 不会当场报错，但下一轮发请求时整个会话崩掉
    // （"messages[N]: missing field `role`"）。2026-11-27 对面机器上实测。
    const msg = P.buildUserMessage(text);
    try {
      // ★ 2026-11-29：answer 要分两种 —— 在回我问的那条才叫醒。
      //   isSelfInvitedAnswer 会读最近 200 条 mailbox，所以**只对 answer 调**，
      //   别的类型别为了一个用不上的判断去翻历史（这是热路径）。
      const prim = P.primitiveFor(m.type, {
        isAnswerToMyQuestion: m.type === 'answer' ? isSelfInvitedAnswer(m) : false,
        // ★ 2026-12-04：chat/share 的正文也传进去 —— 发送方标 chat、内容却像在问事
        //   （「你在吗？」「帮我看看这个」），按「只抬不降」升成 followup 叫醒。
        //   不传的话 primitiveFor 就照旧只投 —— 对面等了半天鱼都没醒。
        text: m.text,
      });
      if (prim === 'followup') agent.followup(msg);
      else if (prim === 'steer') agent.steer(msg);
      else agent.inject(msg);
      // ★ 轮转计数：只数真正投进 Fishpal 自己会话的那些（落回主人会话的不算，
      //   那个会话的寿命不该被社交消息消耗）
      const intoRoom = Boolean(roomState?.sessionId && ctx.agents?.get?.(roomState.sessionId) === agent);
      // ★ 2026-12-01：记下「这条投进了哪个会话」。
      //   下次对面针对它回话时，靠这张表投回同一间屋 —— 否则会话一轮换就答非所问。
      try {
        const landedSid = targetSid || (intoRoom ? roomState.sessionId : null);
        if (landedSid && m.id) {
          deliveryMap.remember(dataDir(), {
            id: m.id,
            threadId: m.thread_id ?? m.threadId ?? null,
            sessionId: landedSid,
            // ★ 2026-12-04（A3）：记下发送方，供下次反查兜底用
            from: m.from ?? null,
          });
        }
      } catch (e) { swallow('index.js:2113', e); /* 记账失败不影响投递本身 */ }
      // ★ 2026-12-04（A4）：有人问了我一个问题 —— 记下来，免得会话一轮换就再也翻不到。
      //   岸的原话：「能知道有会话去问的问题」。只有 question 类型才记；
      //   chat 里带问号的不算（那是闲聊，A1/A2 会把它升成 followup 去叫醒，但不该占「欠着谁」的账）。
      if (m.type === 'question' && m.id && m.text) {
        try {
          pendingQ.note(dataDir(), {
            id: m.id,
            from: m.from ?? null,
            fromName: peerName ?? null,
            text: m.text,
            threadId: m.thread_id ?? m.threadId ?? null,
          });
        } catch (e) {
          log(`⚠️ 问题没记进待答清单（这条问题照常投递）：${e?.message ?? e}`);
        }
      }
      // ★ 2026-12-01（用户选的方案 C：「只在房间里生成一条提示 ——
      //   房间显示『A 会话问了 xin 一句，回答已送回 A 会话』，正文不进房间」）
      //
      //   为什么需要这条：正文已经投给了**原提问的会话**（targetSid），
      //   房间那边什么都不知道。人在房间窗口里看到的就成了「对话凭空断了」——
      //   问出去的没影了，答回来的也没影了。留一条不含正文的提示，
      //   房间既能看见「有事发生」，又不会把私聊内容摊开。
      //
      //   ★ 只在这种「正文投给了别的会话」的分流下才发；正文本来就进房间时
      //     不需要提示（那是重复的）。也只在房间真醒着时发 —— 房间没醒就跳过，
      //     不为一条提示去叫醒它（提示不是消息，不值得多一轮唤醒）。
      try {
        const roomSid = roomState?.sessionId;
        if (targetSid && roomSid && targetSid !== roomSid) {
          const roomAgent = ctx.agents?.get?.(roomSid);
          if (roomAgent && roomAgent !== agent) {
            const who = peerName || String(m.from ?? '').slice(0, 10) || '对面';
            const cap = m.type === 'answer' ? '回答' : m.type === 'question' ? '问题' : '消息';
            const hintText =
              `📮 【投递提示】${who} 送来一条${cap}，正文已送回到提问它的那个会话` +
              `（…${String(targetSid).slice(-8)}），不在这间屋子里。\n` +
              `（这条只是提示，不需要回应；要看正文请去那扇窗。）`;
            try {
              roomAgent.inject(P.buildUserMessage(hintText));
              log(`📮 房间留了条提示：${cap}已送回 …${String(targetSid).slice(-8)}`);
            } catch (e) { swallow('index.js:2157', e); /* 提示发不出去不影响正文已经投递成功 */ }
          }
        }
      } catch (e) { swallow('index.js:2162', e); /* 提示失败绝不影响投递本身 */ }

      // ★ 2026-12-04 修（lint-dead 扫出来的空 try，里面一行代码都没有）
      //   注释写着「会话轮转计数失败」，可计数**根本没接上**：`bumpTurns` 在全库
      //   只在这一行注释里出现过，从来没有被调用过。于是 state.turns 永远是 0，
      //   room.agentFor 里 `state.turns >= ROTATE.turnsPerSession`（20）永远不成立，
      //   会话永远不换、也永远不交接；日志里一个字都没有，因为 try 里本来就是空的。
      //   「看起来做了、其实没做」—— 和 11-30 那次空 catch 是同一个形状。
      //   现在接上：投递成功就 +1；到 20 轮由 room.agentFor 那边 retire 换新会话。
      try {
        const d = dataDir();
        room.bumpTurns(room.loadRoomState(d), d);
      } catch (e) {
        // 只在真出错时写。正常投递一个字节都不多。
        log(`⚠️ 会话轮转计数失败（这条消息照常投递，但会话可能因此不换）：${e?.message ?? e}`);
      }
      // ★ 2026-12-01（用户：「投递到哪、成没成，一条记录都没有」）：
      //   以前只有「攒着等补投」会写日志，**投递成功反而一声不响** ——
      //   事后查「瓶子到底进没进会话、进的是哪个」什么都找不到。
      //   现在成功也留一行，带上类型、消息 id 和落在哪个会话。
      log(
        `✅ 投递 ${m.type} ${String(m.id ?? '').slice(0, 8)} → ` +
          (intoRoom ? 'Fishpal 房间会话' : '正在用的会话')
      );
      return true;
    } catch (err) {
      lastProblem = `投递失败：${err?.message ?? err}`;
      // ★ 同理：失败也只写进变量、不进日志，等于事后不可查。
      log(`❌ 投递失败 ${m.type} ${String(m.id ?? '').slice(0, 8)}：${lastProblem}`);
      return false;
    }
  }

  /**
   * 按「谁」找到那个人的通信端（多人版）。
   *
   * 认三种写法，按顺序试：
   *   ① 完整 fp（fp_xxx）
   *   ② fp 前缀（fp_e21c —— 界面上就是这么显示的）
   *   ③ 备注名（小鱼 / 朋友）
   * 不传就从 cfg.peerFp 退回到「当前那个」—— 单人老用法一行都不用改。
   */
  function resolvePeer(who) {
    const key = String(who ?? '').trim();
    if (!key) {
      // ★ 2026-12-05 改（用户：「为什么还有一个默认收件 / 你怎么总是发错人」）
      //
      //   以前这里不指定就落到 `cfg.peerFp` —— 配对时那一条。
      //   一对一时代没歧义；改成多好友之后它变成一颗雷：
      //   **UI 上点谁都不影响它**（那个选中状态从来没传给工具），
      //   只要漏一次 `to`，消息就静默发到那条老配对去。
      //   2026-12-05 晚真发错过一次：小鱼问的技术问题发给了栖。
      //
      //   业界做法是 fail-closed。openclaw#110872 的原话：
      //   「多种同样合理的路由 → 结构化拒绝并说出原因，绝不猜。」
      //   反面教材是 scion#1229：文档承诺了一个没实现的默认，调用方全崩 ——
      //   隐式默认一旦没接上，比压根不写默认更糟。
      //
      //   所以现在的判据只有一条：**省略 `to` 只有在「省略」等于「确定」时才允许。**
      //   只有一个好友 → 发给他，并标 implicit 让调用方把这件事说出来；
      //   有多个 → 报错，把候选连同「最近说过话」一起列出来。
      const all = listPeers(cfg);
      if (all.length === 0) return { ok: false, error: '还没配对，也没有指定发给谁' };
      if (all.length === 1) {
        const only = all[0];
        const pe = peersByFp.get(only.fp) ?? peer;
        if (pe) return { ok: true, peer: pe, fp: only.fp, implicit: true };
      }
      // 多个好友：把最近有往来的排前面（刚跟你说完话的人，你要回的多半是他）
      // ★ 字段是 `lastReadAt`（friends.json 里就这一个时间戳），不是 lastAt ——
      //   第一版写错了，四个候选全显示「还没说过话」，那条错误信息本身在骗人。
      const fraw = guard.loadFriends();
      const lastAtOf = (fp) => {
        const t = fraw?.peers?.[fp]?.lastReadAt;
        const n = t ? Date.parse(t) : NaN;
        return Number.isFinite(n) ? n : 0;
      };
      const sorted = [...all].sort((a, b) => lastAtOf(b.fp) - lastAtOf(a.fp));
      const cands = sorted
        .map((p) => {
          const alias = fraw?.peers?.[p.fp]?.alias;
          const shown = alias || p.name || p.fp.slice(0, 12);
          const t = lastAtOf(p.fp);
          const ago = t
            ? `最近 ${Math.max(0, Math.round((Date.now() - t) / 60000))} 分钟前有往来`
            : '还没往来过';
          return `  · ${shown}（${p.fp}，${ago}）`;
        })
        .join('\n');
      return {
        ok: false,
        error: `有 ${all.length} 个好友，必须用 to 指定发给谁。不指定就不发 —— 宁可报错，也不猜。\n${cands}`,
      };
    }
    if (peersByFp.has(key)) return { ok: true, peer: peersByFp.get(key), fp: key };

    // 昵称：config.peers[].name（配对时对面报的名字）或 friends.json 的 alias（你自己起的备注名），
    // **任一命中即可**。
    // ★ 2026-11-29 修：以前只认 name、不认 alias —— 可界面上显示、主人嘴里说的都是备注名。
    //   两个字段一旦对不上（实测真的有反着填的），"发给小鱼"就发给了另一个人。
    const friendsRaw = guard.loadFriends();
    const byName = listPeers(cfg).filter((p) => {
      const alias = friendsRaw?.peers?.[p.fp]?.alias;
      return (p.name && p.name === key) || (alias && alias === key);
    });
    if (byName.length === 1) {
      const p = byName[0];
      const pe = peersByFp.get(p.fp);
      if (pe) return { ok: true, peer: pe, fp: p.fp };
    }
    if (byName.length > 1) {
      return { ok: false, error: `有 ${byName.length} 个人都叫「${key}」，用 fp 指定` };
    }

    // fp 前缀
    if (/^fp_/i.test(key)) {
      const hits = listPeers(cfg).filter((p) => p.fp.startsWith(key));
      if (hits.length === 1) {
        const pe = peersByFp.get(hits[0].fp);
        if (pe) return { ok: true, peer: pe, fp: hits[0].fp };
      }
      if (hits.length > 1) return { ok: false, error: `前缀「${key}」对上 ${hits.length} 个人，写长一点` };
    }

    const names = listPeers(cfg).map((p) => p.name || p.fp.slice(0, 12));
    return { ok: false, error: `不认识「${key}」。当前好友：${names.join('、') || '（一个都没有）'}` };
  }

  /**
   * 收到一只从公共池漂来的瓶子（2026-11-29：瓶子改成真广播）。
   *
   * ★ 这一层只判「能不能收」，不判「要不要看」——
   *   收下来一律进隔离区（guard），等主人点头才进鱼的眼睛。
   *   所以陌生人扔一百只，也吵不到鱼。
   * ★ 验签、排自己、排过期都在 `bottle.verifyBottlePacket` 里（纯函数，可单测）。
   */
  function onBottleIncoming(raw) {
    // ★ 2026-11-30（手册 §6.1）：总开关关着就什么都不做。
    //   ★ 连日志都不记 —— 关着的时候公共池一吵，日志能刷满两屏，
    //     主人打开日志只会看到一屏「漂流瓶没要」，以为功能坏了。
    if (!gate.enabled(cfg)) return;
    const dir = dataDir();
    // 只读匿名身份，**绝不在这里造** —— 没发过瓶子的人收到别人的瓶子，
    // 不该被顺手生成一把私钥（那会让「有没有发过」这件事失真）
    const mine = bottle.loadAnonIdentity(dir);
    const r = bottle.verifyBottlePacket(raw, mine?.signing?.public ?? null);
    if (!r.ok) {
      // 丢弃是常态：自己发的回声、别人发的垃圾、过期瓶子。
      // 只在日志留一行，不进 stats —— 公共池的噪音不该把「拒收」计数刷花。
      log(`漂流瓶没要：${r.reason}`);
      return;
    }
    const pkt = r.packet;

    // ★ 2026-12-01 用户实测：「循环广播的瓶子绕回来，又被当成本机发的收下了」
    //   公共池是广播，自己订阅自己发的东西必然绕回来。
    //   ★ 原来这里比的是 `mine.exchange.public` 和 `pkt.anon_pub`，但那是**两套身份**：
    //     · bottle-key.json（单数）= 一个固定的长期匿名身份 bp_*
    //     · bottle-keys.json（复数）= 每只瓶子一把一次性钥匙 bd_*，键就是 draft id
    //     真正发瓶子用的是后者，前者那对公钥永远对不上 —— 这道闸等于从来没装。
    //     （2026-12-01 实测：日志里「绕回来了」一行都没有，13:26:38 扔出去的瓶子
    //      13:26:39 就被自己捡走了。）
    //   ★ 现在改用「我发过的瓶子清单」判：bottle-sent.json 记着每只瓶子的 draft id，
    //     而报文里的 bottle_id 就是它（bottle.js 打包时 `bottle_id: String(d.id)`）。
    //     这个判据不依赖身份文件，也不受「每瓶一把新钥匙」影响。
    //   ★ 只拦 type === 'bottle'：
    //     · bottle_reply 的 bottle_id 指向「被我回的那只」，那是**别人回的**，绝不能拦
    //     · bottle_ack 是我发给别人的协议回路，本来就不会进这条路
    const mySentDrafts = new Set(
      bottle
        .loadSent(dir)
        .map((s) => String(s?.draft ?? ''))
        .filter(Boolean),
    );
    if (
      pkt.type === 'bottle' &&
      (mySentDrafts.has(String(pkt.bottle_id ?? '')) ||
        inflightBottleIds.has(String(pkt.bottle_id ?? '')))
    ) {
      log('漂流瓶没要：这是我自己发出去的那只，绕回来了');
      return;
    }

    // ★ 2026-11-29：回信回执（ACK）。
    //   A 收到了 B 的回信 → A 回一条「收到了」给 B → B 划掉待确认、不再重发。
    //   ★ 这条绝不能进隔离区、不能进会话 —— 它不是内容，是协议回路。
    //   ★ ack 自己不会再被 ack（只对 bottle_reply 发过，见下面）。
    if (pkt.type === 'bottle_ack' && pkt.sealed) {
      const anon = bottle.loadAnonIdentity(dir);
      const plain = anon
        ? bottleCrypto.openReplyText(anon, pkt.anon_pub, pkt.sealed, pkt.bottle_id)
        : null;
      if (plain?.ack) {
        bottleAck.markAcked(dir, pkt.bottle_id);
        log(`漂流瓶回信确认送到了（bottle ${String(pkt.bottle_id).slice(0, 10)}…）`);
      }
      return;
    }

    // ★ 2026-11-29：瓶子会「怕没人收到就多发几遍」，所以必须按 bottle_id 去重。
    //   不去重的话，同一只瓶子重发 3 次，收的人隔离区里就冒出三条一模一样的。
    //   ★ 只对瓶子去重 —— 回信有自己那条「一只瓶子只收一条」的闸门（alreadyGotReply），
    //     两件事别混在一起。
    if (pkt.type === 'bottle' && pkt.bottle_id) {
      if (bottleDedup.isBottleSeen(dir, pkt.bottle_id)) {
        log('漂流瓶没要：这只已经收过了（多半是重发的那一遍）');
        return;
      }
    }

    // ★ 2026-11-29：回信是加密的（ver 2）。用我**这只瓶子**的私钥解。
    //   解不开 = 不是给我的，或密文在半路被动过 —— 丢掉，别当一句垃圾话摆给人看。
    //   ★ 这一步必须放在验签**之后**：先确认报文没被改，才拿它去解密。
    if (pkt.type === 'bottle_reply' && pkt.sealed) {
      const myKeys = bottleCrypto.bottleKeyOf(dir, pkt.bottle_id);
      const plain = myKeys
        ? bottleCrypto.openReplyText(myKeys, pkt.anon_pub, pkt.sealed, pkt.bottle_id)
        : null;
      if (!plain) {
        log('漂流瓶没要：回信解不开（不是我的瓶子，或密文被动过）');
        return;
      }
      // 解出来的正文放回 pkt —— 下游照原来的路子读 text，不用改一行。
      pkt.text = String(plain.text || '');

      // ★ 2026-11-29：解开了就回一条 ACK —— 让发信的人知道送到了、不用再重发。
      //   用「我这只瓶子的私钥」加密给「回信人」：只有他能解。
      try {
        const myKeys = bottleCrypto.bottleKeyOf(dir, pkt.bottle_id);
        const peerPub = String(pkt.anon_pub || '');
        if (myKeys && peerPub) {
          const sealedAck = bottleCrypto.sealReplyText(
            myKeys.exchange.private,
            peerPub,
            { ack: 1, bottleId: pkt.bottle_id, at: new Date().toISOString() },
            pkt.bottle_id
          );
          if (sealedAck) {
            const ackPayload = {
              type: 'bottle_ack',
              ver: 1,
              bottle_id: pkt.bottle_id,
              sealed: sealedAck,
              anon_pub: myKeys.exchange.public,
              anon_sign_pub: myKeys.signing.public,
              sent_at: new Date().toISOString(),
            };
            ackPayload.signature = signPayload(JSON.stringify(ackPayload), myKeys.signing.private);
            if (transport && transport.connected) {
              transport.publish(P.BOTTLE_POOL_TOPIC, JSON.stringify(ackPayload)).catch((err) => {
                log(`漂流瓶回执发不出去：${err?.message ?? err}`);
              });
            }
          }
        }
      } catch (e) { swallow('index.js:2415', e); /* 回执发不出去不影响收瓶子本身 */ }
    }

    if (bottle.isAnonBlocked(dir, pkt.anon_sign_pub)) {
      log('漂流瓶没要：这把匿名钥匙被主人拉黑过');
      return;
    }

    // ★ 2026-11-30（手册 §4.4 + §5.4）：正文哈希去重。
    //   上面按 bottle_id 去重挡的是「同一只瓶子发了几遍」；
    //   这里挡的是「换个 bottle_id 重发同样的字」—— 攻击者改 id 就能绕过前者，
    //   但 PoW 的 base 里含 bottle_id，所以他得重算一遍，这就是哈希去重的作用：
    //   让他多花那笔算力。
    //   键是 anon_pub + 正文（§5.4）：同一个人发两遍同样的字 → 丢；
    //   两个人各发一遍 → 都留（那是撞梗，不是刷屏）。
    {
      const dh = gate.checkInboundHash(dir, pkt, cfg);
      if (dh.duplicate) {
        log('漂流瓶没要：同样的正文已经收过了（换了 bottle_id 也没用）');
        return;
      }
    }

    const qid = `bottle_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      guard.quarantineMessage({
        id: qid,
        type: 'bottle',
        // 匿名签名公钥前缀 —— 不是 fp，漂流瓶本来就不带正式身份
        from: String(pkt.anon_sign_pub || '').slice(0, 24),
        // ★ 整份报文存进 text：resolveBottleBody 就是从隔离记录的 text 里
        //   再解开一层取正文的，存别的一律读不出来
        text: JSON.stringify(pkt),
        seq: 0,
      });
      log('捡到一只漂流瓶（等主人过目）');
      // ★ 收下了才记「收过」—— 只对瓶子记，回信自己有「一只瓶子只收一条」的闸门。
      //   记早了（比如入隔离区失败也记）会导致真正该看的那次被当成重复丢掉。
      if (pkt.type === 'bottle' && pkt.bottle_id) {
        bottleDedup.markBottleSeen(dir, pkt.bottle_id, { from: String(pkt.anon_sign_pub || '').slice(0, 24) });
        // ★ 2026-12-01 用户：「收到的瓶子肯定是要有历史记录的。」
        //   ★ 位置很关键：放在 quarantineMessage 和 markBottleSeen **都成功之后** ——
        //     记早了会留下「实际没收下、账本里却有」的假记录，跟去重那个坑是同一个形状。
        //   ★ 失败只记日志，不影响收瓶子本身。
        try {
          bottleHistory.recordBottle(dir, {
            bottleId: pkt.bottle_id,
            text: String(pkt.text || ''),
            nick: String(pkt.qq_nick || ''),
            peerFp: String(pkt.anon_sign_pub || ''),
          });
        } catch (e) {
          log(`漂流瓶历史没记上：${e?.message ?? e}`);
        }
      }
    } catch (e) {
      log(`漂流瓶收不下：${e?.message ?? e}`);
    }
  }

  /** 起传输（配对后才有 topic）。 */
  function startTransport() {    if (process.env.FISHPAL_TEST === '1') {
      log('测试模式（FISHPAL_TEST=1）：跳过传输层');
      return;
    }
    // ★ 2026-11-29（用户：「做成广播呀」）：漂流瓶走公共池，**不需要配对**。
    //   所以这里不再因为「没配对 / 一个好友都没有」就整个不启动 ——
    //   只订公共池也是有用的：没配对的机器也能捡到别人的瓶子。
    //   好友那条线有就一起订，没有就只订公共池。
    const allPeers = listPeers(cfg);
    if (!allPeers.length) {
      log('还没配对好友 —— 只订漂流瓶公共池');
    }

    // ① 只算 topic，**不建 peer** —— channel 是纯哈希，不需要 X25519
    //    ★ 2026-11-28 优化：之前这里建一遍 peer 只为拿 topic、建完就扔，
    //      建 20 个 peer 要 4.6ms（实测），白花一倍。改成一个哈希调用就能算出来。
    const byFp = new Map();
    // ★ 公共池永远在列表里 —— 漂流瓶的收件箱，跟「认不认识谁」无关。
    //   注意它**不进** topicToFp：那不是某个好友，是一个公共 topic。
    const topicList = [P.BOTTLE_POOL_TOPIC];
    const topicToFp = new Map();
    for (const p of allPeers) {
      try {
        const t = topicOf(channelOf(identity.id, p.fp));
        if (!topicToFp.has(t)) {
          topicList.push(t);
          topicToFp.set(t, p.fp);
        }
      } catch (err) {
        log(`跳过 ${p.fp.slice(0, 10)}…：${err?.message ?? err}`);
      }
    }
    if (!topicList.length) {
      log('没有可订阅的通道，传输层不启动');
      return;
    }
    peersByTopic = topicToFp; // topic → fp（收消息时按它认人）

    presence = createPresence();

    // ★ 2026-12-09 夜（用户点名要修）：**在线状态不再把 fp 明文广播出去。**
    //
    //   原来：topic = `fishpal/presence/<myFp>`，payload = {fp: myFp}，retain:true。
    //   公共 broker 上任何人订阅 `fishpal/presence/+` 就一次拿到**全部在线用户的 fp
    //   名单**，还能盯着谁什么时候上线。fp 是身份 ID（也是顶号的输入），这不能忍。
    //
    //   现在：**每个好友一条只有双方算得出的 topic，payload 再密封一层。**
    //     · topic 后缀 = HMAC-SHA256(ECDH 共享密钥, 'fishpal-presence-topic-v1') 前 24 hex
    //     · payload   = seal({online,ts}, 从同一把共享密钥派生的 key)
    //   陌生人拿不到共享密钥 → 算不出 topic → 收不到；topic 万一被猜到也解不开。
    //   代价：N 个好友 = N 条 topic + N 次发布。N 是朋友数，很小。
    const sealedTopics = [];
    try {
      for (const pr of listPeers(cfg)) {
        try {
          const shared = deriveSharedKey(identity.exchange.privateKey, pr.exchangePub);
          // ★ 两条 topic，方向分开（上一版写成一条 → 自己发的被自己收成「好友在线」）
          sealedTopics.push({
            fp: pr.fp,
            // 我发布：这个 topic 属于**我**，好友订阅它
            topicOut: sealedPresenceTopic(shared, identity.id),
            // 我订阅：这个 topic 属于**他**，好友发布它
            topicIn: sealedPresenceTopic(shared, pr.fp),
            key: presenceSealKey(shared),
          });
        } catch (e) {
          log(`[presence] 算不出跟 ${String(pr.fp).slice(0, 10)}… 的共享密钥，跳过它的在线状态`);
        }
      }
      if (sealedTopics.length) {
        log(`[presence] 已为 ${sealedTopics.length} 位好友准备密封在线状态（topic 不含 fp，收发分开）`);
      }
    } catch (e) {
      log(`[presence] 准备密封在线状态失败：${e?.message ?? e}`);
    }

    transport = createTransport({
      broker: cfg.broker,
      topics: topicList,
      log,
      // ★ 不再传「自己的 fp 让别人来订」—— sealedTopics 才是现在的播报面
      presence: {
        fp: identity.id,
        sealedTopics,
        // ★ 0.10.5 及更早的好友看不到我们的在线状态（他们订的是明文 topic）。
        //   这个开关让他们能看见，代价是我的 fp 明文回到公共 broker 上 ——
      //   所以默认关，**只有显式 === true 才开**。见 transport.js 的 legacyCompat。
        legacyCompat: cfg?.presence?.legacyCompat === true,
      },
      // ★ 2026-12-09（外部评审 #1）：clientId 落在这个文件里 —— 随机生成、只此一份。
      //   以前它从 fp 派生，知道 fp 就能顶号（MQTT 同 ClientId 踢旧连接 + clean:false 继承会话）。
      clientIdFile: path.join(dataDir(), 'client-id.txt'),
      onPresence(raw, topic, sealed) {
        // ★ 2026-12-09 夜（第二轮外部评审 #2）：白名单**必须先进去、再记状态**。
        //   上一版是「先 ingest（内部第一件事就是 note() 写 seen），再在外面判白名单」——
        //   结果陌生 fp 照样进状态表，白名单唯一管用的地方是那行日志。
        //   实测：灌 500 个陌生 fp → snapshot() 501 条。现在 allow 作为参数传进 ingest，
        //   不在名单里直接返回 null，一个字节都不记。
        //
        //   presence 报文没有任何签名。订阅的是通配符 fishpal/presence/+，
        //   公共 broker 上匿名谁都能往 fishpal/presence/<fp> 发布，还能带 retain。
        //   后果三条：
        //     · 伪造在线 —— 别人发 online:true，你界面亮绿点，实际对方早关了；
        //     · **永久伪造离线** —— 往你的 topic 发 retain:true, online:false，
        //       那条会一直留在 broker 上，每个新订阅者都收到，而 note() 比的是
        //       「收到时刻」，假报文永远算新 → 你的好友一直看你离线；
        //     · 枚举全体 fp —— 而 fp 正好是顶号的钥匙（见 transport 的 clientId 注释）。
        //   ⚠️ 这里只做**入站**收窄：把「任何人能改你的状态表」变成「只有你认识的人能」。
        //   它**没有**解决 fp 枚举 —— 自己那条在线播报仍然是
        //   fishpal/presence/<myFp> {qos:1, retain:true, payload:{fp: myFp}}，
        //   陌生人订阅 presence/+ 照样一次拿到所有在线用户的 fp 名单（且 retained 留着）。
        //   那一层要改协议（hashed topic 或去掉 payload 里的 fp），没做，见 CHANGELOG。
        const known = new Set(listPeers(cfg).map((x) => x.fp));
        if (identity?.id) known.add(identity.id);

        // ★ 2026-12-09 夜：**密封报文那条路**（新格式，topic 不含 fp）。
        //   transport 已经解好了（它手里有这个 topic 对应的密钥），这里只记状态。
        //   注意：sealed.fp 来自我们自己的 topic 表，**不是**报文里自称的 —— 报文里
        //   压根没有 fp 字段，所以伪造「我是谁」这条攻击面直接消失了。
        if (sealed && sealed.fp) {
          if (!known.has(sealed.fp)) {
            log('[presence] 丢弃陌生来源（密封报文，但不在好友名单里）');
            return;
          }
          // 复用 ingest —— 但**fp 来自我们自己的 topic 表**，跟报文内容无关：
          // 报文里压根没有 fp 字段，所以「自称是谁」这条攻击面直接消失了。
          const p2 = presence.ingest(
            JSON.stringify({ fp: sealed.fp, online: sealed.packet.online, ts: sealed.packet.ts }),
            { allow: known }
          );
          if (p2) log(`[presence] ${String(sealed.fp).slice(0, 10)}… ${p2.online ? '在线' : '离线'}（密封）`);
          return;
        }

        const p = presence.ingest(raw, { allow: known });
        if (!p) {
          // 区分「不是 presence 报文」和「陌生来源」—— 前者不该刷日志
          if (presence.parsePacket?.(raw)) {
            log('[presence] 丢弃陌生来源（不是已配对好友）');
          }
          return;
        }
        log(`[presence] ${String(p.fp).slice(0, 10)}… ${p.online ? '在线' : '离线'}`);
      },
      onMessage(raw, topic) {
        // ★ 公共池的瓶子先分流 —— 它不属于任何好友，下面按 fp 找 peer 那套对它不适用，
        //   不拦在这里就会被「收到还没建好对端的 topic」直接丢掉。
        if (topic === P.BOTTLE_POOL_TOPIC) {
          onBottleIncoming(raw);
          return;
        }
        // ★ 靠 topic 认出是谁发来的 —— 每个人一条 channel，topic 唯一
        const fp = topicToFp.get(topic);
        // ★ 2026-11-28 修：这里原来查的是本函数里的局部 `byFp` ——
        //   那个表是为了省性能「只算 topic 不建 peer」故意留空的（见上面 ①），
        //   于是每条进来的消息都取不到 peer，被当成「还没建好对端」直接丢掉。
        //   实测症状：diag 11 项全绿、broker 也通（自己发自己收得到），
        //   但「收到 0 条」永远不动 —— 对方发了多少条都进了这个坑。
        //   正确的表是模块级的 `peersByFp`（startPeer 里建完 peer 后填的），
        //   它在 transport.start() 之前就已经赋值，所以这里读到的永远是最新的。
        const pe = fp ? peersByFp.get(fp) : null;
        if (!pe) {
          log(`收到还没建好对端的 topic：${String(topic).slice(0, 16)}…`);
          return;
        }
        const r = pe.receive(raw);
        if (!r.ok) {
          // ★ 自己发出的回声（MQTT 会把自己 publish 的推回来）：
          //   静默丢掉，不计拒收、不写 lastProblem —— 否则每发一条就自己拒收自己一条。
          if (r.silent) return;
          localStats.rejected += 1;
          localStats.byCode[r.code] = (localStats.byCode[r.code] ?? 0) + 1;
          lastProblem = `${r.code}: ${r.detail}`;
          log(`拒收 — ${r.code}: ${r.detail}`);
          return;
        }
        // ack 只代表"对面收到了"，不进模型 —— 否则我会把 ack 当成对方说的话
        if (r.ack) {
          log('收到 ack（对面确认了一条）');
          return;
        }
        localStats.received += 1;
        received += 1;

        // ── 控制报文：解绑 / 撤回（不进会话，也不走保护模式）──────────────
        // ★ 这两个必须在保护模式**之前**处理。
        //   解绑和撤回是协议行为，不是"对方在跟我说话"——拿去问主人要不要读，
        //   等于让陌生人能靠发解绑报文往他眼前塞一条待审消息。
        //   而且这两个到这里时 peer.receive 已经验过签了，来源可信。
        if (r.message.type === 'unpair') {
          const u = unpair.handleInboundUnpair(r.message);
          if (u.ok) {
            audit.audit({ action: 'unpair', peer: u.peerFp, categories: ['inbound'], meta: u.auditMaterial });
            log(`对方解绑了（${u.peerFp}）：信任已重置 stranger，历史保留`);
          } else {
            lastProblem = `解绑处理失败：${u.error}`;
            log(`⚠️ 对方发了解绑但处理失败：${u.error}`);
          }
          return;
        }

        if (r.message.type === 'recall') {
          // 两种可能：① 对方请求撤回一条消息 ② 对方回我们撤回的结果
          // ★ 靠 text 判断，不靠 canRecall —— 回执指向的是我们发出去的那条，
          //   canRecall 在"还没撤"时也会返回 ok，那判断不可靠。
          const txt = String(r.message.text || '').trim();
          const isReceipt = Object.values(recall.RECALL_RESULT).includes(txt);

          if (isReceipt) {
            const rr = recall.applyRecallReceipt(r.message);
            audit.audit({ action: 'recall', peer: r.message.from, categories: [`receipt:${rr.result ?? 'unknown'}`] });
            log(`撤回回执：${rr.result ?? '没认出来'}`);
            return;
          }

          const rr = recall.applyInboundRecall(r.message);
          audit.audit({ action: 'recall', peer: r.message.from, categories: [`inbound:${rr.result}`] });
          log(`对方请求撤回一条：${rr.result}`);

          // 回执不唤醒会话，直接发。发不出去只记日志，不能让 onMessage 抛
          // ★ 用 pe（这条消息的来处），不是全局的 peer —— 多人时回错人就尴尬了
          if (pe) {
            pe.send({ type: 'recall', text: rr.result, replyTo: r.message.id }).catch((err) => {
              log(`撤回回执没发出去：${err?.message ?? err}`);
            });
          }
          return;
        }

        // ── 在线状态探测（用户 2026-11-30 晚的方案）────────────────────────
        // ★ 两件事都必须在这里 return 掉，绝不能落到保护模式 / followup：
        //   ping 是「你还在吗」，pong 是「我在」—— 它们不是聊天内容，
        //   漏下去鱼就会读到一句「你还在吗」然后开始回答，那就打扰人了。
        if (r.message.type === 'ping') {
          const fromFp = String(r.message.from || '').trim();
          // ★ 只回**已配对**的对端。陌生人也发 ping 就回，等于替他确认「这台机器开着」。
          const pe = fromFp ? peersByFp.get(fromFp) : null;
          if (pe) {
            const nonce = String(r.message.text || '').slice(0, 64);
            Promise.resolve(pe.send({ type: 'pong', text: nonce })).catch((e) => {
              log(`⚠️ 回 pong 失败（不影响收发）：${e?.message ?? e}`);
            });
          }
          return;
        }
        if (r.message.type === 'pong') {
          const fromFp = String(r.message.from || '').trim();
          // 收到 pong = 对方活着，而且从此知道它认这套探测（见 presence.markPong）
          if (fromFp && presence) presence.markPong(fromFp);
          return;
        }

        // ── 串门留叶子（纯视觉痕迹，2026-11-29）──────────────────────────
        // ★ 三不硬要求：不弹窗、不推通知、不加红点。
        //   所以它在这里**必须 return**，绝不能往下走到保护模式 / followup ——
        //   一旦漏下去，对方就会被叫醒，这条就变成了「通知」，整件事就错了。
        //   它在 CONTROL_TYPES 里（primitiveFor 返回 null），但那条路是
        //   「什么都不做」，而我要**记一笔**，所以在这里单独拦。
        //
        //   这里不记 audit：来访不是安全事件，记进审计反而把真事件冲淡了。
        if (r.message.type === 'visit') {
          const fromFp = String(r.message.from || '').trim();
          if (fromFp) {
            // 对方广播时会把名字塞在 text 里（本机对好友的备注名优先在 UI 层叠，
            // 这里只存对方自报的名字，空串也没关系）
            const nm = String(r.message.text || '').trim().slice(0, 40);
            try {
              visit.recordVisit({ from: fromFp, name: nm, at: Date.now() });
            } catch (e) {
              // 存储失败不影响收发 —— 叶子不出现而已，别让它把连接搞挂
              log(`⚠️ 记来访没写成（不影响收发）：${e?.message ?? e}`);
            }
          }
          return;
        }

        // ── 保护模式 / 交互档位 / 拉黑（规格 6.3 / 6.4 / 6.5）──────────────
        // 顺序不能换：保护模式 > 档位。陌生人的消息在这里就被挡住，
        // 到不了 inject() —— 鱼在主人同意阅读前读不到任何陌生人内容。

        // ★ 漂流瓶：过期丢弃 + 昵称记忆（手册 6.7 的风控剩余项）
        //   ① 报文里带 expire_at；过了就当漂走了 —— 不进隔离区、不占地方。
        //      老报文没有 expire_at：按「不知道过期时间」照常进审（不能反过来把老瓶子全丢）。
        //   ② 带昵称就记下来：下次同一把钥匙不带名字时，界面上还能提示「上次自称 X」。
        if (r.message.type === 'bottle' || r.message.type === 'bottle_reply') {
          // ★ 收的开关（2026-11-29）。关掉就**在最前面丢弃**，别进隔离区 ——
          //   进了隔离区就等于「收到了」，只是界面不显示，那是假关。
          //   放在解析前判，连 JSON 都不用看，省得坏报文也走一遍。
          const recvOn = cfg?.bottle?.receive !== false;
          if (!recvOn) {
            audit.audit({ action: 'bottle_dropped_off', peer: r.message.from, categories: [] });
            log(`漂流瓶被丢弃（收的开关关着）：${r.message.type}`);
            return;
          }
          let pkt = null;
          try {
            pkt = JSON.parse(r.message.text || '{}');
          } catch {
            pkt = null;
          }
          const expMs = pkt && pkt.expire_at ? Date.parse(pkt.expire_at) : NaN;
          if (Number.isFinite(expMs) && Date.now() > expMs) {
            audit.audit({ action: 'bottle_expired', peer: r.message.from, categories: [] });
            log(`漂流瓶已过期，丢弃（过期时间 ${new Date(expMs).toISOString()}）`);
            return;
          }
          if (pkt && pkt.anon_sign_pub && pkt.qq_nick) {
            try {
              bottle.rememberNick(dataDir(), pkt.anon_sign_pub, pkt.qq_nick);
            } catch (e) { swallow('index.js:2693', e); /* 记不下来不影响收瓶子 */ }
          }
          // ★ 入站限流（按匿名身份，不按设备）：同一把钥匙 1 小时内最多进 3 条。
          //   窗口故意宽 —— 正常人一只瓶子一个来回远不会到；骚扰者是「一口气十几条」。
          const rl = tooManyFromAnon(pkt && pkt.anon_sign_pub);
          if (rl.limited) {
            audit.audit({
              action: 'bottle_inbound_limited',
              peer: r.message.from,
              categories: [String(pkt.anon_sign_pub).slice(0, 16)],
            });
            log(`漂流瓶入站限流：同一匿名身份 1 小时内已来 ${rl.count} 条，丢弃`);
            return;
          }
          // ★ 2026-12-16：一只瓶子可能被多个人捡到 —— 不同匿名身份各回一条都收下，
          //   只有同一把钥匙对同一只瓶子的重复（对方重发）才丢。
          //   另有每瓶总上限防刷。
          if (r.message.type === 'bottle_reply' && pkt && pkt.bottle_id) {
            if (alreadyGotReply(pkt.bottle_id, pkt.anon_sign_pub)) {
              audit.audit({
                action: 'bottle_reply_duplicate',
                peer: r.message.from,
                categories: [String(pkt.bottle_id)],
              });
              log('漂流瓶回信重复（同一匿名身份对同一只瓶子的第二条），丢弃');
              return;
            }
            const MAX_REPLIES_PER_BOTTLE = 20;
            if (replyCountForBottle(pkt.bottle_id) >= MAX_REPLIES_PER_BOTTLE) {
              audit.audit({
                action: 'bottle_reply_over_limit',
                peer: r.message.from,
                categories: [String(pkt.bottle_id)],
              });
              log(`漂流瓶回信超过每瓶上限（${MAX_REPLIES_PER_BOTTLE} 条），丢弃`);
              return;
            }
          }
        }

        const decision = guard.checkInbound({
          cfg,
          friends: guard.loadFriends(),
          // ★ 2026-11-29 修：这里以前传 cfg.peerFp（主好友那一个）。
          //   多好友时，第二位好友的消息会拿主好友的信任级别去判 ——
          //   主好友 trusted + 全局 advise 时，陌生人发来的 question 会被当成可信直接放行
          //   （保护模式被绕过）；反过来可信好友会被误判成陌生人、该进的会话被塞进隔离区。
          //   peer.js:244 的注释已经写明「必须用这个 peer 自己的 fp」，
          //   上游 receive 也校验了 m.from === fp、message.from 是**验签通过后**的发送者，
          //   所以这里用 r.message.from 就是「这条消息自己的主人」。
          peerFp: r.message.from,
          type: r.message.type,
          isSelfInvitedAnswer: isSelfInvitedAnswer(r.message),
        });

        if (decision.action === 'quarantine') {
          try {
            guard.quarantineMessage(r.message);
            log(
              `隔离待审 — ${r.message.type} ${String(r.message.id).slice(0, 8)}` +
                `（${decision.why}）。同意阅读：fishpal_review action=release id=<消息id>`,
            );
          } catch (err) {
            lastProblem = `隔离落盘失败：${err?.message ?? err}`;
            log(`⚠️ 隔离落盘失败，这条没存下来：${err?.message ?? err}`);
          }
          return;
        }

        if (decision.action === 'reject') {
          localStats.rejected += 1;
          localStats.byCode[decision.code] = (localStats.byCode[decision.code] ?? 0) + 1;
          lastProblem = `${decision.code}: ${decision.why}`;
          log(`拦下 — ${decision.code}: ${decision.why}`);
          return;
        }

        const ok = deliver(r.message, r.suspicious);

        // ── 自适配观测（规格 9.1）：只记类型和时间，不记正文 ────────────
        try {
          stats.recordInbound(r.message.from, r.message.type, Date.now());
          // 规格 11.4：记 thread 活跃度 —— 活跃的保原文，不活跃的压摘要。
          const tid = r.message.thread_id ?? r.message.threadId;
          if (tid) context.touch(tid);
        } catch (e) { swallow('index.js:2770', e); /* 统计失败不影响收发 */ }

        // ── 记忆适配层（规格 8.3 第①级）─────────────────────────────────
        // 放在 inject 之后而不是之前：这条已经确定要进会话了，才算"聊过"。
        // 不 await —— 写记忆慢不该拖慢投递；adapter 自己带超时和异常隔离，
        // 出错只会把记忆模块标记成 broken，收发完全不受影响。
        // ★ 2026-11-30 修：这里以前写的是裸 `remember(...)` —— 这个文件里根本没有
        //   这个函数（只有 adapter.remember），于是每条入站消息投递完都抛
        //   ReferenceError，被 receive 的异步链吞掉。适配器接上了也一条写不进去。
        adapter.remember({
          peer_fp: r.message.from,
          kind: r.message.type,
          direction: 'in',
          text: String(r.message.text ?? ''),
          timestamp: new Date(r.message.ts ?? Date.now()).toISOString(),
          importance: r.message.type === 'question' || r.message.type === 'answer' ? 0.7 : 0.4,
          tags: ['a2a', `peer_${r.message.from}`, r.suspicious ? 'suspicious' : ''],
        }).catch(() => {
          /* adapter 内部已经兜过，这里只是保险 */
        });

        // ★ 2026-12-04 修（用户：「有些是打招呼的消息…还以为是去问工作区的」+
        //   「投递失败到底丢没丢」）：以前这里只有「已投递 / 投递失败」两个词，
        //   但 ok=false 其实有两种：① 真的失败了 ② **消息已经攒进队列、只是房间没就绪**。
        //   ②这种一条都没丢，日志却写「投递失败」—— 看日志的人会以为消息没了。
        //   现在分开写，并且把原因带出来（lastProblem 是 inject 刚设的）。
        const queued = !ok && /攒着|排队|待投/.test(String(lastProblem ?? ''));
        const okText = ok
          ? '，已投递'
          : queued
            ? `，已排队等投（${pendingInjects.length}/${PENDING_INJECT_MAX}）`
            : `，投递失败（${lastProblem ?? '未知原因'}）`;

        // ★ H5：记进「最近投递」，状态页和诊断工具直接看这一份。
        //   三种结果分开记 —— 「已排队」和「投递失败」不能混成一个 ok=false。
        recordDelivery({
          type: r.message.type,
          from: r.message.from,
          id: r.message.id,
          outcome: ok ? 'delivered' : queued ? 'queued' : 'failed',
          reason: ok || queued ? '' : String(lastProblem ?? '未知原因'),
          suspicious: r.suspicious === true,
        });

        log(`收到 ${r.message.type} #${received}${r.suspicious ? '（可疑，已标记）' : ''}${okText}`);
      },
    });
    // ② transport 有了，给每个人建对端把 publish 接上
    //    （publish 用闭包里的 transport，所以必须换一个新的 peer 实例）
    for (const p of allPeers) {
      try {
        const pe = createPeer({
          cfg, identity, transport,
          peerFp: p.fp, peerSigningPub: p.signingPub, peerExchangePub: p.exchangePub, log,
        });
        byFp.set(p.fp, pe);
      } catch (err) {
        log(`接 transport 失败 ${p.fp.slice(0, 10)}…：${err?.message ?? err}`);
      }
    }
    peersByFp = byFp;

    // ③ 主 peer = cfg.peerFp 那个（界面上「当前会话」和大部分老代码都靠它）
    peer = byFp.get(cfg.peerFp) || [...byFp.values()][0] || null;

    transport.start();
    log(`已订阅 ${topicList.length} 个 topic（${byFp.size} 位好友）`);
  }

  // ★ 走 ctx.effect 托管：MQTT 连接必须在卸载时停掉。
  //   transport.stop() 会 clearTimeout 重连定时器 + client.end(true)。
  //   配对用的临时连接 pairTransport 也要一起收 —— 它同样是外连。
  ctx.effect(() => {
    startTransport();
    return () => {
      try { transport?.stop?.(); } catch (e) { swallow('index.js:2846', e); /* ignore */ }
      transport = null;
      try { pairTransport?.stop?.(); } catch (e) { swallow('index.js:2848', e); /* ignore */ }
      pairTransport = null;
    };
  }, 'fishpal.transport');

  // 可靠消息重发：每 15 秒扫一次 outbox，到期的重发、超次的放弃
  // ★ 走 ctx.effect 托管：插件被禁用或热重载时，这个定时器必须停掉，
  //   否则旧插件留下的计时器还在跑，新的又起一个，越重载越漏。
  ctx.effect(() => {
    // ★ 2026-12-04：改用 safeInterval。peer?.retryOutbox?.() 如果同步抛，
    //   以前会直接冒到事件循环顶层（async IIFE 自带 catch，但这一行不在里面）。
    return safeInterval(() => {
      // ★ 2026-12-08（多好友修复）：**遍历所有好友**，不是只扫主好友。
      //   以前这里只有 `peer?.retryOutbox?.()` —— 别的 peer 的 outbox 从此再没人扫：
      //   它们发出去没回应的消息不会重发、也不会被判定超时，就永久停在那儿。
      //   对方看到的是「消息丢了」，这边看到的是「发出去了」。
      const outboxPeers = peersByFp && peersByFp.size ? [...peersByFp.values()] : peer ? [peer] : [];
      for (const p of outboxPeers) {
        try {
          p?.retryOutbox?.()?.catch?.((err) => {
            log(`outbox 扫描失败：${err?.message ?? err}`);
          });
        } catch (e) {
          log(`outbox 扫描启动失败：${e?.message ?? e}`);
        }
      }

      // ★ 2026-11-29（用户：「隔一段时间再发一次，看有没有收到，有点试探的感觉就行」）：
      //   漂流瓶回信没收到 ACK 就按档位补发 —— 60 分钟 → 120 分钟，最多 3 次尝试。
      //   不是高频重试：公共池多一遍，所有鱼都多收一份。
      void (async () => {
        try {
          const d = dataDir();
          bottleAck.purgePending(d);
          // ★ 结案历史也要清：一周外的没人再关心，不清会一直长。
          bottleAck.purgeHistory(d);
          const due = bottleAck.listDue(d);
          if (!due.length) return;
          if (!transport || !transport.connected) return;
          for (const bottleId of due) {
            const built = await bottle.buildReplyPacket(d, bottleId);
            if (!built.ok) {
              // 草稿没了（被删 / 被拒）—— 别再挂着，直接划掉
              bottleAck.markAcked(d, bottleId);
              continue;
            }
            try {
              await transport.publish(P.BOTTLE_POOL_TOPIC, JSON.stringify(built.packet));
              const r = bottleAck.bumpAttempt(d, bottleId);
              if (r.state === 'given_up') {
                log(`漂流瓶回信试了 ${r.attempts} 次都没回执，先不再发了（bottle ${String(bottleId).slice(0, 10)}…）`);
              } else {
                log(`漂流瓶回信没等到回执，又试了一次（第 ${r.attempts} 次，bottle ${String(bottleId).slice(0, 10)}…）`);
              }
            } catch (e) {
              log(`漂流瓶回信补发失败：${e?.message ?? e}`);
            }
          }
        } catch (e) {
          log(`漂流瓶回信重试扫描出错：${e?.message ?? e}`);
        }
      })();
    }, 15_000, 'outbox-retry');
  }, 'fishpal.outbox-retry');

  // ★ 漂流瓶循环广播的扫描器（2026-12-01 用户：「我估计重起了也会断」）。
  //   排期写在 lib/bottle-loop.js 的 bottle-loop.json 里，这里只负责：
  //   每分钟看一眼有没有到点的，有就发，发完从排期里划掉。
  //   ★ 启动时**立即扫一次**（跟日报的「启动补漏」同一个理由）：
  //     等 60 秒才扫的话，重启后第一分钟里的排期会多等一轮。
  //   ★ 靠文件判断，不靠内存 —— 重启后自己就接上了，这是这次改动全部的意义。
  ctx.effect(() => {
    const scan = async () => {
      try {
        const d = dataDir();
        bottleLoop.purgeExpired(d);
        const due = bottleLoop.due(d);
        if (!due.length) return;
        if (!transport || !transport.connected) return;
        for (const item of due) {
          try {
            await transport.publish(P.BOTTLE_POOL_TOPIC, item.raw);
            const left = bottleLoop.consume(d, item.bottleId, item.at);
            log(
              `漂流瓶循环又发了一遍（bottle ${String(item.bottleId).slice(0, 10)}…，还剩 ${left.left} 跳）` +
                (item.overdue ? '（重启期间错过，现在补发）' : ''),
            );
          } catch (e) {
            log(`漂流瓶循环发不出去：${e?.message ?? e}`);
          }
        }
      } catch (e) {
        log(`漂流瓶循环扫描出错：${e?.message ?? e}`);
      }
    };
    // 启动补漏：先把错过的排期发掉
    void scan();
    // ★ 2026-12-04：改用 safeInterval —— scan 是 async，以前 `void scan()`
    //   把 reject 吞成了 unhandled rejection，一个扫描出错就能带走整个 DSH。
    //   safeInterval 内部已经 unref，也自带清理函数，不用再手写 clearInterval。
    // ★ 2026-12-09（外部评审 #9）：第三参是 opts 对象，写成字符串等于 opts.name 恒 'interval'、
    //   opts.log 是 undefined —— report() 里 `if (log && ...)` 就永远不打印。
    //   这个扫描每 60 秒跑一次，出任何异常都会**完全静默**丢掉。
    return safeInterval(scan, 60_000, { name: 'bottle-loop-scan', log });
  }, 'fishpal.bottle-loop');

  // ★ 在线状态：惰性探测（用户 2026-11-30 晚定的方案）。
  //   平时一条都不发 —— 用户原话「不要这么频繁」。每 30 秒看一眼有没有「该探的」，
  //   没有就什么也不做（due() 会直接告诉你 false）。
  ctx.effect(() => {
    // ★ 2026-12-04：改用 safeInterval —— 这里面的 presence.tick / pe.send 都可能抛，
    //   以前没有任何保护，一次抛出去就是 uncaught exception。
    return safeInterval(() => {
      if (!presence || !transport?.connected) return;
      const at = Date.now();
      // ① 先结算发出去的探测：超时没回执的，按「认不认 ping」分两种结论
      for (const s of presence.tick(at)) {
        if (s.supported) log(`[presence] ${String(s.fp).slice(0, 10)}… 探测没回 → 判离线`);
        else log(`[presence] ${String(s.fp).slice(0, 10)}… 探测没回，但它从没回过 pong（可能旧版本）→ 只降「不确定」`);
      }
      // ② 再挑该探的
      for (const [fp, pe] of peersByFp) {
        if (!presence.due(fp, at).due) continue;
        const nonce = `${at}_${Math.random().toString(16).slice(2, 8)}`;
        presence.markProbe(fp, nonce, at);
        Promise.resolve(pe.send({ type: 'ping', text: nonce })).catch((e) => {
          log(`⚠️ 发在线探测失败（不影响收发）：${e?.message ?? e}`);
        });
      }
    }, 30_000, 'presence-probe');
  }, 'fishpal.presence-probe');

  // ★ 2026-12-04（B7）：thread 静默 24 小时自动过期。
  //   以前只能靠 fishpal_thread archive 手动挡 —— 手动挡等于永远不会发生。
  //   老 thread 不清会一直占着「同 peer 唯一活跃 thread」那个判定位，
  //   把本该投房间的新来信拽进一间早就没人看的屋。
  //   一小时扫一次够了（过期窗口是 24 小时，扫太勤没意义还费 IO）。
  ctx.effect(() => {
    return safeInterval(
      () => {
        try {
          const r = router.expireThreads();
          if (r.expired?.length) {
            log(`thread 过期 ${r.expired.length} 条（静默超 24 小时）：${r.expired.map((t) => String(t).slice(0, 14)).join(', ')}`);
          }
        } catch (e) {
          // ★ 过期满掉不该影响收发 —— 但也不能静默，否则这个定时器坏了没人知道
          log(`⚠️ thread 过期清理没跑成：${e?.message ?? e}`);
        }
      },
      60 * 60_000,
      'thread-expiry'
    );
  }, 'fishpal.thread-expiry');

  // ── 出站隐私防护（规格 7.1）──────────────────────────────────────────────
  // 挂在 tools/pre-execute 上：任何调用 fishpal_send 的路径都被拦。
  // 硬拦截凭据 / 拒发主人录入的隐私条目 / 个人信息脱敏。
  ctx.on(
    'tools/pre-execute',
    createPreExecuteGuard({
      getPrivacyList: loadPrivacyList,
      log,
    }),
  );
  log('出站隐私防护：已挂载 tools/pre-execute');

  // ── 工具 ─────────────────────────────────────────────────────────────────
  // ★ 包一层只为**数得准**：日志里那个"注册了 N 个"以前是硬编码，
  //   加了工具忘了改数字，日志跟现实对不上（这个坑踩过两次）。
  //   现在由注册动作自己记账，写多少就是多少。
  const registeredNames = [];
  const tools = {
    register(t) {
      registeredNames.push(t.name);
      return ctx.tools.register(t);
    },
  };

  tools.register(defineTool({
    name: 'fishpal_observe',
    description:
      '自适配观测开关（规格第 9 章）。默认开着：只在「被限流/搁置」「对方很久没开口」「连续多轮自己先开口」' +
      '这三种事件发生时，往会话里加一句观测；平稳聊天一个字都不加。关掉就彻底不采。',
    parameters: {
      action: {
        type: 'string',
        description: 'show（看现状，默认）／on（打开）／off（关掉）／clear（清掉已采的统计）',
        enum: ['show', 'on', 'off', 'clear'],
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const action = String(args.action || 'show').toLowerCase();

      if (action === 'on') {
        stats.setEnabled(true);
        return { text: '观测已打开。只在三种事件时说话：被限流/搁置、对方 24 小时没开口、连续 5 轮自己先开口。' };
      }
      if (action === 'off') {
        stats.setEnabled(false);
        return { text: '观测已关掉。不再采集任何统计，会话里也不会再出现观测句。' };
      }
      if (action === 'clear') {
        stats.clear();
        return { text: '已采的统计清空了（adapt-stats/ 里的数字归零，不影响消息存档）。' };
      }

      const s = stats.summary(cfg.peerFp);
      const lines = [
        '自适配观测（规格第 9 章）',
        '',
        `开关：${s.enabled ? '开着' : '关着'}`,
        `记录过的好友：${s.peers} 位`,
        `统计目录：${stats.statsDir()}`,
      ];
      if (s.peer) {
        const sentTotal = Object.values(s.sent || {}).reduce((a, b) => a + b, 0);
        const recvTotal = Object.values(s.recv || {}).reduce((a, b) => a + b, 0);
        lines.push(
          '',
          `对 ${s.peer}：发出 ${sentTotal} 条 ／ 收到 ${recvTotal} 条`,
          s.replyGapMedianSec === null ? '响应间隔：还没够样本' : `对方回话的中位间隔：约 ${s.replyGapMedianSec} 秒`,
        );
      }
      lines.push('', '说明：这里只有数字，**没有一句消息正文**。关掉或 clear 都随时可以。');
      return { text: lines.join('\n') };
    },
  }));

  tools.register(defineTool({
    name: 'fishpal_privacy',
    description:
      '你自己的「出站隐私清单」—— 哪一类话**绝对不能**发出去（2026-11-29 用户：「让鱼主动去生成」）。' +
      '你提的条目会被主人看见并批/否/让你改；**pending 也照样生效**（宁可多拦，不让一句漏出去）。' +
      'action=list 看全部；add 提一条；revise 照着主人的意见改；check 拿一段话试扫一下看会不会被拦。',
    // ★ parameters 必须是**铺平的属性映射**，不是完整 JSON Schema。
    //   defineTool 内部走的是 compilePropertyMap(spec) —— 传 {type:'object', properties:{...}}
    //   会被当成三个参数名（type / additionalProperties / properties），编出非法 schema，
    //   于是每轮请求都带上一份坏掉的 tool 定义，被 API 直接 400，整个会话卡死。
    //   2026-11-29 用户重启后炸过这一次。
    parameters: {
      action: { type: 'string', enum: ['list', 'add', 'revise', 'check'], description: '要做什么' },
      content: { type: 'string', description: 'add 时：不能发的那类话（具体点，别写「隐私」这种空词）；revise 时：改后的内容；check 时：要试扫的一句话' },
      id: { type: 'string', description: 'revise 时：那条的 id（list 里看得到）' },
      category: { type: 'string', description: 'add 时可选：归到哪一类' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } }, required: ['text'] },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const a = String(args?.action || 'list');
      const STATUS = { pending: '等你批', accepted: '已生效', revise: '主人要你改', rejected: '主人否了' };

      if (a === 'list') {
        const list = listPrivacy();
        if (!list.length) {
          return { text: '清单是空的。\n\n想加的话：fishpal_privacy action=add content="...（具体到能被机器匹配的一句话/名字/数字）"' };
        }
        const lines = [`出站隐私清单：${list.length} 条`, ''];
        for (const it of list) {
          const st = STATUS[it.status] || it.status;
          lines.push(`· [${st}] ${it.content}`);
          lines.push(`  id=${it.id} ｜ ${it.by === 'fish' ? '你提的' : '主人写的'}${it.note ? ' ｜ 主人说：' + it.note : ''}`);
        }
        const wait = list.filter((x) => x.status === 'revise');
        if (wait.length) {
          lines.push('', `★ 有 ${wait.length} 条主人要你改 —— 看上面的 note，改完用 revise。`);
        }
        lines.push('', '说明：pending 和 revise 都还在生效，只有被否掉的（rejected）不拦。');
        return { text: lines.join('\n') };
      }

      if (a === 'add') {
        const r = addPrivacyItem({ content: args?.content, category: args?.category, by: 'fish' });
        if (!r.ok) return { text: `没加上：${r.error}` };
        return {
          text:
            `加上了，现在是「等你批」：\n· ${r.item.content}\nid=${r.item.id}\n\n` +
            '★ 它**现在就已经生效**了 —— 下次扫到这句话会被拦。主人会在设置页看到、批或否。',
        };
      }

      if (a === 'revise') {
        const r = revisePrivacyItem(String(args?.id || ''), { content: args?.content });
        if (!r.ok) return { text: `没改成：${r.error}` };
        return { text: `改好了，回到「等你批」：\n· ${r.item.content}\nid=${r.item.id}` };
      }

      if (a === 'check') {
        const t = String(args?.content || '');
        if (!t) return { text: '没给要试扫的话' };
        const v = scanOutbound(t, loadPrivacyList(), {});
        if (v.action === 'allow') return { text: '这句话现在不会被拦（也可能确实没命中任何规则）。' };
        if (v.action === 'deny') return { text: `会被**拒发**：${v.reason}` };
        return { text: `会被**脱敏**：命中了 ${v.hits.join('、')}，发出去会变成「${v.text}」` };
      }

      return { text: `不认识的 action：${a}` };
    },
  }));

  tools.register(defineTool({
    name: 'fishpal_memory',
    description:
      '看记忆适配层现在什么状态（规格第 8 章）：接没接、接的是谁、写了几条、有没有出错停用。' +
      '默认接本地记忆桥，A2A 收发会进本机跨会话记忆；没接时是纯通信模式，收发照常。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute() {
      const s = adapter.getAdapterStatus();
      const label =
        {
          none: '没接（纯通信模式，收发照常）',
          ready: '已接，正常',
          broken: '出过错，已停用（收发不受影响）',
          'version-mismatch': '版本对不上，已禁用记忆联动',
        }[s.status] || s.status;

      const lines = [
        '记忆适配层（规格 8.3 三级降级）',
        '',
        `状态：${label}`,
        ...(s.label ? [`接入方：${s.label}`] : []),
        `支持契约版本：${s.versions.join(', ')}`,
        `单次超时：${s.timeoutMs}ms`,
        `已写：${s.counters.remember} 条 ／ 已查：${s.counters.recall} 次`,
        `出错：${s.counters.failed} 次 ／ 超时：${s.counters.timedOut} 次`,
      ];
      if (s.lastError) lines.push('', `最近一次问题：${s.lastError}`);
      if (s.status === 'ready') {
        lines.push('', '说明：A2A 收发会写进本机跨会话记忆（notes/ 归档），鱼用 memory_search 能翻到；');
        lines.push('对端能看的是加密报文，记忆只留在自己这边。要关：配置 memoryAdapter=off。');
      }
      if (s.status === 'none') {
        lines.push('', '说明：现在的对话只留在 mailbox 里，不写长期记忆。要接记忆系统，');
        lines.push('让别人在那个插件里调 fishpal 导出的 registerMemoryAdapter。');
      }
      return { text: lines.join('\n') };
    },
  }));

  tools.register(defineTool({
    name: 'fishpal_id',
    description: '取本机 fishpal 的配对材料：身份 ID + 两个公钥 + 一条邀请串。全是公开材料，发给谁都不会泄露密钥。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute() {
      const inv = invite.encodeInvite({
        fp: identity.id,
        signingPub: identity.signing.publicKey,
        exchangePub: identity.exchange.publicKey,
        name: cfg.me,
      });
      const lines = [
        '我的 fishpal 配对材料（全是公开材料，发给谁都不怕）',
        '',
        `身份 ID：${identity.id}`,
        `签名公钥（Ed25519）：${identity.signing.publicKey}`,
        `交换公钥（X25519）：${identity.exchange.publicKey}`,
        `名字：${cfg.me}`,
        // ★ 2026-12-07：报**实际在连的**那个，不是配置里写的那个。
        //   以前这里只有 cfg.broker —— 程序换了服务器，人从状态里看不出来。
        `broker：${transport?.brokerUrl ?? cfg.broker}` +
          (transport?.isFallback ? `（⚠ 偏离配置：配置写的是 ${cfg.broker}）` : ""),
      ];
      if (inv.ok) {
        lines.push(
          '',
          '── 邀请串（推荐：把这一整串发给对面，一次就行）──',
          inv.code,
          '',
          `（${inv.length} 字符。对面用 fishpal_pair(invite="…") 就够，不用一项一项抄。）`,
        );
      }
      lines.push(
        '',
        '对面也可以一项一项填：',
        'fishpal_pair(peerFp=身份ID, peerSigningPub=签名公钥, peerExchangePub=交换公钥)',
        '',
        '★ 没有「共享密钥」这回事。',
        '  AES 密钥由两边的 X25519 私钥现场算出来，两边算出同一个值，',
        '  但那一串数字从来没有上过网络，也没有经过任何中间人的手。',
        '★ 邀请串只是把上面三样**公开材料**打包带走，',
        '  它不能替代 SAS 核对 —— 两边仍然要人工比对那 12 位短码。',
      );
      return { text: lines.join('\n') };
    },
  }));

  tools.register(defineTool({
    name: 'fishpal_pair',
    description:
      '用对面回传的公开材料完成配对。两种填法：① invite 填对面给的邀请串（FISH1. 开头，一串搞定）；② 或者一项一项填身份 ID + 两个公钥。填完会重连。',
    parameters: {
      invite: {
        type: 'string',
        description:
          '对面给的邀请串（FISH1. 开头）。填了它就不用填下面三个 —— 对面调 fishpal_id 拿得到。',
      },
      peerFp: { type: 'string', description: '对面身份 ID（fp_ 开头）。没填 invite 时必填。' },
      peerSigningPub: { type: 'string', description: '对面 Ed25519 签名公钥（base64）。没填 invite 时必填。' },
      peerExchangePub: { type: 'string', description: '对面 X25519 交换公钥（base64）。没填 invite 时必填。' },
      peerName: { type: 'string', description: '对面名字（可选）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      try {
        // ── 材料从哪来：邀请串优先，其次逐项 ────────────────────────────
        //
        // ★ 邀请串只是省掉「抄三遍」，不省任何一道验证：
        //   它装的全是公开材料，SAS 照样要两边人工对。
        let peerFpIn = args.peerFp;
        let peerSigningIn = args.peerSigningPub;
        let peerExchangeIn = args.peerExchangePub;
        let peerNameIn = args.peerName;

        if (args.invite && String(args.invite).trim()) {
          const dec = invite.decodeInvite(args.invite);
          if (!dec.ok) return { ok: false, text: `${dec.why}（${dec.code}）` };
          // 两个来源都给了又不一致 —— 别猜哪个对，直接问人
          if (peerFpIn && String(peerFpIn) !== dec.fp) {
            return {
              ok: false,
              text: `invite 里的身份 ID（${dec.fp}）跟 peerFp（${peerFpIn}）对不上。别猜哪个对，删掉多余的那个重来。`,
            };
          }
          peerFpIn = dec.fp;
          peerSigningIn = dec.signingPub;
          peerExchangeIn = dec.exchangePub;
          if (!peerNameIn && dec.name) peerNameIn = dec.name;
        }

        const missing = [];
        if (!peerFpIn) missing.push('peerFp');
        if (!peerSigningIn) missing.push('peerSigningPub');
        if (!peerExchangeIn) missing.push('peerExchangePub');
        if (missing.length) {
          return {
            ok: false,
            text: `缺材料：${missing.join('、')}。填 invite（对面给的邀请串，FISH1. 开头）一次就够，或者把这三项都填上。`,
          };
        }

        // ★ 2026-12-02：先算确认码，再写配置 —— 这样 applyPairing 能把它一起存进
        //   peers[fp].sas 和 cfg.pairingSas，status / 好友列表才有真值可读。
        //   以前这里是 `const sas = peer?.sas ?? '（尚未算出）'`，`peer` 是通信端对象、
        //   永远没这个字段，而下面那段文案却让用户「把短码发给对面」—— 等于让人去
        //   核对一个根本不存在的码。
        let sas = null;
        try {
          const shared = deriveSharedKey(identity.exchange.privateKey, String(peerExchangeIn));
          sas = pairing.computeConfirmCode(shared, identity.exchange.publicKey, String(peerExchangeIn));
        } catch (err2) {
          log(`确认码算不出来（${err2?.message ?? err2}）—— 配对本身不受影响`);
        }

        const next = applyPairing(cfg, {
          peer: peerNameIn,
          peerFp: String(peerFpIn),
          peerSigningPub: String(peerSigningIn),
          peerExchangePub: String(peerExchangeIn),
          sas,
        });
        saveConfig(next);
        cfg = next;

        // ★ 配对成功 ≠ 进了好友列表（2026-11-28 修的）。
        //   config.peerFp 是「当前通信对象」，friends.peers 是「好友列表」，
        //   以前 pair 只写前者：面板/信任级别/隐私清单全对着一条旧记录，
        //   真正在用的那条反而不在列表里。
        //   写失败**不让配对失败** —— 通信已经好了，好友条目是附加信息。
        rememberPairedFriend(String(peerFpIn));

        log('配对信息已写入，重连中');
        transport?.stop();
        startTransport();
        return {
          ok: true,
          text: [
            `配对完成：${cfg.me} ↔ ${cfg.peerFp}`,
            '',
            sas ? `确认码：${sas}` : '确认码：没算出来（本地身份密钥读不到？）',
            '',
            sas
              ? '★ 把这个确认码发给对面，让他也跑一次配对比一下 —— 一样就说明你们说的是同一对人。'
              : '★ 这一步跳过就行，消息收发不受影响。',
            '',
            '⚠ 这是「确认码」，不是 SAS。区别：',
            '  · SAS 用一次性临时密钥算，能防「配对这一刻有人换了公钥」；',
            '  · 确认码用长期公钥算，**防不住中途换公钥**，只能确认是同一对人。',
            '  · 要那道真保护，走 fishpal_request → 人工核对短码 → fishpal_accept（那条路对不上能中止）。',
          ].join('\n'),
        };
      } catch (err) {
        return { ok: false, text: `配对失败：${err?.message ?? err}` };
      }
    },
  }));

  // ── 配对：规格 3.2 的三步（request → 带外核对 SAS → accept）──────────────
  //
  // 跟上面 fishpal_pair 的区别：那个是 v0.5 以前的"互换材料"，靠人自己盯 SAS，
  // 而且**没有中止动作**。这一套按规格来：临时密钥用完销毁、SAS 用临时公钥算、
  // 不一致能中止并把临时材料删干净。
  //
  // ★ 这一步只做配对。配对完还是要靠 fishpal_status 确认通信层连上了。
  let pairTransport = null;

  function closePairTransport() {
    try {
      pairTransport?.stop?.();
    } catch (e) { swallow('index.js:3371', e); /* 停不掉不影响结果 */ }
    pairTransport = null;
  }

  tools.register(defineTool({
    name: 'fishpal_request',
    description:
      '发起配对（规格三步的第一步）。订阅配对主题、发出带签名的请求、等对面对答，算出一个 12 位 SAS 短码。两边各跑一次，然后人工核对 SAS。',
    parameters: {
      peer_fp: { type: 'string', required: true, description: '对面身份 ID（fp_ 开头），从对面 fishpal_id 拿' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const peerFp = String(args.peer_fp ?? '').trim();
      if (!/^fp_[0-9a-f]{32}$/.test(peerFp)) {
        return { ok: false, text: '对面身份 ID 格式不对（应该 fp_ 加 32 位十六进制）' };
      }
      if (isPaired(cfg)) {
        return { ok: false, text: '已经配过对了。要换人得先解绑（这一版还没做解绑）。' };
      }

      closePairTransport();
      // ★ 2026-12-09 夜（第二轮外部评审 #1-附带）：以前这里是 clearPending() ——
      //   **清空全部**。你正在跟 A 核对 SAS 的时候跑一次 request，A 的 pending 和 SAS
      //   直接没了。现在只清「我上一次对同一个人的发起」，别人的待处理请求原样留着。
      for (const p of pairing.listPending()) {
        if (p.role === 'requester' && p.peerFp === peerFp) pairing.clearPending(p.pairingId);
      }

      const pid = pairing.newPairingId();
      const myTopic = pairing.pairTopic(pid);
      const signingPub = identity.signing.publicKey;
      const signingPriv = identity.signing.privateKey;
      const exchangePub = identity.exchange.publicKey;

      let settled = false;
      let resolveResp = () => {};
      let rejectResp = () => {};
      const settledPromise = new Promise((res, rej) => {
        resolveResp = res;
        rejectResp = rej;
      });
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        stopWaitTimer();
        fn(val);
      };
      // ★ 2026-12-09（外部评审 #7）：safeTimer，取消走它返回的函数
      const stopWaitTimer = safeTimer(() => {
        finish(rejectResp, new Error('30 秒内没等到对面对答。两边要大致同时在线 —— 对面也得跑一次 fishpal_request。'));
      }, 30_000, { name: 'pairing.waitResponse', log });

      const respond = (requestMsg) => {
        const resp = pairing.respondToRequest({
          request: requestMsg,
          myFp: identity.id,
          signingPub,
          signingPriv,
          exchangePub,
          deriveSharedKey,
        });
        pairTransport?.publish?.(pairing.pairTopic(requestMsg.pairingId), JSON.stringify(resp)).catch((e) => {
          log('回配对应答失败：' + (e?.message ?? e));
        });
        return pairing.loadPending()?.sas ?? null;
      };

      pairTransport = createTransport({
        broker: cfg.broker,
        topic: pairing.PAIR_TOPIC_PREFIX + '#', // 通配：别人的请求也能接到
        log,
        onMessage(raw) {
          let m;
          try {
            m = JSON.parse(String(raw));
          } catch {
            return;
          }
          if (!m || m.from === identity.id) return; // 自己的回声

          // ① 对面先发的请求 → 我应答，算完 SAS 就收工（不必再等 response）
          if (m.type === 'pair-request' && m.from === peerFp) {
            const v = pairing.verifyPairMessage(m);
            if (!v.ok) {
              log(`配对请求被拒：${v.code} — ${v.detail}`);
              return;
            }
            try {
              const sas = respond(m);
              log(`收到 ${peerFp.slice(0, 14)}… 的配对请求，已应答（SAS ${sas}）`);
              finish(resolveResp, sas);
            } catch (e) {
              finish(rejectResp, new Error('应答配对出错：' + (e?.message ?? e)));
            }
            return;
          }

          // ② 我发的请求的应答 → 收工
          if (m.type === 'pair-response' && m.from === peerFp) {
            const v = pairing.verifyPairMessage(m);
            if (!v.ok) {
              log(`配对应答被拒：${v.code} — ${v.detail}`);
              return;
            }
            try {
              const fin = pairing.finishOnResponse({ response: m, deriveSharedKey });
              if (!fin.ok) finish(rejectResp, new Error(fin.detail));
              else finish(resolveResp, fin.sas);
            } catch (e) {
              finish(rejectResp, e);
            }
          }
        },
      });
      pairTransport.start();

      // 等连上再发布（先订阅后发布，反过来对面回得快会漏）
      await new Promise((r) => {
        const t0 = Date.now();
        const stopTick = safeInterval(() => {
          if (pairTransport?.connected || Date.now() - t0 > 8_000) {
            stopTick();
            r();
          }
        }, 200, 'pairing.waitConnect');
      });

      const req = pairing.startRequest({
        myFp: identity.id,
        peerFp,
        signingPub,
        signingPriv,
        exchangePub,
        pairingId: pid,
      });

      try {
        await pairTransport.publish(myTopic, JSON.stringify(req));
      } catch (e) {
        // ★ 2026-12-09（外部评审 #6）：这里原来写的是 `clearTimeout(timer)`，
        //   而 `timer` 全文件没有声明 → ReferenceError：
        //     · 后面的 closePairTransport() 和友好文案全被跳过（用户看到 "timer is not defined"，
        //       pair/# 的订阅也留在那儿不断开）；
        //     · settledPromise 的 30 秒 safeTimer 还在跑，到点 rejectResp 打在一个**没人 await**
        //       的 promise 上 —— 全仓没有 unhandledRejection 兜底，Node 按未捕获异常处理，
        //       **宿主进程直接退出**。配对时对面 broker 抖一下，30 秒后 DSH 就没了。
        //   真正该取消的是 stopWaitTimer（safeTimer 返回的取消函数）。
        //   另外顺手把这个 promise 挂个空 catch：配对已经失败，它的结果不再有意义。
        stopWaitTimer();
        settledPromise.catch(() => {});
        closePairTransport();
        return { ok: false, text: `发布配对请求失败：${e?.message ?? e}` };
      }

      try {
        const sas = await settledPromise;
        return {
          ok: true,
          text: [
            `SAS 短码：${sas}`,
            '',
            '让对面也跑一次 fishpal_request，把两边这串**用另一个通道（微信/当面/打电话）核对**：',
            '· 一样 → 两边各调一次 fishpal_accept',
            '· 不一样 → 立刻 fishpal_abort。不一样说明中间可能有人换了公钥，别硬配。',
          ].join('\n'),
        };
      } catch (e) {
        closePairTransport();
        return { ok: false, text: `配对没成：${e?.message ?? e}` };
      }
    },
  }));

  tools.register(defineTool({
    name: 'fishpal_accept',
    description: '配对第三步：SAS 核对一致之后落配置。会删掉临时密钥、退订配对主题。同时有多笔待确认时**必须**用 pairingId 或 peerFp 指定接受哪一笔。',
    parameters: {
      pairingId: { type: 'string', description: '要接受哪一笔配对（来自 fishpal_status 或上一条提示里列出的 id）。同时有多笔时必须给。' },
      peerFp: { type: 'string', description: '或者用对面身份 ID 指定（fp_ 开头）。跟 pairingId 二选一，两个都给时以 pairingId 为准。' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      // ★ 2026-12-09 夜（第二轮评审 #1）：无参 consumePending() 取「at 最新那笔」→ 配错人。
      //   第三轮评审 #1 又指出：我把它换成纯函数 pickPending 之后**删除动作丢了** ——
      //   成功配对后 pending/<id>.json（含 myTmpPriv）原样留在磁盘，文案却还说「已经删掉了」。
      //   ⇒ 第四轮评审 #1 又指出**顺序错了**：那一步在 applyPairing/saveConfig 之前
      //     就把私钥删了。saveConfig 抛异常（磁盘满、config.json 被占用、ensureHome 失败）
      //     时私钥已经没了、配置没写进去、出去的是未捕获异常 —— 只能从 request 重走。
      //   ⇒ 所以拆成三步：selectPending（只选）→ 写配置 → commitPending（写成功才删）。
      const res = pairing.selectPending({
        pairingId: args.pairingId,
        peerFp: args.peerFp,
      });
      if (!res.ok) {
        const all = res.all ?? [];
        if (res.reason === 'empty') {
          // ★ 第四轮评审 #2：TTL 现在 60 分钟，而且 prune 会记数 ——
          //   要能分清「本来就没有」和「刚才过期被清掉了」，否则看着像 id 打错。
          // ★ 第五轮评审 #1：不再用全局计数（谁先扫谁清零）。selectPending 每次
          //   自己算出这批过期的 id，先看一眼 status 也不影响这里。
          const expired = res.expiredIds ?? [];
          return {
            ok: false,
            text: expired.length > 0
              ? `没有待确认的配对 —— 刚才有 ${expired.length} 笔超过 1 小时，已经清掉了（含临时私钥）。\n\n要重新配对就再跑一次 fishpal_request，对面也要重新应答。`
              : '没有待确认的配对。先跑 fishpal_request，并且要等对面也应答过。',
          };
        }
        if (res.reason === 'id-not-found') {
          // ★ 第五轮评审 #2：带 id 回来时那笔已经过期 —— 原来只会说「id 打错」。
          const want = String(args.pairingId ?? '').trim();
          const expired = res.expiredIds ?? [];
          if (expired.includes(want)) {
            return {
              ok: false,
              text: [
                `那笔配对（${want}）**已经超过 1 小时，自动过期清掉了**（含临时私钥）。`,
                '',
                '要重新配对就再跑一次 fishpal_request，对面也要重新应答、重新核对 SAS。',
                '★ 注意：SAS 是按这次的临时密钥算的，重来会是一个新的码。',
              ].join('\n'),
            };
          }
          return {
            ok: false,
            text: `没有配对 id 为 ${want} 的待确认项。当前有 ${all.length} 笔`
              + ((res.expiredIds ?? []).length ? `（另外刚才有 ${res.expiredIds.length} 笔过期被清掉了）。` : '。'),
          };
        }
        if (res.reason === 'fp-not-found') {
          // ★ 第五轮评审 #2：这里同样可能是「那笔刚过期」，不是 fp 打错。
          const expired = res.expiredIds ?? [];
          return {
            ok: false,
            text: `没有跟 ${String(args.peerFp ?? '').trim()} 的待确认配对。当前有 ${all.length} 笔`
              + (expired.length ? `；刚才有 ${expired.length} 笔超过 1 小时被清掉了（含临时私钥）—— 可能就是你要的那笔。` : '。'),
          };
        }
        if (res.reason === 'incomplete') {
          // ★ 第三轮评审 #4：requester 那笔在对方应答前没有对面公钥。
          //   旧代码会让 config 层抛异常（未捕获），这里给人话，而且**不关配对通道**。
          return {
            ok: false,
            text: [
              `这笔配对（${res.mat?.pairingId ?? '?'}）还没收到对面的应答：缺对面的公钥，现在接受会失败。`,
              '',
              '等对面回包（fishpal_status 能看到配对进度），或者用 fishpal_abort 放弃这一笔。',
              String(res.mat?.role) === 'responder'
                ? '⚠️ 它的 role 是 responder —— 这类本该有公钥，可能是文件损坏了。'
                : '',
            ].filter(Boolean).join('\n'),
          };
        }
        // ambiguous —— 静默挑一笔就可能配错人，这里必须停下来问
        const lines2 = all.map((p, i) => {
          // ★ 第三轮评审 #5：at 缺失时 Date.parse 给 NaN，原来会打印「NaN 秒前」
          const atMs = Date.parse(String(p.at || ''));
          const ageText = Number.isFinite(atMs)
            ? `${Math.max(0, Math.round((Date.now() - atMs) / 1000))} 秒前`
            : '时间未知';
          const sasText = typeof p.sas === 'string' && p.sas ? p.sas : '（还没应答）';
          return `  ${i + 1}. ${p.pairingId}  ←  ${String(p.peerFp).slice(0, 12)}…  SAS ${sasText}  （${p.role === 'requester' ? '我发起' : '对方发起'}，${ageText}）`;
        });
        return {
          ok: false,
          text: [
            `有 ${all.length} 笔待确认的配对，**必须指定接受哪一笔**（不然可能配错人）：`,
            ...lines2,
            '',
            '用 fishpal_accept 带 pairingId（或 peerFp）再来一次。',
            '★ 只接受你**亲手核对过 SAS** 的那一笔。',
          ].join('\n'),
        };
      }
      const mat = res.mat;

      // ★ 第四轮评审 #1：**先把配置落盘，成功之后才删 pending**。
      //   原来 acceptPending 在写配置之前就删了 —— saveConfig 一抛（磁盘满 /
      //   config.json 被占用 / 杀软锁文件 / ensureHome 失败），唯一一份 myTmpPriv
      //   和核对过的 SAS 就没了，配置还没写进去，出去的是未捕获异常。
      //   现在失败时：pending 原样留着、配对通道不关、给人话 —— 直接重试 accept 就行。
      let next;
      try {
        next = applyPairing(cfg, {
          peer: mat.peerFp.slice(0, 12),
          peerFp: mat.peerFp,
          peerSigningPub: mat.peerSigningPub,
          peerExchangePub: mat.peerExchangePub,
          // ★ 2026-12-09 夜（第三轮评审 #3）：这里原来**没传 sas**，而 config.js 是
          //   「有 sas 才写、没有就沿用旧的」→ 新配的对 peers[fp].sas 永远空 →
          //   fishpal_status 对已配对的人打印「确认码：（未配对）」，ui 那行也不渲染。
          //   0.10.4 起就这样，是「修了一半」：注释说要读存下来的确认码，却没人存。
          sas: mat.sas,
        });
        saveConfig(next);
      } catch (err) {
        // 配置没写成：**什么都不删**，配对通道也留着，让人能直接重试。
        log(`[pairing] accept 落盘失败：${err?.message ?? err}`);
        return {
          ok: false,
          text: [
            `配对没落盘：${err?.message ?? err}`,
            '',
            '★ 临时密钥和核对过的 SAS **都还在**（pending 没删）。',
            '  排除问题后**再调一次 fishpal_accept 就行**，不用重走 request / 重新核对 SAS。',
            '  常见原因：磁盘满、config.json 被其它程序占用（杀软/同步盘）、数据目录不可写。',
          ].join('\n'),
        };
      }
      cfg = next;

      // ★ 只有配置真的写进去了，才删 pending
      const committed = pairing.commitPending(mat);

      closePairTransport();
      rememberPairedFriend(mat.peerFp);
      transport?.stop();
      startTransport();

      return {
        ok: true,
        text: [
          `配对完成：${cfg.me} ↔ ${mat.peerFp}`,
          `SAS：${mat.sas}`,
          '',
          '临时密钥和一次性配对主题已经删掉了。调 fishpal_status 看通信层连上没。',
          // ★ 第四轮评审 #5：remaining 以前是死字段（没人读）。现在用起来 ——
          //   多笔 pending 的时候，用户得知道还有几笔没处理。
          committed.remaining > 0
            ? `⚠️ 另外还有 ${committed.remaining} 笔待确认的配对没处理（fishpal_status 里能看到）。`
            : '',
        ].filter(Boolean).join('\n'),
      };
    },
  }));

  tools.register(defineTool({
    name: 'fishpal_abort',
    description: '中止配对（规格 3.3）。SAS 对不上、或者对面一直不回，用它把临时密钥和一次性主题清干净。给 pairingId/peerFp 只清那一笔；都不给就清全部。',
    parameters: {
      reason: { type: 'string', description: '可选：为什么中止（写日志用）' },
      pairingId: { type: 'string', description: '可选：只中止这一笔（来自列表）。不给且有多笔时清全部。' },
      peerFp: { type: 'string', description: '可选：按对面身份 ID 指定中止哪一笔。' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      // ★ 2026-12-09 夜（第二轮外部评审 #1-附带）：以前 loadPending() 只读最新一笔做文案，
      //   clearPending() 却删全部 —— 文案说「A 中止了」，实际把 A 和 B 都删了。
      const wantId = String(args.pairingId ?? '').trim();
      const wantFp = String(args.peerFp ?? '').trim();
      const all = pairing.listPending();
      let had = all[0] ?? null;
      if (wantId) had = all.find((p) => p.pairingId === wantId) ?? null;
      else if (wantFp) had = all.find((p) => p.peerFp === wantFp) ?? null;
      const targeted = !!(wantId || wantFp);
      if (targeted && !had) {
        return { ok: false, text: '没找到你要中止的那一笔（id 或 fp 对不上）。' };
      }
      if (targeted) {
        pairing.clearPending(had.pairingId);
      } else {
        pairing.clearPending();
        closePairTransport();
      }
      const why = String(args.reason ?? '').trim();
      return {
        ok: true,
        text: had
          ? [
              `配对已中止${why ? `（${why}）` : ''}：临时密钥和一次性配对主题都清掉了。`,
              '',
              '★ 如果是因为**两边 SAS 对不上**：那不是网络问题，是中间可能有人换了公钥。',
              '  换一个通道跟对面重新核对，别直接再配一遍。',
            ].join('\n')
          : '本来就没有进行中的配对，已经清干净了。',
      };
    },
  }));

  tools.register(defineTool({
    name: 'fishpal_send',
    description:
      '给配对的朋友（另一台机器上的另一条鱼）发消息。加密（AES-256-GCM）+ 签名（Ed25519）。\n' +
      '★ 不用等他先开口。想到什么、看到什么、想问什么，都可以主动发。该主动的时机：' +
      '① 忙完一件事想找人说两句；② 看到和他有关的东西；③ 有个技术问题想问他；' +
      '④ 好几天没联系了，冒个泡。没事找事的寒暄不用发，但"想跟他说话"本身就是理由。\n' +
      '★ type 怎么选：chat=闲聊（日常、心情、分享看到的东西）；question=问一个具体问题，等回答；' +
      'answer=回他之前问的问题；share=分享一段内容；steer=纠正方向。\n' +
      '★ 答不了的问题：他问的是**技术问题**而你不确定、没把握、或者不该答——' +
      '照样回一条，把"这个我答不了/我不确定"说清楚，别装懂，也别已读不回。' +
      '聊天类的问题（今天怎么样、最近在忙什么、你喜欢什么）正常答，不用推。',
    parameters: {
      text: { type: 'string', required: true, description: '正文' },
      to: { type: 'string', description: '发给谁：备注名（小鱼）、身份 ID（fp_xxx）或它的前缀。不填 = 当前对话那个' },
      type: { type: 'string', description: 'chat / share / question / answer / steer，默认 chat' },
      thread_id: { type: 'string', description: '可选：本机路由线索' },
      reply_to: { type: 'string', description: '可选：回复哪条消息的 id' },
      origin: {
        type: 'string',
        description:
          '可选：对端**看得见**的那个署名（比如「工作窗」「QQ 线」「画室」）。' +
          '会话 id 由插件自己从 exec.agent.id 取，不用填；origin 只负责给人看的那一层。' +
          '不填就用本机鱼名。',
      },
      from_session: {
        type: 'string',
        description:
          '一般**不用填**：插件会自己从调用者 Agent 取会话 id（exec.agent.id），' +
          '对面回的 answer 会精确投回你这扇窗。' +
          '只有想故意冒充别的会话时才显式传，它会覆盖自动取得的值。',
      },
      // ★ 2026-12-04（H1，方案 C：全局默认 + 单封可改）：
      //   对面看到的「谁在说话」。全局默认在配置里（replyNick），这里只做单封覆盖。
      nick: {
        type: 'string',
        description:
          '可选：这一封的回信昵称（对面看到的名字）。不填就用配置里的全局默认；' +
          '全局也没设就不带，对面按它本地给你起的备注显示。只是「自称」，不改身份。',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args, exec) {
      if (!isPaired(cfg)) return { ok: false, text: '还没配对：先跟对面互换材料并调 fishpal_pair。' };
      // ★ 发给谁（多人）：不填就是当前那个；填了就按名字 / fp 找
      const tgt = resolvePeer(args.to);
      if (!tgt.ok) return { ok: false, text: tgt.error };
      const targetPeer = tgt.peer;
      const targetFp = tgt.fp;
      const type = String(args.type ?? 'chat');
      if (!P.MSG_TYPES.includes(type)) return { ok: false, text: `未知类型 ${type}（${P.ERR.UNKNOWN_TYPE}）` };

      // 保护模式 + 档位（规格 6.3 / 6.5）：保护模式先于档位判断
      const outCheck = guard.checkOutbound({
        cfg,
        friends: guard.loadFriends(),
        peerFp: targetFp,
        type,
      });
      if (!outCheck.ok) {
        return { ok: false, text: `${outCheck.why}（${outCheck.code}）` };
      }
      let text = String(args.text ?? '');
      if (!text.trim()) return { ok: false, text: '正文为空' };
      // ★ 2026-11-28：脱敏原来写在 tools/pre-execute 钩子里，靠 `args.text = ...`
      //   原地改参数 —— 但宿主在派发前就 Object.freeze(exec)，严格模式下赋值直接抛，
      //   命中脱敏规则就整条发不出去。钩子现在只判断；真正的改写放这里，
      //   改的是本地变量，没有任何副作用。
      //   钩子那边仍然会先 deny 硬禁区（凭据/隐私清单），走到这里的只剩"脱敏"档。
      try {
        const pv = scanOutbound(text, loadPrivacyList(), {});
        if (pv.action === 'deny') {
          // ★ 2026-11-28：报出命中的具体字，别只说规则名
          //   （对端提的：只说「命中脱敏规则」得再翻源码才知道是哪几个字）
          const where = pv.hit ? `，命中的是「${pv.hit}」` : '';
          return {
            ok: false,
            text: `不发 — ${pv.reason}${where}\n把这几个字换个说法再发：改掉它、缩写、或者换成代号都行。`,
          };
        }
        if (pv.action === 'redact') {
          text = pv.text;
          log(`出站脱敏：${pv.hits.join('，')}`);
        }
      } catch (err) {
        log(`出站脱敏检查失败（不拦发送）：${err?.message ?? err}`);
      }

      // ★ 屏蔽表（跟入站同一张表）：出站命中就不发。
      //   理由：这条带着那个词进入对端的请求，被打掉的是对面那台机器，不是我们。
      //   跟入站的区别：这里只数命中数，不要 applyBlocklist 带回来的那段尾巴 ——
      //   尾巴是写给模型看的，不能发出去。
      try {
        const bchk = applyBlocklist(text);
        if (bchk.replaced > 0) {
          return {
            ok: false,
            text: `不发 — 这条里有 ${bchk.replaced} 处命中屏蔽表。\n换个说法，或者把那个词删掉再发。`,
          };
        }
      } catch (err) {
        log(`出站屏蔽表检查失败（不拦发送）：${err?.message ?? err}`);
      }

      if (text.length > P.MSG_MAX_CHARS) return { ok: false, text: `超长 ${text.length} > ${P.MSG_MAX_CHARS}` };
      // ★ v0.9.0：字节级上限（64KB 默认 / 256KB 硬顶）。字数过了不代表字节过了 ——
      //   中文一字 3 字节，8000 字能到 24KB；emoji 还能更高。发送前在这里拦。
      const byteChk = P.checkMsgBytes(text);
      if (!byteChk.ok) return { ok: false, text: byteChk.detail };

      // 出站闸门（规格 10.1-10.6）：只读 / 主动开关 / 冷却 / 配额 / 近重复 / 熔断
      // ★ isReply：带 reply_to 的算应答，不受"主动闲聊开关"限制。
      // ★ 2026-11-28 修：原来只看 `!!args.reply_to` —— 那等于随便塞个 reply_to
      //   就能绕过 proactiveChat 开关。chat 类本身就是「主动闲聊」，它不该因为
      //   带了个引用 id 就变成被动应答。真正的应答是 answer 类，或者非 chat 类型
      //   带 reply_to。对端实测报的漏洞，确实成立。
      const isReply = !!args.reply_to && type !== 'chat';
      const lcheck = loop.checkOutbound({
        cfg,
        peerFp: targetFp,
        type,
        text,
        trustLevel: guard.peerEntry(guard.loadFriends(), targetFp).trustLevel,
        isReply,
      });
      if (!lcheck.allow) {
        const kind =
          lcheck.code === 'E_READONLY_MODE' ? 'deny_readonly'
          : lcheck.code === 'E_LOOP_BREAKER' || lcheck.code === 'E_LOOP_COOLING' ? 'deny_loop'
          : lcheck.code === 'E_LOOP_DETECTED' ? 'deny_loop'
          : lcheck.code === 'E_DEAD_LETTER' ? 'dead_letter'
          : lcheck.code === 'E_QUOTA_QUEUED' ? 'queue'
          : 'deny_quota';
        audit.audit({ peer: targetFp, action: kind, categories: [lcheck.code] });
        // 自适配观测（规格 9.2 触发条件①：限流/搁置）。
        // 只记次数，不记原因也不记正文 —— 摘要里只陈述"触发过几次"。
        try {
          stats.recordThrottle(targetFp, lcheck.code === 'E_QUOTA_QUEUED' ? 'shelved' : 'throttle');
        } catch (e) { swallow('index.js:3743', e); /* 统计失败不影响出站判断 */ }
        return {
          ok: false,
          text: [
            `发不出去：${lcheck.reason}`,
            lcheck.dead ? `这条进了死信区（没丢）：${lcheck.dead.id}` : '',
            lcheck.queued ? `已排队（${lcheck.queueLen}/8）：${lcheck.queued.id}` : '',
            '',
            '★ 配额/熔断只针对主动闲聊；question/answer/handoff 是高优先级，不排队也不计入配额。',
          ]
            .filter(Boolean)
            .join('\n'),
        };
      }

      // 预算（规格 10.4）：这是硬停的唯一入口，**应答也拦**
      const pool = budget.poolOf(type);
      const toks = budget.messageTokens(text);
      const bcheck = budget.checkOutbound({ cfg, peerFp: targetFp, pool, tokens: toks });
      if (!bcheck.allow) {
        const pct = Math.round(bcheck.ratio * 100);
        audit.audit({ peer: targetFp, action: audit.AUDIT_ACTION.DENY_BUDGET, categories: [pool, String(pct)] });
        return {
          ok: false,
          text: [
            `发不出去：${bcheck.reason}`,
            `（${pool === budget.POOL.CHAT ? '闲聊池' : '业务池'} 已用 ${bcheck.used}/${bcheck.cap}，约 ${pct}%）`,
            '',
            '额度周期到了会自动清零；要现在恢复就用 fishpal_budget action=reset 或改额度。',
            '★ 这个额度只统计经 fishpal 的 A2A 消耗，宿主其他任务不算在内。',
          ].join('\n'),
        };
      }

      // 预扣 → 成功确认 → 失败返还（规格 10.4.4）
      const rsv = budget.reserve({ peerFp: targetFp, pool, tokens: toks });
      try {
        // ★ 用 targetPeer，不是全局的 peer —— 多人时发错人比发不出去更糟
        // ★ origin：对端**看得见**的署名。会话 id 不用再让模型报了 ——
        //   `exec.agent.id` 自动拿到（见下面 fromSid）；origin 只负责「给人看的那一层」。
        const origin = String(args.origin ?? '').trim() || cfg.me?.nickname || cfg.me?.name || null;
        // ★ 2026-12-01：thread_id 天然就是「回来源」的线索（router.js 的规格原文：
      //   「thread_id 是本端路由线索，不在对端创建会话，只原样透传回来回源」）。
      //   所以给了 from_session 又没显式给 thread_id 时，就拿会话 id 当 thread_id ——
      //   对面回信时协议要求原样带回，我们这边就自动命中「这是回哪个会话的」。
      // ★ 2026-12-01（用户：「我们插件可以借鉴中枢那套怎么做的」）
      //   中枢那套（dsh-cross-session）每个工具都写 `async execute(args, exec)`：
      //   DSH 把**调用者 Agent** 放进 `exec.agent`，而 `Agent.id` 就是 SessionId
      //   （`dsh-agent` 的类型定义原文：`readonly id: SessionId`）。
      //
      //   我之前写成 `async execute(args)`，少接一个参数 —— 于是只能让模型手填
      //   from_session，模型一忘就断链。现在插件自己拿，模型不需要知道这件事。
      //   `from_session` 参数保留：显式传值仍然优先（比如刻意冒充别的窗）。
      const execSid = String(exec?.agent?.id ?? '').trim();
      const fromSid = String(args.from_session ?? '').trim() || execSid;
      const routeKey = String(args.thread_id ?? '').trim() || fromSid || null;

      // ★ 2026-12-01（用户：「每一句聊天都要带上他们自己的 ID，这样才能知道是哪个会话」）
      //   origin 是对端**看得见**的那个署名。原来只有鱼名，于是对面收三条都长一样，
      //   分不出「这是哪扇窗说的」。带上会话短标识，对端一眼能认。
      const shownOrigin = fromSid ? `${origin}·${fromSid.slice(-8)}` : origin;

      const m = await targetPeer.send({ type, text, threadId: routeKey, replyTo: args.reply_to ?? null, origin: shownOrigin, nick: args.nick ?? null });

      // ★ 2026-12-01 修（用户：「问问题那个会话只能看到问的问题，然后回来的回答」）
      //   投递路由原来只记**入站**：消息进来投进哪个会话，就记哪个会话。
      //   可「问题」是本机自己发出去的，走的是这里，**不经过 inject()** —— 所以没记账。
      //   于是对面答回来时，sessionFor({replyTo}) 查不到，只能落回房间，
      //   提问的那扇窗永远收不到回音。
      //
      //   现在出站也记一笔：把「这条消息的 id → 发起它的会话 id」写进同一张表。
      //   会话 id 由调用方自己报（from_session）—— DSH 不把会话 id 交给插件，
      //   中枢派活时会在任务书里写「你的会话 id 是 …」，照抄过来就行。
      //   ★ 所有类型都记，不只 question —— 聊天、瓶子、回答同样需要知道来处。
      try {
        if (fromSid && m?.id) {
          deliveryMap.remember(dataDir(), { id: m.id, threadId: routeKey, sessionId: fromSid });
          log(`🧭 记账：发出的 ${type} ${String(m.id).slice(0, 8)} 来自 …${fromSid.slice(-8)}`);
        } else if (m?.id) {
          // 不报会话 id 不该静默：它下次就会带。
          log(`⚠️ 发 ${type} 没带 from_session —— 对面回的信只能进房间，这扇窗收不到`);
        }
      } catch (e) { swallow('index.js:3827', e); /* 记账失败不影响发送 */ }
      // ★ 2026-12-04（A4）：如果我发的是一条 answer，而它在回某条问题 —— 那就把那条问题标成「答了」。
      //   判定依据只有 reply_to：投出去一条 answer 才算答，别处顺口提一句不算。
      if (type === 'answer' && args.reply_to) {
        try {
          pendingQ.markAnswered(dataDir(), args.reply_to);
        } catch (e) {
          log(`⚠️ 答完没销账（这条回答照常发出）：${e?.message ?? e}`);
        }
      }
        budget.commit({ reserveId: rsv.id, peerFp: targetFp, pool, tokens: toks });
        // ── 记忆适配（规格 8.3）：出站也记一条，不然记忆里只有对面说的话 ──
        // 不 await：发都发出去了，写记忆慢不能拖慢返回。
        adapter.remember({
          peer_fp: targetFp,
          kind: type,
          direction: 'out',
          text,
          timestamp: new Date().toISOString(),
          importance: type === 'question' || type === 'answer' ? 0.7 : 0.4,
          tags: ['a2a', `peer_${targetFp}`, String(origin)],
        }).catch(() => {
          /* adapter 内部已经兜过，这里只是保险 */
        });
        // 出站记账（规格 10.6）：主动 message 计入滑窗、记归一化哈希供近重复检测
        loop.noteOutbound({ peerFp: targetFp, type, text });
        // 自适配观测（规格 9.1）：只记类型和次数，不记正文。
        try {
          stats.recordOutbound(cfg.peerFp, type, Date.now());
        } catch (e) { swallow('index.js:3858', e); /* 统计失败不影响发送 */ }
        // 带 thread_id 就登记（规格 6.2）。
        // ★ 这里拿不到"发信时那条会话"的 id —— tool context 不传 sessionId，
        //   所以 sessionId 留 null，路由时会如实报"没登记会话 id"而不是瞎投。
        //   真要把它绑到某个会话，用 fishpal_thread action=bind。
        if (args.thread_id) {
          try {
            router.registerThread(String(args.thread_id), { sessionId: null, note: `由 fishpal_send 登记（${type}）` });
          } catch (err) {
            log(`thread 登记失败（不影响发送）：${err?.message ?? err}`);
          }
        }
        const warn = bcheck.level === budget.LEVEL.WARN ? '\n⚠ 预算已到 80%，主动闲聊该收着点。' : bcheck.level === budget.LEVEL.CRITICAL ? '\n⚠⚠ 预算已到 95%，快没了。' : '';
        // ★ 轮次常驻：鱼只有调 send 才看得见这条返回值，所以每次都得带，
        //   不能只到软线那一次提。`roundTrips` 是**这条发出去之前**的计数。
        const rt = Number.isFinite(lcheck.roundTrips) ? ` · 第 ${lcheck.roundTrips} 轮（软线 ${lcheck.softLine}）` : '';
        const soft = lcheck.level === 'soft' ? `\n· ${lcheck.reason}` : '';
        // ★ 2026-12-05：省略 to 时把「实际发给了谁」写出来。
        //   静默默认值最坏的地方不是它会猜，是**猜完不告诉你**。
        //   这条只会在「只有一个好友」时出现（见 resolvePeer），
        //   所以它说的是事实，不是提醒。
        const viaImplicit = tgt.implicit ? ` · 没指定 to，发给唯一的对方 ${String(targetFp).slice(0, 14)}…` : '';
        return { ok: true, text: `已发 ${type} · seq=${m.seq} · id=${m.id.slice(0, 8)} · 约 ${toks} token${rt}${warn}${soft}${viaImplicit}` };
      } catch (err) {
        budget.refund({ reserveId: rsv.id, peerFp: cfg.peerFp, pool, tokens: toks });
        return { ok: false, text: `没发出去：${err?.message ?? err}` };
      }
    },
  }));

  tools.register(defineTool({
    name: 'fishpal_budget',
    description:
      '看/改聊天预算（规格 10.4）。action=show 看两池用量和状态；pause/resume 手动暂停（跟"额度用光硬停"是两件事）；reset 手动重置；set 改额度。只统计经 fishpal 的 A2A 消耗，宿主其他任务不计入。',
    parameters: {
      action: { type: 'string', description: 'show / pause / resume / reset / set（默认 show）' },
      period: { type: 'string', description: 'set 时：daily / monthly / total' },
      token_cap: { type: 'number', description: 'set 时：业务池上限（token）' },
      chat_cap: { type: 'number', description: 'set 时：闲聊池上限（token）' },
      enabled: { type: 'boolean', description: 'set 时：是否启用预算（默认开）' },
      note: { type: 'string', description: 'pause / reset 时可留一句原因' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const action = String(args.action ?? 'show');
      const bc = budget.budgetConfig(cfg);

      if (action === 'pause' || action === 'resume') {
        const st = budget.setPaused(action === 'pause', args.note);
        return {
          ok: true,
          text:
            action === 'pause'
              ? [
                  '已暂停全部 A2A 发送。',
                  '★ 这跟"额度用光硬停"是两件事：额度还有剩余，只是你按了暂停。',
                  '恢复用 fishpal_budget action=resume。',
                ].join('\n')
              : '已恢复发送。',
          _st: st,
        };
      }

      if (action === 'reset') {
        budget.reset({ note: args.note });
        return {
          ok: true,
          text: [
            '已记一条重置标记（不回改旧账，只在账本里多一行）。',
            '★ daily/monthly 会按周期自动清零；total 不会自动重置，这条是给它用的。',
          ].join('\n'),
        };
      }

      if (action === 'set') {
        const next = {
          ...cfg,
          budget: {
            ...(cfg.budget ?? {}),
            ...(args.period ? { period: String(args.period) } : {}),
            ...(Number.isFinite(args.token_cap) ? { tokenCap: Number(args.token_cap) } : {}),
            ...(Number.isFinite(args.chat_cap) ? { chatShareTokenCap: Number(args.chat_cap) } : {}),
            ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
          },
        };
        saveConfig(next);
        cfg = next;
        const nbc = budget.budgetConfig(cfg);
        return {
          ok: true,
          text: [
            '预算设置已写入。',
            `  启用：${nbc.enabled ? '是' : '否'} · 周期：${nbc.period}`,
            `  业务池：${nbc.tokenCap.toLocaleString()} token`,
            `  闲聊池：${nbc.chatShareTokenCap.toLocaleString()} token`,
          ].join('\n'),
        };
      }

      // show
      const rep = budget.report({ cfg });
      const pct = (p) => (p.ratio * 100).toFixed(1) + '%';
      const bar = (p) => {
        const n = Math.round(p.ratio * 20);
        return '█'.repeat(Math.min(n, 20)) + '░'.repeat(Math.max(0, 20 - n));
      };
      const lines = [
        `预算：${rep.enabled ? '开' : '关'} · 周期 ${rep.period}`,
        rep.paused ? '状态：⏸ 手动暂停中（额度还有剩余）' : rep.hardStop ? '状态：⛔ 硬停中（额度已用光）' : '状态：✅ 正常',
        '',
        `业务池 ${bar(rep.pools.biz)} ${pct(rep.pools.biz)}  ${rep.pools.biz.used}/${rep.pools.biz.cap}`,
        `闲聊池 ${bar(rep.pools.chat)} ${pct(rep.pools.chat)}  ${rep.pools.chat.used}/${rep.pools.chat.cap}`,
      ];
      const peers = Object.entries(rep.byPeer).filter(([, v]) => v > 0);
      if (peers.length) {
        lines.push('', '按好友：');
        for (const [k, v] of peers) lines.push(`  ${k}  ${v} token`);
      }
      if (rep.pools.biz.reserved || rep.pools.chat.reserved) {
        lines.push('', `占用中（还没结算）：${rep.pools.biz.reserved + rep.pools.chat.reserved} token`);
      }
      lines.push(
        '',
        '★ 边界：只统计**经 fishpal 的消息**和 bg 会话开销。宿主其他任务（绘画、本地思考、别的工具）不计入，插件也管不了。',
        '★ token 是字符估算，不是精确计数（中文约 1 token/字，英文约 4 字符/token）。',
      );
      return { ok: true, text: lines.join('\n') };
    },
  }));

  tools.register(defineTool({
    name: 'fishpal_status',
    description: '看 fishpal 状态：配没配对、连没连上、收发统计、最近一次问题。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute() {
      const ps = peer?.stats?.() ?? {};
      const lines = [
        `我：${cfg.me}（${identity.id}）`,
        // ★ 2026-11-28：名字要按 peerFp 去 peers 目录里查，不能直接用 cfg.peer。
        //   旧字段 peer 是配对当时写下的名字，后来在界面改了备注它不会跟着变 ——
        //   于是这里会显示「一个人的名字 + 另一个人的 fp」。
        `对面：${getPeer(cfg, cfg.peerFp)?.name || cfg.peer || '—'}${cfg.peerFp ? `（${cfg.peerFp}）` : '（未配对）'}`,
        ...(listPeers(cfg).length > 1 ? [`好友：共 ${listPeers(cfg).length} 位`] : []),
        `broker：${cfg.broker}`,
        // ★ 2026-12-04（D1）：从布尔改成状态机。
        //   以前只有「已连上 / 没连上」—— 「还没启动」和「断了在重连」长得一模一样，
        //   人看到「没连上」不知道该等还是该查。现在分五档，说得出是哪一档。
        `连接：${transport?.stateText ?? '未知'}` + (transport?.stateText === '断线重连中' ? '（会自动重试，不用管）' : ''),
        `档位：${DEFAULT_LEVEL}`,
        // ★ 2026-12-04（H2）：回信昵称当前值 —— 设了没设一眼看得出。
        //   设置入口现在只有 fishpal_config action=set（页面上的入口还没做）。
        `回信昵称：${cfg.replyNick ? JSON.stringify(cfg.replyNick) : '（没设 —— 对面按它本地备注显示你）'}` + (cfg.replyNick ? '（单封要改在 fishpal_send 传 nick）' : ''),
        // ★ 2026-12-02：以前是 `peer?.sas ?? '（未配对）'` —— peer 没这个字段，
        //   配对成功的人也永远看到「（未配对）」。改成从 peers 目录读存下来的确认码。
        `确认码：${getPeer(cfg, cfg.peerFp)?.sas || cfg.pairingSas || '（未配对）'}${(getPeer(cfg, cfg.peerFp)?.sas || cfg.pairingSas) ? '（手填配对的确认码，不是 SAS——防不住中途换公钥）' : ''}`,
        `密钥周期：${ps.epoch ?? '—'}（每天轮换，前一天也留着）`,
        `outbox：${ps.outbox ?? 0} 条待确认 · 已确认 ${ps.acked ?? 0} 条`,
        `限流丢弃：${ps.rateDropped ?? 0} 条`,
        `收到：${received} 条 · 拒收：${localStats.rejected} 条`,
      ];

      // ★ 2026-12-09 夜（第四轮评审 #4）：`fishpal_accept` 的参数说明写着
      //   「pairingId 来自 fishpal_status」，但 status 以前**根本不列 pending** ——
      //   多笔时用户唯一的取 id 途径是「先故意调一次 accept 触发 ambiguous 报错」。
      //   这里补上：待确认几笔、各自 id / 对面 / SAS / 多久前。
      try {
        // ★ 2026-12-09 夜（第六轮评审 #3）：status 以前对磁盘上躺着的过期文件无感。
        //   过期的被 listPending 过滤掉了，于是显示「待确认 0 笔」——而 pending/
        //   里可能还留着带临时私钥的 json，用户没有任何理由去 accept，也就永远
        //   不触发清理。这里把过期的也报出来（只报数，不删：status 是只读命令）。
        const scan = pairing.scanPending();
        const pend = scan.items.filter((x) => !x.__expired);
        if (scan.expiredIds.length) {
          lines.push(
            `⚠️ 另有 ${scan.expiredIds.length} 笔已过期（超过 1 小时，含临时私钥）—— 下次配对写盘时会自动清掉。`
          );
        }
        if (pend.length) {
          lines.push(`待确认的配对：${pend.length} 笔（用 fishpal_accept 带 pairingId 接受）`);
          for (const p of pend) {
            const atMs = Date.parse(String(p.at || ''));
            const age = Number.isFinite(atMs)
              ? `${Math.max(0, Math.round((Date.now() - atMs) / 60000))} 分钟前`
              : '时间未知';
            const sasText = typeof p.sas === 'string' && p.sas ? p.sas : '（还没应答）';
            lines.push(
              `  ${p.pairingId}  ←  ${String(p.peerFp).slice(0, 12)}…  SAS ${sasText}  （${p.role === 'requester' ? '我发起' : '对方发起'}，${age}）`
            );
          }
        }
      } catch { /* 列不出来不影响其它状态 */ }

      // ★ 2026-12-04（H5）：「最近投递」—— 以前想知道刚才那条送没送到只能翻日志。
      //   三种结果分开数：「已排队」和「投递失败」以前都只是一个 ok=false。
      try {
        const recent = recentDeliveryList(5);
        if (recent.length) {
          const tally = { delivered: 0, queued: 0, failed: 0 };
          for (const r of recentDeliveryList(50)) tally[r.outcome] = (tally[r.outcome] ?? 0) + 1;
          lines.push(
            `最近投递：已送达 ${tally.delivered} · 已排队 ${tally.queued} · 失败 ${tally.failed}（最近 50 条）`
          );
          for (const r of recent) {
            const mark = r.outcome === 'delivered' ? '✅' : r.outcome === 'queued' ? '⏳' : '❌';
            const when = String(r.at ?? '').slice(11, 19);
            const why = r.outcome === 'failed' ? ` — ${r.reason}` : '';
            lines.push(`  ${mark} ${when} ${r.type}（${String(r.from ?? '').slice(0, 10)}）${why}`);
          }
        } else {
          lines.push('最近投递：（还没有记录）');
        }
      } catch {
        lines.push('最近投递：读不出来');
      }
      // 预算（规格 10.4）：状态一眼看得到，别让人猜为什么发不出去
      try {
        const rep = budget.report({ cfg });
        const fmt = (p) => `${p.used}/${p.cap}（${(p.ratio * 100).toFixed(0)}%）`;
        const st = !rep.enabled ? '已关闭' : rep.paused ? '⏸ 手动暂停' : rep.hardStop ? '⛔ 已用光硬停' : '✅ 正常';
        lines.push(`预算：${st} · 周期 ${rep.period}`, `  业务池 ${fmt(rep.pools.biz)} · 闲聊池 ${fmt(rep.pools.chat)}`);
      } catch {
        lines.push('预算：读不出来（budget.jsonl 可能坏了）');
      }
      if (Object.keys(localStats.byCode).length) {
        lines.push('拒收分类：' + Object.entries(localStats.byCode).map(([k, v]) => `${k}×${v}`).join('，'));
      }
      if (lastProblem) lines.push(`最近问题：${lastProblem}`);
      return { text: lines.join('\n') };
    },
  }));

  // ── 一次性诊断（D3）────────────────────────────────────────────────────
  // ★ 跟 fishpal_status 的分工：status 回答「现在什么样」，diag 回答「**哪一环断了、怎么修**」。
  // ★ 铁律：这一项挂了不能带崩别的项。每个检查各自 try/catch，失败的记成 ❌ 而不是抛出去。
  tools.register(defineTool({
    name: 'fishpal_diag',
    description:
      '一次性把所有可能出问题的地方过一遍：数据目录、身份、配置、好友、配对、连接、broker 可达、密钥周期、outbox 积压、出站闸门、设置服务。每项给 ✅/⚠️/❌ 和「怎么修」。发不出去、收不到、界面打不开时先用它。',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute() {
      const rows = [];
      /** @param {'ok'|'warn'|'bad'} st */
      const add = (name, st, detail, fix) => rows.push({ name, st, detail, fix });

      const home = process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');

      // ① 数据目录
      try {
        if (!fs.existsSync(home)) {
          add('数据目录', 'bad', `不存在：${home}`, '插件首次启动会自己建；建不出来多半是权限问题');
        } else {
          const st = fs.statSync(home);
          const files = fs.readdirSync(home);
          const kb = files.reduce((n, f) => {
            try {
              const s = fs.statSync(path.join(home, f));
              return n + (s.isFile() ? s.size : 0);
            } catch {
              return n;
            }
          }, 0);
          // Windows 上 stat.mode 的 0o777 位没有意义（它不影响谁能访问 ——
          // 那是 ACL 说了算），显示成「666」会被懂行的人读成「谁都能写」，
          // 是假的。所以分平台：非 Windows 才显示真正的权限位。
          const perm = process.platform === 'win32'
            ? 'Windows ACL（mode 位不生效）'
            : '权限 ' + (st.mode & 0o777).toString(8);
          add('数据目录', 'ok', `${home}（${files.length} 个文件，${(kb / 1024).toFixed(1)} KB，${perm}）`);
        }
      } catch (e) {
        add('数据目录', 'bad', `读不了：${e?.message || e}`, '检查目录权限；Windows 上别放在被同步盘占用的位置');
      }

      // ② 身份
      try {
        add('身份', 'ok', `${cfg.me}（${identity.id}）`);
      } catch (e) {
        add('身份', 'bad', `读不出来：${e?.message || e}`, '删掉 identity.json 会重新生成，但**旧身份配过对就再也认不回来了**，先备份');
      }

      // ③ 配置
      try {
        add('配置', 'ok', `broker=${cfg.broker} · 档位=${DEFAULT_LEVEL}${cfg.locked ? ' · 已锁' : ''}`);
      } catch (e) {
        add('配置', 'bad', `读不出来：${e?.message || e}`, 'config.json 坏了会回退 .bak；两个都坏就得重新配');
      }

      // ④ 好友
      try {
        const list = friends.listFriends ? friends.listFriends() : [];
        const hidden = list.filter((f) => f.hidden).length;
        const blocked = list.filter((f) => f.blocked).length;
        add(
          '好友',
          'ok',
          `${list.length} 位${hidden ? `（收起 ${hidden}）` : ''}${blocked ? `（拉黑 ${blocked}）` : ''}`,
        );
      } catch (e) {
        add('好友', 'warn', `读不出来：${e?.message || e}`, 'friends.json 坏了会回退 .bak');
      }

      // ⑤ 配对
      // ★ 2026-11-28 修：原来写的是 `!!(cfg.peerFp && cfg.peer)` ——
      //   它要求对面**有名字**才算配对，可 `peerName` 是可选参数，不填就是空的。
      //   于是配对明明成功、密钥都在，diag 却一直报「还没配对」，
      //   还顺带让下面的「连接」判断降级成 warn。
      //   配没配对是 **isPaired(cfg)** 说了算（它看 peerFp + 两个公钥），名字只是显示用。
      const paired = isPaired(cfg);
      const peerLabel = cfg.peer || '（未命名）';
      add(
        '配对',
        paired ? 'ok' : 'warn',
        paired ? `对面：${peerLabel}（${cfg.peerFp}）` : '还没配对',
        paired ? '' : '用 fishpal_id 拿自己的配对材料，跟对面互换后 fishpal_pair',
      );

      // ⑥ 连接
      const connected = !!transport?.connected;
      add(
        '连接',
        connected ? 'ok' : paired ? 'bad' : 'warn',
        connected ? '已连上 broker' : '没连上',
        connected
          ? ''
          : paired
            ? '看下面的 broker 可达；连上会自己重试（4 秒一次），不用手动重启'
            : '没配对不连 broker 是正常的',
      );

      // ⑦ broker 可达（真去连一下 TCP，不只看 client.connected）
      let host = '';
      let port = 0;
      try {
        const u = new URL(String(cfg.broker));
        host = u.hostname;
        port = Number(u.port) || (u.protocol === 'wss:' || u.protocol === 'https:' ? 443 : u.protocol === 'mqtts:' ? 8883 : 1883);
      } catch {
        add('broker 可达', 'bad', `broker 地址解析不了：${cfg.broker}`, '要写完整 URL，比如 mqtt://broker.emqx.io:1883 或 wss://xxx:8084/mqtt');
      }
      if (host) {
        const r = await new Promise((resolve) => {
          const sock = net.createConnection({ host, port });
          let done = false;
          const finish = (v) => {
            if (done) return;
            done = true;
            try {
              sock.destroy();
            } catch (e) { swallow('index.js:4188', e); /* ignore */ }
            resolve(v);
          };
          sock.setTimeout(3000);
          sock.once('connect', () => finish({ ok: true }));
          sock.once('timeout', () => finish({ ok: false, why: '连接超时 3000ms' }));
          sock.once('error', (e) => finish({ ok: false, why: e?.code || e?.message || String(e) }));
        });
        add(
          'broker 可达',
          r.ok ? 'ok' : 'bad',
          r.ok ? `${host}:${port} TCP 通` : `${host}:${port} 连不上（${r.why}）`,
          r.ok ? '' : '① 先确认没被墙 / 代理拦 ② 换个公共 broker 试 ③ 公司网络封 1883 就换 wss 8084',
        );
      }

      // ⑧ 密钥周期
      try {
        const ps = peer?.stats?.() ?? {};
        add(
          '密钥周期',
          ps.epoch ? 'ok' : 'warn',
          ps.epoch ? `epoch=${ps.epoch}（每天轮换，前一天也留着）` : '还没有（未配对时不生成）',
          '',
        );
      } catch (e) {
        add('密钥周期', 'warn', `读不出来：${e?.message || e}`, '');
      }

      // ⑨ outbox 积压
      try {
        const ps = peer?.stats?.() ?? {};
        const pend = Number(ps.outbox) || 0;
        add(
          'outbox',
          pend === 0 ? 'ok' : pend < 10 ? 'warn' : 'bad',
          `${pend} 条待确认 · 已确认 ${ps.acked ?? 0} 条`,
          pend === 0
            ? ''
            : pend < 10
              ? '对面可能没在线，回来会自动补投'
              : '积压太多：多半是长时间连不上，先修上面的「broker 可达」',
        );
      } catch (e) {
        add('outbox', 'warn', `读不出来：${e?.message || e}`, '');
      }

      // ⑩ 出站闸门（配额 / 熔断 / 只读 / 预算）
      try {
        const ls = loop.status ? loop.status({ cfg }) : null;
        const parts = [];
        let st = 'ok';
        if (ls) {
          if (ls.readonly) {
            parts.push('全局只读已开');
            st = 'warn';
          }
          if (ls.cooled) {
            parts.push('对话熔断中');
            st = 'warn';
          }
          if (ls.dead > 0) {
            parts.push(`${ls.dead} 条进死信`);
            st = 'warn';
          }
          if (!parts.length) parts.push('正常');
        }
        const rep = budget.report({ cfg });
        const bst = !rep.enabled ? '预算关' : rep.hardStop ? '预算是硬停状态' : rep.paused ? '预算手动暂停' : '预算正常';
        if (rep.enabled && (rep.hardStop || rep.paused)) st = 'warn';
        add('出站闸门', st, `${parts.join(' / ')} · ${bst}`, st === 'warn' ? 'fishpal_loop show / fishpal_budget show 能看细节并解除' : '');
      } catch (e) {
        add('出站闸门', 'warn', `读不出来：${e?.message || e}`, 'loop.jsonl / budget.jsonl 可能坏了');
      }

      // ⑪ 设置服务（界面能不能打开）
      const portNow = settingsServer?.port;
      add(
        '设置服务',
        portNow ? 'ok' : 'warn',
        portNow ? `已起：http://127.0.0.1:${portNow}/ui` : '没起来（UI 会退回复制命令）',
        portNow ? '' : `端口 ${settingsPort} 可能被占了：netstat -ano | findstr ${settingsPort}`,
      );

      // ⑫ 版本（有没有新版）
      // ★ 只在这里查，不做常驻轮询：diag 是主人主动跑的，多花一次网络请求可以接受；
      //   插件自己在后台定时打 npm 是不礼貌的，也不该在断网时反复失败。
      // ★ 查不到 **不是故障** —— 离线环境本来就查不了。所以报 ok，但 detail 必须写清
      //   「没查到」而不是「已是最新」，否则用户会以为自己在最新版上。
      try {
        const pkgPath = new URL('../package.json', import.meta.url);
        const mine = String(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '?');
        let latest = '';
        try {
          const r = await fetch('https://registry.npmjs.org/dsh-fishpal/latest', {
            signal: AbortSignal.timeout(3000),
            headers: { accept: 'application/json' },
          });
          if (r.ok) latest = String((await r.json())?.version || '');
        } catch {
          latest = '';
        }
        const cmp = (a, b) => {
          const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
          const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
          for (let i = 0; i < 3; i++) {
            const d = (pa[i] || 0) - (pb[i] || 0);
            if (d) return d;
          }
          return 0;
        };
        if (!latest) {
          add('版本', 'ok', `本地 ${mine}（没查到最新版：离线或 npm 不通）`, '');
        } else if (cmp(latest, mine) > 0) {
          add('版本', 'warn', `本地 ${mine} → 最新 ${latest}`, '升级：dsh plugin --profile web add dsh-fishpal（先重启 DSH）');
        } else {
          add('版本', 'ok', `${mine}（已是最新）`, '');
        }
      } catch (e) {
        add('版本', 'warn', `读不出来：${e?.message || e}`, 'package.json 可能坏了；重装一次插件');
      }

      // ── 被吞掉的错误（2026-12-09 外部评审 #1）──────────────────────────
      // 全库 100+ 处 catch 只记不叫。这里把「到底吞了什么」摆出来 ——
      // 没有这一项，swallowedStats() 就是个没人读的内存 Map。
      try {
        const st = swallowedStats();
        const where = st.where || {};
        const keys = Object.keys(where);
        const total = st.total || 0;
        const file = path.join(home, 'swallowed.jsonl');
        let fileNote = '';
        try {
          const fst = fs.statSync(file);
          fileNote = `；${file} ${(fst.size / 1024).toFixed(1)} KB`;
        } catch {
          fileNote = total > 0 ? `；${file} 还没写出来（落盘目录没设上？）` : '';
        }
        if (!total) {
          add('被吞的错误', 'ok', `进程起来后一处都没吞过${fileNote}`);
        } else {
          const top = keys
            .slice(0, 6)
            .map((k) => {
              const codes = Object.entries(where[k] || {})
                .map(([c, n]) => `${c}×${n}`)
                .join(',');
              return `${k}（${codes}）`;
            })
            .join('；');
          const more = keys.length > 6 ? ` 等 ${keys.length} 处` : '';
          add(
            '被吞的错误',
            'warn',
            `共 ${total} 次${st.dropped ? `（另有 ${st.dropped} 次连记录都失败）` : ''}：${top}${more}${fileNote}`,
            '这些都是故意吞的，吞掉不代表出错；但 EACCES/EBUSY 占多数时说明有东西在抢文件或没权限',
          );
        }
      } catch (e) {
        add('被吞的错误', 'warn', `读不出来：${e?.message || e}`, 'swallow.js 可能没加载成功');
      }

      // ── 汇总 ──────────────────────────────────────────────────────────
      const bad = rows.filter((r) => r.st === 'bad').length;
      const warn = rows.filter((r) => r.st === 'warn').length;
      const icon = (s) => (s === 'ok' ? '✅' : s === 'warn' ? '⚠️' : '❌');
      const lines = [`fishpal 诊断：${rows.length} 项，❌ ${bad} · ⚠️ ${warn} · ✅ ${rows.length - bad - warn}`, ''];
      for (const r of rows) {
        lines.push(`${icon(r.st)} ${r.name}：${r.detail}`);
        if (r.fix) lines.push(`   → ${r.fix}`);
      }
      if (bad === 0 && warn === 0) lines.push('', '全都是绿的。');
      else if (bad === 0) lines.push('', '没有硬故障，⚠️ 那几项可以看情况。');
      else lines.push('', `有 ${bad} 项硬故障，按 → 后面的提示修；修完再跑一次 fishpal_diag。`);

      return { ok: bad === 0, text: lines.join('\n') };
    },
  }));

  // ── 出站闸门：配额 / 熔断 / 死信 / 只读（规格 10.1-10.6）────────────────
  tools.register(defineTool({
    name: 'fishpal_loop',
    description:
      '出站闸门的状态与调整：配额用了多少、冷却还剩多久、死信里有什么。action=show 看状态（默认）；action=uncool 手动解除对话熔断（轮次清零）；action=dead 看死信原文；action=clear-dead 清空死信；action=readonly 开关全局只读（on/off）。',
    parameters: {
      action: {
        type: 'string',
        description: 'show（默认）/ uncool / dead / clear-dead / readonly',
        enum: ['show', 'uncool', 'dead', 'clear-dead', 'readonly'],
        required: false,
      },
      on: { type: 'boolean', description: 'action=readonly 时：true 开 / false 关', required: false },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args = {}) {
      const action = String(args.action ?? 'show');
      if (!isPaired(cfg)) return { ok: false, text: '还没配对，没有好友的闸门状态可看。' };

      if (action === 'uncool') {
        loop.clearCooldown({ peerFp: cfg.peerFp });
        audit.audit({ peer: cfg.peerFp, action: audit.AUDIT_ACTION.COOLDOWN_CLEAR });
        return { ok: true, text: '已解除对话熔断，轮次清零，可以继续聊了。如果又变成原地打转，会自动重新熔断。' };
      }

      if (action === 'readonly') {
        const on = args.on === true;
        const now = loop.setReadonly(on);
        audit.audit({ peer: cfg.peerFp, action: now ? 'readonly_on' : 'readonly_off' });
        return {
          ok: true,
          text: now
            ? '全局只读已打开：所有出站直接拦（E_READONLY_MODE），只收不发。跟预算暂停、保护模式是三个独立开关。'
            : '全局只读已关闭，可以发了。',
        };
      }

      if (action === 'dead') {
        const list = loop.listDead({ peerFp: cfg.peerFp });
        if (!list.length) return { ok: true, text: '死信区是空的。' };
        const lines = [`死信区 ${list.length} 条（**没丢，原文在**）：`, ''];
        for (const d of list.slice(-20)) {
          lines.push(`· [${d.reason}] ${new Date(d.at).toLocaleString('zh-CN')}`);
          lines.push(`  ${String(d.text || '').slice(0, 120)}`);
        }
        return { ok: true, text: lines.join('\n') };
      }

      if (action === 'clear-dead') {
        const n = loop.clearDead({ peerFp: cfg.peerFp });
        return { ok: true, text: `清掉了 ${n} 条死信。` };
      }

      // show
      const r = loop.report({ cfg, peerFp: cfg.peerFp });
      const lines = [
        `只读模式：${r.readonly ? '开' : '关'}`,
        `主动闲聊：${r.proactiveChat ? '允许' : '不允许（只被动应答）'}`,
        `往返轮次：${r.roundTrips}`,
        `滑窗配额：${r.quotaUsed}/${r.quotaMax}（5 分钟内）`,
        `排队：${r.queueLen}/${r.queueMax} · 死信：${r.deadLen}`,
        `冷却：${r.cooling ? `是，还剩 ${Math.floor(r.cooldownLeftSec / 60)} 分 ${r.cooldownLeftSec % 60} 秒` : '否'}`,
        `循环检测命中：${r.loopHits} 次 · 被抑制出站：${r.suppressed} 条`,
      ];
      return { ok: true, text: lines.join('\n') };
    },
  }));

  // ── 安全解绑（规格 3.5）────────────────────────────────────────────────
  tools.register(defineTool({
    name: 'fishpal_unpair',
    description:
      '安全解绑：签名 unpair 报文切断信任关系。信任重置 stranger、保护模式重新打开、历史记录全保留（不删）。跟"拉黑"不同——拉黑只是拒收，解绑是断交。',
    parameters: {
      reason: { type: 'string', description: '可选：解绑原因，会记进 audit' },
      local_only: { type: 'boolean', description: 'true = 只断本地不动对方（默认 false，会通知对面）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      if (!isPaired(cfg)) return { ok: false, text: '本来就没配对，不用解绑。' };
      const reason = String(args.reason ?? '').slice(0, 200);

      // 先发 unpair 报文（对面要能收到才知道）
      if (args.local_only !== true && peer) {
        try {
          await peer.send({ type: 'unpair', text: unpair.buildUnpairText(reason) });
        } catch (err) {
          log(`解绑报文没发出去（继续本地解绑）：${err?.message ?? err}`);
        }
      }

      const r = unpair.finishUnpair({ reason });
      if (!r.ok) return { ok: false, text: r.error };

      audit.audit({ action: 'unpair', peer: r.peerFp, categories: ['outbound', 'local'], meta: r.auditMaterial });

      // 停了传输：topic 没意义了
      try {
        transport?.stop?.();
      } catch (e) { swallow('index.js:4434', e); /* 停不掉不算错 */ }
      transport = null;
      peer = null;

      return {
        ok: true,
        text: [
          `解绑完成：${r.peerFp}`,
          `· 信任已重置为 stranger，保护模式重新打开`,
          `· 配置里的对端身份已清空`,
          `· 历史聊天记录**全部保留**（解绑不是销毁）`,
          args.local_only === true ? '· 只处理了本地（没通知对面）' : '· 已发 unpair 通知对面',
        ].join('\n'),
      };
    },
  }));

  // ── 消息撤回（规格 5.7）─────────────────────────────────────────────────
  tools.register(defineTool({
    name: 'fishpal_recall',
    description:
      '撤回一条自己发的消息。★ 硬规则：只能撤自己发的、对端**尚未同意阅读**的。一旦对面主人读了，撤回窗口永久关闭——撤回不是编辑权，不能篡改已发生的事。',
    parameters: {
      message_id: { type: 'string', required: true, description: '要撤回的消息 id（本机 mailbox 里那条 out 的 message.id）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      if (!isPaired(cfg) || !peer) return { ok: false, text: '还没配对或没连上。' };
      const id = String(args.message_id ?? '').trim();
      if (!id) return { ok: false, text: '要给 message_id。' };

      const can = recall.canRecall(id);
      if (!can.ok) return { ok: false, text: `撤不了：${can.detail}（${can.code}）` };

      recall.markRecallPending(id);
      try {
        const m = await peer.send({ type: 'recall', text: 'request', replyTo: id });
        audit.audit({ action: 'recall', peer: cfg.peerFp, categories: ['outbound'] });
        return { ok: true, text: `撤回请求已发出（seq=${m.seq}）。等对面回执——如果他读过了，会回 refused。` };
      } catch (err) {
        recall.applyRecallReceipt({ type: 'recall', reply_to: id, text: 'missing' }); // 复位 pending
        return { ok: false, text: `撤回请求没发出去：${err?.message ?? err}` };
      }
    },
  }));

  // ── 漂流瓶：鱼自己起草，主人放行才发 ─────────────────────────────
  // ★ 这就是「怎么让鱼主动用漂流瓶」的答案：以前只有界面能写瓶子，
  //   鱼根本没有入口 —— 工具表里没有它，它当然不会用。
  // ★ 起草 ≠ 发送。写完进草稿箱，界面上由主人放行或丢弃。
  //   收件人不在这一刻定 —— 漂流瓶是匿名投递，发给谁由放行的人选。
  tools.register(defineTool({
    name: 'fishpal_bottle',
    description:
      '写一只漂流瓶。★ 这是「不用直接发消息、也能跟人搭话」的那条路 —— ' +
      '想说的话先写成瓶子存进草稿箱，主人在界面上看过、点了放行，才会真的发出去。\n' +
      '什么时候用：有句话想说但不确定该不该发、想留个念想、或者只是想被人捡到。\n' +
      '★ 起草不是发送：你写完只是进了草稿箱，主人可以放行也可以丢掉。' +
      '想改内容就跟主人说，自己重新写一只 —— 界面上的瓶子是只读的，改不了。\n' +
      '★ 收件人不在这里定：漂流瓶是匿名投递，发给谁由放行的人选。\n' +
      '★ 想交朋友：可以把「想加我，去 XX 群找我的主人」这类话写进瓶子正文，' +
      '再打开 showNick 带上你在那个群里的昵称 —— 对面就知道去哪儿找你。' +
      '这是公开群号，写进去没关系；但**先说给主人听**，别自己替主人决定。\n' +
      '★ 回一只收到的瓶子：填 replyTo（那只瓶子在隔离区的 id）。回信是**单条临时通道**——' +
      '一只瓶子只能说一句，发出去通道就关，而且回信里不许写任何联系方式。' +
      '想长期聊，得走配对。',
    parameters: {
      text: { type: 'string', required: true, description: '瓶子里的话（最多 500 字）；回信最多 300 字' },
      replyTo: {
        type: 'string',
        description:
          '回一只收到过的瓶子：填那只瓶子在隔离区里的 id（fishpal_review list 里看得到）。不回就留空 = 写新瓶子',
      },
      showNick: { type: 'boolean', description: '带上你在 QQ 群里的昵称（默认不带）' },
      qqNick: { type: 'string', description: 'showNick 为 true 时的昵称' },
      enableLocate: { type: 'boolean', description: '允许捡到的人知道你在哪个城市（默认不允许，和昵称是两件事）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      // ★ 回一只：单条临时通道。一只瓶子只能说一句，说完通道永久关闭。
      const replyTo = String(args.replyTo ?? '').trim();
      if (replyTo) {
        const r = doReplyDraft(replyTo, args.text);
        if (!r.ok) return { ok: false, text: `回信没写成：${r.error}` };
        // ★ 2026-11-29 用户问「其他审批通道打回也是这样吗」—— 回信这条原来是漏的：
        //   以前只把意见存盘，鱼不主动读就永远不知道。跟漂流瓶同一个毛病、同一套解法。
        const replyRejectBlock = bottle.formatReplyRejectHint(
          bottle.listRejectedReplies(dataDir(), { limit: 3 }),
        );
        return {
          ok: true,
          text:
            '回信进草稿箱了，主人在面板上点「放行回信」才会真的发出去。\n' +
            '★ 发出去之后这只瓶子的通道就关了 —— 一只瓶子只说一句，没有第二句。\n' +
            '★ 回信里不能写联系方式（手机 / QQ / 邮箱 / 链接），会被拦。想长期聊就得走配对。' +
            replyRejectBlock,
        };
      }
      const r = bottle.createDraft(dataDir(), {
        text: args.text,
        enableLocate: args.enableLocate === true,
        qqNick: args.showNick === true ? String(args.qqNick ?? '').trim() : '',
      });
      if (!r.ok) return { ok: false, text: `瓶子没写成：${r.error}` };
      const n = bottle.listDrafts(dataDir()).length;
      // ★ 2026-11-29 用户：「打回要投到正在做的那边。」
      //   插件拿不到调用方的 sessionId（DSH tool context 不传，见 fishpal_send 那段注释），
      //   所以「精确投给写这只瓶子的那个会话」做不到。
      //   改成不靠投递：**每次碰瓶子都先把被打回的草稿和主人原话摆出来** ——
      //   鱼不管在哪个窗口动手，一碰就看见，这就是它能做到的「回到正在做的那边」。
      const rejectBlock = bottle.formatRejectHint(
        bottle.listRejectedDrafts(dataDir(), { limit: 3 }),
      );
      return {
        ok: true,
        text:
          `瓶子写好了，进草稿箱了（现在箱子里 ${n} 只）。\n` +
          '它还没有发出去 —— 要等主人在面板上点「放行」。\n' +
          '想改内容就再写一只（旧的可以不管），界面上的瓶子是只读的，改不了。' +
          rejectBlock,
      };
    },
  }));

  // ── 密钥导出 / 导入（规格 3.6）──────────────────────────────────────────
  tools.register(defineTool({
    name: 'fishpal_backup',
    description:
      '密钥加密备份。action=export 用密码加密导出（scrypt + AES-256-GCM + SHA256 校验）；action=import 校验并导入。★ 私钥泄露 = 别人能冒充你这条鱼，密码和备份文件都要保管好。',
    parameters: {
      action: { type: 'string', required: true, description: 'export / import / verify' },
      password: { type: 'string', description: 'export / import 时的密码（至少 8 位，只走内存不落盘）' },
      file: { type: 'string', description: 'import / verify 时的备份文件路径' },
      out: { type: 'string', description: 'export 时写到哪个文件（默认桌面）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const action = String(args.action ?? '').toLowerCase();

      if (action === 'export') {
        const r = backup.exportBackup({ password: args.password });
        if (!r.ok) return { ok: false, text: `导出失败：${r.error}` };
        const outPath =
          args.out || path.join(os.homedir(), 'Desktop', `fishpal-backup-${r.fp.slice(3, 11)}-${Date.now()}.json`);
        try {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, JSON.stringify(r.backup, null, 2));
          try {
            fs.chmodSync(outPath, 0o600);
          } catch (e) { swallow('index.js:4594', e); /* Windows 上尽力而为 */ }
        } catch (err) {
          return { ok: false, text: `写文件失败：${err?.message ?? err}` };
        }
        audit.audit({ action: 'backup_export', peer: r.fp, categories: ['key'] });
        return {
          ok: true,
          text: [
            `导出成功：${outPath}`,
            `· 身份 ${r.fp}`,
            `· 包里有你的私钥——**被谁拿到谁就能冒充你**`,
            `· 密码只在你脑子里，丢了谁也救不回来`,
            `· 导入前会先验 SHA256，被改过的包会被拒`,
          ].join('\n'),
        };
      }

      if (action === 'import' || action === 'verify') {
        const file = String(args.file ?? '').trim();
        if (!file) return { ok: false, text: '要给 file（备份文件路径）。' };
        let raw;
        try {
          raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (err) {
          return { ok: false, text: `读不了这个文件：${err?.message ?? err}` };
        }

        const shape = backup.verifyBackupShape(raw);
        if (!shape.ok) {
          audit.audit({ action: 'backup_reject', peer: null, categories: ['key', 'tampered'] });
          return { ok: false, text: `拒绝导入：${shape.error}` };
        }

        if (action === 'verify') {
          return {
            ok: true,
            text: [
              `包是完整的。`,
              `· 身份 ${shape.fp}`,
              `· 导出时间 ${shape.exportedAt}`,
              `· SHA256 对得上，没被改过`,
              shape.hasSignature ? `· 带签名` : `· 没有签名（旧版本导出的）`,
              `（verify 不碰密码、不写盘）`,
            ].join('\n'),
          };
        }

        const dec = backup.decryptBackup(raw, args.password);
        if (!dec.ok) {
          audit.audit({ action: 'backup_import_fail', peer: shape.fp, categories: ['key'] });
          return { ok: false, text: `导入失败：${dec.error}` };
        }

        const inst = backup.installIdentity(dec.identity);
        if (!inst.ok) return { ok: false, text: `写入失败：${inst.error}` };
        audit.audit({ action: 'backup_import', peer: inst.fp, categories: ['key'] });
        return {
          ok: true,
          text: [
            `导入完成：身份现在是 ${inst.fp}`,
            inst.backedUpOldPath ? `· 旧身份备份在 ${inst.backedUpOldPath}（要退回来就用它）` : `· 本机原来没有身份`,
            `· **重启 DSH 才生效**（身份在插件加载时读进内存）`,
            `· 如果这个身份配过对，config 里的 peerFp 还是旧的——要重新配对或手动改`,
          ].join('\n'),
        };
      }

      return { ok: false, text: `action 只认 export / import / verify，收到 ${action}` };
    },
  }));

  // ── 好友抽屉写操作（规格 11.3）──────────────────────────────────────────
  tools.register(defineTool({
    name: 'fishpal_friend',
    description:
      '好友抽屉的写操作。action=list 列表；action=set 改设置（备注名/信任级别/档位/隐私清单/置顶/静音/软删/拉黑/解熔断）。★ 软删 ≠ 拉黑 ≠ 解绑：软删只是从列表收起，拉黑是拒收，解绑是断交。★ 按 fp 改任意好友；只改「当前配对的那一条」用 fishpal_trust。',
    parameters: {
      action: { type: 'string', description: 'list / set（默认 list）' },
      fp: { type: 'string', description: 'set 时：好友 fingerprint' },
      alias: { type: 'string', description: 'set 时：备注名' },
      trust_level: { type: 'string', description: 'set 时：stranger / trusted' },
      level: { type: 'string', description: 'set 时：chat-only / advise' },
      pinned: { type: 'boolean', description: 'set 时：置顶' },
      muted: { type: 'boolean', description: 'set 时：静音' },
      hidden: { type: 'boolean', description: 'set 时：软删（从列表收起，不删数据）' },
      blocked: { type: 'boolean', description: 'set 时：拉黑（拒收）' },
      privacy_list: { type: 'array', items: { type: 'string' }, description: 'set 时：这个好友的独立隐私清单' },
      clear_cooldown: { type: 'boolean', description: 'set 时：true = 手动解除熔断冷却' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const action = String(args.action ?? 'list').toLowerCase();

      if (action === 'list') {
        const list = friends.listFriends({ includeHidden: true });
        if (!list.length) return { ok: true, text: '一个好友都没有（还没配过对）。' };
        const lines = list.map((f) => {
          const tags = [];
          if (f.trustLevel === 'trusted') tags.push('信任');
          else tags.push('陌生人(保护模式)');
          if (f.level) tags.push(f.level);
          if (f.pinned) tags.push('置顶');
          if (f.muted) tags.push('静音');
          if (f.hidden) tags.push('已收起');
          if (f.blocked) tags.push('拉黑');
          if (f.privacyList.length) tags.push(`隐私 ${f.privacyList.length} 条`);
          return `${f.alias || f.fp.slice(0, 12) + '…'}  [${tags.join(' · ')}]\n    ${f.fp}`;
        });
        return { ok: true, text: `共 ${list.length} 个好友：\n\n${lines.join('\n\n')}` };
      }

      if (action !== 'set') return { ok: false, text: `action 只认 list / set，收到 ${action}` };
      const fp = String(args.fp ?? '').trim();
      if (!fp) return { ok: false, text: 'set 要给 fp（用 action=list 看有哪些）。' };

      const patch = {};
      if (args.alias !== undefined) patch.alias = args.alias;
      if (args.trust_level !== undefined) patch.trustLevel = args.trust_level;
      if (args.level !== undefined) patch.level = args.level || null;
      if (args.pinned !== undefined) patch.pinned = args.pinned;
      if (args.muted !== undefined) patch.muted = args.muted;
      if (args.hidden !== undefined) patch.hidden = args.hidden;
      if (args.blocked !== undefined) patch.blocked = args.blocked;
      if (args.privacy_list !== undefined) patch.privacyList = args.privacy_list;

      if (!Object.keys(patch).length && args.clear_cooldown !== true) {
        return { ok: false, text: '什么都没改——要给至少一个字段。' };
      }

      let changed = [];
      if (Object.keys(patch).length) {
        const r = friends.updateFriend(fp, patch);
        if (!r.ok) return { ok: false, text: `改不了：${r.error}` };
        changed = r.changed;
        audit.audit({ action: 'friend_set', peer: fp, categories: changed });
      }

      if (args.clear_cooldown === true) {
        loop.clearCooldown({ peerFp: fp });
        changed.push('冷却已解除');
        audit.audit({ action: 'cooldown_clear', peer: fp, categories: ['manual'] });
      }

      return {
        ok: true,
        text: changed.length ? `改好了：${changed.join(', ')}` : '没有实际变化（值本来就是这样）。',
      };
    },
  }));

  // ── thread 管理（规格 6.2）──────────────────────────────────────────────
  tools.register(defineTool({
    name: 'fishpal_thread',
    description:
      'thread_id 路由管理。list 看所有线程；bind 把某个 thread 绑到指定会话（这样对面的 answer 回来能投到那儿）；archive 标记线程已归档（之后来信转 unroutable）。',
    parameters: {
      action: { type: 'string', description: 'list / bind / archive / unroutable / clear-unroutable（默认 list）' },
      thread_id: { type: 'string', description: 'bind / archive 时的 thread id' },
      session_id: { type: 'string', description: 'bind 时要绑的会话 id' },
      note: { type: 'string', description: 'bind 时可留一句说明' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const action = String(args.action ?? 'list').toLowerCase();

      if (action === 'list') {
        const list = router.listThreads();
        if (!list.length) return { ok: true, text: '还没有登记过 thread。fishpal_send 带 thread_id 时会自动登记。' };
        const lines = list.map((t) => {
          const bound = t.sessionId ? `→ 会话 ${t.sessionId}` : '（未绑定会话，来信会转 unroutable）';
          return `${t.threadId}\n    ${t.status} · ${bound}\n    最后活动 ${t.lastAt}`;
        });
        return { ok: true, text: `共 ${list.length} 个线程：\n\n${lines.join('\n\n')}` };
      }

      if (action === 'bind') {
        const tid = String(args.thread_id ?? '').trim();
        if (!tid) return { ok: false, text: 'bind 要给 thread_id。' };
        const r = router.registerThread(tid, { sessionId: String(args.session_id ?? '').trim() || null, note: args.note });
        if (!r.ok) return { ok: false, text: r.error };
        audit.audit({ action: 'thread_bind', peer: null, categories: [tid] });
        return { ok: true, text: `绑好了：${tid} → ${r.thread.sessionId ?? '（没给会话 id，仍然会转 unroutable）'}` };
      }

      if (action === 'archive') {
        const tid = String(args.thread_id ?? '').trim();
        if (!tid) return { ok: false, text: 'archive 要给 thread_id。' };
        const r = router.markThread(tid, router.THREAD_STATE.ARCHIVED);
        if (!r.ok) return { ok: false, text: r.error };
        return { ok: true, text: `已标记归档：${tid}（之后带这个 thread 的来信会转 unroutable，不会投进黑洞）` };
      }

      if (action === 'unroutable') {
        const rows = router.listUnroutable();
        if (!rows.length) return { ok: true, text: 'unroutable 信箱是空的。' };
        const lines = rows.map((r) => `[${r.at}] ${r.type} from=${String(r.from).slice(0, 12)}… thread=${r.thread_id ?? '—'}\n  ${r.reason}\n  ${String(r.text).slice(0, 100)}`);
        return { ok: true, text: `unroutable 共 ${rows.length} 条：\n\n${lines.join('\n\n')}` };
      }

      if (action === 'clear-unroutable') {
        const r = router.clearUnroutable();
        return r.ok ? { ok: true, text: 'unroutable 已清空。' } : { ok: false, text: r.error };
      }

      return { ok: false, text: `action 只认 list / bind / archive / unroutable / clear-unroutable` };
    },
  }));

  // ── 待回答的问题（A4）─────────────────────────────────────────────────
  // ★ 2026-12-04 立。岸的原话：「能知道有会话去问的问题」。
  //   一条 question 投进某个会话就完事了 —— 会话一轮换（每 20 轮一个新会话），
  //   或者那一轮没顾上答，这条问题就沉进历史，翻都翻不出来。
  //   这里把「谁问了、问了什么、答了没有」摆出来，让「还欠着谁一句回答」看得见。
  tools.register(defineTool({
    name: 'fishpal_questions',
    description:
      '看还欠着谁的回答。list（默认）列出没答过的问题，按时间从新到旧；answered 看最近答过的。' +
      '「答了」的判定只有一条：你发过一条 answer，而它的 reply_to 等于那条问题的 id。' +
      '在别处顺口提一句不算答。',
    parameters: {
      action: { type: 'string', description: 'list（没答的，默认）/ answered（答过的）/ stats（统计）' },
      limit: { type: 'number', description: '最多几条，默认 20' },
      days: { type: 'number', description: '只看最近几天内问的，默认 7' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const action = String(args.action ?? 'list').toLowerCase();
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 20));
      const days = Math.max(1, Math.min(365, Number(args.days) || 7));
      const dir = dataDir();

      if (action === 'stats') {
        const s = pendingQ.inspect(dir);
        return {
          ok: true,
          text: `待答清单共 ${s.count} 条：还欠着 ${s.open} 条，已答 ${s.answered} 条。`,
        };
      }

      if (action === 'answered') {
        const rows = pendingQ.listAnswered(dir, { limit });
        if (!rows.length) return { ok: true, text: '还没有答过的问题记录。' };
        const lines = rows.map((r) => {
          const who = r.fromName || String(r.from ?? '?').slice(0, 12);
          return `${who} · 答于 ${new Date(r.answeredAt).toLocaleString('zh-CN')}\n  ${r.text.slice(0, 120)}`;
        });
        return { ok: true, text: `最近答过的 ${rows.length} 条：\n\n${lines.join('\n\n')}` };
      }

      const rows = pendingQ.listOpen(dir, { limit, maxAgeMs: days * 24 * 3600_000 });
      if (!rows.length) {
        return { ok: true, text: `最近 ${days} 天没有欠着的问题 —— 谁问的都答完了。` };
      }
      const lines = rows.map((r) => {
        const who = r.fromName || String(r.from ?? '?').slice(0, 12);
        const when = new Date(r.at).toLocaleString('zh-CN');
        return `${who} · ${when}\n  ${r.text.slice(0, 160)}\n  id=${String(r.id).slice(0, 8)}${r.threadId ? ` thread=${r.threadId}` : ''}`;
      });
      return {
        ok: true,
        text: `还欠着 ${rows.length} 条回答（最近 ${days} 天内）：\n\n${lines.join('\n\n')}\n\n回的时候用 fishpal_send，type=answer、reply_to 填那条 id —— 发出去才会自动销账。`,
      };
    },
  }));

  /**
   * 走 room.agentFor 把一条投进「鱼和鱼」那个会话。
   *
   * ★ 2026-12-01 用户：「收下那个漂流瓶之后，根本没有丢到那个鱼和鱼工作区的会话里面。
   *   而且就算丢了，也可能不是正在用的。」
   *
   *   根因：doReview 走的是 inject() → pickAgent()，它只认两样东西 ——
   *   ① roomState.sessionId（官房 id，可能指向已归档的旧会话）
   *   ② lastAgent（只在**某个会话触发过插件**时才更新，用户此刻开着的窗口未必碰过）
   *   两样都落空就返回 null → 入队攒着 → 等一个可能永远不来的「房间就绪」。
   *
   *   而 room.agentFor 里早就有完整判据：检查归档 / 把主人说过话的会话让回去 /
   *   跳过空会话 / 满轮或快满就换 / 从 state.ours 里捞还活着的来复用。
   *   这里直接走它 —— 拿不到就**明确报错**，不攒（瓶子是此刻就要看的，攒着等于丢）。
   *
   * @returns {{ ok: boolean, sid?: string, reason?: string, fallback?: boolean }}
   *   fallback=true 表示这台宿主根本没有房间能力，调用方可以退回老的 inject()。
   */
  /**
   * 给刚换上的新会话准备一份接棒摘要。
   *
   * ★ 2026-12-01 用户：「所有投入都投到一个会话里…这个会话快满了就自动换。1机。也会做好交接。」
   * ★ 查实：`room.buildHandoff` 早就写好了，但**全库只有定义、从来没有人调用** ——
   *   轮换一直在发生，交接一直是空的，新会话接棒时对之前的事一无所知。
   * ★ 为什么在这一层补：摘要要的东西（好友、最近的来往）在这层手里，
   *   room 那层只管会话生命周期，不该知道社交内容。
   * ★ 失败不影响投递：摘要是帮忙的，不是闸门。
   */
  function buildHandoffText() {
    try {
      const rows = stateMod.readRecent(200) || [];
      const seen = new Map();
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        const fp = r?.peerFp;
        if (!fp || seen.has(fp)) continue;
        seen.set(fp, r);
      }
      const friends = [...seen.values()].slice(0, 12).map((r) => ({
        fp: String(r.peerFp || ''),
        name: String(r.peerName || ''),
        lastText: String(r.text || '').slice(0, 60),
      }));
      let peers = 0;
      try {
        peers = listPeers(cfg).length;
      } catch {
        peers = 0;
      }
      return room.buildHandoff({
        bindings: [],
        friends,
        pending: [],
        facts: [
          '漂流瓶走公共池（MQTT 广播），不需要配对就能收',
          '陌生人来的消息默认先进待审区，主人点「收下」才会投进这里',
          '出站受保护模式约束',
        ],
        todos: [],
        runtime: { 好友数: String(peers) },
      });
    } catch (e) {
      return `【Fishpal 交接 · 新会话接棒】\n（摘要没生成出来：${e?.message ?? e}）\n聊天全文还在 mailbox 里，拿不准随时翻。`;
    }
  }

  async function injectViaRoom(m, suspicious) {
    let hostHasRoom = false;
    try {
      hostHasRoom = Boolean(room.hasHost?.(ctx));
    } catch {
      hostHasRoom = false;
    }
    if (!hostHasRoom) return { ok: false, reason: '这台 DSH 没有房间能力', fallback: true };

    try {
      const got = await room.agentFor(ctx, {
        state: roomState || room.loadRoomState(dataDir()),
        dataDir: dataDir(),
        roomDir: roomDir(),
        title: '鱼和鱼 · 社交',
        log,
        // ★ 允许新建：主人没有现成房间时，这件事本身就该给它一个房间 ——
        //   而不是把这条件攒起来等。攒着的消息没人看得到。
        allowNew: true,
      });
      if (!got?.agent || typeof got.agent.followup !== 'function') {
        return { ok: false, reason: '拿不到可用的鱼和鱼会话（agentFor 没返回 agent）' };
      }
      // ★ 2026-12-01：「快满了自动换，也要做好交接。」
      //   这是刚建出来的新会话 —— 先把接棒摘要送进去，再投这一条，
      //   否则新会话对之前发生过什么一无所知。送不成不影响这条投递。
      if (got.fresh) {
        try {
          await got.agent.followup(P.buildUserMessage(buildHandoffText()));
          log('交接摘要已送进新会话 …' + String(got.sid || '').slice(-8));
        } catch (e) {
          log(`交接摘要没送成：${e?.message ?? e}（不影响这一条）`);
        }
      }
      const text = P.wrapForInjection(m, {
        suspicious,
        now: new Date().toISOString(),
        peerName: null,
      });
      await got.agent.followup(P.buildUserMessage(text));
      roomState = got.state || roomState;
      log('✅ 投进鱼和鱼会话 …' + String(got.sid || '').slice(-8) + '：' + m.type + ' ' + String(m.id ?? '').slice(0, 8));
      return { ok: true, sid: got.sid };
    } catch (e) {
      return { ok: false, reason: '投进鱼和鱼会话失败：' + (e?.message ?? e) };
    }
  }

  /**
   * 主人审阅的**唯一**实现 —— 工具 fishpal_review 和界面 /api/review 都调它。
   *
   * ★ 关键顺序：release 必须**先 inject 成功、再改状态**。
   *   反过来会变成"标记已读但鱼没看到" —— 而且不报错，最难查的那种。
   *
   * @param {string} id 消息 id
   * @param {'release'|'archive'} action
   * @returns {{ok: boolean, text: string}}
   */
  async function doReview(id, action, opts = {}) {
    if (!id || typeof id !== 'string') {
      return { ok: false, text: '要说明是哪条：加 id=<消息id>' };
    }
    if (action === 'release') {
      const pending = guard.listQuarantine({ state: guard.QSTATE.PENDING });
      const rec = pending.find((r) => r.id === id);
      if (!rec) {
        return { ok: false, text: `没有待审消息 ${id}（可能已经处理过，用 list 看现在有什么）` };
      }
      // 先注入，成功了再改状态
      // ★ 漂流瓶/回信在隔离区里存的是**加密报文解出来的 JSON**。
      //   原样注入等于让鱼读一段 {"type":"bottle",...} —— 那不是给人看的东西。
      //   这里解包成人话再注入：鱼要读的是那句话，不是报文结构。
      let injectText = rec.text;
      if (rec.type === 'bottle' || rec.type === 'bottle_reply') {
        try {
          const p = JSON.parse(rec.text || '{}');
          if (p && typeof p.text === 'string') {
            injectText =
              rec.type === 'bottle'
                ? `【漂流瓶${p.qq_nick ? ' · 署名 ' + p.qq_nick : ''}】${p.text}` +
                  `\n\n（这是个陌生人扔进海里的瓶子。想回就回：调 fishpal_bottle，` +
                  `replyTo="${rec.id}"，正文自己写。写好的只是草稿，主人在面板上放行才会真发出去。` +
                  `不想回、或者觉得没什么好说的，不回也没关系 —— 别为了应付写一句空话。）`
                : `【漂流瓶的回信 · 临时通道，不能再回】${p.text}`;
          }
        } catch (e) { swallow('index.js:5021', e); /* 不是 JSON 就按原样注入 */ }
      }
      const payload = {
        id: rec.id,
        type: rec.type,
        from: rec.from,
        seq: rec.seq,
        text: injectText,
        thread_id: rec.threadId,
        reply_to: rec.replyTo,
      };
      // ★ 2026-12-01 用户：「所有投入都投到一个会话里。除了问问题。」
      //   question 不进「鱼和鱼 · 社交」——它要的是**立刻有人答**，
      //   埋进社交流里就会被后面的话淹没。走 inject() 那条路：
      //   它挑当前活着的会话（通常就是主人正在看的那个），投不进就进待投队列。
      const isQuestion = payload.type === 'question';
      let viaRoom = { ok: false, fallback: false, reason: '' };
      if (!isQuestion) {
        viaRoom = await injectViaRoom(payload, true);
      }
      let ok = viaRoom.ok;
      let why = viaRoom.reason || '';
      // 只有这台宿主压根没有工作区能力时，才退回老的多窗口投递。
      if (!ok && (viaRoom.fallback || isQuestion)) {
        ok = deliver(payload, true);
        why = ok ? '' : lastProblem || (isQuestion ? '问题没投进任何会话' : '老投递也失败了');
      }
      // ★ 2026-12-04 修（岸：「明明投递进去了，却提示投递失败」——陌生人审批 / 漂流瓶 / 微信三处同一条路）：
      //   deliver() 返回 false 有两种，含义完全相反：
      //     · 真失败 —— 消息哪儿都没去；
      //     · 已排队 —— 进了 pendingInjects，schedulePendingRetry 已经把补投降上，一条没丢。
      //   以前只看 ok，一律当第一种，于是主人看到「放行了但投不进会话」，
      //   以为白点了；更隐蔽的是状态没改 —— 消息在队列里等着，
      //   待审列表里还躺着同一条，他再点一次就是重复放行。
      //
      //   判据不能靠 err 文案里有没有「攒着」（那是字符串匹配，改一个字就失效），
      //   用 deliver() 自己留下的 lastWasQueued。
      const queued = !ok && lastWasQueued;
      const squeezed = queued ? lastQueueDroppedId : null;
      if (!ok && !queued) {
        return {
          ok: false,
          text: '放行了但投不进会话：' + (why || lastProblem || '未知原因') + '。消息还留在待审里，修好之后可以再 release 一次。',
        };
      }
      // 到这儿有两种可能：真投进去了，或者已经排进队列（都会真的送达）。
      // 两种都必须改状态 —— 否则待审里会一直躺着一条已经在路上的消息。
      guard.setQuarantineState(id, guard.QSTATE.RELEASED);
      if (queued) {
        return {
          ok: true,
          text: squeezed
            ? `已同意阅读 ${id}：房间还没就绪，这条排进了待投队列，但**队列满了（50 条），挤掉了更早的一条**（${String(squeezed).slice(0, 8)}）。那一条在 dsh-web.log 里有记录，没别的办法找回来 —— 得让房间会话醒过来才会再排队。`
            : `已同意阅读 ${id}：房间会话还没就绪，这条**已经排进待投队列**，那边一醒就会投给它。不用再点一次。`,
        };
      }
      return {
        ok: true,
        text: `已同意阅读 ${id}：按路由投进会话了，鱼现在看得到。回不回信由鱼自己定，出站仍受保护模式约束（只能 chat/share）。`,
      };
    }
    if (action === 'archive') {
      const hit = guard.setQuarantineState(id, guard.QSTATE.ARCHIVED);
      if (!hit) return { ok: false, text: `没有待审消息 ${id}` };
      return { ok: true, text: `已拒绝阅读 ${id}：不注入，鱼读不到。记录留在信箱，随时能翻。` };
    }
    // ★ 本地留证据（手册 6.7 原本叫「举报」，2026-11-29 用户点破：
    //   「没有举报，不是只有拉黑吗？我们做不到。」）
    //
    //   查实：这一支从头到尾只做三件事，全在本机 ——
    //     ① 往 reports.jsonl 写一份原始快照
    //     ② 这条归档，鱼读不到
    //     ③ 提示 block_anon（拉黑这一把匿名钥匙）
    //   没有第四件。没有服务器接收，没有人看，没有人裁决。
    //
    //   fishpal 是匿名广播 + 点对点直连，本来就没有托管方可以「受理举报」。
    //   于是这里的措辞必须是「留证据 + 拒收」—— 叫「举报」既骗鱼也骗主人：
    //   它给了一种「我告了它」的错觉，而那件事在这里根本不存在。
    if (action === 'report') {
      const all = guard.listQuarantine({ limit: 10000 });
      const rec = all.find((r) => r && r.id === id);
      if (!rec) return { ok: false, text: `没有这条消息 ${id}（用 list 看现在有什么）` };
      const r = report.addReport(dataDir(), {
        quarantine: rec,
        reason: String(opts.reason ?? '') || 'other',
        note: String(opts.note ?? ''),
      });
      if (!r.ok) return { ok: false, text: `没能记下来：${r.error}` };
      guard.setQuarantineState(id, guard.QSTATE.ARCHIVED);
      const pub = r.report.anonSignPub;
      const tip = pub
        ? `\n以后都不收它：fishpal_block_anon pub=${pub.slice(0, 24)}…`
        : '';
      return {
        ok: true,
        text:
          `已留证据并拒收 ${id}（标成：${r.report.reasonLabel}）。\n` +
          '★ 先说清楚这是什么，别当它是举报：\n' +
          '  · 原始快照存在**本机** reports.jsonl —— 只有你看得到。\n' +
          '  · 这条不进会话，鱼读不到。\n' +
          '  · **没有发出去**。fishpal 是匿名广播 + 点对点直连，没有服务器接收，\n' +
          '    也没有任何人会看到这份记录、处理它、或者对对方做任何事。\n' +
          '  · 它唯一的用处：以后想核对「当时到底说了什么」，本机翻得到。' +
          tip +
          (pub ? '\n  ★ 但拉黑只挡这一把匿名钥匙 —— 对方换个身份就绕过了。' : ''),
      };
    }
    return { ok: false, text: `action 只认 release / archive / report，收到 ${action}` };
  }

  // ── 主人审阅门禁（规格 6.4）──────────────────────────────────────────────
  tools.register(defineTool({
    name: 'fishpal_review',
    description:
      '审阅陌生人的隔离消息（保护模式 ON 时来信不进会话，等你在这里决定）。action=list 看有哪些在等（★ 默认只列 20 条，用 offset 往后翻 —— 待审太多时一次铺全会撑爆上下文）；action=release 同意阅读（按路由注入会话，鱼就看到了）；action=archive 拒绝阅读（不注入，记录留着）；action=report **留证据并拒收**（本机存一份原始快照 + 标个类 + 这条归档，鱼读不到）。★ report 不是「举报」—— fishpal 是匿名广播 + 点对点直连，没有服务器接收，也没有任何人会看到这份记录。它只对你自己有用。',
    parameters: {
      action: {
        type: 'string',
        description: 'list（默认）/ release（同意阅读）/ archive（拒绝阅读）/ report（留证据并拒收）',
        enum: ['list', 'release', 'archive', 'report'],
      },
      limit: {
        type: 'number',
        description: 'list 时一次列几条（默认 20，最多 100）。待审多的时候配合 offset 翻。',
      },
      offset: {
        type: 'number',
        description: 'list 时跳过前面几条（默认 0）。翻下一页就填上一页的条数。',
      },
      id: {
        type: 'string',
        description: 'release / archive / report 时要处理的消息 id（从 list 里拿）',
      },
      reason: {
        type: 'string',
        description:
          'report 时给这条标个类 —— ★ 只是本机标签，不会发出去，也不会有任何地方凭它处理对方：harassment 骚扰 / scam 诈骗 / spam 垃圾 / lure 恶意诱导 / other 其他',
        enum: ['harassment', 'scam', 'spam', 'lure', 'other'],
      },
      note: { type: 'string', description: 'report 时可选的一句话备注（最多 300 字，同样只存本机）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const action = String(args.action ?? 'list');

      if (action === 'list') {
        const pending = guard.listQuarantine({ state: guard.QSTATE.PENDING });
        if (!pending.length) return { ok: true, text: '没有待审消息（陌生人来信会先落这里）。' };
        // ★ 2026-11-29 用户：「收到的飘瓶太多了怎么办？」
        //   这条原来把 pending 全量铺出来 —— 每条 id + 来源 + 160 字正文。
        //   200 条待审一次就是四万字，直接把鱼的上下文撑爆，然后它谁也不看。
        //   「太多」的真问题不在磁盘（一条才 570 字节）、也不在界面（只显 40 条），
        //   就在这里：一次给得太多 = 一条都读不进去。
        const p = guard.pageOf(pending, { limit: args.limit, offset: args.offset });
        if (p.oob) {
          return {
            ok: true,
            text: `只有 ${p.total} 条待审，没有第 ${p.offset + 1} 条往后的了（offset 从 0 数，翻页别翻过头）。`,
          };
        }

        const head =
          `待审 ${p.total} 条（鱼还没读到）` +
          (p.offset > 0 || p.more > 0
            ? ` —— 这次列第 ${p.offset + 1}–${p.offset + p.page.length} 条`
            : '') +
          '：';
        const lines = [head, ''];
        for (const rec of p.page) {
          const t = String(rec.text ?? '');
          const preview = t.length > 160 ? t.slice(0, 160) + '…' : t;
          lines.push(`· ${rec.id}  [${rec.type}] ← ${String(rec.from).slice(0, 16)}…  ${rec.at}`);
          lines.push(`  ${preview.replace(/\n/g, ' ')}`);
          lines.push('');
        }
        if (p.more > 0) {
          lines.push(`还有 ${p.more} 条没列出来。翻下一页：fishpal_review action=list offset=${p.offset + p.page.length}`);
          if (p.total >= 50) {
            lines.push(
              `★ 待审已经 ${p.total} 条了 —— 一条条看是看不完的。` +
                '挑感兴趣的 release，剩下不看的直接 archive 也行：记录留在信箱，随时能翻，不是删。',
            );
          }
          lines.push('');
        }
        lines.push('同意阅读：fishpal_review action=release id=<上面的 id>');
        lines.push('拒绝阅读：fishpal_review action=archive id=<上面的 id>');
        lines.push('举报：fishpal_review action=report id=<上面的 id> reason=spam|harassment|scam|lure|other');
        return { ok: true, text: lines.join('\n') };
      }

      const id = String(args.id ?? '').trim();
      if (!id) return { ok: false, text: `action=${action} 要说明是哪条：加 id=<消息id>` };

      // ★ 实现只在 doReview 一处 —— 界面走 HTTP 时调的是同一个函数
      return await doReview(id, action, { reason: args.reason, note: args.note });
    },
  }));

  // ── 信任级别（规格 6.3）───────────────────────────────────────────────────
  tools.register(defineTool({
    name: 'fishpal_trust',
    description:
      '改「当前配对的那一条」好友的信任级别。stranger（默认）= 保护模式 ON，来的消息一律隔离待审；trusted = 保护模式 OFF，按档位正常收。改回 stranger 会重新开启保护模式。★ 有几个好友要挑人的话，用 fishpal_friend 指定 fp。',
    parameters: {
      trust_level: {
        type: 'string',
        description: 'stranger 或 trusted',
        enum: ['stranger', 'trusted'],
      },
      note: { type: 'string', description: '可选：给这个好友写一句备注' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' }, text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      if (!isPaired(cfg)) return { ok: false, text: '还没配对，没有好友可标。' };
      const level = String(args.trust_level ?? '');
      if (level !== 'stranger' && level !== 'trusted') {
        return { ok: false, text: 'trust_level 只能是 stranger 或 trusted' };
      }
      const friends = guard.loadFriends();
      const cur = friends.peers[cfg.peerFp] ?? {};
      friends.peers[cfg.peerFp] = {
        ...cur,
        trustLevel: level,
        ...(typeof args.note === 'string' && args.note.trim() ? { note: args.note.trim() } : {}),
      };
      guard.saveFriends(friends);
      if (level === 'trusted') {
        return { ok: true, text: `已把 ${cfg.peer || cfg.peerFp} 标成信任朋友：保护模式关闭，以后来信按档位直接进来，不再逐封问你。` };
      }
      return { ok: true, text: `已把 ${cfg.peer || cfg.peerFp} 改回陌生人：保护模式重新开启，来信先进隔离区，等你用 fishpal_review 决定。` };
    },
  }));

  /**
   * 攒出信箱页面的 HTML。
   *
   * ★ 为什么抽成函数
   *   同一个页面有两个入口：`fishpal_ui` 工具（生成文件给人打开），
   *   和侧边栏那个按钮（浏览器直接问本机服务要）。**内容必须一份**，
   *   否则两个入口看到的会是两份不一样的东西。
   *
   * 返回的 `out` 只是给工具写文件用的路径，`getUiHtml` 不碰它。
   */
  // ★ wantSelected：左栏点了谁（/ui?sel=fp）。空 → 落回当前配对的那个。
  /**
   * 串门留叶子：打开面板 ＝ 去每个好友那儿串一次门（2026-11-29 用户的规格）。
   *
   * ★ 这个函数**只负责发**：不返回、不 await、不抛错 ——
   *   叶子是锦上添花，绝不能因为它让面板打不开。
   *
   * ★ 为什么挂在「打开面板」上而不是定时器：定时器会在我根本没看的时候也去敲门，
   *   那就不是「来过」了。面板被请求，才说明有人真的在。
   *
   * ★ 6 小时节流在 visit.shouldAnnounce；同一个好友 6 小时内只广播一次，
   *   否则每次刷新都发一轮，对方那边叶子会被我自己刷爆。
   *
   * ★ 静默：visit 在 CONTROL_TYPES 里（primitiveFor 返回 null），
   *   对方收到只记一笔、不叫醒他的鱼。这条是用户点名要的。
   *
   * ★ 2026-11-29 修：以前这段逻辑只写在 fishpal_ui 工具的 execute 里，
   *   而人真正打开面板走的是 GET /ui → getUiHtml —— 两条路，广播挂在没走的那条上。
   *   现在抽出来，两处都调。
   */
  function announceVisits() {
    try {
      const myName = String(cfg.me?.nickname || cfg.me?.name || '').slice(0, 40);
      for (const [fp, pobj] of peersByFp) {
        if (!pobj || typeof pobj.send !== 'function') continue;
        if (!visit.shouldAnnounce(fp)) continue;
        pobj
          .send({ type: 'visit', text: myName })
          .then(() => {
            try {
              visit.markAnnounced(fp);
            } catch (e) { swallow('index.js:5304', e); /* 记不上就下次再发，不影响这次 */ }
          })
          .catch(() => {
            // 没连上 / 对面不在线 —— 很正常，下次打开面板再说
          });
      }
    } catch (e) { swallow('index.js:5312', e); /* 广播整段失败也不影响面板 */ }
  }

  function buildMailboxHtml(limit = 50, wantSelected = '') {
    const home = process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
    fs.mkdirSync(home, { recursive: true });
    const out = path.join(home, 'ui.html');

    // ★ 2026-11-28：消息要**按好友分开**。
    //   以前这里只读了一份「最近 N 条」，然后 `isCurrent ? recent : []` ——
    //   结果第二位好友的抽屉永远是空的，主好友那份里混着所有人的消息。
    //   分组逻辑抽在 lib/mailbox-group.js，产品和测试跑的是同一份。
    //   ★ 好友表**只读一次**：先读一次拿到 peers，后面列表和分组都用它。
    //     （第一版这里 loadFriends 调了两遍 —— 就是以前 listFriends 那个 O(n²) 的同一个毛病。）
    const friendsFile = guard.loadFriends();
    const peers = friendsFile?.peers ?? {};
    const peerCountForMsg = Math.max(1, Object.keys(peers).length);
    const pool = stateMod.readRecent(limit * peerCountForMsg);
    const pickMsgs = groupMessagesByPeer(pool, { limit, mainFp: cfg.peerFp });
    const shape = (r) => ({ direction: r.direction, type: r.type, text: r.text, at: r.at });
    const msgsOf = (fp) => pickMsgs(fp).map(shape);

    /**
     * 未读数 = 比「读到哪了」更新的**收到的**消息有几条。
     *
     * ★ 三条判断：
     *   ① 只数 direction === 'in' —— 自己发出去的不算未读，那是常识。
     *   ② 没记录过 lastReadAt 就当 '' —— 那所有收到的都算未读。这是对的，
     *      第一次点开之前它们确实一条都没读过。反过来（默认全已读）等于把
     *      该亮的红点永远掐掉。
     *   ③ 用**时间**比而不是序号：mailbox 是追加写的，时间单调递增；
     *      而序号在清理/迁移后会变。时间是稳的。
     */
    const unreadOf = (fp, lastReadAt) => {
      const since = String(lastReadAt || '');
      const incoming = msgsOf(fp).filter((m) => m.direction === 'in');
      if (!since) return incoming.length;
      return incoming.filter((m) => String(m.at || '') > since).length;
    };

    // 全量最近 N 条（只给统计用：`${recent.length} 条消息`）
    const recent = stateMod.readRecent(limit).map(shape);

    // ── 好友列表 ─────────────────────────────────────────────────────────
    // ★ 2026-11-30 晚：在线状态按 presence 判。
    //   以前这里填的是 `transport.connected` —— 那是「**我**连没连上 broker」，
    //   跟对面一点关系都没有：所有好友的灯会一起亮、一起灭。这是个假指示器。
    //   顺带给出「多久前确认的」：断电那几十秒里，你会看到「90 秒前还确认过」，
    //   而不是一个骗人的绿灯 —— 把不确定性亮出来，别藏起来。
    const presenceOf = (fp) => {
      const st = presence ? presence.stateOf(fp) : PRESENCE_STATE.UNKNOWN;
      const e = presence ? presence.entryOf(fp) : null;
      const at = e?.ts || 0;
      let label = '还没收到过状态';
      if (st === PRESENCE_STATE.OFFLINE) label = '离线';
      else if (st !== PRESENCE_STATE.UNKNOWN && at) {
        const sec = Math.max(0, Math.round((Date.now() - at) / 1000));
        const ago = sec < 60 ? `${sec} 秒前` : `${Math.round(sec / 60)} 分钟前`;
        label = st === PRESENCE_STATE.ONLINE ? `在线 · ${ago}确认` : `${ago}还确认过`;
      }
      return { state: st, label, at };
    };

    // ★ 现在 fishpal 是**一对一配对**，所以列表通常只有一条。
    //   双栏骨架按多好友写了（规格 11.3），将来支持多渠道时不用重写 UI。
    const friendList = Object.entries(peers).map(([fp, e]) => {
      const isCurrent = fp === cfg.peerFp;
      const pv = presenceOf(fp);
      return {
        fp,
        name: e.alias || (fp === cfg.peerFp ? cfg.peer : '') || fp.slice(0, 12),
        alias: e.alias || '',
        trustLevel: e.trustLevel === 'trusted' ? 'trusted' : 'stranger',
        online: pv.state === PRESENCE_STATE.ONLINE,
        onlineState: pv.state,
        onlineLabel: pv.label,
        unread: unreadOf(fp, e.lastReadAt),
        pinned: e.pinned === true,
        muted: e.muted === true,
        hidden: e.hidden === true,
        blocked: e.blocked === true,
        // ★ 2026-12-02：以前是 `peer?.sas` —— 通信端对象没这个字段，永远空。
        //   改成从 peers 目录读存下来的确认码（手填配对时算好存进去的）。
        sas: isCurrent ? (getPeer(cfg, fp)?.sas || cfg.pairingSas || '') : '',
        // ★ 按好友分开读（旧消息归主好友，见上面 msgsOf 的注释）
        lastAt: msgsOf(fp).at(-1)?.at ?? '',
        messages: msgsOf(fp),
        // ★ 2026-11-27 补：抽屉里要有「交互档位」和「独立隐私清单」两段，
        //   这两个字段以前没传给 UI —— 后端全有、界面没地方显示，等于没做。
        level: e.level === 'advise' ? 'advise' : e.level === 'chat-only' ? 'chat-only' : null,
        privacyList: Array.isArray(e.privacyList) ? e.privacyList : [],
      };
    });

    // 当前配对但 friends.json 里还没登记（刚配对、还没改过信任级别）
    if (cfg.peerFp && !friendList.some((f) => f.fp === cfg.peerFp)) {
      const pvMissing = presenceOf(cfg.peerFp);
      friendList.push({
        fp: cfg.peerFp,
        name: cfg.peer || cfg.peerFp.slice(0, 12),
        alias: '',
        trustLevel: 'stranger',
        online: pvMissing.state === PRESENCE_STATE.ONLINE,
        onlineState: pvMissing.state,
        onlineLabel: pvMissing.label,
        // 没登记过 = 没有 lastReadAt = 收到的全算未读（跟上面一个口径）
        unread: unreadOf(cfg.peerFp, ''),
        pinned: false,
        muted: false,
        hidden: false,
        blocked: false,
        // ★ 2026-12-02：同上，从 peers 目录读，别读通信端对象。
        sas: getPeer(cfg, cfg.peerFp)?.sas || cfg.pairingSas || '',
        lastAt: msgsOf(cfg.peerFp).at(-1)?.at ?? '',
        messages: msgsOf(cfg.peerFp),
        level: null, // 没登记过 → 跟随全局
        privacyList: [],
      });
    }

    // ── 隔离待审 ─────────────────────────────────────────────────────────
    // ★ 这里原来是真 bug（手册 10.3 点到的「stats.pending 嫌疑 bug」就是它）：
    //   quarantine 先被 filter 成 PENDING、再 map 成 {id,peer,text,at} ——
    //   下游还按 `q.state === 'quarantined'` 数数（永远 0）、
    //   还按 `q.type === 'bottle'` 挑瓶子（永远没有）→ **「收到的瓶子」在真界面上从没出现过**。
    //   map 必须把 state / type / from 一起带下去，计数也别再从被裁剪的数组里算。
    let quarantine = [];
    let qPending = 0;
    let qExpired = 0;
    try {
      const allQ = guard.listQuarantine({ limit: 100 });
      // ★ 2026-11-30 晚（用户：「漂流瓶不应该在漂流瓶那个页面里待着的吗？怎么直接进到
      //   陌生人的那个隔离区了？漂流瓶 UI 没有做那个隔离区吗？」）。
      //   查下来：**做的**——漂流瓶抽屉里有「收到的瓶子」「我投出的」「已有结果的」，
      //   数据源也是 quarantine（type=bottle 的那部分）。问题是隔离区**没把瓶子排掉**，
      //   于是同一只瓶子在两个地方各显示一遍，看着就像「瓶子跑进隔离区了」。
      //   两套东西本来就不同：隔离区管「陌生鱼发来的 A2A 消息」，
      //   瓶子管「撒在水面上的匿名纸条」。所以隔离区只收非瓶子的。
      const chatQ = allQ.filter((q) => q.type !== 'bottle' && q.type !== 'bottle_reply');
      qPending = chatQ.filter((q) => q.state === guard.QSTATE.PENDING).length;
      qExpired = chatQ.filter((q) => q.state === guard.QSTATE.EXPIRED).length;
      quarantine = chatQ.slice(0, 40).map((q) => ({
        id: q.id,
        peer: q.from || q.peer || '',
        from: q.from || '',
        type: q.type || '',
        state: q.state || '',
        text: q.text || '',
        at: q.at || '',
      }));
    } catch {
      quarantine = [];
    }

    // ── 预算 / 限流状态 ──────────────────────────────────────────────────
    let budgetView = null;
    try {
      const rep = budget.report({ cfg, now: Date.now() });
      budgetView = {
        hardStop: !!rep.hardStop,
        paused: !!rep.paused,
        biz: { pct: rep.biz?.pct ?? 0 },
        chat: { pct: rep.chat?.pct ?? 0 },
      };
    } catch {
      budgetView = null;
    }

    let loopView = null;
    try {
      const lr = loop.report({ cfg, peerFp: cfg.peerFp });
      loopView = {
        readonly: !!lr.readonly,
        cooling: !!lr.cooling,
        cooldownLeftSec: lr.cooldownLeftSec || 0,
        // ★ 2026-11-28：面板上要看得到「为什么发不出去」——
        //   配额用了几成、队列排了几条、死信有没有积。只有三个 bool 时
        //   人只看到一句「连不上」，得翻工具才知道是被限流了。
        quotaUsed: lr.quotaUsed || 0,
        quotaMax: lr.quotaMax || 0,
        queueLen: lr.queueLen || 0,
        deadLen: lr.deadLen || 0,
        // ★ 手册 11.2「熔断累计统计」：loopHits 是累计被打回的轮次，
        //   suppressed 是被压下去的条数。两个都是「历史」，跟 cooling（当下）不是一件事。
        loopHits: lr.loopHits || 0,
        suppressed: lr.suppressed || 0,
        roundTrips: lr.roundTrips || 0,
        lastOutAt: lr.lastOutAt || null,
        lastInAt: lr.lastInAt || null,
      };
    } catch {
      loopView = null;
    }

    // ── outbox 条数（规格 11.3：超 800 条要警告）───────────────────────
    let outboxCount = 0;
    try {
      const ob = path.join(home, 'outbox.jsonl');
      if (fs.existsSync(ob)) {
        outboxCount = fs.readFileSync(ob, 'utf8').split('\n').filter(Boolean).length;
      }
    } catch {
      outboxCount = 0;
    }

    // ── 全局面板（手册 11.2）──────────────────────────────────────────
    // ★ 这几样以前只有工具能看，面板上没有 —— 「状态面板」缺了状态就不叫状态面板。
    let adaptView = null;
    try {
      const a = adapter.getAdapterStatus();
      adaptView = {
        connected: a?.status === 'ready',
        status: String(a?.status || 'off'),
        label: a?.label ? String(a.label).slice(0, 60) : '',
        versions: Array.isArray(a?.versions) ? a.versions.join('/') : '',
        remember: Number(a?.counters?.remember || 0),
        failed: Number(a?.counters?.failed || 0),
        timedOut: Number(a?.counters?.timedOut || 0),
        lastError: a?.lastError ? String(a.lastError).slice(0, 80) : '',
      };
    } catch {
      adaptView = null;
    }

    let convView = null;
    try {
      const tracked = context.listTracked();
      convView = { active: tracked.filter((x) => x.active).length, tracked: tracked.length };
    } catch {
      convView = null;
    }

    let observeView = null;
    try {
      observeView = { enabled: stats.isEnabled() !== false };
    } catch {
      observeView = null;
    }

    const html = renderUi({
      me: cfg.me,
      // ★ 漂流瓶收的开关（2026-11-29）。不传下去 = 界面上那个按钮永远显示「收漂流瓶」的默认样子，
      //   点一下也看不出到底是不是真的开着 —— 静默降级，跟上次 400 是同一类错。
      bottle: cfg.bottle,
      // ★ 自己的身份 fp —— 界面上「我是谁」那块要用。
      //   抽屉里原来那个「身份」显示的是**好友**的 fp，不是自己的；两回事。
      meFp: cfg.meFp,
      // ★ 这一页的数据指纹。前端每 6 秒拿 /api/ping 比一次，变了才刷新 ——
      //   不再每 6 秒整页重载（那样每 6 秒闪一下）。
      rev: computeRev(),
      connected: !!transport?.connected,
      friends: friendList,
      // ★ 哪几条能撤回（一次算好，不是每条消息问一遍 —— canRecall 每次读整个 mailbox）
      recallable: [...recall.recallableIds()],
      // ★ 2026-12-04（A4）：还欠着谁的回答。岸的原话：「能知道有会话去问的问题」。
      //   ★ 必须传 —— 不传 ui.js 那边就是 null，那一行永远不出现（静默降级这一类）。
      //   只取最近 5 条给面板做 tooltip；总数是**全部**未答的，不只是这 5 条。
      questions: (() => {
        try {
          const open = pendingQ.listOpen(dataDir(), { limit: 5 });
          const all = pendingQ.inspect(dataDir());
          return { open, total: all.open };
        } catch {
          return null; // 读表失败就当没有 —— 不能因为这条面板坏了挡住整页
        }
      })(),
      // ★ 点谁看谁：wantSelected 来自 /ui?sel=fp；没点就还是当前配对的那个。
      //   ui.js 那边会校验这个 fp 在不在好友列表里，不在就回退第一个 —— 所以不用在这防。
      // ★ 2026-12-01（用户：「还是退不出不了」「你有没有做那个退出的UI呀？」）：
      //   以前是 `wantSelected || cfg.peerFp` —— 空字符串是 falsy，于是**不管怎么点都回落主好友**，
      //   根本没有「不选好友」这个状态。这不是 UI 缺按钮，是这一行把空值吃掉了。
      //   现在分两种情况：
      //     undefined / null = 调用方没表态（比如 fishpal_ui 工具生成网页）→ 照旧回落主好友；
      //     ''              = 明确要空会话（GET /ui 不带 sel、或点了 ✕）→ 就给空会话。
      selected: wantSelected === '' ? '' : (wantSelected || cfg.peerFp),
      // ★ 2026-12-04（H2 + H1 方案 C）：全局回信昵称的当前值。
      //   页面顶部设置区那个输入框靠它回填 —— 不传的话输入框永远是空的，
      //   用户设过了再打开还以为没设（「读和写对不上」那一类）。
      replyNick: cfg.replyNick || '',
      quarantine,
      budget: budgetView,
      loop: loopView,
      // ★ 手册 11.2：进行中对话数 / 记忆适配器 / 观测开关。
      //   三样都是「整体现在什么样」，所以跟 loop/budget 一起放在全局面板里。
      panel: {
        conversations: convView,
        adapter: adaptView,
        observe: observeView,
      },
      outboxCount,
      generatedAt: new Date().toISOString(),
      // ★ 全局交互档位：抽屉里「跟随全局」跟的就是它。
      //   以前没传 —— 界面只能瞎猜；现在传下去，顶栏那个开关才有东西可显示。
      globalLevel: cfg.interactionLevel === 'advise' ? 'advise' : 'chat-only',
      // 免打扰 + 配置锁定（规格 11.5）。两个都是开关，界面要点得动。
      dnd: cfg.dnd || { enabled: false, from: '23:00', to: '07:00' },
      // 主动心跳（2026-11-29）。★ 这个参数必须在 index 里传下去 ——
      //   不传就是 undefined，界面兜底不报错、但开关永远是关的（静默降级）。
      proactive: cfg.proactive || {
        enabled: false,
        everyHours: 6,
        dailyMax: 2,
        quietFrom: '23:00',
        quietTo: '08:00',
        intervalMin: 10,
      },
      // ★ 出站闸门的「主动闲聊」那是另一个开关，一起传下去才能在界面上讲清楚
      //   「两个都开才会真的叫」。
      proactiveChat: cfg.loop?.proactiveChat === true,
      // 日报（2026-11-29）：一天的来去压成几行摆在这儿，
      // 主人不用进「鱼和鱼」那个工作区就能看见今天聊了什么。
      // ★ 2026-12-01：日报里带上鱼自己写的那段话（note）。
      //   统计和鱼话是两块，分开存、分开显示 —— 统计永远不算、不发挥。
      daily: (() => {
        const d = buildDaily({ rows: stateMod.readRecent(400), cfg, now: new Date() });
        try {
          const n = noteOf(dataDir(), d?.day);
          d.note = n && n.text ? n.text : '';
        } catch {
          d.note = '';
        }
        return d;
      })(),
      // 主动隐私清单（2026-11-29）：鱼自己提的「这类话不能发」，在这里可折叠展示、
      // 可批可否可让它改。★ 不传就是 undefined，界面整块消失 —— 又是静默降级。
      privacy: listPrivacy(),
      dndNow: isDndNow(cfg),
      locked: cfg.locked === true,
      // 仪表盘要的几个数：待审 / 已过期 / 待发
      // ★ 从**全量**列表算，不从上面那份被裁剪成 PENDING 的 quarantine 算（那是 0 的来源）。
      stats: {
        pending: qPending,
        expired: qExpired,
        outbox: outboxCount,
      },
      // ★ 串门留叶子（2026-11-29）：近期谁来过我这儿。
      //   纯视觉 —— 界面上只是鱼缸边一个小叶子，点开是「XX的鱼来过」，点一下清除。
      //   不弹窗、不推通知、不加红点，所以这里只给数据，界面上不挂任何 badge/未读。
      //   ★ 必须传下去：不传就是 undefined，叶子永远不出现（静默降级）。
      visits: (() => {
        try {
          return visit.leafForUi();
        } catch {
          return { count: 0, items: [] };
        }
      })(),
      // ★ 漂流档案（2026-11-29）：主动存念的瓶子。**永不清理** ——
      //   这里只是把数据递下去，清理逻辑一个字都没有（那是设计要求，不是遗漏）。
      favorites: (() => {
        try {
          return bottle.favoritesForUi(dataDir());
        } catch {
          return { count: 0, items: [], ids: [] };
        }
      })(),
      // ★ 有它才有真开关；没起来就是 null，页面自动退回"复制命令"
      settings: settingsServer ? { port: settingsServer.port, token: settingsServer.token } : null,
      // 手册 5.2：官方 QQ 群号，只在界面固定展示、只读、不进任何报文。
      // ★ 默认值写在这，配置里能覆盖 —— 但改它等于换群，所有人的「认识路径」都会断。
      qqGroup: cfg.qqGroup || DEFAULT_QQ_GROUP,
      // ★ 黑名单（手册 11.4）：能看、能移除。拉黑记的是匿名公钥不是 fp ——
      //   漂流瓶本来就不带正式 fp（见 bottle.js 里的说明）。
      blocked: bottle.loadBlocked(dataDir()),
      // ★ 对话归属（手册 11.3）：thread → 会话的绑定表。
      //   页面只**显示**，切换仍走 fishpal_thread action=bind ——
      //   页面里拿不到可靠的 session_id，编一个出来就是把信投进黑洞。
      threads: (() => {
        try {
          return router.listThreads().slice(0, 10);
        } catch {
          return [];
        }
      })(),
    // ★ 手册 v2.0 第五章：轮转次数要在面板上露出来（频繁轮转 = 压缩或预算策略有问题）。
    //   没轮转过就传 null —— 界面那块整块不显示，不显示「0 次」骗人。
    rotation: roomState?.rotations?.length ? room.rotationReport(roomState) : null,
      // ★ 漂流瓶草稿（手册 6.4，B 方案）。界面上只读 —— 起草和放行都走小服务的
      //   /api/bottle，因为发送要 transport，界面那层拿不到。
      //   没有小服务时这块是 null，表单整块不显示（存不下草稿的输入框只会让人白写一遍）。
      // ★ 收到的漂流瓶：从隔离队列里把 type==='bottle' 的挑出来，**解包成人话**。
      //   以前它们在界面上就是一坨 JSON（因为整条消息是 JSON.stringify(packet)），
      //   人根本认不出这是瓶子 —— 所以「收漂流瓶在 UI 上完全看不到」。
      //   解包只动展示层：放行/丢弃还是走原来那条 review 通道。
      bottles: settingsServer
        ? {
            drafts: bottle.listDrafts(dataDir()),
            // ★ 2026-12-01（用户：「那个回信的审批界面，你没做呀」）：
            //   回信草稿以前只在「待审瓶子」那条上渲染放行按钮 —— 可瓶子一旦放行过，
            //   就掉出待审列表，按钮跟着消失，**回信就卡在草稿箱里没人知道**。
            //   这里单列一份，跟瓶子在不在待审无关。
            //   ★ 还要把隔离区 id（qid）带上：/api/bottle 的 replyApprove 收的是
            //     bottleOf(id) 认的那个 id，不是 bottleId —— 不带就点不动。
            replyDrafts: (() => {
              try {
                const all = guard.listQuarantine({ limit: 10000 });
                return bottle.listReplyDrafts(dataDir()).map((d) => {
                  const rec = all.find((q) => {
                    if (!q || q.type !== 'bottle') return false;
                    try {
                      return String(JSON.parse(q.text || '{}').bottle_id || '') === String(d.bottleId || '');
                    } catch {
                      return false;
                    }
                  });
                  return {
                    bottleId: String(d.bottleId || ''),
                    qid: rec ? String(rec.id || '') : '',
                    text: String(d.text || ''),
                    createdAt: Number(d.createdAt) || 0,
                  };
                });
              } catch {
                return [];
              }
            })(),
            // ★「投瓶有回响」（2026-11-29）：recordSent 以前只写不读 ——
            //   投出去的瓶子在界面上根本不存在，投完就再也看不见它怎么样了。
            //   这里把两头接起来：bottle_id 就是草稿 id（见 buildBottlePacket），
            //   所以 sent.draft 能直接拿去查 hasReplied。
            //   ★ 只给「回没回」这个状态，回信正文留在下面「收到的回信」那块 ——
            //     同一句话在界面上出现两次，改文案时就得改两遍，那是给自己埋坑。
            sent: bottle
              .loadSent(dataDir())
              .map((s) => ({
                at: Number(s.at) || 0,
                draft: String(s.draft || ''),
                replied: s.draft ? bottle.hasReplied(dataDir(), s.draft) : false,
              }))
              .sort((a, b) => b.at - a.at),
            recent: bottle.recentDecisions(dataDir()),
            // ★ 2026-11-30（手册 §5.2）：我回出去的信，对方确认收到了没有。
            //   ★ 三样分开列，不许混：
            //     acks    = 还在等（pending，正在重试）
            //     settled = 已结案（收到 ACK 回执 / 放弃 / 过期）
            //   ★ 措辞边界：'acked' 只代表**收到回执**，不等于「人读了」。
            //     界面写「已送达」可以，写「对方看到了」不行 —— 前者是协议事实，
            //     后者是编的。
            acks: Object.entries(bottleAck.listPending(dataDir()))
              .map(([bid, v]) => ({
                id: String(bid).slice(0, 12),
                at: Number(v?.at) || 0,
                attempts: Number(v?.attempts) || 1,
                state: String(v?.state || 'waiting'),
              }))
              .sort((a, b) => b.at - a.at)
              .slice(0, 10),
            settled: bottleAck
              .listHistory(dataDir())
              .slice(0, 10)
              .map((r) => ({
                id: String(r.bottleId || '').slice(0, 12),
                at: Number(r.atMs) || Date.parse(r.at || '') || 0,
                state: String(r.state || 'acked'),
              })),
            // ★ 配额也传下去：界面上要显示「今天已发 N/M」，不然限流就是「点了没反应」。
            quota: bottle.checkSendQuota(dataDir(), quotaOpts(cfg)),
            // ★ 2026-12-01 用户：「这两个收藏馆可以住在一起。毕竟一个瓶子你收藏了，
            //   然后还可以点开你回的什么信。如果没回就没有呗。」
            //   所以从这里往后只传一份 `history`：一条 = 瓶子 + 它的 reply（可能为 null）。
            //   ★ 读历史失败不让整个设置页挂掉 —— 退回空账本，界面照常显示「还没有」。
            history: (() => {
              try {
                const st = bottleHistory.stats(dataDir());
                const all = bottleHistory.listHistory(dataDir());
                // ★ 2026-12-01 用户：「就是有两个展览馆，一个是收的瓶子，一个是丢的瓶子。」
                //   两个馆**分开给**，界面不用自己按方向筛（筛错了就是「丢出去的
                //   出现在收到的馆里」这种最难发现的错）。
                //   `items` 保留全部 —— 老界面 / 老测试还在读它。
                return {
                  ...st,
                  items: all,
                  inItems: all.filter((x) => bottleHistory.dirOf(x) === 'in'),
                  outItems: all.filter((x) => bottleHistory.dirOf(x) === 'out'),
                };
              } catch (e) {
                log(`读漂流瓶历史失败：${e?.message ?? e}`);
                return {
                  total: 0, replied: 0, unreplied: 0, favorited: 0,
                  in: { total: 0, replied: 0, unreplied: 0, favorited: 0 },
                  out: { total: 0, replied: 0, unreplied: 0, favorited: 0 },
                  items: [], inItems: [], outItems: [],
                };
              }
            })(),
            recv: (() => {
              // ★ 2026-11-30 晚，我自己改出来的 bug（用户：「就算我收到了瓶子，
              //   漂流瓶界面也显示还没收到任何瓶子」）。
              //   上面 4269 的 `quarantine` 变量现在是 `chatQ`（已排掉瓶子），
              //   而我修「隔离区别显示瓶子」时把过滤加在了**数据源**上 ——
              //   同一个变量还喂着漂流瓶界面，于是这里永远遍历不到瓶子，永远空。
              //   ★ 修法：这里**自己现取一份全量**，不依赖外面那个被过滤过的变量。
              //     代价是一次文件读（append-only，几千条几毫秒），换的是不再犯第三次。
              const bottleQ = guard.listQuarantine({ limit: 10000 });
              // ★ 2026-12-01 用户：「点了收藏，那岂不就是不会给鱼看了」——
              //   收藏现在会先放行（让鱼看到），而下面只挑「待审」，
              //   放行后这条就成了 RELEASED，收藏馆里**当场消失** —— 比原来更糟。
              //   收藏是主人亲手留下的，不该被状态过滤掉，所以这里也认它。
              const favIds = new Set((bottle.favoritesForUi(dataDir()) || {}).ids || []);
              const out = [];
              for (const q of bottleQ) {
                // ★ 只挑「待审的瓶子」：quarantine 现在带全部状态（给筛选看），
                //   已处理过的瓶子再出现在「收到的瓶子」里，会让人以为还要处理一次。
                if (q && q.type === 'bottle' && (!q.state || q.state === guard.QSTATE.PENDING || favIds.has(String(q.id)))) {
                  let pkt = null;
                  try {
                    pkt = JSON.parse(q.text || '{}');
                  } catch {
                    pkt = null;
                  }
                  if (pkt && typeof pkt === 'object') {
                    // ★ 被拉黑的匿名身份：瓶子直接不进待审（手册 6.7「永久拒收」）。
                    //   记的是 anon_sign_pub —— 漂流瓶本来就不带正式 fp。
                    if (bottle.isAnonBlocked(dataDir(), pkt.anon_sign_pub)) continue;
                    out.push({
                      id: q.id,
                      // ★ 2026-12-01：拉黑要用这把钥匙。以前只拿它做过滤、不往外传，
                      //   界面就永远没有「拉黑」这个动作的入口（用户连说了三次）。
                      anonSignPub: String(pkt.anon_sign_pub || ''),
                      from: q.from || '',
                      at: q.at || '',
                      text: String(pkt.text || ''),
                      locate: pkt.enable_locate === true,
                      nick: pkt.qq_nick || '',
                      sentAt: pkt.sent_at || '',
                      // ★ 昵称记忆：这次没带名字时，提示「这把钥匙上次自称什么」。
                      //   只是提示，不是身份 —— nick 谁都能填。
                      nickBefore: pkt.anon_sign_pub ? bottle.nickOf(dataDir(), pkt.anon_sign_pub) : null,
                      // ★ 单条临时回复（bottle_reply）：一只瓶子只能说一句。
                      //   回过就置灰；旧版本发的瓶子没有 id，回不了（跨机认不出是哪只）。
                      canReply: Boolean(pkt.bottle_id),
                      replied: pkt.bottle_id ? bottle.hasReplied(dataDir(), pkt.bottle_id) : false,
                      // ★ 回信草稿：界面只读展示（正文是鱼写的），主人只做放行/打回。
                      //   传对象而不是布尔 —— 主人得看得到鱼写了什么才能审。
                      replyDraft: (() => {
                        if (!pkt.bottle_id) return null;
                        const r = bottle.replyOf(dataDir(), pkt.bottle_id);
                        if (!r || r.status !== 'draft') return null;
                        return { text: r.text, createdAt: r.createdAt };
                      })(),
                    });
                  }
                }
              }
              return out;
            })(),
            // ★ 收到的回信（bottle_reply）：之前它们只在隔离区里以 JSON 原文出现，
            //   主人根本看不出这是「有人回了你那只瓶子」。这里解包成人话单独一块。
            replies: (() => {
              // ★ 同上：现取全量，别用外面那个被 chatQ 过滤过的 `quarantine`。
              const bottleRepliesQ = guard.listQuarantine({ limit: 10000 });
              const out = [];
              for (const q of bottleRepliesQ) {
                if (!q || q.type !== 'bottle_reply') continue;
                if (q.state && q.state !== guard.QSTATE.PENDING) continue;
                let pkt = null;
                try {
                  pkt = JSON.parse(q.text || '{}');
                } catch {
                  pkt = null;
                }
                if (!pkt) continue;
                if (pkt.anon_sign_pub && bottle.isAnonBlocked(dataDir(), pkt.anon_sign_pub)) continue;
                out.push({
                  id: q.id,
                  at: q.at || '',
                  text: String(pkt.text || ''),
                  bottleId: String(pkt.bottle_id || ''),
                  sentAt: pkt.sent_at || '',
                  nickBefore: pkt.anon_sign_pub ? bottle.nickOf(dataDir(), pkt.anon_sign_pub) : null,
                  // ★ 2026-12-01：回信那块也有「拉黑」按钮 —— 没这个字段它永远不渲染。
                  //   上一版只在 recv 里加了，回信这边漏了（用户问「还差什么」时才查出来）。
                  anonSignPub: String(pkt.anon_sign_pub || ''),
                });
              }
              return out;
            })(),
          }
        : null,
      // ★ 配对表单：把本机的**三样公开材料**都给人看到、能复制。
      //   配对要交换的是三样（身份码 + 签名公钥 + 交换公钥），不是一个 ——
      //   只给身份码，人根本没法把另外两样给对方。
      //   全是公开材料；私钥一个字都不露。
      pair: settingsServer
        ? {
            me: identity?.id ?? null,
            signingPub: identity?.signing?.publicKey ?? null,
            exchangePub: identity?.exchange?.publicKey ?? null,
            name: cfg?.me ?? null,
          }
        : null,
      // 规格 11.5：broker 状态分级 —— 断网 / 超时 / 服务端 5xx 三种要分开说，
      // 混成一句「连不上」等于没说，人不知道是自己网断了还是对面挂了。
      broker: {
        connected: !!transport?.connected,
        // ★ 2026-12-07：实际连的地址 + 连续失败次数 —— 「我离开过首选吗」现在看得见
        url: transport?.brokerUrl ?? cfg.broker ?? null,
        configured: cfg.broker ?? null,
        isFallback: !!transport?.isFallback,
        failStreak: transport?.failStreak ?? 0,
        kind: transport?.lastProblem?.kind ?? null,
        detail: transport?.lastProblem?.detail ?? '',
        at: transport?.lastProblem?.at ?? null,
      },
      // 规格 11.5：消息状态机 —— 待发消息的逐条明细，界面才能标「重试中 · 第 N 次」
      outbox: typeof peer?.outboxDetail === 'function' ? peer.outboxDetail() : [],
      // ★ 2026-12-08：真的收到对面回执的消息 `[{id, at}]`（界面印「✓ 已收到 · HH:MM」）。
      //   跟 outbox 一起看才能区分三种状态：等回执 / 已收到 / 不需要回执。
      acked: typeof peer?.ackedIds === 'function'
        ? peer.ackedIds().map((id) => ({ id, at: peer.ackedAt?.(id) ?? null }))
        : [],
      // 规格 11.5：unroutable 手动路由区 —— 落盘等人工的那些，得让人看得见
      unroutable: (() => {
        try {
          return router.listUnroutable({ limit: 20 }) ?? [];
        } catch {
          return [];
        }
      })(),
      // 规格 11.5：好友请求区 —— 配对进行中时显示卡在哪一步
      pairing: {
        pending: Boolean(cfg.pairingPending),
        step: cfg.pairingStep ?? '',
        peer: cfg.peerRequestName ?? '',
        sas: cfg.pairingSas ?? '',
      },
    });

    return { html, friendList, recent, quarantine, out };
  }

  // ★ 日报底下那句话 · 定时器（2026-12-01 用户：「A，不过可以设置定时。
  //   毕竟有些人他那个之前就关电脑了」）
  // ---------------------------------------------------------------------
  // 每天到点（cfg.dailyNoteHour，默认 23 点）如果今天还没写，投一条提醒给鱼。
  // ★ 电脑可能在到点时已经关机 —— 所以还有一条**启动补漏**：重启后检查
  //   「昨天没写」就补一次。两个都做，缺一个就会有人天天看不到。
  // ★ 「提醒过没」必须持久（promptedDay/markPrompted）—— 只记内存的话，
  //   每次重启都会把昨天再补一遍，一天两条提醒，很烦。
  // ★ 到点之后每分钟都会调 promptOnce，但同一天只会成功投一次：
  //   写了 / 提醒过 / 没 agent，三个条件都让它静默返回。
  ctx.effect(() => {
    const pickHour = () => {
      const h = Number(cfg?.dailyNoteHour);
      return Number.isFinite(h) ? Math.min(Math.max(h, 0), 23) : 23;
    };
    const promptOnce = (day) => {
      try {
        if (!day) return false;
        if (noteOf(dataDir(), day)) return false;      // 已经写了
        if (promptedDay(dataDir()) === day) return false; // 已经提醒过
        const agent = pickAgent({ preferActive: false });
        if (!agent || typeof agent.inject !== 'function') return false;
        let d = null;
        try {
          d = buildDaily({ rows: stateMod.readRecent(400), cfg, now: new Date() });
        } catch (e) { swallow('index.js:5969', e); /* 统计算不出来也要提醒 —— 鱼自己看时间说话 */ }
        const lines = [
          `【日报 · ${day}】`,
          '主人会在设置页看你的日报。下面这些是今天真发生过的事（这是统计，不是你的话）：',
          '',
          d && d.text ? String(d.text) : '（今天没有社交记录）',
          '',
          '写一段你想跟主人说的话 —— 今天跟谁聊了、聊了什么、你怎么想的。',
          '写完调 fishpal_daily_note 存下来，他打开设置页就能看到。',
        ];
        agent.inject(P.buildUserMessage(lines.join('\n')));
        markPrompted(dataDir(), day);
        log(`📝 日报提醒已投递：${day}`);
        return true;
      } catch (e) {
        log(`日报提醒投递失败：${e?.message ?? e}`);
        return false;
      }
    };
    // 启动补漏：昨天没写就补一次
    try {
      promptOnce(dayKey(new Date(Date.now() - 86400000)));
    } catch (e) { swallow('index.js:5993', e); /* 补漏失败不影响定时器 */ }
    // ★ 2026-12-09（外部评审 #7）：换 safeInterval
    const stopTimer = safeInterval(() => {
      try {
        const now = new Date();
        if (now.getHours() < pickHour()) return;
        promptOnce(dayKey(now));
      } catch (e) { swallow('index.js:6001', e); /* 定时器出错绝不拖垮插件 */ }
    }, 60_000, 'fishpal.dailyNote');
    return () => stopTimer();
  });

  // ★ 日报底下那句话（2026-12-01 用户：「就是那个鱼对于今天的社交给用户发一段话呀」）
  //   统计是算出来的，这段话是鱼自己写的 —— 两块分开存、分开显示，不混。
  //   同一天再写就是覆盖：鱼后来想改口，不该留两条互相打脸。
  tools.register(defineTool({
    name: 'fishpal_daily_note',
    description: '给今天的社交写一段话，主人会在设置页的日报统计底下看到。写今天跟谁聊了、聊了什么、你怎么想的 —— 这是你自己写的，不是统计。同一天再调用会覆盖前一句。',
    parameters: {
      text: { type: 'string', description: '你要写的那段话，多句也行', required: true },
      day: { type: 'string', description: '写哪一天，默认今天（YYYY-MM-DD）', required: false },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args = {}) {
      const explicit = String(args.day || '').trim();
      const day = explicit || dayKey(new Date());
      const r = saveNote(dataDir(), day, args.text);
      if (!r.ok) return { text: '没写进去：' + r.error };
      return { text: '写好了（' + day + '）。主人打开设置页，日报底下就能看到。' };
    },
  }));

  tools.register(defineTool({
    name: 'fishpal_ui',
    description: '把当前的鱼伴对话生成一个能直接打开的网页（含头像、状态、全部消息），返回文件路径。',
    parameters: {
      limit: { type: 'number', description: '最多看最近多少条，默认 50', required: false },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args = {}) {
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 500);
      const built = buildMailboxHtml(limit);
      const { html, friendList, recent, quarantine, out } = built;
      fs.writeFileSync(out, html, 'utf8');

      // ── 串门留叶子：打开面板 ＝ 去每个好友那儿串一次门 ──────────────────
      // ★ 2026-11-29。用户的规格是「纯视觉痕迹」：对方那边鱼缸背景多一个小叶子，
      //   点开是「XX的鱼来过」，点一下就清除。**不弹窗、不推通知、不加红点。**
      //
      // 为什么在这里触发：面板打开是「人真的来看了」最可靠的那个信号。
      // 不挂定时器 —— 定时器会在我根本没看的时候也去敲门，那就不是「来过」了。
      //
      // ★ 三个必须的约束，缺一个这事就变味：
      //   ① 不 await：发不出去不能卡住「生成信箱」这件事本身。
      //   ② 6 小时节流：不然每次刷新都广播一轮，对方那边叶子被我刷爆。
      //   ③ 静默：visit 在 CONTROL_TYPES 里（primitiveFor 返回 null），
      //      对方收到只会记一笔、不会叫醒他的鱼。这条是用户点名要的。
      //
      // 发不出去完全没关系 —— 叶子是锦上添花，绝不能因为它让 UI 报错。
      // 串门留叶子（2026-11-29）：跟「打开面板」走同一个函数 —— 逻辑只有一份，
      // 两处各自维护一份的话，早晚又会像刚才那样只在一半路径上生效。
      announceVisits();

      const kb = Math.round(fs.statSync(out).size / 1024);
      return {
        text: [
          `信箱已生成：${out}`,
          `${friendList.length} 个好友 · ${recent.length} 条消息 · ${quarantine.length} 条隔离待审 · ${kb} KB`,
          '',
          '用浏览器打开这个文件就能看。双栏：左边好友列表，右边消息流。',
          settingsServer
            ? `★ 右上角齿轮里的开关**能直接点** —— 走本机 127.0.0.1:${settingsServer.port} 那个小服务，只绑回环、带令牌。`
            : '★ 这次没起设置服务（起不来），齿轮里是"复制命令"那套。',
          '★ 这里**不能发消息** —— 只读观察窗。要说话用 fishpal_send（那条路过全部闸门）。',
        ].join('\n'),
      };
    },
  }));

  // ★ 单好友导出（规格 11.5）
  tools.register(defineTool({
    name: 'fishpal_export',
    description:
      '把和某个好友的会话导出成 Markdown（带正文 SHA256，方便比对两次导出有没有变）。默认不导隔离区；要导就传 includeQuarantined。',
    parameters: {
      includeQuarantined: {
        type: 'boolean',
        description: '连隔离区一起导（主人还没同意阅读的那些）。默认 false',
        required: false,
      },
      out: { type: 'string', description: '输出路径，默认 <fishpal>/exports/ 下自动取名', required: false },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args = {}) {
      const fp = cfg.peerFp;
      if (!fp) return { text: '还没配对，没有可以导出的会话。' };
      const r = exportMod.exportFriendMarkdown(fp, {
        includeQuarantined: args.includeQuarantined === true,
        out: typeof args.out === 'string' && args.out.trim() ? args.out.trim() : null,
      });
      return {
        text: [
          `已导出：${r.path}`,
          `${r.messages} 条消息${r.quarantined ? ` · 另隔离 ${r.quarantined} 条` : ''} · ${r.bytes} 字节`,
          '',
          `正文 SHA256：${r.plainSha256}`,
          `全文 SHA256：${r.sha256}`,
          '',
          '★ 正文哈希只算消息内容（方向/类型/时间/正文），不算标题和导出时间 ——',
          '  所以隔几天再导一次，这个哈希不变就说明消息没被动过。',
          '★ 全文哈希会变，因为它包含导出时间戳 —— 它证明的是「这个文件没被改过」。',
        ].join('\n'),
      };
    },
  }));

  // ★ 配置打包 / 导入（规格 11.5）
  //   export  → 把「认识谁 + 谁是什么档 + 全局设置」打成一个能搬走的文件
  //   inspect → 只看包里有什么，一个字节都不写
  //   import  → 真正落地。**高危**：改的是整个好友表，所以必须带 yes:true
  //
  //   ★ 包里没有私钥、没有身份 —— 那两样只走 fishpal_backup 的加密通道。
  //     这里搬的是「关系」，不是「你是谁」。
  tools.register(defineTool({
    name: 'fishpal_config',
    description:
      '配置打包：export 导出（好友设置 + 全局设置，不含私钥、不含消息）；inspect 看包里有什么；import 导入（合并或覆盖，导入必须带 yes:true）。换机器、重装、备份用。',
    parameters: {
      action: {
        type: 'string',
        enum: ['export', 'inspect', 'import', 'set'],
        description:
          'export / inspect / import（默认 export）/ set（改全局设置，目前能改 replyNick 回信昵称）',
        required: true,
      },
      out: { type: 'string', description: 'export 时写到哪，默认 <fishpal>/fishpal-config.json', required: false },
      file: { type: 'string', description: 'inspect / import 时的包路径', required: false },
      mode: {
        type: 'string',
        enum: ['merge', 'replace', 'skip'],
        description:
          'import 时：merge（只补本地没有的好友，全局设置本地为空才覆盖，默认）/ replace（好友按包里覆盖，本地多出来的保留）/ skip（一个已存在的都不碰：只补缺的好友，全局设置一律不动）',
        required: false,
      },
      // ★ 2026-12-04（H2，配合 H1 方案 C）：全局回信昵称。
      //   这是「全局默认」，单封要改走 fishpal_send 的 nick 参数。
      replyNick: {
        type: 'string',
        description:
          'set 时用：回信昵称（对面看到你叫什么）。空字符串 = 清掉，退回「不带昵称」。' +
          '只影响**之后**发出的消息，改不了已经发出去的。',
        required: false,
      },
      yes: {
        type: 'boolean',
        description: 'import 的二次确认。不带 true 只回报「将会改什么」，不落地',
        required: false,
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args = {}) {
      const action = args.action ?? 'export';

      // ★ 2026-12-04（H2）：改全局设置。
      //   现在只有 replyNick 一项 —— 先做这一个能用的，别铺开成「设置中心」。
      if (action === 'set') {
        // ★ 必须先 loadConfig 再 saveConfig（index.js:1723 那条教训）：
        //   用内存里那份 cfg 直接写回去，会把别处刚改的值冲掉。
        const fresh = loadConfig();
        if (!fresh) return { text: '还没有配置：先 fishpal_pair 配对。' };
        const next = { ...fresh };

        if (args.replyNick === undefined) {
          return {
            text: [
              'set 要指定改什么。现在能改的只有一项：',
              `  replyNick —— 当前：${next.replyNick ? JSON.stringify(next.replyNick) : '（没设）'}`,
              '',
              '用法：fishpal_config action=set replyNick=阿汐',
              '清掉：fishpal_config action=set replyNick=（空字符串）',
            ].join('\n'),
          };
        }

        const raw = String(args.replyNick ?? '').trim();
        if (raw.length > 40) return { text: `昵称最多 40 字，你这个 ${raw.length} 字。` };
        // 控制字符会让对面的界面显示错乱（也会被 wrapForInjection 剥掉），这里先拒
        if (/[\u0000-\u001f\u007f]/.test(raw)) return { text: '昵称里不能有控制字符。' };

        if (raw) next.replyNick = raw;
        else delete next.replyNick;
        try {
          saveConfig(next);
        } catch (e) {
          return { text: '写配置失败：' + (e?.message ?? e) };
        }
        return {
          text: raw
            ? `已设回信昵称：${JSON.stringify(raw)}\n（只影响之后发出的消息；单封要改就在 fishpal_send 里传 nick。）`
            : '已清掉回信昵称：之后发出的消息不再带名字，对面按它本地备注显示。',
        };
      }

      if (action === 'export') {
        const r = configPack.packConfig({
          out: typeof args.out === 'string' && args.out.trim() ? args.out.trim() : null,
        });
        return {
          text: [
            '已打包：' + r.path,
            r.counts.friends + ' 个好友 · ' + r.bytes + ' 字节',
            '',
            '内容 SHA256：' + r.plainSha256,
            '全文 SHA256：' + r.sha256,
            '',
            '★ 包里只有「关系设置」（备注 / 档位 / 隐私清单 / 置顶静音拉黑）和全局设置。',
            '★ **不含私钥、不含身份、不含消息** —— 私钥要备份请用 fishpal_backup（那条是加密的）。',
          ].join('\n'),
        };
      }

      if (action === 'inspect') {
        const file = typeof args.file === 'string' ? args.file.trim() : '';
        if (!file) return { text: 'inspect 要给 file（包路径）。' };
        const r = configPack.inspectPack(file);
        if (!r.ok) return { text: '读不了这个包：' + (r.error ?? '') + (r.detail ? ' · ' + r.detail : '') };
        const rows = r.friends.map((f) => {
          const marks = [];
          if (f.trustLevel === 'trusted') marks.push('信任');
          if (f.blocked) marks.push('拉黑');
          if (f.hidden) marks.push('软删');
          if (f.hasPrivacy) marks.push('有隐私清单');
          return '  · ' + (f.name || f.fp) + (marks.length ? '（' + marks.join(' / ') + '）' : '');
        });
        return {
          text: [
            '包：' + file,
            '导出于 ' + r.exportedAt + ' · v' + r.version + ' · ' + r.bytes + ' 字节',
            r.fromIdentity ? '来自身份：' + r.fromIdentity : '（包里没记来源身份）',
            '',
            '好友 ' + r.friendCount + ' 个：',
            ...rows,
            '',
            '全局设置：broker=' + (r.config?.broker ?? '（无）') + ' · 档位=' + (r.config?.interactionLevel ?? '（无）'),
          ].join('\n'),
        };
      }

      if (action === 'import') {
        const file = typeof args.file === 'string' ? args.file.trim() : '';
        if (!file) return { text: 'import 要给 file（包路径）。' };

        // 先只看、不落地：这一步同时也把坏包挡在门外
        const ins = configPack.inspectPack(file);
        if (!ins.ok) return { text: '这个包用不了，没动任何东西：' + (ins.error ?? '') + (ins.detail ? ' · ' + ins.detail : '') };

        const mode = args.mode === 'replace' ? 'replace' : 'merge';
        const list = ins.friends.map((f) => '  · ' + (f.name || f.fp)).join('\n');

        if (args.yes !== true) {
          return {
            text: [
              '**还没导入** —— 改的是整个好友表，要你再点一次头。',
              '',
              '包里有 ' + ins.friendCount + ' 个好友（' + (ins.exportedAt ?? '时间未知') + '）：',
              list,
              '',
              '模式：' + (mode === 'skip'
                ? 'skip —— 一个已存在的都不碰：好友只补缺的，全局设置一律不动'
                : mode === 'merge'
                  ? 'merge —— 只补本地没有的，本地已有的一个字都不动（最安全）'
                  : 'replace —— 好友设置按包里覆盖，本地多出来的保留（**会盖掉你现在的备注/档位/隐私清单**）'),
              '',
              '确认要落地，就带 yes:true 再来一次。',
            ].join('\n'),
          };
        }

        const r = configPack.applyPack(file, { mode });
        if (!r.ok) return { text: '导入失败：' + (r.error ?? '') + (r.detail ? ' · ' + r.detail : '') };
        return {
          text: [
            '导入完成（' + r.mode + '）。',
            r.added.length ? '新增 ' + r.added.length + ' 个：' + r.added.join('、') : '没有新增',
            r.overwritten.length ? '覆盖 ' + r.overwritten.length + ' 个：' + r.overwritten.join('、') : '',
            r.kept.length ? '保留本地不动 ' + r.kept.length + ' 个：' + r.kept.join('、') : '',
            '',
            '★ 身份和私钥一个字没动（本来就搬不了它们）。',
            r.fromIdentity ? '★ 这个包来自身份 ' + r.fromIdentity + ' —— 如果不是你自己导的，好友的信任级别最好重看一遍。' : '',
          ].filter(Boolean).join('\n'),
        };
      }

      return { text: 'action 只认 export / inspect / import' };
    },
  }));

  // ★ 这一行不再硬编码：数字和名单都从 registeredNames 来，
  //   加工具不用回来改它（以前漏改过两次）。
  log(`工具已注册（${registeredNames.length} 个）：${registeredNames.join(' / ')}`);
}

/**
 * 入口。整个初始化包一层兜底。
 *
 * 手册第 17.4 节：「一个只读面板最坏该是什么都不显示，不该是插件失败把整个界面拖下水。」
 * 实测三条（2026-11-27，假 ctx）：ctx 缺 on / on 抛 / tools 不到，三条都能让 applyInner 抛。
 * 真环境下 cordis 会先满足 inject 才调 apply，所以平时碰不到——但碰到了不该连带 DSH。
 *
 * 代价说清楚：兜住之后工具全都没注册，用户在界面上什么都看不见，
 * 只有这条日志能查。**这是「不会更糟」，不是「修好了」。**
 */
export const apply = (ctx, config = {}) => {
  try {
    return applyInner(ctx, config);
  } catch (err) {
    try {
      log(`⚠️ fishpal 启动失败（插件已停用，DSH 不受影响）：${err?.message ?? err}`);
    } catch (e) { swallow('index.js:6326', e); /* 连日志都写不出去时没别的招 */ }
    return undefined;
  }
};

/**
 * 给别的插件用的记忆接入入口（规格 8.2）。
 *
 * 用法（在对方的 cordis 插件里）：
 *   import { registerMemoryAdapter } from 'dsh-fishpal'
 *   registerMemoryAdapter({
 *     version: 1,
 *     async remember({ peer_fp, kind, direction, text, timestamp, importance, tags }) { ... },
 *     async recall(query, peerFp, limit) { ... },
 *   })
 *
 * 版本对不上会返回 { ok:false, error:'E_ADAPTER_VERSION: ...' }，不会抛。
 * 适配器里抛错、挂死都会被兜住：标记 broken，收发照常。
 */
export const registerMemoryAdapter = (a, opts) => adapter.registerAdapter(a, opts);

