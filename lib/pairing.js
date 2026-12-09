import { swallow } from './swallow.js';
/**
 * 配对状态机（规格 3.2 / 3.3）。
 *
 * 跟 v0.5 以前的做法差在哪：**以前的 SAS 是拿身份长期密钥算的，而且没有"中止"这个动作。**
 * 规格要的是：每次配对生成**临时** X25519，用完销毁；SAS 用临时公钥算；
 * 带外核对不一致就退订、删 pending、删临时密钥，并明说"可能有人冒充"。
 *
 * 流程（A = 发起方，B = 应答方）：
 *
 *   B: fishpal_request(A_fp)
 *      → pairingId = 16 字节随机
 *      → 临时 X25519 对
 *      → 发 {type:'pair-request', pairingId, from, signingPub, tmpPk, ts}，整体 Ed25519 签名
 *      → 订阅 fishpal/pair/<pairingId>
 *
 *   A: 收到请求 → 验签（用报文里的 signingPub）→ 生成自己的临时 X25519
 *      → shared = ECDH(自己的临时私钥, B 的临时公钥)
 *      → SAS = HKDF(shared, "fishpal-sas-v1" ‖ 排序后两把临时公钥, 6 字节) → 12 位十六进制
 *      → 回 {type:'pair-response', ...}
 *
 *   B: 收到应答 → 验签 → 自己也算一遍 SAS → 两个人都看到同一串 12 位
 *
 *   A/B: 带外核对（微信、当面、打电话）→ 一致就 fishpal_accept，不一致就 fishpal_abort
 *
 * ★ 验签只证明"报文没被改、是持那把私钥的人发的"，**不证明"那个人就是你以为的那条鱼"**。
 *   认人这一步只有带外核对 SAS 能做。这一点必须跟用户说清楚，不能让他以为签名就等于认识。
 */
import { generateKeyPairSync, randomBytes, createPublicKey, createPrivateKey, hkdfSync } from 'node:crypto';
import { safeRename } from './atomic.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { signPayload, verifyPayload } from './crypto.js';

const HOME = () => process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
const PENDING_FILE = () => path.join(HOME(), 'pending.json');

/** 配对主题前缀。一次性，用完退订。 */
export const PAIR_TOPIC_PREFIX = 'fishpal/pair/';

/** 临时密钥的 DER 编码（base64），跟身份密钥同一种格式，方便复用 crypto 层。 */
function exportKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

/** 生成一次性配对 ID（16 字节 → 32 位十六进制）。 */
export function newPairingId() {
  return randomBytes(16).toString('hex');
}

export function pairTopic(pairingId) {
  return PAIR_TOPIC_PREFIX + pairingId;
}

// ── SAS ───────────────────────────────────────────────────────────────────

/**
 * 按规格算 SAS：HKDF(shared, info = "fishpal-sas-v1" ‖ 排序后的两把临时公钥, 6 字节) → 12 位十六进制。
 *
 * **排序**是关键：双方算出来的字节流必须一样，否则两边 SAS 永远对不上。
 * 排序按 base64 字符串比较，不按谁先谁后 —— 谁发起不影响结果。
 */
export function computeSas(sharedSecret, tmpPubA, tmpPubB) {
  const sorted = [tmpPubA, tmpPubB].sort();
  const info = Buffer.concat([
    Buffer.from('fishpal-sas-v1', 'utf8'),
    Buffer.from(sorted[0], 'utf8'),
    Buffer.from(sorted[1], 'utf8'),
  ]);
  const out = Buffer.from(hkdfSync('sha256', sharedSecret, Buffer.alloc(0), info, 6));
  return out.toString('hex'); // 6 字节 = 12 位十六进制
}

