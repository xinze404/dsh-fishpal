/**
 * 验证 atomic.js 的 Windows 占用重试是真的会重试。
 *
 * 为什么单独立这个文件：`EBUSY` 在真实机器上要靠杀软扫描撞出来，不可控。
 * 所以直接把 fs 的方法打成桩 —— 前 N 次抛，第 N+1 次正常。
 * 这测的是「重试逻辑」，不是「Windows 会不会真抛」，后者只能在真机上撞。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'fishpal-atomic-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });

const { atomicWrite, readJsonWithFallback } = await import('./lib/atomic.js');

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra ? '  ← ' + extra : ''));
  }
};

// ── ① 正常写 ──────────────────────────────────────────────────────────────
const f1 = path.join(TMP, 'a.json');
atomicWrite(f1, JSON.stringify({ v: 1 }));
ok(JSON.parse(fs.readFileSync(f1, 'utf8')).v === 1, '正常写入能读回');
ok(!fs.existsSync(f1 + '.tmp'), '写完不留 .tmp');

// ── ② 前两次 EBUSY，第三次成功 ────────────────────────────────────────────
const f2 = path.join(TMP, 'b.json');
const realRename = fs.renameSync;
let calls = 0;
fs.renameSync = (...args) => {
  calls += 1;
  if (calls <= 2) {
    const e = new Error('EBUSY: resource busy or locked');
    e.code = 'EBUSY';
    throw e;
  }
  return realRename(...args);
};
let threw = null;
const t0 = Date.now();
try {
  atomicWrite(f2, JSON.stringify({ v: 2 }));
} catch (e) {
  threw = e;
}
const cost = Date.now() - t0;
fs.renameSync = realRename;

ok(!threw, '前两次 EBUSY → 重试后写成功', threw ? threw.message : '');
ok(calls === 3, 'rename 正好被调用 3 次', '实际 ' + calls);
ok(JSON.parse(fs.readFileSync(f2, 'utf8')).v === 2, '重试后内容正确');
ok(cost >= 80 && cost <= 900, '退避真的等了（30+60ms 量级）', '实际 ' + cost + 'ms');

// ── ③ 不可重试的错误要立即抛，不能傻等 ────────────────────────────────────
const f3 = path.join(TMP, 'c.json');
let calls3 = 0;
fs.renameSync = (...args) => {
  calls3 += 1;
  const e = new Error('ENOSPC: no space left on device');
  e.code = 'ENOSPC';
  throw e;
};
let threw3 = null;
const t1 = Date.now();
try {
  atomicWrite(f3, '{}');
} catch (e) {
  threw3 = e;
}
const cost3 = Date.now() - t1;
fs.renameSync = realRename;

ok(threw3 && threw3.code === 'ENOSPC', 'ENOSPC 会抛出（不吞错）');
ok(calls3 === 1, 'ENOSPC 不重试（只调 1 次）', '实际 ' + calls3);
ok(cost3 < 50, 'ENOSPC 不等退避', '实际 ' + cost3 + 'ms');

// ── ④ 重试用完还是失败 → 抛出去，不假装成功 ───────────────────────────────
const f4 = path.join(TMP, 'd.json');
let calls4 = 0;
fs.renameSync = (...args) => {
  calls4 += 1;
  const e = new Error('EPERM: operation not permitted');
  e.code = 'EPERM';
  throw e;
};
let threw4 = null;
try {
  atomicWrite(f4, '{}');
} catch (e) {
  threw4 = e;
}
fs.renameSync = realRename;

ok(threw4 && threw4.code === 'EPERM', '三次都 EPERM → 最终抛出');
ok(calls4 === 3, 'EPERM 试满 3 次', '实际 ' + calls4);

// ── ⑤ .bak 备份真的生成了 ─────────────────────────────────────────────────
const f5 = path.join(TMP, 'e.json');
atomicWrite(f5, JSON.stringify({ v: 'first' }));
atomicWrite(f5, JSON.stringify({ v: 'second' }));
ok(fs.existsSync(f5 + '.bak'), '.bak 生成了');
ok(JSON.parse(fs.readFileSync(f5 + '.bak', 'utf8')).v === 'first', '.bak 是上一版内容');
ok(JSON.parse(fs.readFileSync(f5, 'utf8')).v === 'second', '主文件是新内容');

// ── ⑥ 主文件损坏 → 回退 .bak ──────────────────────────────────────────────
fs.writeFileSync(f5, '{ 这不是 JSON');
const r = readJsonWithFallback(f5);
ok(r.source === 'bak' && r.data?.v === 'first', '主文件坏了能回退 .bak', r.source);

// ── ⑦ 两个都坏 → source=none，不抛（调用方自己决定怎么兜） ────────────────
fs.writeFileSync(f5 + '.bak', 'also broken');
const r2 = readJsonWithFallback(f5);
ok(r2.source === 'none' && r2.data === null, '两个都坏 → none 且不抛');

// ── ⑧ 上次崩在中途留下的 .tmp 会被清掉 ───────────────────────────────────
const f8 = path.join(TMP, 'f.json');
fs.writeFileSync(f8 + '.tmp', '残留的半截');
atomicWrite(f8, JSON.stringify({ v: 8 }));
ok(JSON.parse(fs.readFileSync(f8, 'utf8')).v === 8, '残留 .tmp 不影响新写入');
ok(!fs.existsSync(f8 + '.tmp'), '残留 .tmp 被清掉了');

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
