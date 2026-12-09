import { swallow } from './swallow.js';
/**
 * fishpal 配置（v3：ECDH 版本 —— 没有 secret 字段）
 *
 * ★ 关键：这里**不存在**"共享密钥"这一项。
 *   两边的 AES 密钥是各自用 X25519 私钥 + 对方公钥现场算出来的，
 *   算出来相同，但那一串值从来没在网络上出现过，也不需要人工传递。
 *
 * ~/.fishpal/config.json：
 * {
 *   "schemaVersion": 3,
 *   "broker": "wss://broker.emqx.io:8084/mqtt",
 *   "me": "xixi",
 *   "meFp": "fp_...",
 *   "peer": "newfish",
 *   "peerFp": "fp_...",
 *   "peerSigningPub": "<base64>",   // 对面 Ed25519 公钥 —— 验签用
 *   "peerExchangePub": "<base64>",  // 对面 X25519 公钥 —— 算密钥用
 *   "createdAt": "ISO"
 * }
 *
 * 配对 = 交换身份 ID + 两个公钥。**全是公开材料，截屏发群里都不怕。**
 * 万一公钥在传递途中被换掉，SAS 短码对不上会立刻暴露（中间人算不出两端同款密钥）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOME, ensureHome } from './identity.js';
import { atomicWrite, readJsonWithFallback } from './atomic.js';

export const CONFIG_FILE = path.join(HOME, 'config.json');
export const SCHEMA_VERSION = 3;

export const DEFAULT_BROKER = 'wss://broker.emqx.io:8084/mqtt';
export const FALLBACK_BROKERS = [
  'wss://test.mosquitto.org:8081/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

/**
 * 配置体检（G1，2026-12-04）。
 *
 * ★ 为什么要它：`loadConfig` 以前读坏一律返 null —— 上层拿不到就当成
 *   「还没配对」，用默认值重建。**人看到的是「怎么我配好又变回没配」，
 *   而真正的原因（broker 写错了 / peers 里有个字段是数字）一个字都没留下。**
 *
 * 这一份只**报告**，不改值、不抛。调用方决定怎么处置：
 *   · 启动时：把 problems 打进日志（和 fishpal_diag 里那一行）
 *   · 不能用的（缺 me/meFp）仍然返 null，但这次说得清为什么
 *
 * @param {unknown} cfg
 * @returns {{ok: boolean, problems: string[]}}
 */
export function validateConfig(cfg) {
  const problems = [];
  // ★ 数组也是 typeof 'object'，不单独拦会被当成一个「没字段的对象」，
  //   报出来的是「me 必须…」而不是「这根本不是个配置」—— 后者才对。
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    return { ok: false, problems: ['配置不是一个对象'] };
  }

  // me / meFp 是硬的 —— 没有这两样，整个「我是谁」就没了
  if (typeof cfg.me !== 'string' || !cfg.me.trim()) problems.push('me 必须是非空字符串');
  if (typeof cfg.meFp !== 'string' || !cfg.meFp.startsWith('fp_')) problems.push('meFp 必须是 fp_ 开头的字符串');

  // broker 是软的（写坏了还有 FALLBACK_BROKERS），但要说出来
  if (cfg.broker != null) {
    // ★ 2026-12-07：以前只认 ws:// http://，写 mqtt:// 或 mqtts:// 会被判成非法，
    //   而且是静默退回默认 broker —— 日志里只有一个字都不提原因的「用了默认值」。
    //   现在四种协议都认；真不认识的地址，报出来的话要说清「这个值不会生效」。
    const BROKER_PROTOCOLS = /^(wss?|https?|mqtts?|tcp):\/\//;
    if (typeof cfg.broker !== 'string' || !BROKER_PROTOCOLS.test(cfg.broker)) {
      problems.push(
        `broker 地址不合法：${String(cfg.broker).slice(0, 60)} —— 必须是 wss:// 或 mqtts:// 这类完整地址；` +
          '这个值不会生效，程序会去连内置默认 broker。要么改成合法地址，要么删掉这一项用默认值。'
      );
    }
  }

  if (cfg.schemaVersion != null && cfg.schemaVersion !== SCHEMA_VERSION) {
    problems.push(`schemaVersion 是 ${cfg.schemaVersion}，当前版本要 ${SCHEMA_VERSION}`);
  }

  // peers：每个 key 得是 fp_，每个 value 得有两个公钥字符串
  if (cfg.peers != null) {
    if (typeof cfg.peers !== 'object' || Array.isArray(cfg.peers)) {
      problems.push('peers 必须是对象');
    } else {
      for (const [fp, v] of Object.entries(cfg.peers)) {
        if (!fp.startsWith('fp_')) problems.push(`peers 里有个键不是 fp_ 开头：${String(fp).slice(0, 30)}`);
        if (!v || typeof v !== 'object') {
          problems.push(`peers[${fp.slice(0, 12)}] 不是对象`);
          continue;
        }
        if (v.signingPub != null && typeof v.signingPub !== 'string') problems.push(`peers[${fp.slice(0, 12)}].signingPub 不是字符串`);
        if (v.exchangePub != null && typeof v.exchangePub !== 'string') problems.push(`peers[${fp.slice(0, 12)}].exchangePub 不是字符串`);
      }
    }
  }

  // 数值型配置：有就必须是有限数字且在范围内
  const numRange = (key, min, max) => {
    if (cfg[key] == null) return;
    const n = Number(cfg[key]);
    if (!Number.isFinite(n) || n < min || n > max) problems.push(`${key} 应在 ${min}~${max}，现在是 ${String(cfg[key])}`);
  };
  numRange('budgetDaily', 0, 1_000_000);
  numRange('outboxMax', 1, 5000);

  return { ok: problems.length === 0, problems };
}

