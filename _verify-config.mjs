/**
 * /api/config 端点的真实验证（2026-11-27）。
 *
 * 为什么单独写：这个端点是新加的，光验「按钮渲染出来没有」不算数 ——
 * 按钮点了打不通等于没有。所以起真服务、打真请求、看落盘结果。
 *
 * 覆盖：导出写到真路径 / 导入真的改了配置 / 坏 JSON 被拒 / 错令牌 403 /
 *       没回调 503 / 非 JSON 415 / 超大内容 413
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-cfg-'));
process.env.FISHPAL_HOME = tmp;

const { startSettingsServer } = await import('./lib/localserver.js');
const configPack = await import('./lib/config-pack.js');

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail });
}

// ── 起服务，接一个真的 onConfig（跟 index.js 里那段同构）────────────
let exports = 0;
let imports = 0;
const srv = await startSettingsServer({
  onFriendPatch: () => ({ ok: true }),
  onConfig: ({ action, content, mode }) => {
    if (action === 'export') {
      exports++;
      const r = configPack.packConfig({});
      return { ok: true, path: r.path, bytes: r.bytes, counts: r.counts };
    }
    imports++;
    const tmpFile = path.join(tmp, 'imp-' + Date.now() + '.json');
    try {
      fs.writeFileSync(tmpFile, content, 'utf8');
      const r = configPack.applyPack(tmpFile, { mode });
      if (!r.ok) return { ok: false, error: r.error };
      return { ok: true, mode: r.mode, added: r.added, overwritten: r.overwritten, kept: r.kept };
    } finally {
      try { fs.unlinkSync(tmpFile); } catch { /* 忽略 */ }
    }
  },
  getUiHtml: () => '<html></html>',
});

const port = srv.port;
const token = srv.token;
const base = 'http://127.0.0.1:' + port;

async function post(p, body, opts = {}) {
  const r = await fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': opts.ctype || 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch { /* 可能不是 JSON */ }
  return { status: r.status, json: j };
}

try {
  // ① 导出
  const ex = await post('/api/config', { token, action: 'export' });
  check('导出 → 200', ex.status === 200, 'status=' + ex.status);
  check('导出返回了路径', !!(ex.json && ex.json.path), JSON.stringify(ex.json));
  check('导出的文件真的在盘上', !!(ex.json && fs.existsSync(ex.json.path)), ex.json && ex.json.path);
  check('导出带字节数且 > 0', !!(ex.json && ex.json.bytes > 0), ex.json && String(ex.json.bytes));

  // ② 导入一份我们自己造的包（先导出，再导回去）
  const packText = fs.readFileSync(ex.json.path, 'utf8');
  const im = await post('/api/config', { token, action: 'import', mode: 'merge', content: packText });
  check('导入 → 200', im.status === 200, 'status=' + im.status);
  check('导入返回 merge 模式', !!(im.json && im.json.mode === 'merge'), JSON.stringify(im.json && im.json.mode));

  // ③ 坏 JSON 被拒（不是 200，也不能假装成功）
  const bad = await post('/api/config', { token, action: 'import', mode: 'merge', content: '{这不是JSON' });
  check('坏 JSON 不给 ok', !(bad.json && bad.json.ok === true), JSON.stringify(bad.json));
  check('坏 JSON 不是 200', bad.status !== 200, 'status=' + bad.status);

  // ④ 空内容被拒
  const empty = await post('/api/config', { token, action: 'import', content: '   ' });
  check('空内容 → 400', empty.status === 400, 'status=' + empty.status);

  // ⑤ 未知 action
  const badAct = await post('/api/config', { token, action: '乱写' });
  check('未知 action → 400', badAct.status === 400, 'status=' + badAct.status);

  // ⑥ 错令牌
  const badTok = await post('/api/config', { token: 'x'.repeat(64), action: 'export' });
  check('错令牌 → 403', badTok.status === 403, 'status=' + badTok.status);

  // ⑦ 非 JSON
  const badCt = await post('/api/config', JSON.stringify({ token, action: 'export' }), { ctype: 'text/plain' });
  check('非 JSON → 415', badCt.status === 415, 'status=' + badCt.status);

  // ⑧ 超大内容
  const huge = await post('/api/config', { token, action: 'import', content: 'x'.repeat(9 * 1024 * 1024) });
  check('超大内容 → 413', huge.status === 413, 'status=' + huge.status);

  // ⑨ 回调真的被调用过（不是假成功）
  check('导出回调被调用', exports >= 1, String(exports));
  check('导入回调被调用', imports >= 2, String(imports));
} finally {
  srv.close();
}

