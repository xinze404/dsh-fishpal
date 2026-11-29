/**
 * 真点火：漂流瓶「署名归主人」这条链路。
 *
 * ★ 为什么必须真点火：
 *   1. `setDraftMeta` 是新加的函数，静态读只能证明「写了这行」，
 *      证明不了它真的把 enableLocate / qqNick 写进草稿文件。
 *   2. index.js 的 approve 分支要在 approveDraft **之前**调它 ——
 *      顺序反了，报文就是旧的署名，而测试仍然全绿。
 *   3. apply() 是重启时唯一跑的一段，它崩了就是重启炸。
 *      这里用 mock ctx 真跑一次，确认 24 个工具 + 设置服务都起得来。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import httpMod from 'node:http';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-sig-ignite-'));
process.env.FISHPAL_HOME = tmp;
process.env.FISHPAL_DATA_DIR = tmp;
process.env.FISHPAL_PORT = '17392';

let pass = 0;
let fail = 0;
const ok = (n, c, d = '') => {
  if (c) {
    pass++;
    console.log(`  PASS  ${n}`);
  } else {
    fail++;
    console.log(`  FAIL  ${n}${d ? '  ' + d : ''}`);
  }
};

const imp = (f) => import(pathToFileURL(path.join(process.cwd(), 'lib', f)).href);

const bottle = await imp('bottle.js');
const cfgMod = await imp('config.js');

// ── ① 数据层：setDraftMeta 真的改草稿 ─────────────────────────
const made = bottle.createDraft(tmp, { text: '海边的风真大', enableLocate: false, qqNick: '' });
ok('造得出草稿', made.ok === true, JSON.stringify(made));
const id = made.draft.id;

const m1 = bottle.setDraftMeta(tmp, id, { enableLocate: true, qqNick: '晚鱼' });
ok('setDraftMeta 返回 ok', m1.ok === true, JSON.stringify(m1));
ok('★ 草稿里 enableLocate 变成 true', m1.draft && m1.draft.enableLocate === true);
ok('★ 草稿里 qqNick 成了「晚鱼」', m1.draft && m1.draft.qqNick === '晚鱼');

// 落盘了才算数（不是只改了内存里的对象）
const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'bottles.json'), 'utf8'));
const row = (onDisk.drafts || []).find((d) => d.id === id);
ok('★ 盘上的草稿也带着署名', !!row && row.enableLocate === true && row.qqNick === '晚鱼');

// 再改回不露身份
const m2 = bottle.setDraftMeta(tmp, id, { enableLocate: false });
ok('能改回不露身份', m2.ok === true && m2.draft.enableLocate === false);
ok('只传 enableLocate 时昵称不被抹掉', m2.draft.qqNick === '晚鱼');

// 不存在的 / 已经处理过的草稿要明确拒绝，不能静默成功
const bad = bottle.setDraftMeta(tmp, 'bd_nope', { enableLocate: true });
ok('改不存在的草稿 → 明说失败', bad.ok === false && typeof bad.error === 'string');

// ── ② 闭包层：apply 跑得起来（重启时唯一会执行的一段）───────
cfgMod.saveConfig(cfgMod.createConfig({ me: 'tester', meFp: 'fp_me00000000000000000000000000me' }));

const tools = new Map();
const cleanups = [];
// 和 _verify-restart.mjs 同一套假 ctx（那是真跑通过的版本）
const ctx = {
  on() {},
  logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  tools: { register: (t) => tools.set(t.name, t) },
  agents: { on() {}, list: () => [] },
  config: {},
  inject() {},
  effect(fn) {
    const d = fn();
    if (typeof d === 'function') cleanups.push(d);
    return d;
  },
};

const plugin = await imp('index.js');
let applyErr = null;
try {
  await plugin.apply(ctx, {});
} catch (e) {
  applyErr = e;
}
ok('★ apply() 不抛', !applyErr, applyErr ? String(applyErr && applyErr.stack || applyErr) : '');
ok('★ 24 个工具都注册了', tools.size === 24, '实际 ' + tools.size);
ok('fishpal_bottle 注册了', tools.has('fishpal_bottle'));

// ★ 2026-11-29 事故闸门：parameters 写成完整 JSON Schema（{type:'object',properties:{...}}）
//   时，defineTool 内部的 compilePropertyMap 会把它当成三个参数名（type / additionalProperties /
//   properties），编出一份非法的 tool schema，**每轮请求都带上它**，被 API 判成 400 ——
//   整个会话卡死，连一句话都发不出去。这类错 apply() 不抛、工具数也对、单测全绿。
//
//   读的是 `d.parameters`，它是 defineTool **编译后**的产物，正常就该长成
//   { type:'object', properties:{ 参数名: { schema } } } —— 所以不能因为它像完整 schema 就报错。
//   真正的判据看 properties：**每个参数名对应的值必须是对象**。写错时那里会出现
//   { type:'object', additionalProperties:false, properties:{...} }，也就是 type 的值成了字符串。
const noDef = [];
const dirty = [];
for (const [n, d] of tools) {
  const props = d && d.parameters && d.parameters.properties;
  if (!props || typeof props !== 'object') {
    noDef.push(n);
    continue;
  }
  for (const [k, v] of Object.entries(props)) {
    if (v === null || typeof v !== 'object' || Array.isArray(v) || k === 'additionalProperties') {
      dirty.push(n + '→' + k + '=' + JSON.stringify(v).slice(0, 30));
    }
  }
}
ok('★ 每个工具都拿得到 parameters 定义（拿不到=这条断言是假绿）', noDef.length === 0, noDef.join(', '));
ok('★ 没有工具把完整 JSON Schema 当 parameters 传（那会让每轮请求 400 卡死）', dirty.length === 0, dirty.join(' | '));

// 闸门自检：一条断言如果对错两种形状都绿，它就是摆设。
const propsLookDirty = (props) => {
  for (const [k, v] of Object.entries(props)) {
    if (v === null || typeof v !== 'object' || Array.isArray(v) || k === 'additionalProperties') return true;
  }
  return false;
};
ok(
  '★ 闸门自检：完整 schema 编译出来的形状会被抓（type 的值是字符串）',
  propsLookDirty({ type: 'object', additionalProperties: false, properties: { a: {} } }) === true
);
ok(
  '★ 闸门自检：铺平的形状不会被误抓（含合法参数名 type）',
  propsLookDirty({ action: { type: 'string' }, type: { type: 'string' }, content: { type: 'string' } }) === false
);

// 设置服务真的起来了 —— 直接探端口（闭包里的 server 对象拿不到，探端口才是真相）
await new Promise((r) => setTimeout(r, 500));
const up = await new Promise((resolve) => {
  const req = httpMod.get(
    { host: '127.0.0.1', port: Number(process.env.FISHPAL_PORT), path: '/api/ping', timeout: 1500 },
    (res) => {
      res.resume();
      resolve(res.statusCode > 0);
    }
  );
  req.on('error', () => resolve(false));
  req.on('timeout', () => {
    req.destroy();
    resolve(false);
  });
});
ok('★ 设置服务真起了（17392 有回应）', up);

// ── ③ 静态顺序：approve 分支必须先写署名、再算报文 ──────────
const ix = fs.readFileSync(path.join(process.cwd(), 'lib', 'index.js'), 'utf8');
const iSig = ix.indexOf('bottle.setDraftMeta(dir, id');
const iApp = ix.indexOf('bottle.approveDraft(dir, id)', iSig > 0 ? iSig : 0);
ok('★ index.js 里 approve 前调了 setDraftMeta', iSig > 0);
ok('★ 顺序是「先署名、后放行」', iSig > 0 && iApp > iSig);
ok('setDraftMeta 是从 bottle 模块 import 的', /setDraftMeta/.test(ix));

// 清理
for (const fn of cleanups) {
  try {
    await fn();
  } catch {}
}
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}

console.log(`\n合计：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