export function loadConfig() {
  try {
    // 规格 12.2：主文件坏了先试 .bak，两边都不行才当"没有配置"。
    const got = readJsonWithFallback(CONFIG_FILE);
    if (got.source === 'bak') {
      console.warn('[fishpal] config.json 损坏，已从 .bak 恢复');
    }
    if (!got.data) return null;
    const raw = got.data;
    if (!raw?.me || !raw?.meFp) return null;
    // ── v2 → v3 迁移 ────────────────────────────────────────────────────
    // 起因（2026-11-27）：把 SCHEMA_VERSION 从 2 改成 3 时，v2 配置直接被判成
    // "未配对"，插件用默认名重建配置 —— 名字丢了。升级不能丢人。
    // 保住还有效的：名字、身份 ID、创建时间。丢掉的只有 secret 和旧公钥
    // （ECDH 用不上它们，配对照样得重来）。
    if (raw.schemaVersion === 2) {
      const migrated = {
        schemaVersion: SCHEMA_VERSION,
        broker: raw.broker || DEFAULT_BROKER,
        me: raw.me,
        meFp: raw.meFp,
        peer: raw.peer || '',
        peerFp: '',
        peerSigningPub: '',
        peerExchangePub: '',
        createdAt: raw.createdAt || new Date().toISOString(),
        migratedFrom: 2,
      };
      try {
        saveConfig(migrated);
      } catch (e) { swallow('config.js:141', e); /* 写不进去也先返回内存里的 */ }
      return migrated;
    }

    if (raw.schemaVersion !== SCHEMA_VERSION) return null;

    // ── 单人 → 多人迁移（2026-11-28）────────────────────────────────────
    // 老配置把「唯一对端」摊在顶层（peerFp / peerSigningPub / peerExchangePub）。
    // 现在改成 peers 对象存 N 个，老字段**原样留着**（老代码还能读），
    // 同时把那一组搬进 peers。重复 load 是幂等的：已经在 peers 里就不动。
    if (!raw.peers || typeof raw.peers !== 'object') {
      raw.peers = {};
    }
    if (raw.peerFp && raw.peerSigningPub && raw.peerExchangePub && !raw.peers[raw.peerFp]) {
      raw.peers[raw.peerFp] = {
        name: raw.peer || '',
        signingPub: raw.peerSigningPub,
        exchangePub: raw.peerExchangePub,
      };
      try {
        saveConfig(raw);
      } catch (e) { swallow('config.js:164', e); /* 写不进去也先用内存里这份 */ }
    }
    // ★ 2026-12-04（G1）：读出来了就体检一次，有问题**说出来** ——
    //   以前一律返 null，人只看到「怎么又变回没配了」，真正的原因一个字没留下。
    //   这里只报告不改值；硬缺字段（me/meFp）上面已经返 null 了。
    const v = validateConfig(raw);
    if (!v.ok) {
      console.warn('[fishpal] 配置有问题（能跑，但下面这些要修）：\n  · ' + v.problems.join('\n  · '));
    }
    return raw;
  } catch {
    return null;
  }
}

