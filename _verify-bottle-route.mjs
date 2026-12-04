// 回归：漂流瓶/回信必须投进「正在用的那个会话」，别的类型不许串窗口。
// 2026-11-30 用户：「瓶子发回的消息，也是发回到正在用的那个地方吧。」
// 以前 pickAgent 只认房间会话（roomState.sessionId），房间不在就返回 null →
// 攒着等补投 / 另开一间房；而 lastAgent（最近活跃的会话）只写不读，成了死变量。
import fs from 'node:fs';
import assert from 'node:assert/strict';

const SRC = fs.readFileSync(new URL('./lib/index.js', import.meta.url), 'utf8');
let pass = 0;
const ok = (name, cond) => {
  assert.ok(cond, name);
  pass++;
  console.log('  ✓ ' + name);
};

// ── 1. pickAgent 有 preferActive，且位置在 allowFallback 之前 ──────────────
const pStart = SRC.indexOf('function pickAgent(');
const pEnd = SRC.indexOf('\n  }', pStart);
assert.ok(pStart > 0 && pEnd > pStart, '找不到 pickAgent');
const pick = SRC.slice(pStart, pEnd);

ok('pickAgent 接受 preferActive', /preferActive\s*=\s*false/.test(pick));
ok(
  'preferActive 分支排在 allowFallback 之前（房间不在时才轮到它）',
  pick.indexOf('preferActive && lastAgent') > 0 &&
    pick.indexOf('preferActive && lastAgent') < pick.indexOf('if (!allowFallback)')
);

// ── 2. deliver() 只对 bottle / bottle_reply 开这个口子 ───────────────────
// ★ 2026-12-04：函数从 inject 改名成 deliver（跟 136 行 Cordis 的
//   `export const inject` 撞名，读代码容易看串）。断言跟着改。
const iStart = SRC.indexOf('function deliver(m, suspicious)');
const iEnd = SRC.indexOf('return true;', iStart);
assert.ok(iStart > 0 && iEnd > iStart, '找不到 deliver');
const inj = SRC.slice(iStart, iEnd);

ok('inject 里定义了 isBottle', /const isBottle\s*=/.test(inj));
ok(
  'isBottle 只认 bottle / bottle_reply',
  /isBottle\s*=\s*m\.type === 'bottle' \|\| m\.type === 'bottle_reply'/.test(inj)
);
ok('pickAgent 调用传了 preferActive: isBottle', /preferActive:\s*isBottle/.test(inj));
ok(
  '没有对所有类型无条件开 preferActive',
  !/pickAgent\(\{\s*allowFallback:[^}]*preferActive:\s*true/.test(inj)
);

// ── 3. 逻辑等价：把 pickAgent 的分支抄成纯函数跑一遍四种输入 ─────────────
function pickPure({ hasRoom, hasLast, preferActive, allowFallback }) {
  if (hasRoom) return 'ROOM';
  if (preferActive && hasLast) return 'LAST';
  if (!allowFallback) return null;
  return hasLast ? 'LAST' : 'TAIL';
}

ok('房间在 → 进房间（瓶子也是）', pickPure({ hasRoom: true, hasLast: true, preferActive: true }) === 'ROOM');
ok('房间不在 + 瓶子 → 落到正在用的会话', pickPure({ hasRoom: false, hasLast: true, preferActive: true }) === 'LAST');
ok('房间不在 + 普通消息 → 不串窗口（null）', pickPure({ hasRoom: false, hasLast: true, preferActive: false, allowFallback: false }) === null);
ok('没有房间能力的老宿主 → 仍可回退', pickPure({ hasRoom: false, hasLast: true, preferActive: false, allowFallback: true }) === 'LAST');

console.log(`\n结果：${pass} 通过，0 失败`);
