/**
 * 记忆接线真点火：apply() 真跑一次，看适配器有没有真的接上、写不写得进去。
 *
 * ★ 为什么还要一条点火：单元测试验的是 memory-bridge 本身，
 *   验不到「index.js 的 applyInner 有没有真的调用 registerAdapter」。
 *   2026-11-30 的坑正是这个形状 —— 适配器写好了、没人调，界面永远显示「没接」。
 *
 * 验四件事：
 *   ① apply() 不抛，工具照常注册
 *   ② 适配器状态是 ready，接入方是本地记忆桥
 *   ③ 调一次 remember 后，临时 DSH_HOME/memory/notes 里真的多出一条文件
 *   ④ 卸载后 unregister 能退回纯通信（记忆坏了不该拖垮收发）
 *
 * 全程只写临时目录：FISHPAL_HOME / FISHPAL_DATA_DIR / DSH_HOME 三个都指到 tmp。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.join(os.tmpdir(), 'fishpal-mem-wire-' + Date.now());
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = path.join(TMP, 'fishpal');
process.env.FISHPAL_DATA_DIR = path.join(TMP, 'data');
process.env.DSH_HOME = path.join(TMP, 'dsh');
delete process.env.FISHPAL_MEMORY_ADAPTER;
// 数据目录在 tmp 时 apply 默认不接记忆（防开发脚本污染真实记忆库）；
// 这里就是要验接线，显式打开。
process.env.FISHPAL_MEMORY_FORCE = '1';

let pass = 0;
let fail = 0;
const ok = (cond, label, extra) => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
  }
};

const disposers = [];
let toolCount = 0;
let applyErr = null;
try {
  const mod = await import(pathToFileURL(path.join(HERE, 'lib', 'index.js')).href);
  const fake = {
    on() {},
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    tools: {
      register(t) {
        toolCount += 1;
        return t;
      },
    },
    agents: { on() {} },
    config: {},
    effect(fn) {
      try {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
        return dispose;
      } catch {
        return undefined;
      }
    },
    inject() {},
  };
  await mod.apply(fake, {});
} catch (err) {
  applyErr = err;
}

ok(!applyErr, 'apply() 不抛错', applyErr ? String(applyErr?.message ?? applyErr) : undefined);
ok(toolCount === 24, '工具照常注册（24 个）', toolCount);

const A = await import(pathToFileURL(path.join(HERE, 'lib', 'adapter.js')).href);
const st = A.getAdapterStatus();
ok(st.status === 'ready', 'apply 之后适配器状态是 ready（不是「没接」）', st.status);
ok(/记忆桥/.test(String(st.label || '')), '接入方是本地记忆桥', st.label);

// ③ 真写一条（模拟入站那条调用）
const PEER = 'fp_0123456789abcdef0123456789abcdef';
const w = await A.remember({
  peer_fp: PEER,
  kind: 'chat',
  direction: 'in',
  text: '接线点火：这条应该出现在临时记忆库里。',
  timestamp: new Date().toISOString(),
  importance: 0.4,
  tags: ['a2a', `peer_${PEER}`],
});
const notesDir = path.join(process.env.DSH_HOME, 'memory', 'notes');
const files = fs.existsSync(notesDir) ? fs.readdirSync(notesDir).filter((n) => n.endsWith('.md')) : [];
ok(w.ok === true && files.length === 1, '写一条后磁盘上真有一个 notes 文件', { w, files });
if (files.length === 1) {
  const body = fs.readFileSync(path.join(notesDir, files[0]), 'utf8');
  ok(body.includes('接线点火'), '文件里是原话', null);
}

// ④ 卸载：状态回 pure，不发错
for (const d of disposers) {
  try {
    d();
  } catch {
    /* ignore */
  }
}
A.unregisterAdapter();
ok(A.getAdapterStatus().status === 'none', '卸载后回到纯通信（不拖收发）', A.getAdapterStatus().status);

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* ignore */
}
process.exit(fail ? 1 : 0);
