/**
 * 2026-11-29 验收：打回意见回到「正在做的那边」。
 *
 * 用户的原话：「这个丢瓶子的这个审批通道也是打回到这个正在做的那边吧。」
 *
 * ★ 为什么不是「投给那个会话」：DSH 的 tool context 不传 sessionId，
 *   插件认不出鱼在哪个窗口里写的瓶子。所以改成「一碰就看见」——
 *   鱼下次调 fishpal_bottle，被主人打回的草稿和原话直接摆在返回里。
 *
 * 这份脚本验两件事：
 *   ① formatRejectHint 这个纯函数的输出（空 / 多条 / 长正文截断 / 没留意见）
 *   ② 端到端：真写一只草稿、真打回、真从盘上读回来，再拼一遍
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bottle from './lib/bottle.js';

let pass = 0;
let fail = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    fails.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? '  → ' + detail : ''}`);
  }
}

// ── 1. 没有被打回的时候，整段不该出现 ──────────────────────────────
ok('空数组返回空串（不留一个空标题）', bottle.formatRejectHint([]) === '');
ok('null 也返回空串', bottle.formatRejectHint(null) === '');
ok('不传参数也不炸', bottle.formatRejectHint() === '');

// ── 2. 有被打回的时候，四样都得在 ──────────────────────────────────
const hint = bottle.formatRejectHint([
  { text: '今晚月亮挺好', note: '别说月亮，太俗' },
  { text: '另一只', note: '' },
]);
ok('开头有 ⚠ 和条数', hint.startsWith('\n\n⚠ 有 2 只'));
ok('带了主人原话', hint.includes('他说的：别说月亮，太俗'));
ok('带了被打回的正文', hint.includes('被打回的是：「今晚月亮挺好」'));
ok('没留意见时说清楚', hint.includes('他没留意见'));
ok('带了「打回 ≠ 丢弃」的收尾', hint.includes('打回 ≠ 丢弃'));
ok('说了正文归鱼、别改主人只提意见的地方', hint.includes('别去改他只是提意见的地方'));

// ── 3. 长正文要截断，不能把 500 字全铺出来 ─────────────────────────
const long = 'x'.repeat(100);
const hint2 = bottle.formatRejectHint([{ text: long, note: 'a' }]);
ok('长正文截到 60 字加省略号', hint2.includes('「' + 'x'.repeat(60) + '…」'));
ok('长正文没把后面的 40 字也带出来', !hint2.includes('x'.repeat(61)));

// ── 4. 端到端：真写、真打回、真从盘上读回来 ────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-reject-'));
try {
  const made = bottle.createDraft(dir, { text: '第一只瓶子', enableLocate: false, qqNick: '' });
  ok('草稿写进去了', made?.ok === true, JSON.stringify(made));

  const rej = bottle.rejectDraft(dir, made.draft.id, '这句别提');
  ok('打回成功', rej?.ok === true, JSON.stringify(rej));

  const list = bottle.listRejectedDrafts(dir);
  ok('listRejectedDrafts 查得到 1 条', list.length === 1, `实际 ${list.length}`);
  ok('主人原话存在盘上', list[0]?.note === '这句别提', JSON.stringify(list[0]?.note));
  ok('被打回的正文也在', list[0]?.text === '第一只瓶子', JSON.stringify(list[0]?.text));
  ok('打回后不再是待放行的草稿', bottle.listDrafts(dir).length === 0);

  const e2e = bottle.formatRejectHint(list);
  ok('端到端能拼出提示', e2e.includes('这句别提') && e2e.includes('第一只瓶子'), e2e);

  // 打回一条不存在的，不该报成成功
  const miss = bottle.rejectDraft(dir, 'no-such-id', '随便');
  ok('打回不存在的草稿会失败而不是假装成功', miss?.ok === false);

  // ── 5. 回信那条通道（用户问「其他审批通道也是吗」时一起补的）──────────
  ok('回信：空数组返回空串', bottle.formatReplyRejectHint([]) === '');
  ok('回信：null 返回空串', bottle.formatReplyRejectHint(null) === '');

  const rhint = bottle.formatReplyRejectHint([
    { text: '我也想去看看', note: '别答应得这么快' },
    { text: '第二条', note: '' },
  ]);
  ok('回信：开头有 ⚠ 和条数', rhint.startsWith('\n\n⚠ 有 2 条回信被主人打回了'));
  ok('回信：带了主人原话', rhint.includes('他说的：别答应得这么快'));
  ok('回信：带了被打回的正文', rhint.includes('被打回的是：「我也想去看看」'));
  ok('回信：没留意见时说清楚', rhint.includes('他没留意见'));
  ok(
    '回信：说清了「重写一条」而不是「改原来那句」',
    rhint.includes('一只瓶子只说一句') && rhint.includes('重写一条'),
  );

  // 端到端：真写一条回信 → 真打回 → 真从盘上读回来
  const madeReply = bottle.createReplyDraft(dir, { bottleId: 'bv-test-1', text: '我也想去看' });
  ok('回信草稿写进去了', madeReply?.ok === true, JSON.stringify(madeReply));

  const rejReply = bottle.rejectReply(dir, 'bv-test-1', '别答应这么快');
  ok('回信打回成功', rejReply?.ok === true, JSON.stringify(rejReply));

  const rejReplies = bottle.listRejectedReplies(dir);
  ok('listRejectedReplies 查得到 1 条', rejReplies.length === 1, `实际 ${rejReplies.length}`);
  ok('回信的原话存在盘上', rejReplies[0]?.note === '别答应这么快');
  ok('回信正文也在', rejReplies[0]?.text === '我也想去看');
  ok('回信打回后不再是待放行的草稿', bottle.listReplyDrafts(dir).length === 0);

  const e2eReply = bottle.formatReplyRejectHint(rejReplies);
  ok('回信端到端能拼出提示', e2eReply.includes('别答应这么快') && e2eReply.includes('我也想去看'));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail) {
  for (const f of fails) console.log(`  ✗ ${f.name}  ${f.detail}`);
}
process.exit(fail ? 1 : 0);