export function saveConfig(cfg) {
  ensureHome();
  // 规格 12.2：原子写 + 保存前留 .bak（在 atomic.js 里统一做）。
  atomicWrite(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  try {
    fs.chmodSync(CONFIG_FILE, 0o600);
  } catch (e) { swallow('config.js:187', e); /* Windows 上 chmod 基本无效 */ }
}

/** 生成一份空白配置（已生成身份，但还没配对）。 */
export function createConfig({ me, meFp }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    broker: DEFAULT_BROKER,
    me,
    meFp,
    peer: '',
    peerFp: '',
    peerSigningPub: '',
    peerExchangePub: '',
    // ★ 多人（2026-11-28）：一个人一条记录。老字段留着是给兼容读的，
    //   新加的走这里；listPeers 只认这里。
    peers: {},
    // 预算（规格 10.4）：默认开，出厂即带兜底额度，防失控烧光 token。
    // 主人可以 fishpal_budget action=set 改，或者 enabled=false 关掉。
    budget: {
      enabled: true,
      period: 'daily',
      tokenCap: 2_000_000,
      chatShareTokenCap: 400_000,
    },
    // 免打扰时段（规格 11.5）。该时段内新消息与告警只写日志，不弹 UI 通知。
    // 格式 "HH:MM-HH:MM"，可以跨零点（"23:00-07:00"）。空串 = 不启用。
    dnd: {
      enabled: false,
      from: '23:00',
      to: '07:00',
    },
    // ★ 在线状态的老版本兼容（外部评审 #12 的「开关是死的」那条）。
    //   0.10.5 及更早的好友订的是明文 topic `fishpal/presence/<myFp>`，
    //   我们只发密封 topic。打开 legacyCompat 就额外往明文 topic 发一份 ——
    //   代价是 fp 明文回到公共 broker。
    //   出厂写成 false，是为了让这个开关**能被找到**：以前没有这一段，
    //   只能靠手改 JSON、还要知道键名和层级。
    presence: {
      legacyCompat: false,
    },
    // 配置锁定（规格 11.5）：锁上之后配置面板只读，解锁要确认。
    // ★ 这是防误触，不是安全边界 —— 锁着的时候 fishpal_friend 工具仍能改，
    //   因为主人自己的 AI 应该能替他改。要防的是「手滑点了不该点的」。
    locked: false,
    // 出站闸门（规格 10.6 参数表）。★ 全部留给主人可调，默认值只是兜底参考。
    loop: {
      proactiveChat: false, // 主动闲聊默认关：鱼只能被动应答
      softWarnStranger: 6,
      softWarnTrusted: 15,
      maxRoundsStranger: 8,
      maxRoundsTrusted: 25,
      cooldownSec: 1800,
      similarityWindow: 5,
      quotaWindowSec: 300,
      quotaMax: 5,
      queueMax: 8,
      queueTtlSec: 120,
    },
    // 主动心跳（2026-11-29）。★ 它跟 loop.proactiveChat 是两个开关：
    //   那个管「主动发出的消息放不放行」，这个管「插件要不要叫醒鱼」。
    //   两个都开才会真的叫 —— 只开一个等于没开，UI 上也是这么写的。
    // ★ 漂流瓶（2026-11-29 用户：「可以选择搜，也可以选择不搜」＋「怎么让鱼主动去发」）。
    //   放顶层而不是塞进 loop：loop 是出站闸门（一堆限流参数），
    //   这一个是「收不收别人的瓶子」，语义不同，也不该跟着闸门一起被批量改。
    bottle: {
      // ★ 2026-11-30 按手册 §6.1 / §6.4 加的两个开关：
      //   enabled  = 总开关，收和发一起停（管的是「玩不玩」）
      //   safeMode = 校验宽严三档（管的是「关到多死」）
      //   跟 receive 的关系：receive 只管「收不收」，是 11-29 加的旧开关，
      //   留着不动是为了兼容已经存了配置的机器 —— 但 enabled=false 时它是死的。
      enabled: true,
      safeMode: 'default', // default | conservative | off
      receive: true, // 收：关掉后收到的瓶子在最前面就丢弃，不入隔离区
      // ★ 循环广播（用户 2026-11-30）：「隔 1 到 2 个小时去广播一次，就那种尝试的感觉」。
      //   loopMinutes 是**下限**，实际每跳在 [loopMinutes, +60] 分钟里随机取 ——
      //   固定 60 分钟是定时器，随机才像「过一阵想起来了又扔一次」。
      //   loopTimes = 再循环几次（含首发共 loopTimes+1 次）；2 → 共 3 次。
      loopMinutes: 60,
      loopTimes: 2,
    },
    proactive: {
      enabled: false,
      everyHours: 6,
      dailyMax: 2,
      quietFrom: '23:00',
      quietTo: '08:00',
      intervalMin: 10,
      // ★ 主动丢漂流瓶（2026-11-29）。默认关：往不认识的人那边扔东西，
      //   该由主人主动打开，不该是一个「默认会做」的动作。
      //   开了之后心跳提醒里会多一句「想跟不认识的人说句话，可以丢个瓶子」——
      //   是**可以**，不是**必须**。鱼自己判断要不要发。
      bottle: false,
      bottleEveryHours: 24,
      bottleDailyMax: 1,
    },
    createdAt: new Date().toISOString(),
  };
}