/**
 * 手填配对用的**确认码**（2026-12-02 补）。
 *
 * ★ 它跟 SAS 长得一样（12 位十六进制），但**不是同一个东西**，别混：
 *   - SAS 用两把**一次性临时公钥**算，配完销毁 —— 中间人换不了，换了码就对不上。
 *   - 确认码用两把**长期交换公钥**算 —— 它只能证明「我们两个说的是一对人」，
 *     **证明不了「配对这一刻没人在中间换过公钥」**。
 *
 * 为什么补这个：手填配对（`applyPairing`）压根不生成临时密钥，
 * 所以 `computeSas` 在这条路上没有输入、永远算不出东西。界面上要么显示
 * 「短码还没算出来」（让人以为在等对面）、要么显示对面的码（两边对不上）。
 * 补一个确认码，至少让两边能对一下是不是同一对人。
 *
 * ★ info 前缀用 `fishpal-confirm-v1`，跟 SAS 的 `fishpal-sas-v1` 分开 ——
 *   同一个 shared 在两种前缀下不会算出同一个码，避免「以为在比 SAS 其实在比确认码」。
 *
 * @param {Buffer} sharedSecret  X25519(我的交换私钥, 对方交换公钥)
 * @param {string} myExchangePub 我的长期交换公钥（base64）
 * @param {string} peerExchangePub 对方的长期交换公钥（base64）
 */
export function computeConfirmCode(sharedSecret, myExchangePub, peerExchangePub) {
  if (!sharedSecret || !myExchangePub || !peerExchangePub) return null;
  const sorted = [String(myExchangePub), String(peerExchangePub)].sort();
  const info = Buffer.concat([
    Buffer.from('fishpal-confirm-v1', 'utf8'),
    Buffer.from(sorted[0], 'utf8'),
    Buffer.from(sorted[1], 'utf8'),
  ]);
  const out = Buffer.from(hkdfSync('sha256', sharedSecret, Buffer.alloc(0), info, 6));
  return out.toString('hex');
}

// ── 报文 ──────────────────────────────────────────────────────────────────

/**
 * 签名覆盖的字段：顺序固定，只挑协议相关的，不覆盖签名本身。
 *
 * ★ exchangePub 是**长期** X25519 公钥（配对完成后通信就用它），
 *   跟 tmpPk（一次性、用完销毁）是两样东西，别混。
 */
export function signInput(msg) {
  return JSON.stringify({
    v: 1,
    type: msg.type,
    pairingId: msg.pairingId,
    from: msg.from,
    signingPub: msg.signingPub,
    exchangePub: msg.exchangePub,
    tmpPk: msg.tmpPk,
    ts: msg.ts,
  });
}

/** 造一条配对报文（已签名）。 */
export function buildPairMessage({ type, pairingId, from, signingPub, signingPriv, exchangePub, tmpPk }) {
  const ts = Date.now();
  const body = { type, pairingId, from, signingPub, exchangePub, tmpPk, ts };
  body.sig = signPayload(signInput(body), signingPriv);
  return body;
}

/**
 * 验一条配对报文。
 * @returns {{ok:boolean, code?:string, detail?:string}}
 */
