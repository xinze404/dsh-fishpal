// 回归：漂流瓶界面不能拿「已过滤掉瓶子的 quarantine」当数据源。
// 2026-11-30 晚真 bug（用户：「就算我收到了瓶子，他也表示还没有收到任何瓶子」）：
//   修「隔离区不该显示瓶子」时把过滤加在数据源上，而同一变量还喂着漂流瓶界面，
//   于是 recv / replies 永远遍历不到瓶子 —— 界面永远显示 0。
import fs from 'node:fs';
import assert from 'node:assert/strict';

const SRC = fs.readFileSync(new URL('./lib/index.js', import.meta.url), 'utf8');
let pass = 0;
const ok = (name, cond) => {
  assert.ok(cond, name);
  pass++;
  console.log('  ✓ ' + name);
};

// ── 1. 隔离区仍然排掉瓶子（这条不能回退）──────────────────────────────
ok(
  '隔离区数据源仍然过滤 bottle / bottle_reply',
  /const chatQ = allQ\.filter\(\(q\) => q\.type !== 'bottle' && q\.type !== 'bottle_reply'\)/.test(SRC)
);

// ── 2. 漂流瓶两块自己现取全量，不遍历被过滤的 quarantine ───────────────
const recvStart = SRC.indexOf('recv: (() => {');
const recvEnd = SRC.indexOf('// ★ 收到的回信', recvStart);
assert.ok(recvStart > 0 && recvEnd > recvStart, '找不到 recv 块');
const recv = SRC.slice(recvStart, recvEnd);
ok('recv 里不再遍历 quarantine', !/for \(const q of quarantine\)/.test(recv));
ok('recv 自己读 listQuarantine', /guard\.listQuarantine\(/.test(recv));

const repStart = SRC.indexOf('replies: (() => {');
const repEnd = SRC.indexOf('\n            })()', repStart);
assert.ok(repStart > 0, '找不到 replies 块');
const replies = SRC.slice(repStart, repEnd);
ok('replies 里不再遍历 quarantine', !/for \(const q of quarantine\)/.test(replies));
ok('replies 自己读 listQuarantine', /guard\.listQuarantine\(/.test(replies));

// ── 3. 逻辑等价：同一条瓶子，按 chatQ 过滤后是 0 条，按全量是 1 条 ──────
const all = [
  { id: 'm1', type: 'chat' },
  { id: 'b1', type: 'bottle' },
  { id: 'r1', type: 'bottle_reply' },
];
const chatQ = all.filter((q) => q.type !== 'bottle' && q.type !== 'bottle_reply');
const recvFrom = (qs) => qs.filter((q) => q.type === 'bottle' && (!q.state || q.state === 'pending'));
ok('用 chatQ 当数据源 → 收到的瓶子是 0（这就是旧 bug）', recvFrom(chatQ).length === 0);
ok('用全量当数据源 → 收到的瓶子是 1', recvFrom(all).length === 1);
ok('隔离区用 chatQ → 瓶子被排掉', chatQ.length === 1 && chatQ[0].type === 'chat');

console.log(`\n结果：${pass} 通过，0 失败`);