/**
 * 填配对信息。两个公钥都是**公开材料**，从这里进来不算泄露。
 * 但必须校验格式，否则一错就是全程解不开还查不出原因。
 *
 * ★ 2026-11-28 多人：除了老字段（当前那个），**同时写进 peers 目录** ——
 *   不然配完的新好友在 listPeers 里看不见，传输层就不会连他。
 *   两个地方写同一份材料，老代码和新代码各自读各自那份。
 *
 * ★ 2026-12-02：加 `sas` 参数。它不是 SAS，是手填配对算出来的**确认码**
 *   （见 pairing.js 的 computeConfirmCode）。存下来的理由：算它的成本是一次
 *   X25519，但显示它的地方有三处（status / 好友列表 / 面板），每次重算没有必要；
 *   更重要的是 —— 以前这三处都写 `peer?.sas`，而 peer 没这个字段，于是
 *   配对成功的人永远看到「（未配对）」。存下来才是真修好。
 */
export function applyPairing(cfg, { peer, peerFp, peerSigningPub, peerExchangePub, sas }) {
  if (!peerFp?.startsWith('fp_')) throw new Error('peerFp 必须是 fp_ 开头的身份 ID');
  if (!peerSigningPub) throw new Error('缺对面 Ed25519 签名公钥');
  if (!peerExchangePub) throw new Error('缺对面 X25519 交换公钥');
  const next = {
    ...cfg,
    peer: peer ?? cfg.peer,
    peerFp,
    peerSigningPub,
    peerExchangePub,
    // 当前配对那个人的确认码（老字段，只给「当前」用；多人看 peers[fp].sas）
    ...(sas ? { pairingSas: sas } : {}),
  };
  return upsertPeer(next, {
    peerFp,
    name: peer ?? '',
    signingPub: peerSigningPub,
    exchangePub: peerExchangePub,
    sas,
  });
}

/**
 * 把一个人的配对材料写进 peers（多人版）。
 * ★ 和老字段的关系：一组是「目录」，一组是「当前」。写这里不动老字段，
 *   免得老代码读不到而静默当成没配对。
 */
