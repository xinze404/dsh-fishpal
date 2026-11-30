/**
 * 串门留叶子的「发送链路」验收。
 *
 * 为什么单独写这一个：`_verify-visit-ui.mjs` 测的是 visit.js 的存储和 UI 渲染，
 * 19 项全过 —— 但**发送那一端从来没被测过**。
 * `announceVisits()` 是 index.js 里的闭包，外部摸不到，所以分三头验：
 *
 *   ① 节流逻辑（visit.js 的 shouldAnnounce / markAnnounced）—— 真跑
 *   ② 调用点（index.js 里两处）—— 源码结构 + 顺序检查
 *   ③ 闭包本身 —— 从源码抽出函数体，在 mock 作用域里**真调一次**（2026-11-30 补）
 *
 * ★ 2026-11-30 修：以前这个脚本会往真实 ~/.fishpal 写 visits.json（沙箱下直接 EPERM）。
 *   现在开头就把 FISHPAL_HOME 指到临时目录，跑完删掉，绝不碰真实数据。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── 隔离：必须在 visit.js 任何函数被调用之前设好 ──────────
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-visit-verify-'));
process.env.FISHPAL_HOME = home;

const visit = await import('./lib/visit.js');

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

// ── 5. 闭包真点火：把函数体抽出来，在 mock 作用域里真跑 ──
// 配平括号找函数结尾（注释里也可能有大括号，但都在字符串/注释外，这里只认代码结构）
let depth = 0;
let fnEnd = -1;
let started = false;
for (let i = fnStart; i < idx.length; i += 1) {
  const ch = idx[i];
  if (ch === '{') {
    depth += 1;
    started = true;
  } else if (ch === '}') {
    depth -= 1;
    if (started && depth === 0) {
      fnEnd = i + 1;
      break;
    }
  }
}
ok('能抽出 announceVisits 完整函数体', fnStart > 0 && fnEnd > fnStart);

if (fnEnd > fnStart) {
  const fnSrc = idx.slice(fnStart, fnEnd);
  const build = new Function('cfg', 'peersByFp', 'visit', 'return (' + fnSrc + ');');

  // ── 5a. 正常路：只发给该发的，成功后 mark ───
  {
    const sent = [];
    const marked = [];
    const mockVisit = {
      shouldAnnounce: (fp) => fp === 'fp_ok',
      markAnnounced: (fp) => marked.push(fp),
    };
    const peersByFp = new Map([
      ['fp_ok', { send: (m) => (sent.push({ fp: 'fp_ok', m }), Promise.resolve()) }],
      ['fp_skip', { send: (m) => (sent.push({ fp: 'fp_skip', m }), Promise.resolve()) }],
    ]);
    const announce = build({ me: { nickname: '小鱼' } }, peersByFp, mockVisit);
    announce();
    await Promise.resolve();
    await Promise.resolve();
    ok('真点火：只发给 shouldAnnounce 为真的那个', sent.length === 1 && sent[0].fp === 'fp_ok', JSON.stringify(sent.map((x) => x.fp)));
    ok('真点火：报文 type=visit', sent[0]?.m?.type === 'visit', JSON.stringify(sent[0]?.m));
    ok('真点火：正文是本机昵称', sent[0]?.m?.text === '小鱼', JSON.stringify(sent[0]?.m?.text));
    ok('真点火：send 成功后才 markAnnounced', marked.length === 1 && marked[0] === 'fp_ok', JSON.stringify(marked));
  }

  // ── 5b. 发失败：不崩、不 mark ───
  {
    const marked = [];
    const mockVisit = {
      shouldAnnounce: () => true,
      markAnnounced: (fp) => marked.push(fp),
    };
    const peersByFp = new Map([
      ['fp_bad', { send: () => Promise.reject(new Error('offline')) }],
    ]);
    const announce = build({ me: {} }, peersByFp, mockVisit);
    let threw = null;
    try {
      announce();
    } catch (e) {
      threw = e;
    }
    await Promise.resolve();
    await Promise.resolve();
    ok('真点火：send 失败不往外抛', threw === null);
    ok('真点火：send 失败不 mark', marked.length === 0);
  }

  // ── 5c. peer 没有 send 方法：跳过、不崩 ───
  {
    const mockVisit = { shouldAnnounce: () => true, markAnnounced: () => {} };
    const peersByFp = new Map([['fp_x', {}], ['fp_y', null]]);
    const announce = build({ me: { name: '小名' } }, peersByFp, mockVisit);
    let threw = null;
    try {
      announce();
    } catch (e) {
      threw = e;
    }
    ok('真点火：没有 send 的 peer 直接跳过、不崩', threw === null);
  }

  // ── 5d. 没配对（peersByFp 空）：什么都不发 ───
  {
    const mockVisit = { shouldAnnounce: () => true, markAnnounced: () => { throw new Error('不该调'); } };
    const announce = build({ me: { nickname: '小鱼' } }, new Map(), mockVisit);
    announce();
    await Promise.resolve();
    ok('真点火：没配对时静默返回', true);
  }
}

fs.rmSync(home, { recursive: true, force: true });

console.log('');
console.log(`合计：${pass} 通过，${fail} 失败`);
console.log('（注：announceVisits 闭包已用 vm/new Function 真点火，不再只是结构检查）');
process.exit(fail === 0 ? 0 : 1);
