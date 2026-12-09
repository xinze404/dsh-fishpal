/**
 * C11：日报的「发」为什么恒为 0（2026-12-09，岸：「今日日报只能看到收不能看到发」）。
 *
 * mailbox 里一条消息的方向字段叫 `direction`（"in"/"out"）；
 * daily.js 和 index.js 里却判的是 `dir` —— 永远 !== 'out'，
 * 于是**所有消息都算成"收"，"发"恒为 0**，而且「上次说了什么」永远是空。
 *
 * 判据：① 源码里不再出现裸的 `?.dir === 'out'` / `?.dir !== 'out'`；
 *       ② buildDaily 真的把 out 数进 out（行为断言，不是字符串断言）。
 */
import fs from 'node:fs';
import { buildDaily } from '../lib/daily.js';

let pass = 0;
const fails = [];
const ok = (n) => { pass += 1; console.log('  PASS  ' + n); };
const no = (n, why) => { fails.push(n + ' → ' + why); console.log('  FAIL  ' + n + '  → ' + why); };

// ① 源码里不许再有只认 dir 的判定
const files = ['daily.js', 'index.js'].map((f) => [f, fs.readFileSync(new URL(`../lib/${f}`, import.meta.url), 'utf8')]);
const badRe = /(r|rows\[i\])?\?\.dir\s*(===|!==)\s*'out'/;
for (const [name, src] of files) {
  if (badRe.test(src)) no(`${name} 里没有裸 dir 判定`, '用的是 dir，但 mailbox 存的是 direction —— 发恒 0');
  else ok(`${name} 里没有裸 dir 判定`);
}

// ② 行为断言：direction:'out' 必须被算成"发"
const now = new Date('2026-12-09T12:00:00+08:00');
const rows = [
  { at: '2026-12-09T02:00:00.000Z', direction: 'in', text: '收到一条', peerFp: 'fp_a' },
  { at: '2026-12-09T03:00:00.000Z', direction: 'out', text: '我发一条', peerFp: 'fp_a' },
  { at: '2026-12-09T04:00:00.000Z', direction: 'out', text: '我再发一条', peerFp: 'fp_b' },
];
const d = buildDaily({ rows, cfg: { peers: {} }, now });

if (d.counted.out === 2) ok(`direction:'out' 被数成"发"（out=${d.counted.out}）`);
else no('direction:\'out\' 被数成"发"', `实际 out=${d.counted.out}，说明还在按 dir 数`);
if (d.counted.in === 1) ok(`direction:'in' 被数成"收"（in=${d.counted.in}）`);
else no('direction:\'in\' 被数成"收"', `实际 in=${d.counted.in}`);
if (/发出 2/.test(d.text)) ok('日报正文里写着「发出 2」');
else no('日报正文里写着「发出 2」', '正文没体现发出条数');

// ③ 老字段 dir 也要兼容（防以后有人按老格式写回）
const d2 = buildDaily({
  rows: [{ at: '2026-12-09T03:00:00.000Z', dir: 'out', text: '老格式', peerFp: 'fp_a' }],
  cfg: { peers: {} },
  now,
});
if (d2.counted.out === 1) ok('老字段 dir 也兼容');
else no('老字段 dir 也兼容', `out=${d2.counted.out}`);

console.log('');
if (fails.length) {
  console.log('结果：' + pass + ' 通过，' + fails.length + ' 失败');
  process.exit(1);
} else {
  console.log('✅ 全部通过（' + pass + ' 条）');
}
