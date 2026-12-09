/**
 * C5：插件本体不能在 import 阶段就崩（2026-12-08）。
 *
 * 背景：0.10.3 的 transport.js 顶部有一句静态 `import mqtt from 'mqtt'`。
 * 宿主解析 CJS/ESM 时打包/解析失败 → 整个插件 failed to import，
 * 鱼在会话里连口都开不了（不是「连不上 broker」，是「整个插件没起来」）。
 *
 * 这一套只验三件可以直接验的事：
 *   ① 源码里没有静态 `import mqtt from`（改成了 loadMqtt 里的动态 import）
 *   ② connect 是 async，取 mqtt 走 loadMqtt()，失败会重试而不是抛出
 *   ③ 真的 import 一次模块成功，且 loadMqtt 是函数
 * ★ 不验「联网能连上」—— 那要 broker，是 e2e 的事。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.resolve(HERE, '..', 'lib');

let pass = 0;
let fail = 0;
const ok = (n) => { pass += 1; console.log('  PASS  ' + n); };
const no = (n, why) => { fail += 1; console.log('  FAIL  ' + n + '  → ' + why); };
const src = fs.readFileSync(path.join(LIB, 'transport.js'), 'utf8');

// ① 静态 import 必须没有（这是原 bug 的形状）
/^\s*import\s+mqtt\s+from\s+['"]mqtt['"]/m.test(src)
  ? no('没有静态 import mqtt from', '顶上还留着静态 import —— 插件本体仍可能整个加载失败')
  : ok('没有静态 import mqtt from');

// ② 动态加载入口存在，且是导出的函数
/export\s+function\s+loadMqtt\s*\(/.test(src)
  ? ok('loadMqtt 是导出的函数')
  : no('loadMqtt 导出', '源码里找不到 export function loadMqtt');

// ③ connect 改成 async（同步 connect 里 await 不了动态 import）
/async\s+function\s+connect\s*\(/.test(src)
  ? ok('connect 是 async')
  : no('connect async', '还是同步 connect —— 内部等不了 import()');

// ④ 取不到 mqtt 时走失败计数 + 重试，而不是把异常抛给宿主
/await\s+loadMqtt\s*\(/.test(src) ? ok('connect 内部 await loadMqtt()') : no('await loadMqtt', '没在 connect 里等它');

// ⑤ 原生 WebSocket 选项（不加会抛 "ws does not work in the browser"）
/forceNativeWebSocket\s*:\s*true/.test(src)
  ? ok('mqtt 选项带 forceNativeWebSocket: true')
  : no('forceNativeWebSocket', '选项里没有它，ESM 版在 Node 里会去要 ws 包');

// ⑥ 真的 import 一次 —— 能加载才算「插件本体不再因一个依赖打不开」
try {
  const mod = await import(pathToFileURL(path.join(LIB, 'transport.js')).href);
  typeof mod.loadMqtt === 'function'
    ? ok('模块能 import，loadMqtt 是函数')
    : no('模块形状', 'import 成功但 loadMqtt 不是函数');
  typeof globalThis.WebSocket === 'function'
    ? ok('Node 有全局 WebSocket（动态 import 走 ESM 分支的前提）')
    : no('全局 WebSocket', '没有全局 WebSocket，Node 版会退回 import("mqtt")');
} catch (e) {
  no('模块能 import', (e && e.message) || String(e));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
