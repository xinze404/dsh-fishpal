// 漂流瓶署名进正文（2026-12-01）：
// 用户：「选了那个显示群昵称的选项，但没有出现在正文里呀。」
// 这份测试钉住三件事：
//   ① 勾了署名，正文末尾就要有「用户在QQ群的昵称：XXX」（旧版收件方也看得见）
//   ② 不勾，正文一个字都不能变
//   ③ PoW 必须用**拼好之后**的正文 —— 用原文算的会验不过，对方就收不到
// 用法：node tests/e2e-sign-in-body.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bottle from '../lib/bottle.js';
import * as bottleCrypto from '../lib/bottle-crypto.js';
import * as pow from '../lib/bottle-pow.js';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    failures.push(name + (extra ? `  — ${extra}` : ''));
    console.log(`  ✗ ${name}${extra ? '  — ' + extra : ''}`);
  }
}

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `fp-sign-${tag}-`));
}

const SIGN = '用户在QQ群的昵称：';
const main = async () => {
  // ── 一、瓶子：带署名 ────────────────────────────────────────
  const dir1 = tmpDir('a');
  const made = bottle.createDraft(dir1, {
    text: '今天的湖面很平。',
    enableLocate: true,
    qqNick: '测试昵称',
  });
  const draftId = made?.draft?.id ?? made?.id;
  ok('草稿建出来了', !!draftId, JSON.stringify(made).slice(0, 120));

  const built = await bottle.buildBottlePacket(dir1, draftId);
  ok('报文算出来了', built.ok === true, built.error || '');
  const pkt = built.packet || {};

  ok('正文里有署名', String(pkt.text).includes(SIGN + '测试昵称'), JSON.stringify(pkt.text));
  ok('正文开头还是原文', String(pkt.text).startsWith('今天的湖面很平。'), JSON.stringify(pkt.text).slice(0, 60));
  ok('署名在原文之后（落款感）', String(pkt.text).indexOf('今天的湖面很平。') < String(pkt.text).indexOf(SIGN));
  ok('qq_nick 字段还在（老字段没丢）', pkt.qq_nick === '测试昵称', String(pkt.qq_nick));
  ok('enable_locate 字段还在', pkt.enable_locate === true);

  // ── 二、PoW 必须用拼好的正文 ────────────────────────────────
  // ★ 注意：verifyPow 返回的是 { ok, bits }，**不是布尔**。
  //   ⚠️ 写成 `=== true` 会永远假、`!== true` 会永远真 —— 两头都骗人。
  //   （2026-12-01 我自己就在这里先踩了一次：第一次跑那条「用原文验不过」是假绿的。）
  const diffInfo = pow.difficultyFor(pkt.text);
  const diffBody = Number(diffInfo?.difficulty);
  ok('difficultyFor 算出了难度', Number.isFinite(diffBody) && diffBody > 0, JSON.stringify(diffInfo));

  const vBody = pow.verifyPow({
    bottleId: pkt.bottle_id,
    text: pkt.text,
    anonPub: pkt.anon_pub,
    nonce: pkt.nonce,
    difficulty: diffBody,
  });
  ok('PoW 用拼好的正文能验过', vBody?.ok === true, JSON.stringify(vBody));

  // 反面：拿原文去验，应当不过 —— 这正是「改错了对方就收不到」的现场
  const diffPlain = Number(pow.difficultyFor('今天的湖面很平。')?.difficulty);
  const vPlain = pow.verifyPow({
    bottleId: pkt.bottle_id,
    text: '今天的湖面很平。',
    anonPub: pkt.anon_pub,
    nonce: pkt.nonce,
    difficulty: diffPlain,
  });
  ok('PoW 用原文验不过（证明它验的是拼好的）', vPlain?.ok === false, JSON.stringify(vPlain));

  // ── 三、瓶子：不署名 ────────────────────────────────────────
  const dir2 = tmpDir('b');
  const m2 = bottle.createDraft(dir2, { text: '没人知道我是谁。' });
  const b2 = await bottle.buildBottlePacket(dir2, m2?.draft?.id ?? m2?.id);
  ok('不署名时正文一字不增', b2.packet?.text === '没人知道我是谁。', JSON.stringify(b2.packet?.text));
  ok('不署名时 qq_nick 是 null', b2.packet?.qq_nick === null, String(b2.packet?.qq_nick));

  // ── 四、回信：署名进加密正文 ────────────────────────────────
  const dir3 = tmpDir('c');
  const m3 = bottle.createDraft(dir3, { text: '捡到的那个人你好。' });
  const b3 = await bottle.buildBottlePacket(dir3, m3?.draft?.id ?? m3?.id);
  const bottleId = b3.packet.bottle_id;
  const senderPub = b3.packet.anon_pub; // 回信要加密给他

  const r1 = bottle.createReplyDraft(dir3, {
    bottleId,
    text: '收到了，谢谢你。',
    toAnonPub: senderPub,
    qqNick: '测试昵称',
    enableLocate: true,
  });
  ok('回信草稿建出来了', r1.ok === true, r1.error || '');
  ok('回信草稿记住了署名', r1.reply?.qqNick === '测试昵称', JSON.stringify(r1.reply));

  const rb = await bottle.buildReplyPacket(dir3, bottleId);
  ok('回信报文算出来了', rb.ok === true, rb.error || '');

  // 解回来 —— 收件方视角：用自己那只瓶子的私钥 + 回信人的公钥
  const myKeys = bottleCrypto.bottleKeyOf(dir3, bottleId);
  const plain = bottleCrypto.openReplyText(myKeys, rb.packet.anon_pub, rb.packet.sealed, bottleId);
  ok('回信解得开', plain && typeof plain.text === 'string', JSON.stringify(plain).slice(0, 100));
  ok('解出来的正文里有署名', String(plain?.text).includes(SIGN + '测试昵称'), JSON.stringify(plain?.text));
  ok('解出来的正文开头还是原文', String(plain?.text).startsWith('收到了，谢谢你。'));
  ok('回信外层也带 qq_nick（旧版收件方有得读）', rb.packet.qq_nick === '测试昵称', String(rb.packet.qq_nick));

  // ── 五、回信：不署名 ────────────────────────────────────────
  const dir4 = tmpDir('d');
  const m4 = bottle.createDraft(dir4, { text: '另一只瓶子。' });
  const b4 = await bottle.buildBottlePacket(dir4, m4?.draft?.id ?? m4?.id);
  const bid4 = b4.packet.bottle_id;
  bottle.createReplyDraft(dir4, { bottleId: bid4, text: '不留名。', toAnonPub: b4.packet.anon_pub });
  const rb4 = await bottle.buildReplyPacket(dir4, bid4);
  const k4 = bottleCrypto.bottleKeyOf(dir4, bid4);
  const p4 = bottleCrypto.openReplyText(k4, rb4.packet.anon_pub, rb4.packet.sealed, bid4);
  ok('不署名时回信正文一字不增', p4?.text === '不留名。', JSON.stringify(p4?.text));
  ok('不署名时回信 qq_nick 是 null', rb4.packet.qq_nick === null, String(rb4.packet.qq_nick));

  // ── 六、setReplyMeta 能改署名（放行前主人填/改）───────────
  const dir5 = tmpDir('e');
  const m5 = bottle.createDraft(dir5, { text: '第三只。' });
  const b5 = await bottle.buildBottlePacket(dir5, m5?.draft?.id ?? m5?.id);
  const bid5 = b5.packet.bottle_id;
  bottle.createReplyDraft(dir5, { bottleId: bid5, text: '先不留名。', toAnonPub: b5.packet.anon_pub });
  const set = bottle.setReplyMeta(dir5, bid5, { qqNick: '后来的名字', enableLocate: true });
  ok('setReplyMeta 成功', set.ok === true, set.error || '');
  const rb5 = await bottle.buildReplyPacket(dir5, bid5);
  const k5 = bottleCrypto.bottleKeyOf(dir5, bid5);
  const p5 = bottleCrypto.openReplyText(k5, rb5.packet.anon_pub, rb5.packet.sealed, bid5);
  ok('放行前改的署名也会进正文', String(p5?.text).includes(SIGN + '后来的名字'), JSON.stringify(p5?.text));

  // ── 汇总 ───────────────────────────────────────────────────
  // ★ 前缀必须是「结果：」—— tests/run.mjs 用 /结果：(\d+) 通过，(\d+) 失败/ 解析。
  //   写成「合计：」它认不出来，会判成「没吐结果」并按 1 项失败计（2026-12-01 踩过）。
  console.log('');
  if (fail) {
    console.log(`结果：${pass} 通过，${fail} 失败`);
    for (const f of failures) console.log('  失败：' + f);
    process.exitCode = 1;
  } else {
    console.log(`结果：${pass} 通过，0 失败`);
  }
};

main().catch((e) => {
  console.error('测试自己崩了：', e);
  process.exitCode = 1;
});
