// 回归：把这轮探针抓到的 5 个问题钉死。
// ★ 每条都用一个「改回旧写法就会红」的断言 —— 不是复述实现，是钉住行为。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as H from './lib/bottle-history.js';
import { renderUi } from './lib/ui.js';

let pass = 0, fail = 0;
function ck(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-hist-safety-'));
const file = path.join(dir, 'bottle-history.json');
const reset = () => fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, items: [] }), 'utf8');

// ── 1. 文件坏了：老数据必须留一份档，不能静默吞掉 ──
reset();
H.recordBottle(dir, { bottleId: 'old1', text: '老瓶子一号' });
H.recordBottle(dir, { bottleId: 'old2', text: '老瓶子二号' });
fs.writeFileSync(file, '{"schemaVersion":2,"items":[{"id":"old1","tex', 'utf8');
const gotEmpty = H.loadHistory(dir);
const corrupts = fs.readdirSync(dir).filter((n) => n.startsWith('bottle-history.json.corrupt-'));
ck('坏文件读出来是空账本（不崩）', gotEmpty.items.length === 0);
ck('坏文件被改名留档，不静默覆盖', corrupts.length === 1, JSON.stringify(corrupts));
if (corrupts.length === 1) {
  // 留档里还有老数据的影子 —— 这就是「还有机会捞回来」
  const kept = fs.readFileSync(path.join(dir, corrupts[0]), 'utf8');
  ck('留档里还看得到老瓶子的内容', kept.includes('old1') || kept.includes('老瓶子'));
}
H.recordBottle(dir, { bottleId: 'new1', text: '坏掉之后写进来的' });
ck('覆盖之后新数据正常写进去', H.loadHistory(dir).items.some((x) => x.id === 'new1'));

// ── 2. 超长正文必须截断（收端不能信对面给自己限了长度） ──
reset();
H.recordBottle(dir, { bottleId: 'huge', text: 'A'.repeat(200_000) });
const stored = H.loadHistory(dir).items[0];
ck('20 万字的正文被截到 2000 以内', stored.text.length <= 2000, 'len=' + stored.text.length);
ck('文件不会因为一条大正文爆到 100KB 以上', fs.statSync(file).size < 100_000, 'size=' + fs.statSync(file).size);

// ── 3. 收藏塞满：新瓶子记不上时必须如实报失败，不能骗 ok ──
reset();
const full = { schemaVersion: 2, items: [] };
for (let i = 0; i < 2000; i++) {
  full.items.push({ id: 'f' + i, bottleId: 'f' + i, text: 'x', nick: '', peerFp: '', reply: null, favorited: true, firstAt: 1, lastAt: 1 + i, count: 1 });
}
fs.writeFileSync(file, JSON.stringify(full), 'utf8');
const r = H.recordBottle(dir, { bottleId: 'brand-new', text: '新来的' });
ck('收藏塞满时 recordBottle 不报 ok', r.ok === false, JSON.stringify(r));
ck('报失败时给的原因说得清', typeof r.error === 'string' && r.error.includes('满'), r.error);
ck('磁盘上确实没有这条（没骗人）', !H.loadHistory(dir).items.some((x) => x.id === 'brand-new'));
ck('收藏的 2000 条一条没丢', H.stats(dir).total === 2000);

// 非收藏塞满时，老的未收藏该被顶掉、新的能进来
fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, items: Array.from({ length: 2000 }, (_, i) => ({ id: 'n' + i, bottleId: 'n' + i, text: 'x', nick: '', peerFp: '', reply: null, favorited: false, firstAt: 1, lastAt: 1 + i, count: 1 })) }), 'utf8');
const r2 = H.recordBottle(dir, { bottleId: 'newest-one', text: '新的' });
ck('非收藏塞满时新条目能进（顶掉最老的）', r2.ok === true && H.loadHistory(dir).items.some((x) => x.id === 'newest-one'));
ck('非收藏塞满时总量仍是 2000', H.stats(dir).total === 2000);

// ── 4. 超过 200 条：界面上要说清楚只列了一部分 ──
reset();
for (let i = 0; i < 260; i++) H.recordBottle(dir, { bottleId: 'u' + i, text: '瓶子' + i, at: 1700000000000 + i });
const list = H.listHistory(dir);
const html = renderUi({
  me: { nickname: 't' }, meFp: 'fp_t',
  bottles: { history: { ...H.stats(dir), items: list }, recv: [], replies: [], drafts: [], recent: [] },
  rev: 'r', connected: true, friends: [], recallable: [], selected: '', quarantine: [],
  budget: null, loop: null, panel: {}, outboxCount: 0,
  generatedAt: new Date().toISOString(), globalLevel: 'chat-only',
});
ck('260 条时界面写明「只列最近 200 条」', html.includes('只列最近 200 条'));
ck('260 条时告诉人还有多少条没列', html.includes('更早的 60 条'));
ck('260 条时仍然渲染出 200 条', (html.match(/class="bqitem"/g) || []).length === 200, String((html.match(/class="bqitem"/g) || []).length));

// ── 5. at=0 不能被当成「现在是 0 所以用现在」 ──
reset();
H.recordBottle(dir, { bottleId: 'z', text: 'x', at: 0 });
ck('at=0 时回退到当前时间（不是存成 0 也不是丢）',
  typeof H.loadHistory(dir).items[0].firstAt === 'number' && H.loadHistory(dir).items[0].firstAt > 0);

// ── 6. 前端刷新计数的函数真的在页面里（删一条之后标题要跟着变） ──
ck('页面里有 bottleHistoryRefreshCount', html.includes('function bottleHistoryRefreshCount'));
ck('删一条的路径会调它', /function bottleHistoryDel[\s\S]{0,600}bottleHistoryRefreshCount/.test(html));

fs.rmSync(dir, { recursive: true, force: true });
console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
