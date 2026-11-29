/**
 * 漂流瓶报文 expire 字段 + 昵称记忆的验收（手册 6.7 风控剩余项）。
 *
 * ★ expire_at 放进报文的意思是「收方不看发送方状态也能判断这只瓶子还新不新」。
 *   所以断言钉两件事：① 它是 sent_at + 保质期；② 算不出来时是 null，
 *   **不能**兜成「永不过期」—— 那等于把一个不知道的事说成确定的。
 *
 * ★ 昵称记忆只是提示，不是身份：换一把钥匙就是换一个人。断言里也钉了这条。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('ok   ' + name);
  } else {
    fail++;
    console.log('FAIL ' + name + (detail ? '  → ' + detail : ''));
  }
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-exp-'));
process.env.FISHPAL_HOME = home;

const bottle = await import('./lib/bottle.js');

const DAY = 86400_000;

// ── 1. expire_at 进报文 ────────────────────────────────────
const d = bottle.createDraft(home, { text: '一只会过期的瓶子', qqNick: '晚鱼' });
ok('草稿建好了', d.ok === true);
const sentAt = '2026-11-28T10:00:00.000Z';
const built = await bottle.buildBottlePacket(home, d.draft.id, sentAt);
ok('报文算出来了', built.ok === true);
ok('报文里有 expire_at', typeof built.packet.expire_at === 'string', String(built.packet.expire_at));
ok(
  'expire_at = 发送时间 + 7 天',
  Date.parse(built.packet.expire_at) - Date.parse(sentAt) === bottle.BOTTLE_TTL_DAYS * DAY,
  built.packet.expire_at,
);
ok('sent_at 原样保留', built.packet.sent_at === sentAt);
ok('正文还在', built.packet.text === '一只会过期的瓶子');
ok('昵称进了报文', built.packet.qq_nick === '晚鱼');
ok('正式 fp 不在报文里（匿名才算匿名）', !JSON.stringify(built.packet).includes('fp_'));

// ── 2. 时间算不出来 → null，不编 ────────────────────────────
const bad = await bottle.buildBottlePacket(home, d.draft.id, '不是时间');
ok('算不出时间时 expire_at 是 null', bad.packet.expire_at === null, String(bad.packet.expire_at));
ok('算不出时间也不炸', bad.ok === true);

// ── 3. 过期判据（跟 index.js 入站那条同一个算式）───────────
const expiredPkt = { expire_at: new Date(Date.now() - 1000).toISOString() };
const freshPkt = { expire_at: new Date(Date.now() + 10000).toISOString() };
const isExpired = (p) => {
  const ms = p && p.expire_at ? Date.parse(p.expire_at) : NaN;
  return Number.isFinite(ms) && Date.now() > ms;
};
ok('过期一秒 → 判过期', isExpired(expiredPkt) === true);
ok('还没到 → 不判过期', isExpired(freshPkt) === false);
ok('没有 expire_at 的老报文 → 不判过期（照常进审）', isExpired({}) === false);
ok('坏时间 → 不判过期（不知道就别丢）', isExpired({ expire_at: '坏' }) === false);

// ── 4. 昵称记忆 ───────────────────────────────────────────
const PUB = 'ANON_SIGN_PUB_1';
ok('没记过 → null', bottle.nickOf(home, PUB) === null);
const r1 = bottle.rememberNick(home, PUB, '晚鱼');
ok('记下来了', r1.ok === true && r1.nick === '晚鱼');
ok('查得到', bottle.nickOf(home, PUB) === '晚鱼');
ok('换个公钥查不到别人的名字', bottle.nickOf(home, 'ANON_SIGN_PUB_2') === null);
ok('空公钥不记（不把空白当成一个人）', bottle.rememberNick(home, '', 'X').ok === false);
ok('空昵称不记', bottle.rememberNick(home, PUB, '   ').ok === false);
ok('昵称超 20 字被截', bottle.rememberNick(home, 'P3', 'x'.repeat(50)).nick.length === 20);

// 换名：后来的覆盖先前的
bottle.rememberNick(home, PUB, '小鱼');
ok('同名钥匙换名字会覆盖', bottle.nickOf(home, PUB) === '小鱼');

// 落盘
const raw = JSON.parse(fs.readFileSync(path.join(home, 'bottle-nicks.json'), 'utf8'));
ok('落盘有 schemaVersion', raw.schemaVersion === 1);
ok('落盘结构是 nicks 对象', typeof raw.nicks === 'object' && raw.nicks[PUB].nick === '小鱼');

// 上限
for (let i = 0; i < 260; i++) bottle.rememberNick(home, 'BULK' + i, 'n' + i, { now: Date.now() + i });
ok('最多留 200 条（文件不无限长）', Object.keys(bottle.loadNicks(home)).length <= 200, String(Object.keys(bottle.loadNicks(home)).length));

// 坏文件容错
fs.writeFileSync(path.join(home, 'bottle-nicks.json'), '{坏 json', 'utf8');
ok('文件坏掉不炸', bottle.nickOf(home, PUB) === null);
ok('坏文件后还能重新记', bottle.rememberNick(home, PUB, '重新开始').ok === true);

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
