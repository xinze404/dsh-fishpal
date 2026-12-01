/**
 * 2026-11-29 验收：收件箱翻页（guard.pageOf）。
 *
 * 用户的原话：「还有收到的飘瓶太多了怎么办？」
 *
 * ★ 查下来不是磁盘问题、也不是界面问题：
 *     磁盘  一条约 570 字节，十万条才 57MB
 *     界面  slice(0, 40)，只显 40 条
 *     工具  fishpal_review list 把待审**全量**铺出来 —— 这才是真瓶颈
 *   200 条待审 × 每条 200 字 = 四万字，一次就把鱼的上下文撑爆，然后它谁也不看。
 *
 * 「太多」不是数据多了，是一次给多了。所以把分页收成一个能测的纯函数。
 */
import * as guard from './lib/guard.js';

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

/** 造 n 条假记录 */
const mk = (n) => Array.from({ length: n }, (_, i) => ({ id: `m-${i + 1}` }));

// ── 1. 默认值 ────────────────────────────────────────────────────────
{
  const r = guard.pageOf(mk(100));
  ok('默认只给 20 条', r.page.length === 20, `实际 ${r.page.length}`);
  ok('默认从头开始', r.offset === 0);
  ok('默认 limit 记成 20', r.limit === 20);
  ok('more 算得对（100 - 20 = 80）', r.more === 80, `实际 ${r.more}`);
  ok('total 是全部条数，不是这一页', r.total === 100);
  ok('不越界', r.oob === false);
}

// ── 2. limit 的边界：非法值回默认，超上限封顶 ────────────────────────
ok('limit=0 回默认 20', guard.pageOf(mk(100), { limit: 0 }).page.length === 20);
ok('limit 负数回默认 20', guard.pageOf(mk(100), { limit: -5 }).page.length === 20);
ok('limit=null 回默认 20', guard.pageOf(mk(100), { limit: null }).page.length === 20);
ok('limit 是字符串数字也认', guard.pageOf(mk(100), { limit: '5' }).page.length === 5);
ok('limit=200 封顶 100', guard.pageOf(mk(500), { limit: 200 }).page.length === 100, '不封顶会被人一次拉爆');
ok('封顶后 limit 字段也是 100', guard.pageOf(mk(500), { limit: 200 }).limit === 100);

// ── 3. offset 的边界 ────────────────────────────────────────────────
{
  const r = guard.pageOf(mk(100), { offset: 20 });
  ok('offset=20 从第 21 条起', r.page[0].id === 'm-21', r.page[0]?.id);
  ok('offset=20 的 more 是 60', r.more === 60, `实际 ${r.more}`);
}
ok('offset 负数回 0', guard.pageOf(mk(100), { offset: -5 }).page[0].id === 'm-1');

// ── 4. ★ 越界：不能算成负的 more，也不能说成「第 101–100 条」 ────────
{
  const r = guard.pageOf(mk(4), { offset: 100 });
  ok('offset 越界：这一页是空的', r.page.length === 0);
  ok('offset 越界：more 是 0 不是负数', r.more === 0, `实际 ${r.more}`);
  ok('offset 越界：oob 标记为 true', r.oob === true);
  ok('offset 越界：total 还是真实条数', r.total === 4);
}
{
  // 边界正好落在最后一条之后
  const r = guard.pageOf(mk(20), { offset: 20 });
  ok('offset 正好等于总数也算越界', r.oob === true && r.page.length === 0);
}
{
  // 最后一页只剩一条
  const r = guard.pageOf(mk(21), { offset: 20 });
  ok('最后一页只剩 1 条也能出来', r.page.length === 1 && r.more === 0 && r.oob === false);
}

// ── 5. 空 / 坏输入 ──────────────────────────────────────────────────
{
  const r = guard.pageOf([]);
  ok('空列表：page 空', r.page.length === 0);
  ok('空列表：total=0 且不报越界', r.total === 0 && r.oob === false);
}
ok('非数组当空处理（不抛异常）', guard.pageOf(null).page.length === 0);
ok('传字符串也不炸', guard.pageOf('abc').page.length === 0);

// ── 6. 一大坨真的能被切住 ───────────────────────────────────────────
{
  const big = mk(5000);
  const r = guard.pageOf(big);
  ok('5000 条也只回 20 条', r.page.length === 20, `实际 ${r.page.length}`);
  ok('5000 条：more 是 4980', r.more === 4980, `实际 ${r.more}`);
  // 粗略估一下：每条按 200 字算，全量是 100 万字，一页是 4 千字
  ok('全量 vs 一页，差了两个数量级', r.more > r.page.length * 100);
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail) {
  for (const f of fails) console.log(`  ✗ ${f.name}  ${f.detail}`);
}
process.exit(fail ? 1 : 0);
