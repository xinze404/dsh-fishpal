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

// 真实数据：alias 小鱼 = fp_4202，alias 朋友 = fp_e21c
const FU = 'fp_42025ef1d9be1fab7a1637839433509d'; // 小鱼
const YOU = 'fp_e21c07b34b22f0a7e658cacda7705418'; // 朋友

const m1 = match('小鱼');
const m2 = match('朋友');
console.log('  「小鱼」-> ' + JSON.stringify(m1));
console.log('  「朋友」-> ' + JSON.stringify(m2));

check('「小鱼」只匹配一个', m1.length === 1, JSON.stringify(m1));
check('「小鱼」指向 fp_4202', m1[0] === FU, m1[0]);
check('「朋友」只匹配一个', m2.length === 1, JSON.stringify(m2));
check('「朋友」指向 fp_e21c', m2[0] === YOU, m2[0]);
check('两个名字指向不同的人', m1[0] !== m2[0]);
check('不认识的名字匹配 0 个', match('不存在的人').length === 0);

// 边上：名字完全一样时该报"有 N 个人都叫这个"（这里只有一个，不会触发）
console.log('\n结果：' + ok + ' 通过，' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
