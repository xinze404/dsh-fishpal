/**
 * 漂流档案 · 真点火验证（2026-11-29）
 *
 * 为什么要这一份：`/api/favorite` 复用的是 localserver 那个「先列一串 isXxx 布尔、
 * 再用一个长条件统一挡 404」的路由写法。那个条件里少一个 `&& !isFavorite`
 * 接口就是 404，多一个 `!` 反过来会把别的接口放进来。**这种错静态检查抓不到。**
 *
 * 所以这里不 mock 路由、不 import 内部函数，而是**真的把本机服务起起来**，
 * 用真的 HTTP 请求打它，看状态码和 body。
 *
 * 覆盖：
 *   ① 带对 token 的 add → 200 + ok，且 favorites.json 真的落盘
 *   ② 带对 token 的 remove → 200 + ok，文件里真没了
 *   ③ 不带 token → 403（令牌闸门没被绕过）
 *   ④ GET 同一个地址 → 404（只收 POST）
 *   ⑤ 隔壁 /api/friend 没被改坏（回归：长条件动过，得确认没误伤）
 *   ⑥ resolveBottleBody：只认隔离队列里的正文，不认调用方塞进来的
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startSettingsServer } from './lib/localserver.js';
import * as bottle from './lib/bottle.js';

let pass = 0;
let fail = 0;
const fails = [];
function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`PASS ${name}`);
  } else {
    fail++;
    fails.push(name + (extra ? ` :: ${extra}` : ''));
    console.log(`FAIL ${name}${extra ? ' :: ' + extra : ''}`);
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-fav-'));

// 造一条隔离队列里的瓶子（text 是收到的原始报文 JSON，不是明文）
const quarantine = [
  { id: 'q-ok', text: JSON.stringify({ text: '海上有风，瓶子慢慢漂。', qq_nick: '小澜' }) },
  { id: 'q-nonick', text: JSON.stringify({ text: '没有署名的瓶子。' }) },
  { id: 'q-broken', text: '{这不是 JSON' },
  { id: 'q-empty', text: JSON.stringify({ text: '   ' }) },
];

// 回调照 index.js 的写法实现（正文走 resolveBottleBody，界面送来的 text 只作兜底）
const onFavorite = ({ action, id, text, nick, fromBottleId }) => {
  if (action === 'remove') {
    const r = bottle.removeFavorite(dataDir, id);
    if (!r.ok) return r;
    return { ok: true, count: r.count };
  }
  let body = String(text || '').trim();
  let nickOut = String(nick || '').trim();
  let originId = String(fromBottleId || '');
  if (!body) {
    const got = bottle.resolveBottleBody(quarantine, id);
    if (!got.ok) return got;
    body = got.text;
    nickOut = nickOut || got.nick;
    originId = originId || String(id);
  }
  const r = bottle.addFavorite(dataDir, { text: body, nick: nickOut, fromBottleId: originId || id });
  if (!r.ok) return r;
  return { ok: true, count: r.count };
};

// 其余接口只求「不被路由挡住」，用桩即可 —— 这个测试只关心 /api/favorite
const stub = () => ({ ok: true });

const srv = await startSettingsServer({
  onFriendPatch: stub,
  onGlobalPatch: stub,
  onReview: stub,
  onBudget: stub,
  onRecall: stub,
  onConfig: stub,
  onPing: stub,
  onAvatar: stub,
  onBottle: stub,
  onPair: stub,
  onUnblock: stub,
  onDailyReply: stub,
  onPrivacy: stub,
  onFavorite,
  getUiHtml: () => '<html><body>stub</body></html>',
  port: 0,
});

const base = `http://127.0.0.1:${srv.port}`;
const favFile = path.join(dataDir, 'favorites.json');

async function post(url, body) {
  const r = await fetch(base + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let j = null;
  try {
    j = await r.json();
  } catch {
    /* 非 JSON 也算一种结果 */
  }
  return { status: r.status, json: j };
}

