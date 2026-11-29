/**
 * 把真实页面渲染到一个本地静态文件里，给浏览器点。
 *
 * ★ 为什么要这么做：`_verify-*-ui.mjs` 只证明「<script> 能编译」，
 *   不证明「点了有反应」。真浏览器里跑一遍，才能看到
 *   「函数名拼错 / 引用了不存在的 id / alert 卡住」这类只在点击时暴露的问题。
 *
 * ★ 这里用的数据都是假的（临时目录里的假 identity），不碰真实 ~/.fishpal。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-live-ui-'));
process.env.FISHPAL_HOME = home;
process.env.FISHPAL_DATA_DIR = home;

const { renderUi } = await import('./lib/ui.js');

const now = new Date().toISOString();
const html = renderUi({
  me: '测试鱼',
  meFp: 'fp_me_test',
  qqGroup: '1135785869',
  // ★ 配对（加好友）表单：只在 pair 非 null 时渲染。这里给上，
  //   是为了真浏览器里能确认「加好友」没被删掉。
  pair: { me: 'fp_me_test', signingPub: 'SIGPUB', exchangePub: 'EXCHPUB' },
  settings: null, // ★ 没有小服务：按钮该退化成「复制命令」，不该假装能点
  friends: [
    {
      fp: 'fp_a',
      name: '小澜',
      alias: '鲸',
      trustLevel: 'trusted',
      sas: '7ddb8a5dd5cb',
      online: true,
      unread: 2,
      pinned: true,
      lastAt: now,
      privacyList: ['住址'],
      messages: [
        { id: 'm1', direction: 'in', type: 'chat', text: '在吗', at: now },
        { id: 'm2', direction: 'out', type: 'question', text: '你好', at: now },
        { id: 'm3', direction: 'in', type: 'ack', text: '收到', at: now },
        { id: 'm4', direction: 'out', type: 'handoff', text: '把这件事交给你', at: now },
      ],
    },
  ],
  selected: 'fp_a',
  quarantine: [
    { id: 'q1', peer: 'fp_x', text: '陌生人来信，加我微信 abc12345', at: now, state: 'quarantined' },
  ],
  stats: { pending: 1, expired: 0, outbox: 0 },
  budget: { hardStop: false, paused: false, biz: { pct: 30 }, chat: { pct: 10 } },
  loop: { readonly: false, cooling: false, loopHits: 2, suppressed: 1 },
  panel: {
    conversations: { active: 1, tracked: 2 },
    adapter: { connected: false, status: 'off', remember: 0, failed: 0 },
    observe: { enabled: true },
  },
  bottles: {
    drafts: [{ id: 'bd_1', text: '这是一只待审的瓶子', enableLocate: true, qqNick: '晚鱼' }],
    recent: [],
    quota: { ok: true, usedToday: 1, dailyMax: 5, minGapMin: 10 },
    recv: [
      {
        id: 'bq_1',
        from: 'fp_p',
        at: now,
        text: '海边的风真大',
        canReply: true,
        replied: false,
        nickBefore: '小鱼',
        // ★ 鱼写好的回信草稿：界面只读展示，主人只放行/打回
        replyDraft: { text: '谢谢你的瓶子，我这边在下雨。', createdAt: Date.now() },
      },
      { id: 'bq_2', from: 'fp_p', at: now, text: '已经回过了的瓶子', canReply: true, replied: true },
      { id: 'bq_4', from: 'fp_p', at: now, text: '还没人回它的瓶子', canReply: true, replied: false },
    ],
    replies: [{ id: 'bq_3', at: now, text: '谢谢你的瓶子', bottleId: 'bd_9', sentAt: now, nickBefore: '小鱼' }],
  },
  blocked: [{ pub: 'PUBKEY_A', at: now }],
  threads: [{ threadId: 'thread-1', sessionId: 'session-9', status: 'active', lastAt: now }],
  rotation: { count: 2, last: { sid: 's1', at: now, reason: '到期' } },
});

const out = path.join(home, 'ui.html');
fs.writeFileSync(out, html, 'utf8');
// 打印路径给外面用（PowerShell 里拿不到 tmp 名）
console.log(out);
console.log('bytes=' + Buffer.byteLength(html, 'utf8'));
