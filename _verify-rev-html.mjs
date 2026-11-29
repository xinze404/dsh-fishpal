/**
 * 验「渲染时算出的指纹真的写进 HTML 了」。
 *
 * ★ 为什么单独写：`renderUi` 多了个 `rev` 参数，如果 index.js 没传、
 *   或者模板里拼错了，页面上的 FP_REV 就是空串 —— 前端永远拿不到基准，
 *   就**永远不刷新**。这比报错难查，是静默降级。
 */
import { renderUi } from './lib/ui.js';

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail });
}

const REV = 'mailbox.jsonl:1764250000000:123|friends.json:1764250000000:45|config.json:-';

const html = renderUi({
  me: '我',
  meFp: 'fp_test',
  rev: REV,
  connected: true,
  friends: [],
  quarantine: [],
  recallable: [],
  budget: null,
  loop: null,
  outboxCount: 0,
  generatedAt: new Date().toISOString(),
  globalLevel: 'chat-only',
  dnd: { enabled: false, from: '23:00', to: '07:00' },
  dndNow: false,
  locked: false,
  stats: { pending: 0, expired: 0, outbox: 0 },
  settings: null,
});

check('renderUi 返回字符串', typeof html === 'string' && html.length > 1000, typeof html);

// ① FP_REV 真的写进去了，而且值对
const m = html.match(/var FP_REV = (.+?);/);
check('HTML 里有 FP_REV 定义', !!m, m ? m[1] : '没找到');
let parsed = null;
try {
  parsed = JSON.parse(m[1]);
} catch {
  /* 解析失败就是拼错了 */
}
check('FP_REV 是合法 JSON 字符串', typeof parsed === 'string', String(parsed));
check('FP_REV 的值跟传入的一致', parsed === REV, String(parsed).slice(0, 40));
check('FP_REV 不是空串', !!(parsed && parsed.length), JSON.stringify(parsed));

// ② 没传 rev 时不能崩，只是空串（前端第一次 poll 会赋值）
const html2 = renderUi({ me: '我' });
const m2 = html2.match(/var FP_REV = (.+?);/);
check('没传 rev 也不崩，仍是合法 JSON 空串', !!m2 && m2[1] === '""', m2 ? m2[1] : '没找到');

// ③ 轮询逻辑真的在 script 里（不是被删了）
check('script 里有 fpPoll 定义', html.includes('function fpPoll()'));
check('script 里有 /api/ping 调用', html.includes("'/api/ping'"));
check('startAutoRefresh 不再直接 reload', !/refreshTimer = setTimeout\(function \(\) \{[\s\S]{0,80}fpReload/.test(html));

let pass = 0;
for (const c of checks) {
  console.log((c.ok ? '  ✓ ' : '  ✗ ') + c.name + (c.detail && !c.ok ? '  ← ' + c.detail : ''));
  if (c.ok) pass++;
}
console.log('');
console.log(`结果：${pass} 通过，${checks.length - pass} 失败`);
process.exit(pass === checks.length ? 0 : 1);
