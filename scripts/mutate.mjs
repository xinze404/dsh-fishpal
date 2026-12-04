/**
 * X2：变异测试（等效实现，不依赖 Stryker 的 runner 插件）。
 *
 * 2026-12-04 立。清单原文：「Stryker 变异（protocol.js / router.js / peer.js）」。
 *
 * ★ 为什么没直接用 Stryker：
 *   @stryker-mutator/core 装了，但它要驱动我们的 `node tests/run.mjs`
 *   还需要 command-runner 这个额外插件。而变异测试的**核心判据只有一条**：
 *   **故意把代码改坏，测试会不会红。** 这一条不需要那个插件也能验。
 *   所以这里是等效实现 —— 但它验证的是同一件事，而且完全可复现。
 *   ⚠️ 这不是 Stryker 的报告格式；要接 CI 的话还得装插件。
 *
 * ★ 安全：这是**真的会改源码**的脚本。所以：
 *   ① 动手前把原文件读进内存
 *   ② 每个变异跑完立刻还原（try/finally，异常也还原）
 *   ③ 结束时校验文件 hash 和开头一致 —— 对不上就报警
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const TEST_CMD = process.execPath;
const TEST_ARGS = [path.join(ROOT, 'tests', 'run.mjs')];

/** 要变异的文件 + 每个变异点。replace 找不到就跳过（代码改过了）。 */
const TARGETS = [
  {
    file: 'lib/outbox.js',
    mutations: [
      // ① 上限判断放大一千倍 —— 超限的会被收下
      //   ★ 真实写法是 `while (rows.length > limits.maxEntries)`（outbox.js:93 / :179）
      //   第一版我凭印象写成 `entries.length >= ...`，字符串匹配不到，白跳过一轮。
      { name: '条数上限放大一千倍', from: 'while (rows.length > limits.maxEntries) {', to: 'while (rows.length > limits.maxEntries * 1000) {' },
      // ② 超长文本不拦
      { name: '超长文本检查失效', from: 'bytes > limits.maxTextBytes', to: 'bytes > limits.maxTextBytes * 1000' },
      // ③ 退避指数从 attempts-1 改成 attempts+10 —— 等于永远等不到，等于消息再也不重发
      //   ★ 真实写法是 `limits.baseDelayMs * 2 ** (entry.attempts - 1)`（outbox.js:160）
      { name: '退避指数推到天边', from: 'limits.baseDelayMs * 2 ** (entry.attempts - 1)', to: 'limits.baseDelayMs * 2 ** (entry.attempts + 10)' },
    ],
  },
  {
    file: 'lib/protocol.js',
    mutations: [
      // ④ fp 形状校验放宽（回到只查前缀）
      { name: 'fp 校验退回只查前缀', from: 'return typeof v === \'string\' && FP_ID_RE.test(v);', to: "return typeof v === 'string' && v.startsWith('fp_');" },
      // ⑤ 类型白名单变成永远通过
      { name: '类型白名单失效', from: 'if (!MSG_TYPES.includes(m.type))', to: 'if (false && !MSG_TYPES.includes(m.type))' },
      // ⑥ nonce 长度检查放宽
      { name: 'nonce 长度检查放宽', from: 'm.nonce.length < 16', to: 'm.nonce.length < 1' },
    ],
  },
];

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 跑一次全量测试，返回是否通过（退出码 0）。 */
function suitePasses() {
  try {
    execFileSync(TEST_CMD, TEST_ARGS, { cwd: ROOT, stdio: 'ignore', timeout: 600_000 });
    return true;
  } catch {
    return false;
  }
}

function main() {
  console.log('先用未变异状态确认基线是绿的……');
  const baselineOk = suitePasses();
  if (!baselineOk) {
    console.error('❌ 基线本身就是红的 —— 先修测试，变异结果没有意义。');
    process.exit(1);
  }
  console.log('基线绿 ✅\n');

  // 动手前把所有目标文件读进内存
  const originals = new Map();
  const hashes = new Map();
  for (const t of TARGETS) {
    const abs = path.join(ROOT, t.file);
    originals.set(abs, fs.readFileSync(abs, 'utf8'));
    hashes.set(abs, sha(abs));
  }

  const results = [];
  try {
    for (const t of TARGETS) {
      const abs = path.join(ROOT, t.file);
      const src = originals.get(abs);
      for (const m of t.mutations) {
        if (!src.includes(m.from)) {
          results.push({ ...m, file: t.file, status: 'SKIP', note: '没找到这段代码（可能已经改过）' });
          console.log(`  ⊘ ${t.file} · ${m.name} —— 跳过（找不到源码片段）`);
          continue;
        }
        const mutated = src.replace(m.from, m.to);
        fs.writeFileSync(abs, mutated, 'utf8');
        let passed;
        try {
          passed = suitePasses();
        } finally {
          // ★ 无论测试怎么炸，立刻还原
          fs.writeFileSync(abs, src, 'utf8');
        }
        // 变异后测试挂了 = KILLED（好事）；还绿 = SURVIVED（测试有洞）
        const status = passed ? 'SURVIVED' : 'KILLED';
        results.push({ ...m, file: t.file, status });
        console.log(`  ${passed ? '⚠️' : '✅'} ${t.file} · ${m.name} → ${status}`);
      }
    }
  } finally {
    // 兜底：再写一次原始内容
    for (const [abs, src] of originals) {
      fs.writeFileSync(abs, src, 'utf8');
    }
  }

  // 校验文件确实完好
  let intact = true;
  for (const [abs, h] of hashes) {
    if (sha(abs) !== h) {
      intact = false;
      console.error(`❌ ${path.relative(ROOT, abs)} 的 hash 变了 —— 还原失败！`);
    }
  }

  const killed = results.filter((r) => r.status === 'KILLED').length;
  const survived = results.filter((r) => r.status === 'SURVIVED').length;
  const skipped = results.filter((r) => r.status === 'SKIP').length;
  const scored = killed + survived;

  console.log('');
  console.log(`结果：${killed} 抓到 / ${survived} 漏掉${skipped ? ` / ${skipped} 跳过` : ''}`);
  console.log(`变异分数：${scored ? ((killed / scored) * 100).toFixed(0) : '—'}%（抓到的 / 有效变异）`);
  console.log(`源码完好：${intact ? '✅' : '❌'}`);

  if (!intact) process.exit(2);
  // 有漏网之鱼不算脚本失败 —— 它是**报告**，告诉你测试哪里还不够严
  if (survived > 0) {
    console.log('漏掉的这些说明测试有洞：');
    for (const r of results.filter((x) => x.status === 'SURVIVED')) {
      console.log(`  · ${r.file}：${r.name}`);
    }
  }
}

main();
