// presence：在线状态判据（第①层：对面 DSH 在不在）
// 2026-11-30 晚用户提的判据坑：「万一对方收到了没回，显示却是不在线」——
// 这套测试就是钉住「不回 ≠ 不在线」。
import assert from 'node:assert/strict';
import {
  STATE,
  STALE_MS,
  PROBE,
  presenceTopic,
  fpFromTopic,
  buildPacket,
  parsePacket,
  createPresence,
} from './lib/presence.js';

let pass = 0;
const ok = (name, cond) => {
  assert.ok(cond, name);
  pass++;
  console.log('  ✓ ' + name);
};

// ── topic ────────────────────────────────────────────────────────────────
const fp = 'fp_00000000000000000000000000000000';
const topic = presenceTopic(fp);
ok('topic 形状对', topic === 'fishpal/presence/' + fp);
ok('topic 能反解回 fp', fpFromTopic(topic) === fp);
ok('别的 topic 反解成 null', fpFromTopic('fishpal/peer/abc') === null);
ok('presence topic 非法字符被剥掉', presenceTopic('a/b c') === 'fishpal/presence/abc');

// ── 报文 ─────────────────────────────────────────────────────────────────
const raw = buildPacket(fp, true, 1000);
const parsed = parsePacket(raw);
ok('报文往返：fp', parsed.fp === fp);
ok('报文往返：online', parsed.online === true);
ok('报文往返：ts', parsed.ts === 1000);

ok('不是 JSON → null（不能当离线）', parsePacket('hello') === null);
ok('缺 fp → null', parsePacket('{"online":true}') === null);
ok('online 不是布尔 → null', parsePacket('{"fp":"x","online":"yes"}') === null);
ok('null 输入 → null', parsePacket(null) === null);

// ── 四态 ─────────────────────────────────────────────────────────────────
const T0 = 1_000_000;
let pres = createPresence({ now: () => T0 });

ok('从没收到过 → unknown（不猜成离线）', pres.stateOf('ghost') === STATE.UNKNOWN);

pres.ingest(buildPacket('A', true, T0), T0);
ok('收到 online:true → online', pres.stateOf('A', T0) === STATE.ONLINE);

pres.ingest(buildPacket('B', false, T0), T0);
ok('收到 online:false → offline', pres.stateOf('B', T0) === STATE.OFFLINE);

// 在线过，但很久没更新 → away（可能断了，遗嘱还没来）
ok('在线但超过 STALE → away', pres.stateOf('A', T0 + STALE_MS + 1) === STATE.AWAY);
ok('在线且刚好在 STALE 内 → online', pres.stateOf('A', T0 + STALE_MS) === STATE.ONLINE);

// ── ★ 核心判据：不回话不等于不在线 ──────────────────────────────────────
// 这条是用户自己指出的坑。presence 只认连接层，压根不看 messages / lastAt / 回没回。
pres = createPresence({ now: () => T0 });
pres.ingest(buildPacket('silent', true, T0), T0);
ok(
  '★ 对方一直没回话，但 presence 是在线 → 仍然 online',
  pres.stateOf('silent', T0 + 60_000) === STATE.ONLINE
);
// 没有 ingest 过任何「消息」类东西，也不影响判定 —— 状态只由 presence 决定
ok('★ 没收到过任何消息，不影响在线判定', pres.stateOf('silent', T0 + 5 * 60_000) === STATE.ONLINE);

// ── 旧报文不能盖新报文（retain 重放会先给你一条很旧的）──────────────────
pres = createPresence({ now: () => T0 });
pres.note('C', false, T0 + 5000); // 新：离线
pres.ingest(buildPacket('C', true, T0), T0 + 1); // 旧：在线（重放）
ok('旧报文不覆盖新报文', pres.stateOf('C', T0 + 5000) === STATE.OFFLINE);

// ── 非 presence 报文不会污染状态 ─────────────────────────────────────────
pres = createPresence({ now: () => T0 });
ok('普通消息 ingest 返回 null', pres.ingest('{"type":"chat","text":"hi"}', T0) === null);
ok('普通消息不会把状态变成 offline', pres.stateOf('D', T0) === STATE.UNKNOWN);

// ── snapshot / clear ─────────────────────────────────────────────────────
pres = createPresence({ now: () => T0 });
pres.ingest(buildPacket('E', true, T0), T0);
ok('snapshot 里有 E', pres.snapshot().E && pres.snapshot().E.online === true);
pres.clear();
ok('clear 之后回到 unknown', pres.stateOf('E', T0) === STATE.UNKNOWN);

