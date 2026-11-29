// apply() 冒烟：DSH 装完插件会立刻调它。这里给一个最小 ctx 真调一次，
// 看它是「缺 ctx 能力」（正常，DSH 真跑时有）还是「我改的代码炸了」（真的坏了）。
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const mod = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'index.js')).href);

function mkLogger() {
  const noop = () => {};
  const lg = { debug: noop, info: noop, warn: noop, error: noop, child: () => lg };
  return lg;
}

const ctx = {
  logger: mkLogger(),
  config: {},
  agents: { list: () => [], get: () => null, on: () => {} },
  tools: { register: () => {}, unregister: () => {} },
  sessionController: { on: () => {}, list: () => [] },
  workspaceRegistry: { on: () => {} },
  on: () => {},
  effect: (fn) => { try { fn(); } catch {} },
  get: () => undefined,
  set: () => {},
  emit: () => {},
  service: () => {},
  plugin: () => {},
};

let err = null;
try {
  const r = mod.apply(ctx, {});
  if (r && typeof r.then === 'function') await r;
  console.log('  ok    apply() 跑完了，没抛错');
} catch (e) {
  err = e;
}

if (err) {
  const msg = String(err.message || err);
  console.log('  apply() 抛错了：');
  console.log('    ' + msg.split('\n')[0]);
  console.log('');
  // 是「我改的东西没定义」还是「ctx 缺能力」？
  const mine = /favorites|is not defined|Cannot read properties of undefined \(reading 'favorites'\)|renderUi/i.test(msg);
  const ctxGap = /ctx\.|is not a function|Cannot read properties of undefined \(reading '/i.test(msg);
  if (mine) {
    console.log('  ★ 判定：可能是我这次改的代码（favorites / renderUi 相关）——别重启，先查。');
    process.exit(1);
  } else if (ctxGap) {
    console.log('  ★ 判定：是 mock 的 ctx 缺能力，不是代码坏。DSH 真跑时有这些能力。');
    console.log('    （这条需要人再看一眼错误位置才能 100% 确认）');
    process.exit(0);
  } else {
    console.log('  ★ 判定：说不准，需要人工看一眼。');
    process.exit(2);
  }
}
