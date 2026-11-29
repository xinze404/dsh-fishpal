/**
 * 工具 ↔ 界面对照审计（2026-11-27，用户：「哪些没有加的功能，或者是 UI 上没有的」）
 *
 * 判据来自用户的原话：「有选项的，不要输代码的」。
 * 所以一个工具光能用不算完成 —— 得看界面上有没有让人点的入口。
 *
 * 三种结论：
 *   OK      界面有入口
 *   BY-DESIGN 故意不给入口（写清为什么，这是设计决定不是漏）
 *   MISSING 该给入口却没给 —— 这才是要做的活
 */
import fs from 'node:fs';

const ui = fs.readFileSync('lib/ui.js', 'utf8');

/**
 * 每个工具：界面里应该出现什么线索。
 * clues 是「出现任意一个就算有入口」的关键词。
 */
const TOOLS = [
  {
    name: 'fishpal_status',
    desc: '看状态',
    clues: ['gpanel', 'brokerLine', '状态'],
    note: '顶栏 + 左栏状态面板',
  },
  {
    name: 'fishpal_id',
    desc: '看自己的身份 ID 和公钥',
    clues: ['fp_id', '我的身份', '身份 ID', 'meFp'],
    note: '',
  },
  {
    name: 'fishpal_pair',
    desc: '配对',
    clues: ['reqbox', 'pairing'],
    note: '只显示进度，不给按钮 —— SAS 必须带外核对',
    byDesign: true,
  },
  {
    name: 'fishpal_request',
    desc: '发起配对',
    clues: ['reqbox', 'pairing'],
    note: '同 pair：不能点两下配完',
    byDesign: true,
  },
  {
    name: 'fishpal_accept',
    desc: '接受配对',
    clues: ['reqbox', 'pairing'],
    note: '同上',
    byDesign: true,
  },
  {
    name: 'fishpal_abort',
    desc: '中止配对',
    clues: ['reqbox', 'pairing', 'abort'],
    note: '同上',
    byDesign: true,
  },
  {
    name: 'fishpal_send',
    desc: '发消息',
    clues: ['fpSend', '发送', 'composer', 'reply'],
    note: '',
  },
  {
    name: 'fishpal_budget',
    desc: '预算',
    clues: ['bbox', 'budgetAct', 'budgetPanel'],
    note: '刚补的',
  },
  {
    name: 'fishpal_loop',
    desc: '出站闸门状态 / 解熔断 / 死信 / 全局只读',
    clues: ['loopLine', 'loop', '冷却', '死信', 'onlyRead'],
    note: '',
  },
  {
    name: 'fishpal_unpair',
    desc: '安全解绑',
    clues: ['unpair', '解绑', '断交'],
    note: '',
  },
  {
    name: 'fishpal_recall',
    desc: '撤回自己发的消息',
    clues: ['recall', '撤回'],
    note: '',
  },
  {
    name: 'fishpal_backup',
    desc: '密钥加密备份（导出/导入）',
    clues: ['backup', '备份'],
    note: '',
  },
  {
    name: 'fishpal_friend',
    desc: '好友设置（备注/信任/档位/隐私/拉黑…）',
    clues: ['setFriend', 'drawer', 'plist'],
    note: '好友抽屉',
  },
  {
    name: 'fishpal_thread',
    desc: 'thread 路由绑定',
    clues: ['ubox', 'unroutable'],
    note: '只列不 bind —— 界面里没有可靠的 session_id',
    byDesign: true,
  },
  {
    name: 'fishpal_review',
    desc: '审阅隔离消息',
    clues: ['quarantine', '隔离', 'review'],
    note: '',
  },
  {
    name: 'fishpal_trust',
    desc: '改信任级别',
    clues: ['trustLevel', 'trust'],
    note: '在好友抽屉里',
  },
  {
    name: 'fishpal_ui',
    desc: '生成网页',
    clues: ['/ui', 'renderUi'],
    note: 'UI 本身就是它',
    byDesign: true,
  },
  {
    name: 'fishpal_export',
    desc: '导出某个好友的会话为 Markdown',
    clues: ['export', '导出', 'md'],
    note: '',
  },
  {
    name: 'fishpal_config',
    desc: '配置打包（导出/导入/查看）',
    clues: ['configPack', '配置包', '导入配置', '导出配置'],
    note: '刚加的工具',
  },
  {
    name: 'fishpal_memory',
    desc: '记忆适配层状态',
    clues: ['memory', '记忆'],
    note: '内部状态，界面不一定需要',
    optional: true,
  },
  {
    name: 'fishpal_observe',
    desc: '观测开关',
    clues: ['observe', '观测'],
    note: '内部开关',
    optional: true,
  },
];

const rows = [];
for (const t of TOOLS) {
  const hit = t.clues.some((c) => ui.includes(c));
  let verdict;
  if (hit) verdict = 'OK';
  else if (t.byDesign) verdict = 'BY-DESIGN';
  else if (t.optional) verdict = 'OPTIONAL';
  else verdict = 'MISSING';
  rows.push({ ...t, hit, verdict });
}

const mark = { OK: '✓', 'BY-DESIGN': '·', OPTIONAL: '·', MISSING: '✗' };
for (const r of rows) {
  console.log('  ' + mark[r.verdict] + ' ' + r.name.replace('fishpal_', '').padEnd(10) + ' ' + r.desc);
  if (r.verdict === 'MISSING') console.log('       └ 界面没有入口' + (r.note ? '（' + r.note + '）' : ''));
  if (r.verdict === 'BY-DESIGN' && r.note) console.log('       └ 故意：' + r.note);
}

const missing = rows.filter((r) => r.verdict === 'MISSING');
console.log('');
console.log('  有入口 ' + rows.filter((r) => r.verdict === 'OK').length + ' · 故意不给 ' +
  rows.filter((r) => r.verdict === 'BY-DESIGN').length + ' · 可选 ' +
  rows.filter((r) => r.verdict === 'OPTIONAL').length + ' · **缺入口 ' + missing.length + '**');
if (missing.length) {
  console.log('');
  console.log('  要补的：' + missing.map((m) => m.name.replace('fishpal_', '')).join(' / '));
}
process.exit(0);
