// 2026-12-01 事故的回归：DSH 起了两次时，fishpal 的设置服务撞端口。
// ★ 这里钉住两件事：
//   ① 默认端口被占 → 自动往后挪，功能照常（页面拿到实际端口）
//   ② 显式设了 FISHPAL_PORT → **不漂**（人要的就是那个确切的号）
import net from 'node:net';
import { startSettingsServer } from './lib/localserver.js';

let pass = 0, fail = 0;
function ck(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

// 先找个能占的号（用 0 让系统给一个，再读出来）
function occupy() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      resolve({ port: p, close: () => new Promise((r) => s.close(r)) });
    });
  });
}

const blocker = await occupy();
const base = blocker.port;

// ── ① 默认端口被占 → 漂 ──
const prev = process.env.FISHPAL_PORT;
delete process.env.FISHPAL_PORT;
let drifted = null;
try {
  drifted = await startSettingsServer({
    onFriendPatch: () => ({ ok: true }),
    getUiHtml: () => '<html></html>',
    port: base,
  });
  ck('默认端口被占时服务还是起来了', !!drifted && typeof drifted.port === 'number');
  ck('漂到了别的端口（不是被占的那个）', drifted.port !== base, `${base} → ${drifted?.port}`);
  ck('漂的号在 +1 之后（就近找，不乱跳）', drifted.port > base && drifted.port <= base + 9, String(drifted.port));
  // 真能访问它 —— 端口号对了不代表服务真在听
  const res = await fetch(`http://127.0.0.1:${drifted.port}/ui`);
  ck('漂过去的端口真的能打开页面', res.status === 200, 'status=' + res.status);
  const html = await res.text();
  ck('页面内容是真的（不是空壳）', html.includes('<html'));
} catch (e) {
  ck('默认端口被占时服务还是起来了', false, e.message);
} finally {
  try { drifted?.close?.(); } catch { /* ignore */ }
}

// ── ② 显式 FISHPAL_PORT → 不漂，该报错就报错 ──
process.env.FISHPAL_PORT = String(base);
let threw = false;
let got = null;
try {
  got = await startSettingsServer({
    onFriendPatch: () => ({ ok: true }),
    getUiHtml: () => '<html></html>',
    port: base,
  });
} catch (e) {
  threw = true;
  ck('显式设了端口且被占 → 明确报 EADDRINUSE', /EADDRINUSE/.test(String(e?.code || e?.message || e)));
}
if (!threw) {
  // 万一它还是起来了，那就等于「偷偷换号」—— 这是我们要防的
  ck('显式设了端口就不该自己换号', got && got.port === base, 'got=' + got?.port);
  try { got?.close?.(); } catch { /* ignore */ }
}
if (prev === undefined) delete process.env.FISHPAL_PORT;
else process.env.FISHPAL_PORT = prev;

// ── ③ 端口空着时不该乱漂 ──
await blocker.close();
delete process.env.FISHPAL_PORT;
let normal = null;
try {
  normal = await startSettingsServer({
    onFriendPatch: () => ({ ok: true }),
    getUiHtml: () => '<html></html>',
    port: base,
  });
  ck('端口空着时就用原端口，不漂', normal.port === base, `${base} → ${normal?.port}`);
} catch (e) {
  ck('端口空着时就用原端口，不漂', false, e.message);
} finally {
  try { normal?.close?.(); } catch { /* ignore */ }
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
