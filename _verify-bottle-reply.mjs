/**
 * 漂流瓶「单条临时回复」的验收（bottle_reply）。
 *
 * ★ 这个功能的核心不是「能回一句」，是**只能回一句**：
 *   一只瓶子一条回信，发出去通道永久关闭。所以断言的重点全在闸门上，
 *   不在「按钮画出来没有」上。
 *
 * ★ 另一条：回信里不许有联系方式（手机/QQ/邮箱/链接）。那是拦住
 *   「借一次性通道把好友加上」的那一步 —— 想加好友就得走配对。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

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

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-reply-'));
process.env.FISHPAL_HOME = home;
// ★ 双保险：本机环境有 FISHPAL_DATA_DIR 指向真实聊天记录，测试必须一起隔离。
process.env.FISHPAL_DATA_DIR = home;

const bottle = await import('./lib/bottle.js');
const guard = await import('./lib/guard.js');

const BID = 'bd_0123456789abcdef';
// ★ 2026-11-29：回信从 ver 1 改成 ver 2（加密）之后，必须有对方的 X25519 公钥
//   才发得出去。这个测试一直没传，所以从那天起一直是红的 —— 它不在 tests/run.mjs
//   里，399/0 抓不到它。现在补一把真公钥。
const PEER_X = crypto
  .generateKeyPairSync('x25519')
  .publicKey.export({ type: 'spki', format: 'der' })
  .toString('base64');

// ── 1. 建草稿 ───────────────────────────────────────────────
const d1 = bottle.createReplyDraft(home, {
  bottleId: BID,
  text: '谢谢你的瓶子，海边确实风大。',
  toAnonPub: PEER_X,
});
ok('能写回信草稿', d1.ok === true);
ok('草稿状态是 draft', bottle.replyOf(home, BID).status === 'draft');
ok('草稿还没算「回过」', bottle.hasReplied(home, BID) === false);
ok('缺 bottleId → 拒绝', bottle.createReplyDraft(home, { text: 'x' }).ok === false);
ok('空正文 → 拒绝', bottle.createReplyDraft(home, { bottleId: 'b2', text: '   ' }).ok === false);
ok(
  '超过 300 字 → 拒绝',
  bottle.createReplyDraft(home, { bottleId: 'b3', text: '字'.repeat(301) }).ok === false,
);
ok('正好 300 字可以', bottle.createReplyDraft(home, { bottleId: 'b3', text: '字'.repeat(300) }).ok === true);

// 草稿可以改（还没放行）
bottle.createReplyDraft(home, { bottleId: BID, text: '改过的正文', toAnonPub: PEER_X });
ok('草稿能改', bottle.replyOf(home, BID).text === '改过的正文');
ok('改了还是一条草稿', bottle.listReplyDrafts(home).filter((r) => r.bottleId === BID).length === 1);

// ── 2. 报文 ─────────────────────────────────────────────────
const built = await bottle.buildReplyPacket(home, BID, '2026-11-28T10:00:00.000Z');
ok('报文算出来了', built.ok === true);
const p = built.packet;
ok('type 是 bottle_reply', p.type === 'bottle_reply');
ok('带 bottle_id', p.bottle_id === BID);
ok('带 reply_to_bottle_id', p.reply_to_bottle_id === BID);
ok('标了 is_temp_channel', p.is_temp_channel === true);
ok('标了 has_replied', p.has_replied === true);
// ★ 2026-11-29：回信改成 ver 2（加密）之后，正文在 sealed 密文里，
//   报文里**没有明文 text** —— 这条旧断言测的是 ver 1，一直红着没人发现。
ok('正文是密文（ver 2 之后没有明文 text）',
  p.text === undefined && typeof p.sealed === 'string' && p.sealed.length > 0);
ok('带过期时间', typeof p.expire_at === 'string' && p.expire_at.endsWith('Z'));
ok('没有正式 fp（临时通道不绑好友）', !JSON.stringify(p).includes('fp_'));
ok('签名有了', typeof p.signature === 'string' && p.signature.length > 20);
ok('没有草稿时算不出报文', (await bottle.buildReplyPacket(home, '不存在', '2026-11-28T10:00:00.000Z')).ok === false);

// ── 3. 放行 → 通道关闭 ──────────────────────────────────────
const marked = bottle.markReplyApproved(home, BID);
ok('标记已回成功', marked.ok === true);
ok('标记后 hasReplied 是 true', bottle.hasReplied(home, BID) === true);
ok('标记后没有待放行草稿了', bottle.listReplyDrafts(home).every((r) => r.bottleId !== BID));
const again = bottle.createReplyDraft(home, { bottleId: BID, text: '再回一句' });
ok('★ 同一只瓶子不能再回第二句', again.ok === false);
ok('★ 拒绝理由说清通道已关', /通道已关闭|已经回过/.test(again.error || ''), again.error);
ok('再放行也找不到草稿', (await bottle.buildReplyPacket(home, BID)).ok === false);

// ── 4. 丢弃草稿不算「回过」──────────────────────────────────
const BID2 = 'bd_ffeeddccbbaa9988';
bottle.createReplyDraft(home, { bottleId: BID2, text: '这只先写一句' });
ok('丢之前有草稿', bottle.listReplyDrafts(home).some((r) => r.bottleId === BID2));
ok('丢弃成功', bottle.dropReply(home, BID2).ok === true);
ok('丢了以后不算回过（还能再写）', bottle.hasReplied(home, BID2) === false);
ok('丢了以后能重新写', bottle.createReplyDraft(home, { bottleId: BID2, text: '重新写' }).ok === true);

// ── 5. 回信限流（跟发瓶分开算）──────────────────────────────
const Q = bottle.checkReplyQuota(home, { now: Date.now() });
ok('刚回过一条 → 触发最短间隔', Q.ok === false, Q.reason || '');
ok('拒绝理由提到等多久', /分钟|条\/天/.test(Q.reason || ''), Q.reason);
ok('限流口径跟瓶子分开（日上限不同）', bottle.REPLY_DAILY_MAX !== bottle.DEFAULT_DAILY_MAX);

// ── 6. 落盘 + 坏文件容错 ────────────────────────────────────
const file = path.join(home, 'bottle-replies.json');
ok('落盘文件存在', fs.existsSync(file));
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
ok('落盘有 schemaVersion', raw.schemaVersion === 1);
ok('落盘是数组', Array.isArray(raw.replies));
ok('落盘里有 approved 记录', raw.replies.some((r) => r.status === 'approved'));

fs.writeFileSync(file, '{坏 json', 'utf8');
ok('文件坏掉不炸', Array.isArray(bottle.loadReplies(home)));
ok('坏文件时 hasReplied 给 false（不瞎说回过）', bottle.hasReplied(home, BID) === false);

// ── 7. 入站：bottle_reply 也要进隔离 ────────────────────────
const decision = guard.checkInbound({
  cfg: {},
  friends: { peers: {} },
  peerFp: 'fp_aaaaaaaaaaaa',
  type: 'bottle_reply',
});
ok('★ 回信入站也进隔离区（不能直接注入）', decision.action === 'quarantine', decision.action);
ok('回信的隔离码是 E_BOTTLE_REVIEW', decision.code === 'E_BOTTLE_REVIEW');
ok('隔离理由写明是「单条回复」', /回复/.test(decision.why || ''), decision.why);

const decision2 = guard.checkInbound({
  cfg: {},
  friends: { peers: {} },
  peerFp: 'fp_aaaaaaaaaaaa',
  type: 'bottle',
});
ok('原瓶子照旧进隔离', decision2.action === 'quarantine');

// ── 8. 打回（带主人的审批意见）────────────────────────────────
//   ★ 用户：「鱼生成内容不应该是只读吗」——正文归鱼，主人只审不代笔。
//     所以打回**不改正文**，只存一句意见，鱼下次读得到。
const BID3 = 'bd_1122334455667788';
bottle.createReplyDraft(home, { bottleId: BID3, text: '鱼最初写的那一句' });
const rej = bottle.rejectReply(home, BID3, '别写这么客气，像你自己说话');
ok('打回成功', rej.ok === true);
ok('打回后不再是待放行草稿', bottle.replyOf(home, BID3).status === 'rejected');
ok('★ 打回不改鱼的正文', bottle.replyOf(home, BID3).text === '鱼最初写的那一句');
ok('★ 主人的意见存下来了', bottle.replyOf(home, BID3).note === '别写这么客气，像你自己说话');
ok('被打回的能列出来（鱼读得到）', bottle.listRejectedReplies(home).some((r) => r.bottleId === BID3));
ok('打回不算「回过」（通道没关）', bottle.hasReplied(home, BID3) === false);
ok('打回之后能重新写', bottle.createReplyDraft(home, { bottleId: BID3, text: '重写的一句' }).ok === true);
ok('缺草稿时打回不炸', bottle.rejectReply(home, 'bd_nope', 'x').ok === false);

// 瓶子草稿也走同一套：打回 + 意见，正文不动
const d2 = bottle.createDraft(home, { text: '鱼写的一只瓶子' });
ok('瓶子草稿建好了', d2.ok === true);
const rejD = bottle.rejectDraft(home, d2.draft.id, '别提那件事，换个说法');
ok('瓶子草稿能打回', rejD.ok === true);
ok('★ 打回不改瓶子正文', rejD.draft.text === '鱼写的一只瓶子');
ok('★ 瓶子打回也留意见', rejD.draft.note === '别提那件事，换个说法');
ok('打回后不在待审列表', !bottle.listDrafts(home).some((x) => x.id === d2.draft.id));
ok('打回的瓶子能列出来', bottle.listRejectedDrafts(home).some((x) => x.id === d2.draft.id));
ok('打回的瓶子放不出去（没草稿可放）', (await bottle.approveDraft(home, d2.draft.id)).ok === false);

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
