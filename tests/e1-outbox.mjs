/**
 * E1/E2/E4/E5：待确认队列（outbox）的上限、超时、放弃、落盘。
 *
 * 2026-12-04 立。
 *   E1 条数上限 200 + 单条 64 KiB
 *   E2 超过 30 分钟未确认 → 淘汰
 *   E4 重试耗尽 → 标 failed，不留永久残留
 *   E5 落盘（重启不丢）
 *
 * ★ 这套测试的价值在边界：塞 300 条只留 200、正好 64 KiB 收不收、
 *   正好 30 分钟过不过期。中间值都过不算数。
 */

import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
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

const { createOutbox, createOutboxFile, OUTBOX_LIMITS, textBytes } = await import('../lib/outbox.js');

const dir = mkdtempSync(join(tmpdir(), 'fishpal-outbox-'));

function msg(id, text = 'hi') {
  return { id, type: 'question', text };
}

try {
  // ── 1. E1：条数上限 200，超了丢最老的 ────────────────────────────────
  {
    const ob = createOutbox();
    for (let i = 0; i < 300; i++) ob.add(msg('m' + i));
    ok('塞 300 条只留 200', ob.entries.length === 200);
    ok('留下的是后 200 条（m0 被挤掉）', !ob.entries.some((e) => e.id === 'm0'));
    ok('最后一条 m299 还在', ob.entries.some((e) => e.id === 'm299'));
    ok('统计里记了挤掉多少', ob.stats().droppedByCap === 100);
  }

  // ── 2. E1：单条正文上限 64 KiB ───────────────────────────────────────
  {
    const ob = createOutbox();
    const exact = 'a'.repeat(OUTBOX_LIMITS.maxTextBytes);
    const over = 'a'.repeat(OUTBOX_LIMITS.maxTextBytes + 1);
    ok('正好 64 KiB 收', ob.add(msg('exact', exact)).ok === true);
    const r = ob.add(msg('over', over));
    ok('超 1 字节就拒', r.ok === false);
    ok('拒的理由说得出字节数', /字节/.test(String(r.reason)));
    ok('拒了不进队', !ob.entries.some((e) => e.id === 'over'));
    ok('统计里记了拒收', ob.stats().rejected === 1);
  }
  {
    // 中文按 UTF-8 算：一个汉字 3 字节，64KiB ≈ 21845 字
    ok('textBytes 按 UTF-8 算（中文 3 字节）', textBytes('中') === 3);
    const ob = createOutbox();
    const cn = '中'.repeat(22000); // 66000 字节 > 65536
    ok('中文超限也拒（不是按字符数算）', ob.add(msg('cn', cn)).ok === false);
  }

  // ── 3. E2：超过 30 分钟未确认 → 淘汰 ────────────────────────────────
  {
    const ob = createOutbox();
    ob.add(msg('old'));
    // 手动把 addedAt 挪到 31 分钟前
    const e = ob.entries.find((x) => x.id === 'old');
    ok('条目在队里', Boolean(e));
    // 靠 due(now) 的 nowMs 把时间推远 —— 用 nowMs 而不是改内部状态
    const list = ob.due(Date.now() + 31 * 60 * 1000);
    ok('31 分钟后不再出现在待发列表', list.length === 0);
    ok('31 分钟后从队列里没了', ob.entries.length === 0);
    ok('统计里记了过期数', ob.stats().expired === 1);
    ok('failed 里留了痕迹（不是静默消失）', ob.failedEntries.some((f) => f.id === 'old' && /分钟/.test(f.reason)));
  }
  {
    // 29 分钟还没过期
    const ob = createOutbox();
    ob.add(msg('fresh'));
    ob.due(Date.now() + 29 * 60 * 1000);
    ok('29 分钟还在队里', ob.entries.length === 1);
  }

  // ── 4. E4：重试 5 次耗尽 → 标 failed 并移除 ──────────────────────────
  {
    const ob = createOutbox();
    const t0 = Date.now();
    ob.add(msg('giveup'));
    // 退避是 5s→10s→20s→40s→80s，总共 155 秒。
    // 每轮推进 2 分钟足够跨过 nextAt，5 轮共 10 分钟 —— 远小于 30 分钟过期线，
    // 所以这轮测的是「重试耗尽」，不会先撞上「超时过期」。
    let t = t0;
    for (let i = 0; i < 5; i++) {
      t += 120_000;
      const due = ob.due(t);
      for (const d of due) ob.bump(d, t);
    }
    ok('5 轮扫描后 attempts 已到 5', ob.entries.find((e) => e.id === 'giveup')?.attempts === 5);
    t += 120_000;
    const list = ob.due(t);
    ok('重试 5 次后不再进待发列表', !list.some((d) => d.id === 'giveup'));
    ok('从队列里移除（不留永久残留）', !ob.entries.some((e) => e.id === 'giveup'));
    ok('failed 里有一条，说得出「5 次没回音」', ob.failedEntries.some((f) => f.id === 'giveup' && /5 次/.test(f.reason)));
  }

  // ── 5. ack 划掉 ─────────────────────────────────────────────────────
  {
    const ob = createOutbox();
    ob.add(msg('a1'));
    ok('ack 到已存在的 → true', ob.ack('a1') === true);
    ok('划掉后队列空', ob.entries.length === 0);
    ok('重复 ack → false（不重复计数）', ob.ack('a1') === false);
    ok('acked 计数是 1', ob.stats().acked === 1);
  }

  // ── 6. 重复 id 覆盖，不是记两条 ─────────────────────────────────────
  {
    const ob = createOutbox();
    ob.add(msg('dup', '第一次'));
    ob.add(msg('dup', '第二次'));
    ok('同一个 id 只留一条', ob.entries.filter((e) => e.id === 'dup').length === 1);
  }

  // ── 7. E5：落盘 → 新实例 restore → 队列还在 ─────────────────────────
  {
    const file = join(dir, 'outbox.json');
    const io = createOutboxFile(file);
    const a = createOutbox({ persist: io.write });
    a.add(msg('persist1', '存下来'));
    a.add(msg('persist2', '也存下来'));

    const raw = JSON.parse(readFileSync(file, 'utf8'));
    ok('真的写到磁盘了', Array.isArray(raw) && raw.length === 2);
    ok('磁盘上有正文', raw[0].message.text === '存下来');

    const b = createOutbox();
    const n = b.restore(io.read());
    ok('新实例恢复了 2 条', n === 2 && b.entries.length === 2);
    ok('恢复后 id 对得上', b.entries.map((e) => e.id).join(',') === 'persist1,persist2');
  }

  // ── 8. 坏行跳过，不整份废掉 ─────────────────────────────────────────
  {
    const ob = createOutbox();
    const n = ob.restore([
      { id: 'good', message: msg('good') },
      null,
      { id: '', message: null },
      { id: 'noMsg' },
      { id: 'good2', message: msg('good2') },
    ]);
    ok('5 条里只恢复 2 条好的', n === 2);
    ok('好的那条在', ob.entries.some((e) => e.id === 'good'));
    ok('坏的没带进来', !ob.entries.some((e) => e.id === 'noMsg'));
  }

  // ── 9. restore 也受上限约束 ─────────────────────────────────────────
  {
    const ob = createOutbox();
    const many = Array.from({ length: 250 }, (_, i) => ({ id: 'r' + i, message: msg('r' + i) }));
    ob.restore(many);
    ok('restore 250 条也只留 200', ob.entries.length === 200);
  }

  // ── 10. 没有 id 的不收 ──────────────────────────────────────────────
  {
    const ob = createOutbox();
    ok('没 id 拒收', ob.add({ type: 'question', text: 'x' }).ok === false);
    ok('null 拒收', ob.add(null).ok === false);
  }
} finally {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows 临时目录偶尔删不掉 */
  }
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
