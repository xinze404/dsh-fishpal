/**
 * C17：在线状态不再把 fp 广播出去。
 *
 * 2026-12-09 夜（用户点名要修）。原来：
 *   topic = `fishpal/presence/<myFp>`，payload = {fp: myFp}，retain:true
 * → 公共 broker 上任何人订阅 `fishpal/presence/+`，一次拿到**全部在线用户的 fp 名单**，
 *   还能盯着谁什么时候上线。fp 是身份 ID（也是顶号的输入）。
 *
 * 现在：
 *   · topic 后缀 = HMAC-SHA256(ECDH 共享密钥, 'fishpal-presence-topic-v1') 前 24 hex
 *   · payload   = seal({online,ts}, 从同一把共享密钥派生的 key)
 * 陌生人拿不到共享密钥 → 算不出 topic → 收不到；猜到了也解不开。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpc17-'));
process.env.FISHPAL_HOME = tmp;

const { createIdentity } = await import('../lib/identity.js');
const { deriveSharedKey } = await import('../lib/crypto.js');
const P = await import('../lib/presence.js');

let pass = 0;
const fails = [];
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? ' → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
};

const me = createIdentity();
const peer = createIdentity();
const other = createIdentity();

// 双方的共享密钥（ECDH 是对称的 —— 两边各用自己的私钥 × 对方公钥，结果相同）
const sharedMine = deriveSharedKey(me.exchange.privateKey, peer.exchange.publicKey);
const sharedPeer = deriveSharedKey(peer.exchange.privateKey, me.exchange.publicKey);

// ── ① 共享密钥两侧一致（前提）──────────────────────────────────────
ok('ECDH 两侧算出同一个共享密钥', Buffer.compare(sharedMine, sharedPeer) === 0, '两边不一致，后面全不成立');

// ── ② topic 后缀：双方一致、跟 fp 无关 ─────────────────────────────
// ★ 2026-12-10 修：topic 现在**按方向分开** —— HMAC 的输入里带「这个 topic 属于谁」。
//   上一版只拿共享密钥做输入，两端算出同一个 topic，而它同时被发布和订阅用，
//   于是自己发的 online 被自己收成「好友在线」。那条错误的设计当初还被断言成"正确性"。
const sufMyOut = P.presenceTopicSuffix(sharedMine, me.id);     // A 的发布 topic
const sufHisIn = P.presenceTopicSuffix(sharedMine, peer.id);   // A 订阅的（属于 B）
// B 那边反过来算：B 的发布 topic 应该等于 A 订阅的那个，B 订阅的等于 A 发布那个
const sufPeerOut = P.presenceTopicSuffix(sharedPeer, peer.id);
const sufPeerIn = P.presenceTopicSuffix(sharedPeer, me.id);
ok('★ A 订阅的 topic == B 发布的 topic（(shared,B) 两侧一致）', sufHisIn === sufPeerOut, `${sufHisIn} vs ${sufPeerOut}`);
ok('★ B 订阅的 topic == A 发布的 topic（(shared,A) 两侧一致）', sufPeerIn === sufMyOut, `${sufPeerIn} vs ${sufMyOut}`);
ok('★★ 自己的发布 topic ≠ 自己的订阅 topic（自回声不再被当成好友在线）', sufMyOut !== sufHisIn, `都是 ${sufMyOut}`);
ok('后缀是 24 位 hex', /^[0-9a-f]{24}$/.test(sufMyOut), sufMyOut);
ok('★ 后缀里**不含** fp', !sufMyOut.includes(me.id) && !sufMyOut.includes(peer.id), sufMyOut);
ok('★ 后缀跟 fp 没有可读关联（不是前缀/后缀截取）', !me.id.includes(sufMyOut) && !sufMyOut.includes('fp_'), sufMyOut);

const otherShared = deriveSharedKey(other.exchange.privateKey, peer.exchange.publicKey);
ok('★ 第三人算出的后缀**不一样**（收不到也猜不到）',
  P.presenceTopicSuffix(otherShared, me.id) !== sufMyOut, '撞上了');

// ── ③ 完整 topic 不含 fp ───────────────────────────────────────────
const topic = P.sealedPresenceTopic(sharedMine, me.id);
ok('完整 topic 形如 fishpal/presence/<24hex>', /^fishpal\/presence\/[0-9a-f]{24}$/.test(topic), topic);
ok('★ 完整 topic 里不含 fp', !topic.includes(me.id) && !topic.includes(peer.id), topic);
ok('suffixFromTopic 能从 topic 反解出后缀', P.suffixFromTopic(topic) === sufMyOut, P.suffixFromTopic(topic));
ok('suffixFromTopic 对非 presence topic 返回 null', P.suffixFromTopic('fishpal/msg/abc') === null, P.suffixFromTopic('fishpal/msg/abc'));

// ── ④ 密封报文：往返、无 fp、错 key 解不开 ─────────────────────────
const key = P.presenceSealKey(sharedMine);
const keyPeer = P.presenceSealKey(sharedPeer);
const sealedOnline = P.buildSealedPacket(key, true, 1700000000000);

ok('★ 报文里**没有 fp 字段**（最关键的一条）', !String(sealedOnline).includes(me.id), sealedOnline.slice(0, 80));
ok('报文里看不出 online 的明文（已加密）', !/"online"\s*:\s*true/.test(sealedOnline), sealedOnline.slice(0, 80));

const back = P.parseSealedPacket(sealedOnline, keyPeer);
ok('对面用同一把共享密钥派生的 key 能解开', !!back, '解不开');
ok('解开后 online 正确', back?.online === true, JSON.stringify(back));
ok('解开后 ts 正确', back?.ts === 1700000000000, JSON.stringify(back));

const offlinePacket = P.buildSealedPacket(key, false, 0);
ok('离线报文也能解', P.parseSealedPacket(offlinePacket, key)?.online === false, JSON.stringify(P.parseSealedPacket(offlinePacket, key)));

const wrongKey = P.presenceSealKey(deriveSharedKey(other.exchange.privateKey, peer.exchange.publicKey));
ok('★ 用错 key 解不开（返回 null，不是抛）', P.parseSealedPacket(sealedOnline, wrongKey) === null, '居然解开了');
ok('畸形输入返回 null，不抛', P.parseSealedPacket('not-a-packet', key) === null && P.parseSealedPacket('', key) === null, '抛了');

// ── ⑤ 老格式仍然能解析（接收兼容，不是发送）───────────────────────
const legacy = JSON.stringify({ fp: peer.id, online: true, ts: 1 });
const oldParsed = P.parsePacket(legacy);
ok('老格式（fp 明文）仍然解析得动 —— 只用于**接收**兼容', oldParsed?.fp === peer.id, JSON.stringify(oldParsed));
ok('老格式的 topic 反解仍然可用（兼容订阅）', P.fpFromTopic('fishpal/presence/' + peer.id) === peer.id, '反解失败');

// ── ⑥ 静态：发送路径里不能再出现 fp 明文主题 ──────────────────────
const tx = fs.readFileSync(new URL('../lib/transport.js', import.meta.url), 'utf8');
const idx = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');

ok('★ transport 不再有 myPresenceTopic（旧的 fp 主题变量）', !/myPresenceTopic/.test(tx), '还在');
ok('★ transport 不再调 presenceTopic(...fp...) 来发布', !/client\.publish\(\s*myPresenceTopic/.test(tx), '还在往 fp 主题发');
ok('transport 按 sealedTopics 逐好友发布', /for \(const t of sealedTopics\)[\s\S]{0,200}client\.publish\(t\.topic/.test(tx), '没找到');
ok('transport 的 will 用的是 sealed topic', /payload:\s*buildSealedPacket\(sealedTopics\[0\]\.key/.test(tx), '没换成 sealed');
ok('index.js 给 transport 传了 sealedTopics', /presence:\s*\{[\s\S]{0,300}?sealedTopics/.test(idx), '没传');

// ── 外部评审 #12：五条历史面里的两条，都是 presence 相关的 ────────────
//
//  ① 根本没有心跳 —— announcePresence 只在 connect 那一刻调一次，
//     STALE_MS（10 分钟）一到，**所有好友一起变 AWAY**。不是「只有第一个好友的 will」
//     那么小的问题：连「正常在线」都撑不过 10 分钟。
ok('transport 有 presence 心跳（不只连上时播一次）', /HEARTBEAT_MS/.test(tx) && /startHeartbeat/.test(tx) && /safeInterval/.test(tx), '没有心跳');
ok('心跳在 connect 里启动', /announcePresence\(true\);\s*\n\s*startHeartbeat\(\);/.test(tx), '没启动');
ok('心跳在 stop 里停掉', /stopHeartbeat\(\);\s*\n\s*announcePresence\(false\)/.test(tx), '没停');

//  ② 0.10.5 及更早的好友看不到我们 —— 他们订明文 topic。
//     开关必须**默认关**（开了等于把自己的 fp 明文广播回去）。
ok('legacy 兼容开关默认 false', /legacyCompat = false/.test(tx), '不是默认关');
ok('legacy 必须是显式 true 才开', /legacyCompat:\s*cfg\?\.presence\?\.legacyCompat === true/.test(idx), '不是显式 true');
ok('legacy 只往明文 topic 发自己的 fp', /'fishpal\/presence\/' \+ myFp/.test(tx), '没发');
ok('index.js 算**两条** topic（发布用自己、订阅用对方）',
  /topicOut:\s*sealedPresenceTopic\(shared,\s*identity\.id\)/.test(idx) &&
  /topicIn:\s*sealedPresenceTopic\(shared,\s*pr\.fp\)/.test(idx), '没分成两条');
ok('★ transport 发布用 topicOut、订阅用 topicIn（自己收不到自己）',
  /client\.publish\(t\.topicOut/.test(tx) && /sealedByTopic\.set\(String\(t\.topicIn\)/.test(tx), '还在共用一个 topic');
ok('onPresence 有 sealed 分支（报文里不带 fp）', /if \(sealed && sealed\.fp\)/.test(idx), '没有');

// ── ⑦ 老版本还在发 fp 明文的（我们订阅通配符只为兼容它）──────────
ok('transport 仍订阅通配符（为了看懂老版本好友）', /PRESENCE_WILDCARD/.test(tx), '没了');
ok('通配符只用于接收 —— 发布路径里没有它', !/client\.publish\(\s*PRESENCE_WILDCARD/.test(tx), '往通配符发了？');

console.log('');
if (fails.length) {
  console.log('失败：');
  for (const f of fails) console.log('  ✗ ' + f);
  console.log(`结果：${pass} 通过，${fails.length} 失败`);
  process.exit(1);
}
console.log(`结果：${pass} 通过，0 失败`);
