// 真点火：用 mock ctx 调 apply，再看工具注册出来没有。这是最接近"重启"的检查。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 隔离到临时目录，绝不碰真实数据
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-ignite-'));
process.env.FISHPAL_HOME = home;
process.env.FISHPAL_DATA_DIR = home;

const tools = new Map();
const cmds = new Map();
const handlers = [];
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  config: {},
  on(evt, fn) { handlers.push(evt); },
  effect(fn) { try { fn(); } catch (e) { throw e; } },
  tool(def) { tools.set(def.name, def); },
  // 代码里用的是 ctx.tools.register(...)，不是 ctx.tool(...)
  tools: { register(def) { tools.set(def.name, def); return def; } },
  command(def) { cmds.set(def.name, def); },
  service() { return undefined; },
  get() { return undefined; },
  inject() {},
  plugin() { return () => {}; },
  emit() {},
  storage: { get: async () => null, set: async () => {} },
};

let applyOk = false, applyErr = '';
try {
  const { apply } = await import('./lib/index.js');
  await apply(ctx, {});
  applyOk = true;
} catch (e) {
  applyErr = String(e.stack || e.message || e).split('\n').slice(0, 4).join(' / ');
}

console.log('apply 点火：' + (applyOk ? '✅ 没崩' : '❌ 崩了'));
if (!applyOk) console.log('  ' + applyErr);
else {
  console.log('  注册工具 ' + tools.size + ' 个');
  console.log('  注册命令 ' + cmds.size + ' 个');
  console.log('  挂监听 ' + handlers.length + ' 个：' + [...new Set(handlers)].join(', '));
  // 抽查几个关键工具真的有 handler
  const need = ['fishpal_send', 'fishpal_review', 'fishpal_privacy', 'fishpal_diag'];
  const miss = need.filter((n) => !tools.has(n));
  console.log(miss.length ? '  ❌ 缺工具：' + miss.join(', ') : '  ✅ 四个关键工具都在');
  const noExec = [...tools.values()].filter((t) => typeof t.execute !== 'function').map((t) => t.name);
  console.log(noExec.length ? '  ❌ 有工具没有 execute：' + noExec.join(', ') : '  ✅ 所有工具都有 execute');
}

fs.rmSync(home, { recursive: true, force: true });
process.exit(applyOk ? 0 : 1);
