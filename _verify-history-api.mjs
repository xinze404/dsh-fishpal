// 端到端：真的起一个本机服务，真发 POST 到 /api/bottlehistory，
// 然后**回磁盘看文件**（不是看接口返回的 ok —— 那只能证明它说了 ok）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startSettingsServer } from './lib/localserver.js';
import * as H from './lib/bottle-history.js';

let pass = 0, fail = 0;
function ck(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-hist-'));
const file = path.join(dir, 'bottle-history.json');

// 起手四条：b1 有回信 + 收藏，b2 没回信，b3 没回信；s1 是我自己丢出去的
H.recordBottle(dir, { bottleId: 'b1', text: '第一只瓶子' });
H.recordBottle(dir, { bottleId: 'b2', text: '第二只瓶子' });
H.recordBottle(dir, { bottleId: 'b3', text: '第三只瓶子' });
H.recordSent(dir, { bottleId: 's1', text: '我丢出去的那只' });
H.attachReply(dir, { bottleId: 'b1', text: '这是我回它的信' });
H.setFavorite(dir, 'b1', true);

const srv = await startSettingsServer({
  // 只有这个是强制的；别的一律不传 = 那些接口明确 503，跟本次验证无关
  onFriendPatch: () => ({ ok: true }),
  getUiHtml: () => '<html><body>stub</body></html>',
  port: 0,
  // ⚠️ 这个桩必须跟 lib/index.js 里的 onBottleHistory **同签名**，
  //   否则「方向有没有透传」这件事在这里永远测不到（桩吃什么都不影响结果）。
  onBottleHistory: ({ action, id, on, keepFavorites, direction }) => {
    if (action === 'favorite') return H.setFavorite(dir, id, on === true);
    if (action === 'delete') return H.deleteItem(dir, id);
    const r = H.clearHistory(dir, {
      keepFavorites: keepFavorites !== false,
      direction: direction === 'in' || direction === 'out' ? direction : '',
    });
    return { ...r, stats: H.stats(dir) };
  },
});

const base = 'http://127.0.0.1:' + srv.port + '/api/bottlehistory';
async function post(body) {
  const r = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: srv.token, ...body }),
  });
  return { status: r.status, json: await r.json() };
}
function disk() {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

try {
  // 0. 令牌不对必须被挡
  const bad = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'wrong', action: 'clear' }),
  });
  ck('令牌不对被挡（403）', bad.status === 403);
  ck('令牌不对时文件没动', disk().items.length === 4);

  // 1. 不认识的动作被挡
  const badAct = await post({ action: 'drop_everything' });
  ck('不认识的动作被挡（400）', badAct.status === 400 && badAct.json.ok === false);

  // 2. 收藏
  const fav = await post({ action: 'favorite', id: 'b2', on: true });
  ck('收藏 b2 返回 ok', fav.json.ok === true && fav.json.favorited === true);
  ck('磁盘上 b2 真的 favorited=true', disk().items.find((x) => x.id === 'b2').favorited === true);

  // 3. 取消收藏
  const unfav = await post({ action: 'favorite', id: 'b2', on: false });
  ck('取消收藏 b2', unfav.json.ok === true && unfav.json.favorited === false);
  ck('磁盘上 b2 真的变回 false', disk().items.find((x) => x.id === 'b2').favorited === false);

  // 4. 删一条
  const del = await post({ action: 'delete', id: 'b3' });
  ck('删 b3 返回 ok', del.json.ok === true);
  const afterDel = disk().items;
  ck('磁盘上 b3 真的没了', !afterDel.some((x) => x.id === 'b3'));
  ck('删完还剩 b1 / b2', afterDel.filter((x) => ['b1', 'b2'].includes(x.id)).length === 2, 'n=' + afterDel.length);

  // 4b. ★ 只清「丢出去的」——「收到的」必须**一条都不少**
  //     （用户：「当然这个也是可以删的」+「两个展览馆」= 各清各的）
  const inBefore = disk().items.filter((x) => (x.direction || 'in') === 'in').length;
  const clrOut = await post({ action: 'clear', keepFavorites: true, direction: 'out' });
  ck('只清 out 返回 ok', clrOut.json.ok === true);
  ck('磁盘上 s1（丢出去的）真的没了', !disk().items.some((x) => x.id === 's1'));
  const inAfter = disk().items.filter((x) => (x.direction || 'in') === 'in').length;
  ck('清 out 之后「收的」一条没少', inAfter === inBefore, inBefore + ' → ' + inAfter);

  // 5. 删不存在的 → 400，不能假装成功
  const del2 = await post({ action: 'delete', id: 'nope' });
  ck('删不存在的返回 400（不假成功）', del2.status === 400 && del2.json.ok === false);

  // 6. 全删，收藏的留下
  const clr = await post({ action: 'clear', keepFavorites: true });
  ck('全删返回 ok', clr.json.ok === true);
  const afterClear = disk().items;
  ck('全删之后只剩收藏的 b1', afterClear.length === 1 && afterClear[0].id === 'b1', JSON.stringify(afterClear.map((x) => x.id)));
  ck('留着的 b1 回信还在', afterClear[0].reply && afterClear[0].reply.text === '这是我回它的信');

  // 7. 全删（不保留收藏）—— 脚本才用，但也要能跑
  const clr2 = await post({ action: 'clear', keepFavorites: false });
  ck('keepFavorites=false 时全清空', clr2.json.ok === true && disk().items.length === 0);

  // 8. 没有 id 的 favorite / delete 要挡
  const noId = await post({ action: 'favorite' });
  ck('favorite 不给 id 被挡（400）', noId.status === 400);
} finally {
  srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
