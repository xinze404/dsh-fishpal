/**
 * 记忆适配层自测（规格 8.2 / 8.3 / 8.4）
 *
 * 重点验五件事：
 *   ① 没接适配器时 remember 返回 skipped，不算错误
 *   ② 接上本地记忆桥后，一条 A2A 真写成 dsh-core-memory 的归档文件（notes/*.md + index.json）
 *   ③ 同一条消息写两次只留一条（重发 / 重收不刷屏）
 *   ④ recall 能按对端 + 关键词查回来；别的对端的条目不串
 *   ⑤ 版本不符 / 适配器抛错都被挡住，且不把主流程拖下水
 *
 * ★ 这个套件只碰 lib/adapter.js 和 lib/memory-bridge.js，
 *   不加载 lib/index.js（那会连 MQTT/身份一起拉起来，跑得慢还容易互相踩）。
 *   index.js 里两条调用点用静态断言兜住（见最后一段）——
 *   「代码里有没有调用 adapter.remember」这件事本身必须验，因为 2026-11-30
 *   就是在这里抓到裸 remember() 的：适配器接得再好，没人调等于没接。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'fishpal-mem-test-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = path.join(TMP, 'fishpal-home');
process.env.DSH_HOME = path.join(TMP, 'dsh-home');

const A = await import('./lib/adapter.js');
const M = await import('./lib/memory-bridge.js');

let pass = 0;
let fail = 0;
const ok = (cond, label, extra) => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
  }
};

const notesDir = path.join(process.env.DSH_HOME, 'memory', 'notes');
const indexPath = path.join(process.env.DSH_HOME, 'memory', 'index.json');
const PEER_A = 'fp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PEER_B = 'fp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const entryIn = {
  peer_fp: PEER_A,
  kind: 'chat',
  direction: 'in',
  text: '今天看到窗外那只猫又来了，趴在空调外机上晒太阳。',
  timestamp: '2026-11-30T09:12:00.000Z',
  importance: 0.4,
  tags: ['a2a', `peer_${PEER_A}`],
};

// ── ① 没接适配器：skipped，不是错误 ──────────────────────────────────────
{
  const r = await A.remember(entryIn);
  ok(r.ok === false && r.skipped === true, '没接适配器时 remember 返回 skipped（不算错误）', r);
  const q = await A.recall('猫', PEER_A, 5);
  ok(q.ok === false && q.skipped === true && Array.isArray(q.entries), '没接适配器时 recall 返回 skipped + 空数组', q);
  ok(A.getAdapterStatus().status === 'none', '初始状态是 none', A.getAdapterStatus());
}

// ── ② 接上本地记忆桥：真写进归档 ──────────────────────────────────────────
{
  const reg = A.registerAdapter(M.createLocalMemoryAdapter({ label: '测试用记忆桥' }));
  ok(reg.ok === true && reg.status === 'ready', '注册本地记忆桥成功', reg);
  ok(A.getAdapterStatus().label === '测试用记忆桥', '状态里带接入方 label', A.getAdapterStatus());

  const w = await A.remember(entryIn);
  ok(w.ok === true && !w.skipped, '入站一条写成功', w);

  const r2 = await A.remember({
    peer_fp: PEER_A,
    kind: 'answer',
    direction: 'out',
    text: '回你一句：猫又来了啊，它倒是会挑地方。',
    timestamp: '2026-11-30T09:20:00.000Z',
    importance: 0.7,
    tags: [],
  });
  ok(r2.ok === true && !r2.skipped, '出站一条写成功', r2);

  // 第二个证据源：文件真的在磁盘上，不是函数返回 true
  const files = fs.existsSync(notesDir) ? fs.readdirSync(notesDir).filter((n) => n.endsWith('.md')) : [];
  ok(files.length === 2, '磁盘上真有两条 notes 文件（不是假绿）', files);
  const anyBody = files.map((n) => fs.readFileSync(path.join(notesDir, n), 'utf8')).join('\n');
  ok(anyBody.includes('空调外机上晒太阳'), '文件里是原话，不是摘要', null);
  ok(anyBody.includes('"猫又来了啊') || anyBody.includes('猫又来了啊'), '出站那条也在', null);

  // 索引：dsh-core-memory 的 loadIndex 读的就是这个形状
  const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  ok(idx && idx.version === 1 && Array.isArray(idx.notes) && idx.notes.length === 2, 'index.json 形状对（version:1 + notes[]）', idx?.notes?.length);
  ok(idx.notes.every((n) => n.tags.includes('fishpal-a2a')), '两条都带 fishpal-a2a 标签（能筛出来）', idx.notes.map((n) => n.tags));
  const inMeta = idx.notes.find((n) => n.tags.includes('in'));
  const outMeta = idx.notes.find((n) => n.tags.includes('out'));
  ok(inMeta && inMeta.source === 'heard', '收到的标 heard（对方说的）', inMeta);
  ok(outMeta && outMeta.source === 'verified' && outMeta.basis, '发出的标 verified 且带依据', outMeta);
}

// ── ③ 幂等：同一条写两次只留一条 ─────────────────────────────────────────
{
  const before = fs.readdirSync(notesDir).filter((n) => n.endsWith('.md')).length;
  const again = await A.remember(entryIn);
  ok(again.ok === true && again.skipped === true, '重复写入被识别为 skipped（重发不刷屏）', again);
  const after = fs.readdirSync(notesDir).filter((n) => n.endsWith('.md')).length;
  ok(after === before, '重复写入没有多出文件', { before, after });
}

// ── ④ recall：按对端 + 关键词查回来；别的对端不串 ─────────────────────────
{
  const q = await A.recall('猫', PEER_A, 5);
  ok(q.ok === true && q.entries.length === 2, 'recall 按「猫」查到 2 条', q.entries?.length);
  ok(q.entries.every((e) => e.title.includes('A2A')), '返回条目带 A2A 标题', q.entries.map((e) => e.title));

  const q2 = await A.recall('猫', PEER_B, 5);
  ok(q2.ok === true && q2.entries.length === 0, '换一个对端查不到（不串人）', q2.entries);

  const q3 = await A.recall('不存在的内容xyz', PEER_A, 5);
  ok(q3.ok === true && q3.entries.length === 0, '无关词查不到（不硬给结果）', q3.entries);
}

// ── ⑤ 版本不符 / 适配器抛错：挡住，且不拖垮调用方 ──────────────────────────
{
  const bad = A.registerAdapter({
    version: 99,
    async remember() {},
    async recall() {
      return [];
    },
  });
  ok(bad.ok === false && bad.status === 'version-mismatch' && /E_ADAPTER_VERSION/.test(String(bad.error || '')), '版本不符被拒（E_ADAPTER_VERSION）', bad);

  const missing = A.registerAdapter({ version: 1, async remember() {} });
  ok(missing.ok === false && missing.status === 'broken', '缺 recall 的适配器被拒', missing);

  // 抛错的适配器：写一次后标记 broken，调用方拿到的仍是 {ok:false}
  A.registerAdapter({
    version: 1,
    async remember() {
      throw new Error('模拟适配器崩溃');
    },
    async recall() {
      return [];
    },
  });
  const r = await A.remember({ ...entryIn, text: '这条会失败' });
  ok(r.ok === false && r.skipped !== true, '适配器抛错被兜住（返回 ok:false）', r);
  // ★ 2026-12-04 改了这条断言（原来断的是「抛错后标记 broken，不再尝试」）。
  //   真相：`withTimeout` 只让**我们**不等了，那个 promise 还在跑 ——
  //   超时那一刻记忆很可能**已经写成功了**，只是没等到回执。
  //   拿这种情况判「适配器坏了，永久停用」，代价远大于收益：
  //   12-04 12:18 那条 A2A 就是这么丢了一半记忆，之后所有记忆都不同步了。
  //   现在改成「连续 3 次失败才停用」，中间成功一次就清零。
  ok(A.getAdapterStatus().status === 'ready', '单次抛错不停用（还是 ready）', A.getAdapterStatus().status);
  await A.remember({ ...entryIn, text: '第二次失败' });
  ok(A.getAdapterStatus().status === 'ready', '两次抛错仍然不停用', A.getAdapterStatus().status);
  await A.remember({ ...entryIn, text: '第三次失败' });
  ok(A.getAdapterStatus().status === 'broken', '连续 3 次失败才标记 broken', A.getAdapterStatus().status);

  A.unregisterAdapter();
  ok(A.getAdapterStatus().status === 'none', 'unregister 后回到纯通信', A.getAdapterStatus().status);
}

// ── ⑥ 静态断言：index.js 里两条调用点都在，且没有裸 remember ──────────────
{
  const src = fs.readFileSync(path.join(process.cwd(), 'lib', 'index.js'), 'utf8');
  const calls = (src.match(/adapter\.remember\(/g) || []).length;
  ok(calls >= 2, 'index.js 里入站 + 出站都调 adapter.remember', calls);
  // 裸调用：行首「remember({」且前面不是 adapter. 或 function/const
  const bare = /(^|\n)\s{2,}(?<![.\w])remember\(\{/.test(src);
  ok(!bare, 'index.js 里没有裸 remember({) 调用（2026-11-30 的坑）', bare);
}

// ── ⑦ 静态断言：鱼那边会被告知一次「这条路会进记忆」 ─────────────────
// ★ 这条只做结构检查，不是点火 —— inject() 依赖的闭包太多（agent/pickAgent/
//   queuePendingInject…），抽出来 mock 的代价比风险大。所以诚实标出来：
//   验的是「提示存在、只在 ready 时加、只提一次」，不是「真的投进了会话」。
{
  const src = fs.readFileSync(path.join(process.cwd(), 'lib', 'index.js'), 'utf8');
  ok(/memoryHinted\s*=\s*new Set\(\)/.test(src), '对端「只说一次」的集合在');
  ok(
    /getAdapterStatus\(\)\.status === 'ready'[\s\S]{0,600}memoryHinted\.has/.test(src),
    '提示只在已接记忆（ready）时加，且每个对端只提一次',
  );
  ok(
    /你不用为此做任何事/.test(src) && /memory_search/.test(src),
    '提示里说清「不用配合」并指向 memory_search',
  );
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* 临时目录删不掉不影响结论 */
}
process.exit(fail ? 1 : 0);
