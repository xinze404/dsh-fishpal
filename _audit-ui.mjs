/**
 * UI 静态审计：找出「点了没反应」的那类问题。
 *
 * 查四样：
 *   ① 渲染出来的每个 onclick / oninput / onchange 指向的函数，在 script 里有没有定义
 *   ② 页面里有没有 undefined / NaN / [object Object] 漏出来的痕迹
 *   ③ 每个带 id 的元素被 JS 引用了、但页面上不存在（或反过来）
 *   ④ 用「所有状态都非正常」的数据再渲染一次，看会不会崩
 *
 * 它验不出「点下去逻辑对不对」—— 那要真数据。它只验「有没有东西可点」。
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import vm from 'node:vm';

const tmp = path.join(os.tmpdir(), 'audit-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.FISHPAL_HOME = tmp.replace(/\\/g, '/');

const { renderUi } = await import('./lib/ui.js');
const now = new Date().toISOString();

/** 造一份「什么状态都有」的数据 */
function makeView(over = {}) {
  return {
    me: '测试鱼',
    connected: false,
    friends: [
      {
        fp: 'fp_a', name: '小澜', trustLevel: 'trusted', online: true, unread: 3,
        pinned: true, muted: false, hidden: false, blocked: false, alias: '鲸',
        sas: '7ddb8a5dd5cb', lastAt: now,
        messages: [
          { direction: 'in', type: 'chat', text: '在吗', at: now, id: 'm1' },
          { direction: 'out', type: 'question', text: '啥问题', at: now, id: 'm2' },
          { direction: 'in', type: 'answer', text: '答一下', at: now, id: 'm3', quarantined: true },
        ],
        privacyList: ['住址', '公司代号'],
      },
      {
        fp: 'fp_b', name: '小白', trustLevel: 'stranger', online: false, unread: 0,
        pinned: false, muted: true, hidden: true, blocked: true, alias: '',
        sas: '', lastAt: now, messages: [], privacyList: [],
      },
    ],
    quarantine: [{ id: 'q1', peer: 'fp_x', text: '陌生人来信', at: now, state: 'quarantined' }],
    budget: { hardStop: false, paused: false, biz: { pct: 30 }, chat: { pct: 10 } },
    loop: { readonly: false, cooling: true, cooldownLeftSec: 42 },
    outboxCount: 900,
    selected: 'fp_a',
    globalLevel: 'chat-only',
    dnd: { enabled: true, from: '23:00', to: '07:00' },
    dndNow: true,
    locked: false,
    stats: { pending: 1, expired: 2, outbox: 900 },
    settings: { port: 17321, token: 'tok' },
    broker: { connected: false, kind: 'timeout', detail: 'connect timed out', at: now },
    outbox: [{ id: 'm2', attempts: 3, nextInMs: 12000, maxAttempts: 5, type: 'question' }],
    unroutable: [{ from: 'fp_y', reason: 'thread 已归档', at: now }],
    pairing: { pending: true, step: '等短码核对', peer: '小澜', sas: 'abc123' },
    ...over,
  };
}

const checks = [];
const add = (name, ok, extra = '') => checks.push([name, ok, extra]);

// ── 渲染 ──────────────────────────────────────────────────────────────────
let html = '';
let renderErr = '';
try {
  html = renderUi(makeView());
} catch (e) {
  renderErr = e?.message ?? String(e);
}
add('renderUi() 没抛错', !renderErr, renderErr);
add('返回的是 HTML 字符串', typeof html === 'string' && html.startsWith('<!doctype html>'));

