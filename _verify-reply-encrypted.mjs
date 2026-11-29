/**
 * 验收：发瓶 → 回信加密 → 收信解密，整条链子真跑一遍
 *
 * 为什么非要有这一条：
 *   改完之后全量 399 全过，但那是**旧测试测旧行为** ——
 *   没有任何一条碰过「回信加密」这条路。
 *   399/0 只证明「没弄坏旧的」，不证明「新的对」。
 *
 * 这里跑的是真链路，不用 mock：
 *   ① 造一只瓶子草稿 → buildBottlePacket → 拿到带【这只瓶子自己公钥】的报文
 *   ② 换一台机器（另一个 dataDir）当捡瓶人：用报文里的公钥建回信草稿 → buildReplyPacket
 *   ③ 检查：报文里必须是密文，不能有原文
 *   ④ 原鱼拿自己的瓶子私钥解 → 正文一字不差
 *   ⑤ 拿别的瓶子的私钥解 → 解不开
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bottle from './lib/bottle.js';
import { bottleKeyOf, openReplyText } from './lib/bottle-crypto.js';

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? '  → ' + detail : '')); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-reply-'));
const dirA = path.join(tmp, 'A'); // 丢瓶子的人
const dirB = path.join(tmp, 'B'); // 捡到瓶子并回信的人

try {
  console.log('── 1. A 扔一只瓶子 ──');
  const d = bottle.createDraft(dirA, { text: '这是一只测试瓶子' });
  ok('建草稿成功', d.ok === true, d.error || '');
  const draftId = d.draft?.id;

  const built = await bottle.buildBottlePacket(dirA, draftId, '2026-11-29T15:00:00.000Z');
  ok('算出瓶子报文', built.ok === true, built.error || '');
  const pkt = built.packet;
  const peerPub = pkt.anon_pub; // A 这只瓶子的交换公钥 —— 捡瓶人拿它加密回信
  ok('报文带了匿名交换公钥', typeof peerPub === 'string' && peerPub.length > 20);
  ok('报文还是 ver 1（瓶子本身没改）', pkt.ver === 1);
  ok('瓶子正文是明文（瓶子本来就是广播，这是对的）', pkt.text === '这是一只测试瓶子');

  console.log('\n── 2. B 捡到它，写一条回信（B 自己的机器）──');
  // B 在本机建草稿，toAnonPub = A 瓶子上的公钥
  const rd = bottle.createReplyDraft(dirB, {
    bottleId: pkt.bottle_id,
    text: '收到你的瓶子了，这话只有你能看见',
    toAnonPub: peerPub,
  });
  ok('建回信草稿成功', rd.ok === true, rd.error || '');

  const rb = await bottle.buildReplyPacket(dirB, pkt.bottle_id, '2026-11-29T16:00:00.000Z');
  ok('算出回信报文（加密版）', rb.ok === true, rb.error || '');
  const reply = rb.packet;

  console.log('\n── 3. 这条回信真的是密文吗 ──');
  ok('版本升到 2', reply.ver === 2);
  ok('有 sealed 字段', typeof reply.sealed === 'string' && reply.sealed.length > 20);
  ok('没有明文 text 字段', reply.text === undefined);
  ok('密文里不含原文', !String(reply.sealed).includes('只有你能看见'));
  ok('密文里不含「瓶子」二字', !String(reply.sealed).includes('瓶子'));
  ok('带回了 B 自己的交换公钥', typeof reply.anon_pub === 'string' && reply.anon_pub.length > 20);
  ok('有签名', typeof reply.signature === 'string' && reply.signature.length > 20);

  console.log('\n── 4. A 收到回信，解得开吗 ──');
  const aKeys = bottleKeyOf(dirA, pkt.bottle_id);
  ok('A 找得到这只瓶子的钥匙', aKeys !== null);
  const plain = openReplyText(aKeys, reply.anon_pub, reply.sealed, reply.bottle_id);
  ok('解开了', plain !== null);
  ok('正文一字不差', plain?.text === '收到你的瓶子了，这话只有你能看见', JSON.stringify(plain));

  console.log('\n── 5. 别人解得开吗 ──');
  // A 再扔一只瓶子，用第二只的私钥去解第一只的回信
  const d2 = bottle.createDraft(dirA, { text: '第二只瓶子' });
  await bottle.buildBottlePacket(dirA, d2.draft.id, '2026-11-29T17:00:00.000Z');
  const otherKeys = bottleKeyOf(dirA, d2.draft.id);
  ok('拿到第二只瓶子的钥匙', otherKeys !== null);
  const wrong = openReplyText(otherKeys, reply.anon_pub, reply.sealed, reply.bottle_id);
  ok('拿第二只瓶子的私钥 → 解不开', wrong === null);

  console.log('\n── 6. 每只瓶子一把钥匙（真的换了吗）──');
  ok('两只瓶子的公钥不同', built.packet.anon_pub !== (await bottle.buildBottlePacket(dirA, d2.draft.id)).packet?.anon_pub);

  console.log('\n── 7. 没有对方公钥就不发（不能退化成明文）──');
  // B 建一条草稿，但故意不传 toAnonPub
  const rd2 = bottle.createReplyDraft(dirB, {
    bottleId: 'bottle_no_pub_test',
    text: '这条不该发出去',
  });
  ok('草稿能建（建草稿本身不管公钥）', rd2.ok === true);
  const rb2 = await bottle.buildReplyPacket(dirB, 'bottle_no_pub_test');
  ok('构建报文被拒（没有公钥不能发）', rb2.ok === false);
  ok('拒绝理由是缺公钥', String(rb2.error || '').includes('公钥'), rb2.error);
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清不掉就算了 */ }
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
