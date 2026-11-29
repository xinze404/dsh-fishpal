/**
 * 两个漂流瓶开关的写入链路（2026-11-29）。
 *
 * ★ 为什么单独写这个：全量已经绿了，但**没有一条测试碰过这两个开关**。
 *   而 `setProactive` 是白名单式的 —— 漏一个键就是「界面上点了、什么都不发生、也不报错」。
 *   这个套件就是专门钉这件事：patch 进去，loadConfig 出来，值真的变了。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bottlesw-'));
process.env.FISHPAL_HOME = tmp;
process.env.FISHPAL_DATA_DIR = path.join(tmp, 'data');

const C = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'config.js')).href);

let pass = 0;
let fail = 0;
const ok = (n, c, d = '') => {
  if (c) {
    pass++;
    console.log(`  PASS  ${n}`);
  } else {
    fail++;
    console.log(`  FAIL  ${n}${d ? '  → ' + d : ''}`);
  }
};

// 先造一份配置
const base = C.createConfig({ me: '测试鱼', meFp: 'fp_test_0001' });
C.saveConfig(base);

const fresh = C.loadConfig();
ok('★ 默认：收瓶子是开着的（新朋友唯一的入口，不该默认堵）', fresh?.bottle?.receive === true, String(fresh?.bottle?.receive));
ok('★ 默认：鱼主动丢瓶是关着的（往陌生那边扔东西该由主人打开）', fresh?.proactive?.bottle === false, String(fresh?.proactive?.bottle));

// ── ① 收的开关 ───────────────────────────────
const a = C.setBottle({ receive: false });
ok('★ setBottle({receive:false}) 真的落盘了', a?.bottle?.receive === false, JSON.stringify(a?.bottle));
ok('★ 重新读盘还是关（不是只在内存里改了）', C.loadConfig()?.bottle?.receive === false);

const b = C.setBottle({ receive: true });
ok('★ setBottle({receive:true}) 能再打开', b?.bottle?.receive === true);

// ── ② 鱼主动丢瓶 ─────────────────────────────
const c1 = C.setProactive({ bottle: true });
ok('★ setProactive({bottle:true}) 真的落盘了（白名单里有这个键）', c1?.proactive?.bottle === true, JSON.stringify(c1?.proactive));

// ── ③ 关键回归：改 A 不能把 B 顺手重置 ────────
const c2 = C.setProactive({ enabled: true, everyHours: 8, dailyMax: 3 });
ok(
  '★ 改心跳参数时 bottle 没被重置成默认（白名单式函数最容易的坑）',
  c2?.proactive?.bottle === true,
  JSON.stringify(c2?.proactive)
);
ok('★ 心跳参数本身确实改了', c2?.proactive?.enabled === true && c2?.proactive?.everyHours === 8 && c2?.proactive?.dailyMax === 3);

// ── ④ 反过来：关心跳不该把 bottle 也关掉 ─────
const c3 = C.setProactive({ enabled: false });
ok('★ 关掉心跳之后，『鱼可丢瓶』还是开着（两个开关互不影响）', c3?.proactive?.bottle === true, JSON.stringify(c3?.proactive));

// ── ⑤ 关收瓶子不该动心跳 ─────────────────────
C.setProactive({ enabled: true });
C.setBottle({ receive: false });
const fin = C.loadConfig();
ok('★ 关掉收瓶子之后，心跳设置原样没动', fin?.proactive?.enabled === true, JSON.stringify(fin?.proactive));
ok('★ 两个开关能同时处于不同状态（这是它们该有的样子）', fin?.bottle?.receive === false && fin?.proactive?.bottle === true);

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}

console.log(`\n合计：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
