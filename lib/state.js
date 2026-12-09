import { swallow } from './swallow.js';
/**
 * fishpal 本地状态
 *
 * 两个文件，职责分开：
 *   state.json     —— 可变的运行态（seq、去重窗口）。走 .tmp + rename，崩溃不留半截。
 *   mailbox.jsonl  —— 消息存档。**只追加，永不修改**。规格要求重启后能重建去重窗口、
 *                     也能让主人翻回历史。追加是最不容易写坏的写法。
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, readJsonWithFallback } from './atomic.js';
// ★ 目录来源统一到 home.js —— 这里原本自己算了一遍 HOME，
//   和 identity.js 各算一次，两边一旦不一致就是「身份在 A、消息在 B」。
import { HOME, DATA, ensureHome, ensureData } from './home.js';

const STATE_FILE = path.join(HOME, 'state.json');
// ★ 2026-11-28：聊天记录单独走 DATA（默认 = HOME）。
//   只有 mailbox 会一直长，用户可能想把它放到别的盘；其余文件还是跟着 HOME。
const MAILBOX_FILE = path.join(DATA, 'mailbox.jsonl');

/** 内存里保留多少条 nonce/id 用于去重 */
const SEEN_LIMIT = 512;
/** mailbox 超过这么多行就轮转（保留尾部） */
const MAILBOX_MAX_LINES = 5000;
/** 轮转的**触发**阈值（体积）。5000 行 × 约 350 字节 ≈ 1.7 MB，取 512 KB 提前一点。 */
const MAILBOX_MAX_BYTES = 512 * 1024;

function emptyState() {
  return { schemaVersion: 1, seq: 0, seenNonces: [], seenIds: [] };
}

let state = null;

export function load() {
  if (state) return state;
  // 规格 12.2：文件损坏时先试 .bak，再退默认 —— 不直接崩溃。
  const got = readJsonWithFallback(STATE_FILE);
  const parsed = got.data;
  if (!parsed || parsed.schemaVersion !== 1) {
    state = emptyState();
    return state;
  }
  state = {
    schemaVersion: 1,
    seq: Number.isInteger(parsed.seq) ? parsed.seq : 0,
    seenNonces: Array.isArray(parsed.seenNonces) ? parsed.seenNonces.slice(-SEEN_LIMIT) : [],
    seenIds: Array.isArray(parsed.seenIds) ? parsed.seenIds.slice(-SEEN_LIMIT) : [],
  };
  return state;
}

function persist() {
  ensureHome();
  // 规格 12.2：原子写 + 每次保存前留 .bak。在 atomic.js 里统一做。
  atomicWrite(STATE_FILE, JSON.stringify(state, null, 2));
}

/** 取下一条出站 seq（单调递增）。 */
export function nextSeq() {
  const s = load();
  s.seq += 1;
  persist();
  return s.seq;
}

/** 记录一条入站消息；返回 true 表示首次见到。 */
export function markSeen({ id, nonce }) {
  const s = load();
  if (s.seenNonces.includes(nonce) || s.seenIds.includes(id)) return false;
  s.seenNonces.push(nonce);
  s.seenIds.push(id);
  if (s.seenNonces.length > SEEN_LIMIT) s.seenNonces = s.seenNonces.slice(-SEEN_LIMIT);
  if (s.seenIds.length > SEEN_LIMIT) s.seenIds = s.seenIds.slice(-SEEN_LIMIT);
  persist();
  return true;
}

// ── mailbox：消息存档（只追加） ──────────────────────────────────────────

/**
 * 追加一条消息。direction = 'in' | 'out'。
 * ★ 永不修改已有行 —— 出问题只能往后加，不能回头抹。
 */
