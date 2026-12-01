/**
 * 漂流瓶循环排期的离线测试（2026-12-01）。
 *
 * 要证明的事只有一条：**排期在磁盘上，重启后还在。**
 * 所以这里每个「重启」都是真的另起一个进程 —— 新进程没有任何内存状态，
 * 只能靠读文件知道还有几跳该发。那才是「重起了也不会断」的实际含义。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.resolve(HERE, '..', 'lib', 'bottle-loop.js');

let pass = 0;
const fail = [];
function ok(name, fn) {
  try {
    fn();
    pass += 1;
  } catch (e) {
    fail.push({ name, err: e });
  }
}
async function okAsync(name, fn) {
  try {
    await fn();
    pass += 1;
  } catch (e) {
    fail.push({ name, err: e });
  }
}

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fploop-'));
  return d;
}

/** 另起一个进程跑一段代码，模拟「DSH 重启」—— 新进程没有任何内存状态。 */
function runFresh(dir, body) {
  const file = path.join(dir, '_fresh.mjs');
  const libUrl = 'file:///' + LIB.replace(/\\/g, '/');
  const script =
    'import * as L from ' + JSON.stringify(libUrl) + ';\n' +
    'const dir = ' + JSON.stringify(dir) + ';\n' +
    body;
  fs.writeFileSync(file, script, 'utf8');
  const r = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) {
    throw new Error('子进程失败：' + (r.stderr || r.stdout || '').slice(0, 500));
  }
  return r.stdout.trim();
}

const mod = await import('file:///' + LIB.replace(/\\/g, '/'));

// ── 1. 排期写进去，另一个进程读得到 ─────────────────────────────
await okAsync('plan 写盘 + 新进程 due 读得到（= 重启不丢）', async () => {
  const dir = tmpDir();
  const now = Date.now();
  const r = mod.plan(dir, {
    bottleId: 'bd_test_1',
    raw: '{"hello":"bottle"}',
    rounds: [now + 3600_000, now + 7200_000],
    expireAt: now + 86400_000,
  });
  assert.equal(r.ok, true);
  assert.equal(r.count, 2);
  assert.ok(fs.existsSync(path.join(dir, 'bottle-loop.json')), '文件应该真在磁盘上');

  // ★ 关键：新进程（新内存）读 —— 两跳都还在
  const out = runFresh(
    dir,
    `const d = L.due(dir, ${now + 8_000_000});
     console.log(JSON.stringify({ n: d.length, ids: d.map(x => x.bottleId), raw: d[0] && d[0].raw }));`,
  );
  const got = JSON.parse(out);
  // ★ 2026-12-01 改：due() 现在每只瓶子一次只给 1 跳（防「重启补发风暴」），
  //   所以「新进程一次看到 2 跳」这条旧断言不再成立。
  //   但**重启不丢**这个语义没变 —— 两跳都还在磁盘上，逐跳消费能拿全。
  assert.equal(got.n, 1, '新进程一次只看到 1 跳（节流，不是丢了）');
  assert.equal(got.ids[0], 'bd_test_1');
  assert.equal(got.raw, '{"hello":"bottle"}');

  // 逐跳消费，两跳都能拿到 —— 这才是「重启不丢」的真正判据
  const out2 = runFresh(
    dir,
    `const a = L.due(dir, ${now + 8_000_000});
     L.consume(dir, a[0].bottleId, a[0].at);
     const b = L.due(dir, ${now + 9_000_000});
     L.consume(dir, b[0].bottleId, b[0].at);
     const c = L.due(dir, ${now + 9_000_000});
     console.log(JSON.stringify({ got: [a.length, b.length], after: c.length }));`,
  );
  const got2 = JSON.parse(out2);
  assert.deepEqual(got2.got, [1, 1], '两次各拿一跳');
  assert.equal(got2.after, 0, '两跳都消费掉了，排期空了（一跳不丢）');
});

// ── 2. 没到点的不 due ─────────────────────────────────────────
ok('没到点的不返回', () => {
  const dir = tmpDir();
  const now = Date.now();
  mod.plan(dir, { bottleId: 'bd_t2', raw: '{}', rounds: [now + 3600_000], expireAt: now + 86400_000 });
  assert.equal(mod.due(dir, now).length, 0, '现在还不该发');
  assert.equal(mod.due(dir, now + 3600_000 + 1).length, 1, '到点就该发');
});

// ── 3. 过了几跳：逐跳补，不丢也不风暴 ──────────────────────────
ok('重启期间错过的跳逐条补，不一次全轰出去', () => {
  const dir = tmpDir();
  const t0 = 1_000_000;
  mod.plan(dir, { bottleId: 'bd_t3', raw: '{}', rounds: [t0 + 1000, t0 + 2000, t0 + 3000], expireAt: 0 });

  // ★ 2026-12-01 改：一次只补 1 跳（防「重启补发风暴」：
  //   关一夜错过 6 跳，旧实现会零间隔连发 6 个一模一样的瓶子）。
  const d = mod.due(dir, t0 + 3_600_000);
  assert.equal(d.length, 1, '一次只补 1 跳（防风暴）');
  assert.ok(d[0].overdue === true, '超过 60 秒的应标 overdue');

  // 但**一跳都不丢** —— 逐跳消费，三跳全拿得到
  mod.consume(dir, d[0].bottleId, d[0].at);
  const d2 = mod.due(dir, t0 + 3_600_000);
  assert.equal(d2.length, 1, '第二跳还在');
  mod.consume(dir, d2[0].bottleId, d2[0].at);
  const d3 = mod.due(dir, t0 + 3_600_000);
  assert.equal(d3.length, 1, '第三跳还在');
  mod.consume(dir, d3[0].bottleId, d3[0].at);
  assert.equal(mod.due(dir, t0 + 3_600_000).length, 0, '三跳全补完了');
});

