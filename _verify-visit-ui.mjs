// 串门留叶子的三层验收 + 渲染验证。
// 改 ui.js 的 <script> 区 = 在模板字符串里写字，这是这文件最容易炸的地方，
// 所以三层都要过：① 语法 ② renderUi 真返回字符串 ③ 抽出的 <script> 能编译。
import { renderUi } from './lib/ui.js';
import vm from 'node:vm';

let pass = 0,
  fail = 0;
function ok(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log('PASS ' + name);
  } else {
    fail += 1;
    console.log('FAIL ' + name + (extra ? '  ← ' + extra : ''));
  }
}

// ── 1. 有来访：叶子该出现，数据该嵌进去 ─────────────────────────────
const visits = {
  count: 2,
  items: [
    { name: '小鱼', at: Date.now() - 1000, line: '小鱼的鱼来过' },
    { name: '阿蓝', at: Date.now() - 2000, line: '阿蓝的鱼来过' },
  ],
};
const html = renderUi({ visits });
ok('renderUi 返回字符串', typeof html === 'string');
ok('有来访时叶子容器在', html.includes('id="leafhost"'));
ok('叶子样式在', html.includes('.leafbtn'));
ok('「有鱼来过」在', html.includes('有鱼来过'));
ok('名字被嵌进去了', html.includes('小鱼的鱼来过'));
ok('不再有占位符', !html.includes('__VISIT_DATA__'));
ok('叶子图标 svg 在', html.includes('viewBox="0 0 24 24"'));
ok('「我知道了」清掉按钮在', html.includes('收下，清掉'));

// ★ 数据必须是**合法 JSON 字面量**，不是被转义坏的字符串
const m = html.match(/var DATA = (\[[\s\S]*?\]);\n/);
ok('DATA 能被解析回数组', !!m, m ? '' : '没匹配到 var DATA');
if (m) {
  let parsed = null;
  try {
    parsed = JSON.parse(m[1]);
  } catch (e) {
    parsed = null;
  }
  ok('DATA 解析成功', Array.isArray(parsed), parsed ? '' : '解析失败');
  ok('DATA 有 2 条', parsed && parsed.length === 2);
  ok('DATA 第 1 条名字对', parsed && parsed[0] && parsed[0].name === '小鱼');
}

// ── 2. 空 / 缺字段：不能崩 ──────────────────────────────────────────
for (const [label, v] of [
  ['visits = null', null],
  ['visits 空数组', { count: 0, items: [] }],
  ['visits 缺 items', { count: 0 }],
]) {
  let h = '';
  try {
    h = renderUi({ visits: v });
  } catch (e) {
    h = 'THREW: ' + (e && e.message);
  }
  ok(`${label} 不崩`, typeof h === 'string' && !h.startsWith('THREW'), h.startsWith('THREW') ? h : '');
  // ★ 别查「有鱼来过」这几个字 —— 它在脚本源码里**永远存在**（那是 pop 的 innerHTML），
  //   是我上一版写错的断言（跟「我投出的」那次同一类）。
  //   真正的判据是 **DATA 是不是空数组**：空就第一行 return，叶子不渲染。
  const dm = h.match(/var DATA = (\[[\s\S]*?\]);\n/);
  ok(`${label} 的 DATA 是空数组`, !!dm && dm[1].trim() === '[]', dm ? dm[1].slice(0, 40) : '没匹配到 DATA');
}

// ── 3. 抽 <script> 块，用 vm 编译 ───────────────────────────────────
const re = /<script>([\s\S]*?)<\/script>/g;
let mm;
let idx = 0;
let compiled = 0;
while ((mm = re.exec(html)) !== null) {
  idx += 1;
  const code = mm[1];
  try {
    new vm.Script(code);
    compiled += 1;
  } catch (e) {
    console.log(`FAIL <script> 块 #${idx} 编译失败：${e && e.message}`);
    fail += 1;
  }
}
ok(`<script> 块全部编译通过（共 ${idx} 块）`, idx > 0 && compiled === idx, `${compiled}/${idx}`);

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
