import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

const tmp = path.join(os.tmpdir(), 'fpcp-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.FISHPAL_HOME = tmp.replace(/\\/g, '/');

const cp = await import('./lib/config-pack.js');
const { ensureIdentity } = await import('./lib/identity.js');
const { createConfig, saveConfig } = await import('./lib/config.js');
const { readFriend, listFriends } = await import('./lib/friends.js');
const { ensureHome } = await import('./lib/home.js');
const { loadFriends, saveFriends } = await import('./lib/guard.js');

// 造好友：写进 friends.json 的 peers（fs 只认这里）
function putFriends(list) {
  const f = loadFriends();
  f.peers = f.peers || {};
  for (const [fp, d] of list) f.peers[fp] = { fp, paired: true, ...d };
  saveFriends(f);
}
function setPeer(fp, d) {
  const f = loadFriends();
  f.peers = f.peers || {};
  f.peers[fp] = { ...(f.peers[fp] || { fp }), ...d };
  saveFriends(f);
}

ensureHome();
const { identity } = ensureIdentity();
const cfg = createConfig({ me: '测试鱼', meFp: identity.id });
cfg.broker = 'wss://test.example/mqtt';
cfg.interactionLevel = 'advise';
saveConfig(cfg);

putFriends([
  ['fp_aaa', { name: '阿鲸', alias: '鲸', trustLevel: 'trusted', level: 'advise', pinned: true }],
  ['fp_bbb', { name: '小白', trustLevel: 'stranger' }],
  ['fp_ccc', { name: '丙', trustLevel: 'trusted', hidden: true, privacyList: ['不能说的事'] }],
]);

const checks = [];
const add = (n, ok) => checks.push([n, ok]);

add('前置：列表能读到 3 个', listFriends({ includeHidden: true }).length === 3);

// ① 打包
const out1 = path.join(tmp, 'pack1.json');
const r1 = cp.packConfig({ out: out1 });
add('打包有路径', typeof r1.path === 'string');
add('文件真的写了', fs.existsSync(out1));
add('字节数 > 0', r1.bytes > 0);
add('好友数 = 3', r1.counts.friends === 3);

// ② 安全边界：包里不能有私钥
const raw1 = fs.readFileSync(out1, 'utf8');
add('不含 privateKey', !raw1.includes('privateKey'));
add('不含 PEM 头', !raw1.includes('BEGIN'));
const pack1 = JSON.parse(raw1);
add('没有 identity 对象', !('identity' in pack1));
add('fromIdentity 只是 id', pack1.fromIdentity === identity.id);

// ③ 两次导出内容哈希一致
const out2 = path.join(tmp, 'pack2.json');
const r2 = cp.packConfig({ out: out2 });
add('两次 plainSha256 相同', r1.plainSha256 === r2.plainSha256);
add('两次全文哈希不同（含时间戳）', r1.sha256 !== r2.sha256);

// ④ 读包
const rd = cp.readPack(out1);
add('readPack ok', rd.ok === true);
add('readPack sha256 64 位', typeof rd.sha256 === 'string' && rd.sha256.length === 64);

// ⑤ 篡改 → 拒
const tampered = path.join(tmp, 'bad.json');
const bad = JSON.parse(raw1);
bad.friends[0].alias = '被改过了';
fs.writeFileSync(tampered, JSON.stringify(bad), 'utf8');
const rdBad = cp.readPack(tampered);
add('篡改后被拒 E_HASH', rdBad.ok === false && rdBad.error === 'E_HASH');

// ⑥ 版本不对 → 拒
const wrongVer = path.join(tmp, 'v9.json');
fs.writeFileSync(wrongVer, JSON.stringify({ ...bad, version: 9, plainSha256: null }), 'utf8');
const rdVer = cp.readPack(wrongVer);
add('版本 v9 被拒 E_VERSION', rdVer.ok === false && rdVer.error === 'E_VERSION');

// ⑦ inspect
const ins = cp.inspectPack(out1);
add('inspect 好友数 3', ins.ok && ins.friendCount === 3);
add('inspect 标出隐私清单', ins.friends.some((f) => f.fp === 'fp_ccc' && f.hasPrivacy));

// ⑧ merge：本地已有的不动
setPeer('fp_aaa', { alias: '本地改的名字' });
const ap = cp.applyPack(out1, { mode: 'merge' });
add('merge ok', ap.ok === true);
add('merge 没动已有 fp_aaa', readFriend('fp_aaa').alias === '本地改的名字');
add('merge 记了 kept', ap.kept.includes('fp_aaa'));

// ⑨ replace：覆盖
const ap2 = cp.applyPack(out1, { mode: 'replace' });
add('replace ok', ap2.ok === true);
add('replace 覆盖了 fp_aaa', readFriend('fp_aaa').alias === '鲸');
add('replace 记了 overwritten', ap2.overwritten.includes('fp_aaa'));

// ⑩ 身份文件没被动过
const idPath = path.join(tmp, 'identity.json');
const h1 = fs.existsSync(idPath) ? crypto.createHash('sha256').update(fs.readFileSync(idPath)).digest('hex') : 'n/a';
cp.applyPack(out1, { mode: 'replace' });
const h2 = fs.existsSync(idPath) ? crypto.createHash('sha256').update(fs.readFileSync(idPath)).digest('hex') : 'n/a';
add('身份文件哈希不变', h1 === h2);
add('身份文件确实存在', fs.existsSync(idPath));

let ok = 0;
const failedNames = [];
for (const [n, hit] of checks) {
  if (hit) ok++;
  else failedNames.push(n);
  console.log('  ' + (hit ? '✓' : '✗') + ' ' + n);
}
console.log('  包 ' + fs.statSync(out1).size + ' 字节');
if (failedNames.length) console.log('  没过：' + failedNames.join(' / '));
console.log('结果：' + ok + ' 通过，' + (checks.length - ok) + ' 失败');

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
process.exit(ok === checks.length ? 0 : 1);