if (typeof html === 'string' && html.length) {
  const scriptM = /<script>([\s\S]*?)<\/script>/.exec(html);
  const js = scriptM ? scriptM[1] : '';

  // ── ① 语法（第三层）────────────────────────────────────────────────────
  let syntaxOk = true;
  try {
    new vm.Script(js, { filename: 'ui.js' });
  } catch (e) {
    syntaxOk = false;
    add('输出 script 语法', false, e.message);
  }
  if (syntaxOk) add('输出 script 语法', true);

  // ── ② 事件处理函数是不是都存在 ────────────────────────────────────────
  // 抓 onclick="fn(...)" / oninput="fn(...)" / onchange / onkeydown 里的第一个标识符
  const handlers = new Set();
  const evRe = /\son(?:click|input|change|keydown|submit)\s*=\s*"([^"]*)"/g;
  let em;
  while ((em = evRe.exec(html))) {
    const body = em[1];
    // 取每个「标识符 + (」
    const fnRe = /([A-Za-z_$][\w$]*)\s*\(/g;
    let fm;
    while ((fm = fnRe.exec(body))) {
      const name = fm[1];
      if (['function', 'if', 'return', 'this', 'alert', 'confirm', 'String', 'Array', 'JSON'].includes(name)) continue;
      handlers.add(name);
    }
  }

  const defined = new Set();
  const defRe = /function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  let dm;
  while ((dm = defRe.exec(js))) defined.add(dm[1]);
  // var fn = function / const fn = (
  const assignRe = /(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:function|\()/g;
  let am;
  while ((am = assignRe.exec(js))) defined.add(am[1]);

  const missing = [...handlers].filter((h) => !defined.has(h));
  add(
    '所有事件处理函数都有定义（' + handlers.size + ' 个）',
    missing.length === 0,
    missing.length ? '缺：' + missing.join(', ') : '',
  );

  // ── ③ 漏出来的坏值 ────────────────────────────────────────────────────
  // [object Object] 在 HTML 正文里出现一定是 bug；undefined 只查可见文本区
  const textOnly = html
    .replace(/<script>[\s\S]*?<\/script>/g, '')
    .replace(/<style>[\s\S]*?<\/style>/g, '');
  add('可见区没有 [object Object]', !textOnly.includes('[object Object]'));
  add('可见区没有 undefined', !/>[^<]*\bundefined\b[^<]*</.test(textOnly));
  add('可见区没有 NaN', !/>[^<]*\bNaN\b[^<]*</.test(textOnly));

  // ── ④ JS 里引用的 id 在页面上存在 ─────────────────────────────────────
  const ids = new Set();
  const idRe = /\sid\s*=\s*"([^"]+)"/g;
  let im;
  while ((im = idRe.exec(html))) ids.add(im[1]);

  const queried = new Set();
  const qRe = /getElementById\(\s*'([^']+)'\s*\)/g;
  let qm;
  while ((qm = qRe.exec(js))) queried.add(qm[1]);
  const selRe = /querySelector\(\s*'#([\w-]+)'\s*\)/g;
  let sm;
  while ((sm = selRe.exec(js))) queried.add(sm[1]);

  const badIds = [...queried].filter((q) => !ids.has(q));
  add(
    'JS 找的 id 页面上都有（' + queried.size + ' 个）',
    badIds.length === 0,
    badIds.length ? '缺：' + badIds.join(', ') : '',
  );

  // ── ⑤ 各种状态都不崩 ─────────────────────────────────────────────────
  const variants = [
    ['空好友', { friends: [], selected: '', stats: { pending: 0, expired: 0, outbox: 0 } }],
    ['未配对无设置', { settings: null, broker: null, pairing: null, quarantine: [], unroutable: [], outbox: [] }],
    ['全断', { broker: { connected: false, kind: 'offline' }, budget: { hardStop: true }, loop: { readonly: true } }],
    ['没有选中好友', { selected: 'not-exist' }],
  ];
  let variantOk = 0;
  const variantBad = [];
  for (const [label, ov] of variants) {
    try {
      const h = renderUi(makeView(ov));
      const m = /<script>([\s\S]*?)<\/script>/.exec(h);
      if (!m) throw new Error('没渲染出 script');
      new vm.Script(m[1], { filename: label + '.js' });
      if (!h.startsWith('<!doctype html>')) throw new Error('不是完整 HTML');
      variantOk++;
    } catch (e) {
      variantBad.push(label + '：' + (e?.message ?? e));
    }
  }
  add('4 种边界状态都能渲染（' + variantOk + '/4）', variantOk === variants.length, variantBad.join(' · '));
}

let ok = 0;
for (const [n, hit, extra] of checks) {
  if (hit) ok++;
  console.log('  ' + (hit ? '✓' : '✗') + ' ' + n + (extra ? '  ' + extra : ''));
}
console.log('  ' + ok + '/' + checks.length + (html ? ' · HTML ' + html.length + ' 字符' : ''));

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
process.exit(ok === checks.length ? 0 : 1);
