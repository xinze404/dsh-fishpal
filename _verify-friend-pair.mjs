/**
 * 配对 → 好友列表 的验收（2026-11-28 加）。
 *
 * ★ 为什么单开一个：`config.peerFp`（当前通信对象）和 `friends.json`（好友列表）
 *   是两套数据。曾经 `fishpal_pair` 只写前者，结果面板/信任级别/隐私清单全对着
 *   一条**旧记录**，真正在用的那条不在列表里 —— 而且不报错，只是安静地不对。
 *
 * 这里守三条：
 *   ① 不存在的 fp 会被 upsert 出来（不是"静默丢弃"）
 *   ② 重复登记是幂等的（不会长出第二条）
 *   ③ 再次登记**不覆盖**已经设好的隐私清单（patch 语义，不是整条替换）
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-friend-'));
process.env.FISHPAL_HOME = HOME;
process.env.FISHPAL_PORT = '0';

const here = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
function ok(label, cond, extra) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${label}${extra ? '  → ' + extra : ''}`);
  }
}

const friends = await import('./lib/friends.js');

const FP = 'fp_0123456789abcdef0123456789abcdef';

console.log('— 不存在的 fp 会被登记出来 —');
{
  const before = friends.listFriends({ includeHidden: true });
  ok('初始列表是空的', before.length === 0, `实际 ${before.length} 条`);

  const r = friends.updateFriend(FP, {
    trustLevel: 'trusted',
    level: 'advise',
    pinned: true,
  });
  ok('updateFriend 返回 ok', r && r.ok === true, JSON.stringify(r));

  const after = friends.listFriends({ includeHidden: true });
  ok('列表里出现了这一条', after.length === 1, `实际 ${after.length} 条`);
  ok('fp 对得上', after[0]?.fp === FP, String(after[0]?.fp));
  ok('信任级别是 trusted', after[0]?.trustLevel === 'trusted', String(after[0]?.trustLevel));
  ok('档位是 advise', after[0]?.level === 'advise', String(after[0]?.level));
  ok('置顶了', after[0]?.pinned === true);
}

console.log('');
console.log('— 重复登记是幂等的 —');
{
  friends.updateFriend(FP, { trustLevel: 'trusted', level: 'advise', pinned: true });
  friends.updateFriend(FP, { trustLevel: 'trusted', level: 'advise', pinned: true });
  const list = friends.listFriends({ includeHidden: true });
  ok('还是一条约', list.filter((e) => e.fp === FP).length === 1, `实际 ${list.length} 条`);
}

console.log('');
console.log('— 再次登记不覆盖已有隐私清单 —');
{
  friends.updateFriend(FP, { privacyList: ['色色', '真名'] });
  const mid = friends.readFriend(FP);
  ok('隐私清单被设进去了', mid.privacyList.length === 2, JSON.stringify(mid.privacyList));

  // 模拟再配一次对：只传信任/档位，不传 privacyList
  friends.updateFriend(FP, { trustLevel: 'trusted', level: 'advise', pinned: true });
  const after = friends.readFriend(FP);
  ok(
    '隐私清单没被清空',
    Array.isArray(after.privacyList) && after.privacyList.length === 2,
    JSON.stringify(after.privacyList),
  );
}

console.log('');
console.log('— 落盘了，不是只在内存里 —');
{
  const file = path.join(HOME, 'friends.json');
  ok('friends.json 存在', fs.existsSync(file));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok('磁盘上有这条 fp', Object.prototype.hasOwnProperty.call(raw.peers ?? {}, FP));
}

console.log('');
console.log('— 配对判据只看密钥，不看名字 —');
{
  // ★ 2026-11-28 修的第二个 bug：diag 里原来写的是 `!!(cfg.peerFp && cfg.peer)`，
  //   要求对面有**名字**才算配对。可 peerName 是可选的 —— 不填就一直报「还没配对」，
  //   连带着把「连接」那项也降级成 warn。配没配对由 isPaired 说了算。
  const cfgMod = await import('./lib/config.js');
  const isPaired = cfgMod.isPaired;

  ok(
    '有 fp + 两个公钥、没有名字 → 算配对',
    isPaired({ peerFp: 'fp_x', peerSigningPub: 'a', peerExchangePub: 'b' }) === true,
  );
  ok(
    '有名字但没公钥 → 不算配对',
    isPaired({ peer: 'fish', peerFp: 'fp_x' }) === false,
  );
  ok('空对象不算配对', isPaired({}) === false);
  ok('null 不炸且不算配对', isPaired(null) === false);
}

console.log('');
console.log('— 非法输入不炸 —');
{
  const r1 = friends.updateFriend('not-a-fp', { pinned: true });
  ok("'not-a-fp' 被拒且不抛错", r1 && r1.ok === false, JSON.stringify(r1));

  const r2 = friends.updateFriend(FP, { 不存在的字段: 1 });
  ok('未知字段被拒且不抛错', r2 && r2.ok === false, JSON.stringify(r2));
}

console.log('');
console.log('— 配对只登记、不授权（朋友指出的设计问题）—');
{
  // ★ 2026-11-28：最初 rememberPairedFriend 顺手写了 trustLevel:'trusted' + level:'advise'，
  //   把「配对」和「开门」捆成一步。那是越界的 ——
  //   配对证明的只是「对面握着那把私钥」（SAS 核过），不证明对面是谁。
  //   自动 trusted 等于配对那一刻就拆了保护模式，用户再没有
  //   「让第一条消息先进隔离区看一眼」的机会。
  //   所以现在只传 { pinned: true }。这里守住：只登记的话，默认必须是陌生人。
  const NEW_FP = 'fp_fedcba9876543210fedcba9876543210';

  // 模拟 rememberPairedFriend 现在的调用形状
  friends.updateFriend(NEW_FP, { pinned: true });

  const entry = friends.readFriend(NEW_FP);
  ok('登记后默认是 stranger（保护模式 ON）', entry.trustLevel === 'stranger', String(entry.trustLevel));
  ok('档位没被强设（跟随全局）', entry.level === null, String(entry.level));
  ok('置顶还是生效了', entry.pinned === true);

  const guard = await import('./lib/guard.js');
  ok(
    '保护模式确实是开的',
    guard.guardModeOn({ peers: { [NEW_FP]: {} } }, NEW_FP) === true,
  );
  ok(
    '查得到这条（不是只在 config 里）',
    friends.listFriends({ includeHidden: true }).some((f) => f.fp === NEW_FP),
  );
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);

fs.rmSync(HOME, { recursive: true, force: true });
process.exit(fail > 0 ? 1 : 0);
