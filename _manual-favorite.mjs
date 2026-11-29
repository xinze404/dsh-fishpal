/**
 * 漂流档案 · 真界面验机台（2026-11-29）
 *
 * 目的：不把插件装进 DSH，也能在**真浏览器**里点真按钮。
 *
 * 做法：拿真的 renderUi() 生成真界面，拿真的 startSettingsServer() 起服务，
 *       settings 里塞真的 port + token —— 界面上的「存念」就能真的打到后端去。
 *       页面里的每一行代码都是 lib/ui.js 里那份，不是为测试另写一份。
 *
 * 用法：node _manual-favorite.mjs
 *       然后浏览器打开打印出来的地址。
 *
 * ★ 它是**手验台**，不是自动测试：它自己不判断对错，只管把真东西端出来让人点。
 *   自动判断在 _verify-favorite-api.mjs（32 项）和 _verify-visit-ui.mjs（19 项）里。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startSettingsServer } from './lib/localserver.js';
import { renderUi } from './lib/ui.js';
import * as bottle from './lib/bottle.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-manual-'));

// 两个假瓶子：一条有署名、一条没有 —— 顺便看看两种元信息排得对不对
const recv = [
  {
    id: 'q-ok',
    text: '海上有风，瓶子慢慢漂。我把它捞起来的时候，里面有一小片晒干的叶子。',
    nick: '小澜',
    locate: false,
    at: Date.now() - 3600_000,
    canReply: true,
    replied: false,
    replyDraft: null,
  },
  {
    id: 'q-nonick',
    text: '在陌生的海域里，有人也在这个点醒着。',
    nick: '',
    locate: true,
    at: Date.now() - 7200_000,
    canReply: false,
    replied: false,
    replyDraft: null,
  },
];

const quarantine = recv.map((b) => ({
  id: b.id,
  text: JSON.stringify({ text: b.text, qq_nick: b.nick || '' }),
  at: b.at,
}));

const stub = () => ({ ok: true });

// 回调照 index.js 的写法：正文走 resolveBottleBody，界面送来的 text 只当兜底
const onFavorite = ({ action, id, text, nick, fromBottleId }) => {
  if (action === 'remove') {
    const r = bottle.removeFavorite(dataDir, id);
    if (!r.ok) return r;
    console.log(`[后端] 拿掉 ${id} → 还剩 ${r.count}`);
    return { ok: true, count: r.count };
  }
  let body = String(text || '').trim();
  let nickOut = String(nick || '').trim();
  let originId = String(fromBottleId || '');
  if (!body) {
    const got = bottle.resolveBottleBody(quarantine, id);
    if (!got.ok) {
      console.log(`[后端] 存念失败：${got.error}`);
      return got;
    }
    body = got.text;
    nickOut = nickOut || got.nick;
    originId = originId || String(id);
  }
  const r = bottle.addFavorite(dataDir, { text: body, nick: nickOut, fromBottleId: originId || id });
  if (!r.ok) return r;
  console.log(`[后端] 存念 ${id}（${nickOut || '无名'}）→ 档案里 ${r.count} 条`);
  return { ok: true, count: r.count };
};

// ★ 每次请求 /ui 都重新渲染 —— 这样浏览器刷新一次就能看到上一轮点出来的结果
const buildHtml = () =>
  renderUi({
    // ★ me 是**名字字符串**，不是对象（ui.js:2260 直接 ${esc(me)}）——
    //   这里我第一版传了对象，浏览器上就印出 [object Object]。是验机台的错，不是界面的错。
    me: '测试鱼',
    meFp: 'fp_manual_self',
    rev: 1,
    connected: false,
    settings: { port: srv.port, token: srv.token },
    friends: [],
    quarantine: [],
    recallable: [],
    budget: null,
    loop: null,
    panel: null,
    outboxCount: 0,
    generatedAt: Date.now(),
    globalLevel: 'stranger',
    dnd: false,
    dndNow: false,
    locked: false,
    bottles: {
      recv,
      replies: [],
      drafts: [],
      sent: [],
      discarded: 0,
    },
    pair: null,
    visits: { count: 0, items: [] },
    favorites: (() => {
      try {
        return bottle.favoritesForUi(dataDir);
      } catch {
        return { count: 0, items: [], ids: [] };
      }
    })(),
  });

const srv = await startSettingsServer({
  onFriendPatch: stub,
  onGlobalPatch: stub,
  onReview: stub,
  onBudget: stub,
  onRecall: stub,
  onConfig: stub,
  onPing: stub,
  onAvatar: stub,
  onBottle: stub,
  onPair: stub,
  onUnblock: stub,
  onDailyReply: stub,
  onPrivacy: stub,
  onFavorite,
  getUiHtml: () => buildHtml(),
  port: 0,
});

console.log('');
console.log('  验机台起来了');
console.log('  --------------------------------------------------');
console.log(`  界面    http://127.0.0.1:${srv.port}/ui`);
console.log(`  数据    ${dataDir}`);
console.log('');
console.log('  要点的三下：');
console.log('    ① 找「存念」按钮点一下 → 应变成「已存念」+ 底部飘一句话');
console.log('    ② 刷新页面 → 「我的档案（1）」出现，那条不该再有「存念」');
console.log('    ③ 点「不再存了」→ 确认框 → 那条消失、整块收掉');
console.log('');
console.log('  Ctrl+C 结束。');
console.log('');

// 让进程活着，别退出
setInterval(() => {}, 1 << 30);
