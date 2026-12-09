/**
 * C16：accept 的**执行路径**与**顺序**。
 *
 * 第四轮评审 #1 抓到一个顺序问题：`acceptPending` 把「选 + 删」绑在一起，
 * **在 applyPairing / saveConfig 之前就把私钥删了**。saveConfig 一抛（磁盘满、
 * config.json 被占用、杀软锁文件），唯一一份 myTmpPriv 和核对过的 SAS 就没了，
 * 配置又没写进去 —— 只能从 request 重走。
 *
 * 所以现在拆成三步，顺序由调用方（index.js）掌握：
 *   ① selectPending（只选，不删）
 *   ② applyPairing + saveConfig（可能抛）
 *   ③ commitPending（写成功之后才删）
 *
 * 这个文件盯的就是「**写失败的时候，pending 必须还在**」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpc16-'));
process.env.FISHPAL_HOME = tmp;

const { createIdentity } = await import('../lib/identity.js');
const pairing = await import('../lib/pairing.js');

let pass = 0;
const fails = [];
const ok = (name, cond, detail) => {
  if (cond) { pass += 1; console.log('  PASS  ' + name); }
  else { fails.push(name + (detail ? ' → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
};

const DIR = path.join(tmp, 'pending');
const LEGACY = path.join(tmp, 'pending.json');
const files = () => (fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((n) => n.endsWith('.json')) : []);

const me = createIdentity();
const peerA = createIdentity();
const peerB = createIdentity();

/** 造一笔「完整」的 pending（对面公钥都在——responder 侧应答之后的样子）。 */
function makeComplete(id, peerFp, agoMs) {
  pairing.savePending({
    pairingId: id,
    peerFp,
    role: 'responder',
    sas: '123456789012',
    at: new Date(Date.now() - (agoMs ?? 0)).toISOString(),
    myTmpPriv: 'priv-' + id,
    myTmpPub: 'tmp-' + id,
    peerTmpPub: 'ptmp-' + id,
    peerSigningPub: peerFp === peerA.id ? peerA.signing.publicKey : peerB.signing.publicKey,
    peerExchangePub: peerFp === peerA.id ? peerA.exchange.publicKey : peerB.exchange.publicKey,
  });
}

/** 模拟 index.js 的三步：选 → 写配置（这里用「抛不抛」模拟）→ 提交。 */
function acceptLikeIndex(opts, { failWrite = false } = {}) {
  const res = pairing.selectPending(opts);
  if (!res.ok) return res;
  if (failWrite) {
    // 模拟 saveConfig 抛异常：**直接返回，不调 commitPending**
    return { ...res, ok: false, reason: 'write-failed' };
  }
  const committed = pairing.commitPending(res.mat);
  return { ...res, remaining: committed.remaining };
}

// ── ① 只选不删：这是顺序修复的核心 ──────────────────────────────────
makeComplete('pair-ONE', peerA.id);
ok('前置：磁盘上有 1 笔', files().length === 1, `实际 ${files().length}`);

const sel = pairing.selectPending({});
ok('selectPending 选中了那一笔', sel.ok === true, JSON.stringify({ ok: sel.ok, reason: sel.reason }));
ok('★ selectPending **不删文件**（删是 commitPending 的事）', files().includes('pair-ONE.json'), files().join(','));

// ── ② 写配置失败 → pending 必须还在（第四轮评审 #1 的现场）────────────
const failed = acceptLikeIndex({}, { failWrite: true });
ok('写配置失败时 ok=false', failed.ok === false, JSON.stringify({ ok: failed.ok, reason: failed.reason }));
ok('★ 写失败时 pending 还在（临时私钥没丢）', files().includes('pair-ONE.json'), files().join(','));
ok('★ 写失败时列表里还拿得到它（能直接重试）', pairing.listPending().some((p) => p.pairingId === 'pair-ONE'), pairing.listPending().map((p) => p.pairingId).join(','));

// ── ③ 重试成功 → 这次才删 ───────────────────────────────────────────
const retried = acceptLikeIndex({});
ok('重试成功', retried.ok === true, JSON.stringify({ ok: retried.ok, reason: retried.reason }));
ok('★ 接受成功后 pending 文件被删了', files().length === 0, `还剩 ${files().join(',')}`);
ok('返回里带了 sas', typeof retried.mat?.sas === 'string' && retried.mat.sas.length > 0, `sas=${retried.mat?.sas}`);
ok('remaining=0', retried.remaining === 0, `remaining=${retried.remaining}`);

// ── ④ 两笔 + 不指定 → 拒绝，一笔都不删 ──────────────────────────────
makeComplete('pair-AAA', peerA.id, 30_000);
makeComplete('pair-BBB', peerB.id, 10_000);
ok('前置：磁盘上有 2 笔', files().length === 2, `实际 ${files().length}`);

