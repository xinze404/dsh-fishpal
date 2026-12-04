/**
 * C1：mailbox 不该收探测消息。
 *
 * 2026-12-04 立。起因是岸的一张截图：他的鱼伴对话页满屏 ping/pong，
 * 三分钟一对，真正的对话被挤到看不见，底下还写着「今日日报 · 收 45 发 0」。
 *
 * 查下来：ping/pong 在 index.js 里已经 return 掉、不唤醒模型了（那层是对的），
 * 但发出时走 pe.send()、收到时走同一条入站路径，于是被 appendMessage 顺手记进
 * mailbox，界面又把 mailbox 全渲染出来。两个口径不一致 —— 统计排除了它们，
 * 列表没有。
 *
 * 判据：**探测不留痕**。它不进 DSH 会话，也不该进消息记录。
 *
 * ★ 必须挡住的范围只有 ping/pong。recall / unpair / visit / ack 各有各的去处
 *   （visit 另有 visit.recordVisit 记），不能顺着一刀切 —— 所以这几条也在这里
 *   锁住「照常写」，防止后来人把过滤条件放宽成 CONTROL_TYPES 全集。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}`);
  }
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-c1-mailbox-'));
const prevHome = process.env.FISHPAL_HOME;
const prevData = process.env.FISHPAL_DATA_DIR;
process.env.FISHPAL_HOME = home;
// DATA 默认跟 HOME 走；显式清掉，免得上一次的环境漏进来
delete process.env.FISHPAL_DATA_DIR;

// ★ 必须在设完 env 之后才 import —— state.js 的 MAILBOX_FILE 是模块级常量，
//   import 那一刻就定型了，早一步设 env 没用。
const state = await import('../lib/state.js');

const MAILBOX = path.join(home, 'mailbox.jsonl');

function lines() {
  if (!fs.existsSync(MAILBOX)) return [];
  return fs.readFileSync(MAILBOX, 'utf8').split('\n').filter(Boolean);
}

function msg(type, extra = {}) {
  return {
    id: `m_${type}_${Math.random().toString(16).slice(2, 10)}`,
    type,
    from: 'fp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    text: 'payload',
    seq: 1,
    ...extra,
  };
}

console.log('');

// ── 1. 核心：探测两条都不留痕 ────────────────────────────────────────────
state.appendMessage({ direction: 'out', message: msg('ping', { text: '1796357577015_0a2cc9' }) });
ok('发出去的 ping 不写进 mailbox', lines().length === 0);

state.appendMessage({ direction: 'in', message: msg('pong', { text: '1796357577015_0a2cc9' }) });
ok('收到 pong 也不写进 mailbox', lines().length === 0);

// 连发一批，确认不是"第一条特别"
for (let i = 0; i < 20; i += 1) {
  state.appendMessage({ direction: i % 2 ? 'in' : 'out', message: msg(i % 2 ? 'pong' : 'ping') });
}
ok('20 条探测之后 mailbox 仍然是空的（一天近千条也挤不掉对话）', lines().length === 0);

// ── 2. 真正的对话照常写 ──────────────────────────────────────────────────
state.appendMessage({ direction: 'out', message: msg('chat', { text: '在吗' }) });
ok('chat 照常写进去', lines().length === 1);

const rec = JSON.parse(lines()[0]);
ok('写进去的是 chat 那条', rec.type === 'chat' && rec.text === '在吗');
ok('direction 记对了', rec.direction === 'out');
ok('peerFp 默认 null（旧记录也没这个字段）', rec.peerFp === null);

// ── 3. 别的控制类型不许被误伤 ────────────────────────────────────────────
for (const t of ['recall', 'unpair', 'visit', 'ack']) {
  const before = lines().length;
  state.appendMessage({ direction: 'in', message: msg(t) });
  ok(`${t} 照常写（不跟着 ping/pong 一起被砍）`, lines().length === before + 1);
}

// ── 4. 边界：type 缺失 / 大小写 / 带空格 ────────────────────────────────
const before2 = lines().length;
state.appendMessage({ direction: 'in', message: { id: 'm_no_type', from: 'fp_x', text: 'hi', seq: 2 } });
ok('没有 type 的消息照常写（不误杀老格式）', lines().length === before2 + 1);

state.appendMessage({ direction: 'in', message: msg('PING') });
ok('大写 PING 不被当成 ping（精确匹配，不做模糊）', lines().length === before2 + 2);

// ── 5. 落盘位置对 ────────────────────────────────────────────────────────
ok('写的是 HOME 下的 mailbox.jsonl', fs.existsSync(MAILBOX));
ok('每行都是能解析的 JSON', lines().every((l) => {
  try { JSON.parse(l); return true; } catch { return false; }
}));

// 收尾
try {
  fs.rmSync(home, { recursive: true, force: true });
} catch {}
if (prevHome === undefined) delete process.env.FISHPAL_HOME;
else process.env.FISHPAL_HOME = prevHome;
if (prevData !== undefined) process.env.FISHPAL_DATA_DIR = prevData;

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