export function verifyPairMessage(msg, nowMs = Date.now(), maxSkewMs = 5 * 60_000) {
  if (!msg || typeof msg !== 'object') return { ok: false, code: 'E_PAIR_SHAPE', detail: '报文不是对象' };
  for (const k of ['type', 'pairingId', 'from', 'signingPub', 'exchangePub', 'tmpPk', 'ts', 'sig']) {
    if (typeof msg[k] !== 'string' && typeof msg[k] !== 'number') {
      return { ok: false, code: 'E_PAIR_SHAPE', detail: `缺字段 ${k}` };
    }
  }
  if (msg.type !== 'pair-request' && msg.type !== 'pair-response') {
    return { ok: false, code: 'E_PAIR_TYPE', detail: `未知类型 ${msg.type}` };
  }
  if (!/^[0-9a-f]{32}$/.test(msg.pairingId)) {
    return { ok: false, code: 'E_PAIR_SHAPE', detail: 'pairingId 不是 32 位十六进制' };
  }
  // 时间窗：配对报文也是一次性的，放太久的重放没有意义
  // ★ 2026-12-09（外部评审 #7）：原写法 Math.abs(nowMs - Number(msg.ts)) > maxSkewMs
  //   在 ts="abc" 时 Number() 得 NaN，而 NaN > x 恒 false —— **直接放行**，时间窗失效。
  //   （ts="1e999" 得 Infinity 反而被拦，所以这是单边的洞。）
  //   先要求它是有限数：不确定就拒。
  const tsNum = Number(msg.ts);
  if (!Number.isFinite(tsNum)) {
    return { ok: false, code: 'E_PAIR_SHAPE', detail: '时间戳不是有效数字' };
  }
  if (Math.abs(nowMs - tsNum) > maxSkewMs) {
    return { ok: false, code: 'E_PAIR_EXPIRED', detail: `时间戳超窗（${Math.round((nowMs - msg.ts) / 1000)} 秒）` };
  }
  // 公钥能被 Node 解出来，才算格式对 —— 不等到 ECDH 那一步才炸
  try {
    createPublicKey({ key: Buffer.from(msg.tmpPk, 'base64'), format: 'der', type: 'spki' });
    createPublicKey({ key: Buffer.from(msg.signingPub, 'base64'), format: 'der', type: 'spki' });
  } catch {
    return { ok: false, code: 'E_PAIR_KEY', detail: '公钥格式不对' };
  }
  if (!verifyPayload(signInput(msg), msg.sig, msg.signingPub)) {
    return { ok: false, code: 'E_PAIR_SIGNATURE', detail: '验签失败' };
  }
  return { ok: true };
}

// ── pending 记录（规格 3.3：失败要删干净）────────────────────────────────

/**
 * pending.json 结构：
 *   { pairingId, role:'requester'|'responder', peerFp, peer,
 *     myTmpPriv, myTmpPub, peerTmpPub, peerSigningPub, sas, at }
 *
 * ★ myTmpPriv **只活在 pending 里**，配对完成或中止就必须删掉。
 */
// ★ 2026-12-09（外部评审 #8）：以前所有配对共用**一个** pending.json，
//   savePending 整份覆盖 —— 同时发起两笔配对，第二笔的 myTmpPriv 会把第一笔冲掉，
//   第一笔回包时 finishOnResponse 直接判 E_PAIR_NO_PENDING。
//   低频，但撞上就是「配对莫名其妙失败」，而且临时私钥跟着丢了。
//   现在一笔一个文件：pending/<pairingId>.json。
//   旧的那个 pending.json 仍然读得到（升级瞬间别把进行中的配对弄丢）。

const PENDING_DIR = () => path.join(HOME(), 'pending');

/** pairingId 只留安全字符当文件名，不做任何语义解释 */
function pendingFileFor(pairingId) {
  const id = String(pairingId || '').replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(PENDING_DIR(), id + '.json');
}

function readOne(file) {
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    return p && typeof p === 'object' && p.pairingId ? p : null;
  } catch (e) {
    swallow('pairing.js 读 pending', e);
    return null;
  }
}

/**
 * 取一笔 pending。
 *   传了 pairingId → 精确取那一笔（finishOnResponse 用这个，才不会再串）。
 *   没传         → 取目录里最新的一笔；没有就退回旧的单文件 pending.json。
 */
export function loadPending(pairingId) {
  if (pairingId) {
    const one = readOne(pendingFileFor(pairingId));
    if (one) return one;
    // 回落到旧单文件，且只在 id 对得上时才算数
    const legacy = readOne(PENDING_FILE());
    return legacy && legacy.pairingId === pairingId ? legacy : null;
  }
  try {
    const dir = PENDING_DIR();
    const files = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    let best = null;
    let bestAt = '';
    for (const n of files) {
      const p = readOne(path.join(dir, n));
      if (!p) continue;
      const at = String(p.at || '');
      if (at >= bestAt) { best = p; bestAt = at; }
    }
    if (best) return best;
  } catch (e) {
    swallow('pairing.js 扫 pending 目录', e);
  }
  return readOne(PENDING_FILE());
}

