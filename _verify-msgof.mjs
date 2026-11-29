/**
 * 验证：消息按好友分开存、分开读。
 * 2026-11-28 —— 修「第二位好友抽屉永远是空的」之后写的。
 *
 * 以前 mailbox 记录里没有 peerFp，界面只能按 cfg.peerFp 过滤，
 * 于是所有人都堆进主好友那一栏，别人永远是空的。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-msgof-'));
process.env.FISHPAL_HOME = tmp;

const state = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'state.js')).href);

let pass = 0, fail = 0;
const ok = (n, c, d = '') => {
  if (c) { pass++; console.log(`  PASS  ${n}`); }
  else { fail++; console.log(`  FAIL  ${n}${d ? '  ' + d : ''}`); }
};

const A = 'fp_aaaa00000000000000000000000000aa';
const B = 'fp_bbbb00000000000000000000000000bb';

const mkMsg = (id, text) => ({ id, type: 'chat', from: 'fp_me', text, seq: 1 });

console.log('=== ① 存的时候带 peerFp ===');
state.appendMessage({ direction: 'out', message: mkMsg('m1', '给A的'), peerFp: A });
state.appendMessage({ direction: 'out', message: mkMsg('m2', '给B的'), peerFp: B });
state.appendMessage({ direction: 'in', message: mkMsg('m3', 'B回的'), peerFp: B });

const raw = fs.readFileSync(path.join(tmp, 'mailbox.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
ok('落了 3 条', raw.length === 3, String(raw.length));
ok('每条都有 peerFp', raw.every((r) => typeof r.peerFp === 'string'), JSON.stringify(raw.map(r => r.peerFp)));
ok('m1 归属 A', raw.find(r => r.id === 'm1')?.peerFp === A);
ok('m2 归属 B', raw.find(r => r.id === 'm2')?.peerFp === B);

console.log('');
console.log('=== ② 按好友读，互不串台 ===');
const aMsgs = state.readRecent(50, { peerFp: A });
const bMsgs = state.readRecent(50, { peerFp: B });
ok('A 只拿到 1 条', aMsgs.length === 1, String(aMsgs.length));
ok('A 那条是「给A的」', aMsgs[0]?.text === '给A的', aMsgs[0]?.text);
ok('B 拿到 2 条', bMsgs.length === 2, String(bMsgs.length));
ok('B 的顺序对', bMsgs.map(m => m.text).join('|') === '给B的|B回的', bMsgs.map(m => m.text).join('|'));

console.log('');
console.log('=== ③ 不带过滤还是全量（老行为不变）===');
const all = state.readRecent(50);
ok('全量 3 条', all.length === 3, String(all.length));

console.log('');
console.log('=== ④ 旧记录（没有 peerFp）===');
// 手写一行旧格式，模拟升级前的老数据
fs.appendFileSync(path.join(tmp, 'mailbox.jsonl'),
  JSON.stringify({ at: new Date().toISOString(), direction: 'out', id: 'legacy1', type: 'chat', from: 'fp_me', text: '老消息', seq: 0 }) + '\n');
const legacy = state.readRecent(50);
ok('旧消息也在全量里', legacy.some(m => m.id === 'legacy1'));
ok('旧消息 peerFp 是 null', legacy.find(m => m.id === 'legacy1')?.peerFp === undefined || legacy.find(m => m.id === 'legacy1')?.peerFp === null,
  String(legacy.find(m => m.id === 'legacy1')?.peerFp));
const aAfter = state.readRecent(50, { peerFp: A });
ok('旧消息不会跑到 A 名下', !aAfter.some(m => m.id === 'legacy1'));

console.log('');
console.log('=== ⑤ 只取最后 n 条 ===');
for (let i = 0; i < 10; i++) {
  state.appendMessage({ direction: 'out', message: mkMsg('bulk' + i, 'bulk' + i), peerFp: A });
}
const aLast3 = state.readRecent(3, { peerFp: A });
ok('A 只回 3 条', aLast3.length === 3, String(aLast3.length));
ok('是最新的 3 条', aLast3.map(m => m.text).join(',') === 'bulk7,bulk8,bulk9', aLast3.map(m => m.text).join(','));

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
process.exit(fail ? 1 : 0);
