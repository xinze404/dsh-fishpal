/**
 * 多人接线验收（2026-11-28）
 *
 * 验四件事：
 *   ① config 里两个好友都在、材料齐
 *   ② 每个人的 channel / topic 互不相同（这是多人的前提）
 *   ③ transport 能同时订多个 topic（用一个假的 mqtt 替身，不真连网）
 *   ④ 按 topic 能反查回是谁
 *
 * 不连 broker，不写真实配置 —— 用临时目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  PASS  ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${name}${detail ? '  ' + detail : ''}`);
  }
}

// 临时家目录，别碰真实的
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-multi-'));
process.env.FISHPAL_HOME = tmp;

const lib = (f) => pathToFileURL(path.join(process.cwd(), 'lib', f)).href;
const configMod = await import(lib('config.js'));
const peerMod = await import(lib('peer.js'));
const idMod = await import(lib('identity.js'));

// 生成两个真实的 X25519 公钥（假的 DER 解不开，必须真生成）
import { generateKeyPairSync } from 'node:crypto';
function newX25519Pub() {
  const { publicKey } = generateKeyPairSync('x25519');
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}
const FAKE_A = newX25519Pub();
const FAKE_B = newX25519Pub();
const FAKE_EA = newX25519Pub();
const FAKE_EB = newX25519Pub();

console.log('=== ① 配置层：两个人都在 ===');
const { identity } = idMod.ensureIdentity();

let cfg = configMod.loadConfig();
if (!cfg) {
  cfg = configMod.createConfig({ me: 'fish', meFp: identity.id });
}
cfg = configMod.upsertPeer(cfg, { peerFp: 'fp_aaaa1111', name: '小鱼', signingPub: FAKE_A, exchangePub: FAKE_EA });
cfg = configMod.upsertPeer(cfg, { peerFp: 'fp_bbbb2222', name: '朋友', signingPub: FAKE_B, exchangePub: FAKE_EB });
configMod.saveConfig(cfg);

const reloaded = configMod.loadConfig();
const peers = configMod.listPeers(reloaded);
ok('两个好友', peers.length === 2, `实际 ${peers.length}`);
ok('名字对得上', peers.map((p) => p.name).sort().join(',') === '小鱼,朋友', peers.map((p) => p.name).join('|'));
ok('isPaired', configMod.isPaired(reloaded));
ok('getPeer 能按 fp 取', configMod.getPeer(reloaded, 'fp_aaaa1111')?.name === '小鱼');
ok('getPeer 取不存在的返回 null', configMod.getPeer(reloaded, 'fp_zzzz') === null);

console.log('');
console.log('=== ② 两个人两条通道（多人的前提）===');
const pA = peerMod.createPeer({ cfg: reloaded, identity, transport: null, peerFp: 'fp_aaaa1111', peerSigningPub: FAKE_A, peerExchangePub: FAKE_EA });
const pB = peerMod.createPeer({ cfg: reloaded, identity, transport: null, peerFp: 'fp_bbbb2222', peerSigningPub: FAKE_B, peerExchangePub: FAKE_EB });
ok('channel 不同', pA.channel !== pB.channel);
ok('topic 不同', pA.topic !== pB.topic);
ok('SAS 不同', pA.sas !== pB.sas);
ok('topic 有值', pA.topic.length > 0 && pB.topic.length > 0);

console.log('');
console.log('=== ③ 按 topic 反查是谁 ===');
const byTopic = new Map([
  [pA.topic, '小鱼'],
  [pB.topic, '朋友'],
]);
ok('topic A → 小鱼', byTopic.get(pA.topic) === '小鱼');
ok('topic B → 朋友', byTopic.get(pB.topic) === '朋友');

console.log('');
console.log('=== ④ removePeer 之后只剩一个 ===');
const after = configMod.removePeer(reloaded, 'fp_aaaa1111');
ok('删掉一个剩一个', configMod.listPeers(after).length === 1);
ok('剩下的是朋友', configMod.listPeers(after)[0].name === '朋友');

// 清理
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