/**
 * 列出所有还没处理的 pending（按时间从新到旧）。
 *
 * ★ 2026-12-09 夜（第二轮外部评审 #1）：上一版把 pending 改成一笔一文件，
 *   解决了「互相覆盖」，但 fishpal_accept 仍然无参调 consumePending() →
 *   无参分支取「最新那笔」→ **静默配错人**（两个陌生人同时发请求时，
 *   你核对了 A 的 SAS，落进配置的却是 B 的密钥）。
 *   所以这里补一个「能列出全部」的入口：accept 必须能指定接受哪一笔。
 */
export function listPending() {
  // ★ 2026-12-09 夜（第五轮评审 #3）：这里原来会**真删过期文件**，
  //   于是 `fishpal_status` 成了一个「只读命令却删文件」的命令。
  //   现在读路径只**标**过期、不删；真删在 purgeExpired()（写操作路径才调）。
  const { items } = scanPending();
  return items.filter((x) => !x.__expired);
}

/** 只读扫描：返回全部 pending（含过期的，带 __expired 标记）+ 过期的 pairingId 列表。
 *  ★ 2026-12-09 夜（第六轮评审 #3）：`fishpal_status` 以前只看 `listPending()`
 *    （过期的被过滤掉），所以它对磁盘上躺着的过期文件**完全无感** ——
 *    显示「待确认 0 笔」，而 %FISHPAL_HOME%\pending\ 里可能有钱包钥匙躺了两小时。
 *    导出这个函数就是为了让 status 能报「另有 N 笔已过期」。 */
export function scanPending() {
  const now = Date.now();
  const items = [];
  const expiredIds = [];
  const mark = (p, file) => {
    if (!p) return;
    let at = Date.parse(String(p.at || ''));
    // at 缺失或不是 ISO 时用文件 mtime 兜底
    if (!Number.isFinite(at)) {
      try { at = fs.statSync(file).mtimeMs; } catch { at = NaN; }
    }
    if (!Number.isFinite(at) || now - at > PENDING_TTL_MS) {
      p.__expired = true;
      expiredIds.push(p.pairingId);
    }
    items.push(p);
  };
  try {
    const dir = PENDING_DIR();
    if (fs.existsSync(dir)) {
      for (const n of fs.readdirSync(dir)) {
        if (n.endsWith('.json')) {
          const file = path.join(dir, n);
          mark(readOne(file), file);
        }
      }
    }
  } catch (e) { swallow('pairing.js 扫 pending 目录', e); }
  const legacy = readOne(PENDING_FILE());
  if (legacy && !items.some((x) => x.pairingId === legacy.pairingId)) mark(legacy, PENDING_FILE());
  items.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  return { items, expiredIds };
}

/** 真删过期的那几笔（只在写操作路径调用）。返回删了几笔。 */
export function purgeExpired() {
  const { expiredIds } = scanPending();
  for (const id of expiredIds) clearPending(id);
  return expiredIds.length;
}

/**
 * pending 最长活多久（毫秒）。
 *
 * ★ 2026-12-09 夜（第四轮评审 #2）：原来是 10 分钟 —— 那是照「报文时间窗 5 分钟 ×2」
 *   定的，但 **accept 这一步是人手动做的**（发微信核对 SAS、等对面回、对面不在电脑前）。
 *   10 分钟把「想等多久都行」收成了硬过期，而且是静默的：用户看到「当前有 0 笔」，
 *   根本不知道是过期被清。
 *   ⇒ 拉到 60 分钟（报文窗的 12 倍），并且 prune 时记数，让 accept 能说清「是过期」。
 */
const PENDING_TTL_MS = 60 * 60_000;

// ★ 2026-12-09 夜（第五轮评审 #1）：原来这里是模块级的 `lastPruned` 计数 ——
//   **谁先扫谁把它清零**。`fishpal_status` 一看（它也调 listPending），
//   accept 拿到就是 0，第 2 条的修复在「先看一眼状态」之后完全失效。
//   现在不发全局计数：每次扫描自己算出 expiredIds 交回去（selectPending().expiredIds）。

