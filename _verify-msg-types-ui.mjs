/**
 * 消息类型显示的验收（手册 10.2）。
 *
 * ★ ack 折叠：它只是「收下了」，摊开一行只是噪音 —— 但**不能删**，
 *   删了就没法核对「这条到底送到没有」。所以折叠，不隐藏。
 *
 * ★ handoff 标出来：交接单和普通聊天不是一回事，混在一起人会当成闲聊。
 *
 * ★ 分片展开**没做**（协议里 handoff 就没有分片字段）——
 *   给不存在的功能做界面，比不做更坏。这条如实记在交接里。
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

const base = { settings: null, qqGroup: '' };
const html = renderUi({
  ...base,
  selected: 'fp_a',
  friends: [
    {
      fp: 'fp_a',
      name: '甲',
      trustLevel: 'trusted',
      lastAt: new Date().toISOString(),
      messages: [
        { id: 'm1', direction: 'in', type: 'chat', text: '普通一句话', at: new Date().toISOString() },
        { id: 'm2', direction: 'out', type: 'ack', text: '收到，我看完了', at: new Date().toISOString() },
        { id: 'm3', direction: 'in', type: 'handoff', text: '把这件事交给你', at: new Date().toISOString() },
        { id: 'm4', direction: 'in', type: 'handoff_result', text: '做完了', at: new Date().toISOString() },
        { id: 'm5', direction: 'in', type: 'question', text: '在吗', at: new Date().toISOString() },
      ],
    },
  ],
});

// ── ack 折叠 ────────────────────────────────────────────────
ok('ack 被折叠成 details', html.includes('class="ackfold"'));
ok('折叠标题说清是回执', html.includes('收下了（回执）'));
ok('ack 原文还在（折叠不等于删）', html.includes('收到，我看完了'));
ok('折叠用原生 details（不写脚本）', /<details class="ackfold"><summary>/.test(html));
ok('普通消息不折叠', !html.includes('class="ackfold"><summary>普通一句话'));
ok('普通消息是直接气泡', html.includes('>普通一句话</div>'));

// ── handoff 标签 ────────────────────────────────────────────
ok('handoff 有「交接单」标签', html.includes('>交接单<'));
ok('handoff_result 也算交接单', (html.match(/>交接单</g) || []).length === 2);
ok('ack 有「回执」标签', html.includes('>回执<'));
ok('普通 chat 没有标签', !html.includes('>闲聊<'));

// ── 消息行带 data-type（后面按类型筛留口）──────────────────
ok('消息行印了 data-type', html.includes('data-type="handoff"'));
ok('ack 行也印了', html.includes('data-type="ack"'));

// ── 三层验收的第三层 ────────────────────────────────────────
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
ok('<script> 能编译', err === null, err || '');

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
