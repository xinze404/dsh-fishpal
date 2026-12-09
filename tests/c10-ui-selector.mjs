/**
 * C10：静默刷新的 DOM 选择器（2026-12-09，截图实测的界面 bug）。
 *
 * 页面结构是：
 *   <header>…</header>
 *   <div class="body"> <aside>左栏</aside> <main>右栏</main> </div>
 *   <aside class="drawer" id="drawer">…</aside>      ← body 直接子元素
 *   <aside class="drawer" id="globalset">…</aside>   ← body 直接子元素
 *
 * fpReload 里曾经写成 `document.querySelector('body > aside')`：
 * 它匹配到的是 #drawer 抽屉，于是每次静默刷新都把抽屉替换成一整份左栏 ——
 * 左栏出现两份、抽屉消失、右栏永远不换（`body > main` 恒为 null）。
 *
 * 判据：源码里凡是给 aside/main 定位的选择器，都必须带 `.body >` 这一层；
 * `body > header` 是对的（header 确实是 body 的直接子元素）。
 */
import fs from 'node:fs';

let pass = 0;
const fails = [];
const ok = (n) => { pass += 1; console.log('  PASS  ' + n); };
const no = (n, why) => { fails.push(n + ' → ' + why); console.log('  FAIL  ' + n + '  → ' + why); };

const src = fs.readFileSync(new URL('../lib/ui.js', import.meta.url), 'utf8');
const lines = src.split('\n');

// ① 不许再有 body > aside / body > main 的错误定位
const badAside = /querySelector\(\s*['"]body > aside['"]\s*\)/;
const badMain = /querySelector\(\s*['"]body > main['"]\s*\)/;
if (badAside.test(src)) no('没有 body > aside 的错误定位', '会匹配到 #drawer 抽屉，把抽屉换成一整份左栏');
else ok('没有 body > aside 的错误定位');
if (badMain.test(src)) no('没有 body > main 的错误定位', 'main 在 .body 里，body > main 恒为 null，右栏永远不换');
else ok('没有 body > main 的错误定位');

// ② fpReload 内部：三个定位都必须带 .body >（header 例外）
const start = lines.findIndex((l) => l.includes('function fpReload('));
const end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && l.trim() === '}' && !l.includes('{'));
const body = start < 0 ? '' : lines.slice(start, end > start ? end : start + 60).join('\n');

for (const sel of ['.body > aside', '.body > main']) {
  if (body.includes(`querySelector('${sel}')`) || body.includes(`querySelector("${sel}")`)) {
    ok(`fpReload 用 ${sel} 定位`);
  } else {
    no(`fpReload 用 ${sel} 定位`, '没找到这一句，说明定位写法又被改动过');
  }
}

// ③ fpReload 必须还在（防止哪天把整个静默刷新删成 location.reload）
if (/function fpReload\(/.test(src)) ok('fpReload 仍然存在');
else no('fpReload 仍然存在', '静默刷新没了');

console.log('');
if (fails.length) {
  console.log('结果：' + pass + ' 通过，' + fails.length + ' 失败');
  process.exit(1);
} else {
  console.log('✅ 全部通过（' + pass + ' 条）');
}
