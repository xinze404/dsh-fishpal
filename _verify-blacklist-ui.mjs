/**
 * 黑名单管理面板 + 身份可信度三档 + 时间戳格式的验收（手册 11.3 / 11.4）。
 *
 * ★ 黑名单这一块最容易做漏的是「解」：能拉不能解，一次误判就变成永久。
 *   所以断言必须覆盖「移除按钮」和它真的打到 /api/block。
 *
 * ★ 可信度三档这里钉的是「不吹」：算得出短码只叫「已配对」，
 *   不叫「已核对」—— 数据只支持到配对完成，再往上说就是替人作证。
 */
import * as vm from 'node:vm';
import { renderUi } from './lib/ui.js';

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('ok   ' + name);
  } else {
    fail++;
    console.log('FAIL ' + name + (detail ? '  → ' + detail : ''));
  }
}

const base = { settings: { port: 17321, token: 't' }, qqGroup: '1135785869' };
const PUB = 'MUZxR2FvYWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=';
const PUB2 = 'QW5vdGhlcktleUFiY2RlZmdoaWprbG1ub3A=';

const withBlocked = renderUi({
  ...base,
  blocked: [{ pub: PUB, at: '2026-11-28T20:00:00Z', reason: '发垃圾' }, { pub: PUB2, at: '2026-11-28T21:00:00Z' }],
});
const noBlocked = renderUi({ ...base, blocked: [] });
const noService = renderUi({ ...base, settings: null, blocked: [{ pub: PUB }] });

// ── 1. 面板出现条件 ────────────────────────────────────────
ok('有黑名单 → 面板出现', withBlocked.includes('<span class="cfglabel">黑名单</span>'));
ok('显示条数', withBlocked.includes('2 个匿名身份'));
ok('空的时候不出现面板', !noBlocked.includes('<span class="cfglabel">黑名单</span>'));

// ── 2. 每条显示 + 能移除 ───────────────────────────────────
ok('公钥截断显示（不糊满一行）', withBlocked.includes(PUB.slice(0, 16) + '…'));
ok('title 里是完整公钥（要能核对）', withBlocked.includes('title="' + PUB + '"'));
ok('有移除按钮', withBlocked.includes('onclick="fpUnblock(this)"'));
ok('移除按钮带 data-pub', withBlocked.includes('data-pub="' + PUB + '"'));
ok('定义了 fpUnblock', withBlocked.includes('function fpUnblock('));
ok('解黑打的是 /api/block', withBlocked.includes("'/api/block'"));
ok('解黑前有二次确认', withBlocked.includes('移除以后还能收到它发的瓶子'));
ok('写清了天花板：换把钥匙就是换个人', withBlocked.includes('换一把钥匙就是换一个人'));

// ── 3. 没有小服务时不能假装能移除 ──────────────────────────
ok('没服务时按钮消失', !noService.includes('onclick="fpUnblock(this)"'));
ok('没服务时说明需要本机服务', noService.includes('需要本机服务'));

// ── 4. 超过 8 个不刷屏，但要说清还有几个 ───────────────────
const many = renderUi({
  ...base,
  blocked: Array.from({ length: 11 }, (_, i) => ({ pub: 'KEY' + i })),
});
ok('最多渲染 8 条', (many.match(/onclick="fpUnblock\(this\)"/g) || []).length === 8);
ok('说清还有 3 个没显示', many.includes('还有 3 个没显示出来'));

// ── 5. 可信度三档 ──────────────────────────────────────────
const friends = [
  { fp: 'fp_a', name: '甲', trustLevel: 'stranger', messages: [], lastAt: '' },
  { fp: 'fp_b', name: '乙', trustLevel: 'trusted', messages: [], lastAt: '' },
  { fp: 'fp_c', name: '丙', trustLevel: 'trusted', sas: '482913746501', messages: [], lastAt: '' },
];
const withFriends = renderUi({ ...base, friends });
ok('陌生人标「陌生」', withFriends.includes('>陌生</span>'));
ok('已信任标「熟人」', withFriends.includes('>熟人</span>'));
ok('有短码的 trusted 标「已配对」', withFriends.includes('>已配对</span>'));
ok('已配对的 title 带短码前几位', withFriends.includes('短码 482913'));
ok('没有把它叫成「已核对」（不说自己核过）', !withFriends.includes('>已核对</span>'));

// ── 6. 消息时间戳 HH:MM:SS，跨天带月日（手册 11.3）─────────
const now = new Date();
const hh = String(now.getHours()).padStart(2, '0');
const mm = String(now.getMinutes()).padStart(2, '0');
const iso = now.toISOString();
const oldIso = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 9, 5, 7).toISOString();
const msgHtml = renderUi({
  ...base,
  selected: 'fp_a',
  friends: [
    {
      fp: 'fp_a',
      name: '甲',
      trustLevel: 'trusted',
      lastAt: iso,
      messages: [
        { id: 'm1', direction: 'in', type: 'chat', text: '刚说的', at: iso },
        { id: 'm2', direction: 'out', type: 'chat', text: '两天前说的', at: oldIso },
      ],
    },
  ],
});
ok('当天的消息显示到秒', msgHtml.includes(hh + ':' + mm + ':'));
ok('跨天的消息带月日', /\d{1,2}\/\d{1,2} 09:05:07/.test(msgHtml));

// ── 7. 三层验收的第三层 ────────────────────────────────────
for (const [label, html] of [
  ['有黑名单', withBlocked],
  ['无黑名单', noBlocked],
  ['三档好友', withFriends],
  ['消息时间', msgHtml],
]) {
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  let err = null;
  for (const src of scripts) {
    if (!src.trim()) continue;
    try {
      new vm.Script(src);
    } catch (e) {
      err = e.message;
    }
  }
  ok(label + '页面 <script> 能编译', err === null, err || '');
}

// ── 6b. 对话归属：只显示不切换（手册 11.3）───────────────
const withThreads = renderUi({
  ...base,
  threads: [
    { threadId: 'thread-abcdef123456', sessionId: 'session-999988887777', status: 'active', lastAt: iso },
    { threadId: 'thread-zzzzzzzz9999', sessionId: null, status: 'active', lastAt: iso },
  ],
});
ok('有线程 → 出现对话归属', withThreads.includes('对话归属（2 个线程）'));
ok('绑定的显示会话', withThreads.includes('→ session-99998'));
ok('没绑定的说清会转 unroutable', withThreads.includes('未绑定'));
ok('不在页面上给假下拉', !withThreads.includes('<select') || !withThreads.includes('fpBindThread'));
ok('写清切换走哪个工具', withThreads.includes('fishpal_thread action=bind'));
// ★ 断言指向结构（<b> 标题元素），不是「整页里有没有这四个字」——
//   CSS 注释里也会出现「对话归属」，那种匹配会把注释当功能（真踩过）。
ok('没有线程时不出现', !noBlocked.includes('<b>对话归属'));

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
