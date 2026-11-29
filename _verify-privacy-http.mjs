/**
 * 「重启才暴露」那一类问题的端到端验收（2026-11-29，用户问「重启会出问题吗」）。
 *
 * 前面三个文件分别验了：数据层（写进去会拦）、工具层（鱼调得动）、界面层（渲染得出来）。
 * 缺的正好是中间那一环 —— **界面上点一下，真的能走到磁盘上吗？**
 * 这条链路以前断过一次（`startSettingsServer` 漏了 `onPair` 参数，
 * 364/0 全绿也看不出来，因为它只是「看起来接上了」）。
 *
 * 所以这里真起一个 HTTP 服务，真发一个 POST，真看数据变没变。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-pvhttp-'));
process.env.FISHPAL_HOME = tmp;
process.env.FISHPAL_DATA_DIR = path.join(tmp, 'data');

const { startSettingsServer } = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'localserver.js')).href);
const P = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'privacy.js')).href);

let pass = 0;
let fail = 0;
const ok = (n, c, d = '') => {
  if (c) {
    pass++;
    console.log(`  PASS  ${n}`);
  } else {
    fail++;
    console.log(`  FAIL  ${n}${d ? '  → ' + d : ''}`);
  }
};

// 先塞一条鱼提的，模拟「它提了、等人看」
const added = P.addPrivacyItem({ content: '我家的门牌号', by: 'fish' });
ok('前置：鱼提的那条加上了', added.ok === true, JSON.stringify(added));
const id = added.item.id;

// 真起服务。onPrivacy 照 index.js 里那个写 —— 就是被测的那段。
let callbackArgs = null;
const srv = startSettingsServer({
  port: 0,
  getUiHtml: () => '<html></html>',
  onPrivacy: (a) => {
    callbackArgs = a;
    return P.decidePrivacyItem(String(a.id || ''), { action: a.action, note: a.note, content: a.content });
  },
  onGlobalPatch: () => ({}),
  onFriendPatch: () => ({}),
  onReview: () => ({}),
  onBudget: () => ({}),
  onRecall: () => ({}),
  onConfig: () => ({}),
  onPing: () => 'rev1',
  onAvatar: () => ({}),
  onBottle: () => ({ ok: true }),
  onPair: () => ({ ok: true }),
  onUnblock: () => ({ ok: true }),
  onDailyReply: () => ({ ok: true }),
});

// startSettingsServer 现在是同步返回的？不管，等一下拿端口
await new Promise((r) => setTimeout(r, 150));
const info = srv && typeof srv.then === 'function' ? await srv : srv;
const port = info?.port ?? 0;
ok('服务真的起来了（有端口）', port > 0, String(port));

// ★ 服务自己生成令牌（不接受调用方传）—— 必须用返回的这个，否则全 403。
//   我第一版就是自己编了一个 'test-token'，11 项全 403，差点误报成产品 bug。
const TOKEN = info?.token || '';
ok('服务返回了令牌', typeof TOKEN === 'string' && TOKEN.length > 0, String(TOKEN).slice(0, 8));

const base = `http://127.0.0.1:${port}`;
const post = (p, body) =>
  fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: TOKEN, ...body }),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

// ── 主链路：准了 ─────────────────────────────
const r1 = await post('/api/privacy', { id, act: 'accept' });
ok('★ POST /api/privacy 返回 200', r1.status === 200, JSON.stringify(r1));
ok('★ 回调真的被调到了（不是参数没接上）', callbackArgs !== null, '没调到');
ok('★ 传进去的 id 对', callbackArgs?.id === id, String(callbackArgs?.id));
ok('★ act 变成了 action（大小写没接错）', callbackArgs?.action === 'accept', String(callbackArgs?.action));

const after = P.listPrivacy().find((x) => x.id === id);
ok('★ 盘上状态真的变成 accepted', after?.status === 'accepted', String(after?.status));

// ── 打回要改 ─────────────────────────────────
const r2 = await post('/api/privacy', { id, act: 'revise', note: '写具体' });
ok('revise 返回 200', r2.status === 200, JSON.stringify(r2));
const after2 = P.listPrivacy().find((x) => x.id === id);
ok('★ 主人意见真的落盘了', after2?.note === '写具体', String(after2?.note));
ok('★ 状态变成 revise（鱼看得到要它改）', after2?.status === 'revise', String(after2?.status));

// ── 否掉 ─────────────────────────────────────
await post('/api/privacy', { id, act: 'reject' });
ok('★ 否掉后 scanOutbound 真的不拦了', P.scanOutbound('我家的门牌号', P.loadPrivacyList()).action === 'allow');

// ── 坏请求不炸 ───────────────────────────────
const r3 = await post('/api/privacy', { id: 'pv_nope', act: 'accept' });
ok('不存在的 id 返回 400 而不是崩', r3.status === 400, String(r3.status));
const r4 = await post('/api/privacy', { id, act: '乱写' });
ok('不认识的 act 返回 400', r4.status === 400, String(r4.status));
const r5 = await fetch(base + '/api/privacy', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ token: '错的', id, act: 'accept' }),
}).then((r) => r.status);
ok('令牌不对被拒（403）', r5 === 403, String(r5));

// ── 服务关掉 ─────────────────────────────────
try {
  info?.close?.();
} catch {
  /* ignore */
}
await new Promise((r) => setTimeout(r, 80));
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}

console.log(`\n合计：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