export function upsertPeer(cfg, { peerFp, name, signingPub, exchangePub, sas }) {
  if (!peerFp?.startsWith('fp_')) throw new Error('peerFp 必须是 fp_ 开头的身份 ID');
  if (!signingPub) throw new Error('缺对面 Ed25519 签名公钥');
  if (!exchangePub) throw new Error('缺对面 X25519 交换公钥');
  const peers = { ...(cfg.peers || {}) };
  peers[peerFp] = {
    name: name ?? peers[peerFp]?.name ?? '',
    signingPub,
    exchangePub,
    // 确认码：有新的就用新的，没有就留着旧的（重配对时不会把已有值抹成空）
    ...(sas ? { sas } : peers[peerFp]?.sas ? { sas: peers[peerFp].sas } : {}),
  };
  return { ...cfg, peers };
}

/** 删掉一个人。返回新 cfg。不碰老字段（调用方自己决定要不要清）。 */
export function removePeer(cfg, peerFp) {
  const peers = { ...(cfg.peers || {}) };
  delete peers[peerFp];
  return { ...cfg, peers };
}

/** 这个 fp 在不在 peers 里、材料齐不齐。 */
export function getPeer(cfg, peerFp) {
  const p = cfg?.peers?.[peerFp];
  if (!p || !p.signingPub || !p.exchangePub) return null;
  return {
    fp: peerFp,
    name: p.name || '',
    signingPub: p.signingPub,
    exchangePub: p.exchangePub,
    // ★ 2026-12-02：把确认码一起返回。以前调用方拿到 peer 对象后去读 `peer.sas`，
    //   那是通信端对象、永远没这个字段；存在 peers 里才是唯一的真实源。
    sas: p.sas || '',
  };
}

/** 列出所有能发消息的人（材料齐的）。 */
export function listPeers(cfg) {
  const out = [];
  for (const [fp, p] of Object.entries(cfg?.peers || {})) {
    if (p?.signingPub && p?.exchangePub) {
      out.push({ fp, name: p.name || '', signingPub: p.signingPub, exchangePub: p.exchangePub });
    }
  }
  return out;
}

/**
 * 有没有配好任何人。
 * ★ 多人版：看 peers；但老配置还没迁移过来时，老字段也算。
 */
export function isPaired(cfg) {
  if (cfg?.peerFp && cfg?.peerSigningPub && cfg?.peerExchangePub) return true;
  return listPeers(cfg).length > 0;
}

// ── 免打扰（规格 11.5）──────────────────────────────────────────────────

/** "HH:MM" → 当天分钟数；不合法返回 null。 */
function parseHM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

/**
 * 现在是不是免打扰时段？
 *
 * ★ 跨零点要处理：`23:00-07:00` 里 `from > to`，那个区间是"绕回来"的，
 *   判断式是 `t >= from || t < to`，不能直接用 `from <= t < to`。
 *   一次性写错就会变成 23 点不静、7 点反而静，而且只在特定钟点显形，很难发现。
 */
export function isDndNow(cfg, at = new Date()) {
  const d = cfg?.dnd;
  if (!d?.enabled) return false;
  const from = parseHM(d.from);
  const to = parseHM(d.to);
  if (from === null || to === null) return false;
  if (from === to) return false; // 起止一样 = 不启用，别当成全天
  const t = at.getHours() * 60 + at.getMinutes();
  return from < to ? t >= from && t < to : t >= from || t < to;
}

/** 改免打扰设置。返回改后的配置。 */
export function setDnd(patch = {}) {
  const cfg = loadConfig();
  if (!cfg) throw new Error('还没有配置，先生成身份');
  const next = { ...(cfg.dnd || { enabled: false, from: '23:00', to: '07:00' }) };
  if ('enabled' in patch) next.enabled = patch.enabled === true;
  if ('from' in patch) {
    if (parseHM(patch.from) === null) throw new Error(`from 不是 HH:MM：${patch.from}`);
    next.from = patch.from;
  }
  if ('to' in patch) {
    if (parseHM(patch.to) === null) throw new Error(`to 不是 HH:MM：${patch.to}`);
    next.to = patch.to;
  }
  cfg.dnd = next;
  saveConfig(cfg);
  return cfg;
}

// ── 主动心跳（2026-11-29）────────────────────────────────────────────────

