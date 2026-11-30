/**
 * 串门留叶子的「发送链路」验收。
 *
 * 为什么单独写这一个：`_verify-visit-ui.mjs` 测的是 visit.js 的存储和 UI 渲染，
 * 19 项全过 —— 但**发送那一端从来没被测过**。
 * `announceVisits()` 是 index.js 里的闭包，外部摸不到，所以这里分两头验：
 *
 *   ① 节流逻辑（visit.js 的 shouldAnnounce / markAnnounced）—— 真跑
 *   ② 调用点（index.js 里两处）—— 源码结构 + 顺序检查
 *
 * ★ 这不是全点火。全点火要 mock peersByFp 的内部 Map，代价大且脆。
 *   这里说的是「能验的都验了，不能验的标出来」，不假装覆盖。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as visit from './lib/visit.js';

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

// ── 1. 节流逻辑：6 小时内只发一次 ───────────────────────
const now = 1_800_000_000_000;
ok('ANNOUNCE_GAP_MS 是 6 小时', visit.ANNOUNCE_GAP_MS === 6 * 3600 * 1000, String(visit.ANNOUNCE_GAP_MS));

// 全新的 fp：没发过 → 应该发
ok('没发过 → 该发', visit.shouldAnnounce('fp_a', now) === true);

// 标记发过 → 立刻不该再发
visit.markAnnounced('fp_a', now);
ok('发过之后 → 不发了', visit.shouldAnnounce('fp_a', now) === false);

// 5 小时后 → 还不够
ok('5 小时后 → 还不到点', visit.shouldAnnounce('fp_a', now + 5 * 3600 * 1000) === false);

// 6 小时 + 1 秒 → 到点
ok('6 小时零 1 秒 → 到点了', visit.shouldAnnounce('fp_a', now + 6 * 3600 * 1000 + 1000) === true);

// 别的 fp 不受影响（节流是按 fp 分别记的）
ok('另一个 fp 不受影响', visit.shouldAnnounce('fp_b', now) === true);

// ── 2. 调用点：两处都调了，而且都在对的位置 ─────────────
const idx = fs.readFileSync(new URL('./lib/index.js', import.meta.url), 'utf8');

const callLines = [];
for (const [i, line] of idx.split('\n').entries()) {
  if (/^\s*announceVisits\(\);/.test(line)) callLines.push(i + 1);
}
ok('announceVisits 被调用了两次', callLines.length === 2, JSON.stringify(callLines));

// 定义只该有一处
const defCount = (idx.match(/function announceVisits\(/g) || []).length;
ok('定义只有一处（不是各写一份）', defCount === 1, String(defCount));

// 一处必须在 getUiHtml 里（真人打开面板那条路）
const getUiIdx = idx.indexOf('getUiHtml:');
ok('getUiHtml 存在', getUiIdx > 0);
if (getUiIdx > 0) {
  const window = idx.slice(getUiIdx, getUiIdx + 400);
  ok('getUiHtml 里调了 announceVisits', /announceVisits\(\);/.test(window));
}

// 另一处必须在 generateMailbox 工具那条路附近（L45xx 那段）
const lastCall = callLines[callLines.length - 1];
if (lastCall) {
  const around = idx.split('\n').slice(lastCall - 12, lastCall).join('\n');
  ok('第二处在「信箱已生成」附近（工具那条路）', /信箱已生成/.test(idx.split('\n').slice(lastCall, lastCall + 15).join('\n')));
  ok('第二处前面有「不挂定时器」的注释（说明是打开才发，不是定时敲门）', /不挂定时器/.test(around));
}

// ── 3. 发送的实现约束 ───────────────────────────────────
const fnStart = idx.indexOf('function announceVisits(');
const fnBody = idx.slice(fnStart, fnStart + 1200);

ok('send 之后接 .then 标记已发（发成功才记）', /\.then\(/.test(fnBody));
ok('有 .catch 兜底（发不出去不炸）', /\.catch\(/.test(fnBody));
ok('不 await（不能卡住打开面板）', !/await\s+pobj\.send/.test(fnBody));
ok('遍历的是 peersByFp', /peersByFp/.test(fnBody));
ok('发送前先问 shouldAnnounce', /visit\.shouldAnnounce/.test(fnBody));
ok('报文 type 是 visit', /type:\s*'visit'/.test(fnBody));
ok('带上了自己的名字', /text:\s*myName/.test(fnBody));

// ── 4. 接收端配套 ───────────────────────────────────────
ok('接收端认 visit', /r\.message\.type === 'visit'/.test(idx));
ok('收到后记一笔', /visit\.recordVisit\(/.test(idx));

console.log('');
console.log(`合计：${pass} 通过，${fail} 失败`);
console.log('（注：announceVisits 闭包本身没被全点火，见文件头说明）');
process.exit(fail === 0 ? 0 : 1);
