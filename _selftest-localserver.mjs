/**
 * localserver 的自测：重点不是"能不能改"，是**门关得住吗**。
 *
 * 一个只绑 127.0.0.1 的服务，风险全在"谁能调它"。所以这里逐条验：
 * 令牌对不对、内容类型对不对、字段在不在白名单、路径对不对。
 */

import http from 'node:http';
import { startSettingsServer, SERVER_PATCHABLE } from './lib/localserver.js';

let pass = 0;
let fail = 0;
const fails = [];

function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
  } else {
    fail += 1;
    fails.push(name + (extra ? ` —— ${extra}` : ''));
  }
}

function req(port, { method = 'POST', path = '/api/friend', ctype = 'application/json', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const r = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: ctype ? { 'Content-Type': ctype } : {},
        timeout: 4000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null;
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            json = JSON.parse(raw);
          } catch {
            /* 不是 JSON 就算了 */
          }
          resolve({ status: res.statusCode, json, raw, headers: res.headers });
        });
      },
    );
    r.on('error', reject);
    r.on('timeout', () => r.destroy(new Error('timeout')));
    if (data) r.write(data);
    r.end();
  });
}

const calls = [];
const server = await startSettingsServer({
  onFriendPatch: (fp, patch) => {
    calls.push({ fp, patch });
    return { ok: true, echo: { fp, patch } };
  },
});

const P = server.port;
const T = server.token;

// ── 起得来 + 只绑回环 ─────────────────────────────────────────────────────
ok('起了端口', typeof P === 'number' && P > 0, String(P));
ok('token 是 64 位十六进制', /^[0-9a-f]{64}$/.test(T), T);
ok('token 每次新生成（不是硬编码）', T !== '0'.repeat(64));

// ── 正常路径 ─────────────────────────────────────────────────────────────
{
  const r = await req(P, { body: { token: T, fp: 'fp_abc', patch: { pinned: true } } });
  ok('正常改：200', r.status === 200, `${r.status} ${r.raw}`);
  ok('正常改：ok=true', r.json?.ok === true);
  ok('正常改：调用到了回调', calls.length === 1 && calls[0].fp === 'fp_abc');
  ok('正常改：patch 原样传过去', calls[0]?.patch?.pinned === true);
}

// ── 令牌是唯一的门 ───────────────────────────────────────────────────────
{
  const r = await req(P, { body: { token: 'deadbeef'.repeat(8), fp: 'fp_abc', patch: { pinned: true } } });
  ok('错 token：403', r.status === 403, String(r.status));
  ok('错 token：不动配置', calls.length === 1);
}
{
  const r = await req(P, { body: { fp: 'fp_abc', patch: { pinned: true } } });
  ok('没 token：403', r.status === 403, String(r.status));
}
{
  // 长度不同也不能崩（timingSafeEqual 对长度敏感，得先 hash）
  const r = await req(P, { body: { token: 'x', fp: 'fp_abc', patch: { pinned: true } } });
  ok('短 token：403 且不崩', r.status === 403, String(r.status));
}

// ── 内容类型挡住跨站表单（CSRF）──────────────────────────────────────────
{
  const r = await req(P, { ctype: 'application/x-www-form-urlencoded', body: `token=${T}&fp=x` });
  ok('非 JSON 内容类型：415', r.status === 415, String(r.status));
  ok('非 JSON：不动配置', calls.length === 1);
}
{
  const r = await req(P, { ctype: '', body: '{}' });
  ok('没内容类型：415', r.status === 415, String(r.status));
}

// ── 白名单：服务端不信页面传什么 ─────────────────────────────────────────
{
  const r = await req(P, { body: { token: T, fp: 'fp_abc', patch: { meFp: 'fp_hijack' } } });
  ok('白名单外字段：400', r.status === 400, String(r.status));
  ok('白名单外字段：报了是哪个', /不许改这个字段/.test(r.raw || ''), r.raw);
  ok('白名单外字段：不动配置', calls.length === 1);
}
{
  const r = await req(P, { body: { token: T, fp: 'fp_abc', patch: { pinned: true, evil: 1 } } });
  ok('混进一个坏字段就整单拒（不是部分生效）', r.status === 400 && calls.length === 1, String(r.status));
}
{
  const r = await req(P, { body: { token: T, fp: 'fp_abc', patch: {} } });
  ok('空 patch：400', r.status === 400, String(r.status));
}
ok(
  '白名单里有 alias/信任/置顶/静音/软删/拉黑',
  ['alias', 'trustLevel', 'pinned', 'muted', 'hidden', 'blocked'].every((k) => SERVER_PATCHABLE.has(k)),
);
ok(
  '白名单里没有身份字段',
  !SERVER_PATCHABLE.has('fp') && !SERVER_PATCHABLE.has('meFp') && !SERVER_PATCHABLE.has('secret'),
);

// ── 路径与方法 ───────────────────────────────────────────────────────────
{
  const r = await req(P, { path: '/api/other', body: { token: T, fp: 'x', patch: { pinned: true } } });
  ok('错路径：404', r.status === 404, String(r.status));
}
{
  const r = await req(P, { method: 'GET', body: null });
  ok('GET：404', r.status === 404, String(r.status));
}
{
  const r = await req(P, { method: 'OPTIONS' });
  ok('OPTIONS 预检：204', r.status === 204, String(r.status));
  ok('预检放行 content-type', /content-type/i.test(r.headers['access-control-allow-headers'] || ''));
}