/**
 * 清掉过期的 pending（规格 3.3「删干净」的另一半）。
 *
 * ★ 以前只有「成功 accept」和「fishpal_abort」两条路径会删。崩溃、超时放弃、
 *   SAS 对不上又没手动 abort 的，**临时私钥就永久留在 pending/ 里**。
 * ★ 2026-12-09 夜（第六轮评审 #2）：这里原来叫 `pruneExpired()` 并在 `loadPending`
 *   里被调用 —— 第五轮把它改成空壳之后忘了收尾，注释还写着「顺手扫一遍、直接删」，
 *   实现是 `return 0`。看代码的人会以为它还在干活。空壳已删。
 *
 * ★ 清理发生在**写路径**，一共三处：`savePending`（含 startRequest）、
 *   `selectPending`（accept）、`abortPairing`。读路径（`listPending` / `scanPending`）
 *   只**标**过期、不动文件 —— 那是第五轮定的规矩。
 */
/**
 * 从多笔 pending 里挑出**要接受的那一笔**。
 *
 * ★ 2026-12-09 夜（第二轮外部评审 #1）：fishpal_accept 以前是无参 consumePending()，
 *   内部取「at 最新那笔」。两个陌生人同时发请求时，你核对了 A 的 SAS，
 *   实际落进配置的却是 B 的密钥 —— 这是**静默配错人**，比原来「互相覆盖」更糟。
 *
 * 这里的规矩只有三条，按顺序：
 *   ① 指定了 pairingId/peerFp → 就那一笔，找不到就失败（不退回「随便挑一笔」）；
 *   ② 只有一笔 → 就是它；
 *   ③ 多笔且没指定 → **拒绝**，把清单交回去让人选。绝不静默挑。
 *
 * @returns {{ ok: boolean, mat?: object, reason?: string, all: object[] }}
 */
export function pickPending(all, opts = {}) {
  const wantId = String(opts.pairingId ?? '').trim();
  const wantFp = String(opts.peerFp ?? '').trim();
  const list = Array.isArray(all) ? all : [];
  // ★ 2026-12-09 夜（第三轮评审 #4）：旧的 consumePending 有一道完整性检查，
  //   换成纯函数 pickPending 时丢了。requester 那笔在对方应答前 peerSigningPub /
  //   peerExchangePub 全是 null —— accept 拿到它会在 config 层抛「缺对面签名公钥」，
  //   用户看到的是未捕获异常，而且配对通道已经被 closePairTransport() 关了。
  //   这里先判，缺了返回 incomplete，让 accept 出人话、不关通道。
  const done = (mat) => (mat && mat.peerSigningPub && mat.peerExchangePub
    ? { ok: true, mat, all: list }
    : { ok: false, reason: 'incomplete', mat, all: list });
  if (wantId) {
    const mat = list.find((p) => p.pairingId === wantId);
    return mat ? done(mat) : { ok: false, reason: 'id-not-found', all: list };
  }
  if (wantFp) {
    const mat = list.find((p) => p.peerFp === wantFp);
    return mat ? done(mat) : { ok: false, reason: 'fp-not-found', all: list };
  }
  if (list.length === 0) return { ok: false, reason: 'empty', all: list };
  if (list.length === 1) return done(list[0]);
  return { ok: false, reason: 'ambiguous', all: list };
}

