import { swallow } from './swallow.js';
/**
 * 漂流瓶的统一闸门：开关 / 安全模式 / 出站隐私预检 / 入站哈希去重。
 *
 * ★ 为什么要单独一个文件：
 *   这几件事原本散在三处（index.js 里调 scanOutbound、bottle-dedup 里按 id 去重、
 *   config 里只有 proactive.bottle 那一个别的开关）。手册 §6 要求它们是一套东西：
 *   总开关一关，收发都该停；安全模式一调，出站和入站要一起变严。
 *   拆在三个地方写，早晚有一处忘掉 —— 那就是「开关点了等于没点」的那种 bug。
 *
 * ★ 2026-11-30 按《后续开发手册 v1.0》§3.3 / §4.4 / §5.4 / §6.1 / §6.4 落地。
 */

import fs from 'node:fs';
import path from 'node:path';
import * as pii from './pii.js';

// ---------------------------------------------------------------------------
// 安全模式
// ---------------------------------------------------------------------------

/**
 * 三档。手册 §6.4 说「默认 / 保守 / 关闭」。
 *
 * ★ 这三档改的是**校验的宽严**，不是「收不收瓶子」：
 *   - off       = 整个漂流瓶功能关掉（收发都不做），这是主人说「我不想玩这个」
 *   - default   = 手册 §4 的全套校验，PII 只扫常规 7 类
 *   - conservative = 全套校验 + 连高熵串也扫 + 出站正文一律不许带任何 PII
 *
 * ★ 别把 off 理解成「只停发送」—— 只停发送的话，别人还能往你隔离区里灌东西，
 *   主人以为关了，其实还在收。那就是最坏的那种「以为关了」。
 */
export const SAFE_MODES = Object.freeze(['default', 'conservative', 'off']);

/** 从配置里读安全模式 —— 认不出来的值一律回 default，不静默变成 off */
export function safeMode(cfg) {
  const raw = String(cfg?.bottle?.safeMode || '').trim().toLowerCase();
  return SAFE_MODES.includes(raw) ? raw : 'default';
}

/**
 * 漂流瓶功能开不开。
 *
 * ★ 两个开关是「与」的关系，故意不合并成一个：
 *   - `bottle.enabled` 是主人想不想玩
 *   - `bottle.safeMode === 'off'` 是主人要关到多死
 *   主人可能想玩但把安全模式调到保守（enabled=true, safeMode=conservative）；
 *   也可能临时整个关掉（enabled=false，模式不动）。
 *   合并成一个的话，「临时关一下」会把他调的档位也抹掉。
 */
export function enabled(cfg) {
  if (cfg?.bottle?.enabled === false) return false;
  return safeMode(cfg) !== 'off';
}

// ---------------------------------------------------------------------------
// 出站：隐私预检
// ---------------------------------------------------------------------------

/**
 * 发瓶子之前的隐私预检 —— 手册 §3.3。
 *
 * 返回 { ok, blocked, reason, hits, mode }
 *
 * ★ `conservative` 比 `default` 严在哪：多了 high_entropy 这一类。
 *   default 不扫它，因为正常技术笔记里 24 位以上的字母数字串太常见（订单号、hash 片段），
 *   扫了会把正常内容拦掉一半。保守档是主人自己选的，那就严一点。
 */