export function appendMessage({ direction, message, at = new Date(), peerFp = null }) {
  // ★ 2026-12-04（岸的截图）：满屏 ping/pong 把真正的对话刷没了。
  //   ping/pong 是**链路探测**，不是聊天内容 —— 它们在 index.js 里已经被 return 掉
  //   不唤醒模型了，但发出时走的是 pe.send()、收到时走的是同一条入站路径，
  //   于是被顺手记进了 mailbox，界面又把 mailbox 全渲染出来。
  //
  //   判据：探测不该留痕。它既不进 DSH 会话，也不该进消息记录 —— 不然每 3 分钟
  //   两条，一天就是近千条，真正的对话被挤到看不见。
  //
  //   只挡 ping/pong：别的控制类型（recall / unpair / visit / ack）各有各的去处，
  //   visit 另有 visit.recordVisit 记，不在这里一刀切掉。
  if (message.type === 'ping' || message.type === 'pong') return;

  ensureHome();
  const record = {
    at: at.toISOString(),
    direction,
    id: message.id,
    type: message.type,
    from: message.from,
    text: typeof message.text === 'string' ? message.text : '',
    threadId: message.thread_id ?? null,
    replyTo: message.reply_to ?? null,
    seq: message.seq,
    // ★ 2026-11-28：这条是跟**哪一个好友**的往来。
    //   以前没有这个字段，界面只能按 cfg.peerFp（主好友）过滤 ——
    //   结果第二位好友的抽屉永远是空的，而主好友那份里混着所有人。
    //   旧记录没有这个字段，读的时候会得到 null，界面上按「无归属」处理。
    peerFp: peerFp ?? null,
  };
  // ★ 2026-11-28：DATA 被单独指到别的盘时，那个目录可能还没建出来。
  //   ensureHome() 只管 HOME，不管 DATA —— 不补这一句，第一次写就 ENOENT。
  ensureData();
  fs.appendFileSync(MAILBOX_FILE, JSON.stringify(record) + '\n', { mode: 0o600 });
  rotateIfNeeded();
}

/**
 * 文件太大就只留尾部，避免无限长。轮转也算"修改"——但只删最老的，不动内容。
 *
 * ★ 这里有一道**体积闸门 + 计数闸门**，两道都不是装饰。
 *   原来的写法是每条消息都 `readFileSync` 整个文件再 split 数行 —— O(n) per write，
 *   整体 O(n²)。1000 条增长测试实测：前 1000 条 0.92 ms/条，续写 4500 条涨到
 *   3.77 ms/条（那次光续写就花了 17 秒）。
 *
 *   只加体积闸门不够：文件一旦超过阈值，又变回每条都读全文。实测修完还是 3.12 ms/条。
 *   所以再加一道计数闸门 —— 每写 50 条才真去查一次。轮转不需要精确到条，
 *   多留 50 条毫无影响，但省掉 49/50 次全文读取。
 */
let writesSinceCheck = 0;
const ROTATE_CHECK_EVERY = 50;

function rotateIfNeeded() {
  writesSinceCheck += 1;
  if (writesSinceCheck < ROTATE_CHECK_EVERY) return;
  writesSinceCheck = 0;
  try {
    const st = fs.statSync(MAILBOX_FILE);
    if (st.size <= MAILBOX_MAX_BYTES) return;
    const raw = fs.readFileSync(MAILBOX_FILE, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    if (lines.length <= MAILBOX_MAX_LINES) return;
    const kept = lines.slice(-MAILBOX_MAX_LINES).join('\n') + '\n';
    // 规格 12.2：轮转会重写整个文件，比 append 危险得多 —— 这一步更要留 .bak。
    atomicWrite(MAILBOX_FILE, kept);
  } catch (e) { swallow('state.js:149', e); /* 轮转失败不影响主流程 */ }
}

/** 读最近 n 条（旧的在前）。 */
/**
 * 读最近的消息。
 * @param n 最多返回几条
 * @param opts.peerFp 只读跟这个好友的往来（不传 = 全都读，跟以前一样）
 *
 * ★ 2026-11-28：加了 peerFp 过滤。带过滤时必须**先解析全部再筛**，
 *   不能像不带过滤时那样先 `slice(-n)` —— 同一个好友的消息会被别人的夹在中间，
 *   先截断就会漏掉。mailbox 有轮转上限，全量解析的代价是可控的。
 */
export function readRecent(n = 20, { peerFp } = {}) {
  try {
    const raw = fs.readFileSync(MAILBOX_FILE, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    const parse = (l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    };
    if (peerFp === undefined) {
      return lines.slice(-n).map(parse).filter(Boolean);
    }
    return lines
      .map(parse)
      .filter(Boolean)
      .filter((r) => (r.peerFp ?? null) === peerFp)
      .slice(-n);
  } catch {
    return [];
  }
}

/** mailbox 里共有多少条。 */
export function countMessages() {
  try {
    const raw = fs.readFileSync(MAILBOX_FILE, 'utf8');
    return raw.split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