const amb = acceptLikeIndex({});
ok('两笔不指定 → ambiguous', amb.ok === false && amb.reason === 'ambiguous', JSON.stringify({ ok: amb.ok, reason: amb.reason }));
ok('★ 拒绝时一笔都不删', files().length === 2, `还剩 ${files().join(',')}`);
ok('拒绝时 mat 为空', !amb.mat, '返回了 mat');

// ── ⑤ 指定 A → 只删 A，B 还在 ──────────────────────────────────────
const pickA = acceptLikeIndex({ pairingId: 'pair-AAA' });
ok('指定 A 接受成功', pickA.ok === true, JSON.stringify({ ok: pickA.ok, reason: pickA.reason }));
ok('拿到的是 A，不是最新的 B', pickA.mat?.pairingId === 'pair-AAA', `拿到 ${pickA.mat?.pairingId}`);
ok('★ A 的文件没了', !files().includes('pair-AAA.json'), files().join(','));
ok('★ B 还在', files().includes('pair-BBB.json'), files().join(','));
ok('remaining=1（这个字段被用起来了）', pickA.remaining === 1, `remaining=${pickA.remaining}`);

// ── ⑥ 不完整的一笔 → incomplete，不删、不抛 ─────────────────────────
pairing.clearPending();
const req = pairing.startRequest({
  myFp: me.id,
  peerFp: peerA.id,
  signingPub: me.signing.publicKey,
  signingPriv: me.signing.privateKey,
  exchangePub: me.exchange.publicKey,
  pairingId: 'pair-REQ',
});
ok('前置：requester 的 pending 没有对面公钥', !req.peerSigningPub, `peerSigningPub=${req.peerSigningPub}`);

let threw = null;
let inc = null;
try { inc = acceptLikeIndex({}); } catch (e) { threw = e; }
ok('接受不完整的一笔不抛异常', threw === null, threw ? String(threw.message) : '');
ok('返回 incomplete', inc?.ok === false && inc?.reason === 'incomplete', JSON.stringify({ ok: inc?.ok, reason: inc?.reason }));
ok('incomplete 时不删', files().includes('pair-REQ.json'), files().join(','));

// ── ⑦ TTL：60 分钟，而且**读路径不删**（第五轮评审 #3）──────────────
pairing.clearPending();
makeComplete('pair-12MIN', peerA.id, 12 * 60_000);
ok('前置：12 分钟前那笔写进去了', files().includes('pair-12MIN.json'), files().join(','));
pairing.listPending();
ok('★ 12 分钟前的**不出现在清单里也不算过期**', files().includes('pair-12MIN.json'), files().join(','));

makeComplete('pair-61MIN', peerB.id, 61 * 60_000);
const listed = pairing.listPending();
ok('★ 读路径（listPending/status）**不删**过期文件', files().includes('pair-61MIN.json'), '文件被读路径删了');
ok('清单里没有过期的', !listed.some((p) => p.pairingId === 'pair-61MIN'), listed.map((p) => p.pairingId).join(','));

// ★ 第五轮评审 #1 的现场：先「看一眼状态」，再看 accept 还能不能报出过期
const selAfterStatus = pairing.selectPending({});
ok('★ 先看状态之后，selectPending 仍然报出了过期的 id',
  Array.isArray(selAfterStatus.expiredIds) && selAfterStatus.expiredIds.includes('pair-61MIN'),
  JSON.stringify(selAfterStatus.expiredIds));
ok('★ 而且这时候才真删（selectPending 是写操作路径）', !files().includes('pair-61MIN.json'), files().join(','));

// 带 id 去接受一笔已经过期的：必须能说清是「过期」，不是「id 打错」
makeComplete('pair-GONE', peerA.id, 61 * 60_000);
const gone = pairing.selectPending({ pairingId: 'pair-GONE' });
ok('带 id 接受过期那笔 → id-not-found', gone.ok === false && gone.reason === 'id-not-found', JSON.stringify({ ok: gone.ok, reason: gone.reason }));
ok('★ 但它带回了 expiredIds，能说清是过期', (gone.expiredIds ?? []).includes('pair-GONE'), JSON.stringify(gone.expiredIds));

// purgeExpired 自己也能单独用
makeComplete('pair-PURGE', peerB.id, 61 * 60_000);
const n = pairing.purgeExpired();
ok('purgeExpired 真删并返回数量', n >= 1 && !files().includes('pair-PURGE.json'), `n=${n} files=${files().join(',')}`);

// ── ⑦b savePending 也要清（第六轮评审 #1 的现场）──────────────────
// CHANGELOG 写了「写路径（selectPending / savePending / abort）都调 purgeExpired」，
// 实际全仓只有 selectPending 调了。后果：requester 超时没人应、陌生人请求没理完
// —— 这两条「就这样算了」的路径根本不会走 accept，带 myTmpPriv 的 json 永久留盘。
pairing.clearPending();
makeComplete('pair-old', peerA.id, 2 * 60 * 60_000); // 2 小时前
ok('前置：2 小时前那笔在盘上', files().includes('pair-old.json'), files().join(','));
ok('listPending 看不到它（过期的）', !pairing.listPending().some((p) => p.pairingId === 'pair-old'), '居然列出来了');

