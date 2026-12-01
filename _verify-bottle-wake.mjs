// 验证：漂流瓶放行后会**叫醒**鱼（followup），不是只投进收件箱（inject）。
// 2026-11-30 的真 bug（用户：「同意给鱼看的时候没有任何反应」）——
// 现场证据：会话里只有两条 agent/inbox/spliced，一个 turn/start 都没有。
//
// 同时确认这个改动没有把别的类型带跑。

import assert from 'node:assert/strict';
import { primitiveFor } from './lib/protocol.js';

let pass = 0;
const ok = (name, got, want) => {
  assert.equal(got, want, `${name}：got ${got}, want ${want}`);
  pass++;
  console.log(`  ✓ ${name} → ${got}`);
};

console.log('漂流瓶叫醒');
ok('bottle 走 followup', primitiveFor('bottle'), 'followup');
ok('bottle_reply 走 followup', primitiveFor('bottle_reply'), 'followup');

console.log('没被带跑');
ok('question 仍 followup', primitiveFor('question'), 'followup');
ok('chat 仍 inject', primitiveFor('chat'), 'inject');
ok('share 仍 inject', primitiveFor('share'), 'inject');
assert.equal(primitiveFor('visit'), null, 'visit 属于控制报文，不注入 —— 不是本次改动范围');
pass++;
console.log('  ✓ visit 仍是控制报文（不注入）');
ok('answer（非自邀）仍 inject', primitiveFor('answer'), 'inject');
ok('answer（自邀）仍 followup', primitiveFor('answer', { isAnswerToMyQuestion: true }), 'followup');
ok('steer 仍 steer', primitiveFor('steer'), 'steer');
ok('handoff 仍 followup', primitiveFor('handoff'), 'followup');
assert.equal(primitiveFor('recall'), null, '控制报文不该注入');
pass++;
console.log('  ✓ 控制报文仍返回 null');

console.log(`\n结果：${pass} 通过，0 失败`);