export function checkOutbound(text, cfg) {
  const mode = safeMode(cfg);
  if (!enabled(cfg)) return { ok: false, blocked: true, reason: '漂流瓶功能关着', hits: [], mode };

  const body = String(text ?? '');
  const res = pii.scanPii(body);

  // 保守档：额外扫高熵串
  const extra = [];
  if (mode === 'conservative') {
    // 用简单的高熵启发：24 位以上、字母数字混合、没有中文
    const m = body.match(/\b[A-Za-z0-9+/=_-]{24,}\b/g) || [];
    for (const tok of m.slice(0, 3)) {
      // ★ 判据改过一次：原写法 `!A && !B || !C` 被优先级坑了（等于 `(!A && !B) || !C`）。
      //   真正想要的是「至少同时具备两类字符」才算像密钥：
      //   纯小写的长拼音不是密钥（中文名转拼音就是这种），纯数字的长串也不是（订单号）。
      //   密钥的典型样子是「数字 + 大小写混合」里的两种以上。
      const hasDigit = /\d/.test(tok);
      const hasUpper = /[A-Z]/.test(tok);
      const hasLower = /[a-z]/.test(tok);
      const kinds = (hasDigit ? 1 : 0) + (hasUpper ? 1 : 0) + (hasLower ? 1 : 0);
      if (kinds < 2) continue;
      extra.push({ type: '高熵串', count: 1, sample: tok.slice(0, 6) + '***', via: 'plain' });
    }
  }

  const hits = [...res.hits, ...extra];
  if (hits.length === 0) return { ok: true, blocked: false, reason: '', hits, mode };

  const names = hits.map((h) => `${h.type}${h.count > 1 ? ` ×${h.count}` : ''}`).join('、');
  return {
    ok: false,
    blocked: true,
    reason: `正文里有不能发出去的东西：${names}。改掉再放行。`,
    hits,
    mode,
  };
}

// ---------------------------------------------------------------------------
// 入站：正文哈希去重（手册 §4.4 + §5.4）
// ---------------------------------------------------------------------------

const HASH_FILE = 'bottle-hash.json';
const MAX_HASH = 2000;
const HASH_TTL_MS = 30 * 24 * 3600_000;

function hashPath(dir) {
  return path.join(dir, HASH_FILE);
}

function loadHashes(dir) {
  try {
    const raw = fs.readFileSync(hashPath(dir), 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function saveHashes(dir, all) {
  const now = Date.now();
  const keys = Object.keys(all).filter((k) => now - (Number(all[k]?.at) || 0) < HASH_TTL_MS);
  // 超量时按时间砍最老的
  const kept = keys.length > MAX_HASH
    ? keys.sort((a, b) => (Number(all[a].at) || 0) - (Number(all[b].at) || 0)).slice(keys.length - MAX_HASH)
    : keys;
  const out = {};
  for (const k of kept) out[k] = all[k];
  try {
    fs.writeFileSync(hashPath(dir), JSON.stringify(out), 'utf8');
  } catch (e) { swallow('bottle-gate.js:140', e); /* 写不进去不影响收瓶子本身 */ }
}

/**
 * 入站正文去重 —— 手册 §4.4：「本机维护已接收哈希库，相同哈希仅保留最先到达的一条」。
 *
 * ★ 和 bottle_id 去重的区别（两个都要留着）：
 *   bottle_id 去重挡的是「同一只瓶子发了几遍」（我们自己的循环广播）；
 *   哈希去重挡的是「换个 bottle_id 重发同样的字」—— 攻击者改个 id 就能绕过前者，
 *   但要重新算 PoW（PoW 的 base 里含 bottle_id），所以哈希去重是「让他多花那笔算力」。
 *
 * ★ 键是 anon_pub + content（手册 §5.4）：同一个人发两遍同样的字 → 同键丢弃；
 *   两个人各发一遍同样的字 → 不同键都留（那可能是撞梗，不是刷屏）。
 *
 * 返回 { duplicate, hash }
 */
export function checkInboundHash(dir, pkt, cfg) {
  const mode = safeMode(cfg);
  if (mode === 'off') return { duplicate: false, hash: '' };
  // 只对「瓶子」去重 —— 回信走自己那条「一只瓶子只收一条」的闸门
  if (pkt?.type !== 'bottle') return { duplicate: false, hash: '' };

  const hash = pii.contentHash(pkt.anon_pub, pkt.text);
  const all = loadHashes(dir);
  if (all[hash]) return { duplicate: true, hash };

  all[hash] = { at: Date.now(), bottleId: String(pkt.bottle_id || '').slice(0, 40) };
  saveHashes(dir, all);
  return { duplicate: false, hash };
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

/** 给 UI / 诊断用的一行现状 */
export function status(cfg, dir) {
  const mode = safeMode(cfg);
  let hashCount = 0;
  try {
    hashCount = Object.keys(loadHashes(dir)).length;
  } catch {
    hashCount = 0;
  }
  return {
    enabled: enabled(cfg),
    safeMode: mode,
    hashCount,
    piiRules: Object.keys(pii.PII_RULES).length,
  };
}
