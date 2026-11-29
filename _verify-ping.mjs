/**
 * /api/ping 验证（2026-11-27，用户：「刷新总是会有一闪的这个东西」）。
 *
 * 这个端点是「不再每 6 秒整页重载」的地基，它坏了整个优化就白搭。
 * 所以起真服务、写真文件、看指纹是不是真的跟着动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-ping-'));
process.env.FISHPAL_HOME = tmp;

const { startSettingsServer } = await import('./lib/localserver.js');

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail });
}

// 跟 index.js 里 computeRev() 同一个算法：三个文件的 mtime + size
function computeRev() {
  const home = process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
  const parts = [];
  for (const f of ['mailbox.jsonl', 'friends.json', 'config.json']) {
    try {
      const st = fs.statSync(path.join(home, f));
      parts.push(f + ':' + st.mtimeMs + ':' + st.size);
    } catch {
      parts.push(f + ':-');
    }
  }
  return parts.join('|');
}

const srv = await startSettingsServer({
  onFriendPatch: () => ({ ok: true }),
  onPing: () => computeRev(),
  getUiHtml: () => '<html></html>',
});

const base = 'http://127.0.0.1:' + srv.port;

async function ping(token = srv.token) {
  const r = await fetch(base + '/api/ping', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  let j = null;
  try { j = await r.json(); } catch { /* 忽略 */ }
  return { status: r.status, json: j };
}

try {
  // ① 基本形态
  const a = await ping();
  check('ping → 200', a.status === 200, 'status=' + a.status);
  check('返回 ok:true', !!(a.json && a.json.ok), JSON.stringify(a.json));
  check('rev 是字符串', typeof (a.json && a.json.rev) === 'string', typeof (a.json && a.json.rev));

  // ② 没有文件时也要有值（不能是空串/undefined）—— 空串会让前端永远不刷新
  check('没文件时 rev 非空', !!(a.json && a.json.rev.length > 0), a.json && a.json.rev);

  // ③ 不动文件 → 指纹不变
  const b = await ping();
  check('没动文件 → rev 不变', b.json && b.json.rev === a.json.rev, (a.json && a.json.rev) + ' vs ' + (b.json && b.json.rev));

  // ④ 写一个文件 → 指纹变
  fs.writeFileSync(path.join(tmp, 'mailbox.jsonl'), '{"x":1}\n');
  const c = await ping();
  check('写了 mailbox → rev 变了', c.json && c.json.rev !== b.json.rev, (b.json && b.json.rev) + ' vs ' + (c.json && c.json.rev));

  // ⑤ 再写一次（内容变了但大小可能一样）→ mtime 变了，指纹仍要变
  //    ★ 这条是关键：只比大小的话，改写同长度的内容就发现不了
  await new Promise((r) => setTimeout(r, 12));
  fs.writeFileSync(path.join(tmp, 'mailbox.jsonl'), '{"x":2}\n');
  const d = await ping();
  check('同长度改写也能发现（mtime 起作用）', d.json && d.json.rev !== c.json.rev, (c.json && c.json.rev) + ' vs ' + (d.json && d.json.rev));

  // ⑥ 错令牌
  const bad = await ping('x'.repeat(64));
  check('错令牌 → 403', bad.status === 403, 'status=' + bad.status);
} finally {
  srv.close();
}

// ⑦ 没传回调 → 503（不假装成功）
{
  const s2 = await startSettingsServer({
    onFriendPatch: () => ({ ok: true }),
    getUiHtml: () => '<html></html>',
  });
  try {
    const r = await fetch('http://127.0.0.1:' + s2.port + '/api/ping', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: s2.token }),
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
