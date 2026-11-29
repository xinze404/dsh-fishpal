/**
 * 性能基线（2026-11-28 加的）。
 *
 * 目的：给「优化」一个**可复跑的数字**，而不是凭感觉改。
 * 每次优化前后各跑一次，看哪个数动了。
 *
 * 只量热路径，不量冷启动 —— 冷启动本来就慢，不影响日常。
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bench-'));
process.env.FISHPAL_HOME = HOME;
process.env.FISHPAL_PORT = '0';

function ms(fn) {
  const t0 = performance.now();
  const r = fn();
  return { ms: performance.now() - t0, r };
}

const results = [];
function row(name, t, extra = '') {
  results.push({ name, ms: Number(t.toFixed(1)) });
  console.log(`  ${String(t.toFixed(1)).padStart(8)} ms  ${name}${extra ? '  (' + extra + ')' : ''}`);
}

const state = await import('./lib/state.js');

let seq = 0;
function msg(text) {
  seq += 1;
  return {
    id: 'm' + seq,
    type: 'chat',
    from: 'fp_' + '0'.repeat(32),
    text,
    seq,
  };
}

console.log('— 消息读写 —');
{
  let t = ms(() => state.appendMessage({ direction: 'in', message: msg('x') }));
  row('追加 1 条（含首次建文件）', t.ms);

  t = ms(() => {
    for (let i = 0; i < 100; i++) state.appendMessage({ direction: 'in', message: msg('y'.repeat(50)) });
  });
  row('追加 100 条', t.ms, '每条 50 字');

  t = ms(() => {
    for (let i = 0; i < 1000; i++) state.appendMessage({ direction: 'in', message: msg('z'.repeat(50)) });
  });
  row('追加 1000 条', t.ms, '量级测试');

  t = ms(() => state.readRecent(500));
  row('读最近 500 条', t.ms);

  t = ms(() => state.countMessages());
  row('数总条数', t.ms);

  const file = path.join(HOME, 'mailbox.jsonl');
  const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  console.log(`         文件 ${size} 字节`);
}

console.log('');
console.log('— 好友列表 —');
{
  const friends = await import('./lib/friends.js');
  let t = ms(() => {
    for (let i = 0; i < 200; i++) {
      friends.updateFriend('fp_' + String(i).padStart(32, '0'), { pinned: i % 2 === 0 });
    }
  });
  row('写 200 个好友', t.ms);

  t = ms(() => friends.listFriends({ includeHidden: true }));
  row('列 200 个好友', t.ms);

  t = ms(() => {
    for (let i = 0; i < 500; i++) friends.readFriend('fp_' + String(i % 200).padStart(32, '0'));
  });
  row('readFriend × 500', t.ms);
}

console.log('');
console.log('— 配置读写 —');
{
  const config = await import('./lib/config.js');
  const t = ms(() => {
    for (let i = 0; i < 500; i++) config.loadConfig();
  });
  row('loadConfig × 500', t.ms);
}

console.log('');
console.log('— UI 渲染 —');
{
  const ui = await import('./lib/ui.js');
  const base = {
    me: 'bench', meFp: 'fp_' + '0'.repeat(32), rev: 'r1', connected: true,
    friends: [], recallable: [], selected: null, quarantine: [],
    budget: null, loop: null, outboxCount: 0, generatedAt: new Date().toISOString(),
    globalLevel: 'chat-only',
  };
  let t = ms(() => ui.renderUi(base));
  row('renderUi（空好友）', t.ms, typeof t.r === 'string' ? t.r.length + ' 字符' : '返回 ' + typeof t.r);

  const many = {
    ...base,
    friends: Array.from({ length: 50 }, (_, i) => ({
      fp: 'fp_' + String(i).padStart(32, '0'),
      name: '鱼' + i, alias: '', trustLevel: i % 2 ? 'trusted' : 'stranger',
      level: null, pinned: false, muted: false, hidden: false, blocked: false,
      privacyList: [], paired: true, unpairedAt: null, lastAt: null,
      online: i % 3 === 0, unread: 0, messages: [],
    })),
  };
  t = ms(() => ui.renderUi(many));
  row('renderUi（50 好友）', t.ms, typeof t.r === 'string' ? t.r.length + ' 字符' : '返回 ' + typeof t.r);
}

console.log('');
console.log('— 加密 —');
{
  const crypto = await import('./lib/crypto.js');
  const key = Buffer.alloc(32, 7);
  const plain = 'x'.repeat(500);
  let t = ms(() => {
    for (let i = 0; i < 200; i++) crypto.seal(plain, key, 'aad');
  });
  row('seal × 200', t.ms, '每次 500 字');

  const box = crypto.seal(plain, key, 'aad');
  t = ms(() => {
    for (let i = 0; i < 200; i++) crypto.open(box, key, 'aad');
  });
  row('open × 200', t.ms);
}

console.log('');
const total = results.reduce((a, b) => a + b.ms, 0);
console.log(`合计 ${total.toFixed(0)} ms（${results.length} 项）`);

fs.rmSync(HOME, { recursive: true, force: true });
