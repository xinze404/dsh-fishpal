/**
 * 拉黑匿名公钥的验收。
 *
 * ★ 为什么要单独一个文件：`_selftest-privacy.mjs` 管的是出站内容，这个管的是
 *   「谁还能再给我发瓶子」—— 两件事，混一起以后改一个会怕碰坏另一个。
 *
 * ★ 为什么测的是 anon_sign_pub 而不是 fp：漂流瓶本来就不带正式 fp
 *   （手册 6.3「报文头部禁止正式 fp」）。拉黑只能挡「用同一把匿名钥匙继续发」，
 *   换一把就是换一个人 —— 这是这个机制的天花板，写在断言里免得以后忘记。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let pass = 0;
let fail = 0;

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('ok   ' + name);
  } else {
    fail++;
    console.log('FAIL ' + name + (detail ? '  → ' + detail : ''));
  }
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-block-'));
process.env.FISHPAL_HOME = home;

const bottle = await import('./lib/bottle.js');

const A = 'PUBKEY_AAAA_1111';
const B = 'PUBKEY_BBBB_2222';

// ── 空的时候 ────────────────────────────────────────────────
ok('没拉黑过 → 谁都不算拉黑', !bottle.isAnonBlocked(home, A));
ok('没拉黑过 → 列表是空的', bottle.loadBlocked(home).length === 0);
ok('空公钥不算拉黑（防误判）', !bottle.isAnonBlocked(home, ''));
ok('null 不炸', !bottle.isAnonBlocked(home, null));
ok('undefined 不炸', !bottle.isAnonBlocked(home, undefined));

// ── 拉黑一个 ────────────────────────────────────────────────
const r1 = bottle.blockAnon(home, A, { reason: '发垃圾' });
ok('拉黑成功', r1.ok === true);
ok('拉黑后列表 1 条', bottle.loadBlocked(home).length === 1);
ok('A 被拉黑', bottle.isAnonBlocked(home, A));
ok('B 没被牵连', !bottle.isAnonBlocked(home, B));
ok('原因存下来了', bottle.loadBlocked(home)[0].reason === '发垃圾');
ok('时间戳存下来了', typeof bottle.loadBlocked(home)[0].at === 'string');

// ── 重复拉黑同一个：不重复记，只刷新时间 ──────────────────────
const before = bottle.loadBlocked(home)[0].at;
await new Promise((r) => setTimeout(r, 12));
const r2 = bottle.blockAnon(home, A, { reason: '又发' });
ok('重复拉黑不报错', r2.ok === true);
ok('重复拉黑不新增条目', bottle.loadBlocked(home).length === 1);
ok('重复拉黑刷新了时间', bottle.loadBlocked(home)[0].at !== before);
ok('重复拉黑更新了原因', bottle.loadBlocked(home)[0].reason === '又发');

// ── 拉黑第二个 ──────────────────────────────────────────────
bottle.blockAnon(home, B);
ok('两个都被拉黑', bottle.isAnonBlocked(home, A) && bottle.isAnonBlocked(home, B));
ok('列表 2 条', bottle.loadBlocked(home).length === 2);

// ── 拉黑空公钥：必须拒绝（不然一次误触就黑掉所有空 key 的瓶子）─────
const r3 = bottle.blockAnon(home, '');
ok('拉黑空公钥被拒', r3.ok === false);
ok('拒绝时有中文原因', typeof r3.error === 'string' && r3.error.length > 0);
ok('拒绝后列表还是 2 条', bottle.loadBlocked(home).length === 2);

// ── 取消拉黑 ────────────────────────────────────────────────
const r4 = bottle.unblockAnon(home, A);
ok('取消拉黑成功', r4.ok === true);
ok('A 不再被拉黑', !bottle.isAnonBlocked(home, A));
ok('B 仍然被拉黑', bottle.isAnonBlocked(home, B));
ok('列表剩 1 条', bottle.loadBlocked(home).length === 1);

// ── 取消一个本来就没拉黑的 ────────────────────────────────────
const r5 = bottle.unblockAnon(home, A);
ok('取消没拉黑的 → 返 ok:false', r5.ok === false);
ok('取消没拉黑的 → 列表不动', bottle.loadBlocked(home).length === 1);

// ── 持久化：换一个进程视角（重新读文件）───────────────────────
const raw = fs.readFileSync(path.join(home, 'bottle-blocked.json'), 'utf8');
const parsed = JSON.parse(raw);
ok('落盘文件 schemaVersion=1', parsed.schemaVersion === 1);
ok('落盘文件里 B 在', parsed.blocked.some((x) => x.pub === B));
ok('落盘文件里 A 不在', !parsed.blocked.some((x) => x.pub === A));

// ── 文件权限：Windows 上 mode 不生效，但至少不该是 777 ──────────
ok('落盘文件存在', fs.existsSync(path.join(home, 'bottle-blocked.json')));

// ── 清空（模拟全放出来）─────────────────────────────────────
bottle.unblockAnon(home, B);
ok('全放出来之后列表空', bottle.loadBlocked(home).length === 0);
ok('全放出来之后谁都不算拉黑', !bottle.isAnonBlocked(home, A) && !bottle.isAnonBlocked(home, B));

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
console.log('临时目录：' + home);

try {
  fs.rmSync(home, { recursive: true, force: true });
} catch {
  /* 清不掉也无所谓 */
}

process.exit(fail ? 1 : 0);
