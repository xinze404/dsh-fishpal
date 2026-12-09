/**
 * C8：PII 归一化硬化（2026-12-08，外部评审 #7/#8/#9/#10）。
 *
 * 锁住四件：
 *   ① 不可见/变形字符不再能带着手机号穿透（软连字符、LRM、组合附加符、阿拉伯-印度数字）
 *   ② 同一批变体的 content_hash 必须相等（否则插一个不可见字符就能绕过去重）
 *   ③ 命中计数不重复（1 个号不许报 2 个）
 *   ④ 带分隔符的手机号也按手机号拦
 */
import { scanPii, contentHash, normalizeForScan } from '../lib/pii.js';

let pass = 0;
const fails = [];
const ok = (n) => { pass += 1; console.log('  PASS  ' + n); };
const no = (n, why) => { fails.push(n + ' → ' + why); console.log('  FAIL  ' + n + '  → ' + why); };

const blocked = (t) => scanPii(t).blocked === true;
const countOf = (t, type = '手机号') => {
  const h = scanPii(t).hits.find((x) => x.type === type);
  return h ? h.count : 0;
};

// ① 变形字符穿透
const evasive = [
  ['软连字符', '138\u00ad0013\u00ad8000'],
  ['LRM', '138\u200e0013\u200e8000'],
  ['组合附加符', '13\u03018\u03010013\u03018000'],
  ['阿拉伯-印度数字', '\u0661\u0663\u0668\u0660\u0660\u0661\u0663\u0668\u0660\u0660\u0660'],
  ['扩展阿拉伯数字', '\u06f1\u06f3\u06f8\u06f0\u06f0\u06f1\u06f3\u06f8\u06f0\u06f0\u06f0'],
];
for (const [name, t] of evasive) {
  blocked(t) ? ok(`${name} 变形 → 拦住`) : no(`${name} 变形`, '仍能穿透: ' + JSON.stringify(t));
}

// ② contentHash 对同一批变体相等（去重键不能被不可见字符换掉）
const base = '13800138000';
const hashes = [base, '138\u00ad0013\u00ad8000', '138\u200e0013\u200e8000', '13\u03018\u030100138000'].map((t) =>
  contentHash('fp_test', t),
);
new Set(hashes).size === 1 ? ok('contentHash 对变形写法相等（插不可见字符换不了去重键）') : no('contentHash', '出现了 ' + new Set(hashes).size + ' 种 hash');

// ③ 计数不重复
{
  const c1 = countOf('我在，号码 13800138000');
  c1 === 1 ? ok('中文标点正文里 1 个手机号只算 1 次') : no('计数', '报成 ' + c1);
  const c2 = countOf('13800138000 和 １３８００１３８０００');
  c2 === 1 ? ok('半角 + 全角写同一个号也只算 1 次') : no('计数(全角)', '报成 ' + c2);
  const c3 = countOf('13800138000 和 13900139000');
  c3 === 2 ? ok('两个不同的号仍然算 2 次') : no('计数(两个号)', '报成 ' + c3);
}

// ④ 分隔写法
for (const t of ['138-0013-8000', '(138)0013-8000', '138 0013 8000', '+86 138 0013 8000']) {
  blocked(t) ? ok(`分隔写法「${t}」被拦`) : no(`分隔写法「${t}」`, 'PASS 了');
}

// ⑤ 不误伤：普通数字/工单号不该被当手机号
{
  const normal = ['端口 8080，路径 D:\\fishpal', '订单号 20261208001', '时间 12:34:56'];
  const bad = normal.filter((t) => blocked(t));
  bad.length === 0 ? ok('普通数字不误伤') : no('误伤', bad.join(' / '));
}

// ⑥ normalizeForScan 输出干净
{
  const n = normalizeForScan('1\u00ad3\u0668');
  n === '138' ? ok('归一化把软连字符剥掉、阿拉伯数字折成 ASCII') : no('归一化', JSON.stringify(n));
}

// ⑦ 邮箱里插不可见字符：只算 1 个，样本是完整地址的头（外部评审 #5）
{
  const h = scanPii('ab\u200bcd@qq.com').hits.find((x) => x.type === '邮箱地址');
  (h && h.count === 1) ? ok('带不可见字符的邮箱只计 1 次') : no('邮箱计数', h ? 'count=' + h.count : '没命中');
  (h && String(h.sample).startsWith('abc')) ? ok('样本是完整地址的头（不是半截 cd@）') : no('邮箱样本', h ? h.sample : '无');
}

// ⑧ 空白折叠：多敲一个空格不能变成新瓶子（外部评审 #6）
{
  const a = contentHash('fp_test', '打给我 13800138000');
  const b = contentHash('fp_test', '打给我  13800138000');
  a === b ? ok('连续空白折叠进 contentHash（加一个空格换不了去重键）') : no('空白折叠', '两个 hash 不同');
}

console.log(`\n结果：${pass} 通过，${fails.length} 失败`);
process.exit(fails.length ? 1 : 0);
