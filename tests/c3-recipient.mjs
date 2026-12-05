/**
 * C3：收件人不能靠猜 —— 多个好友时必须显式指定。
 *
 * 2026-12-05 立。起因是岸连问两句：「为什么你总是会发错人」+「为什么还有一个默认收件」。
 *
 * 查下来 `resolvePeer()` 不传 who 就 `return { ok: true, peer, fp: cfg.peerFp }`。
 * 一对一时代没歧义；改成多好友之后它成了一颗雷：
 *   · UI 里点开哪个对话，那个选中状态**从来没传给工具**
 *   · 只要漏一次 to，消息就静默落到配对时那一条（cfg.peerFp）
 *   · 发完还报成功，只有接收方知道发错了
 *
 * 2026-12-05 晚真踩了：小鱼问的技术问题（TTS 听不到声音）发给了栖，seq=397。
 *
 * 修法照业界做法 fail-closed（openclaw#110872 原话：
 * 「多种同样合理的路由 → 结构化拒绝并说出原因，绝不猜」）：
 *   · 只有一个好友 → 允许省略（省略等于确定，不是猜），但返回里标 implicit
 *   · 有多个好友  → 报错，把候选连同「最近说过话」一起列出来
 *
 * 反面教材 scion#1229：文档承诺了一个没实现的默认，调用方全挂 ——
 * 隐式默认一旦没接上，比压根不写默认更糟。
 *
 * ★ 读源码而不是 import 后断言：resolvePeer 是插件内部的闭包函数，
 *   依赖 cfg / peersByFp / guard 一堆运行态；这里要锁的是**那几行判据别被改回去**，
 *   直接读源码是对的口径（跟 c2-qos 同一个理由）。
 */
import fs from 'node:fs';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}`);
  }
}

const src = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');

// ── ① 旧的静默兜底必须消失 ────────────────────────────────────────────
ok(
  '不再有 `fp: cfg.peerFp` 的静默兜底',
  !/return \{ ok: true, peer, fp: cfg\.peerFp \|\| '' \}/.test(src)
);

// ── ② 只有一个好友时才允许省略 ────────────────────────────────────────
ok('省略 to 时先看有几个好友（listPeers）', /const all = listPeers\(cfg\);/.test(src));
ok('只有一个好友才直接发', /if \(all\.length === 1\) \{/.test(src));
ok('这种情况标 implicit，好让调用方说出来', /implicit: true/.test(src));

// ── ③ 多个好友时拒绝，并列出候选 ──────────────────────────────────────
ok('多个好友时直接拒绝（不猜）', /all\.length === 0 return \{ ok: false/.test(src) || /有 \$\{all\.length\} 个好友/.test(src));
ok('报错文案说清「必须用 to」', /必须用 to 指定发给谁/.test(src));
ok('报错文案说清「不指定就不发」', /不指定就不发/.test(src));
ok('候选里带最近往来时间（帮人判断回谁）', /lastReadAt/.test(src) && /分钟前有往来/.test(src));

// ── ④ 成功返回要把「发给了谁」说出来 ──────────────────────────────────
ok(
  '成功返回里带「没指定 to，发给唯一的对方」',
  /没指定 to，发给唯一的对方/.test(src)
);

// ── ⑤ 顺序：先处理省略分支，再走精确查找 ──────────────────────────────
const idxOmit = src.indexOf('const all = listPeers(cfg);');
const idxFpMatch = src.indexOf('if (peersByFp.has(key))');
ok('省略分支在精确匹配之前', idxOmit > 0 && idxFpMatch > 0 && idxOmit < idxFpMatch);

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail) {
  console.log('未通过：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
