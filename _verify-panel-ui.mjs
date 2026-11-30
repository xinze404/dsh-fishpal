/**
 * 全局面板的验收（手册 11.2）。
 *
 * ★ 这一项最容易做成「一堆永远显示 0 的行」：数据没接上时界面兜底不报错，
 *   于是看起来有面板、其实全是空的。所以断言分两种：
 *   ① 有数据时必须显示真数字；② 没数据时必须整行不显示（不是显示 0）。
 *
 * ★ 状态色四色约定（绿正常 / 灰没开 / 黄注意 / 红故障）也要钉住：
 *   「记忆适配器没接」是灰不是红 —— 没开不是坏了。
 */
import * as vm from 'node:vm';
import { renderUi } from './lib/ui.js';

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

const base = { settings: { port: 17321, token: 't' }, qqGroup: '1135785869' };

const full = renderUi({
  ...base,
  panel: {
    conversations: { active: 2, tracked: 5 },
    adapter: { connected: true, versions: '1', remember: 12, failed: 0, timedOut: 0 },
    observe: { enabled: true },
  },
  loop: { loopHits: 3, suppressed: 7, quotaUsed: 2, quotaMax: 20, cooling: false },
  bottles: { drafts: [], recent: [], quota: { ok: true, usedToday: 1, dailyMax: 5, minGapMin: 10 } },
});

const off = renderUi({
  ...base,
  panel: {
    conversations: { active: 0, tracked: 0 },
    adapter: { connected: false, status: 'off', remember: 0, failed: 0 },
    observe: { enabled: false },
  },
});

const noPanel = renderUi({ ...base });

// ── 1. 有数据 → 显示真数字 ──────────────────────────────────
ok('进行中对话行在', full.includes('<span>进行中对话</span>'));
ok('显示 active / tracked', full.includes('2 / 5'));
ok('熔断累计行在', full.includes('<span>熔断累计</span>'));
ok('熔断累计显示次数 + 搁置', full.includes('3 次 · 搁置 7'));
ok('记忆适配器行在', full.includes('<span>记忆适配器</span>'));
ok('适配器已接时显示写了多少条', full.includes('已接 · 写 12 条'));
ok('自适配观测行在', full.includes('<span>自适配观测</span>'));
ok('观测开着显示「开」', /<span>自适配观测<\/span><span[^>]*>开<\/span>/.test(full));
ok('发瓶配额行在', full.includes('<span>发瓶</span>'));
ok('发瓶显示今天用了几只', full.includes('1 / 5（今天）'));

// ── 2. 没数据 → 整行不显示（不显示假的 0）──────────────────
for (const label of ['进行中对话', '熔断累计', '记忆适配器', '自适配观测', '发瓶']) {
  ok('panel 为 null 时不出现「' + label + '」', !noPanel.includes('<span>' + label + '</span>'));
}

// ── 3. 适配器没接 = 灰，不是红 ──────────────────────────────
ok('没接时说的是「没接（纯通信）」', off.includes('没接（纯通信）'));
const adapterLine = (off.match(/<span>记忆适配器<\/span><span class="([^"]*)">([^<]*)</) || []).slice(1);
ok('没接用的是灰（gdim）不是红', adapterLine[0] === 'gdim', JSON.stringify(adapterLine));
ok('没接不出现「故障/错误」这类字眼', !/记忆适配器<\/span><span[^>]*>故障/.test(off));

// ── 3.5 接了之后要看得见「接的是谁」（2026-11-30 加）─────────
const withLabel = renderUi({
  ...base,
  panel: { adapter: { connected: true, label: '本地记忆桥（dsh-core-memory 归档）', remember: 3, failed: 0 } },
});
ok('已接时显示接入方（本地记忆桥）', withLabel.includes('本地记忆桥'));
ok('label 的括号说明不进面板（防挤）', !withLabel.includes('dsh-core-memory 归档）'));
ok('接入方和条数都在同一行', /已接[^<]*本地记忆桥[^<]*写 3 条/.test(withLabel));

// ── 4. 观测关掉显示「关」───────────────────────────────────
ok('观测关着显示「关」', /<span>自适配观测<\/span><span[^>]*>关<\/span>/.test(off));

// ── 5. 四色 class 都有 CSS 定义 ─────────────────────────────
for (const cls of ['gok', 'gwarn', 'gbad', 'gdim']) {
  ok('CSS 定义了 .' + cls, new RegExp('\\.gpanel \\.' + cls + '\\s*\\{').test(full));
}

// ── 6. 三层验收的第三层 ────────────────────────────────────
for (const [label, html] of [
  ['满数据', full],
  ['全关', off],
  ['无面板', noPanel],
]) {
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  let err = null;
  for (const src of scripts) {
    if (!src.trim()) continue;
    try {
      new vm.Script(src);
    } catch (e) {
      err = e.message;
    }
  }
  ok(label + '页面 <script> 能编译', err === null, err || '');
}

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
