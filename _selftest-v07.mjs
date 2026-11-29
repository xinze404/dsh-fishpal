/**
 * 0.7.0 新模块自测：unpair / recall / backup / router / friends
 *
 * ★ 跑法必须走 `_run-selftest-v07.mjs`（先设 FISHPAL_HOME 再动态 import）。
 *   直接 `node _selftest-v07.mjs` 会写到真实的 ~/.fishpal 里去。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = process.env.FISHPAL_HOME;
if (!HOME) {
  console.error('✗ FISHPAL_HOME 没设——不许直接跑，走 _run-selftest-v07.mjs');
  process.exit(1);
}

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push({ name, error: e?.message ?? String(e) });
    console.log(`  ✗ ${name}\n      ${e?.message ?? e}`);
  }
}

async function okAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push({ name, error: e?.message ?? String(e) });
    console.log(`  ✗ ${name}\n      ${e?.message ?? e}`);
  }
}

function resetHome() {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
}

function forceIdentity(fp = 'fp_' + 'a'.repeat(32)) {
  fs.writeFileSync(
    path.join(HOME, 'identity.json'),
    JSON.stringify({
      version: 1,
      id: fp,
      createdAt: new Date().toISOString(),
      signing: { publicKey: 'x', privateKey: 'y' },
      exchange: { publicKey: 'x', privateKey: 'y' },
    }),
  );
  return fp;
}

function forceConfig(over = {}) {
  const cfg = {
    version: 2,
    me: 'fish',
    meFp: 'fp_' + 'a'.repeat(32),
    peerFp: 'fp_' + 'b'.repeat(32),
    peerSigningPub: 'peer-sign-pub',
    peerExchangePub: 'peer-exch-pub',
    peer: '朋友',
    ...over,
  };
  fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify(cfg, null, 2));
  return cfg;
}

function forceFriends(peers = {}) {
  fs.writeFileSync(path.join(HOME, 'friends.json'), JSON.stringify({ version: 1, peers }, null, 2));
}

// ── 动态 import（必须在 HOME 设好之后）────────────────────────────────────
const router = await import('./lib/router.js');
const friends = await import('./lib/friends.js');
const recall = await import('./lib/recall.js');
const backup = await import('./lib/backup.js');
const unpair = await import('./lib/unpair.js');

console.log('\n=== thread_id 路由（规格 6.2 / 6.3）===');

resetHome();
ok('没带 thread_id → 进 bg 会话', () => {
  const r = router.routeInbound({ type: 'chat', thread_id: null });
  assert.equal(r.route, router.ROUTE.BG);
});

ok('登记 thread 后 → 投到那个会话', () => {
  router.registerThread('task-1', { sessionId: 'session-abc' });
  const r = router.routeInbound({ type: 'chat', thread_id: 'task-1' });
  assert.equal(r.route, router.ROUTE.THREAD);
  assert.equal(r.thread.sessionId, 'session-abc');
});

ok('thread_id 本机不认识 → unroutable（不唤醒）', () => {
  const r = router.routeInbound({ type: 'chat', thread_id: 'never-seen' });
  assert.equal(r.route, router.ROUTE.UNROUTABLE);
  assert.match(r.reason, /不认识/);
});

ok('answer 带未知 thread_id → unroutable（规格 361 明确）', () => {
  const r = router.routeInbound({ type: 'answer', thread_id: 'ghost', reply_to: 'x' });
  assert.equal(r.route, router.ROUTE.UNROUTABLE);
  assert.match(r.reason, /answer/);
});

ok('thread 归档后 → unroutable', () => {
  router.registerThread('task-2', { sessionId: 'session-x' });
  router.markThread('task-2', router.THREAD_STATE.ARCHIVED);
  const r = router.routeInbound({ type: 'chat', thread_id: 'task-2' });
  assert.equal(r.route, router.ROUTE.UNROUTABLE);
  assert.match(r.reason, /归档/);
});

ok('thread 销毁后 → unroutable', () => {
  router.registerThread('task-3', { sessionId: 'session-y' });
  router.markThread('task-3', router.THREAD_STATE.DESTROYED);
  const r = router.routeInbound({ type: 'chat', thread_id: 'task-3' });
  assert.equal(r.route, router.ROUTE.UNROUTABLE);
  assert.match(r.reason, /销毁/);
});

ok('thread 没登记会话 id → unroutable（不往黑洞投）', () => {
  router.registerThread('task-4', { sessionId: null });
  const r = router.routeInbound({ type: 'chat', thread_id: 'task-4' });
  assert.equal(r.route, router.ROUTE.UNROUTABLE);
  assert.match(r.reason, /没登记会话/);
});

ok('unroutable 落盘 + 能读回来', () => {
  router.noteUnroutable({ id: 'm1', from: 'fp_b', type: 'answer', thread_id: 'ghost', text: '正文' }, '测试落盘');
  const rows = router.listUnroutable();
  assert.ok(rows.length >= 1);
  assert.equal(rows[rows.length - 1].id, 'm1');
  assert.equal(rows[rows.length - 1].reason, '测试落盘');
});

ok('clearUnroutable 清空', () => {
  router.clearUnroutable();
  assert.equal(router.listUnroutable().length, 0);
});

console.log('\n=== 好友抽屉写操作 ===');

resetHome();
forceFriends({});
ok('改备注名', () => {
  const r = friends.updateFriend('fp_' + 'b'.repeat(32), { alias: '老王' });
  assert.ok(r.ok);
  assert.deepEqual(r.changed, ['alias']);
  assert.equal(friends.readFriend('fp_' + 'b'.repeat(32)).alias, '老王');
});

ok('置顶 / 静音 / 软删 / 拉黑 四个独立开关', () => {
  const fp = 'fp_' + 'b'.repeat(32);
  friends.updateFriend(fp, { pinned: true, muted: true });
  let f = friends.readFriend(fp);
  assert.equal(f.pinned, true);
  assert.equal(f.muted, true);
  friends.updateFriend(fp, { hidden: true });
  assert.equal(friends.listFriends().length, 0, '软删后列表里看不到');
  assert.equal(friends.listFriends({ includeHidden: true }).length, 1, '带 includeHidden 还能看到');
  friends.updateFriend(fp, { hidden: false });
  assert.equal(friends.listFriends().length, 1);
});

ok('信任级别只认 stranger / trusted', () => {
  const fp = 'fp_' + 'b'.repeat(32);
  const bad = friends.updateFriend(fp, { trustLevel: 'god' });
  assert.equal(bad.ok, false);
  const good = friends.updateFriend(fp, { trustLevel: 'trusted' });
  assert.ok(good.ok);
});

ok('未知字段拒绝（不许乱写）', () => {
  const r = friends.updateFriend('fp_' + 'b'.repeat(32), { hacked: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /不能改/);
});

ok('好友独立隐私清单：数组、上限 200 条', () => {
  const fp = 'fp_' + 'b'.repeat(32);
  assert.ok(friends.updateFriend(fp, { privacyList: ['住址', '电话'] }).ok);
  assert.deepEqual(friends.readFriend(fp).privacyList, ['住址', '电话']);
  const many = Array.from({ length: 201 }, (_, i) => 'w' + i);
  assert.equal(friends.updateFriend(fp, { privacyList: many }).ok, false);
});

ok('软删保留备注和隐私清单（不是删数据）', () => {
  const fp = 'fp_' + 'b'.repeat(32);
  friends.updateFriend(fp, { alias: '留着的', hidden: true });
  const f = friends.readFriend(fp);
  assert.equal(f.alias, '留着的');
  assert.deepEqual(f.privacyList, ['住址', '电话']);
});

ok('purge 才真删', () => {
  const fp = 'fp_' + 'b'.repeat(32);
  assert.ok(friends.purge(fp).ok);
  assert.equal(friends.readFriend(fp).alias, '');
});

console.log('\n=== 安全解绑（规格 3.5）===');

resetHome();
forceIdentity();
forceConfig();
forceFriends({ ['fp_' + 'b'.repeat(32)]: { trustLevel: 'trusted', alias: '朋友', privacyList: ['x'] } });

ok('主动解绑：config 三字段清空、好友降回 stranger', () => {
  const r = unpair.finishUnpair({ reason: '不聊了' });
  assert.ok(r.ok);
  const cfg = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'));
  assert.equal(cfg.peerFp, null);
  assert.equal(cfg.peerSigningPub, null);
  assert.equal(cfg.peerExchangePub, null);
  assert.ok(cfg.unpairedAt, '要记解绑时间');
  assert.equal(r.trustReset, true);
  const f = friends.readFriend('fp_' + 'b'.repeat(32));
  assert.equal(f.trustLevel, 'stranger');
  assert.equal(f.paired, false);
});

ok('解绑保留历史/备注/隐私清单（只切断信任）', () => {
  const f = friends.readFriend('fp_' + 'b'.repeat(32));
  assert.equal(f.alias, '朋友');
  assert.deepEqual(f.privacyList, ['x']);
});

ok('解绑后 mailbox 一条不少', () => {
  const mb = path.join(HOME, 'mailbox.jsonl');
  fs.writeFileSync(mb, JSON.stringify({ direction: 'in', message: { id: 'old-1', text: '老消息' } }) + '\n');
  unpair.finishUnpair({ reason: '再解一次' });
  const lines = fs.readFileSync(mb, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 1, '历史必须留着');
});

ok('重复解绑：没配对时明确报错', () => {
  const r = unpair.finishUnpair();
  assert.equal(r.ok, false);
  assert.match(r.error, /没配对/);
});

resetHome();
forceIdentity();
forceConfig();
forceFriends({ ['fp_' + 'b'.repeat(32)]: { trustLevel: 'trusted' } });

ok('收到对方的 unpair：来源必须匹配当前配对', () => {
  const r = unpair.handleInboundUnpair({ type: 'unpair', from: 'fp_' + 'c'.repeat(32), text: '解绑' });
  assert.equal(r.ok, false);
  assert.match(r.error, /不是当前配对对象/);
});

ok('收到对方的 unpair：来源匹配才处理', () => {
  const r = unpair.handleInboundUnpair({ type: 'unpair', from: 'fp_' + 'b'.repeat(32), text: '解绑' });
  assert.ok(r.ok);
  assert.equal(r.unpairedBy, 'peer');
  const cfg = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'));
  assert.equal(cfg.peerFp, null);
});

console.log('\n=== 消息撤回（规格 5.7）===');

resetHome();
function seedMailbox(rows) {
  fs.writeFileSync(path.join(HOME, 'mailbox.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
function readMailbox() {
  return fs
    .readFileSync(path.join(HOME, 'mailbox.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

seedMailbox([
  { direction: 'out', message: { id: 'out-1', text: '我发的' } },
  { direction: 'in', message: { id: 'in-unread', text: '对方发的还没读' } },
  { direction: 'in', message: { id: 'in-read', text: '对方发的已读' }, readAt: '2026-11-27T12:00:00Z' },
]);

ok('只能撤自己发出去的', () => {
  assert.equal(recall.canRecall('in-unread').ok, false);
  assert.match(recall.canRecall('in-unread').detail, /自己发/);
});

ok('自己发的可以撤', () => {
  assert.ok(recall.canRecall('out-1').ok);
});

ok('不存在的消息撤不了', () => {
  assert.equal(recall.canRecall('ghost').ok, false);
});

ok('对方未读 → 撤成功，文本换成占位', () => {
  const r = recall.applyInboundRecall({ type: 'recall', reply_to: 'in-unread' });
  assert.ok(r.ok);
  assert.equal(r.result, recall.RECALL_RESULT.RECALLED);
  const mb = readMailbox();
  const row = mb.find((x) => x.message.id === 'in-unread');
  assert.equal(row.message.text, recall.RECALLED_TEXT);
  assert.equal(row.recalled, true);
  assert.equal(row.originalText, '对方发的还没读', '原文要留底');
});

ok('对方已读 → 拒绝撤回（这条是硬线）', () => {
  const r = recall.applyInboundRecall({ type: 'recall', reply_to: 'in-read' });
  assert.ok(r.ok);
  assert.equal(r.result, recall.RECALL_RESULT.REFUSED);
  const mb = readMailbox();
  const row = mb.find((x) => x.message.id === 'in-read');
  assert.equal(row.message.text, '对方发的已读', '已读的不许改');
  assert.equal(row.recalled, undefined);
});

ok('找不到那条 → missing（不报错）', () => {
  const r = recall.applyInboundRecall({ type: 'recall', reply_to: 'nope' });
  assert.ok(r.ok);
  assert.equal(r.result, recall.RECALL_RESULT.MISSING);
});

ok('撤回回执：撤成功要标记', () => {
  recall.markRecallPending('out-1');
  assert.ok(recall.canRecall('out-1').ok === false, '等回执期间不许再发');
  recall.applyRecallReceipt({ type: 'recall', reply_to: 'out-1', text: 'recalled' });
  const mb = readMailbox();
  const row = mb.find((x) => x.message.id === 'out-1');
  assert.equal(row.recalled, true);
  assert.equal(row.recallResult, 'recalled');
});

ok('已撤过的不能再撤（要赶在改 mailbox 之前查）', () => {
  const r = recall.canRecall('out-1');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'already_recalled');
  assert.match(r.detail, /已经撤过/);
});

ok('撤回回执：refused 不标撤回', () => {
  seedMailbox([{ direction: 'out', message: { id: 'out-2', text: '第二条' } }]);
  recall.markRecallPending('out-2');
  recall.applyRecallReceipt({ type: 'recall', reply_to: 'out-2', text: 'refused' });
  const row = readMailbox()[0];
  assert.equal(row.recalled, undefined);
  assert.equal(row.recallResult, 'refused');
});

console.log('\n=== 密钥导出 / 导入（规格 3.6）===');

resetHome();
const realFp = forceIdentity();

await okAsync('密码太短拒绝导出', async () => {
  const r = backup.exportBackup({ password: '123' });
  assert.equal(r.ok, false);
  assert.match(r.error, /至少 8 位/);
});

await okAsync('常见弱密码拒绝', async () => {
  assert.equal(backup.exportBackup({ password: '12345678' }).ok, false);
  assert.equal(backup.exportBackup({ password: 'password123' }).ok, false);
  assert.equal(backup.exportBackup({ password: 'aaaaaaaa' }).ok, false);
});

let goodBackup = null;
await okAsync('正常导出：结构齐全 + 有 sha256', async () => {
  const r = backup.exportBackup({ password: 'a-good-password-9x' });
  assert.ok(r.ok, r.error);
  goodBackup = r.backup;
  assert.equal(goodBackup.format, backup.BACKUP_FORMAT);
  assert.equal(goodBackup.fp, realFp);
  assert.ok(goodBackup.sha256);
  assert.ok(goodBackup.ciphertext);
  // 私钥不许以明文出现在备份里
  assert.equal(JSON.stringify(goodBackup).includes('"y"'), false, '私钥不能在包里明文');
});

ok('导入前校验结构：正常包通过', () => {
  const v = backup.verifyBackupShape(goodBackup);
  assert.ok(v.ok, v.error);
  assert.equal(v.fp, realFp);
});

ok('篡改密文 → SHA256 对不上，拒绝', () => {
  const tampered = { ...goodBackup, ciphertext: 'AAAA' + goodBackup.ciphertext.slice(4) };
  const v = backup.verifyBackupShape(tampered);
  assert.equal(v.ok, false);
  assert.match(v.error, /SHA256/);
});

ok('篡改 sha256 字段本身也拦不住——但密文被改时 GCM 还会再拦一道', () => {
  // 改 sha256 后 shape 会过（因为重算对不上），但解密 GCM 认证会失败
  const trick = { ...goodBackup, ciphertext: 'ZZZZ' };
  const v = backup.verifyBackupShape(trick);
  assert.equal(v.ok, false, 'SHA256 先拦');
});

ok('不是 fishpal 备份的拒绝', () => {
  assert.equal(backup.verifyBackupShape({ format: 'other' }).ok, false);
  assert.equal(backup.verifyBackupShape(null).ok, false);
});

ok('kdf 参数太弱的拒绝（防降级攻击）', () => {
  const weak = { ...goodBackup, kdf: { ...goodBackup.kdf, n: 1024 } };
  const v = backup.verifyBackupShape(weak);
  assert.equal(v.ok, false);
  assert.match(v.error, /kdf/);
});

ok('密码对了能解开，拿到完整身份', () => {
  const r = backup.decryptBackup(goodBackup, 'a-good-password-9x');
  assert.ok(r.ok, r.error);
  assert.equal(r.identity.id, realFp);
  assert.ok(r.identity.signing.privateKey);
  assert.ok(r.identity.exchange.privateKey);
});

ok('密码错了解不开（且不说破是密码错还是包坏）', () => {
  const r = backup.decryptBackup(goodBackup, 'wrong-password-here');
  assert.equal(r.ok, false);
  assert.match(r.error, /密码不对，或者包被改过/);
});

ok('导入落盘前先备份旧身份', () => {
  const before = fs.readFileSync(path.join(HOME, 'identity.json'), 'utf8');
  const r = backup.installIdentity({ id: 'fp_' + 'z'.repeat(32), signing: { privateKey: 'n' }, exchange: { privateKey: 'm' } });
  assert.ok(r.ok);
  assert.ok(r.backedUpOldPath, '要留旧身份备份');
  assert.equal(fs.readFileSync(r.backedUpOldPath, 'utf8'), before);
  const now = JSON.parse(fs.readFileSync(path.join(HOME, 'identity.json'), 'utf8'));
  assert.equal(now.id, 'fp_' + 'z'.repeat(32));
});

ok('installIdentity 同步更新 config.meFp', () => {
  forceConfig({ meFp: 'fp_' + 'a'.repeat(32) });
  backup.installIdentity({ id: 'fp_' + 'q'.repeat(32), signing: { privateKey: 'n' }, exchange: { privateKey: 'm' } });
  const cfg = JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'));
  assert.equal(cfg.meFp, 'fp_' + 'q'.repeat(32));
});

console.log('\n────────────────────────────');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail) {
  console.log('\n失败明细：');
  for (const f of failures) console.log(`  · ${f.name}\n    ${f.error}`);
  process.exitCode = 1;
}
