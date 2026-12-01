/**
 * 回归：收下的瓶子必须走「鱼和鱼」工作区投递，不能再退回 pickAgent 那套猜的逻辑。
 *
 * 背景（2026-12-01，用户）：
 *   「收下那个漂流瓶之后，根本没有丢到那个鱼和鱼工作区的会话里面。
 *     而且就算丢了，也可能不是正在用的。」
 *
 * 根因：doReview 的 release 分支走 inject() → pickAgent()，它只认
 *   ① roomState.sessionId（可能指向已归档的旧会话）
 *   ② lastAgent（只在某会话触发过插件时才更新）
 * 两样都落空就返回 null → 入队攒着 → 等一个可能永远不来的「房间就绪」。
 * 而 room.agentFor 有完整判据（归档 / 让回主人 / 空会话 / 满轮 / 从 ours 捞），
 * 所以改成先走它，拿不到就明确报错，不再攒。
 *
 * ★ 这份测试是「源码形状测试」：injectViaRoom 依赖 DSH 宿主（ctx），
 *   离线跑不了端到端。这里断言的是**调用形状**——防的是以后有人把这条
 *   路径改回 pickAgent。真正的投递由宿主侧验证。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'index.js'), 'utf8');

let pass = 0;
const failures = [];
const ok = (cond, label) => {
  if (cond) {
    pass++;
    console.log('  ✓ ' + label);
  } else {
    failures.push(label);
    console.log('  ✗ ' + label);
  }
};

// ── 1. injectViaRoom 存在，且走 room.agentFor ──────────────────
ok(/async function injectViaRoom/.test(SRC), 'injectViaRoom 是 async 函数');
ok(
  /room\.agentFor\(ctx,\s*\{/.test(SRC),
  'injectViaRoom 内部调用 room.agentFor(ctx, {...})',
);
ok(
  /await got\.agent\.followup\(/.test(SRC),
  'injectViaRoom 用 await agent.followup 真正投递',
);
ok(/allowNew:\s*true/.test(SRC), '允许新建（没有现成房间时就建一个，而不是攒着）');

// ── 2. doReview 必须是 async（否则 await injectViaRoom 是语法错误，
//      而且返回 Promise 会被 localserver 当成结果对象）────────────────
ok(/async function doReview\(/.test(SRC), 'doReview 是 async 函数');

// ── 3. release 分支走 injectViaRoom，而不是直接 inject ───────────
ok(
  /viaRoom = await injectViaRoom\(payload, true\)/.test(SRC),
  'release 分支 await injectViaRoom(payload, true)',
);
// ★ 2026-12-01 用户：「所有投入都投到一个会话里。除了问问题。」
//   question 不进社交会话 —— 它走 inject()，进当前活着的那个会话。
ok(
  /const isQuestion = payload\.type === 'question'/.test(SRC),
  'question 被单独识别出来',
);
ok(
  /if \(!ok && \(viaRoom\.fallback \|\| isQuestion\)\)/.test(SRC),
  '只有宿主没有房间能力时（或 question）才退回老的 inject()',
);

// ── 4. 老的直接 inject 调用不应该再出现在 release 主路径上 ───────
//    （inject() 本身还在，用于 fallback 和入站热路径，这没问题；
//      要防的是「release 又直接调 inject」那种回退）
//    ★ 切到 `guard.setQuarantineState` 之前 —— 那之后就是「标记已读」，
//      报错文案在 release 分支的尾巴上，得把它包进来。
const startRel = SRC.indexOf("if (action === 'release')");
const endRel = SRC.indexOf('guard.setQuarantineState', startRel);
const releaseBlock = startRel >= 0 && endRel > startRel ? SRC.slice(startRel, endRel) : '';
ok(releaseBlock.length > 0, '找得到 release 分支的代码块');
ok(
  !/const ok = inject\(/.test(releaseBlock),
  'release 分支里没有旧的 `const ok = inject(...)` 直调',
);

// ── 5. 失败时明确报错，不再静默攒着 ────────────────────────────
ok(
  /放行了但投不进会话/.test(releaseBlock) && /再 release 一次/.test(releaseBlock),
  '投递失败时明确报错（并说明消息还在待审里，可以重试）',
);

// ── 6. 工作区标题统一用 room.WS_TITLE ─────────────────────────
const ROOM = fs.readFileSync(path.join(__dirname, '..', 'lib', 'room.js'), 'utf8');
ok(
  /export const WS_TITLE = '鱼和鱼（别在这里聊天）'/.test(ROOM),
  'WS_TITLE 是「鱼和鱼（别在这里聊天）」',
);
ok(
  /ensureWorkspace\(ctx,\s*\{\s*dir:\s*roomDir,\s*title:\s*WS_TITLE/.test(ROOM),
  'agentFor 建工作区时固定用 WS_TITLE（不受调用方传的会话标题影响）',
);

// ── 汇总 ───────────────────────────────────────────────────────
// ★ 前缀必须是「结果：」—— tests/run.mjs 用 /结果：(\d+) 通过，(\d+) 失败/ 解析。
console.log('');
if (failures.length) {
  console.log(`结果：${pass} 通过，${failures.length} 失败`);
  for (const f of failures) console.log('  失败：' + f);
  process.exitCode = 1;
} else {
  console.log(`结果：${pass} 通过，0 失败`);
}
