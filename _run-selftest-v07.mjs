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
