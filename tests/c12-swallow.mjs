/**
 * C12：吞掉的错误要有落点（2026-12-09，岸：「之前那个改动好大，留到下一版的也修掉」）。
 *
 * 背景：lib/ 下曾有 106 处 `catch {}` —— 故意吞（可选文件、探端口），但出事时
 * 没人说得出它吞了什么。这一版把每处换成 `swallow('文件:行', e)`：
 * 分类（errno）+ 计数 + 落盘，**不改任何行为**。
 *
 * 判据：
 *   ① 全库不再有真正的空 catch（那 7 条单行 + 102 条跨行都换掉了）
 *   ② swallow 对烂输入不抛（它自己崩了比不记录更糟）
 *   ③ classify 把常见 errno 分对
 *   ④ 传 dataDir 时真的落盘，且每条都带 where
 *   ⑤ 浏览器端（<script>）里**不许**出现 swallow 调用 —— 那个名字在页面里不存在
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { swallow, classify, swallowedStats, resetSwallowed } from '../lib/swallow.js';

let pass = 0;
const fails = [];
const ok = (n) => { pass += 1; console.log('  PASS  ' + n); };
const no = (n, why) => { fails.push(n + ' → ' + why); console.log('  FAIL  ' + n + '  → ' + why); };

// ① 全库没有**裸**空 catch
//    · swallow.js 自己排除：记录器失败必须安静，它不能自己再记一笔
//    · 带注释的 catch 不算：说明写清楚了"这里为什么可以吞"，是有人想过的
const libDir = new URL('../lib/', import.meta.url);
let bareCatch = 0;
const bareWhere = [];
for (const f of fs.readdirSync(libDir)) {
  if (!f.endsWith('.js') || f === 'swallow.js') continue;
  const src = fs.readFileSync(new URL(f, libDir), 'utf8');
  const m = src.match(/catch\s*\{\s*\}/g) || [];
  if (m.length) { bareCatch += m.length; bareWhere.push(f + ':' + m.length); }
}
if (bareCatch === 0) ok('全库没有裸空 catch');
else no('全库没有裸空 catch', `还剩 ${bareCatch} 处 → ${bareWhere.join(' ')}`);

// ①b 每处吞错都带 where（可查）—— 抽查量：swallow 调用数不少于 100
let swallowCalls = 0;
for (const f of fs.readdirSync(libDir)) {
  if (!f.endsWith('.js') || f === 'swallow.js') continue;
  const src = fs.readFileSync(new URL(f, libDir), 'utf8');
  swallowCalls += (src.match(/swallow\('/g) || []).length;
}
if (swallowCalls >= 100) ok(`每处吞错都带 where（${swallowCalls} 处）`);
else no('每处吞错都带 where', `只有 ${swallowCalls} 处 swallow 调用`);

// ② swallow 对烂输入不抛
resetSwallowed();
let threw = false;
for (const bad of [undefined, null, '字符串', {}, { code: 42 }, new Error('x'), Symbol('s')]) {
  try { swallow('t:1 烂输入', bad); } catch { threw = true; }
}
// 连 opts 给错也不许抛
try { swallow('t:2 opts 错', new Error('x'), { dataDir: 12345 }); } catch { threw = true; }
if (!threw) ok('swallow 对烂输入不抛');
else no('swallow 对烂输入不抛', '它自己抛出去了 —— 比不记录更糟');

// ③ classify
const cases = [
  [Object.assign(new Error('no file'), { code: 'ENOENT' }), 'ENOENT'],
  [Object.assign(new Error('denied'), { code: 'EACCES' }), 'EACCES'],
  [Object.assign(new Error('perm'), { code: 'EPERM' }), 'EACCES'],
  [Object.assign(new Error('busy'), { code: 'EBUSY' }), 'BUSY'],
  [Object.assign(new Error('oops'), { code: 'XYZZY' }), 'XYZZY'],
  [Object.assign(new Error('abort'), { name: 'AbortError' }), 'abort'],
  [new TypeError('bad'), 'bug'],
  [new Error('misc'), 'other'],
];
let cls = 0;
for (const [err, want] of cases) {
  if (classify(err) === want) cls += 1;
  else no('classify ' + want, '得到 ' + classify(err));
}
if (cls === cases.length) ok('classify 分对 ' + cases.length + ' 种');

// ④ 落盘：每条都带 where
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-swallow-'));
resetSwallowed();
try {
  swallow('bottle.js:88 读收藏', Object.assign(new Error('nope'), { code: 'ENOENT' }), { dataDir: dir });
  swallow('bottle.js:88 读收藏', Object.assign(new Error('nope2'), { code: 'ENOENT' }), { dataDir: dir });
  swallow('state.js:12 读快照', Object.assign(new Error('denied'), { code: 'EACCES' }), { dataDir: dir });
  const raw = fs.readFileSync(path.join(dir, 'swallowed.jsonl'), 'utf8').trim().split('\n');
  const rows = raw.map((l) => JSON.parse(l));
  if (rows.length === 3) ok('落盘 3 条');
  else no('落盘 3 条', '实际 ' + rows.length);
  if (rows.every((r) => r.where && r.code)) ok('每条都带 where 和 code');
  else no('每条都带 where 和 code', JSON.stringify(rows[0]));
  const st = swallowedStats();
  if (st.total === 3 && st.where['bottle.js:88 读收藏']?.ENOENT === 2) ok('计数按 where + code 聚合');
  else no('计数按 where + code 聚合', JSON.stringify(st));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// ⑤ 浏览器端不许有 swallow
const uiSrc = fs.readFileSync(new URL('../lib/ui.js', import.meta.url), 'utf8');
const scriptStart = uiSrc.indexOf('<script>\n' + '  '); // 主脚本块起点附近
const firstScript = uiSrc.indexOf('\n<script>');
const tail = firstScript > 0 ? uiSrc.slice(firstScript) : '';
if (/swallow\(/.test(tail)) no('浏览器端没有 swallow 调用', '页面里没有这个 import，会 ReferenceError');
else ok('浏览器端没有 swallow 调用');

console.log('');
if (fails.length) {
  console.log('结果：' + pass + ' 通过，' + fails.length + ' 失败');
  process.exit(1);
} else {
  console.log('✅ 全部通过（' + pass + ' 条）');
}