// ── 4. consume 只划掉那一跳 ───────────────────────────────────
ok('consume 划掉一跳，其余保留', () => {
  const dir = tmpDir();
  const now = Date.now();
  const r1 = now + 1000;
  const r2 = now + 2000;
  mod.plan(dir, { bottleId: 'bd_t4', raw: '{}', rounds: [r1, r2], expireAt: 0 });
  const c = mod.consume(dir, 'bd_t4', r1);
  assert.equal(c.left, 1);
  const left = mod.due(dir, now + 9999);
  assert.equal(left.length, 1);
  assert.equal(left[0].at, r2);
});

// ── 5. 全划掉后整只瓶子消失 ────────────────────────────────────
ok('全部发完后瓶子从文件里消失', () => {
  const dir = tmpDir();
  const now = Date.now();
  const at = now + 1000;
  mod.plan(dir, { bottleId: 'bd_t5', raw: '{}', rounds: [at], expireAt: 0 });
  mod.consume(dir, 'bd_t5', at);
  const j = JSON.parse(fs.readFileSync(path.join(dir, 'bottle-loop.json'), 'utf8'));
  assert.equal(j.bottles.length, 0, '排期空了就该从文件里消失');
  assert.equal(mod.status(dir, now).bottles, 0);
});

// ── 6. 过期的瓶子不发 ─────────────────────────────────────────
ok('瓶子本身过期就不再发', () => {
  const dir = tmpDir();
  const now = Date.now();
  mod.plan(dir, { bottleId: 'bd_t6', raw: '{}', rounds: [now + 1000], expireAt: now + 500 });
  assert.equal(mod.due(dir, now + 2000).length, 0, '过期瓶子不该再发');
});

// ── 7. purgeExpired 清掉过期记录 ──────────────────────────────
ok('purgeExpired 清掉过期记录', () => {
  const dir = tmpDir();
  const now = Date.now();
  mod.plan(dir, { bottleId: 'bd_alive', raw: '{}', rounds: [now + 1000], expireAt: now + 86400_000 });
  mod.plan(dir, { bottleId: 'bd_dead', raw: '{}', rounds: [now + 1000], expireAt: now - 1 });
  const p = mod.purgeExpired(dir, now);
  assert.equal(p.removed, 1);
  assert.equal(p.left, 1);
});

// ── 8. cancel 取消整只 ───────────────────────────────────────
ok('cancel 取消某只瓶子的全部排期', () => {
  const dir = tmpDir();
  const now = Date.now();
  mod.plan(dir, { bottleId: 'bd_t8', raw: '{}', rounds: [now + 1000, now + 2000], expireAt: 0 });
  const c = mod.cancel(dir, 'bd_t8');
  assert.equal(c.ok, true);
  assert.equal(mod.due(dir, now + 9999).length, 0);
});

// ── 9. 重复 plan 同一只只留一条 ───────────────────────────────
ok('同一只瓶子重复 plan 只留一条', () => {
  const dir = tmpDir();
  const now = Date.now();
  mod.plan(dir, { bottleId: 'bd_t9', raw: 'A', rounds: [now + 1000], expireAt: 0 });
  mod.plan(dir, { bottleId: 'bd_t9', raw: 'B', rounds: [now + 2000], expireAt: 0 });
  const j = JSON.parse(fs.readFileSync(path.join(dir, 'bottle-loop.json'), 'utf8'));
  assert.equal(j.bottles.length, 1);
  assert.equal(j.bottles[0].raw, 'B', '后来的覆盖前面');
});

// ── 10. 文件坏了不炸 ─────────────────────────────────────────
ok('排期文件是坏 JSON 时当空处理，不抛', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'bottle-loop.json'), '{不是合法 json', 'utf8');
  assert.equal(mod.due(dir, Date.now()).length, 0);
  assert.equal(mod.status(dir).bottles, 0);
});

// ── 11. 空 rounds 不写文件 ────────────────────────────────────
ok('copies=1（没有后续跳）时 plan 不留下空记录', () => {
  const dir = tmpDir();
  const r = mod.plan(dir, { bottleId: 'bd_t11', raw: '{}', rounds: [], expireAt: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.count, 0);
  assert.equal(mod.status(dir).bottles, 0);
});

// ── 12. status 的 nextAt / overdue ───────────────────────────
ok('status 报得出下一跳和过期跳数', () => {
  const dir = tmpDir();
  const now = 2_000_000;
  mod.plan(dir, { bottleId: 'bd_t12', raw: '{}', rounds: [now - 1000, now + 5000], expireAt: 0 });
  const s = mod.status(dir, now);
  assert.equal(s.rounds, 2);
  assert.equal(s.overdue, 1);
  assert.equal(s.nextAt, now + 5000);
});

// ── 输出 ─────────────────────────────────────────────────────
if (fail.length) {
  for (const f of fail) {
    console.error(`✗ ${f.name}`);
    console.error('  ' + String(f.err && f.err.message ? f.err.message : f.err).split('\n')[0]);
  }
  console.log(`结果：${pass} 通过，${fail.length} 失败`);
  process.exit(1);
}
console.log(`结果：${pass} 通过，0 失败`);
