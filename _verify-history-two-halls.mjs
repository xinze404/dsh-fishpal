// 两个展览馆（2026-12-01 用户：「一个是收的瓶子，一个是丢的瓶子」+「收到了回信，也是
// 附在那个瓶子那边」）的语义钉子。
//
// ★ 这个文件存在的理由：这里钉的三条全都**曾经是 bug**，不是想象出来的场景。
//   ① 我丢出去的瓶子，被人回了 —— 回信的 bottle_id 跟我那只**是同一个 id**
//      （bottle.js:1005，`bottle_id` 和 `reply_to_bottle_id` 填的是同一个 key）。
//      以前走普通更新分支，**我写的正文被对方的回信覆盖**，署名还被改成了对方。
//      实测过一次：发「我丢出去的那只瓶子」→ 收回信 → 变成「别人回我的话」。
//   ② 收的 / 丢的必须分开列表，不能串。
//   ③ 清一个馆不能带走另一个馆。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as H from './lib/bottle-history.js';

let pass = 0, fail = 0;
function ck(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-halls-'));
const file = path.join(dir, 'bottle-history.json');
const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));

try {
  // ── ① 发出去的那只，收到回信之后**一个字都不能变** ──
  H.recordSent(dir, { bottleId: 's1', text: '我丢出去的那只瓶子' });
  const before = H.listHistory(dir).find((x) => x.id === 's1');
  ck('发出去记成 out', before && before.direction === 'out');
  ck('发出去的正文是我写的', before.text === '我丢出去的那只瓶子');

  // 别人的回信：bottle_id 跟我丢的相同（协议里就是这样）
  H.recordBottle(dir, { bottleId: 's1', text: '别人回我的话', nick: '陌生人' });
  const after = H.listHistory(dir).find((x) => x.id === 's1');
  ck('★ 我写的正文没被回信覆盖', after.text === '我丢出去的那只瓶子', '实际：' + after.text);
  ck('★ 署名没被改成对方', after.nick === '', '实际：' + after.nick);
  ck('★ 方向还是 out', after.direction === 'out');
  ck('★ 发了几遍没被回信涨上去', Number(after.count) === 1, 'count=' + after.count);
  ck('回信挂在 gotReply 上', !!(after.gotReply && after.gotReply.text === '别人回我的话'));
  ck('gotReply 记下了是谁回的', after.gotReply && after.gotReply.nick === '陌生人');
  ck('没有因为回信多出一条', disk().items.length === 1, 'n=' + disk().items.length);

  // ── ② 收的 / 丢的，各在各的列表 ──
  H.recordBottle(dir, { bottleId: 'i1', text: '我捡到的一只' });
  H.attachReply(dir, { bottleId: 'i1', text: '我回它的信' });
  const ins = H.listHistory(dir, { direction: 'in' });
  const outs = H.listHistory(dir, { direction: 'out' });
  ck('收的馆里有 i1', ins.some((x) => x.id === 'i1'));
  ck('收的馆里没有 s1', !ins.some((x) => x.id === 's1'));
  ck('丢的馆里有 s1', outs.some((x) => x.id === 's1'));
  ck('丢的馆里没有 i1', !outs.some((x) => x.id === 'i1'));
  const st = H.stats(dir);
  ck('分方向统计：in=1', st.in.total === 1);
  ck('分方向统计：out=1', st.out.total === 1);
  ck('分方向统计：合计=2', st.total === 2);

  // ── ③ 清一个馆，另一个馆一条不动 ──
  //    再加两只，保证两边都有内容，别用「本来就空」骗过测试
  H.recordBottle(dir, { bottleId: 'i2', text: '另一只捡到的' });
  H.recordSent(dir, { bottleId: 's2', text: '另一只丢出去的' });
  const beforeIns = H.listHistory(dir, { direction: 'in' }).length;
  const beforeOuts = H.listHistory(dir, { direction: 'out' }).length;
  ck('清之前两边都有货', beforeIns === 2 && beforeOuts === 2, beforeIns + '/' + beforeOuts);

  const clr = H.clearHistory(dir, { keepFavorites: true, direction: 'out' });
  ck('只清 out 报 ok', clr.ok === true);
  ck('out 清空了', H.listHistory(dir, { direction: 'out' }).length === 0);
  ck('★ in 一条都没少', H.listHistory(dir, { direction: 'in' }).length === beforeIns,
    '剩 ' + H.listHistory(dir, { direction: 'in' }).length);
  ck('in 的内容还在', H.listHistory(dir, { direction: 'in' }).some((x) => x.id === 'i1'));

  // ── ④ 收藏的不会被「清空」带走（两个馆各自守这条）──
  H.setFavorite(dir, 'i1', true);
  const clr2 = H.clearHistory(dir, { keepFavorites: true, direction: 'in' });
  ck('清 in 之后收藏的 i1 还在', H.listHistory(dir, { direction: 'in' }).some((x) => x.id === 'i1'));
  ck('清 in 之后没收藏的 i2 没了', !H.listHistory(dir, { direction: 'in' }).some((x) => x.id === 'i2'));
  ck('清 in 报了留下的条数', Number(clr2.kept) === 1, 'kept=' + clr2.kept);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
