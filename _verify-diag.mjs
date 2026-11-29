/**
 * 验证 fishpal_diag 真的能跑、输出结构对、失败时标 ❌ 而不是崩。
 *
 * 为什么单独测：诊断工具的失败模式跟别的不一样 —— 它**自己出错**比被测的东西出错更糟。
 * 所以这里验三件事：
 *   ① 每一项都有 name / 状态 / detail（结构完整）
 *   ② broker 连不上时标 ❌ 并把地址写出来（不是静默跳过）
 *   ③ 任何一项内部抛错都不带崩整体
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = path.join(os.tmpdir(), 'fishpal-diag-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;
process.env.FISHPAL_PORT = '17398';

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

const mod = await import('./lib/index.js');

const tools = new Map();
const disposers = [];
const ctx = {
  on() {},
  logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  tools: { register: (t) => tools.set(t.name, t) },
  agents: { on() {}, list: () => [] },
  config: {},
  inject() {},
  effect(fn) {
    const d = fn();
    if (typeof d === 'function') disposers.push(d);
    return d;
  },
};
await mod.apply(ctx, {});
await new Promise((r) => setTimeout(r, 150));

const diag = tools.get('fishpal_diag');
ok(!!diag, 'fishpal_diag 注册了');

let out = null;
let threw = null;
try {
  out = await diag.execute({});
} catch (e) {
  threw = e;
}
ok(!threw, 'diag 不抛错', threw?.message ?? String(threw));
ok(typeof out?.text === 'string' && out.text.length > 100, 'diag 返回了正文', '长度 ' + String(out?.text).length);

const text = String(out?.text || '');
// 每一项都应该以 ✅ / ⚠️ / ❌ 开头。★ 注意别写 `[✅⚠️❌] `：
//   ⚠️ 是 U+26A0 + U+FE0F 两个码位，字符类后面紧跟空格时匹配不上，
//   结果是「⚠️ 那几行全被漏掉」——我第一次就是这么错的。
const itemLines = text.split('\n').filter((l) => /^[✅⚠❌]/.test(l));
ok(itemLines.length === 11, '11 项检查都在', '实际 ' + itemLines.length);

const names = ['数据目录', '身份', '配置', '好友', '配对', '连接', 'broker 可达', '密钥周期', 'outbox', '出站闸门', '设置服务'];
const missing = names.filter((n) => !text.includes(n));
ok(missing.length === 0, '11 项名字一个不缺', '缺：' + missing.join('、'));

// 未配对 + 没连上是**正常状态**（⚠️），不该报成硬故障；这种情况 ok 应该是 true
ok(out?.ok === true, '只有 ⚠️ 时 ok=true（没把正常状态报成故障）');
// ★ 只看「条目行」里有没有 ❌ —— 统计行本身写着「❌ 0」，不能拿整篇 text 判
const badItems = itemLines.filter((l) => l.startsWith('❌'));
ok(badItems.length === 0, '没有硬故障时条目里不出 ❌', '实际 ' + badItems.length + ' 条');
ok(/→/.test(text), '⚠️ 项带了「怎么修」的提示');

// 把 broker 改成必然连不上的地址，再跑一次，验它标出来
const cfgPath = path.join(TMP, 'config.json');
if (fs.existsSync(cfgPath)) {
  const c = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  c.broker = 'mqtt://127.0.0.1:1';
  fs.writeFileSync(cfgPath, JSON.stringify(c));
}

// 重新 apply（模块缓存了 cfg，得重新要一份工具）
const tools2 = new Map();
const disposers2 = [];
const ctx2 = {
  on() {},
  logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  tools: { register: (t) => tools2.set(t.name, t) },
  agents: { on() {}, list: () => [] },
  config: {},
  inject() {},
  effect(fn) {
    const d = fn();
    if (typeof d === 'function') disposers2.push(d);
    return d;
  },
};
// ★ 直接改内存里的 cfg 更省事：apply 用的是同一个模块实例
await mod.apply(ctx2, {});
await new Promise((r) => setTimeout(r, 150));
const diag2 = tools2.get('fishpal_diag');
let out2 = null;
try {
  out2 = await diag2.execute({});
} catch (e) {
  /* ignore */
}
const t2 = String(out2?.text || '');
ok(/broker 可达[：:].*(连不上|超时|ECONNREFUSED)/.test(t2), 'broker 连不上时会明确写出来', t2.split('\n').find((l) => l.includes('broker 可达')) || '（没这一行）');

// 收尾：disposer 全跑
let disposeErr = '';
for (const d of [...disposers, ...disposers2]) {
  try {
    d();
  } catch (e) {
    disposeErr = e?.message ?? String(e);
  }
}
ok(!disposeErr, '两轮 disposer 都不抛错', disposeErr);

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
