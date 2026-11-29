/**
 * 验证 FISHPAL_HOME 的防污染保护（C3）。
 *
 * ★ 关键：`HOME` 是模块**顶层**算的（import 时就定死），
 *   所以每换一个场景必须换一个模块实例 —— 用 `?v=N` 骗过 import 缓存。
 *   同一个实例反复改 env 是测不出来的（这正是很多「设置了没生效」的来源）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

let seq = 0;
/** 换 env + 拿一个全新的 home.js 实例。 */
async function fresh(dir) {
  if (dir === null) delete process.env.FISHPAL_HOME;
  else process.env.FISHPAL_HOME = dir;
  seq += 1;
  return import('./lib/home.js?v=' + seq);
}

const base = path.join(os.tmpdir(), 'fishpal-home-' + Math.random().toString(36).slice(2));
fs.mkdirSync(base, { recursive: true });

// ── ① 目录不存在 → 能建出来 ────────────────────────────────────────────────
{
  const d = path.join(base, 'not-yet');
  const m = await fresh(d);
  let threw = null;
  try {
    m.ensureHome();
  } catch (e) {
    threw = e;
  }
  ok(!threw, '目录不存在 → 自己建，不抛', threw?.message);
  ok(fs.existsSync(d), '目录真的建出来了');
}

// ── ② 空目录 → 可以认领 ────────────────────────────────────────────────────
{
  const d = path.join(base, 'empty');
  fs.mkdirSync(d);
  const m = await fresh(d);
  let threw = null;
  try {
    m.ensureHome();
  } catch (e) {
    threw = e;
  }
  ok(!threw, '空目录 → 可以认领', threw?.message);
}

// ── ③ 目录里有 fishpal 文件 → 是我们的，放心写 ─────────────────────────────
{
  const d = path.join(base, 'ours');
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'identity.json'), '{}');
  const m = await fresh(d);
  let threw = null;
  try {
    m.ensureHome();
  } catch (e) {
    threw = e;
  }
  ok(!threw, '有 identity.json → 认作自己的目录', threw?.message);
}

// ── ④ 非空、且一个 fishpal 标志都没有 → 拒绝（这是核心）──────────────────
{
  const d = path.join(base, 'somebody-else');
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, '我的文档.txt'), '别人的东西');
  fs.writeFileSync(path.join(d, 'report.xlsx'), 'x');
  const m = await fresh(d);
  let threw = null;
  try {
    m.ensureHome();
  } catch (e) {
    threw = e;
  }
  ok(!!threw, '非空且不像 fishpal → **拒绝**，不往里写');
  ok(/不属于 fishpal 的文件/.test(threw?.message || ''), '报错说清了原因', threw?.message);
  ok(fs.readdirSync(d).length === 2, '没往里面新增任何文件', '现在 ' + fs.readdirSync(d).length + ' 个');
  ok(threw?.message?.includes(d), '报错里带出了完整路径');
}

// ── ⑤ 只有 .bak / .tmp 这类残留（没有主文件）→ 也算我们的 ────────────────
{
  const d = path.join(base, 'only-bak');
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'config.json.bak'), '{}');
  fs.writeFileSync(path.join(d, 'mailbox.jsonl.tmp'), '');
  const m = await fresh(d);
  let threw = null;
  try {
    m.ensureHome();
  } catch (e) {
    threw = e;
  }
  // 判据按**后缀**走，不再列举主文件名 —— 列举会漏（第一次就漏了 budget.jsonl）
  ok(!threw, '只有 .bak/.tmp 残留 → 认作自己的目录', threw?.message);
}

// ── ⑤b 子目录不参与判断 ──────────────────────────────────────────────────
// ★ 这条是踩出来的：fishpal 自己会建 `audit/` 子目录。第一次写审计后目录里
//   只有 `audit/`，如果把它判成「不是我们的」，第二条审计就被拦、
//   被 audit() 的 catch 静默吞掉 —— 实测 privacy 套件从 2 条变 1 条。
{
  const d = path.join(base, 'has-subdir');
  fs.mkdirSync(d);
  fs.mkdirSync(path.join(d, 'audit'));
  const m = await fresh(d);
  let threw = null;
  try {
    m.ensureHome();
  } catch (e) {
    threw = e;
  }
  ok(!threw, '目录里有子目录 → 放行（子目录不参与判断）', threw?.message);
}

// ── ⑤c 子目录 + 一个别人的文件 → 还是要拒 ────────────────────────────────
{
  const d = path.join(base, 'subdir-and-txt');
  fs.mkdirSync(d);
  fs.mkdirSync(path.join(d, 'audit'));
  fs.writeFileSync(path.join(d, '别人的东西.txt'), 'x');
  const m = await fresh(d);
  let threw = null;
  try {
    m.ensureHome();
  } catch (e) {
    threw = e;
  }
  ok(!!threw, '子目录不算什么，但出现 .txt 还是要拒');
}

// ── ⑥ 不设 FISHPAL_HOME → 走默认路径，不报错 ──────────────────────────────
{
  const m = await fresh(null);
  let threw = null;
  try {
    m.ensureHome();
  } catch (e) {
    threw = e;
  }
  ok(!threw, '不设 FISHPAL_HOME（默认路径）→ 不报错', threw?.message);
  ok(m.HOME.endsWith(path.join('.fishpal')) || m.HOME.endsWith('users'), '默认路径形状对', m.HOME);
}

fs.rmSync(base, { recursive: true, force: true });
console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
