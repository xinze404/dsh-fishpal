/**
 * 隔离区审阅面的验收（手册 11.1）。
 *
 * ★ 这一项的价值不在「多了几个按钮」，在**默认安全**：
 *   待审的排在前面、处理过的不混在待办里、风险内容先标红再让人决定。
 *   所以断言要钉住这些「默认行为」，不是钉住「功能存在」。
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

const longText =
  '陌生人发来的一句话。'.repeat(20) + '加我微信 xiaoyu888，还发了个链接 https://example.com/abc';

const mixed = renderUi({
  ...base,
  quarantine: [
    { id: 'q_pending', peer: 'fp_a', text: longText, at: '2026-11-28T20:00:00Z', state: 'quarantined' },
    { id: 'q_released', peer: 'fp_b', text: '处理过的一条', at: '2026-11-28T19:00:00Z', state: 'released' },
    { id: 'q_expired', peer: 'fp_c', text: '过期的一条', at: '2026-11-20T19:00:00Z', state: 'expired' },
  ],
  stats: { pending: 1, expired: 1, outbox: 0 },
});

const empty = renderUi({ ...base, quarantine: [], stats: { pending: 0, expired: 0, outbox: 0 } });

// ── 1. 筛选：两个 tab + 数量 ────────────────────────────────
ok('有「只看待审阅」tab', mixed.includes('data-qf="pending"'));
ok('有「全部」tab', mixed.includes('data-qf="all"'));
ok('待审阅 tab 显示待审数量', mixed.includes('只看待审阅 1'));
ok('全部 tab 显示全部数量', mixed.includes('全部 3'));
ok('默认高亮待审阅', /class="qftab on"[^>]*data-qf="pending"/.test(mixed));
ok('定义了 fpQFilter', mixed.includes('function fpQFilter('));

// ── 2. 默认只显示待审（处理过的先藏着）─────────────────────
const pendingRow = mixed.match(/<div class="qitem[^"]*" data-qstate="quarantined"[^>]*>/);
const releasedRow = mixed.match(/<div class="qitem[^"]*" data-qstate="released"[^>]*>/);
ok('待审那条不 hidden', pendingRow && !/hidden/.test(pendingRow[0]), pendingRow && pendingRow[0]);
ok('已处理那条默认 hidden', releasedRow && /hidden/.test(releasedRow[0]), releasedRow && releasedRow[0]);
ok('已处理那条带 qdone', /class="qitem qdone"/.test(mixed));

// ── 3. 风险标红 + 说清为什么 ───────────────────────────────
ok('命中风险 → qtext 带 risk 类', /class="qtext risk"/.test(mixed));
ok('说清风险是「链接」', mixed.includes('风险：') && mixed.includes('链接'));
ok('说清风险是「要联系方式」', mixed.includes('要联系方式'));
const safe = renderUi({
  ...base,
  quarantine: [{ id: 'q_ok', peer: 'fp_x', text: '今天天气不错，鱼缸里水有点浑。', at: '2026-11-28T20:00:00Z', state: 'quarantined' }],
});
ok('普通话不标红', !/class="qtext risk"/.test(safe));
ok('普通话没有风险行', !safe.includes('风险：'));

// ── 4. 全文展开（长消息不能只给前 120 字就让人决定）──────
ok('长消息有「看全文」', mixed.includes('看全文'));
ok('看全文标了字数', mixed.includes(String(longText.length) + ' 字'));
ok('全文在 qpre 里', mixed.includes('class="qpre"'));
// ★ 全文必须是完整原文，不是又一次裁剪
const preMatch = mixed.match(/<pre class="qpre">([\s\S]*?)<\/pre>/);
const decoded = preMatch ? preMatch[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : '';
ok('全文一个字没裁', decoded === longText, decoded.length + ' vs ' + longText.length);
ok('短消息不展开（没细节可看）', !safe.includes('看全文'));

// ── 5. 放行前二次提示 ──────────────────────────────────────
ok('放行前有二次提示', mixed.includes('放行只代表让鱼看到这一条，不等于同意交友 / 配对'));

// ── 6. 已处理的没有「同意阅读」按钮（不能对陈旧条目点放行）──
const releasedBlock = mixed.split('data-qstate="released"')[1] || '';
const releasedItem = releasedBlock.split('</div>\n</div>')[0];
ok('已处理的显示「这条已经处理过了」', mixed.includes('这条已经处理过了'));
ok(
  '已处理的那条里没有同意阅读按钮',
  !releasedItem.includes("fpReview('q_released', 'release'"),
  releasedItem.slice(0, 80),
);

// ── 7. 待审数在状态面板里露出来 ────────────────────────────
ok('状态面板有隔离待审一行', mixed.includes('<span>隔离待审</span>'));
ok('待审数不是硬编码 0（stats.pending=1）', /<span>隔离待审<\/span><span class="gwarn">1<\/span>/.test(mixed));

// ── 8. 空的时候不渲染空壳 ──────────────────────────────────
ok('没有隔离消息时整块不出现', !empty.includes('隔离待审 ——'));

// ── 9. 三层验收的第三层：抽 script 编译 ────────────────────
for (const [label, html] of [
  ['混合', mixed],
  ['安全', safe],
  ['空', empty],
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
ok('输出里没有裸反引号', !mixed.includes('`'));

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
