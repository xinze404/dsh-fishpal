/**
 * 预算写入口的真实验证（2026-11-27）。
 *
 * 起一个真的 localserver，用真的 budget 模块，POST 四个动作 + 三种坏请求。
 * ★ 只跑「渲染出来有没有按钮」不够 —— 按钮点了打不通等于没有。
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmp = path.join(os.tmpdir(), 'fbud-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.FISHPAL_HOME = tmp.replace(/\\/g, '/');

const budget = await import('./lib/budget.js');
const { startSettingsServer, BUDGET_PRESETS } = await import('./lib/localserver.js');

const checks = [];
const add = (n, ok, extra = '') => checks.push([n, ok, extra]);

// 造一份最小配置，让 budget 能算上限
const cfg = { budget: { enabled: true, period: 'daily', tokenCap: 2_000_000, chatShareTokenCap: 400_000 } };

/** 跟 index.js 里的 onBudget 同构 —— 测的是这条路的逻辑 */
function onBudget({ action, preset }) {
  if (action === 'pause') {
    budget.setPaused(true, '测试');
    return { ok: true, paused: true };
  }
  if (action === 'resume') {
    budget.setPaused(false, '测试');
    return { ok: true, paused: false };
  }
  if (action === 'reset') {
    budget.reset({ note: '测试' });
    return { ok: true };
  }
  if (action === 'preset') {
    const p = BUDGET_PRESETS[preset];
    if (!p) throw new Error('不认识的档位：' + preset);
    cfg.budget.tokenCap = p.tokenCap;
    cfg.budget.chatShareTokenCap = p.chatShareTokenCap;
    return { ok: true, tokenCap: p.tokenCap, chatShareTokenCap: p.chatShareTokenCap };
  }
  throw new Error('不认识的预算动作：' + action);
}

const srv = await startSettingsServer({
  port: 0,
  onFriendPatch: () => ({ ok: true }),
  onBudget,
});
const base = 'http://127.0.0.1:' + srv.port;

async function post(p, body) {
  const r = await fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch {}
  return { status: r.status, json: j };
}

// ① 暂停
let r = await post('/api/budget', { token: srv.token, action: 'pause' });
let st = budget.loadState();
add('pause → 200 且真的停住了', r.status === 200 && r.json?.ok === true && st.paused === true,
  'status=' + r.status + ' paused=' + st.paused);
add('report 能看到 paused', budget.report({ cfg }).paused === true);

// ② 恢复
r = await post('/api/budget', { token: srv.token, action: 'resume' });
st = budget.loadState();
add('resume → 200 且真的放开了', r.status === 200 && r.json?.ok === true && st.paused !== true,
  'status=' + r.status);

// ③ 换档
r = await post('/api/budget', { token: srv.token, action: 'preset', preset: 'tiny' });
const want = BUDGET_PRESETS.tiny;
add(
  'preset tiny → 上限真的变成 ' + want.tokenCap,
  r.status === 200 && cfg.budget.tokenCap === want.tokenCap && cfg.budget.chatShareTokenCap === want.chatShareTokenCap,
  'tokenCap=' + cfg.budget.tokenCap,
);

// ④ 重置
r = await post('/api/budget', { token: srv.token, action: 'reset' });
add('reset → 200', r.status === 200 && r.json?.ok === true);

// ⑤ 坏 action
r = await post('/api/budget', { token: srv.token, action: 'shutdown' });
add('坏 action → 400 被挡', r.status === 400, 'status=' + r.status + ' ' + (r.json?.error || ''));

// ⑥ 坏 preset
r = await post('/api/budget', { token: srv.token, action: 'preset', preset: 'unlimited' });
add('坏 preset → 400 被挡', r.status === 400, 'status=' + r.status + ' ' + (r.json?.error || ''));

// ⑦ 错令牌
r = await post('/api/budget', { token: 'wrong', action: 'pause' });
add('错令牌 → 403', r.status === 403, 'status=' + r.status);

// ⑧ 没有 onBudget 时应明确 503，而不是默默成功
const srv2 = await startSettingsServer({ port: 0, onFriendPatch: () => ({ ok: true }) });
const r2 = await fetch('http://127.0.0.1:' + srv2.port + '/api/budget', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ token: srv2.token, action: 'pause' }),
});
add('没传回调 → 503（不假装成功）', r2.status === 503, 'status=' + r2.status);
srv2.close();

// ⑨ 非 JSON 被挡
const r3 = await fetch(base + '/api/budget', {
  method: 'POST',
  headers: { 'Content-Type': 'text/plain' },
  body: 'token=' + srv.token,
});
add('非 JSON → 415', r3.status === 415, 'status=' + r3.status);

srv.close();

let ok = 0;
for (const [n, hit, extra] of checks) {
  if (hit) ok++;
  console.log('  ' + (hit ? '✓' : '✗') + ' ' + n + (extra ? '  ' + extra : ''));
}
console.log('  ' + ok + '/' + checks.length);

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
process.exit(ok === checks.length ? 0 : 1);
