/**
 * 前端 fetch 的路由 vs 后端定义的路由（2026-12-02 建）
 *
 * 起因跟 ui-globals.mjs 同一类：**两边约定对不上，表现成「连不上本机服务」**。
 * 前端 fetch('/api/xxx') 打到后端没定义的路由，返回 404，
 * 页面上显示的就是失败 —— 但真实原因不是网络，是名字对不上。
 *
 * 判据：ui.js 里出现过的 `/api/名字`，localserver.js 里必须有一条
 * `req.url === '/api/名字'`；反过来后端有、前端没用是正常的（给别的入口用）。
 */

import fs from 'node:fs';

let pass = 0;
const fails = [];

function ok(cond, label, detail) {
  if (cond) pass += 1;
  else fails.push(detail ? `${label} —— ${detail}` : label);
}

const uiSrc = fs.readFileSync(new URL('../lib/ui.js', import.meta.url), 'utf8');
const srvSrc = fs.readFileSync(new URL('../lib/localserver.js', import.meta.url), 'utf8');

// ── 前端用到的路由 ────────────────────────────────────────────
const front = new Set();
{
  const re = /\/api\/([a-zA-Z][\w-]*)/g;
  let m;
  while ((m = re.exec(uiSrc)) !== null) front.add(m[1]);
}

// ── 后端定义的路由 ────────────────────────────────────────────
const back = new Set();
{
  const re = /req\.url\s*===\s*['"]\/api\/([a-zA-Z][\w-]*)['"]/g;
  let m;
  while ((m = re.exec(srvSrc)) !== null) back.add(m[1]);
}

ok(front.size >= 10, '前端至少用了 10 个 /api 路由', `实际 ${front.size} 个`);
ok(back.size >= 10, '后端至少定义了 10 个 /api 路由', `实际 ${back.size} 个`);

// ── 核心判据：前端用到的每个路由，后端都得有 ───────────────────
const missing = [...front].filter((n) => !back.has(n)).sort();
ok(
  missing.length === 0,
  '前端 fetch 的每个路由后端都定义了',
  missing.length ? `后端没有：${missing.join(', ')}` : '',
);

// ── 反向：后端有但前端没用的，只报告（可能是别的入口在用）──────
const unused = [...back].filter((n) => !front.has(n)).sort();

// ── 2026-12-18：DSH Desktop 里面板白屏 —— /ui 的 frame-ancestors 没放 Desktop 的协议源 ──
ok(
  /frame-ancestors[\s\S]{0,200}dsh-app:\/\/app/.test(srvSrc),
  '/ui 的 frame-ancestors 放行 dsh-app://app（DSH Desktop）',
  srvSrc.includes('frame-ancestors') ? '找到了 frame-ancestors 但没有 dsh-app' : '没找到 frame-ancestors',
);

console.log('');
console.log('=== 前后端路由对账 ===');
console.log(`前端用到 ${front.size} 个：${[...front].sort().join(', ')}`);
console.log(`后端定义 ${back.size} 个：${[...back].sort().join(', ')}`);
if (unused.length) {
  console.log(`ℹ️ 后端有、前端没引用（可能是工具/别处用）：${unused.join(', ')}`);
}
console.log('');

if (fails.length) {
  console.log(`❌ ${fails.length} 条没过，${pass} 条通过`);
  for (const f of fails) console.log('   ✗ ' + f);
  process.exit(1);
} else {
  console.log(`✅ 全部通过（${pass} 条）`);
}
