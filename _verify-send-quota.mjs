/**
 * 漂流瓶发送限流的验收（手册 6.7「发送限流」）。
 *
 * ★ 两条约束分别验，别混成一条：
 *   ① 单设备单日上限（DAILY_MAX 只/天，按**本地**日期换日）
 *   ② 同一匿名身份短时间投递上限（两只之间至少隔 MIN_GAP_MIN 分钟）
 *
 * ★ 时间全部注入 now，不靠真实等待 —— 靠 sleep 验间隔的测试要跑十分钟，
 *   那种测试最后一定会被注释掉。
 *
 * ★ 注入的 now 必须落在「今天」附近：loadSent 按真实 now 剪 30 天前的记录，
 *   用一个历史日期当 T0 会让刚写进去的账当场被当成过期清掉（自己造的假阴性）。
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

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-quota-'));
process.env.FISHPAL_HOME = home;

const bottle = await import('./lib/bottle.js');

const DAY = 86400_000;
const MIN = 60_000;
const MAX = bottle.DEFAULT_DAILY_MAX;
const GAP = bottle.DEFAULT_MIN_GAP_MIN;
const nowReal = new Date();
const today0 = (h = 0, s = 0) =>
  new Date(nowReal.getFullYear(), nowReal.getMonth(), nowReal.getDate(), h, 0, s, 0).getTime();
const tomorrow0 = (s = 0) =>
  new Date(nowReal.getFullYear(), nowReal.getMonth(), nowReal.getDate() + 1, 0, 0, s, 0).getTime();
const T0 = today0(0, 5);

console.log('（日上限 ' + MAX + ' 只 / 最短间隔 ' + GAP + ' 分钟）');

// ── 0. 空的时候 ────────────────────────────────────────────────
const q0 = bottle.checkSendQuota(home, { now: T0 });
ok('没发过 → 能发', q0.ok === true);
ok('没发过 → 今日已发 0', q0.usedToday === 0);
ok('没发过 → 剩余 = 上限', q0.remaining === MAX);
ok('没发过 → 没有理由', q0.reason === null);
ok('没发过 → 文件还没出现（不空建）', !fs.existsSync(path.join(home, 'bottle-sent.json')));

// ── 1. 记一笔之后：短时间隔生效 ────────────────────────────────
bottle.recordSent(home, { now: T0, draftId: 'bd_1' });
const q1 = bottle.checkSendQuota(home, { now: T0 + 30_000 });
ok('刚发完 30 秒 → 不能发', q1.ok === false);
ok('拒绝理由提到分钟', /分钟/.test(q1.reason || ''), q1.reason);
ok('给出还要等多少秒', q1.waitSec > 0 && q1.waitSec <= GAP * 60);
ok('给出下次可发的绝对时刻', q1.nextAllowedAt === T0 + GAP * MIN);
ok('今日已发 1', q1.usedToday === 1);
ok('剩余减 1', q1.remaining === MAX - 1);

// ── 2. 间隔到了就能发 ─────────────────────────────────────────
const q2 = bottle.checkSendQuota(home, { now: T0 + GAP * MIN });
ok('正好到了最短间隔 → 能发', q2.ok === true, q2.reason || '');
const q2b = bottle.checkSendQuota(home, { now: T0 + GAP * MIN - 1000 });
ok('差 1 秒 → 还是不能发（边界不是靠猜）', q2b.ok === false);

// ── 3. 逐只发到上限 ───────────────────────────────────────────
let t = T0;
for (let i = 2; i <= MAX; i++) {
  t = T0 + (i - 1) * GAP * MIN;
  ok('第 ' + i + ' 只之前还能发', bottle.checkSendQuota(home, { now: t }).ok === true);
  bottle.recordSent(home, { now: t, draftId: 'bd_' + i });
}
const qFull = bottle.checkSendQuota(home, { now: t + GAP * MIN });
ok('发到上限 → 不能再发', qFull.ok === false);
ok('理由说的是日上限（不是间隔）', /今天已经发过/.test(qFull.reason || ''), qFull.reason);
ok('今日已发 = 上限', qFull.usedToday === MAX);
ok('剩余 0', qFull.remaining === 0);
ok('下次可发 = 明天 0 点', qFull.nextAllowedAt === tomorrow0());

// ── 4. 跨日重置（按本地日期，不按 UTC）────────────────────────
const qTomorrow = bottle.checkSendQuota(home, { now: tomorrow0(1) });
ok('过了本地零点 → 能发了', qTomorrow.ok === true, qTomorrow.reason || '');
ok('过了零点 → 今日已发清零', qTomorrow.usedToday === 0);
ok('过了零点 → 余额回满', qTomorrow.remaining === MAX);
ok('昨天的记录还在（只是不算今天）', bottle.loadSent(home).length === MAX);

// ── 5. 自定义配额（配置能调，逻辑在后端）──────────────────────
const qCustom = bottle.checkSendQuota(home, { now: tomorrow0(1), dailyMax: 2, minGapMin: 1 });
ok('自定义 dailyMax=2 生效', qCustom.dailyMax === 2 && qCustom.remaining === 2);
const qBad = bottle.checkSendQuota(home, { now: tomorrow0(1), dailyMax: 0, minGapMin: -5 });
ok('dailyMax=0 兜底成至少 1', qBad.dailyMax >= 1);
ok('负数间隔兜底成 0（不至于永远不能发）', qBad.minGapMin === 0);

// ── 6. 失败不该占额度：只 recordSent 才记账 ───────────────────
const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-quota2-'));
const before = bottle.checkSendQuota(home2, { now: T0 });
ok('新目录能发', before.ok === true);
const after = bottle.checkSendQuota(home2, { now: T0 });
ok('没调 recordSent → 额度一点没少', after.remaining === before.remaining);

// ── 7. 落盘与容错 ─────────────────────────────────────────────
const raw = JSON.parse(fs.readFileSync(path.join(home, 'bottle-sent.json'), 'utf8'));
ok('落盘文件有 schemaVersion', raw.schemaVersion === 1);
ok('落盘是数组', Array.isArray(raw.sent));
ok('每条都带 draft id', raw.sent.every((s) => typeof s.draft === 'string'));

fs.writeFileSync(path.join(home, 'bottle-sent.json'), '{坏掉的 json', 'utf8');
ok('文件坏掉不崩、当成没发过', bottle.checkSendQuota(home, { now: T0 }).ok === true);
fs.writeFileSync(path.join(home, 'bottle-sent.json'), '{"sent":[{"at":null},{"at":"x"},null]}', 'utf8');
const qJunk = bottle.checkSendQuota(home, { now: T0 });
ok('脏记录不炸', qJunk.ok === true && qJunk.usedToday === 0);

// ── 8. 老记录会被清掉（文件不无限长）──────────────────────────
const home3 = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-quota3-'));
fs.writeFileSync(
  path.join(home3, 'bottle-sent.json'),
  JSON.stringify({ schemaVersion: 1, sent: [{ at: T0 - 40 * DAY, draft: 'old' }, { at: T0, draft: 'new' }] }),
  'utf8',
);
ok('40 天前的记录被过滤掉', bottle.loadSent(home3).length === 1);

// ── 9. 与决定的关系：配额不够时草稿必须原地不动 ───────────────
//   限流检查在 index.js 的 onBottle 里，顺序是「先查配额、再 approveDraft」——
//   这里验模块层的分层：check 返回 false 时调用方不该调 approveDraft。
const home4 = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-quota4-'));
const d = bottle.createDraft(home4, { text: '配额测试瓶' });
ok('草稿建出来了', d.ok === true);
for (let i = 0; i < MAX; i++) bottle.recordSent(home4, { now: T0 + i * GAP * MIN });
const blocked = bottle.checkSendQuota(home4, { now: T0 + MAX * GAP * MIN });
ok('额度用光时 check 给 false', blocked.ok === false);
ok('此时草稿仍然是 draft（没被偷放行）', bottle.listDrafts(home4).length === 1);
ok('approveDraft 本身不查配额（分层清楚）', (await bottle.approveDraft(home4, d.draft.id, new Date(T0).toISOString())).ok === true);

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
