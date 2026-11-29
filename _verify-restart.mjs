/**
 * C1：反复「启用 → 禁用」插件，端口必须每轮都释放。
 *
 * 这是替代真机手测的那一条。真机手点是用户的动作（点插件开关），
 * 但插件里真正决定「端口漏不漏」的是 apply()/disposer 这一对。
 * 所以这里把那一对**原样跑 5 轮**：
 *
 *   apply(ctx)  →  等 listen  →  探端口该被占  →  ctx 里所有 disposer 全调  →  探端口该空
 *
 * 每轮都验两件事：
 *   ① 启用后端口真的起来了（不是假成功）
 *   ② 禁用后端口真的空了（不是「我以为关了」）
 *
 * 跑法：node _verify-restart.mjs
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'fishpal-restart-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;
// ★ 用独立端口：线上那份可能正占着 17321，跟它抢就测不出「是不是自己漏的」
const PORT = 17399;
process.env.FISHPAL_PORT = String(PORT);

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra ? '  ← ' + extra : ''));
  }
};

/** 端口现在能不能被绑上？true = 空闲。 */
function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 先确认起点是空的 —— 不然下面「该被占」那一步会假通过
if (!(await portFree(PORT))) {
  console.log('起始状态端口 ' + PORT + ' 就被占着，测不了。换一个 FISHPAL_PORT 再跑。');
  process.exit(1);
}

const mod = await import('./lib/index.js');

/** 造一个和 DSH 行为一致的假 ctx：effect 真执行、disposer 收起来。 */
function makeCtx() {
  const disposers = [];
  const tools = new Map();
  const ctx = {
    on() {},
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    tools: { register: (t) => tools.set(t.name, t) },
    agents: { on() {}, list: () => [] },
    config: {},
    inject() {},
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return d;
    },
  };
  return { ctx, disposers, toolCount: () => tools.size };
}

console.log('=== 5 轮「启用 → 禁用」，每轮都验端口 ===\n');

for (let round = 1; round <= 5; round += 1) {
  const { ctx, disposers, toolCount } = makeCtx();
  let applyErr = null;
  try {
    await mod.apply(ctx, {});
  } catch (e) {
    applyErr = e;
  }
  if (applyErr) {
    ok(false, `第 ${round} 轮：apply 不抛错`, applyErr?.message ?? String(applyErr));
    continue;
  }

  // listen 是异步的，给它一点时间
  await sleep(150);
  const busy = !(await portFree(PORT));
  ok(busy, `第 ${round} 轮：启用后端口 ${PORT} 被占（服务真起来了）`);
  // ★ 这两个数字是**契约**：加一个工具、加一处 ctx.effect，就要同步改这里。
  //   写死数字的意义就在这儿 —— 它逼你承认「我刚刚多注册了一个东西」。
  //   2026-11-28：22→23（多了 fishpal_bottle 起草入口）、3→4（设置服务拆出独立 effect）。
  // ★ 2026-11-29：多了 fishpal_privacy（主动隐私清单），23 → 24。
  ok(toolCount() === 24, `第 ${round} 轮：注册了 24 个工具`, '实际 ' + toolCount());

  // 这就是「禁用插件」那一刻
  let disposeErr = null;
  for (const d of disposers) {
    try {
      d();
    } catch (e) {
      disposeErr = e;
    }
  }
  await sleep(120);

  ok(!disposeErr, `第 ${round} 轮：disposer 不抛错`, disposeErr?.message ?? String(disposeErr));
  // ★ 2026-11-29：多了主动心跳的 effect，disposer 从 4 变 5。
  //   它必须也被登记到 ctx.effect —— 否则插件重载一次就多一个定时器，
  //   一天下来能叫十几遍。
  ok(disposers.length === 5, `第 ${round} 轮：5 个 disposer 都拿到了`, '实际 ' + disposers.length);
  const free = await portFree(PORT);
  ok(free, `第 ${round} 轮：禁用后端口 ${PORT} 立刻释放`);
  console.log('');
}

// ── 最后再来一次：释放之后能重新绑（证明是真释放，不是「假空闲」）──────────
const finalFree = await portFree(PORT);
ok(finalFree, '全部跑完后端口仍可绑定（没有残留 server）');

// ── 顺带验一个失败场景：端口被别人占着时，apply 不该崩 ──────────────────
{
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(PORT, '127.0.0.1', r));
  const { ctx, disposers } = makeCtx();
  let threw = null;
  try {
    await mod.apply(ctx, {});
    await sleep(150);
  } catch (e) {
    threw = e;
  }
  ok(!threw, '端口被占时 apply 不抛（插件照常加载，UI 退回复制命令）', threw?.message);
  for (const d of disposers) {
    try {
      d();
    } catch {
      /* ignore */
    }
  }
  await new Promise((r) => blocker.close(r));
  await sleep(80);
  ok(await portFree(PORT), '外部占用者关掉后端口恢复可用');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
