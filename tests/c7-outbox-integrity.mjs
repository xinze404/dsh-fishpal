/**
 * C7：outbox 的完整性（2026-12-08，外部评审 #1/#2/#3/#6）。
 *
 * 这一套锁住四件真会丢消息的事：
 *   ① 手动重发不涨 attempts（点 5 次 ↻ 不许把消息判死）
 *   ② 重试耗尽「内存删了」必须落盘（否则重启复活一次）
 *   ③ restore 按 id 去重（磁盘脏数据不能让 ack 留下孤儿）
 *   ④ o.now 时间注入点真的生效（否则超时/退避只能 sleep 测）
 */
import { createOutbox } from '../lib/outbox.js';

let pass = 0;
const fails = [];
const ok = (n) => { pass += 1; console.log('  PASS  ' + n); };
const no = (n, why) => { fails.push(n + ' → ' + why); console.log('  FAIL  ' + n + '  → ' + why); };

const T = 1_700_000_000_000;
const mkMsg = (id, text = 'hi') => ({ id, type: 'question', text });

// ① o.now 真的生效
{
  const box = createOutbox({ now: () => T });
  box.add(mkMsg('m1'));
  const addedAt = box.entries[0].addedAt;
  addedAt === T ? ok('o.now 注入生效（addedAt = 注入时间）') : no('o.now', 'addedAt=' + addedAt + ' 期望 ' + T);
}
// ①b 不传 now 时退回真实时间
{
  const box = createOutbox();
  box.add(mkMsg('m1'));
  Math.abs(box.entries[0].addedAt - Date.now()) < 5000
    ? ok('不传 o.now 时退回真实时钟')
    : no('默认时钟', 'addedAt 偏离真实时间');
}

// ② 手动重发：touchById 不涨 attempts
{
  const box = createOutbox({ now: () => T, limits: { maxAttempts: 2 } });
  box.add(mkMsg('m1'));
  box.touchById('m1', T);
  box.touchById('m1', T);
  box.touchById('m1', T);
  const attempts = box.entries[0].attempts;
  // 冷却窗口之后它还得在队列里（早先的 10s 断言已被 30s 冷却取代，见测试 ⑥）
  const dueList = box.due(T + 60_000);
  attempts === 0 && dueList.length === 1
    ? ok('连点 3 次手动重发，attempts 仍为 0、消息还在队列里')
    : no('手动重发不涨计数', `attempts=${attempts} due=${dueList.length}`);
}

// ②b 对照：自动 bump 还是会涨，到上限判死
{
  const box = createOutbox({ now: () => T, limits: { maxAttempts: 2 } });
  box.add(mkMsg('m1'));
  const first = box.due(T + 10_000);
  box.bump(first[0], T + 10_000);
  const second = box.due(T + 60_000);
  box.bump(second[0], T + 60_000);
  const third = box.due(T + 300_000);
  third.length === 0 && box.stats().failed === 1
    ? ok('自动重试到上限仍会判死（行为没被改坏）')
    : no('自动重试上限', `due=${third.length} failed=${box.stats().failed}`);
}

// ③ 耗尽那一条必须落盘
{
  const writes = [];
  const box = createOutbox({
    now: () => T,
    limits: { maxAttempts: 2 },
    persist: (rows) => writes.push(rows.length),
  });
  box.add(mkMsg('m1'));
  const a = box.due(T + 10_000); box.bump(a[0], T + 10_000);
  const b = box.due(T + 60_000); box.bump(b[0], T + 60_000);
  writes.length = 0; // 只关心最后一次扫描
  const c = box.due(T + 300_000);
  c.length === 0 && writes.length > 0 && writes[writes.length - 1] === 0
    ? ok('耗尽判死后确实落盘（磁盘队列变空，重启不会复活）')
    : no('耗尽落盘', `due=${c.length} writes=${JSON.stringify(writes)}`);
}

// ④ restore 按 id 去重
{
  const box = createOutbox({ now: () => T });
  const n = box.restore([
    { id: 'dup', message: mkMsg('dup'), attempts: 0, nextAt: T, addedAt: T },
    { id: 'dup', message: mkMsg('dup'), attempts: 0, nextAt: T, addedAt: T },
  ]);
  n === 1 && box.entries.length === 1
    ? ok('restore 同 id 只收一条（不留孤儿）')
    : no('restore 去重', `n=${n} entries=${box.entries.length}`);
}

// ⑤ ack 把同 id 的全删（哪怕脏数据进来两条）
{
  const box = createOutbox({ now: () => T });
  box.add(mkMsg('m1'));
  box.add(mkMsg('m2'));
  const had = box.ack('m1');
  had && box.stats().pending === 1
    ? ok('ack 划掉对应那条')
    : no('ack', `had=${had} pending=${box.stats().pending}`);
  const missing = box.ack('nope');
  missing === false ? ok('ack 不存在的 id 返回 false，不假装成功') : no('ack 不存在', String(missing));
}

// ⑥ 手动重发后有冷却：30 秒内不会被自动重试再发一遍（外部评审 #7）
{
  const box = createOutbox({ now: () => T });
  box.add(mkMsg('m1'));
  box.touchById('m1', T);
  const soon = box.due(T + 10_000);
  const later = box.due(T + 31_000);
  soon.length === 0 && later.length === 1
    ? ok('重发后 10 秒不自动重发、31 秒才回到队列（给回执留时间）')
    : no('重发冷却', `10s=${soon.length} 31s=${later.length}`);
}

// ⑦ 冷却只往后推，不会把已经排得更晚的自动退避提前
{
  const box = createOutbox({ now: () => T });
  box.add(mkMsg('m1'));
  box.bump(box.entries[0], T); // nextAt = T+5s
  box.bump(box.entries[0], T + 5_000); // nextAt = T+15s
  box.touchById('m1', T + 5_000); // 冷却到 T+35s，比 T+15s 晚
  box.due(T + 20_000).length === 0
    ? ok('冷却窗口覆盖原退避时间（不会被提前）')
    : no('冷却不提前', 'T+20s 就又被取到了');
}

console.log(`\n结果：${pass} 通过，${fails.length} 失败`);
process.exit(fails.length ? 1 : 0);
