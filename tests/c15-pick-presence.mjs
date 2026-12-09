/**
 * C15：第二轮外部评审 #1（配错人）+ #2（白名单只挡日志）。
 *
 * 这两个都是**上一轮的修复自己带出来的新问题**，所以测试要盯死行为，不读注释：
 *
 *   #1  `fishpal_accept` 以前无参调 consumePending() → 内部取「at 最新那笔」。
 *       两个陌生人同时发请求时，你核对了 A 的 SAS，落进配置的可能是 B 的密钥，
 *       返回文案还打印 B 的 SAS —— **静默配错人**，比原来的「互相覆盖」更糟。
 *       ⇒ 选人抽成 pairing.pickPending：多笔且没指定必须拒绝。
 *
 *   #2  presence 白名单写在 ingest **之后**。而 ingest 内部第一件事就是 note() 写 seen，
 *       所以陌生 fp 照样进状态表，白名单唯一管用的地方是那行日志。
 *       实测（评审的 probe6b）：灌 500 个陌生 fp → snapshot() 501 条。
 *       ⇒ allow 作为参数传进 ingest，在 note 之前判。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpc15-'));
process.env.FISHPAL_HOME = tmp;

const { createIdentity } = await import('../lib/identity.js');
const pairing = await import('../lib/pairing.js');
const { createPresence, buildPacket } = await import('../lib/presence.js');

let pass = 0;
const fails = [];
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? ' → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
};

// ── 造两笔 pending（A 早、B 晚 —— 正好是「取最新那笔」会选错 B 的场景）──────
const me = createIdentity();
const peerA = createIdentity();
const peerB = createIdentity();

/**
 * 造一笔**完整**的 pending（对面公钥都在 —— responder 应答之后的样子）。
 *
 * ★ 2026-12-09 夜（第三轮之后）：这里原来用 startRequest 造 requester 那笔，
 *   而 requester 在对方应答前 peerSigningPub / peerExchangePub 全是 null。
 *   pickPending 现在会判 incomplete（第三轮评审 #4），所以夹具必须是完整的；
 *   时间也必须用「几秒前」，写死日期会被 TTL 当成过期清掉。
 */
function start(peer, id, agoMs) {
  pairing.savePending({
    pairingId: id,
    peerFp: peer.id,
    role: 'responder',
    sas: '123456789012',
    at: new Date(Date.now() - agoMs).toISOString(),
    myTmpPriv: 'priv-' + id,
    myTmpPub: 'tmp-' + id,
    peerTmpPub: 'ptmp-' + id,
    peerSigningPub: peer.signing.publicKey,
    peerExchangePub: peer.exchange.publicKey,
  });
}

start(peerA, 'pair-AAA', 30_000); // 早 30 秒
start(peerB, 'pair-BBB', 10_000); // 晚 10 秒 —— 「取最新那笔」会选它

const all = pairing.listPending();
ok('listPending 拿到两笔', all.length === 2, `实际 ${all.length} 笔`);
ok('listPending 按时间从新到旧（B 在前）', all[0]?.pairingId === 'pair-BBB', `第一笔是 ${all[0]?.pairingId}`);

// ── ① 多笔 + 没指定 → 必须拒绝，不许静默挑 ──────────────────────────────
const amb = pairing.pickPending(all, {});
ok('两笔没指定 → 拒绝（ambiguous）', amb.ok === false && amb.reason === 'ambiguous', JSON.stringify({ ok: amb.ok, reason: amb.reason }));
ok('拒绝时不返回任何 mat（没静默挑一笔）', !amb.mat, '返回了 mat');
ok('拒绝时把全部清单交回来，让人选', Array.isArray(amb.all) && amb.all.length === 2, `all=${amb.all?.length}`);

// ── ② 指定 pairingId → 选中的是那一笔，不是最新的 ──────────────────────
const byId = pairing.pickPending(all, { pairingId: 'pair-AAA' });
ok('按 id 指定 A → 拿到 A', byId.ok === true && byId.mat?.pairingId === 'pair-AAA', `拿到 ${byId.mat?.pairingId}`);
ok('按 id 指定 A 不会拿到最新的 B（这是原来配错人的那一刻）', byId.mat?.peerFp === peerA.id, `peer 是 ${String(byId.mat?.peerFp).slice(0, 12)}`);

// ── ③ 指定 peerFp → 同样精确 ──────────────────────────────────────────
const byFp = pairing.pickPending(all, { peerFp: peerA.id });
ok('按 fp 指定 A → 拿到 A', byFp.ok === true && byFp.mat?.peerFp === peerA.id, `拿到 ${String(byFp.mat?.peerFp).slice(0, 12)}`);