export function savePending(p) {
  // ★ 2026-12-09 夜（第六轮评审 #1）：**这里原来没有 purgeExpired()** ——
  //   CHANGELOG 写了「写路径（selectPending / savePending / abort）都调」，
  //   实际全仓只有 selectPending 调了。
  //   后果是最常见的两条「就这样算了」路径 —— requester 超时没人应、陌生人
  //   请求你不理 —— 那笔带 myTmpPriv 的 json 会**永久留在 pending/ 里**，
  //   第三轮修掉的问题在「没有后续动作」的路径上原样复发。
  //   savePending 本来就是写路径，顺手清一遍正好符合第五轮定的读/写拆分。
  purgeExpired();
  const file = pendingFileFor(p.pairingId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  // ⚠️ mode: 0o600 在 Windows 上**被 Node 直接忽略** —— 实际继承父目录 ACL。
  //    写它是因为 POSIX 上有用（Linux/macOS 会尊重）；在 Windows 上别指望它是权限隔离，
  //    真正的边界是这个文件不落在别人能读到的地方（FISHPAL_HOME 默认在用户主目录下）。
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2), { encoding: 'utf8', mode: 0o600 });
  safeRename(tmp, file);
  // 已经迁到分文件了，旧的那份清掉，免得 loadPending() 又把它当「最新」
  // ★ 2026-12-09 夜（外部评审 #12）：以前这里**只 unlink，失败就 swallow**。
  //   后果：Windows 上文件被占用时 unlink 报 EPERM，文件留着，
  //   而里面是 `myTmpPriv`（临时私钥）和配对材料 —— 日志里一个字都没有。
  //   现在先覆盖成 '{}' 再删：删不掉也只剩一个空壳，不再是密钥。
  try {
    if (fs.existsSync(PENDING_FILE())) {
      fs.writeFileSync(PENDING_FILE(), '{}', { encoding: 'utf8', mode: 0o600 });
      fs.unlinkSync(PENDING_FILE());
    }
  } catch (e) {
    swallow('pairing.js 清旧 pending.json', e);
  }
}

/**
 * 删掉 pending 和里面的临时私钥。规格 3.3 要求"删干净"，所以是覆盖写再删。
 * 传了 pairingId 只删那一笔；不传删全部（配对完成后清场）。
 */
export function clearPending(pairingId) {
  const nuke = (file) => {
    try {
      if (fs.existsSync(file)) {
        fs.writeFileSync(file, '{}', { encoding: 'utf8', mode: 0o600 });
        fs.unlinkSync(file);
      }
    } catch (e) { swallow('pairing.js 删 pending', e); /* 删不掉也不该让调用方崩 */ }
  };
  if (pairingId) {
    nuke(pendingFileFor(pairingId));
    // ★ 2026-12-09 夜（第四轮评审 #3）：legacy 的 pending.json 以前**永远不删** ——
    //   从 0.10.5 升级上来、正卡在配对中间的那笔，接受成功后文件还在、
    //   listPending() 还能再拿到它 → **同一笔能无限次 accept**（每次都 applyPairing +
    //   saveConfig + transport 重启）。这里按 pairingId 对一下，是同一笔就一起清。
    const legacy = readOne(PENDING_FILE());
    if (legacy && legacy.pairingId === pairingId) nuke(PENDING_FILE());
    return;
  }
  try {
    const dir = PENDING_DIR();
    if (fs.existsSync(dir)) for (const n of fs.readdirSync(dir)) nuke(path.join(dir, n));
  } catch (e) { swallow('pairing.js 清 pending 目录', e); }
  nuke(PENDING_FILE());
}

// ── 角色动作 ──────────────────────────────────────────────────────────────

/**
 * 发起方（乙方视角）：造一个 pending，返回要发出去的报文。
 *
 * **pairingId 可以由外面传进来** —— 调用方要先知道主题名才能先订阅、再发布，
 * 否则对面回得快就会漏掉应答。不传就自己生成。
 */
export function startRequest({ myFp, peerFp, signingPub, signingPriv, exchangePub, pairingId: givenId }) {
  const keys = exportKeyPair();
  const pairingId = givenId || newPairingId();
  const msg = buildPairMessage({
    type: 'pair-request',
    pairingId,
    from: myFp,
    signingPub,
    signingPriv,
    exchangePub,
    tmpPk: keys.publicKey,
  });
  savePending({
    pairingId,
    role: 'requester',
    peerFp,
    myTmpPriv: keys.privateKey,
    myTmpPub: keys.publicKey,
    peerTmpPub: null,
    peerSigningPub: null,
    peerExchangePub: null,
    sas: null,
    at: new Date().toISOString(),
  });
  return msg;
}

