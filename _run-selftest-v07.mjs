/**
 * 0.7.0 自测的隔离启动器。
 *
 * ★ 必须先设 FISHPAL_HOME，再动态 import `_selftest-v07.mjs`。
 *   静态 import 会被 ESM 提升到模块体之前执行，`guard.js` / `identity.js`
 *   会在 HOME 还没设的时候就把路径算成真实的 ~/.fishpal —— 那就是往真数据里写。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'fishpal-v07-'));
process.env.FISHPAL_HOME = dir;
// ★ 2026-11-29：必须**删掉**这两个，不是覆盖 ——
//   只设 FISHPAL_HOME 时，mailbox / room / 日志这些走 dataDir() 的东西
//   仍然会继承用户级的 `FISHPAL_DATA_DIR=D:\fishpal-data`，跟同一轮里别的套件
//   共用一个真实数据目录，互相踩。症状就是「单独跑全绿、一起跑偶尔红一条」。
//   塞空目录也不行：每个套件自己会 mkdtemp，替它决定路径反而破坏它的假设。
delete process.env.FISHPAL_DATA_DIR;
delete process.env.FISHPAL_ROOM;
console.log(`隔离目录：${dir}`);

try {
  await import('./_selftest-v07.mjs');
} finally {
  const failed = process.exitCode && process.exitCode !== 0;
  if (failed) {
    console.log(`\n（保留隔离目录方便查：${dir}）`);
  } else {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不该盖住测试结果 */
    }
  }
}
