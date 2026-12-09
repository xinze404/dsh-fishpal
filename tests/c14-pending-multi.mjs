/**
 * C14：两笔配对待在一起，不许互相覆盖（2026-12-09）。
 *
 * 外部评审 #8：以前所有配对共用**一个** `pending.json`，savePending 整份覆盖。
 * 同时发起两笔配对 → 第二笔的 myTmpPriv 把第一笔冲掉 → 第一笔回包时
 * finishOnResponse 直接判 E_PAIR_NO_PENDING。低频，但撞上就是「配对莫名其妙失败」，
 * 而且第一笔的临时私钥跟着一起没了。
 *
 * 现在一笔一个文件：`pending/<pairingId>.json`。
 * 这个文件用真实模块验证三件事，不读源码字符串。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpc14-'));
process.env.FISHPAL_HOME = tmp;

const { createIdentity } = await import('../lib/identity.js');
const pairing = await import('../lib/pairing.js');

let pass = 0;
const fails = [];
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? ' → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
};

const me = createIdentity();
const peerA = createIdentity();
const peerB = createIdentity();

function start(peer, id) {
  return pairing.startRequest({
    myFp: me.id,
    peerFp: peer.id,
    signingPub: me.signing.publicKey,
    signingPriv: me.signing.privateKey,
    exchangePub: me.exchange.publicKey,
    pairingId: id,
  });
}

// ── ① 两笔配对先后发起 ────────────────────────────────────────────────
const req1 = start(peerA, 'pair-AAAA');
const req2 = start(peerB, 'pair-BBBB');

const dir = path.join(tmp, 'pending');
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')) : [];
ok('两笔配对各自落一个文件', files.length === 2, `实际 ${files.length} 个：${files.join(',')}`);

// ── ② 第一笔的临时私钥还在（原来会被第二笔冲掉）─────────────────────
const p1 = pairing.loadPending('pair-AAAA');
const p2 = pairing.loadPending('pair-BBBB');
ok('第一笔还能按 pairingId 取回来', !!p1, '拿到 null');
ok('第二笔也在', !!p2, '拿到 null');
ok('两笔的临时私钥不是同一把（没被覆盖）',
  p1?.myTmpPriv && p2?.myTmpPriv && p1.myTmpPriv !== p2.myTmpPriv,
  '有一把是空的或两把相同');
ok('两笔的 peerFp 各是各的',
  p1?.peerFp === peerA.id && p2?.peerFp === peerB.id,
  `${String(p1?.peerFp).slice(0, 10)} / ${String(p2?.peerFp).slice(0, 10)}`);

// ── ③ finishOnResponse 用报文里的 pairingId 精确取（原来直接判无 pending）──
// 造一个「第二笔已发起之后，第一笔的应答回来了」的现场 —— 这正是原来翻车的那一刻。
const fakeResponse = { pairingId: 'pair-AAAA', tmpPk: p2.myTmpPub, signingPub: peerA.signing.publicKey, exchangePub: peerA.exchange.publicKey };
const fin = pairing.finishOnResponse({
  response: fakeResponse,
  deriveSharedKey: () => Buffer.alloc(32, 7), // 只验取到哪一笔，不验 SAS 数值
});
ok('★ 第一笔的应答在两笔并存时仍然能对上 pending', fin.ok === true, JSON.stringify(fin).slice(0, 140));
ok('★ 而且没被判成 E_PAIR_NO_PENDING', fin.code !== 'E_PAIR_NO_PENDING', String(fin.code));

// ── ④ consume 只清那一笔，另一笔留着 ──────────────────────────────
const consumed = pairing.consumePending('pair-AAAA');
ok('consume 拿到第一笔的材料', !!consumed && consumed.peerFp === peerA.id, JSON.stringify(consumed).slice(0, 120));
ok('第一笔的文件被删掉了', !fs.existsSync(path.join(dir, 'pair-AAAA.json')));
ok('第二笔还在（没被连带清掉）', fs.existsSync(path.join(dir, 'pair-BBBB.json')));
ok('第二笔仍然取得到', !!pairing.loadPending('pair-BBBB'));

// ── ⑤ 清场 ──────────────────────────────────────────────────────────
pairing.clearPending();
ok('clearPending() 不带参 → 全部清干净',
  !fs.existsSync(path.join(dir, 'pair-AAAA.json')) && !fs.existsSync(path.join(dir, 'pair-BBBB.json')));
ok('旧单文件 pending.json 也一起清了', !fs.existsSync(path.join(tmp, 'pending.json')));

console.log('\n  c14-pending-multi.mjs');
console.log(`  结果：${pass} 通过，${fails.length} 失败`);
if (fails.length) {
  console.log('  失败项：\n' + fails.map((f) => '    - ' + f).join('\n'));
  process.exitCode = 1;
}
