/**
 * 保护模式 + 审阅门禁的端到端自测（L3：假 ctx 跑真 apply，拿到真工具再调）。
 *
 * 这个文件测的不是 guard.js 的纯函数（那部分在 _selftest.mjs 里另有覆盖），
 * 而是「插件装起来之后，整条链路真的能走」：
 *   陌生人进来 → 落隔离区 → 主人 list → release/archive → 会话里到底有没有那条。
 *
 * 跑法：node _selftest-guard.mjs（会写明临时 HOME，不碰真实的 ~/.fishpal）
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// 先隔离 HOME，再 import —— 顺序不能反，否则模块顶层就把真实目录算进去了
const TMP = path.join(os.tmpdir(), 'fishpal-e2e-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;
process.env.FISHPAL_TEST = '1';

// ★ 依赖没装时给一句人话，而不是抛 ERR_MODULE_NOT_FOUND 的堆栈。
//   lib/index.js → transport.js → mqtt，所以这层加载会连带把 mqtt 拉进来。
//   跟 tests/run.mjs 里的那层 guard 是同一个理由：干净解压后直接跑，
//   缺什么要一眼看得出来，别让人对着 node 的模块解析堆栈猜。
let mod;
try {
  console.error('[import] lib/index.js 开始');
  mod = await import('./lib/index.js');
  console.error('[import] lib/index.js 完成');
} catch (err) {
  if (String(err?.code || '') === 'ERR_MODULE_NOT_FOUND' && /mqtt/.test(String(err?.message || ''))) {
    console.error('还差一个依赖没装：mqtt（传输层要用）。\n');
    console.error('先在当前目录装一下，装完再跑测试：\n');
    console.error('  npm install');
    console.error('  node _selftest-guard.mjs\n');
    console.error('（这一步不需要联网注册任何账号，只是从 npm 拉一个开源库。）');
    process.exit(1);
  }
  throw err;
}
console.error('[import] lib/guard.js 开始');
const guard = await import('./lib/guard.js');
console.error('[import] lib/guard.js 完成');

let pass = 0;
let fail = 0;
const ok = (cond, label) => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label);
  }
};

// ── 假 ctx：收集注册的工具，记录所有投进会话的消息 ──────────────────────────
const injected = [];
const fakeAgent = {
  inject: (m) => injected.push(m),
  followup: (m) => injected.push(m),
  steer: (m) => injected.push(m),
};
const tools = new Map();
const disposers = [];
const ctx = {
  on() {},
  agents: { list: () => [fakeAgent] },
  tools: { register: (t) => tools.set(t.name, t) },
  // ★ 真执行 effect 体：不执行的话，包在 effect 里的 transport.start()
  //   / 设置服务 listen 在测试里根本不跑，「装起来能不能转」就成了没测到。
  //   disposer 收起来，收尾统一调掉 —— 相当于「禁用插件」那一刻。
  effect(fn) {
    try {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
      return d;
    } catch (e) {
      console.log('（effect 体抛错，已记录）' + (e?.message ?? e));
      return undefined;
    }
  },
};

// ★ 进度点走 stderr：Node 的 console.log 在重定向到文件时是异步缓冲的，
//   进程被 SIGKILL 杀掉时缓冲区会整个丢失（CI 上就是这样一条都没留下）。
//   stderr 在文件/管道下是同步写的，杀之前写出去的一定在。
const step = (n) => console.error('[step] ' + n);

try {
  step('apply 前');
  mod.apply(ctx, {});
  step('apply 后');

  const names = [...tools.keys()].sort();
  console.log('注册的工具：' + names.join(' / '));
  ok(names.includes('fishpal_review'), 'fishpal_review 注册了');
  ok(names.includes('fishpal_trust'), 'fishpal_trust 注册了');
  ok(names.includes('fishpal_ui'), 'fishpal_ui 还在（没被我改坏）');

  const review = tools.get('fishpal_review');
  const trust = tools.get('fishpal_trust');

  // 没配对时改信任级别应该拒绝
  step('trust.execute 前');
  const t1 = await trust.execute({ trust_level: 'trusted' });
  step('trust.execute 后');
  ok(t1.ok === false && /配对/.test(t1.text), '没配对 → fishpal_trust 拒绝');

  // 空信箱
  step('review.list 前');
  const r1 = await review.execute({ action: 'list' });
  step('review.list 后');
  ok(r1.ok === true && /没有待审/.test(r1.text), '空信箱 → 没有待审');

  // 模拟一条陌生人来信被隔离
  const fp = 'fp_aaaabbbbccccdddd0000111122223333';
  guard.quarantineMessage({ id: 'msg_001', type: 'chat', from: fp, text: '你好，我是另一个人的鱼', seq: 1 });

  const r2 = await review.execute({ action: 'list' });
  ok(r2.ok === true && r2.text.includes('msg_001'), '待审列表里有 msg_001');
  ok(r2.text.includes('你好，我是另一个人的鱼'), '待审列表带原文预览（主人要先看到内容才能决定）');

  // 拒绝阅读
  const r3 = await review.execute({ action: 'archive', id: 'msg_001' });
  ok(r3.ok === true && /拒绝阅读/.test(r3.text), 'archive → 拒绝阅读');
  ok(injected.length === 0, '拒绝那一条：一个字都没投进会话');
  ok(guard.pendingCount() === 0, '拒绝后待审清零');

  // 再来一条，放行
  guard.quarantineMessage({ id: 'msg_002', type: 'question', from: fp, text: '想问你个问题', seq: 2 });
  const r4 = await review.execute({ action: 'release', id: 'msg_002' });
  ok(r4.ok === true && /同意阅读/.test(r4.text), 'release → 同意阅读');
  ok(injected.length === 1, '放行那一条：投进会话 1 次');
  ok(JSON.stringify(injected[0]).includes('想问你个问题'), '投进去的就是那条原文');

  // 同一条不能放两次
  const r5 = await review.execute({ action: 'release', id: 'msg_002' });
  ok(r5.ok === false, '同一条不能放两次（状态已经变了）');

  // 放不存在的 id
  const r6 = await review.execute({ action: 'release', id: 'nope' });
  ok(r6.ok === false && /没有待审/.test(r6.text), '放不存在的 id → 明确报错');

  // archive 不存在的 id
  const r7 = await review.execute({ action: 'archive', id: 'nope' });
  ok(r7.ok === false, 'archive 不存在的 id → 报错');

  // 缺 id
  const r8 = await review.execute({ action: 'release' });
  ok(r8.ok === false && /id=/.test(r8.text), 'release 不带 id → 提示怎么用');
} catch (err) {
  fail += 1;
  console.log('FAIL  整个流程抛了：' + (err?.stack ?? err));
}

// ★ 收尾：把所有 effect disposer 调一遍 —— 这相当于「禁用插件」那一刻。
//   任何一个抛错，卸载就中断，端口/连接就漏了。
let disposeErr = '';
for (const d of disposers) {
  try {
    d();
  } catch (e) {
    disposeErr = e?.message ?? String(e);
  }
}
ok(!disposeErr && disposers.length > 0, '卸载时 disposer 全跑完且不抛错'
  + (disposeErr ? '（' + disposeErr + '）' : '（跑了 ' + disposers.length + ' 个）'));

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
console.log('临时目录：' + TMP);
process.exit(fail ? 1 : 0);
