/**
 * X3：属性测试（fast-check）。
 *
 * 2026-12-04 立。清单原文：「属性测试（6 项，fast-check 已装）」。
 *
 * ★ 属性测试和例子测试的分工：
 *   例子测试（e1-outbox.mjs）验「这几个具体场景对不对」；
 *   属性测试验「**不管怎么乱来**，这几条不变式还成不成立」。
 *   后者专门抓「只在某个奇怪输入下才炸」的 bug —— 人为想例子永远想不全。
 *
 * 这一份先覆盖 outbox 的六条不变式。不追求覆盖所有模块，
 * 而是每加一条属性，都要能说出「它违反了什么就等于代码错了」。
 */

import { strict as assert } from 'node:assert';
import fc from 'fast-check';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`);
  }
}

const { createOutbox, OUTBOX_LIMITS } = await import('../lib/outbox.js');

/** 造一条够真实的消息 */
const msgArb = (i) =>
  fc.record({
    id: fc.string({ minLength: 1, maxLength: 24 }).map((s) => `msg_${i}_${s}`),
    type: fc.constantFrom('chat', 'question', 'answer', 'share'),
    text: fc.string({ maxLength: 200 }),
  });

/** 一个不会抛的持久化桩 */
const noopPersist = () => {};

// ── 不变式 1：条数永远不超上限 ──────────────────────────────────────
// 违反它 = 内存无上限增长，跑久了就 OOM。
{
  const r = fc.check(
    fc.property(
      fc.array(fc.integer({ min: 0, max: 400 }), { maxLength: 400 }),
      (ids) => {
        const ob = createOutbox({ persist: noopPersist });
        for (const n of ids) ob.add({ id: `m${n}`, type: 'question', text: 'x' });
        return ob.entries.length <= OUTBOX_LIMITS.maxEntries;
      }
    ),
    { numRuns: 50 }
  );
  ok('随便塞多少条，条数不超上限', r.failed === false);
}

// ── 不变式 2：超长文本永远进不来 ────────────────────────────────────
// 违反它 = 一条 10MB 的消息能把内存和磁盘同时撑开。
{
  const r = fc.check(
    fc.property(fc.integer({ min: 0, max: 200000 }), (len) => {
      const ob = createOutbox({ persist: noopPersist });
      const res = ob.add({ id: `big${len}`, type: 'question', text: 'x'.repeat(len) });
      // 要么收下（在限内），要么明确拒绝并**说得出理由**——
      // 不许收了但记错，也不许静默丢掉。（reason 是中文描述，别写死英文码。）
      if (res.ok) return len <= OUTBOX_LIMITS.maxTextBytes;
      return typeof res.reason === 'string' && res.reason.length > 0;
    }),
    { numRuns: 40 }
  );
  ok('超长文本要么明确拒，要么真在限内', r.failed === false);
}

// ── 不变式 3：ack 只影响那一条，别的不动 ────────────────────────────
// 违反它 = 确认一条消息把别的待确认消息一起删了，那些就永远不再重发。
{
  const r = fc.check(
    fc.property(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 0, max: 39 }), (n, pick) => {
      const ob = createOutbox({ persist: noopPersist });
      const ids = [];
      for (let i = 0; i < n; i += 1) {
        const id = `m${i}`;
        ids.push(id);
        ob.add({ id, type: 'question', text: 'x' });
      }
      const target = ids[pick % n];
      const before = ob.entries.length;
      ob.ack(target);
      const after = ob.entries.length;
      const targetGone = !ob.entries.some((e) => e.id === target);
      // 只有 target 可能消失，其余必须一个不少
      return after === before - 1 && targetGone;
    }),
    { numRuns: 40 }
  );
  ok('ack 一条只删那一条', r.failed === false);
}

// ── 不变式 4：due() 的返回永远满足「到点了」────────────────────────
// 违反它 = 还没到退避时间的消息被提前重发，对端会收到重复。
{
  const r = fc.check(
    fc.property(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 0, max: 1_000_000 }), (n, now) => {
      const ob = createOutbox({ persist: noopPersist });
      for (let i = 0; i < n; i += 1) ob.add({ id: `m${i}`, type: 'question', text: 'x' });
      const due = ob.due(now);
      return due.every((e) => e.nextAt <= now);
    }),
    { numRuns: 40 }
  );
  ok('due() 返回的每一条都真的到点了', r.failed === false);
}

// ── 不变式 5：id 不会重复出现在 entries 里 ──────────────────────────
// 违反它 = 同一条消息被排队两次，对面收到两遍。
{
  const r = fc.check(
    fc.property(fc.array(fc.integer({ min: 0, max: 60 }), { maxLength: 200 }), (nums) => {
      const ob = createOutbox({ persist: noopPersist });
      for (const n of nums) ob.add({ id: `m${n}`, type: 'question', text: 'x' });
      const ids = ob.entries.map((e) => e.id);
      return new Set(ids).size === ids.length;
    }),
    { numRuns: 40 }
  );
  ok('重复 id 反复 add 之后不出现两条', r.failed === false);
}

// ── 不变式 6：stats 的数字和 entries 对得上 ────────────────────────
// 违反它 = 界面上的数字和真实情况不一致（「看起来做了，其实没做」的同类）。
{
  const r = fc.check(
    fc.property(fc.array(fc.integer({ min: 0, max: 80 }), { maxLength: 150 }), (nums) => {
      const ob = createOutbox({ persist: noopPersist });
      for (const n of nums) ob.add({ id: `m${n}`, type: 'question', text: 'x' });
      const s = ob.stats();
      return s.pending === ob.entries.length;
    }),
    { numRuns: 40 }
  );
  ok('stats.pending 和实际条数一致', r.failed === false);
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