try {
  // ① add
  const a = await post('/api/favorite', { token: srv.token, action: 'add', id: 'q-ok' });
  ok('add 返回 200', a.status === 200, `status=${a.status}`);
  ok('add 返回 ok:true', !!(a.json && a.json.ok), JSON.stringify(a.json));
  ok('add 返回 count=1', !!(a.json && a.json.count === 1), JSON.stringify(a.json));

  // 落盘真的写了吗（不是只回了句 ok）
  ok('favorites.json 真的写了', fs.existsSync(favFile), favFile);
  const saved = fs.existsSync(favFile) ? JSON.parse(fs.readFileSync(favFile, 'utf8')) : null;
  const items = (saved && saved.favorites) || [];
  ok('落盘里正好 1 条', items.length === 1, `items=${items.length}`);
  ok('存的是快照正文（不是 id 引用）', items[0] && items[0].text === '海上有风，瓶子慢慢漂。', JSON.stringify(items[0]));
  ok('并存了署名', items[0] && items[0].nick === '小澜', JSON.stringify(items[0]));
  ok('存了 fromBottleId', items[0] && items[0].fromBottleId === 'q-ok', JSON.stringify(items[0]));

  // ② 再存一只无名瓶
  const a2 = await post('/api/favorite', { token: srv.token, action: 'add', id: 'q-nonick' });
  ok('第二只也存进去了', !!(a2.json && a2.json.count === 2), JSON.stringify(a2.json));

  // ③ 坏的报文要明确失败，不能塞一条空的进档案
  const bad = await post('/api/favorite', { token: srv.token, action: 'add', id: 'q-broken' });
  ok('坏报文 → 400 且 ok:false', bad.status === 400 && !(bad.json && bad.json.ok), JSON.stringify(bad.json));
  const em = await post('/api/favorite', { token: srv.token, action: 'add', id: 'q-empty' });
  ok('空白正文 → 400 且 ok:false', em.status === 400 && !(em.json && em.json.ok), JSON.stringify(em.json));
  const miss = await post('/api/favorite', { token: srv.token, action: 'add', id: 'q-nope' });
  ok('不存在的 id → 400 且 ok:false', miss.status === 400 && !(miss.json && miss.json.ok), JSON.stringify(miss.json));

  // ④ 编号：还是 2 条（上面三次失败一条都没混进去）
  const still = bottle.loadFavorites(dataDir);
  ok('失败的三次都没有写进档案', still.length === 2, `len=${still.length}`);

  // ⑤ remove
  const rm = await post('/api/favorite', { token: srv.token, action: 'remove', id: 'q-ok' });
  ok('remove 返回 200 + ok', rm.status === 200 && !!(rm.json && rm.json.ok), JSON.stringify(rm.json));
  ok('remove 后 count=1', !!(rm.json && rm.json.count === 1), JSON.stringify(rm.json));
  const after = bottle.loadFavorites(dataDir);
  ok('remove 后文件里只剩另一条', after.length === 1 && after[0].id !== 'q-ok', JSON.stringify(after));
  ok('删掉的那条真的不在了', !after.some((x) => x.id === 'q-ok'));

  const rm2 = await post('/api/favorite', { token: srv.token, action: 'remove', id: 'q-nonick' });
  ok('删到空 → count=0', !!(rm2.json && rm2.json.count === 0), JSON.stringify(rm2.json));

  // ⑥ 令牌闸门
  const noTok = await post('/api/favorite', { action: 'add', id: 'q-ok' });
  ok('不带 token → 403', noTok.status === 403, `status=${noTok.status}`);
  const badTok = await post('/api/favorite', { token: 'wrong-token', action: 'add', id: 'q-ok' });
  ok('token 不对 → 403', badTok.status === 403, `status=${badTok.status}`);
  ok('被挡住的请求没有写进档案', bottle.loadFavorites(dataDir).length === 0);

  // ⑦ 只收 POST
  const g = await fetch(base + '/api/favorite');
  ok('GET /api/favorite → 404', g.status === 404, `status=${g.status}`);

  // ⑧ 回归：长条件动过，隔壁接口不能被误伤
  const friend = await post('/api/friend', { token: srv.token, fp: 'nope', patch: {} });
  ok('/api/friend 仍然能进（不是 404）', friend.status !== 404, `status=${friend.status}`);
  // 界面是 /ui（不是 /）—— 根路径 404 是设计，别拿它当回归断言
  const ui = await fetch(base + '/ui');
  ok('/ui 仍然返回 200', ui.status === 200, `status=${ui.status}`);
  const root = await fetch(base + '/');
  ok('/ 仍然 404（界面只在 /ui）', root.status === 404, `status=${root.status}`);

  // ⑨ resolveBottleBody 的边界
  const r1 = bottle.resolveBottleBody(quarantine, 'q-ok');
  ok('resolveBottleBody 取到正文', r1.ok === true && r1.text === '海上有风，瓶子慢慢漂。', JSON.stringify(r1));
  ok('resolveBottleBody 取到署名', r1.ok === true && r1.nick === '小澜', JSON.stringify(r1));
  const r2 = bottle.resolveBottleBody(quarantine, 'q-broken');
  ok('坏报文 → ok:false', r2.ok === false, JSON.stringify(r2));
  const r3 = bottle.resolveBottleBody(quarantine, 'q-empty');
  ok('空白正文 → ok:false', r3.ok === false, JSON.stringify(r3));
  const r4 = bottle.resolveBottleBody(quarantine, '');
  ok('空 id → ok:false', r4.ok === false, JSON.stringify(r4));
  const r5 = bottle.resolveBottleBody(null, 'q-ok');
  ok('quarantine 是 null → ok:false 不崩', r5.ok === false, JSON.stringify(r5));

  // ⑩ 没有 TTL：把 savedAt 挪到 400 天前，档案还在
  bottle.addFavorite(dataDir, { text: '很久以前存的', fromBottleId: 'q-old' });
  const f = JSON.parse(fs.readFileSync(favFile, 'utf8'));
  f.favorites[0].savedAt = Date.now() - 400 * 86400_000;
  fs.writeFileSync(favFile, JSON.stringify(f), 'utf8');
  const old = bottle.loadFavorites(dataDir);
  ok('★ 400 天后档案还在（没有 TTL）', old.length === 1 && old[0].text === '很久以前存的', JSON.stringify(old));
} finally {
  srv.close();
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* Windows 句柄偶尔还开着 */
  }
}

console.log('');
if (fail) {
  console.log(`结果：${pass} 通过，${fail} 失败`);
  for (const f of fails) console.log('  · ' + f);
  process.exit(1);
}
console.log(`结果：${pass} 通过，0 失败`);