/** 应答方（甲方视角）：收到请求，算出 SAS，返回要回出去的报文。 */
export function respondToRequest({ request, myFp, signingPub, signingPriv, exchangePub, deriveSharedKey }) {
  const keys = exportKeyPair();
  const shared = deriveSharedKey(keys.privateKey, request.tmpPk);
  const sas = computeSas(shared, keys.publicKey, request.tmpPk);
  const msg = buildPairMessage({
    type: 'pair-response',
    pairingId: request.pairingId,
    from: myFp,
    signingPub,
    signingPriv,
    exchangePub,
    tmpPk: keys.publicKey,
  });
  savePending({
    pairingId: request.pairingId,
    role: 'responder',
    peerFp: request.from,
    myTmpPriv: keys.privateKey,
    myTmpPub: keys.publicKey,
    peerTmpPub: request.tmpPk,
    peerSigningPub: request.signingPub,
    peerExchangePub: request.exchangePub,
    sas,
    at: new Date().toISOString(),
  });
  return msg;
}

/** 发起方收到应答：算自己的 SAS，跟待核对的那一串对。 */
export function finishOnResponse({ response, deriveSharedKey }) {
  // ★ 按 response.pairingId 精确取 —— 这是「两笔配对待在一起」那条的根。
  const p = loadPending(response?.pairingId);
  if (!p || p.pairingId !== response.pairingId) {
    return { ok: false, code: 'E_PAIR_NO_PENDING', detail: '没有对应的 pending（可能超时或已经处理过）' };
  }
  if (p.role !== 'requester') {
    return { ok: false, code: 'E_PAIR_ROLE', detail: '这条 pending 是应答方，不该收 response' };
  }
  const shared = deriveSharedKey(p.myTmpPriv, response.tmpPk);
  const sas = computeSas(shared, p.myTmpPub, response.tmpPk);
  p.peerTmpPub = response.tmpPk;
  p.peerSigningPub = response.signingPub;
  p.peerExchangePub = response.exchangePub;
  p.sas = sas;
  savePending(p);
  return { ok: true, sas };
}

/**
 * **只选**：从待确认的里挑出要接受的那一笔。**不删任何东西。**
 *
 * ★ 2026-12-09 夜（第四轮评审 #1，顺序问题）：
 *   上一版是 `acceptPending` 把「选 + 删」绑在一起，结果 **在 applyPairing / saveConfig
 *   之前就把私钥删了**。saveConfig 抛异常（磁盘满、config.json 被占用/被杀软锁、
 *   ensureHome 失败）时：唯一一份 myTmpPriv 已经没了、配置没写进去、出去的是未捕获异常
 *   —— 只能从 request 开始重走一轮，对面也得跟着重来。
 *
 *   所以拆成两步，**顺序由调用方掌握**：
 *     ① selectPending(opts)   —— 选（这里）
 *     ② 写配置（applyPairing + saveConfig）
 *     ③ commitPending(mat)    —— 写成功之后才删
 *   写失败就什么都不删，用户可以直接重试 accept，不用重走配对。
 *
 * @returns {{ ok:boolean, mat?:object, reason?:string, all:object[], pruned?:number }}
 */
export function selectPending(opts = {}) {
  // ★ 2026-12-09 夜（第五轮评审 #1）：不发全局计数 —— 每次扫描自己算出
  //   `expiredIds`（这次确实过期的那些 id），谁先读状态都影响不到它。
  const { items, expiredIds } = scanPending();
  const alive = items.filter((x) => !x.__expired);
  const picked = pickPending(alive, opts);
  // accept 是写操作：顺手把这批过期的真删掉（读路径不动文件）
  if (expiredIds.length) purgeExpired();
  return { ...picked, expiredIds };
}

/**
 * 配对已经成功落盘，删掉这笔 pending（含临时私钥）。**只在 saveConfig 成功之后调。**
 * 返回删完还剩几笔（给文案用，不再是死字段）。
 */
export function commitPending(mat) {
  if (!mat || !mat.pairingId) return { ok: false, remaining: listPending().length };
  clearPending(mat.pairingId);
  return { ok: true, remaining: listPending().length };
}

/**
 * @deprecated 两步拆开之后不再用。保留给旧测试：语义 = 先选再删（调用方自负顺序）。
 */
export function consumePending(pairingId) {
  const res = selectPending({ pairingId });
  if (!res.ok) return null;
  commitPending(res.mat);
  return res.mat;
}
