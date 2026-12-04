/**
 * B7：thread 静默 24h 自动过期 → ARCHIVED；B8：归档 thread 收到消息 → unroutable 且不发回执。
 *
 * 2026-12-04 立。清单原文：
 *   B7「thread 24 小时无往来自动过期转 ARCHIVED」
 *   B8「归档 thread 收到消息 → unroutable，不发回执」
 *
 * ★ B8 的「不发回执」这条要单独测：routeInbound 只返回一个对象，天然不发东西。
 *   但天然不等于有保证 —— 以后有人给它加一行 `sendReceipt()`，这里会红。
 *   所以测试里把一个「会记录调用」的收据函数塞进去，断言它一次都没被调。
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

const home = mkdtempSync(join(tmpdir(), 'fishpal-b7-'));
const prevHome = process.env.FISHPAL_HOME;
process.env.FISHPAL_HOME = home;

const router = await import('../lib/router.js');
const { ROUTE, THREAD_STATE, expireThreads } = router;

const H24 = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-12-04T12:00:00Z');

try {
  // ── 1. 24h 内的 ACTIVE thread 不过期 ──────────────────────────────────
  {
    router.registerThread('fp_t_' + 'a'.repeat(32), { sessionId: 's1', now: new Date(T0.getTime() - 2 * 3600_000) });
    const r = expireThreads({ now: T0 });
    ok('2 小时前还有往来的不过期', !r.expired.includes('fp_t_' + 'a'.repeat(32)));
  }

  // ── 2. 超过 24h 的 → ARCHIVED，且带原因 ──────────────────────────────
  {
    const old = new Date(T0.getTime() - 25 * 3600_000);
    router.registerThread('fp_t_' + 'b'.repeat(32), { sessionId: 's2', now: old });
    const r = expireThreads({ now: T0 });
    ok('25 小时没往来 → 过期了', r.expired.includes('fp_t_' + 'b'.repeat(32)));
    const t = router.lookupThread('fp_t_' + 'b'.repeat(32));
    ok('状态变 ARCHIVED', t.status === THREAD_STATE.ARCHIVED);
    ok('记了原因 idle-timeout', t.archiveReason === 'idle-timeout');
    ok('记了归档时间', typeof t.archivedAt === 'string' && t.archivedAt.length > 0);
  }

  // ── 3. 刚好 24h 边界：不早于才过期（用 >，相等不算）────────────────────
  {
    const exactly = new Date(T0.getTime() - H24);
    router.registerThread('fp_t_' + 'c'.repeat(32), { sessionId: 's3', now: exactly });
    const r = expireThreads({ now: T0 });
    ok('正好 24 小时不算过期（intent：> 不是 >=）', !r.expired.includes('fp_t_' + 'c'.repeat(32)));
  }

  // ── 4. 已经 ARCHIVED 的不重复处理、不覆盖原因 ────────────────────────
  {
    router.registerThread('fp_t_' + 'd'.repeat(32), { sessionId: 's4', now: new Date(T0.getTime() - 30 * 3600_000) });
    router.markThread('fp_t_' + 'd'.repeat(32), THREAD_STATE.ARCHIVED);
    const before = router.lookupThread('fp_t_' + 'd'.repeat(32));
    const r = expireThreads({ now: T0 });
    const after = router.lookupThread('fp_t_' + 'd'.repeat(32));
    ok('已经是 ARCHIVED 的不再算一次过期', !r.expired.includes('fp_t_' + 'd'.repeat(32)));
    ok('原状态没被改写', after.status === THREAD_STATE.ARCHIVED);
    ok('手动归档的原因没被覆盖成 idle-timeout', after.archiveReason !== 'idle-timeout' || before.archiveReason === after.archiveReason);
  }

  // ── 5. lastAt 读不出来的不动（「空」不是「过期」）───────────────────
  {
    // 直接写一个坏 lastAt 进去
    const fs = await import('node:fs');
    const path = join(home, 'threads.json');
    const db = JSON.parse(fs.readFileSync(path, 'utf8'));
    db.threads['fp_t_' + 'e'.repeat(32)] = {
      threadId: 'fp_t_' + 'e'.repeat(32),
      sessionId: 's5',
      createdAt: 'not-a-date',
      lastAt: 'garbage',
      status: THREAD_STATE.ACTIVE,
    };
    fs.writeFileSync(path, JSON.stringify(db, null, 2));
    const r = expireThreads({ now: T0 });
    ok('时间坏的 thread 不判过期（拿不准就不动）', !r.expired.includes('fp_t_' + 'e'.repeat(32)));
  }

  // ── 6. B8：归档的 thread 收到消息 → UNROUTABLE ──────────────────────
  {
    const tid = 'fp_t_' + 'b'.repeat(32); // 第 2 步已过期成 ARCHIVED
    const r = router.routeInbound({ type: 'chat', thread_id: tid });
    ok('归档 thread 的来信 → UNROUTABLE', r.route === ROUTE.UNROUTABLE);
    ok('理由说得出是「归档」', /归档/.test(r.reason));
  }

  // ── 7. B8：这条路上一个回执都没发 ───────────────────────────────────
  {
    let receipts = 0;
    const tid = 'fp_t_' + 'b'.repeat(32);
    const r = router.routeInbound(
      { type: 'question', id: 'q1', thread_id: tid, from: 'fp_x', text: '在吗' },
      {
        // 如果实现里偷偷加了回执，这条路会被调用
        sendReceipt: () => {
          receipts += 1;
        },
        resolveReplyThread: () => null,
        listActiveThreads: () => [],
      }
    );
    ok('归档来信不投递', r.route === ROUTE.UNROUTABLE);
    ok('归档来信一个回执都没发', receipts === 0);
  }

  // ── 8. 销毁的 thread 也一样 ─────────────────────────────────────────
  {
    router.registerThread('fp_t_' + 'f'.repeat(32), { sessionId: 's6', now: T0 });
    router.markThread('fp_t_' + 'f'.repeat(32), THREAD_STATE.DESTROYED);
    const r = router.routeInbound({ type: 'chat', thread_id: 'fp_t_' + 'f'.repeat(32) });
    ok('销毁的 thread → UNROUTABLE', r.route === ROUTE.UNROUTABLE);
    ok('理由说得出是「销毁」', /销毁/.test(r.reason));
  }

  // ── 9. 窗口可调：给 1 小时就按 1 小时算 ─────────────────────────────
  {
    router.registerThread('fp_t_' + '1'.repeat(32), { sessionId: 's7', now: new Date(T0.getTime() - 2 * 3600_000) });
    const r = expireThreads({ now: T0, maxIdleMs: 3600_000 });
    ok('窗口调到 1 小时，2 小时前的就过期了', r.expired.includes('fp_t_' + '1'.repeat(32)));
  }
} finally {
  if (prevHome === undefined) delete process.env.FISHPAL_HOME;
  else process.env.FISHPAL_HOME = prevHome;
  try {
    rmSync(home, { recursive: true, force: true });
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
