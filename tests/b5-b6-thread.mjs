/**
 * B5：thread_id 形状约束；B6：reply_to 参与路由。
 *
 * 2026-12-04 立。清单原话：
 *   B5「thread_id 加形状约束 fp_t_<32hex>，不合形状当『不认识』」
 *   B6「reply_to 参与路由（最值钱的一条）」判定顺序：reply_to → thread_id → 反查 → bg
 *
 * ★ B5 我做了一处**故意的偏离**，这套测试就是它的证据：
 *   查过真数据 —— 线上 thread_id 是 `session-<uuid>`（fishpal_send 没带 thread_id 时
 *   拿会话 id 顶上）。如果照字面「不合形状当不认识」，会把现存每一条路由判死。
 *   所以分三档：formal 正常 / legacy 接受但标记 / invalid 真拒绝。
 *   这一条要是有人改回一刀切，下面「session-* 仍然能路由」那条会立刻红。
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

const home = mkdtempSync(join(tmpdir(), 'fishpal-b5-'));
const dmapDir = mkdtempSync(join(tmpdir(), 'fishpal-b6-'));
const prevHome = process.env.FISHPAL_HOME;
process.env.FISHPAL_HOME = home;

const router = await import('../lib/router.js');
const dmap = await import('../lib/delivery-map.js');
const { ROUTE, THREAD_STATE, THREAD_ID_KIND, classifyThreadId } = router;

const HEX32 = 'a'.repeat(32);

try {
  // ── 1. classifyThreadId 三档 ──────────────────────────────────────────
  {
    const r = classifyThreadId(`fp_t_${HEX32}`);
    ok('fp_t_<32hex> → formal', r.kind === THREAD_ID_KIND.FORMAL);
  }
  {
    // 真数据里的形状，必须仍然能用
    const r = classifyThreadId('session-5d90a580-f9f5-411b-acd2-65847983ec97');
    ok('session-<uuid> → legacy（不是 invalid）', r.kind === THREAD_ID_KIND.LEGACY);
  }
  {
    ok('fp_t_ 但 hex 不足 32 → legacy', classifyThreadId('fp_t_abc').kind === THREAD_ID_KIND.LEGACY);
    ok('fp_t_ 但含大写 → legacy', classifyThreadId(`fp_t_${'A'.repeat(32)}`).kind === THREAD_ID_KIND.LEGACY);
  }
  {
    ok('空 → invalid', classifyThreadId('').kind === THREAD_ID_KIND.INVALID);
    ok('null → invalid', classifyThreadId(null).kind === THREAD_ID_KIND.INVALID);
    ok('数字 → invalid', classifyThreadId(123).kind === THREAD_ID_KIND.INVALID);
  }
  {
    ok('超长（200 字符）→ invalid', classifyThreadId('a'.repeat(200)).kind === THREAD_ID_KIND.INVALID);
    ok('含 NUL → invalid', classifyThreadId('a\u0000b').kind === THREAD_ID_KIND.INVALID);
    ok('含换行 → invalid', classifyThreadId('a\nb').kind === THREAD_ID_KIND.INVALID);
    ok('含 / → invalid', classifyThreadId('a/b').kind === THREAD_ID_KIND.INVALID);
    ok('含 \\ → invalid', classifyThreadId('a\\b').kind === THREAD_ID_KIND.INVALID);
    ok('含 .. → invalid', classifyThreadId('../etc/passwd').kind === THREAD_ID_KIND.INVALID);
  }

  // ── 2. registerThread 按形状决定收不收 ────────────────────────────────
  {
    const r = router.registerThread(`fp_t_${HEX32}`, { sessionId: 'session-A' });
    ok('formal 能登记', r.ok === true);
    ok('登记时打了 formal 标', r.thread.shape === THREAD_ID_KIND.FORMAL);
  }
  {
    const r = router.registerThread('session-legacy-one', { sessionId: 'session-B' });
    ok('legacy 也收（不然现存全废）', r.ok === true);
    ok('登记时打了 legacy 标', r.thread.shape === THREAD_ID_KIND.LEGACY);
  }
  {
    const r = router.registerThread('../evil', { sessionId: 'x' });
    ok('invalid 拒收', r.ok === false);
    ok('拒收理由是形状', /形状/.test(String(r.error)));
  }

  // ── 3. lookupThread 对 invalid 返 null ────────────────────────────────
  {
    ok('invalid 查不到', router.lookupThread('../evil') === null);
    ok('空查不到', router.lookupThread('') === null);
    ok('formal 查得到', router.lookupThread(`fp_t_${HEX32}`) !== null);
    ok('legacy 查得到', router.lookupThread('session-legacy-one') !== null);
  }

  // ── 4. routeInbound 对 invalid 的理由要说「形状」不是「不认识」──────
  {
    const r = router.routeInbound({ type: 'chat', thread_id: '../evil' });
    ok('invalid thread_id → unroutable', r.route === ROUTE.UNROUTABLE);
    ok('理由说的是形状，不是「不认识」', /形状/.test(r.reason));
  }
  {
    const r = router.routeInbound({ type: 'chat', thread_id: 'session-legacy-one' });
    ok('legacy thread_id 照常投 thread（不断老链路）', r.route === ROUTE.THREAD);
  }

  // ── 5. B6：reply_to 在 sessionFor 里排第一 ────────────────────────────
  {
    dmap.remember(dmapDir, { id: 'msg-1', threadId: null, sessionId: 'session-REPLY', from: 'fp_x' });
    dmap.remember(dmapDir, { id: 'msg-2', threadId: 'fp_t_' + HEX32, sessionId: 'session-THREAD', from: 'fp_x' });
    // 两个线索指向不同会话 —— reply_to 必须赢
    const got = dmap.sessionFor(dmapDir, { replyTo: 'msg-1', threadId: `fp_t_${HEX32}` });
    ok('reply_to 优先于 thread_id', got === 'session-REPLY');
  }

  // ── 6. B6：routeInbound 阶段①（reply_to）优先于阶段②（同 peer）──────
  {
    router.registerThread('fp_t_' + 'b'.repeat(32), { sessionId: 'session-VIA-REPLY' });
    const list = [{ threadId: 'fp_t_' + 'c'.repeat(32), sessionId: 'session-VIA-PEER', status: THREAD_STATE.ACTIVE, peer: 'fp_z' }];
    const r = router.routeInbound(
      { type: 'answer', thread_id: null, reply_to: 'msg-1', from: 'fp_z' },
      {
        resolveReplyThread: () => 'fp_t_' + 'b'.repeat(32),
        listActiveThreads: () => list,
      }
    );
    ok('reply_to 反查赢过同 peer 兜底', r.route === ROUTE.THREAD && r.thread?.sessionId === 'session-VIA-REPLY');
  }

  // ── 7. 老调用（不传 opts）行为不变 ────────────────────────────────────
  {
    const r = router.routeInbound({ type: 'chat', thread_id: null });
    ok('不传 opts 仍然是 bg', r.route === ROUTE.BG);
  }
} finally {
  if (prevHome === undefined) delete process.env.FISHPAL_HOME;
  else process.env.FISHPAL_HOME = prevHome;
  try {
    rmSync(home, { recursive: true, force: true });
    rmSync(dmapDir, { recursive: true, force: true });
  } catch {
    /* Windows 偶尔删不掉临时目录 */
  }
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
