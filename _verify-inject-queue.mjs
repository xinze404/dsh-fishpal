/**
 * 2026-11-29 · 真点火验收：房间会话拿不到时，消息**不许**塞进主人的窗口。
 *
 * 为什么非要点火：`pickAgent()` / `inject()` 全在 apply 的闭包里，读代码看不出
 * 「拿不到房间时会退到哪」。这里造一个假 ctx，让：
 *   · 宿主**有能力**（有 sessionController → hasHost = true）
 *   · 但房间会话**不存在**（agents.get(roomSid) → undefined）
 *   · 同时盘上还躺着一个「主人的窗口」agent（agents.list() 里有它）
 * 然后走真实的工具入口 `fishpal_review release` 触发 inject。
 *
 * 修之前：这条消息会通过 lastAgent / list() 落到主人窗口里（串）。
 * 修之后：入待投队列，主人窗口一次都不该被调用。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ★ 先隔离，再 import —— 静态 import 会被提升，那时 HOME 还没设好
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-queue-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-queue-data-'));
process.env.FISHPAL_HOME = home;
process.env.FISHPAL_DATA_DIR = data;
process.env.FISHPAL_PORT = '17329'; // 跟线上 17321 错开

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? '  → ' + detail : ''}`);
  }
}

const guard = await import('./lib/guard.js');
const mod = await import('./lib/index.js');

/* ── 造一条隔离消息（release 时会走 inject）────────────────────────── */
const msg = {
  id: 'msg_queue_test_0001',
  from: 'fp_' + 'a'.repeat(32),
  to: 'me',
  type: 'chat',
  text: '这条应该进队列，不该进主人窗口',
  ts: Date.now(),
  seq: 1,
  origin: '工作窗',
};
guard.quarantineMessage(msg);

/* ── mock ctx：有能力，但房间会话不存在 ────────────────────────────── */
const calls = [];
const disposers = []; // apply 里 ctx.effect 交回来的清理函数（MQTT、心跳、设置服务）
const masterAgent = {
  name: 'master',
  followup: () => calls.push('master.followup'),
  inject: () => calls.push('master.inject'),
  steer: () => calls.push('master.steer'),
};

const tools = new Map();
const ctx = {
  on() {},
  logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  tools: { register: (t) => tools.set(t.name, t) },
  // ★ hasHost 只认会话控制器 —— 给它一个，模拟「宿主有能力」
  sessionController: {},
  agents: {
    on() {},
    // 房间会话：拿不到（模拟被归档 / 还没建起来）
    get: () => undefined,
    // 主人此刻开着的窗口：就在 list 里。修之前 pickAgent 会选它。
    list: () => [masterAgent],
  },
  config: {},
  inject() {},
  effect(fn) {
    const d = fn();
    // ★ 必须收起来最后调 —— 里面是 MQTT 断开、心跳定时器、设置服务关闭。
    //   不收的话进程永远不退出（2026-11-29 实测：挂到 180s 超时）。
    if (typeof d === 'function') disposers.push(d);
    return d;
  },
};

console.log('=== 真点火：房间拿不到时不该串进主人窗口 ===\n');

let applyErr = null;
try {
  await mod.apply(ctx, {});
} catch (e) {
  applyErr = e;
}
ok('apply() 不抛错', !applyErr, applyErr ? String(applyErr?.stack ?? applyErr) : '');

const review = tools.get('fishpal_review');
ok('fishpal_review 注册出来了', Boolean(review), '实际工具：' + [...tools.keys()].join(','));

let releaseOut = null;
if (review) {
  try {
    releaseOut = await review.execute({ action: 'release', id: msg.id }, {});
  } catch (e) {
    releaseOut = { ok: false, text: '抛错：' + String(e?.message ?? e) };
  }
}

// ★ 核心断言：主人窗口一次都不该被碰
ok(
  '主人窗口没收到任何投递（没串）',
  calls.length === 0,
  '实际被调用：' + (calls.join(',') || '（无）')
);

// 消息不该被当成"已投递成功"
const outText = String(releaseOut?.text ?? '');
ok(
  'release 明确说没投成 / 攒起来了',
  releaseOut?.ok === false || /攒|待投|队列|没就绪/.test(outText),
  '返回：' + outText.slice(0, 160)
);

// 房间就绪后应该能补投 —— 这里直接验队列没丢：消息仍在隔离区里、状态没被改成已释放。
// ★ 不传 state：那个常量名是 guard.QSTATE 里的，写死字符串容易猜错（这次就猜错过一次）。
const still = guard.listQuarantine({}).filter((r) => r.id === msg.id);
ok(
  '消息还在隔离区待处理（没被标成已读）',
  still.length === 1 && still[0]?.state !== 'released',
  '匹配条数：' + still.length + '，state：' + (still[0]?.state ?? '—')
);

// ★ 先把 apply 拉起来的连接 / 定时器 / HTTP 服务全关掉，否则进程不退（实测会挂到超时）
for (const d of disposers) {
  try {
    d();
  } catch {
    /* 清理失败不该盖住测试结论 */
  }
}

console.log('\n────────────────────────────');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail) {
  console.log('\n失败明细：');
  for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail}`);
  process.exitCode = 1;
}

try {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结论 */
}