// 只调 savePending 写一笔**新的** —— 不 accept、不 abort、不 select
pairing.savePending({
  pairingId: 'pair-new',
  peerFp: peerB.id,
  role: 'requester',
  sas: 'zzzzzzzzzzzz',
  at: new Date().toISOString(),
  myTmpPriv: 'priv-new',
  myTmpPub: 'pub-new',
  peerTmpPub: 'ptmp-new',
});
ok('★ savePending 顺手把 2 小时前那笔清了（第六轮的现场）', !files().includes('pair-old.json'), '还在：' + files().join(','));
ok('新那笔当然在', files().includes('pair-new.json'), files().join(','));

// ── ⑦c status 能看见过期（第六轮评审 #3）───────────────────────────
pairing.clearPending();
makeComplete('pair-STALE', peerA.id, 2 * 60 * 60_000);
const scan = pairing.scanPending();
ok('scanPending 被导出了（status 用它报过期数）', typeof pairing.scanPending === 'function', typeof pairing.scanPending);
ok('★ status 能数出「另有 N 笔已过期」', scan.expiredIds.includes('pair-STALE'), JSON.stringify(scan.expiredIds));
ok('scanPending 是只读的（不删）', files().includes('pair-STALE.json'), files().join(','));

// ── ⑧ legacy pending.json：接受之后必须一起删（否则能无限 accept）────
pairing.clearPending();
fs.writeFileSync(LEGACY, JSON.stringify({
  pairingId: 'pair-LEGACY',
  peerFp: peerA.id,
  role: 'responder',
  sas: '777777777777',
  at: new Date().toISOString(),
  myTmpPriv: 'legacy-priv',
  peerSigningPub: peerA.signing.publicKey,
  peerExchangePub: peerA.exchange.publicKey,
}, null, 2));
ok('前置：legacy pending.json 在', fs.existsSync(LEGACY), '不在');
ok('listPending 能拿到 legacy 那笔', pairing.listPending().some((p) => p.pairingId === 'pair-LEGACY'), pairing.listPending().map((p) => p.pairingId).join(','));

const legacyRes = acceptLikeIndex({ pairingId: 'pair-LEGACY' });
ok('legacy 那笔接受成功', legacyRes.ok === true, JSON.stringify({ ok: legacyRes.ok, reason: legacyRes.reason }));
ok('★ legacy pending.json 被删了（原来永远不删 → 能无限 accept）', !fs.existsSync(LEGACY), '还在');
ok('★ 接受后列表里不再有它', !pairing.listPending().some((p) => p.pairingId === 'pair-LEGACY'), pairing.listPending().map((p) => p.pairingId).join(','));

// ── ⑨ 静态：顺序必须是「写配置成功 → 才 commitPending」────────────────
const idx = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
ok('index.js 的 accept 用 selectPending', /pairing\.selectPending\(/.test(idx), '没找到');
ok('index.js 用了 commitPending', /pairing\.commitPending\(/.test(idx), '没找到');
ok('index.js 不再用 acceptPending', !/pairing\.acceptPending\(/.test(idx), '还有 acceptPending 调用');
const saveAt = idx.indexOf('saveConfig(next);', idx.indexOf("name: 'fishpal_accept'"));
const commitAt = idx.indexOf('pairing.commitPending(', idx.indexOf("name: 'fishpal_accept'"));
ok('★ commitPending 在 saveConfig **之后**（先写后删）', saveAt > 0 && commitAt > saveAt, `save=${saveAt} commit=${commitAt}`);
ok('applyPairing 补上了 sas', /sas:\s*mat\.sas/.test(idx), '没补');
ok('★ pruneExpired 空壳已删掉（不再有实现与注释相反的函数）', !/function pruneExpired/.test(fs.readFileSync(new URL('../lib/pairing.js', import.meta.url), 'utf8')), '空壳还在');
ok('★ loadPending 不再调 pruneExpired', !/loadPending\([^)]*\)[\s\S]{0,80}pruneExpired/.test(fs.readFileSync(new URL('../lib/pairing.js', import.meta.url), 'utf8')), '还在调');
ok('★ savePending 里有 purgeExpired', /export function savePending[\s\S]{0,600}purgeExpired\(\)/.test(fs.readFileSync(new URL('../lib/pairing.js', import.meta.url), 'utf8')), '没有');
ok('★ 启动时有兜底清理（完全不配对的人也能被清到）', /启动时清一次过期的 pending|pairing\.purgeExpired\(\)/.test(idx), '没找到');

ok('fishpal_status 列出了待确认的配对', /待确认的配对/.test(idx), '没列');
ok('empty 文案会区分「过期被清」', /超过 1 小时，已经清掉了/.test(idx), '没区分');

console.log('');
if (fails.length) {
  console.log('失败：');
  for (const f of fails) console.log('  ✗ ' + f);
  console.log(`结果：${pass} 通过，${fails.length} 失败`);
  process.exit(1);
}
console.log(`结果：${pass} 通过，0 失败`);
