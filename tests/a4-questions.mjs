/**
 * A4：待回答的问题清单 —— 「谁在等我回答」。
 *
 * 2026-12-04 立。岸的原话：「能知道有会话去问的问题」。
 *
 * 盯的是一个容易退化的东西：这张表如果「只记不销账」，几天后它会堆满
 * 早就答过的问题，人看一眼就觉得「怎么欠了这么多」——那比没有表更糟。
 * 所以这里一半的断言在测「销账」这条路通不通。
 */

import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'fishpal-a4-'));
const q = await import('../lib/pending-questions.js');

try {
  // ── 1. 记一条问题 ──────────────────────────────────────────────────────
  {
    const e = q.note(dir, { id: 'q1', from: 'fp_alice', fromName: '阿零', text: '你那边记忆怎么接的？' });
    ok('问题记下来了', e && e.id === 'q1');
    const open = q.listOpen(dir);
    ok('未答列表里有一条', open.length === 1);
    ok('备注名带上了', open[0].fromName === '阿零');
  }

  // ── 2. 缺字段的不记垃圾 ────────────────────────────────────────────────
  {
    ok('没 id 不记', q.note(dir, { from: 'x', text: 'hi' }) === null);
    ok('没 text 不记', q.note(dir, { id: 'q-bad', from: 'x' }) === null);
    ok('垃圾没进表', q.listOpen(dir).length === 1);
  }

  // ── 3. 同 id 重复记 → 覆盖，不叠加 ────────────────────────────────────
  {
    q.note(dir, { id: 'q1', from: 'fp_alice', fromName: '阿零', text: '改口：你记忆怎么接的？' });
    const open = q.listOpen(dir);
    ok('同 id 只留一条', open.filter((r) => r.id === 'q1').length === 1);
    ok('内容被更新', /改口/.test(open.find((r) => r.id === 'q1').text));
  }

  // ── 4. 销账 —— 这条最关键 ─────────────────────────────────────────────
  {
    q.note(dir, { id: 'q2', from: 'fp_bob', text: '在吗？' });
    ok('销账前有两条欠着', q.listOpen(dir).length === 2);

    const done = q.markAnswered(dir, 'q1');
    ok('markAnswered 返回 true', done === true);

    const open = q.listOpen(dir);
    ok('销掉后只剩一条', open.length === 1 && open[0].id === 'q2');

    const answered = q.listAnswered(dir);
    ok('已答列表里能看到 q1', answered.some((r) => r.id === 'q1'));
    ok('已答那条有时间戳', answered.find((r) => r.id === 'q1').answeredAt > 0);
  }

  // ── 5. 销账的边界 ─────────────────────────────────────────────────────
  {
    ok('销一个不存在的 id → false', q.markAnswered(dir, 'q-不存在') === false);
    ok('空 id → false', q.markAnswered(dir, '') === false);
    // 重复销账：已经答过的不该再动时间戳
    const before = q.listAnswered(dir).find((r) => r.id === 'q1').answeredAt;
    q.markAnswered(dir, 'q1');
    const after = q.listAnswered(dir).find((r) => r.id === 'q1').answeredAt;
    ok('重复销账不改原时间戳', before === after);
  }

  // ── 6. 排序：新的在前 ─────────────────────────────────────────────────
  {
    q.note(dir, { id: 'q-old', from: 'fp_x', text: '早', at: Date.now() - 3600_000 });
    q.note(dir, { id: 'q-new', from: 'fp_x', text: '晚', at: Date.now() });
    const open = q.listOpen(dir);
    ok('新的排在前面', open[0].id === 'q-new');
  }

  // ── 7. 过期的不再算欠着 ───────────────────────────────────────────────
  {
    q.note(dir, { id: 'q-stale', from: 'fp_x', text: '很久以前', at: Date.now() - 30 * 24 * 3600_000 });
    const open = q.listOpen(dir, { maxAgeMs: 7 * 24 * 3600_000 });
    ok('30 天前的不算在最近 7 天里', !open.some((r) => r.id === 'q-stale'));
    const all = q.listOpen(dir, { maxAgeMs: 60 * 24 * 3600_000 });
    ok('放宽窗口就能看到它', all.some((r) => r.id === 'q-stale'));
  }

  // ── 8. 统计口径自洽 ───────────────────────────────────────────────────
  {
    const s = q.inspect(dir);
    ok('count = open + answered', s.count === s.open + s.answered);
    ok('open 数字和 listOpen 对得上', s.open === q.listOpen(dir, { maxAgeMs: 60 * 24 * 3600_000 }).length);
  }

  // ── 9. 坏行不整表崩 ───────────────────────────────────────────────────
  {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(join(dir, 'pending-questions.jsonl'), '{这不是JSON\n', 'utf8');
    const open = q.listOpen(dir);
    ok('坏行被跳过，其余照读', open.length > 0);
  }
} finally {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows 上偶尔删不掉临时目录，不影响结果 */
  }
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
