import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import vm from 'node:vm';

const tmp = path.join(os.tmpdir(), 'fpn-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.FISHPAL_HOME = tmp.replace(/\\/g, '/');

const { renderUi } = await import('./lib/ui.js');

const now = new Date().toISOString();
const html = renderUi({
  me: '测试鱼',
  connected: false,
  friends: [
    {
      fp: 'fp_a', name: '阿鲸', trustLevel: 'trusted', online: true, unread: 2,
      pinned: false, muted: false, hidden: false, blocked: true, alias: '鲸', sas: 'abc',
      lastAt: now,
      messages: [
        { direction: 'in', type: 'chat', text: '在吗', at: now, id: 'm1' },
        { direction: 'out', type: 'question', text: '什么问题', at: now, id: 'm2' },
        { direction: 'out', type: 'chat', text: '普通聊天不进 outbox', at: now, id: 'm3' },
      ],
      privacyList: [],
    },
  ],
  quarantine: [],
  budget: { hardStop: true },
  loop: { readonly: false, cooling: false },
  outboxCount: 900,
  selected: 'fp_a',
  globalLevel: 'chat-only',
  dnd: { enabled: false, from: '23:00', to: '07:00' },
  dndNow: false,
  locked: false,
  stats: { pending: 2, expired: 1, outbox: 900 },
  settings: null,
  broker: { connected: false, kind: 'server', detail: 'ECONNREFUSED', at: now },
  outbox: [{ id: 'm2', attempts: 2, nextInMs: 30000, maxAttempts: 5, type: 'question' }],
  unroutable: [{ from: 'fp_x', reason: 'thread 已归档', at: now }],
  pairing: { pending: true, step: '等短码核对', peer: '阿鲸', sas: 'abc123' },
});

const checks = [];
const add = (n, ok) => checks.push([n, ok]);

add('renderUi 返回 HTML', typeof html === 'string' && html.startsWith('<!doctype html>'));

// 第三层：输出里的 script 必须能解析
const re = /<script>([\s\S]*?)<\/script>/g;
let m;
let idx = 0;
let allOk = true;
while ((m = re.exec(html))) {
  idx++;
  try {
    new vm.Script(m[1], { filename: 'out-' + idx + '.js' });
  } catch (e) {
    allOk = false;
    console.log('    x script #' + idx + ' 语法错: ' + e.message);
  }
}
add('输出里 ' + idx + ' 个 script 全部能解析', allOk && idx > 0);

const s = html.match(/<script>([\s\S]*?)<\/script>/)[1];

// ① broker 状态分级
add('broker 服务端故障分级', html.includes('broker 服务端故障'));
// ② 告警三档
add('critical 条', html.includes('warnbar critical'));
add('warn 条', html.includes('warnbar warn'));
add('info 条', html.includes('warnbar info'));
// ③ 左栏状态面板
add('左栏全局状态面板', html.includes('class="gpanel"'));
// ④ 好友请求区
add('好友请求区', html.includes('class="reqbox"'));
add('配对短码显示', html.includes('abc123'));
// ⑤ unroutable 区
add('unroutable 区', html.includes('class="ubox"'));
// ⑥ 消息标签
add('星按钮', html.includes('starbtn'));
add('data-at 属性（算已读用）', html.includes('data-at='));
// ⑦ 消息状态机
add('等回执标记', html.includes('等回执 2/5'));
add('已发出标记', html.includes('已发出'));
// ⑧ 脚本函数
add('toggleStar', s.includes('function toggleStar'));
add('applyTags', s.includes('function applyTags'));
add('bootAlerts', s.includes('function bootAlerts'));
add('CRITICALS 变量', s.includes('var CRITICALS'));
add('applyTags 调用', s.includes('applyTags();'));
add('bootAlerts 调用', s.includes('bootAlerts(CRITICALS)'));

let ok = 0;
for (const [n, hit] of checks) {
  if (hit) ok++;
  console.log('  ' + (hit ? '✓' : '✗') + ' ' + n);
}
console.log('  ' + ok + '/' + checks.length + ' · HTML ' + html.length + ' 字符');

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
process.exit(ok === checks.length ? 0 : 1);