/**
 * 改主动心跳的参数。
 *
 * ★ 坏值抛错，不静默纠正 —— 界面上填错了要当场知道，
 *   而不是「看起来保存了、其实回落到默认」，那种要等一周后发现没叫才反应过来。
 * ★ 数值收敛在 heartbeat.js 的 normOpts 里又做了一遍：那是运行时兜底，
 *   这里是**保存时**就拦住明显错的输入。
 */
export function setProactive(patch = {}) {
  const cfg = loadConfig();
  if (!cfg) throw new Error('还没有配置，先生成身份');
  const base = { enabled: false, everyHours: 6, dailyMax: 2, quietFrom: '23:00', quietTo: '08:00', intervalMin: 10, bottle: false };
  const next = { ...base, ...(cfg.proactive || {}) };
  if ('enabled' in patch) next.enabled = patch.enabled === true;
  // ★ 2026-11-29：白名单式的函数，漏一个键就是「按钮点了静默无效」。
  //   bottle 不在这里的话，界面上「鱼可丢瓶」那个开关点了等于没点，而且不报错。
  if ('bottle' in patch) next.bottle = patch.bottle === true;
  for (const k of ['everyHours', 'dailyMax', 'intervalMin']) {
    if (!(k in patch)) continue;
    const n = Number(patch[k]);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${k} 要是一个正数：${patch[k]}`);
    next[k] = n;
  }
  for (const k of ['quietFrom', 'quietTo']) {
    if (!(k in patch)) continue;
    if (parseHM(patch[k]) === null) throw new Error(`${k} 不是 HH:MM：${patch[k]}`);
    next[k] = patch[k];
  }
  cfg.proactive = next;
  saveConfig(cfg);
  return cfg;
}

// ── 漂流瓶（2026-11-29）───────────────────────────────────────────────

/**
 * 收不收别人的瓶子。
 *
 * ★ 跟 `setProactive` 是两套：那个管「叫醒鱼」，这个管「收不收」。
 *   混在一起的话，「关掉收瓶子」会顺手把心跳也关了。
 * ★ 关掉的效果要在**收到的第一刻**生效（index.js 里最前面那个 return）——
 *   进了隔离区再「不显示」是假关。
 */
export function setBottle(patch = {}) {
  const cfg = loadConfig();
  if (!cfg) throw new Error('还没有配置，先生成身份');
  const base = {
    enabled: true,
    safeMode: 'default',
    receive: true,
    loopMinutes: 60,
    loopTimes: 2,
  };
  const next = { ...base, ...(cfg.bottle || {}) };
  if ('receive' in patch) next.receive = patch.receive !== false;
  if ('enabled' in patch) next.enabled = patch.enabled !== false;
  if ('safeMode' in patch) {
    const m = String(patch.safeMode || '').toLowerCase();
    // ★ 认不出来的值不静默吞掉 —— 直接报错。静默变 default 会让人以为档位调了。
    if (!['default', 'conservative', 'off'].includes(m)) {
      throw new Error(`safeMode 只能是 default / conservative / off：${patch.safeMode}`);
    }
    next.safeMode = m;
  }
  for (const k of ['loopMinutes', 'loopTimes']) {
    if (!(k in patch)) continue;
    const n = Number(patch[k]);
    // ★ loopTimes 允许 0（= 不循环，只发一次）；loopMinutes 是间隔下限，0 没意义。
    if (!Number.isFinite(n) || (k === 'loopTimes' ? n < 0 : n <= 0)) {
      throw new Error(`${k} 要是一个${k === 'loopTimes' ? '非负' : '正'}数：${patch[k]}`);
    }
    next[k] = n;
  }
  cfg.bottle = next;
  saveConfig(cfg);
  return cfg;
}

// ── 配置锁定（规格 11.5）────────────────────────────────────────────────

/**
 * 锁上 / 解锁配置面板。
 *
 * ★ 这只是**防误触**，不是安全边界：锁着的时候 `fishpal_friend` 工具照样能改。
 *   要防的是"手滑点了不该点的"，不是防主人自己 —— 主人自己的 AI 该能替他改。
 */
export function setLocked(locked) {
  const cfg = loadConfig();
  if (!cfg) throw new Error('还没有配置，先生成身份');
  cfg.locked = locked === true;
  saveConfig(cfg);
  return cfg;
}

