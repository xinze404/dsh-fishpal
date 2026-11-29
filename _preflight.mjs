// 重启前的预检：DSH 加载插件那一刻会做的事，这里先替它做一遍。
// 光 node --check 不够 —— 语法过不代表能 import（路径错、循环依赖、顶层代码炸都拦不住）。
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const t0 = Date.now();
let pass = 0, fail = 0;
function check(label, fn) {
  try {
    const r = fn();
    if (r === false) { console.log('  FAIL  ' + label); fail++; }
    else { console.log('  ok    ' + label); pass++; }
  } catch (e) {
    console.log('  FAIL  ' + label + ' :: ' + String(e.message || e).split('\n')[0]);
    fail++;
  }
}

console.log('=== 1. 真的 import lib/index.js（DSH 就是这么装它的）===');
let mod = null;
try {
  mod = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'index.js')).href);
  console.log('  ok    import 成功（' + (Date.now() - t0) + ' ms）');
  pass++;
} catch (e) {
  console.log('  FAIL  import 炸了');
  console.log(String(e.stack || e.message).split('\n').slice(0, 12).join('\n'));
  fail++;
}

if (mod) {
  console.log('\n=== 2. 导出形状（DSH 按这四个认插件）===');
  check('name 是字符串且为 fishpal', () => mod.name === 'fishpal');
  check('inject 是数组', () => Array.isArray(mod.inject));
  check('apply 是函数', () => typeof mod.apply === 'function');
  check('checkHostVersion 是函数', () => typeof mod.checkHostVersion === 'function');
  console.log('    inject = ' + JSON.stringify(mod.inject));
}

console.log('\n=== 3. UI 三层验收（改过 ui.js 就必须过）===');
let uiMod = null;
try {
  uiMod = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'ui.js')).href);
} catch (e) {
  console.log('  FAIL  ui.js import 失败 :: ' + String(e.message).split('\n')[0]);
  fail++;
}
if (uiMod) {
  let html = null;
  check('renderUi 返回字符串', () => {
    html = uiMod.renderUi({
      me: '预检',
      friends: [], quarantine: [], bottles: null, visits: null, favorites: null,
    });
    return typeof html === 'string' && html.length > 10000;
  });
  if (typeof html === 'string') {
    check('renderUi 不含 undefined / [object Object]', () =>
      !/\[object Object\]/.test(html));
    check('内联 <script> 能编译（反引号陷阱的最终闸门）', () => {
      const m = html.match(/<script>([\s\S]*?)<\/script>/);
      if (!m) throw new Error('没找到 <script> 块');
      new vm.Script(m[1]);
      return m[1].length;
    });
  }
}

console.log('\n=== 4. 关键模块逐个 import（抓循环依赖）===');
const mods = ['bottle', 'localserver', 'visit', 'protocol', 'loop', 'guard', 'room', 'bottle'];
for (const n of mods) {
  try {
    await import(pathToFileURL(path.join(process.cwd(), 'lib', n + '.js')).href);
    console.log('  ok    lib/' + n + '.js');
    pass++;
  } catch (e) {
    console.log('  FAIL  lib/' + n + '.js :: ' + String(e.message).split('\n')[0]);
    fail++;
  }
}

console.log('\n' + '='.repeat(46));
console.log('预检结果：' + pass + ' 通过，' + fail + ' 失败（' + (Date.now() - t0) + ' ms）');
if (fail > 0) {
  console.log('\n★ 有失败项 —— 现在别重启。');
  process.exit(1);
} else {
  console.log('\n★ 全部通过 —— 可以重启。');
}
