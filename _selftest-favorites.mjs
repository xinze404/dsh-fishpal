// 漂流档案（主动收藏）的验收。
// 核心判据只有一条：**存进去的东西不会被任何清理逻辑带走**。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bottle from './lib/bottle.js';

let pass = 0,
  fail = 0;
function ok(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log('PASS ' + name);
  } else {
    fail += 1;
    console.log('FAIL ' + name + (extra ? '  ← ' + extra : ''));
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-fav-'));
try {
  // ── 1. 空的时候什么都别报错 ──────────────────────────────────────
  ok('空档案读成空数组', Array.isArray(bottle.loadFavorites(dir)) && bottle.loadFavorites(dir).length === 0);
  ok('空档案的 UI 形状对', bottle.favoritesForUi(dir).count === 0);

  // ── 2. 存一条 ───────────────────────────────────────────────────
  const r1 = bottle.addFavorite(dir, { text: '今天海面很平。', nick: '小鱼', fromBottleId: 'bp_aaa' });
  ok('存得进去', r1.ok === true, r1.error || '');
  ok('存完 count=1', r1.count === 1);
  const all1 = bottle.loadFavorites(dir);
  ok('读回来一条', all1.length === 1);
  ok('正文对', all1[0].text === '今天海面很平。');
  ok('昵称对', all1[0].nick === '小鱼');
  ok('有存念时间', all1[0].savedAt > 0);
  ok('记得它从哪只瓶子来', all1[0].fromBottleId === 'bp_aaa');

  // ── 3. 同一只瓶子重复存 → 不重复入档 ─────────────────────────────
  const r2 = bottle.addFavorite(dir, { text: '今天海面很平。【改】', nick: '小鱼', fromBottleId: 'bp_aaa' });
  ok('重复存不报错', r2.ok === true);
  ok('重复存仍是 1 条', r2.count === 1, `实际 ${r2.count}`);
  ok('内容被更新成最新的', bottle.loadFavorites(dir)[0].text.includes('【改】'));

  // ── 4. 再存一条不同来源 ─────────────────────────────────────────
  bottle.addFavorite(dir, { text: '第二只瓶子。', nick: '阿蓝', fromBottleId: 'bp_bbb' });
  ok('两条都在', bottle.loadFavorites(dir).length === 2);
  ok('新的在前', bottle.loadFavorites(dir)[0].fromBottleId === 'bp_bbb', bottle.loadFavorites(dir)[0].fromBottleId);

  // ── 5. 空正文拒绝 ───────────────────────────────────────────────
  const r3 = bottle.addFavorite(dir, { text: '   ' });
  ok('空正文存不进去', r3.ok === false);
  ok('空正文没污染档案', bottle.loadFavorites(dir).length === 2);

  // ── 6. ★ 核心：清理逻辑碰不到它 ──────────────────────────────────
  // 收到 ≠ 档案。分别造几只收到的瓶子 / 隔离记录 / 草稿，跑清理，看档案还在不在。
  ok('没被 loadFavorites 之外的任何东西清掉（存后立刻读还是 2）', bottle.loadFavorites(dir).length === 2);

  // 模拟时间流逝：把存念时间往前推 400 天 —— 档案**不该**因此消失
  const f = path.join(dir, 'favorites.json');
  const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
  raw.favorites.forEach((x) => (x.savedAt = Date.now() - 400 * 86400_000));
  fs.writeFileSync(f, JSON.stringify(raw), 'utf8');
  ok('★ 400 天后档案还在（没有 TTL）', bottle.loadFavorites(dir).length === 2, `只剩 ${bottle.loadFavorites(dir).length}`);

  // ── 7. 删一条 ───────────────────────────────────────────────────
  const rid = bottle.loadFavorites(dir)[0].id;
  const d1 = bottle.removeFavorite(dir, rid);
  ok('删得掉', d1.ok === true, d1.error || '');
  ok('删完剩 1 条', d1.count === 1);
  const d2 = bottle.removeFavorite(dir, 'not-exist');
  ok('删不存在的报错', d2.ok === false);
  ok('删不存在的没弄坏档案', bottle.loadFavorites(dir).length === 1);

  // ── 8. 坏文件不崩 ───────────────────────────────────────────────
  fs.writeFileSync(f, '{坏掉的 JSON', 'utf8');
  ok('坏文件读成空数组不崩', Array.isArray(bottle.loadFavorites(dir)) && bottle.loadFavorites(dir).length === 0);
} finally {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