// ── freshOf ──────────────────────────────────────────────────────────────
pres = createPresence({ now: () => T0 });
ok('没记录时 freshOf 是 false', pres.freshOf('F', T0) === false);
pres.ingest(buildPacket('F', true, T0), T0);
ok('刚收到时 freshOf 是 true', pres.freshOf('F', T0 + 1000) === true);
ok('超过 FRESH 后 freshOf 是 false', pres.freshOf('F', T0 + 5 * 60_000) === false);

// ── 惰性探测（用户 2026-11-30 晚的方案）────────────────────────────────────
pres = createPresence({ now: () => T0 });
// ★ 2026-12-04 改了这条断言（用户报的 bug：「在线，所有人都是灰的，不管他在不在」）。
//   原来这里断言「从没收到过 → 不该探」，理由是「省着点」。
//   但那是**死锁**：从没收到过 → 不探 → 永远收不到 → 永远 unknown（空心灰圈）。
//   对方在线、只是没主动播报过（老版本、或刚上线），这边就永远灰着。
//   现在：从没收到过也探一次，靠 MAX_PER_DAY 兜底防刷屏。
ok('从没收到过 → 探一次（不探就是死锁）', pres.due('ghost', T0).due === true);
ok('从没收到过 → reason 说得清', pres.due('ghost', T0).reason === 'never-seen');

pres.ingest(buildPacket('P', true, T0), T0);
ok('刚收到状态 → 不该探（省着点）', pres.due('P', T0 + 1000).due === false);
ok('超过 AFTER_MS → 该探', pres.due('P', T0 + PROBE.AFTER_MS + 1).due === true);

pres.markProbe('P', 'n1', T0 + PROBE.AFTER_MS + 1);
ok('正在探的时候不叠着探', pres.due('P', T0 + PROBE.AFTER_MS + 2000).due === false);

// ★ 最关键的一条：从没回过 pong（可能旧版本不认 ping）—— 超时也**不许**判离线
pres = createPresence({ now: () => T0 });
pres.ingest(buildPacket('old', true, T0), T0);
ok('旧的对方：没回过 pong', pres.probeCapable('old') === false);
pres.markProbe('old', 'n1', T0);
const settledOld = pres.tick(T0 + PROBE.TIMEOUT_MS + 1);
ok('旧版本探测超时 → 不能判离线', pres.stateOf('old', T0 + PROBE.TIMEOUT_MS + 1) !== STATE.OFFLINE);
ok('旧版本探测超时 → 结论是「不确定」(away)', settledOld[0]?.verdict === STATE.AWAY);

// ★ 认 ping 的对方：回过一次 pong 之后，超时才能判离线
pres = createPresence({ now: () => T0 });
pres.ingest(buildPacket('new', true, T0), T0);
pres.markPong('new', T0 + 1000);
ok('回过 pong → 认得它认 ping', pres.probeCapable('new') === true);
pres.markProbe('new', 'n2', T0 + 2000);
pres.tick(T0 + 2000 + PROBE.TIMEOUT_MS + 1);
ok('★ 认 ping 的对方超时没回 → 判离线', pres.stateOf('new', T0 + 2000 + PROBE.TIMEOUT_MS + 1) === STATE.OFFLINE);
ok('判离线后不再探', pres.due('new', T0 + 9000).due === false);

// markPong 本身也算一次「确认在线」
pres = createPresence({ now: () => T0 });
pres.markPong('X', T0);
ok('markPong 直接把状态刷成在线', pres.stateOf('X', T0) === STATE.ONLINE);

// 日上限：一天探满 MAX_PER_DAY 次之后就不探了
pres = createPresence({ now: () => T0 });
pres.ingest(buildPacket('cap', true, T0), T0);
for (let i = 0; i < PROBE.MAX_PER_DAY; i++) {
  pres.markProbe('cap', 'n' + i, T0 + PROBE.AFTER_MS + 1);
  pres.tick(T0 + PROBE.AFTER_MS + 1 + PROBE.TIMEOUT_MS + 1);
}
ok(
  '探满一天上限后不再探',
  pres.due('cap', T0 + PROBE.AFTER_MS + 10 * 60_000) .due === false
);

console.log(`\n结果：${pass} 通过，0 失败`);