// ⑩ 导入三选（手册 10.3）：skip 一个都不碰 / replace 按包覆盖 / merge 补缺
//   ★ 以前只有 merge / replace；「skip 同 merge」是占位注释，实际两者一模一样。
//     真正的区别在**全局设置**：merge 允许本地为空时补上，skip 连这个都不做。
{
  const guard = await import('./lib/guard.js');
  const configMod = await import('./lib/config.js');
  const A = 'fp_aaa';

  // 本地先有一个好友 A + 一个 broker
  let st = guard.loadFriends();
  if (!st.peers) st.peers = {};
  st.peers[A] = { fp: A, alias: '本地A', trustLevel: 'trusted', level: null, privacyList: [] };
  guard.saveFriends(st);
  let c0 = configMod.loadConfig();
  if (!c0) {
    c0 = configMod.createConfig({ me: 'x', meFp: 'fp_me' });
  }
  c0.broker = 'wss://export-broker';
  configMod.saveConfig(c0);

  // 导出成包
  const packFile = path.join(tmp, 'p-skip.json');
  const packed = configPack.packConfig({ out: packFile });
  check('包导出成功', fs.existsSync(packFile) && packed.counts.friends >= 1, String(packed.counts.friends));

  // 本地改掉：好友换名、broker 换地址
  st = guard.loadFriends();
  st.peers[A].alias = '本地改过';
  guard.saveFriends(st);
  const c1 = configMod.loadConfig();
  c1.broker = 'wss://local-broker';
  configMod.saveConfig(c1);

  // skip
  const rSkip = configPack.applyPack(packFile, { mode: 'skip' });
  check('skip 被认（不是落回 merge）', rSkip.ok && rSkip.mode === 'skip', String(rSkip.mode));
  check('skip 不动已存在的好友', guard.loadFriends().peers[A].alias === '本地改过', guard.loadFriends().peers[A].alias);
  check('skip 不动全局设置', configMod.loadConfig().broker === 'wss://local-broker', configMod.loadConfig().broker);

  // replace
  const rRep = configPack.applyPack(packFile, { mode: 'replace' });
  check('replace 按包覆盖好友', guard.loadFriends().peers[A].alias === '本地A', guard.loadFriends().peers[A].alias);
  check('replace 按包覆盖全局', configMod.loadConfig().broker === 'wss://export-broker', configMod.loadConfig().broker);

  // 乱写的 mode 落回 merge（不认的值不该变成 replace）
  const rBad = configPack.applyPack(packFile, { mode: '乱写' });
  check('不认识的 mode 落回 merge', rBad.ok && rBad.mode === 'merge', String(rBad.mode));
}

// ⑪ 审计日志 30 天轮转真的有实现（手册 10.1）
//   ★ 这条以前是「函数在，没人调」—— 现在启动时调。这里验函数本身按天数删。
{
  const audit = await import('./lib/audit.js');
  const dir = path.join(tmp, 'audit');
  fs.mkdirSync(dir, { recursive: true });
  const oldFile = path.join(dir, '2020-01-01.jsonl');
  const newFile = path.join(dir, '2999-01-01.jsonl');
  fs.writeFileSync(oldFile, '{}\n', 'utf8');
  fs.writeFileSync(newFile, '{}\n', 'utf8');
  const oldTime = Date.now() - 40 * 86400 * 1000;
  fs.utimesSync(oldFile, oldTime / 1000, oldTime / 1000);
  const removed = audit.sweepAudit();
  check('30 天前的审计文件被删', !fs.existsSync(oldFile), String(removed));
  check('新的审计文件保留', fs.existsSync(newFile));
  check('返回删了几个', typeof removed === 'number' && removed >= 1, String(removed));
}

// ⑫ 没传回调 → 503（不假装成功）
{
  const s2 = await startSettingsServer({
    onFriendPatch: () => ({ ok: true }),
    getUiHtml: () => '<html></html>',
  });
  try {
    const r = await fetch('http://127.0.0.1:' + s2.port + '/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: s2.token, action: 'export' }),
    });
    check('没传回调 → 503', r.status === 503, 'status=' + r.status);
  } finally {
    s2.close();
  }
}

let pass = 0;
for (const c of checks) {
  console.log((c.ok ? '  ✓ ' : '  ✗ ') + c.name + (c.detail && !c.ok ? '  ← ' + c.detail : ''));
  if (c.ok) pass++;
}
console.log('');
console.log(`结果：${pass} 通过，${checks.length - pass} 失败`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(pass === checks.length ? 0 : 1);

