// fishpal 界面改动的三层验收。
//
// 为什么必须三层：ui.js 里那个 <script> 区住在**模板字符串**里 ——
// 反引号提前闭合、`\n` 变成真换行，这些错 `node --check` 一个都看不出来
// （它看到的是字符串，不是代码）。所以要一层层往里剥：
//   ① node --check      语法层（这次调用外面已经先跑过）
//   ② renderUi()        真的能渲染出字符串
//   ③ vm.Script()       把 <script> 抽出来当代码编译 —— 只有这层能抓模板串里的坑
import { renderUi } from './lib/ui.js';
import vm from 'node:vm';

let pass = 0;
let fail = 0;
const ok = (n, c, extra) => {
  if (c) pass += 1;
  else {
    fail += 1;
    console.log('  ✗ ' + n + (extra ? '  → ' + String(extra).slice(0, 300) : ''));
  }
};

const friends = [
  { fp: 'fp_bbbb', alias: '小鱼', trustLevel: 'trusted', sas: '1234', level: 'chat-only', pinned: true, unread: 2 },
];
const quarantine = [
  { id: 'q1', peer: 'fp_dddd', text: '你好，在吗', at: new Date().toISOString(), state: 'quarantined' },
  { id: 'q2', peer: 'fp_eeee', text: '加我微信', at: new Date().toISOString(), state: 'released' },
];

// ── ② 真的能渲染 ─────────────────────────────────────────────────────────
let html = '';
try {
  html = renderUi({ me: '我的鱼', meFp: 'fp_aaaa', rev: 'r1', connected: true, settings: null, friends, quarantine });
  ok('renderUi 返回字符串', typeof html === 'string' && html.length > 1000, html.length);
} catch (e) {
  ok('renderUi 不崩', false, e.message);
}

// ── 这次改的东西真的出现了 ────────────────────────────────────────────────
if (html) {
  ok('隔离区里有「陌生鱼」标记', html.includes('陌生鱼'));
  const badgeCount = (html.match(/badge warn/g) || []).length;
  ok('陌生鱼 badge 至少 2 个（两条隔离消息各一个）', badgeCount >= 2, badgeCount);
  ok('qmeta 里 badge 在 peer 前面', /class="qmeta"><span class="badge warn">陌生鱼<\/span>fp_/.test(html));
  ok('CSS 里有 .qmeta .badge 规则', html.includes('.qmeta .badge'));
  ok('好友那边的 .badge 没被弄坏', html.includes('class="badgeholder"'));
  // 空状态也得能渲染（有时候一个好友都没有）
  try {
    const empty = renderUi({ me: 'x', meFp: 'fp_a', rev: 'r', connected: false, settings: null });
    ok('空状态也能渲染', typeof empty === 'string' && empty.length > 1000);
  } catch (e) {
    ok('空状态也能渲染', false, e.message);
  }
}

// ── ③ <script> 抽出来真编译 ──────────────────────────────────────────────
if (html) {
  const blocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  ok('页面里至少有一块 <script>', blocks.length >= 1, blocks.length);
  let total = 0;
  for (let i = 0; i < blocks.length; i++) {
    const src = blocks[i];
    total += src.length;
    if (!src.trim()) continue;
    try {
      // 只编译不执行 —— 执行会碰 document，那不是这一步要验的
      new vm.Script(src, { filename: `ui-script-${i}.js` });
    } catch (e) {
      ok(`第 ${i + 1} 块 <script> 编译通过`, false, e.message);
    }
  }
  ok('所有 <script> 块都编译通过', true);
  console.log('  · <script> 共 ' + blocks.length + ' 块，合计 ' + total + ' 字符');
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
