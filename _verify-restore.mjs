// 「退出重进保留样子」三层验收
// 1) renderUi 返回字符串  2) 输出的 <script> 能编译  3) 三处行为断言
import * as vm from 'node:vm';
import { renderUi } from './lib/ui.js';

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('ok   ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? '  → ' + detail : '')); }
};

const full = renderUi({
  settings: { port: 17321, token: 't' },
  qqGroup: '1135785869',
  bottles: null,
  pair: { me: 'fp_0123456789abcdef0123456789abcdef' },
});

// ── 第一层 ──
ok('renderUi 返回字符串', typeof full === 'string' && full.length > 1000, typeof full);

// ── 第二层：抽 script 编译 ──
const scripts = [...full.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
ok('页面里有 <script>', scripts.length > 0, '找到 ' + scripts.length + ' 段');
let compiled = 0, firstErr = null;
for (let i = 0; i < scripts.length; i++) {
  const src = scripts[i];
  if (!src.trim()) continue;
  try { new vm.Script(src, { filename: 'ui-' + i + '.js' }); compiled++; }
  catch (e) { if (!firstErr) firstErr = '第 ' + i + ' 段：' + e.message; }
}
ok('所有 <script> 都能编译', firstErr === null, firstErr || '');
ok('至少编译 1 段', compiled > 0, '编译了 ' + compiled + ' 段');

// ── 第三层：行为断言 ──

// ① 三个函数都在
for (const fn of ['fpRestoreSelection', 'fpCurrentFp', 'fpSaveScroll', 'fpRestoreScroll']) {
  ok('定义了 ' + fn, full.includes('function ' + fn + '('));
}

// ② fpRestoreSelection 真的被调用了（不是只定义）
ok('fpRestoreSelection 被调用', /fpRestoreSelection\(\);/.test(full));

// ③ 滚动位置走 localStorage，不是 sessionStorage
const saveFn = /function fpSaveScroll\(\)([\s\S]{0,900}?)\nfunction /.exec(full);
ok('取到 fpSaveScroll 函数体', saveFn !== null);
if (saveFn) {
  const body = saveFn[1];
  ok('fpSaveScroll 用 localStorage', body.includes('localStorage.setItem'));
  // ★ 查的是「调用」不是「字样」—— 注释里解释为什么不用 sessionStorage，
  //   那是给人看的，不是代码。查字样会把说明文当 bug。
  ok('fpSaveScroll 不再调用 sessionStorage', !/sessionStorage\.(get|set|remove)Item/.test(body));
  ok('消息区按好友分 key', body.includes("'fp.scroll.stream' + (who ? '.' + who : '')"));
}

const restFn = /function fpRestoreScroll\(\)([\s\S]{0,1100}?)\n\}\n/.exec(full);
ok('取到 fpRestoreScroll 函数体', restFn !== null);
if (restFn) {
  const body = restFn[1];
  ok('fpRestoreScroll 用 localStorage', body.includes('localStorage.getItem'));
  ok('fpRestoreScroll 不再调用 sessionStorage', !/sessionStorage\.(get|set|remove)Item/.test(body));
  ok('恢复时也按好友取', body.includes("'fp.scroll.stream.' + who"));
}

// ④ 抽屉状态也换成 localStorage 了
ok('抽屉 getItem 走 localStorage', full.includes("localStorage.getItem('fp.drawer')"));
ok('抽屉 setItem 走 localStorage', full.includes("localStorage.setItem('fp.drawer'"));
ok('抽屉不再调用 sessionStorage', !/sessionStorage\.(get|set|remove)Item\('fp\.drawer'/.test(full));

// ⑤ 防死循环：已经是它就别跳
ok('有「已经是它就别跳」的守卫', full.includes('if (/ active/.test('));

// ⑥ 不在列表里就不跳（别把人送到不存在的人那儿）
const selFn = /function fpRestoreSelection\(\)([\s\S]{0,1400}?)\n\}\n/.exec(full);
ok('取到 fpRestoreSelection 函数体', selFn !== null);
if (selFn) {
  const body = selFn[1];
  ok('找不到行就 return', body.includes('if (!row) return;'));
  ok('跳转带 ?sel=', body.includes("'/ui?sel='"));
  ok('地址栏带了就记下来', body.includes("localStorage.setItem('fp.sel'"));
}

// ── 不该动的：已读标记还是 sessionStorage（语义是对的） ──
ok('已读标记仍用 sessionStorage（这次语义对）', full.includes('sessionStorage'));

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
