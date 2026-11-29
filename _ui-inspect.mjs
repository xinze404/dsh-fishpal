// 把界面渲染成一份能直接看的 HTML，顺便统计结构。
// ★ 为什么要落成 .mjs 而不是 `node -e`：PowerShell 5.1 会先处理双引号里的
//   方括号、&&、||，正则在命令行里根本活不过去。这条已经踩过不止一次。
import { renderUi } from './lib/ui.js';
import fs from 'node:fs';

const friends = [
  { fp: 'fp_bbbb', alias: '小鱼', trustLevel: 'trusted', sas: '1234', level: 'chat-only', pinned: true, unread: 2 },
  { fp: 'fp_cccc', alias: '小澜', trustLevel: 'stranger', sas: null, level: null, pinned: false, unread: 0 },
];

const html = renderUi({
  me: '我的鱼',
  meFp: 'fp_aaaa',
  rev: 'r1',
  connected: true,
  settings: null,
  friends,
  quarantine: [{ id: 'q1', from: 'fp_dddd', at: new Date().toISOString(), preview: '你好' }],
});

fs.writeFileSync('_ui-preview.html', html, 'utf8');
console.log('写出 _ui-preview.html   ' + html.length + ' 字符');

// 统计 class 分布 —— 看结构靠这个，不靠肉眼翻 10 万字
const cls = {};
const re = /class="([^"{}]+)"/g;
let m;
while ((m = re.exec(html)) !== null) {
  for (const c of m[1].split(/\s+/)) {
    if (c && !c.includes('$')) cls[c] = (cls[c] || 0) + 1;
  }
}
const top = Object.entries(cls).sort((a, b) => b[1] - a[1]).slice(0, 35);
console.log('\n出现最多的 class：');
for (const [c, n] of top) console.log('  ' + String(n).padStart(4) + '  .' + c);

// 顶层结构：找几个关键的容器 id / class，看层级
console.log('\n关键容器：');
for (const key of ['id="app"', 'id="bottle"', 'class="stream"', 'class="list"', 'class="side"', 'class="main"', 'class="drawer"', 'class="peers"', 'class="msgs"']) {
  const i = html.indexOf(key);
  console.log('  ' + (i >= 0 ? '✓ ' : '✗ ') + key + (i >= 0 ? '   位置 ' + i : ''));
}
