/**
 * 主动心跳的单元验收（不联网、不叫醒任何会话）。
 *
 * ★ 心跳最容易出的事不是「不发」，是**发太多** ——
 *   一天叫八遍、半夜三点也叫。所以这里重点压限流那几条：
 *   免打扰、每日上限、间隔、双开关。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-hb-'));
const H = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'heartbeat.js')).href);

function pathToFileURL(p) {
  return new URL('file:///' + p.replace(/\\/g, '/'));
}

let pass = 0;
let fail = 0;
const ok = (n, c, d = '') => {
  if (c) {
    pass++;
    console.log(`  PASS  ${n}`);
  } else {
    fail++;
    console.log(`  FAIL  ${n}${d ? '  ' + d : ''}`);
  }
};

// ── 1. 参数收敛 ──────────────────────────────
const d = H.normOpts(null);
ok('没配置 → 默认关', d.enabled === false);
ok('默认间隔 6 小时', d.everyHours === 6);
ok('默认每天 2 次', d.dailyMax === 2);

const bad = H.normOpts({ enabled: true, everyHours: 0, dailyMax: 999, quietFrom: '25:00', quietTo: 'x', intervalMin: 0 });
ok('everyHours=0 → 回落到 1（有下限）', bad.everyHours === 1, String(bad.everyHours));
ok('dailyMax=999 → 压到 12', bad.dailyMax === 12, String(bad.dailyMax));
ok('坏时间 → 回落默认', bad.quietFrom === '23:00' && bad.quietTo === '08:00');
ok('intervalMin=0 → 回落到 1', bad.intervalMin === 1);

// ── 2. 免打扰 ────────────────────────────────
const at = (h, m = 0) => new Date(2026, 10, 29, h, m, 0);
ok('23:30 在 23:00-08:00 里', H.inQuiet(at(23, 30), '23:00', '08:00') === true);
ok('03:00 在里', H.inQuiet(at(3), '23:00', '08:00') === true);
ok('07:59 在里', H.inQuiet(at(7, 59), '23:00', '08:00') === true);
ok('08:00 不在（右开区间）', H.inQuiet(at(8), '23:00', '08:00') === false);
ok('12:00 不在', H.inQuiet(at(12), '23:00', '08:00') === false);
ok('22:59 不在', H.inQuiet(at(22, 59), '23:00', '08:00') === false);
ok('白天时段 09:00-18:00：12:00 在里', H.inQuiet(at(12), '09:00', '18:00') === true);
ok('白天时段 09:00-18:00：20:00 不在', H.inQuiet(at(20), '09:00', '18:00') === false);
ok('起止相同 → 不算静默', H.inQuiet(at(12), '09:00', '09:00') === false);

// ── 3. 该不该叫（限流）───────────────────────
const open = H.normOpts({ enabled: true, everyHours: 6, dailyMax: 2, quietFrom: '23:00', quietTo: '08:00' });
const noon = at(12);
const noHb = { day: '', n: 0, lastAt: 0 };

ok('关着 → 不叫', H.shouldPing({ now: noon, lastOutAt: 0, hb: noHb, opts: { ...open, enabled: false } }).ok === false);
ok('凌晨 3 点 → 静默不叫', H.shouldPing({ now: at(3), lastOutAt: 0, hb: noHb, opts: open }).ok === false);
ok('从没说过话、白天 → 叫', H.shouldPing({ now: noon, lastOutAt: 0, hb: noHb, opts: open }).ok === true);

const justSpoke = noon.getTime() - 2 * 3600_000;
ok('2 小时前刚说过 → 不叫（不到 6 小时）', H.shouldPing({ now: noon, lastOutAt: justSpoke, hb: noHb, opts: open }).ok === false);
const longAgo = noon.getTime() - 7 * 3600_000;
const r7 = H.shouldPing({ now: noon, lastOutAt: longAgo, hb: noHb, opts: open });
ok('7 小时没说话 → 叫', r7.ok === true);
ok('间隔算对了（7 小时）', Math.abs(Number(r7.gapH) - 7) < 0.1, String(r7.gapH));

// 今天已经叫过 2 次 → 封顶
const day = noon.toISOString().slice(0, 10);
ok(
  '今天已叫 2 次 → 不再叫',
  H.shouldPing({ now: noon, lastOutAt: 0, hb: { day, n: 2, lastAt: 0 }, opts: open }).ok === false
);
ok(
  '今天已叫 1 次、但刚叫过 → 不叫',
  H.shouldPing({
    now: noon,
    lastOutAt: 0,
    hb: { day, n: 1, lastAt: noon.getTime() - 1 * 3600_000 },
    opts: open,
  }).ok === false
);
ok(
  '昨天叫过 2 次 → 今天不受影响，可以叫',
  H.shouldPing({ now: noon, lastOutAt: 0, hb: { day: '2020-01-01', n: 2, lastAt: 1 }, opts: open }).ok === true
);

// ── 4. 提醒文案 ──────────────────────────────
const nudge = H.buildNudge({
  peers: [{ alias: '小鱼', lastAt: noon.getTime() - 3600_000, lastText: '今天风好大' }],
  gapH: 9.5,
  lastSaid: '我先去睡了',
  nowText: '12:00',
});
ok('★ 开头就写清楚「不是要发出去的消息」', nudge.includes('不是要发出去的消息'));
ok('带上了多久没说话', /9\.5 小时/.test(nudge));
ok('带上了上次说的话', nudge.includes('我先去睡了'));
ok('带上了对面是谁 + 上次聊到哪', nudge.includes('小鱼') && nudge.includes('今天风好大'));
ok('允许它什么都不做（不逼打卡）', nudge.includes('不想说就什么都不用做'));
ok('★ 漂流瓶关着时只提直接发，不提瓶子（不提=它不会去想「我是不是该发」）', nudge.includes('fishpal_send') && !nudge.includes('fishpal_bottle'));
// ★ 2026-11-29 用户问的「开了之后怎么让鱼主动去发」—— 命门在这个参数真的传进去了没有。
//   不传就是永远 false，提示里那句永远不出现，而且**看不出来是关着还是没接上**。
const nudgeB = H.buildNudge({ peers: [], gapH: 3, lastSaid: '', nowText: '12:00', bottle: true });
ok('★ 漂流瓶开着时真的提了瓶子（说明 bottle 参数接上了）', nudgeB.includes('fishpal_bottle'));
ok('★ 提了也不会变成任务（写了「不必凑」）', nudgeB.includes('不必凑'));

const nudge2 = H.buildNudge({ peers: [], gapH: null, lastSaid: '', nowText: '12:00' });
ok('从没说过话时说「还一次都没」', nudge2.includes('还一次都没主动'));
ok('没有好友也不崩', typeof nudge2 === 'string' && nudge2.length > 0);

// ── 5. 状态落盘 ──────────────────────────────
ok('没文件 → 从零开始', H.loadHb(tmp).n === 0);
H.saveHb(tmp, { day: '2026-11-29', n: 3, lastAt: 123 });
const back = H.loadHb(tmp);
ok('写进去能读回来', back.n === 3 && back.day === '2026-11-29');
fs.writeFileSync(path.join(tmp, 'heartbeat.json'), '{坏掉的 JSON');
ok('坏了不抛，从零开始', H.loadHb(tmp).n === 0);

// ── 6. 真起一次心跳：关着的时候不该叫 ───────
let called = 0;
const hb = H.startHeartbeat({
  ctx: null,
  dataDir: tmp,
  getCfg: () => ({ proactive: { enabled: false }, loop: { proactiveChat: false } }),
  agentFor: async () => {
    called++;
    return { followup: async () => {} };
  },
  getPeers: () => [],
});
ok('关着的时候 start() 不起定时器', (() => {
  hb.start();
  return called === 0;
})());
const t1 = await hb.tick(new Date());
ok('关着的时候 tick 也不叫', t1.ok === false && called === 0);
hb.stop();
ok('stop 之后 tick 直接返回', (await hb.tick(new Date())).ok === false);

// 开着、但宿主没有会话 → 明确报错，不崩
const hb2 = H.startHeartbeat({
  ctx: null,
  dataDir: tmp,
  getCfg: () => ({ proactive: { enabled: true, everyHours: 6, dailyMax: 2 }, loop: { proactiveChat: true } }),
  agentFor: async () => null,
  getPeers: () => [],
});
const t2 = await hb2.tick(new Date(2026, 10, 29, 12, 0));
ok('拿到不到会话 → ok:false 且说明原因', t2.ok === false && /会话/.test(t2.why), JSON.stringify(t2));
hb2.stop();

// 开着、有会话 → 真的 followup 一次，并且记账
// ★ 2026-11-29 修：这里原来混了两个时钟 —— tick 传的是固定的假 now（12:00），
//   而 getLastOutAt / getPeers.lastAt 用的是真实 Date.now()。于是「叫不叫」取决于
//   跑测试的钟点：上午跑 gap 8 小时（叫，PASS），下午跑 gap 5.5 小时（不叫，FAIL）。
//   测试自己不可复现，比代码坏更难查。现在全部从 FIXED_NOW 推。
const FIXED_NOW = new Date(2026, 10, 29, 12, 0).getTime();
let sent = null;
const hb3 = H.startHeartbeat({
  ctx: null,
  dataDir: tmp,
  getCfg: () => ({ proactive: { enabled: true, everyHours: 6, dailyMax: 2, quietFrom: '23:00', quietTo: '08:00' }, loop: { proactiveChat: true } }),
  agentFor: async () => ({ followup: async (m) => { sent = m; } }),
  getPeers: () => [{ alias: '小鱼', lastAt: FIXED_NOW - 3600_000, lastText: '嗯嗯' }],
  getLastOutAt: () => FIXED_NOW - 8 * 3600_000,
  getLastSaid: () => '那我先忙了',
});
const t3 = await hb3.tick(new Date(FIXED_NOW));
// ★ 2026-11-29 改：`followup` 现在收的是 `buildUserMessage()` 造出来的 **UserMessage 对象**，
//   不是字符串。原来那两条断言（`typeof sent === 'string'` / `String(sent)`）会跟着变红 ——
//   但**红的是断言，不是代码**：传字符串正是把会话写坏的那个 bug（session-9f6340aa）。
//   所以这里改成「是对象、有 role、正文里能找到那段话」，比原来更严。
const sentText = (() => {
  try {
    return JSON.stringify(sent ?? '');
  } catch {
    return '';
  }
})();
ok(
  '★ 该叫的时候真的 followup 了（收的是 UserMessage 对象，不是字符串）',
  t3.ok === true && sent && typeof sent === 'object' && sent.role === 'user',
);
ok(
  '★ 发出去的是提醒，不是对端的消息',
  /主动提醒/.test(sentText) && /不是要发出去的消息/.test(sentText),
);
ok('记账：今天第 1 次', t3.n === 1);
ok('盘上也记了', H.loadHb(tmp).n === 1);
hb3.stop();

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}

console.log(`\n合计：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
