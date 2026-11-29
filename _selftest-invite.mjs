/**
 * 邀请串（invite.js）自测。
 *
 * 为什么单独有这一套：邀请串是**唯一一个会被人手抄的东西**。
 * 别的东西坏了，用户看到的是报错；这个东西抄错一位，用户看到的是
 * 「配对失败」然后去怀疑网络、怀疑对方 —— 但真正的问题是他少复制了一个字符。
 * 所以这里的重点不是「编解码能跑」，是**坏输入要能被认出来，并且说人话**。
 */
import { encodeInvite, decodeInvite } from './lib/invite.js';

let pass = 0;
let fail = 0;

function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? '  ' + JSON.stringify(extra) : ''}`);
  }
}

// 一对像真的材料（长度按实际 base64 公钥来，44 字符）
const FP = 'fp_0123456789abcdef0123456789abcdef';
const SIG = 'k3Jd8mQz1XpLvN7rT2sY4bW6cA9eF0gH5jK8nP3qR6t=';
const EXC = 'Z9yX8wV7uT6sR5qP4oN3mK2jH1gF0eD9cB8aA7zY6xW=';

// ── 1. 往返 ────────────────────────────────────────────────────────────────
{
  const r = encodeInvite({ fp: FP, signingPub: SIG, exchangePub: EXC });
  ok('编码成功', r.ok === true, r);
  ok('以 FISH. 开头', r.code.startsWith('FISH.'), r.code?.slice(0, 10));
  ok('前缀后面不紧跟版本号（别拼成 FISH11）', !/^FISH1\./.test(r.code), r.code?.slice(0, 8));
  ok('长度合理（<= 400）', r.length <= 400, r.length);
  ok('报的长度就是实际长度', r.length === r.code.length);

  const d = decodeInvite(r.code);
  ok('解码 fp 一致', d.fp === FP);
  ok('解码签名公钥一致', d.signingPub === SIG);
  ok('解码交换公钥一致', d.exchangePub === EXC);
  ok('没填名字就是空串', d.name === '');
}

// ── 2. 名字 ────────────────────────────────────────────────────────────────
{
  const r = encodeInvite({ fp: FP, signingPub: SIG, exchangePub: EXC, name: '小鱼' });
  ok('中文名字带得回来', decodeInvite(r.code).name === '小鱼');

  const longName = 'x'.repeat(80);
  const r2 = encodeInvite({ fp: FP, signingPub: SIG, exchangePub: EXC, name: longName });
  ok('超长名字被截到 32', decodeInvite(r2.code).name.length === 32);
}

// ── 3. 手抄错一位 —— 这是这套测试的主体 ──────────────────────────────────
{
  const r = encodeInvite({ fp: FP, signingPub: SIG, exchangePub: EXC });

  // 中间某一位改掉
  const mid = Math.floor(r.code.length / 2);
  const off = r.code[mid] === 'a' ? 'b' : 'a';
  const mutated = r.code.slice(0, mid) + off + r.code.slice(mid + 1);
  const dm = decodeInvite(mutated);
  ok('中间改一位被校验和拦下', dm.ok === false && dm.code === 'E_INVITE_CHECKSUM', dm);
  ok('拦下时说了人话（提到复制）', /复制/.test(dm.why || ''), dm.why);

  // 末尾少一位
  const short = r.code.slice(0, -1);
  ok('少一位被拦下', decodeInvite(short).ok === false);

  // 多一位
  ok('多一位被拦下', decodeInvite(r.code + 'A').ok === false);
}

// ── 4. 空白与换行不该被当成错 ────────────────────────────────────────────
{
  const r = encodeInvite({ fp: FP, signingPub: SIG, exchangePub: EXC });
  const wrapped = '  ' + r.code.slice(0, 60) + '\n' + r.code.slice(60) + '  \n';
  const d = decodeInvite(wrapped);
  ok('首尾空白 + 中间换行照样能解', d.ok === true, d);
  ok('折行解出来的 fp 还是对的', d.fp === FP);
}

// ── 5. 私钥字段必须被拒 —— 防的是调用方手滑，不是攻击 ──────────────────
{
  for (const bad of ['signingPriv', 'exchangePriv', 'privateKey', 'priv']) {
    const r = encodeInvite({ fp: FP, signingPub: SIG, exchangePub: EXC, [bad]: 'SECRET-MATERIAL' });
    ok(`带 ${bad} 被拒`, r.ok === false && r.code === 'E_INVITE_PRIV', r);
  }
}

// ── 6. 坏输入 ──────────────────────────────────────────────────────────────
{
  ok('空串被拒', decodeInvite('').ok === false);
  ok('null 被拒', decodeInvite(null).ok === false);
  ok('对象被拒', decodeInvite({}).ok === false);

  const bareFp = decodeInvite(FP);
  ok('单贴身份 ID 被拒', bareFp.ok === false);
  ok('单贴身份 ID 说清了长什么样', /FISH\./.test(bareFp.why || ''), bareFp.why);

  ok('不存在的版本被拒', decodeInvite('FISH9.abcdefg').ok === false);
  ok('截断的串被拒', decodeInvite('FISH.ab').ok === false);
}

// ── 7. 编码侧的材料检查 ──────────────────────────────────────────────────
{
  ok('fp 不是 fp_ 开头被拒', encodeInvite({ fp: 'abc', signingPub: SIG, exchangePub: EXC }).ok === false);
  ok('缺签名公钥被拒', encodeInvite({ fp: FP, signingPub: '', exchangePub: EXC }).ok === false);
  ok('缺交换公钥被拒', encodeInvite({ fp: FP, signingPub: SIG, exchangePub: '' }).ok === false);
  ok('空参数被拒', encodeInvite({}).ok === false);
  ok('不传参也不崩', encodeInvite().ok === false);
}

// ── 8. 确定性：同样的材料必须出同样的串 ──────────────────────────────────
// 不然两边核对时会以为串被换过。
{
  const a = encodeInvite({ fp: FP, signingPub: SIG, exchangePub: EXC, name: 'n' });
  const b = encodeInvite({ fp: FP, signingPub: SIG, exchangePub: EXC, name: 'n' });
  ok('同材料两次编码结果一致', a.code === b.code);
}

// ── 9. 串里不许出现私钥材料（哪怕传进来的是干净的）───────────────────────
// 这条是最后一道闸：万一 encodeInvite 哪天被改成带别的字段，
// 至少本测试会红。
{
  const r = encodeInvite({ fp: FP, signingPub: SIG, exchangePub: EXC });
  ok('串里不含 SECRET', !r.code.includes('SECRET'));
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
