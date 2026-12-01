/**
 * delivery-map 的测试。
 *
 * ★ 为什么单独测它（2026-12-01）：
 *   这个模块存在的唯一理由是「回信别投错屋」。它要是悄悄坏了，
 *   外面看到的现象就是「答非所问」—— 而那要等到真的有人问、又过了 20 轮
 *   让会话轮换之后才会暴露。等到那时候再查，成本是几十分钟的日志翻找。
 *   所以把它的每条规则钉死在这里。
 */

import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as dm from '../lib/delivery-map.js';

let pass = 0;
let fail = 0;
const ok = (name, cond) => {
  if (cond) {
    pass += 1;
  } else {
    fail += 1;
    console.error(`  ✗ ${name}`);
  }
};

const dir = mkdtempSync(join(tmpdir(), 'fishpal-dm-'));

try {
  // ── 1. 记了就能查回来 ────────────────────────────────────────────
  dm.remember(dir, { id: 'q1', sessionId: 'session-A' });
  ok('记住 q1 后能按 id 查回 session-A', dm.sessionFor(dir, { replyTo: 'q1' }) === 'session-A');
  ok('没记过的 id 返回 null', dm.sessionFor(dir, { replyTo: 'nope' }) === null);
  ok('什么都不传返回 null', dm.sessionFor(dir, {}) === null);

  // ── 2. reply_to 优先于 thread_id ─────────────────────────────────
  dm.remember(dir, { id: 'q2', threadId: 'T-1', sessionId: 'session-B' });
  dm.remember(dir, { id: 'q3', threadId: 'T-1', sessionId: 'session-C' });
  ok(
    'reply_to 精确命中时优先于 thread_id',
    dm.sessionFor(dir, { replyTo: 'q2', threadId: 'T-1' }) === 'session-B',
  );
  ok(
    '没有 reply_to 时按 thread_id 取最近那条',
    dm.sessionFor(dir, { threadId: 'T-1' }) === 'session-C',
  );

  // ── 3. 同一个 id 再记一次是覆盖，不是追加 ────────────────────────
  dm.remember(dir, { id: 'q1', sessionId: 'session-D' });
  ok('同 id 覆盖后查回新会话', dm.sessionFor(dir, { replyTo: 'q1' }) === 'session-D');
  ok('覆盖没有让条数翻倍', dm.inspect(dir).count === 3);

  // ── 4. 缺 id 或 sessionId 时不记 ─────────────────────────────────
  const before = dm.inspect(dir).count;
  dm.remember(dir, { id: '', sessionId: 'session-E' });
  dm.remember(dir, { id: 'q9', sessionId: '' });
  ok('缺 id 或 sessionId 时不记账', dm.inspect(dir).count === before);

  // ── 5. 超过上限只留最近 MAX 条 ──────────────────────────────────
  for (let i = 0; i < 320; i += 1) {
    dm.remember(dir, { id: `bulk-${i}`, sessionId: 'session-X' });
  }
  const after = dm.inspect(dir).count;
  ok('上限生效（不超过 300）', after <= 300);
  ok('最新的那条还在', dm.sessionFor(dir, { replyTo: 'bulk-319' }) === 'session-X');
  ok('最老的已经被挤掉', dm.sessionFor(dir, { replyTo: 'bulk-0' }) === null);
  // ── 6. 源码级：社交消息不许落回「最近活跃会话」──────────────────
  //   这条不是 delivery-map 自己的行为，但只有放在这里才跑得到。
  //   而且它一旦退回旧写法，症状是「回答投进主人正在干活的窗口」——
  //   人看不出来，只能等下次有人问问题才发现。所以钉死在这里。
  {
    const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
    ok('inject 不再拿 hasHost 决定 allowFallback', !/allowFallback:\s*!hostHasRoom/.test(src));
    ok('inject 的 allowFallback 改由 ctx.agents 判断', /allowFallback:\s*!canInject/.test(src));
    ok(
      'canInject 读的是 ctx.agents.get（hasHost 会抖，它不会）',
      /canInject\s*=\s*Boolean\(ctx\.agents\?\.get\)/.test(src),
    );
    ok('回信会先查 delivery-map 找原会话', /deliveryMap\.sessionFor\(/.test(src));
    ok('投递成功会记账（不然下次回信找不回来）', /deliveryMap\.remember\(/.test(src));
  }
} finally {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 清不掉临时目录不影响结果 */
  }
}

console.log(`结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
