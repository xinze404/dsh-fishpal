/**
 * 导入 N 个好友的耗时（2026-11-28 第二轮优化的验收）。
 *
 * 优化前：`applyPack` 里每个好友 readFriend + writeFriend 各一次全量读写。
 * 优化后：循环外 load 一次、循环里改内存、循环后 save 一次。
 *
 * 这个脚本单独放，因为它要造 200 个好友、导出一个包、再导回去 ——
 * 放进 _bench.mjs 会把它搞得太长。
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-import-'));
process.env.FISHPAL_HOME = HOME;
process.env.FISHPAL_PORT = '0';

const friends = await import('./lib/friends.js');
const cp = await import('./lib/config-pack.js');
const guard = await import('./lib/guard.js');

const N = 200;

function ms(fn) {
  const t0 = performance.now();
  const r = fn();
  return { ms: performance.now() - t0, r };
}

// ① 造 N 个好友
let t = ms(() => {
  for (let i = 0; i < N; i++) {
    friends.updateFriend('fp_' + String(i).padStart(32, '0'), {
      alias: '鱼' + i,
      trustLevel: i % 2 ? 'trusted' : 'stranger',
      pinned: i % 3 === 0,
    });
  }
});
console.log(`  造 ${N} 个好友：${t.ms.toFixed(1)} ms`);

// ② 导出成包
const out = path.join(HOME, 'pack.json');
t = ms(() => cp.packConfig({ out }));
const packBytes = fs.existsSync(out) ? fs.statSync(out).size : 0;
console.log(`  导 出 成 包：${t.ms.toFixed(1)} ms（${packBytes} 字节）`);

// ③ 清空好友，模拟「干净机器」
const empty = guard.loadFriends();
empty.peers = {};
guard.saveFriends(empty);
console.log(`  清空后剩 ${friends.listFriends({ includeHidden: true }).length} 个`);

// ④ 导入
t = ms(() => cp.applyPack(out, { mode: 'merge' }));
const r = t.r;
console.log(`  导 入 ${N} 个：${t.ms.toFixed(1)} ms  → ok=${r?.ok} 新增=${r?.added?.length ?? '?'}`);

// ⑤ 校验真的进去了
const after = friends.listFriends({ includeHidden: true });
console.log(`  导入后列表：${after.length} 个`);
const sample = after.find((f) => f.fp === 'fp_' + String(7).padStart(32, '0'));
console.log(`  抽查第 7 个：alias=${sample?.alias} pinned=${sample?.pinned} trust=${sample?.trustLevel}`);

const ok = r?.ok === true && after.length === N && sample?.alias === '鱼7';
console.log('');
console.log(ok ? '✅ 导入正确' : '❌ 导入有问题');

fs.rmSync(HOME, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
