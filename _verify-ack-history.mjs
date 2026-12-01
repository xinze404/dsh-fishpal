/**
 * 回信「已送达 / 可能没送到」的验收
 *
 * ★ 背景（2026-11-30 用户：「那你继续吧」）：
 *   之前 UI 只敢写「等确认」—— 因为 `markAcked` 收到 ACK 就把记录删干净，
 *   没有历史，就分不出「送到了」和「不知道」。
 *   删掉的是**记录**，不是**事实**：那只信确实送到了。
 *   所以这次加了一份结案历史，界面才说得出三样：
 *     等确认 / 已送达（收到回执）/ 可能没送到（放弃或过期）
 *
 * ★ 措辞边界（写进代码也写进这里）：
 *   'acked' 只代表**收到了 ACK 回执**，不等于「对方读了」。
 *   界面写「已送达」可以，写「对方看到了」不行 —— 前者是协议事实，后者是编的。
 *
 * 验收分三块：
 *   ① 数据层：markAcked / recordHistory / listHistory / purgeHistory 真跑
 *   ② 过期迁移：purgePending 清掉之前要留一笔，不能凭空消失
 *   ③ UI 三层：node --check + renderUi 返回字符串 + <script> 能编译
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const ROOT = path.dirname(decodeURIComponent(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-ackhist-'));
process.env.FISHPAL_HOME = TMP;
process.env.FISHPAL_DATA_DIR = TMP;

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log('  PASS ' + name);
  } else {
    fail += 1;
    console.log('  FAIL ' + name + (detail ? ' → ' + detail : ''));
  }
}

const ack = await import(pathToFileURL(path.join(ROOT, 'lib', 'bottle-ack.js')).href);

console.log('\n── ① 数据层 ──');
const D = TMP;

// 干净的初始状态
ok('初始无历史', ack.listHistory(D).length === 0);

// 加入 pending 再 ACK → 应该留一笔 acked
ack.addPending(D, 'BOT-AAA');
ok('addPending 后有 1 条待确认', Object.keys(ack.listPending(D)).length === 1);
ack.markAcked(D, 'BOT-AAA');
ok('markAcked 后 pending 清空', Object.keys(ack.listPending(D)).length === 0);
const h1 = ack.listHistory(D);
ok('markAcked 后历史有 1 条', h1.length === 1, JSON.stringify(h1));
ok('历史 state = acked', h1[0]?.state === 'acked', h1[0]?.state);
ok('历史 bottleId 记对了', h1[0]?.bottleId === 'BOT-AAA', h1[0]?.bottleId);
ok('历史带时间戳（atMs 是数字）', Number.isFinite(h1[0]?.atMs));

// 重复 ACK 不该产生第二条
ack.markAcked(D, 'BOT-AAA');
ok('重复 markAcked 不重复记历史', ack.listHistory(D).length === 1);

// 直接记一笔 gave up
ack.recordHistory(D, { bottleId: 'BOT-BBB', state: 'given_up' });
const h2 = ack.listHistory(D);
ok('given_up 也进历史', h2.length === 2, String(h2.length));
ok('listHistory 按时间新→旧', h2[0]?.bottleId === 'BOT-BBB', h2[0]?.bottleId);
ok('same id 只留一条', (() => {
  ack.recordHistory(D, { bottleId: 'BOT-BBB', state: 'expired' });
  const arr = ack.listHistory(D);
  return arr.filter((r) => r.bottleId === 'BOT-BBB').length === 1 && arr.find((r) => r.bottleId === 'BOT-BBB')?.state === 'expired';
})());

// 上限
ok('MAX_HISTORY = 200', ack.MAX_HISTORY === 200);
for (let i = 0; i < 210; i += 1) ack.recordHistory(D, { bottleId: 'BULK-' + i, state: 'acked' });
ok('超上限被裁到 200', ack.listHistory(D).length === 200, String(ack.listHistory(D).length));

console.log('\n── ② 过期迁移 ──');
// 造一个很旧的 pending，purge 掉，应该转成 expired 而不是消失
const D2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-ackhist2-'));
const oldAt = Date.now() - 12 * 3600_000; // 12 小时前
ack.addPending(D2, 'OLD-1', { now: oldAt });
ack.purgePending(D2);
const hOld = ack.listHistory(D2);
ok('过期 pending 被清掉', Object.keys(ack.listPending(D2)).length === 0);
ok('但留了一笔历史（不是凭空消失）', hOld.length === 1, String(hOld.length));
ok('过期记成 expired', hOld[0]?.state === 'expired', hOld[0]?.state);

// given_up 的过期，应记成 given_up 而不是 expired
const D3 = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-ackhist3-'));
ack.addPending(D3, 'GAVE-1', { now: oldAt });
// 手动推到 given_up：bumpAttempt 两次就到头（MAX_ATTEMPTS = 3）
ack.bumpAttempt(D3, 'GAVE-1');
ack.bumpAttempt(D3, 'GAVE-1');
ok('bump 到头 state=given_up', ack.listPending(D3)['GAVE-1']?.state === 'given_up');
ack.purgePending(D3);
const hGave = ack.listHistory(D3);
ok('given_up 过期后仍记 given_up', hGave[0]?.state === 'given_up', hGave[0]?.state);

// purgeHistory 的 TTL
const D4 = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-ackhist4-'));
ack.recordHistory(D4, { bottleId: 'FRESH', state: 'acked', now: Date.now() });
ack.recordHistory(D4, { bottleId: 'ANCIENT', state: 'acked', now: Date.now() - 30 * 24 * 3600_000 });
ok('记了 2 条', ack.listHistory(D4).length === 2);
ack.purgeHistory(D4);
const hPurged = ack.listHistory(D4);
ok('30 天前那条被清', hPurged.length === 1, String(hPurged.length));
ok('新的那条还在', hPurged[0]?.bottleId === 'FRESH', hPurged[0]?.bottleId);

console.log('\n── ③ UI 三层验收 ──');
// 第 1 层：语法
const uiSrc = fs.readFileSync(path.join(ROOT, 'lib', 'ui.js'), 'utf8');
ok('ui.js 有 bdone 样式', uiSrc.includes('.bdone'));
ok('ui.js 有 bfail 样式', uiSrc.includes('.bfail'));
ok('ui.js 渲染 settled 块', uiSrc.includes('bottles.settled'));
ok('ui.js 缺 settled 时不崩（有 bottles && 保护）', uiSrc.includes('bottles && bottles.settled'));
ok('UI 写「已送达」', uiSrc.includes('已送达'));
ok('UI 写「可能没送到」', uiSrc.includes('可能没送到'));
ok('UI 有「不等于对方读了」的边界说明', uiSrc.includes('不等于对方读了'));

// 第 2 层：renderUi 真返回字符串
const ui = await import(pathToFileURL(path.join(ROOT, 'lib', 'ui.js')).href);
const baseArgs = {
  me: { name: '测试鱼' },
  meFp: 'fp_test0000000000',
  uiPath: '/ui',
  peers: [],
  friends: [],
  quarantine: [],
  bottles: {
    drafts: [],
    sent: [],
    recent: [],
    acks: [{ id: 'AAA', at: Date.now(), attempts: 2, state: 'waiting' }],
    settled: [
      { id: 'BBB', at: Date.now() - 60_000, state: 'acked' },
      { id: 'CCC', at: Date.now() - 120_000, state: 'given_up' },
    ],
    quota: { used: 0, max: 3 },
    recv: [],
  },
  loop: { enabled: false },
  settings: {},
};
let html = '';
try {
  html = ui.renderUi(baseArgs);
  ok('renderUi 返回字符串', typeof html === 'string' && html.length > 0);
} catch (e) {
  ok('renderUi 返回字符串', false, e.message);
}
if (typeof html === 'string' && html) {
  ok('HTML 含「等确认」', html.includes('等确认'));
  ok('HTML 含「已有结果」', html.includes('已有结果'));
  ok('HTML 含「已送达」', html.includes('已送达'));
  ok('HTML 含「可能没送到」', html.includes('可能没送到'));
  ok('HTML 里 acked 没被写成「对方看到了」', !html.includes('对方看到了'));
  // 第 3 层：抽 <script> 编译
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
  ok('HTML 里抽到 <script> 块', scripts.length > 0, String(scripts.length));
  let compiled = 0;
  for (const s of scripts) {
    try {
      new vm.Script(s);
      compiled += 1;
    } catch (e) {
      ok('script 编译', false, e.message);
    }
  }
  ok('全部 <script> 能编译', compiled === scripts.length, compiled + '/' + scripts.length);
  // settled 为空时不该渲染那个块
  const args2 = { ...baseArgs, bottles: { ...baseArgs.bottles, settled: [] } };
  try {
    const html2 = ui.renderUi(args2);
    ok('settled 为空时不崩且不渲染', !html2.includes('已有结果'));
  } catch (e) {
    ok('settled 为空时不崩且不渲染', false, e.message);
  }
  // bottles 为 null 时也要活（上次栽过的坑）
  try {
    const html3 = ui.renderUi({ ...baseArgs, bottles: null });
    ok('bottles=null 时不崩', typeof html3 === 'string');
  } catch (e) {
    ok('bottles=null 时不崩', false, e.message);
  }
}

// 收尾
try {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(D2, { recursive: true, force: true });
  fs.rmSync(D3, { recursive: true, force: true });
  fs.rmSync(D4, { recursive: true, force: true });
} catch {}

console.log('\n合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
