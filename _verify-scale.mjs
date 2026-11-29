/**
 * C6：1000 条消息的增长测试。
 *
 * 要回答三个问题：
 *   ① 写 1000 条要多久？—— 太慢说明 append 路径上有 O(n²)
 *   ② 文件多大？—— 决定磁盘和读取成本
 *   ③ 满了以后读/统计还快不快？—— 决定界面会不会卡
 *
 * ★ 为什么必须真测：`appendMessage()` 每条都调 `rotateIfNeeded()`，
 *   而 `rotateIfNeeded()` 会 `readFileSync` 整个文件再 split ——
 *   这是 O(n) per write。1000 条就是 O(n²)。不测就只能靠猜。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'fishpal-scale-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;
process.env.FISHPAL_PORT = '17396';

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label + (extra ? '  · ' + extra : ''));
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra ? '  ← ' + extra : ''));
  }
};

const S = await import('./lib/state.js');

const N = 1000;
const BODY = '这是一条测试消息，用来测量写入和读取的开销。'.repeat(3); // ~ 60 字
const t0 = Date.now();
for (let i = 0; i < N; i += 1) {
  S.appendMessage({
    direction: i % 2 === 0 ? 'out' : 'in',
    message: {
      id: 'msg_' + i,
      type: 'chat',
      from: 'fp_test',
      text: BODY + ' #' + i,
      seq: i,
    },
    at: new Date(),
  });
}
const appendMs = Date.now() - t0;

const mb = path.join(TMP, 'mailbox.jsonl');
const size = fs.statSync(mb).size;
const lines = fs.readFileSync(mb, 'utf8').split('\n').filter(Boolean).length;

console.log(`\n[实测] 写 ${N} 条：${appendMs} ms（平均 ${(appendMs / N).toFixed(3)} ms/条）`);
console.log(`[实测] mailbox.jsonl ${(size / 1024).toFixed(1)} KB / ${lines} 行`);
console.log(`[实测] 平均每条 ${(size / lines).toFixed(0)} 字节\n`);

ok(lines === N, `1 条不多 1 条不少（${N}）`, '实际 ' + lines);
ok(appendMs < 20000, `写 ${N} 条在 20 秒内`, appendMs + ' ms');

// ── 读延迟 ────────────────────────────────────────────────────────────────
const t1 = Date.now();
let recent = [];
for (let i = 0; i < 20; i += 1) recent = S.readRecent(20);
const readMs = (Date.now() - t1) / 20;
console.log(`[实测] readRecent(20) 在 ${N} 条时：${readMs.toFixed(2)} ms/次`);
ok(recent.length === 20, 'readRecent 拿到 20 条', recent.length);
ok(recent[19].id === 'msg_' + (N - 1), '最后一条是最新那条', String(recent[19]?.id));
ok(readMs < 50, 'readRecent 单次 < 50ms', readMs.toFixed(2) + ' ms');

const t2 = Date.now();
const cnt = S.countMessages();
const countMs = Date.now() - t2;
console.log(`[实测] countMessages：${countMs.toFixed(2)} ms → ${cnt}`);
ok(cnt === N, 'countMessages 数对', String(cnt));

// ── markSeen 在满文件时的开销（这是最可能退化的地方）────────────────────
const t3 = Date.now();
S.markSeen({ id: 'msg_500', nonce: 'n1' });
const markMs = Date.now() - t3;
console.log(`[实测] markSeen 在 ${N} 条时：${markMs.toFixed(2)} ms`);
ok(markMs < 200, 'markSeen 单次 < 200ms', markMs.toFixed(2) + ' ms');

// ── 轮转：体积过了阈值才读全文数行（这里是修完 O(n²) 之后的写法）──────────
console.log('\n[实测] 压力：再写 4500 条短消息…');
const t4 = Date.now();
for (let i = N; i < 5500; i += 1) {
  S.appendMessage({
    direction: 'in',
    message: { id: 'msg_' + i, type: 'chat', from: 'fp_test', text: 'x' + i, seq: i },
    at: new Date(),
  });
}
const bulkMs = Date.now() - t4;
const size2 = fs.statSync(mb).size;
console.log(`[实测] 再写 4500 条短消息：${bulkMs} ms（${(bulkMs / 4500).toFixed(2)} ms/条）`);
console.log(`[实测] 体积 ${(size2 / 1024).toFixed(1)} KB`);
// ★ 修前是 16966 ms（O(n²)：每条都读全文数行）。修后应该落在几秒内。
ok(bulkMs < 8000, '续写 4500 条比修前快一倍以上（修前 16966 ms）', bulkMs + ' ms');

// ── 真正触发轮转：灌长消息把体积顶过 512 KB ──────────────────────────────
console.log('\n[实测] 用长消息把体积顶过 512 KB，看轮转…');
const BULK = 'X'.repeat(1200);
const before = fs.statSync(mb).size;
for (let i = 0; i < 400; i += 1) {
  S.appendMessage({
    direction: 'in',
    message: { id: 'big_' + i, type: 'chat', from: 'fp_test', text: BULK, seq: i },
    at: new Date(),
  });
}
const after = fs.statSync(mb).size;
const linesFinal = fs.readFileSync(mb, 'utf8').split('\n').filter(Boolean).length;
console.log(`[实测] 体积 ${(before / 1024).toFixed(0)} KB → ${(after / 1024).toFixed(0)} KB，${linesFinal} 行`);
ok(linesFinal <= 5000, '轮转后行数不超过 5000', String(linesFinal));
// ★ 体积不该拿来断言：轮转保留的是「最近 5000 行」，行长度不定，体积自然跟着变
//   （这次 5000 行里有 400 条 1200 字节的长消息，所以 1.2 MB 是正常的）。
//   真正该验的是「最老的那些确实被砍掉了」—— 这才是轮转的语义。
const firstLine = fs.readFileSync(mb, 'utf8').split('\n').filter(Boolean)[0];
const firstId = (() => {
  try {
    return JSON.parse(firstLine).id;
  } catch {
    return '?';
  }
})();
console.log(`[实测] 轮转后第一行是 ${firstId}（最老的应该是 msg_0）`);
ok(firstId !== 'msg_0', '最老的消息被砍掉了（轮转真的发生了）', '第一行还是 ' + firstId);
ok(firstId.startsWith('msg_') || firstId.startsWith('big_'), '砍在消息边界上，不是把某行劈成两半', firstId);

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
