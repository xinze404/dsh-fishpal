/**
 * 预算自测（规格 10.4）。
 *
 * 验四件事：
 *   ① 三级阈值准不准（80/95/100 都恰好在边界上）
 *   ② 预扣 → 确认 / 返还，账算得对，且并发不会冲过上限
 *   ③ 两池隔离：闲聊池烧满不能把业务池拖死
 *   ④ 硬停 vs 手动暂停：两种状态都要拦，但得能分开认
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TMP = path.join(os.tmpdir(), 'fishpal-budget-test-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;

const B = await import('./lib/budget.js');

let pass = 0;
let fail = 0;
const ok = (cond, label, extra) => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra ? '  → ' + JSON.stringify(extra) : ''));
  }
};
const near = (a, b, tol = 0.001) => Math.abs(a - b) <= tol;

function freshLedger() {
  try {
    fs.unlinkSync(B.LEDGER_FILE);
  } catch {}
  try {
    fs.unlinkSync(B.STATE_FILE);
  } catch {}
}

// ── ① token 估算 ──────────────────────────────────────────────────────────
ok(B.estimateTokens('你好') === 2, '中文 2 字 = 2 token');
ok(B.estimateTokens('') === 0, '空串 = 0');
ok(B.estimateTokens('abcdefgh') === 2, '英文 8 字符 ≈ 2 token');
ok(B.estimateTokens('你好world') === 2 + 2, '中英混排');
ok(B.messageTokens('你好') > 2, '消息带协议开销，比正文多');

// ── ② 期间起点 ────────────────────────────────────────────────────────────
{
  const now = new Date('2026-11-27T15:30:00+08:00').getTime();
  const d = new Date(B.periodStart('daily', now));
  ok(d.getHours() === 0 && d.getDate() === 27, 'daily 从当天 0 点算');
  const m = new Date(B.periodStart('monthly', now));
  ok(m.getDate() === 1 && m.getMonth() === 10, 'monthly 从当月 1 号算');
  ok(B.periodStart('total', now) === 0, 'total 永不清零');
}

// ── ③ 配置兜底 ────────────────────────────────────────────────────────────
{
  const bc = B.budgetConfig({});
  ok(bc.enabled === true, '默认开启（出厂兜底）');
  ok(bc.period === 'daily', '默认 daily');
  ok(bc.tokenCap > 0, '业务池有默认上限');
  ok(bc.chatShareTokenCap < bc.tokenCap, '闲聊池默认比业务池低');
  const bc2 = B.budgetConfig({ budget: { enabled: false, tokenCap: 100 } });
  ok(bc2.enabled === false && bc2.tokenCap === 100, '配置能覆盖');
}

// ── ④ 三级阈值 ────────────────────────────────────────────────────────────
{
  freshLedger();
  const cfg = { budget: { enabled: true, period: 'total', tokenCap: 1000, chatShareTokenCap: 1000 } };

  // 0%
  let r = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 0 });
  ok(r.level === B.LEVEL.OK && r.allow === true, '0% → ok，放行');

  // 79% ok
  B.commit({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 790 });
  r = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 0 });
  ok(r.level === B.LEVEL.OK && near(r.ratio, 0.79), '79% → ok', { ratio: r.ratio });

  // 80% warn（边界）
  B.commit({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 10 });
  r = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 0 });
  ok(r.level === B.LEVEL.WARN && r.allow === true, '80% → warn，仍然放行', { ratio: r.ratio });

  // 95% critical（边界）
  B.commit({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 150 });
  r = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 0 });
  ok(r.level === B.LEVEL.CRITICAL && r.allow === true, '95% → critical，仍然放行', { ratio: r.ratio });

  // 100% stop（边界）
  B.commit({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 50 });
  r = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 0 });
  ok(r.level === B.LEVEL.STOP && r.allow === false, '100% → stop，硬停', { ratio: r.ratio, allow: r.allow });

  // 硬停时哪怕 1 token 也不放
  r = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 1 });
  ok(r.allow === false && /硬停|用完/.test(r.reason), '满额后 1 token 也拦');
}

// ── ⑤ 预扣 → 确认 / 返还 ──────────────────────────────────────────────────
{
  freshLedger();
  const cfg = { budget: { enabled: true, period: 'total', tokenCap: 1000, chatShareTokenCap: 1000 } };

  const rsv = B.reserve({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 300 });
  let u = B.usage({ cfg, pool: B.POOL.BIZ });
  ok(u.used === 0 && u.reserved === 300, '预扣只占不花', u);

  B.commit({ reserveId: rsv.id, peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 280 });
  u = B.usage({ cfg, pool: B.POOL.BIZ });
  ok(u.used === 280 && u.reserved === 0, '确认后：用量 280，占用清零', u);

  // 返还
  const rsv2 = B.reserve({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 200 });
  B.refund({ reserveId: rsv2.id, peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 200 });
  u = B.usage({ cfg, pool: B.POOL.BIZ });
  ok(u.used === 280 && u.reserved === 0, '返还后用量不变、占用清零', u);
}

// ── ⑥ 并发：三个 400 的预扣不能一起冲过 1000 ──────────────────────────────
{
  freshLedger();
  const cfg = { budget: { enabled: true, period: 'total', tokenCap: 1000, chatShareTokenCap: 1000 } };

  const a = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 400 });
  ok(a.allow === true, '第一笔 400 放行');
  B.reserve({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 400 });

  const b = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 400 });
  ok(b.allow === true, '第二笔 400 放行（累计 800）');
  B.reserve({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 400 });

  const c = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 400 });
  ok(c.allow === false, '★ 第三笔 400 被拦（400+400+400 > 1000）', { allow: c.allow, reserved: c.reserved });
}

// ── ⑦ 两池隔离 ────────────────────────────────────────────────────────────
{
  freshLedger();
  const cfg = { budget: { enabled: true, period: 'total', tokenCap: 1000, chatShareTokenCap: 100 } };

  B.commit({ peerFp: 'fp_a', pool: B.POOL.CHAT, tokens: 100 });
  const chat = B.checkOutbound({ cfg, pool: B.POOL.CHAT, tokens: 1 });
  ok(chat.allow === false, '闲聊池满 → 闲聊被拦');
  const biz = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 1 });
  ok(biz.allow === true, '★ 闲聊满不影响业务池', { bizUsed: biz.used, bizCap: biz.cap });

  // 反过来：业务池满不该自动掐闲聊（除非整体硬停）
  const rep = B.report({ cfg });
  ok(rep.pools.chat.used === 100, 'report 里闲聊池用量对');
  ok(rep.hardStop === true, '★ 有一池满就整体 hardStop（规格：停止全部出站）', rep.pools);
}

// ── ⑧ 按好友隔离 ──────────────────────────────────────────────────────────
{
  freshLedger();
  const cfg = { budget: { enabled: true, period: 'total', tokenCap: 1000, chatShareTokenCap: 1000 } };
  B.commit({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 500 });
  B.commit({ peerFp: 'fp_b', pool: B.POOL.BIZ, tokens: 100 });

  const ua = B.usage({ cfg, peerFp: 'fp_a', pool: B.POOL.BIZ });
  const ub = B.usage({ cfg, peerFp: 'fp_b', pool: B.POOL.BIZ });
  ok(ua.used === 500, 'fp_a 自己算 500', ua.used);
  ok(ub.used === 100, 'fp_b 自己算 100', ub.used);

  const rep = B.report({ cfg });
  ok(rep.byPeer['fp_a'] === 500 && rep.byPeer['fp_b'] === 100, 'report 按好友分布对', rep.byPeer);
}

// ── ⑨ 手动暂停 vs 硬停 ────────────────────────────────────────────────────
{
  freshLedger();
  const cfg = { budget: { enabled: true, period: 'total', tokenCap: 1000, chatShareTokenCap: 1000 } };

  B.setPaused(true, '主人临时叫停');
  const r1 = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 1 });
  ok(r1.allow === false && /暂停/.test(r1.reason), '手动暂停 → 拦', r1.reason);

  const rep1 = B.report({ cfg });
  ok(rep1.paused === true && rep1.hardStop === false && rep1.pausedStop === true, 'report 能分开认：暂停 ≠ 硬停', {
    paused: rep1.paused,
    hardStop: rep1.hardStop,
    pausedStop: rep1.pausedStop,
  });

  B.setPaused(false);
  const r2 = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 1 });
  ok(r2.allow === true, '恢复后放行');
}

// ── ⑩ 关掉预算就全放行 ────────────────────────────────────────────────────
{
  freshLedger();
  const cfg = { budget: { enabled: false, period: 'total', tokenCap: 1, chatShareTokenCap: 1 } };
  B.commit({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 99999 });
  const r = B.checkOutbound({ cfg, pool: B.POOL.BIZ, tokens: 99999 });
  ok(r.allow === true, '预算关了 → 不拦（但账照记）');
  const u = B.usage({ cfg, pool: B.POOL.BIZ });
  ok(u.used === 99999, '关了也照记账', u.used);
}

// ── ⑪ withReservation：成功 commit、失败 refund ───────────────────────────
{
  freshLedger();
  const cfg = { budget: { enabled: true, period: 'total', tokenCap: 1000, chatShareTokenCap: 1000 } };

  await B.withReservation({ cfg, peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 100 }, async () => 'done');
  let u = B.usage({ cfg, pool: B.POOL.BIZ });
  ok(u.used === 100 && u.reserved === 0, '成功路径：确认扣减', u);

  let threw = false;
  try {
    await B.withReservation({ cfg, peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 200 }, async () => {
      throw new Error('推理失败');
    });
  } catch {
    threw = true;
  }
  u = B.usage({ cfg, pool: B.POOL.BIZ });
  ok(threw && u.used === 100 && u.reserved === 0, '★ 失败路径：钱退回来、占用归零', u);
}

// ── ⑫ 账本是追加式，坏行不影响 ────────────────────────────────────────────
{
  freshLedger();
  fs.appendFileSync(B.LEDGER_FILE, 'not json at all\n');
  const cfg = { budget: { enabled: true, period: 'total', tokenCap: 1000, chatShareTokenCap: 1000 } };
  B.commit({ peerFp: 'fp_a', pool: B.POOL.BIZ, tokens: 50 });
  const u = B.usage({ cfg, pool: B.POOL.BIZ });
  ok(u.used === 50, '账本有坏行也能读出正常记账', u.used);
  const lines = fs.readFileSync(B.LEDGER_FILE, 'utf8').trim().split('\n');
  ok(lines.length === 2, '原坏行没被改写（追加式）', lines.length);
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
console.log('临时目录：' + TMP);
process.exit(fail ? 1 : 0);
