/**
 * lib/bottle-gate.js 的验收。
 *
 * 重点三块：
 *   ① 开关（enabled / safeMode 三档）—— 关的时候要真的什么都不做
 *   ② 出站隐私预检 —— PII 命中就拦，保守档更严
 *   ③ 入站哈希去重 —— 同人同文丢、不同人同文留
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as gate from './lib/bottle-gate.js';

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log('ok   ' + name);
  } else {
    fail += 1;
    console.log('FAIL ' + name + (detail ? '  → ' + detail : ''));
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-gate-'));
const cfgOn = { bottle: { enabled: true, safeMode: 'default' } };
const cfgStrict = { bottle: { enabled: true, safeMode: 'conservative' } };
const cfgOffMode = { bottle: { enabled: true, safeMode: 'off' } };
const cfgDisabled = { bottle: { enabled: false, safeMode: 'default' } };

// ── 1. 开关 ─────────────────────────────────────────────────
ok('默认配置 → 开着', gate.enabled({}) === true);
ok('enabled=false → 关', gate.enabled(cfgDisabled) === false);
ok('safeMode=off → 关', gate.enabled(cfgOffMode) === false);
ok('认不出的模式 → 回 default 不是 off', gate.safeMode({ bottle: { safeMode: '乱写' } }) === 'default');
ok('真的 default', gate.safeMode(cfgOn) === 'default');
ok('真的 conservative', gate.safeMode(cfgStrict) === 'conservative');

// ── 2. 出站：关着就拦 ───────────────────────────────────────
const off = gate.checkOutbound('普通的一句话', cfgDisabled);
ok('功能关着 → 出站拦', off.ok === false && off.blocked === true);
ok('功能关着 → 理由说清楚', /关着/.test(off.reason), off.reason);

// ── 3. 出站：PII 命中 ───────────────────────────────────────
const piiHit = gate.checkOutbound('有事打我电话 13800138000 吧', cfgOn);
ok('手机号 → 拦', piiHit.blocked === true);
ok('手机号 → 命中里有「手机号」', piiHit.hits.some((h) => h.type === '手机号'), JSON.stringify(piiHit.hits));
ok('手机号 → 理由带名字', /手机号/.test(piiHit.reason), piiHit.reason);

const clean = gate.checkOutbound('今天去海边走了走，风挺大', cfgOn);
ok('普通闲聊 → 放行', clean.ok === true && clean.blocked === false);

// ── 4. 保守档更严 ───────────────────────────────────────────
// 24 位以上、含数字+大小写混合的串 —— default 不扫，conservative 扫
const entropy = 'token 是 AbC1dEf2GhI3jKl4MnO5pQr6 那种';
const a = gate.checkOutbound(entropy, cfgOn);
const b = gate.checkOutbound(entropy, cfgStrict);
ok('default 档：高熵串不拦', a.ok === true, JSON.stringify(a.hits));
ok('conservative 档：高熵串拦', b.blocked === true, JSON.stringify(b.hits));

// ── 5. 入站哈希去重 ─────────────────────────────────────────
const pkt1 = { type: 'bottle', anon_pub: 'pubA', text: '同样的正文', bottle_id: 'b1' };
const r1 = gate.checkInboundHash(dir, pkt1, cfgOn);
ok('第一次收到 → 不重复', r1.duplicate === false);
ok('返回了 hash', typeof r1.hash === 'string' && r1.hash.length === 64);

// 同一个人、同样的字、换个 bottle_id
const pkt2 = { type: 'bottle', anon_pub: 'pubA', text: '同样的正文', bottle_id: 'b2' };
const r2 = gate.checkInboundHash(dir, pkt2, cfgOn);
ok('同人同文换 id → 判重复', r2.duplicate === true);

// 换个人、同样的字
const pkt3 = { type: 'bottle', anon_pub: 'pubB', text: '同样的正文', bottle_id: 'b3' };
const r3 = gate.checkInboundHash(dir, pkt3, cfgOn);
ok('不同人同文 → 不重复（撞梗不是刷屏）', r3.duplicate === false);

// 回信不参与哈希去重
const reply = { type: 'bottle_reply', anon_pub: 'pubA', text: '同样的正文', bottle_id: 'b1' };
const r4 = gate.checkInboundHash(dir, reply, cfgOn);
ok('回信不走去重（有自己那条闸门）', r4.duplicate === false);

// 零宽字符改一下 —— 归一化后还是同一个哈希
const pkt5 = { type: 'bottle', anon_pub: 'pubA', text: '同样的正\u200b文', bottle_id: 'b5' };
const r5 = gate.checkInboundHash(dir, pkt5, cfgOn);
ok('改进零宽字符 → 仍判重复', r5.duplicate === true);

// ── 6. 状态 ─────────────────────────────────────────────────
const st = gate.status(cfgOn, dir);
ok('status 报开关', st.enabled === true);
ok('status 报模式', st.safeMode === 'default');
ok('status 报哈希库条数', st.hashCount >= 2, String(st.hashCount));
ok('status 报 PII 规则数', st.piiRules === 7, String(st.piiRules));

console.log('');
console.log(`合计：${pass} 通过，${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
