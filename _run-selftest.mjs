/**
 * 主自测的**隔离启动器**。
 *
 * 为什么需要这个：`_selftest.mjs` 用的是静态 import，ESM 会把 import 提到模块体
 * 前面执行 —— 所以在文件里写 `process.env.FISHPAL_HOME = ...` 根本来不及，
 * `identity.js` 早就把 HOME 算成 `~/.fishpal` 了。结果就是：跑一次测试，
 * 就往**真实**的 config.json / mailbox.jsonl / state.json 里写东西。
 *
 * 这个启动器用动态 import，先设环境变量再加载，才能真正隔离。
 * ★ 以后写任何会碰磁盘的测试，都照这个模式。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'fishpal-selftest-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;

console.log('隔离目录：' + TMP + '\n');

// 只有设好 HOME 之后，才去加载被测模块和测试主体
await import('./_selftest.mjs');
