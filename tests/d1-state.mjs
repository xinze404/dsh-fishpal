/**
 * D1/D2：传输层状态机。
 *
 * 2026-12-04 立。清单：
 *   D1 定义 idle / connecting / online / reconnecting / stopped，收发前置判状态
 *   D2 非法操作直接丢弃 + 打日志
 *
 * ★ 只测纯函数 `nextState` —— transport 一造出来就去连网，测试里没法在里面验状态。
 *   但「状态怎么算」这件事全在 nextState 里，闭包那份只是把四个布尔递进去，
 *   所以测它等于测全部转移规则。
 *   D2 的「重复 start / stop 不做第二次」在闭包里，这里测不到 —— 那部分靠代码里的
 *   早返回 + 注释说明，不拿假断言冒充验证。
 */

import { strict as assert } from 'node:assert';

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

const { nextState, STATE, STATE_TEXT } = await import('../lib/transport.js');

// ── 1. 五个状态各自可达 ────────────────────────────────────────────────
{
  ok('没 start → idle', nextState({ stopped: false, started: false, connected: false, everConnected: false }) === STATE.IDLE);
  ok('start 了没连上 → connecting', nextState({ stopped: false, started: true, connected: false, everConnected: false }) === STATE.CONNECTING);
  ok('连上了 → online', nextState({ stopped: false, started: true, connected: true, everConnected: true }) === STATE.ONLINE);
  ok('连过又断 → reconnecting', nextState({ stopped: false, started: true, connected: false, everConnected: true }) === STATE.RECONNECTING);
  ok('stop 了 → stopped', nextState({ stopped: true, started: true, connected: false, everConnected: true }) === STATE.STOPPED);
}

// ── 2. 优先级：stopped 压过一切 ───────────────────────────────────────
{
  // 停了之后 client 可能还挂着旧的 connected —— 必须报 stopped，不能报 online
  ok('停着但 client 还说连着 → 仍是 stopped（不误报在线）', nextState({ stopped: true, started: true, connected: true, everConnected: true }) === STATE.STOPPED);
  ok('停着且没 start 过 → stopped', nextState({ stopped: true, started: false, connected: false, everConnected: false }) === STATE.STOPPED);
}

// ── 3. 没 start 压过 connected ────────────────────────────────────────
{
  // 理论上不该出现，但真出现时「没启动」比「在线」更接近真相
  ok('没 start 但 connected 为真 → idle（不信那个 true）', nextState({ stopped: false, started: false, connected: true, everConnected: true }) === STATE.IDLE);
}

// ── 4. everConnected 只影响「连不上时」那一档 ─────────────────────────
{
  const base = { stopped: false, started: true, connected: false };
  ok('everConnected=false → connecting', nextState({ ...base, everConnected: false }) === STATE.CONNECTING);
  ok('everConnected=true → reconnecting', nextState({ ...base, everConnected: true }) === STATE.RECONNECTING);
}

// ── 5. STATE_TEXT 五种状态都有说法，且没多余 ──────────────────────────
{
  const keys = Object.values(STATE);
  ok('STATE 正好 5 种', keys.length === 5);
  const missing = keys.filter((k) => !STATE_TEXT[k]);
  ok('每种状态都有中文说法', missing.length === 0);
  ok('说法里没有「undefined」漏出来', Object.values(STATE_TEXT).every((v) => typeof v === 'string' && v && v !== 'undefined'));
}

// ── 6. 不会吐出不认识的值 ─────────────────────────────────────────────
{
  const all = Object.values(STATE);
  const combos = [];
  for (const stopped of [false, true])
    for (const started of [false, true])
      for (const connected of [false, true])
        for (const everConnected of [false, true])
          combos.push({ stopped, started, connected, everConnected });
  ok('16 种布尔组合都有解（无 undefined）', combos.every((c) => all.includes(nextState(c))));
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
