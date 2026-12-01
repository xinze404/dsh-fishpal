/**
 * 2026-11-29 · 验收：answer 这条线什么时候唤醒、什么时候只投。
 *
 * 用户的原话：「别的窗口的话呃，那个问答结束就不用管了。就后面呢就不用知道了。」
 * 落到代码：**answer 分两种** ——
 *   · 在回**本机发出去的**那条 question（reply_to 对得上）→ followup，叫醒（我在等这个）
 *   · 不是（别人的问答收尾、顺手同步过来的）→ inject，只投不唤醒（知道有这回事就行）
 *
 * ★ 这轮验证路线的取舍（2026-11-29 实测记下的）：
 *   本想走 `fishpal_review release` 真点火，但 room 的启动依赖链太长 ——
 *   workspace.create 要回 workspaceId、sessionController 要带 create、
 *   agent 还要过 inspectSession。补了四次缺口，每次露下一个，成本超过收益。
 *   所以分两层：**逻辑**用纯函数验死的；**接线**用源码断言防改坏。
 *   这两层合起来能挡住"改回去"和"分支写错"，挡不住的是"apply 里那行根本没跑到" ——
 *   那一步由全量 399 项和线上实测兜。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 有些模块加载时会摸 env，先给个隔离的家目录，别碰真实数据
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-ans-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-ans-data-'));
process.env.FISHPAL_HOME = home;
process.env.FISHPAL_DATA_DIR = data;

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

const P = await import('./lib/protocol.js');

/* ═══ ① 逻辑层：primitiveFor 的每个分支 ═══════════════════════ */
console.log('=== ① primitiveFor：answer 分两种 ===\n');

ok(
  "answer 且是回我的 → 'followup'",
  P.primitiveFor('answer', { isAnswerToMyQuestion: true }) === 'followup',
  '实际：' + P.primitiveFor('answer', { isAnswerToMyQuestion: true })
);
ok(
  "answer 但不是回我的 → 'inject'（只投不唤醒）",
  P.primitiveFor('answer', { isAnswerToMyQuestion: false }) === 'inject',
  '实际：' + P.primitiveFor('answer', { isAnswerToMyQuestion: false })
);
ok(
  "answer 不传 opts → 'inject'（默认偏安全，不吵人）",
  P.primitiveFor('answer') === 'inject',
  '实际：' + P.primitiveFor('answer')
);
ok(
  "question 照旧 'followup'（有人在问，得醒）",
  P.primitiveFor('question') === 'followup',
  '实际：' + P.primitiveFor('question')
);
ok(
  "chat 照旧 'inject'",
  P.primitiveFor('chat') === 'inject',
  '实际：' + P.primitiveFor('chat')
);
ok(
  "handoff 照旧 'followup'（交接是任务流，不能被静音）",
  P.primitiveFor('handoff') === 'followup',
  '实际：' + P.primitiveFor('handoff')
);
ok(
  "控制报文仍然 null（不进会话）",
  P.primitiveFor('unpair') === null,
  '实际：' + P.primitiveFor('unpair')
);

/* ═══ ② 接线层：改的这行真的接上了 ═══════════════════════════ */
console.log('\n=== ② 接线：inject 里那行确实传了参 ===\n');

const idx = fs.readFileSync(path.join(import.meta.dirname, 'lib', 'index.js'), 'utf8');

ok(
  'inject 里调 primitiveFor 时传了第二参',
  /primitiveFor\(\s*m\.type\s*,\s*\{/.test(idx),
  '没找到 `primitiveFor(m.type, {` —— 可能被改回去了'
);
ok(
  '第二参的名字是 isAnswerToMyQuestion',
  /isAnswerToMyQuestion\s*:/.test(idx),
  '传了 opts 但键名不对，protocol 那边读不到'
);
ok(
  '只对 answer 才去翻 mailbox（别的类型不白读 200 条）',
  /m\.type\s*===\s*'answer'\s*\?\s*isSelfInvitedAnswer\(m\)/.test(idx),
  '没找到条件调用 —— 可能是无条件调，热路径上白读历史'
);

/* ═══ 收尾 ════════════════════════════════════════════════════ */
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
  /* ignore */
}
