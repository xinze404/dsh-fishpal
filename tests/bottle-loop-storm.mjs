/**
 * 漂流瓶循环排期：补发风暴 / 同值时间戳
 *
 * ★ 2026-12-01 用户：「再检查一下所有的功能，还有角落抓一下 bug。」
 *   抓到两个，都在 lib/bottle-loop.js：
 *
 *   ①【补发风暴】due() 以前把**所有**到期的跳一次全吐出来，
 *      index.js 那边 for 逐条 await publish()，零间隔连发。
 *      DSH 关一夜，一只瓶子 6 遍全错过 → 一口气发 6 个一模一样的瓶子。
 *      修法：每只瓶子一次最多给 maxPerBottle 跳（默认 1）。
 *
 *   ②【同值时间戳丢跳】consume() 以前 `filter((x) => x !== at)` 按值删，
 *      两跳时间戳撞上就一次删两条、只发一条，那一跳永远丢了。
 *      修法：只删第一条匹配的。
 *
 * 这两个都是「报成功但什么都没发生」那一族的兄弟：
 * ① 是「以为在补发，其实在刷屏」；② 是「以为排期跑完了，其实吞了一跳」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as loop from '../lib/bottle-loop.js';

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${label}`);
  }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bottle-loop-'));
}

const NOW = 1_800_000_000_000;

// ── ① 重启补发风暴 ────────────────────────────────────────────────
{
  const d = tmpDir();
  // 一只瓶子 6 跳，全部在「重启期间」错过（都是 30 分钟前的）
  const rounds = [];
  for (let i = 0; i < 6; i += 1) rounds.push(NOW - 30 * 60_000 + i * 1000);
  loop.plan(d, { bottleId: 'b1', raw: '{"x":1}', rounds, expireAt: NOW + 3_600_000 });

  const due = loop.due(d, NOW);
  ok(due.length === 1, `错过 6 跳，一次只给 1 跳（实际 ${due.length}）`);
  ok(due[0].bottleId === 'b1', '给的是那只瓶子');
  ok(due[0].overdue === true, '标了 overdue');

  // 同一只瓶子再问一次，答案还是 1 条 —— 没 consume 之前不会变多
  ok(loop.due(d, NOW).length === 1, '重复调用不会累积变多');

  // 显式要大一点：maxPerBottle 可以放开
  ok(loop.due(d, NOW, { maxPerBottle: 6 }).length === 6, 'maxPerBottle:6 时才给 6 条');

  fs.rmSync(d, { recursive: true, force: true });
}

// ── ② 逐分钟消化：消费一跳，下一跳才浮出来 ──────────────────────────
{
  const d = tmpDir();
  const rounds = [NOW - 3000, NOW - 2000, NOW - 1000];
  loop.plan(d, { bottleId: 'b2', raw: '{"x":2}', rounds, expireAt: NOW + 3_600_000 });

  const first = loop.due(d, NOW);
  ok(first.length === 1, '第一轮给 1 跳');
  ok(first[0].at === rounds[0], '先发最早的那跳（不是最新的）');
  loop.consume(d, first[0].bottleId, first[0].at);

  const second = loop.due(d, NOW);
  ok(second.length === 1, '消费后第二轮还是只给 1 跳');
  ok(second[0].at === rounds[1], '第二轮给的是第二早的那跳');
  loop.consume(d, second[0].bottleId, second[0].at);

  const third = loop.due(d, NOW);
  ok(third.length === 1 && third[0].at === rounds[2], '第三轮给剩下的那跳');
  loop.consume(d, third[0].bottleId, third[0].at);

  ok(loop.due(d, NOW).length === 0, '三跳发完，排期空了');

  fs.rmSync(d, { recursive: true, force: true });
}

// ── ③ 同值时间戳：consume 只删一条 ───────────────────────────────
{
  const d = tmpDir();
  const same = NOW - 5000;
  // 两跳时间戳完全相同（随机排期取整到秒，撞一下不稀奇）
  loop.plan(d, { bottleId: 'b3', raw: '{"x":3}', rounds: [same, same], expireAt: NOW + 3_600_000 });

  const r1 = loop.consume(d, 'b3', same);
  ok(r1.left === 1, `同值两跳，删一条后还剩 1（实际 ${r1.left}）`);

  const due = loop.due(d, NOW, { maxPerBottle: 10 });
  ok(due.length === 1, `剩下那一跳还在排期里（实际 ${due.length}）`);

  loop.consume(d, 'b3', same);
  ok(loop.due(d, NOW, { maxPerBottle: 10 }).length === 0, '再删一次才清空');

  fs.rmSync(d, { recursive: true, force: true });
}

// ── ④ 错过太久的直接丢，不补发 ───────────────────────────────────
{
  const d = tmpDir();
  // 一跳是 30 分钟前（要补），一跳是 8 小时前（该丢）
  loop.plan(d, {
    bottleId: 'b4',
    raw: '{"x":4}',
    rounds: [NOW - 8 * 3_600_000, NOW - 30 * 60_000],
    expireAt: NOW + 3_600_000,
  });

  const due = loop.due(d, NOW, { maxPerBottle: 10 });
  ok(due.length === 1, `超 6 小时那跳被丢掉，只剩 1 跳（实际 ${due.length}）`);
  ok(due[0].at === NOW - 30 * 60_000, '留下的是 30 分钟前那跳');

  fs.rmSync(d, { recursive: true, force: true });
}

// ── ⑤ 瓶子本身过期 → 一跳都不发 ───────────────────────────────────
{
  const d = tmpDir();
  loop.plan(d, {
    bottleId: 'b5',
    raw: '{"x":5}',
    rounds: [NOW - 1000],
    expireAt: NOW - 500, // 瓶子已经过期
  });
  ok(loop.due(d, NOW).length === 0, '瓶子过期了不再补发');
  fs.rmSync(d, { recursive: true, force: true });
}

// ── ⑥ 多只瓶子各走各的 ───────────────────────────────────────────
{
  const d = tmpDir();
  loop.plan(d, { bottleId: 'm1', raw: '{"m":1}', rounds: [NOW - 100, NOW - 50], expireAt: NOW + 3_600_000 });
  loop.plan(d, { bottleId: 'm2', raw: '{"m":2}', rounds: [NOW - 80, NOW - 40], expireAt: NOW + 3_600_000 });

  const due = loop.due(d, NOW);
  ok(due.length === 2, `两只瓶子各给 1 跳 = 2 条（实际 ${due.length}）`);
  const ids = new Set(due.map((x) => x.bottleId));
  ok(ids.has('m1') && ids.has('m2'), '两只都在（没互相挤掉）');

  fs.rmSync(d, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
