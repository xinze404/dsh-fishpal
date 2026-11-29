/**
 * 主动隐私清单的**真点火**验收 —— 用户要的「防静默」那一层。
 *
 * 数据层已经有 `_verify-privacy-list.mjs`（25 项）证明写进去真的会拦。
 * 这个文件验的是另一件事：**插件装起来以后，鱼调那个工具真的能跑通**。
 *
 * 最容易静默的三处，逐条钉：
 *   ① 工具注册了，但 execute 里用了没 import 的函数 → 一调就 ReferenceError
 *   ② 工具返回「加上了」，但文件根本没写 → 界面看着有，实际没有
 *   ③ 清单里有条目，但 scanOutbound 走的是另一份 → 拦了个寂寞
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-pvign-'));
process.env.FISHPAL_HOME = tmp;
process.env.FISHPAL_DATA_DIR = path.join(tmp, 'data');
process.env.FISHPAL_PORT = '0';

const mod = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'index.js')).href);
const privacy = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'privacy.js')).href);

let pass = 0;
let fail = 0;
const ok = (n, c, d = '') => {
  if (c) {
    pass++;
    console.log(`  PASS  ${n}`);
  } else {
    fail++;
    console.log(`  FAIL  ${n}${d ? '  → ' + d : ''}`);
  }
};

// ── 装起来 ───────────────────────────────────
const tools = new Map();
const disposers = [];
const ctx = {
  on() {},
  logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  tools: { register: (t) => tools.set(t.name, t) },
  agents: { on() {}, list: () => [], get: () => null },
  config: {},
  inject() {},
  get: () => null,
  effect(fn) {
    const d = fn();
    if (typeof d === 'function') disposers.push(d);
    return d;
  },
};

let applyErr = null;
try {
  await mod.apply(ctx, {});
} catch (e) {
  applyErr = e;
}
ok('插件能装起来（apply 不抛）', !applyErr, applyErr?.message);

const tool = tools.get('fishpal_privacy');
ok('★ fishpal_privacy 真的注册了', !!tool, '没注册');
ok('工具有 description（鱼看得见它是干什么的）', typeof tool?.description === 'string' && tool.description.length > 20);

// ── ① list（空清单）─────────────────────────
const r1 = await tool.execute({ action: 'list' });
const t1 = String(r1?.text || '');
ok('★ 空清单时 execute 不炸（import 没漏）', typeof t1 === 'string' && t1.length > 0, JSON.stringify(r1).slice(0, 120));
ok('空清单时说清楚了怎么加', /action=add/.test(t1));

// ── ② add ────────────────────────────────────
const r2 = await tool.execute({ action: 'add', content: '我家的门牌号' });
const t2 = String(r2?.text || '');
ok('★ add 不炸', /加上了/.test(t2), t2.slice(0, 120));

const file = path.join(tmp, 'privacy.json');
ok('★ 文件真的写到了盘上（不是只在内存里说说）', fs.existsSync(file));
const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
ok('★ 盘上真有这一条', Array.isArray(disk) && disk.some((x) => x.content === '我家的门牌号'));

// ── ③ 真的生效 ──────────────────────────────
const verdict = privacy.scanOutbound('我家在某某路 我家的门牌号是 3 号', privacy.loadPrivacyList());
ok('★ 加完之后 scanOutbound 真的会拦它', verdict.action !== 'allow', JSON.stringify(verdict));

// ── ④ check（鱼自己试扫）───────────────────
const r3 = await tool.execute({ action: 'check', content: '我家的门牌号' });
ok('★ check 不炸且认得出会被拦', /拒发|脱敏/.test(String(r3?.text || '')), String(r3?.text || '').slice(0, 100));
const r4 = await tool.execute({ action: 'check', content: '今天天气挺好' });
ok('普通话 check 说不会被拦', /不会被拦/.test(String(r4?.text || '')));

// ── ⑤ list 带状态 ───────────────────────────
const r5 = await tool.execute({ action: 'list' });
ok('list 显示了条目', /我家的门牌号/.test(String(r5?.text || '')));
ok('list 标出了「等你批」', /等你批/.test(String(r5?.text || '')));

// ── ⑥ revise（主人打回后鱼改）──────────────
const id = disk.find((x) => x.content === '我家的门牌号').id;
privacy.decidePrivacyItem(id, { action: 'revise', note: '太笼统，写具体' });
const r6 = await tool.execute({ action: 'revise', id, content: '小区名字' });
ok('★ revise 不炸', /改好了/.test(String(r6?.text || '')), String(r6?.text || '').slice(0, 100));
ok('★ 改完真的生效（新内容被拦）', privacy.scanOutbound('我住在小区名字', privacy.loadPrivacyList()).action !== 'allow');

// ── ⑦ 坏参数不炸 ────────────────────────────
const r7 = await tool.execute({ action: 'add', content: '' });
ok('空内容给出明确错误而不是抛', /没加上/.test(String(r7?.text || '')));
const r8 = await tool.execute({ action: '乱写' });
ok('不认识的 action 有兜底', /不认识/.test(String(r8?.text || '')));
const r9 = await tool.execute({});
ok('不传参数默认 list', /清单/.test(String(r9?.text || '')));

// ── 清理 ─────────────────────────────────────
for (const d of disposers) {
  try {
    d();
  } catch {
    /* ignore */
  }
}
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}

console.log(`\n合计：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