// ── ④ 指定了但不存在 → 失败，**绝不退回「随便挑一笔」** ─────────────────
const missId = pairing.pickPending(all, { pairingId: 'pair-NOPE' });
ok('指定不存在的 id → 失败，不退回随便挑', missId.ok === false && missId.reason === 'id-not-found' && !missId.mat, JSON.stringify({ ok: missId.ok, reason: missId.reason }));
const missFp = pairing.pickPending(all, { peerFp: 'fp_' + 'f'.repeat(32) });
ok('指定不存在的 fp → 失败', missFp.ok === false && missFp.reason === 'fp-not-found' && !missFp.mat, JSON.stringify({ ok: missFp.ok, reason: missFp.reason }));

// ── ⑤ 空 / 单笔 ───────────────────────────────────────────────────────
ok('零笔 → empty', pairing.pickPending([], {}).reason === 'empty');
const one = pairing.pickPending([all[0]], {});
ok('只有一笔 → 直接用那笔', one.ok === true && one.mat?.pairingId === all[0].pairingId);

// ── ⑥ 接受 A 之后：只清 A，B 和它的临时私钥还在 ────────────────────────
pairing.clearPending('pair-AAA');
const left = pairing.listPending();
ok('清掉 A 之后只剩 B', left.length === 1 && left[0].pairingId === 'pair-BBB', `剩 ${left.map((x) => x.pairingId).join(',')}`);
ok('B 的临时私钥没被连带清掉', !!left[0]?.myTmpPriv, '私钥没了');

// ── ⑦ presence：白名单必须在 note 之前生效 ─────────────────────────────
const pres = createPresence();
const friendFp = peerA.id;
const allow = new Set([me.id, friendFp]);

const r1 = pres.ingest(buildPacket(friendFp, true, Date.now()), { allow });
ok('好友的报文照收', !!r1, '被丢掉了');
ok('好友进了状态表', pres.stateOf(friendFp) !== 'unknown', 'stateOf 是 unknown');

const strangerFp = 'fp_' + '9'.repeat(32);
const r2 = pres.ingest(buildPacket(strangerFp, true, Date.now()), { allow });
ok('陌生 fp 的报文被丢掉（返回 null）', r2 === null, '没丢');
ok('★ 陌生 fp 没进状态表（原来会进 —— 白名单只挡了日志）', pres.stateOf(strangerFp) === 'unknown', `stateOf 是 ${pres.stateOf(strangerFp)}`);

// 灌 500 个陌生 fp —— 评审 probe6b 的现场
for (let i = 0; i < 500; i++) {
  pres.ingest(buildPacket('fp_' + String(i).padStart(32, '0'), true, Date.now()), { allow });
}
const snap = pres.snapshot();
const size = Array.isArray(snap) ? snap.length : (snap instanceof Map ? snap.size : Object.keys(snap || {}).length);
ok('灌 500 个陌生 fp → 状态表不涨（原来会到 501）', size <= 2, `实际 ${size} 条`);

// ── ⑧ 不带 allow 时保持老行为（内部调用/测试要用）────────────────────────
const pres2 = createPresence();
pres2.ingest(buildPacket(strangerFp, true, Date.now()));
ok('不传 allow 时照常记录（向后兼容）', pres2.stateOf(strangerFp) !== 'unknown', '没记上');

// ── ⑨ 静态：index.js 不能再有无参 consumePending()，accept 要走 pickPending ──
const idx = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
ok('index.js 没有无参 consumePending()（那是配错人的源头）', !/pairing\.consumePending\(\s*\)/.test(idx), '还有一处无参调用');
// ★ 第四轮之后 accept 拆成 selectPending（只选）+ commitPending（写成功后才删），
//   不再有把「选 + 删」绑一起的 acceptPending —— 那个正是「先删后写」的源头。
ok('accept 走 selectPending + commitPending', /pairing\.selectPending\(/.test(idx) && /pairing\.commitPending\(/.test(idx), '没找到 selectPending 或 commitPending');
ok('accept 的 description 写明了多笔要指定', idx.includes('必须') && idx.includes('pairingId'), 'description 没提');
ok('safeTimer 第三参不再是裸字符串（pairing.waitResponse 传对象）', idx.includes("name: 'pairing.waitResponse'"), '还是字符串');
ok('onPresence 把 allow 传进 ingest', /presence\.ingest\(raw,\s*\{\s*allow/.test(idx), '没传 allow');

console.log('');
if (fails.length) {
  console.log('失败：');
  for (const f of fails) console.log('  ✗ ' + f);
  console.log(`结果：${pass} 通过，${fails.length} 失败`);
  process.exit(1);
}
console.log(`结果：${pass} 通过，0 失败`);