// ── 坏输入不能把服务搞崩 ─────────────────────────────────────────────────
{
  const r = await req(P, { body: '这不是 JSON' });
  ok('正文不是 JSON：400', r.status === 400, String(r.status));
}
{
  const r = await req(P, { body: { token: T, patch: { pinned: true } } });
  ok('缺 fp：400', r.status === 400, String(r.status));
}
{
  const r = await req(P, { body: { token: T, fp: 'fp_abc', patch: 'not-an-object' } });
  ok('patch 不是对象：400', r.status === 400, String(r.status));
}
{
  // 上面折腾完，服务还活着
  const r = await req(P, { body: { token: T, fp: 'fp_ok', patch: { muted: false } } });
  ok('挨了这些坏请求之后还能正常改', r.status === 200 && r.json?.ok === true, String(r.status));
}

// ── 回调抛错要变成 400，不是 500 把细节漏出去 ────────────────────────────
{
  const s2 = await startSettingsServer({
    onFriendPatch: () => {
      throw new Error('内部细节不该外泄');
    },
  });
  const r = await req(s2.port, { body: { token: s2.token, fp: 'fp_x', patch: { pinned: true } } });
  ok('回调抛错：400（不是 500）', r.status === 400, String(r.status));
  ok('回调抛错：给了原因', /内部细节/.test(r.raw || ''));
  s2.close();
}

// ── GET /ui：侧边栏面板和书签共用的页面 ─────────────────────────────────
// 这条是**只读**的，跟 /api/friend 是两种东西，风险口径也不一样：
// 它不写盘、不发消息、不收正文，只吐一个页面出去。
//
// ★ 2026-11-27 改了取舍：**故意不设 X-Frame-Options**。
//   侧边栏面板要 iframe 嵌它（DSH 的 3080 → 本服务的 17321，跨源），
//   DENY 会直接把它拦死。
//   防护不靠这道头 —— 没有 CORS，别的网站的 JS 读不到 iframe 里的 DOM；
//   页面本身只读，没有可被诱导触发的写操作。
//   所以这里要验的是「别的网页读不走」，不是「不许嵌」。
{
  const s3 = await startSettingsServer({
    onFriendPatch: () => ({}),
    getUiHtml: () => '<html><body>HELLO-FISHPAL-UI</body></html>',
  });
  const base = `http://127.0.0.1:${s3.port}`;

  const r = await fetch(`${base}/ui`);
  const body = await r.text();
  ok('GET /ui：200', r.status === 200, String(r.status));
  ok('GET /ui：回的是 HTML', /HELLO-FISHPAL-UI/.test(body));
  ok('GET /ui：Content-Type 是 html', /text\/html/.test(r.headers.get('content-type') || ''));
  // 允许被 iframe 嵌（侧边栏要用），但别的地方读不走内容
  ok('GET /ui：不设 X-Frame-Options（侧边栏要嵌）', r.headers.get('x-frame-options') === null, r.headers.get('x-frame-options'));
  ok('GET /ui：禁缓存', /no-store/.test(r.headers.get('cache-control') || ''));
  // 最关键的一条：别的网页不能靠 fetch 读走它
  ok('GET /ui：没有 CORS 放行头', r.headers.get('access-control-allow-origin') === null);

  const r2 = await fetch(`${base}/ui/`);
  ok('GET /ui/（带斜杠）也认', r2.status === 200, String(r2.status));

  const r3 = await fetch(`${base}/ui`, { method: 'POST' });
  ok('POST /ui：405/404，不认写', r3.status === 404, String(r3.status));

  // 没给 getUiHtml 时要明说没有，而不是吐个空白页
  const s4 = await startSettingsServer({ onFriendPatch: () => ({}) });
  const r4 = await fetch(`http://127.0.0.1:${s4.port}/ui`);
  ok('没配 getUiHtml：404', r4.status === 404, String(r4.status));
  s4.close();

  // getUiHtml 返回对象时也要吐 HTML —— index.js 的 buildMailboxHtml 就是这种形状。
  // 2026-11-27 线上翻过车：String(对象) 变成 "[object Object]"，用户点开是那七个字。
  const s5 = await startSettingsServer({
    onFriendPatch: () => ({}),
    getUiHtml: () => ({ html: '<html><body>OBJ-SHAPE-OK</body></html>', friendList: [], recent: [] }),
  });
  const r5 = await fetch(`http://127.0.0.1:${s5.port}/ui`);
  const body5 = await r5.text();
  ok('getUiHtml 返回对象：200', r5.status === 200, String(r5.status));
  ok('getUiHtml 返回对象：取 .html 不是 [object Object]', /OBJ-SHAPE-OK/.test(body5), body5.slice(0, 40));
  ok('getUiHtml 返回对象：没有 object Object 字样', !/\[object Object\]/.test(body5), body5.slice(0, 40));
  s5.close();

  s3.close();
}

server.close();

console.log('');
if (fails.length) {
  console.log('失败项：');
  for (const f of fails) console.log('  ✗ ' + f);
}
console.log(`结果：${pass} 通过，${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
