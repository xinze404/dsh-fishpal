// ui.js 三层验收：renderUi 返回字符串 + <script> 能编译 + 新按钮真的渲染出来
import { renderUi } from './lib/ui.js';
import vm from 'node:vm';

let ok = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { ok++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};

// 1. renderUi 返回字符串
let html;
try {
  html = renderUi({
    me: '测试鱼', meFp: 'fp_test', rev: 'r1', connected: false,
    friends: [], recallable: [], selected: 'fp_a', quarantine: [],
    budget: {}, loop: {}, panel: {}, stats: {}, outboxCount: 0,
    globalLevel: 'chat-only', dnd: { enabled: false, from: '23:00', to: '07:00' },
    proactive: { enabled: false, everyHours: 6, dailyMax: 2, quietFrom: '23:00', quietTo: '08:00', intervalMin: 10 },
    proactiveChat: false,
    daily: null, privacy: [], dndNow: false, locked: false, visits: null,
  });
  check('renderUi() 返回字符串', typeof html === 'string' && html.length > 1000, 'len=' + (html || '').length);
} catch (e) {
  check('renderUi() 返回字符串', false, e.message);
  process.exit(1);
}

// 2. 新按钮在 HTML 里
check('按钮"主动闲聊关"渲染出来了', html.includes('主动闲聊关'));
check('按钮挂上了 toggleProactiveChat', html.includes('onclick="toggleProactiveChat(this)"'));

// 3. 开的时候显示「主动闲聊开」
const htmlOn = renderUi({
  me: '测试鱼', meFp: 'fp_test', rev: 'r1', connected: false,
  friends: [], recallable: [], selected: 'fp_a', quarantine: [],
  budget: {}, loop: {}, panel: {}, stats: {}, outboxCount: 0,
  globalLevel: 'chat-only', dnd: { enabled: false, from: '23:00', to: '07:00' },
  proactive: { enabled: false, everyHours: 6, dailyMax: 2, quietFrom: '23:00', quietTo: '08:00', intervalMin: 10 },
  proactiveChat: true,
  daily: null, privacy: [], dndNow: false, locked: false, visits: null,
});
check('proactiveChat=true 时显示「主动闲聊开」', htmlOn.includes('主动闲聊开'));
check('开的时候按钮带 active 类', /class="gbtn active"[^>]*onclick="toggleProactiveChat/.test(htmlOn));

// 4. 抽 <script> 用 vm 编译
const m = html.match(/<script>([\s\S]*?)<\/script>/);
check('找到一个 <script> 块', !!m);
if (m) {
  try {
    new vm.Script(m[1]);
    check('<script> 块能编译', true);
  } catch (e) {
    check('<script> 块能编译', false, e.message);
  }
  check('toggleProactiveChat 函数定义在里面', m[1].includes('function toggleProactiveChat'));
}

console.log('\n结果：' + ok + ' 通过，' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
