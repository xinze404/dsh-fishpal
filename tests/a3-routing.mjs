/**
 * A3：没带 thread_id 的入站消息，先反查归属，找不到才进 bg。
 *
 * 2026-12-04 立。清单 A3 原文：
 *   「router.js 补『反查』：没带 thread_id 时，先按 reply_to / 同 peer 活跃 thread
 *     找归属，找不到才 bg。现在缺这一步，直接进 bg。」
 *
 * 为什么值得单独一套：这个 bug 的形状是「路口修好了，没人把线接上去」——
 * router.routeInbound 写完了、测过了，但 index.js 一次都没调用，于是
 * 一条只是忘了带编号的回信，全被当成新话题扔进 bg，原会话里的人永远等不到回答。
 * 所以这里不只测 router 本身，也测 delivery-map 那条兜底线索，两边都要有人看着。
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

// ── 隔离环境：router 走 FISHPAL_HOME，delivery-map 走显式 dataDir ──────────
const home = mkdtempSync(join(tmpdir(), 'fishpal-a3-router-'));
const dataDir = mkdtempSync(join(tmpdir(), 'fishpal-a3-dmap-'));
const prevHome = process.env.FISHPAL_HOME;
process.env.FISHPAL_HOME = home;

const router = await import('../lib/router.js');
const dmap = await import('../lib/delivery-map.js');

const { ROUTE, THREAD_STATE } = router;

try {
  // ── 1. routeInbound：没带 thread_id 的三条出口 ─────────────────────────
  {
    const r = router.routeInbound({ type: 'chat', thread_id: null, from: 'fp_alice' });
    ok('无 clue → 进 bg（保持旧行为，不误投）', r.route === ROUTE.BG);
    ok('无 clue 的原因说清楚了', /反查也没找到|没带 thread_id/.test(r.reason));
  }

  // 阶段 ①：reply_to 反查命中
  {
    router.registerThread('fp_t_aaaa', { sessionId: 'session-A', note: '测试' });
    const r = router.routeInbound(
      { type: 'answer', thread_id: null, reply_to: 'msg-1', from: 'fp_alice' },
      { resolveReplyThread: (rid) => (rid === 'msg-1' ? 'fp_t_aaaa' : null) }
    );
    ok('reply_to 反查命中 → 投原 thread', r.route === ROUTE.THREAD && r.thread?.sessionId === 'session-A');
    ok('反查命中的理由带 reply_to 字样', /reply_to/.test(r.reason));
  }

  // 阶段 ①：reply_to 指向一个「本机不认识」的 thread → 不认，继续往下
  {
    const r = router.routeInbound(
      { type: 'answer', thread_id: null, reply_to: 'msg-x', from: 'fp_nobody' },
      { resolveReplyThread: () => 'fp_t_不存在' }
    );
    ok('reply_to 反查到不存在的 thread → 不投，退回 bg', r.route === ROUTE.BG);
  }

  // 阶段 ①：resolveReplyThread 自己抛异常 → 当作没查到，不阻断投递
  {
    const r = router.routeInbound(
      { type: 'chat', thread_id: null, reply_to: 'msg-1', from: 'fp_nobody' },
      {
        resolveReplyThread: () => {
          throw new Error('模拟反查炸了');
        },
      }
    );
    ok('反查抛异常不阻断投递（fail-open）', r.route === ROUTE.BG);
  }

  // 阶段 ②：同 peer 只有一条活跃 thread → 认它
  {
    const list = [
      { threadId: 'fp_t_bbbb', sessionId: 'session-B', status: THREAD_STATE.ACTIVE, peer: 'fp_bob' },
      { threadId: 'fp_t_cccc', sessionId: 'session-C', status: THREAD_STATE.ACTIVE, peer: 'fp_carol' },
    ];
    const r = router.routeInbound(
      { type: 'chat', thread_id: null, from: 'fp_bob' },
      { listActiveThreads: () => list }
    );
    ok('同 peer 唯一活跃 thread → 认它', r.route === ROUTE.THREAD && r.thread?.sessionId === 'session-B');
  }

  // 阶段 ②：同 peer 有两条活跃 thread → 分不清，不猜
  {
    const list = [
      { threadId: 'fp_t_d1', sessionId: 'session-D1', status: THREAD_STATE.ACTIVE, peer: 'fp_dave' },
      { threadId: 'fp_t_d2', sessionId: 'session-D2', status: THREAD_STATE.ACTIVE, peer: 'fp_dave' },
    ];
    const r = router.routeInbound(
      { type: 'chat', thread_id: null, from: 'fp_dave' },
      { listActiveThreads: () => list }
    );
    ok('同 peer 多条活跃 thread → 不猜，进 bg', r.route === ROUTE.BG);
    ok('多条时的原因说明分不清（可诊断）', /分不清/.test(r.reason));
  }

  // 阶段 ②：归档的 thread 不算「活跃」
  {
    const list = [{ threadId: 'fp_t_e', sessionId: 'session-E', status: THREAD_STATE.ARCHIVED, peer: 'fp_eve' }];
    const r = router.routeInbound(
      { type: 'chat', thread_id: null, from: 'fp_eve' },
      { listActiveThreads: () => list }
    );
    ok('归档 thread 不参与兜底', r.route === ROUTE.BG);
  }

  // ── 2. 原有行为不许被改坏 ─────────────────────────────────────────────
  {
    const r = router.routeInbound({ type: 'chat', thread_id: 'fp_t_aaaa' });
    ok('带有效 thread_id 照旧投 thread', r.route === ROUTE.THREAD);
  }
  {
    const r = router.routeInbound({ type: 'chat', thread_id: 'fp_t_从未见过' });
    ok('不认识的 thread_id 照旧 unroutable', r.route === ROUTE.UNROUTABLE);
  }
  {
    router.markThread('fp_t_aaaa', THREAD_STATE.ARCHIVED);
    const r = router.routeInbound({ type: 'chat', thread_id: 'fp_t_aaaa' });
    ok('归档 thread 照旧 unroutable', r.route === ROUTE.UNROUTABLE);
  }
  {
    // 老调用点不传 opts，行为必须和改之前一模一样
    const r = router.routeInbound({ type: 'chat', thread_id: null });
    ok('不传 opts 的旧调用 → bg（向后兼容）', r.route === ROUTE.BG);
  }

  // ── 3. delivery-map：第 ③ 条兜底线索 ──────────────────────────────────
  {
    dmap.remember(dataDir, { id: 'm1', threadId: null, sessionId: 'session-X', from: 'fp_zed' });
    const got = dmap.sessionFor(dataDir, { peer: 'fp_zed' });
    ok('同 peer 唯一记录 → 找回会话', got === 'session-X');
  }
  {
    // 该 peer 在另一个会话也说过话 → 两条不同会话，不猜
    dmap.remember(dataDir, { id: 'm2', threadId: null, sessionId: 'session-Y', from: 'fp_zed' });
    const got = dmap.sessionFor(dataDir, { peer: 'fp_zed' });
    ok('同 peer 跨两个会话 → 返 null（不猜）', got === null);
  }
  {
    // 同一会话多条 → 仍然唯一，可以认
    dmap.remember(dataDir, { id: 'm3', threadId: null, sessionId: 'session-Y', from: 'fp_yuki' });
    dmap.remember(dataDir, { id: 'm4', threadId: null, sessionId: 'session-Y', from: 'fp_yuki' });
    const got = dmap.sessionFor(dataDir, { peer: 'fp_yuki' });
    ok('同 peer 同会话多条 → 仍认', got === 'session-Y');
  }
  {
    // 前两条线索仍然优先：reply_to 命中时，peer 线索不许抢
    dmap.remember(dataDir, { id: 'q1', threadId: null, sessionId: 'session-Q', from: 'fp_quinn' });
    const got = dmap.sessionFor(dataDir, { replyTo: 'q1', peer: 'fp_zed' });
    ok('reply_to 优先于 peer 线索', got === 'session-Q');
  }
  {
    // from 要真的落盘（不然重启后兜底就断了）
    const rows = dmap.load(dataDir);
    const row = rows.find((r) => r.id === 'm1');
    ok('remember 把 from 落盘了', row && row.from === 'fp_zed');
  }
  {
    const got = dmap.sessionFor(dataDir, { peer: 'fp_从没出现过' });
    ok('不认识的 peer → null', got === null);
  }
} finally {
  if (prevHome === undefined) delete process.env.FISHPAL_HOME;
  else process.env.FISHPAL_HOME = prevHome;
  try {
    rmSync(home, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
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
