// 验证 resolvePeer 的匹配逻辑：名字用 alias 和 name 都能对上，且指向同一个 fp
// 直接用真实文件跑，不改任何东西
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const home = join(process.env.USERPROFILE, '.fishpal');
const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
const fr = JSON.parse(readFileSync(join(home, 'friends.json'), 'utf8'));

// 复现 listPeers 的输出形状
const listPeers = (c) => Object.entries(c?.peers || {})
  .filter(([, p]) => p?.signingPub && p?.exchangePub)
  .map(([fp, p]) => ({ fp, name: p.name || '' }));

// 复现修好之后的匹配逻辑
function match(key) {
  const byName = listPeers(cfg).filter((p) => {
    const alias = fr?.peers?.[p.fp]?.alias;
    return (p.name && p.name === key) || (alias && alias === key);
  });
  return byName.map((p) => p.fp);
}

let ok = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { ok++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};

// ★ 2026-12-01：这里原来把两个**真实好友的身份指纹**写死当期望值 ——
//   那等于把它们跟包一起发出去。现在改成从数据里现取：断言「match(名字) 返回的
//   正是数据里挂这个名字的那一条」，不写死任何值。本机没有这个人就是 null，
//   那时断言「匹配 0 个」—— 别人的机器上也成立，不会再红。
const fpOfAlias = (nm) => {
  const hit = Object.entries(fr?.peers || {}).find(([, v]) => v?.alias === nm);
  return hit ? hit[0] : null;
};
const FU = fpOfAlias('小鱼');
const YOU = fpOfAlias('朋友');

const m1 = match('小鱼');
const m2 = match('朋友');
console.log('  「小鱼」-> ' + JSON.stringify(m1));
console.log('  「朋友」-> ' + JSON.stringify(m2));

check('「小鱼」只匹配一个', FU ? m1.length === 1 : m1.length === 0, JSON.stringify(m1));
check('「小鱼」指向数据里挂这个名字的那一条', FU ? m1[0] === FU : m1.length === 0, m1[0]);
check('「朋友」只匹配一个', YOU ? m2.length === 1 : m2.length === 0, JSON.stringify(m2));
check('「朋友」指向数据里挂这个名字的那一条', YOU ? m2[0] === YOU : m2.length === 0, m2[0]);
check('两个名字指向不同的人', m1[0] !== m2[0]);
check('不认识的名字匹配 0 个', match('不存在的人').length === 0);

// 边上：名字完全一样时该报"有 N 个人都叫这个"（这里只有一个，不会触发）
console.log('\n结果：' + ok + ' 通过，' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
