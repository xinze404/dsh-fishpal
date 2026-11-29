// 临时验证：recallableIds() 在真实模块上能不能跑，边界对不对。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-recallable-'));
process.env.FISHPAL_HOME = tmp;

const { recallableIds, canRecall } = await import('./lib/recall.js');

// 造一条 mailbox：3 条 out（一条正常、一条已撤、一条撤回中）+ 1 条 in
const rows = [
  { direction: 'out', message: { id: 'm-ok', text: 'a' } },
  { direction: 'out', recalled: true, message: { id: 'm-recalled', text: 'b' } },
  { direction: 'out', recallPending: true, message: { id: 'm-pending', text: 'c' } },
  { direction: 'in', message: { id: 'm-in', text: 'd' } },
];
fs.writeFileSync(
  path.join(tmp, 'mailbox.jsonl'),
  rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
);

const ids = recallableIds();
const ok1 = ids.has('m-ok');
const ok2 = !ids.has('m-recalled');
const ok3 = !ids.has('m-pending');
const ok4 = !ids.has('m-in');
const ok5 = ids.size === 1;
const ok6 = canRecall('m-ok').ok === true;
const ok7 = canRecall('m-in').code === 'not_mine';

// 空文件 / 不存在
const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-rec-empty-'));
fs.writeFileSync(path.join(empty, 'mailbox.jsonl'), '');
const prev = process.env.FISHPAL_HOME;
process.env.FISHPAL_HOME = empty;
const ids2 = recallableIds();
const ok8 = ids2.size === 0;
process.env.FISHPAL_HOME = prev;

const checks = [
  ['只返回可撤的 out（m-ok）', ok1],
  ['已撤的不返回', ok2],
  ['撤回中的不返回', ok3],
  ['收到的消息不返回', ok4],
  ['总共只有 1 条', ok5],
  ['canRecall 对 m-ok 说可以', ok6],
  ['canRecall 对 in 说 not_mine', ok7],
  ['空 mailbox 返回空集合', ok8],
];

let pass = 0;
for (const [name, ok] of checks) {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name);
  if (ok) pass++;
}
console.log('');
console.log(`结果：${pass} 通过，${checks.length - pass} 失败`);
fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(empty, { recursive: true, force: true });
process.exit(pass === checks.length ? 0 : 1);
