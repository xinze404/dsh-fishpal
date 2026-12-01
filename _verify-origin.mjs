// 验收：消息出处（origin）全链路 —— 2026-11-29 用户提的「每扇窗都要带自己的代码」
//
// 背景：一条 fishpal 身份线可能同时挂着好几扇窗（工作窗 / 别的项目窗 / QQ 线），
//       对端只看得到同一个 fp + 签名，分不出是谁发的 —— 21:37 就因此按 question 答错了窗。
//
// 这份脚本验四件事：
//   ① 发送端能带 origin，且长度被截到 64
//   ② 接收方的包裹里渲染出 origin="…"，一眼看得出出处
//   ③ 不带 origin 时，消息里是 null、包裹里干脆不出现这个属性（不污染老消息）
//   ④ 加了 origin 不影响签名面（signingInput 不包含它 —— 老版本照收不误）

import * as P from './lib/protocol.js';

let pass = 0;
const fail = [];
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail.push(name + (extra ? ` — ${extra}` : '')); console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
};

const base = { type: 'chat', from: 'fp_aaaabbbbccccdddd', text: '你好', seq: 1 };

console.log('① 发送端带 origin');
const m1 = P.newMessage({ ...base, origin: '工作窗' });
ok('origin 字段落在消息上', m1.origin === '工作窗', `实际 ${JSON.stringify(m1.origin)}`);
const long = 'x'.repeat(200);
const m2 = P.newMessage({ ...base, origin: long });
ok('超长 origin 被截到 64', String(m2.origin).length === 64, `实际 ${String(m2.origin).length}`);
const m3 = P.newMessage({ ...base });
ok('不传 origin → null', m3.origin === null, `实际 ${JSON.stringify(m3.origin)}`);

console.log('\n② 接收方包裹里看得见出处');
const w1 = P.wrapForInjection(m1);
ok('包裹里有 origin="工作窗"', w1.includes('origin="工作窗"'), w1.split('\n')[0]);
ok('包裹仍是完整的 fishpal-message', w1.includes('<fishpal-message ') && w1.includes('</fishpal-message>'));
const w3 = P.wrapForInjection(m3);
ok('不带 origin 的老消息，包裹里不出现 origin 属性', !w3.includes('origin="'), w3.split('\n')[0]);

console.log('\n③ 转义安全（origin 是外部可控的）');
const evil = '"><script>alert(1)</script>';
const m4 = P.newMessage({ ...base, origin: evil });
const w4 = P.wrapForInjection(m4);
ok('尖括号引号都被转义', !w4.includes('<script>') && w4.includes('&quot;'), w4.split('\n')[0]);

console.log('\n④ 签名面没被改动（向后兼容）');
const siA = P.signingInput(m1);
const m1b = { ...m1, origin: '另一扇窗' };      // 同一条消息，只换 origin
const siB = P.signingInput(m1b);
ok('同一消息只换 origin → 签名输入完全不变', siA === siB, `${siA} / ${siB}`);
ok('signingInput 仍然覆盖 id/thread/from/text', siA.split('|').length === 4, siA);

console.log(`\n合计：${pass} 通过，${fail.length} 失败`);
if (fail.length) { fail.forEach((f) => console.log('  ✗ ' + f)); process.exit(1); }
