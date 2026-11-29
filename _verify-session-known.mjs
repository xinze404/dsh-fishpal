/**
 * isSessionKnown 的点火验证（2026-11-29）
 *
 * ★ 为什么要有这个测试：用户手动删掉鱼会话之后，`ctx.agents.get(sid)` 仍然返回一个
 *   残留对象，`followup` 不抛错，界面照样说「送到了」—— 消息投进虚空。
 *   修法是 resolveAgent 拿 agent 之前先问一句「这个会话还在册吗」。
 *   但 **问错了比不问更糟**：判太严会把好好的会话掐死（它明明能用），
 *   判太松等于没修。所以三种形状都必须有断言：能认出来的、认不出来的、坏了的。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fpn-'));
process.env.FISHPAL_HOME = tmp;
process.env.FISHPAL_DATA_DIR = path.join(tmp, 'data');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ` —— ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}

const { isSessionKnown } = await import(pathToFileURL(path.resolve('./lib/room.js')).href);

console.log('== isSessionKnown ==');

// ① registry 是 {workspaces: {id: {sessionIds: [...]}}}（本机实测的形状）
const regObj = {
  workspaces: {
    'default-workspace': { sessionIds: ['sess-a', 'sess-b'] },
    'ws-2': { sessionIds: ['sess-c'] },
  },
};

const ctxObj = { workspaceRegistry: regObj };
ok('在册：在工作区的 sessionIds 里', isSessionKnown(ctxObj, 'sess-a') === true);
ok('不在册：任何工作区都没有它', isSessionKnown(ctxObj, 'sess-gone') === false);
ok('第二个工作区里的也算在册', isSessionKnown(ctxObj, 'sess-c') === true);
ok('sid 为空 → 不在册', isSessionKnown(ctxObj, '') === false);
ok('sid 为 null → 不在册', isSessionKnown(ctxObj, null) === false);

// ② ctx.get('workspaceRegistry') 这条路也要认（cordis 有时服务挂在 get 上）
const ctxGet = { get: (n) => (n === 'workspaceRegistry' ? regObj : null) };
ok('ctx.get 取得到服务时也判得对', isSessionKnown(ctxGet, 'sess-a') === true);
ok('ctx.get 取得到服务时也能判不在册', isSessionKnown(ctxGet, 'sess-gone') === false);

// ③ workspaces 是 Map 的形状
const regMap = {
  workspaces: new Map([
    ['w1', { sessionIds: ['sess-map'] }],
  ]),
};
ok('workspaces 是 Map 时也认', isSessionKnown({ workspaceRegistry: regMap }, 'sess-map') === true);

// ④ 没有 registry → **放行**（不能因为拿不到就掐死能用的会话）
ok('没有 registry → 放行（true）', isSessionKnown({}, 'sess-whatever') === true);
ok('ctx 是 null → 放行（true）', isSessionKnown(null, 'sess-whatever') === true);

// ⑤ registry 形状陌生（没有 workspaces 也没有 sessionIds）→ 放行
ok('形状认不出来 → 放行（true）', isSessionKnown({ workspaceRegistry: { foo: 1 } }, 'sess-x') === true);

// ⑥ registry 抛异常 → 放行，不能把异常冒出去
const regBoom = {
  get workspaces() {
    throw new Error('boom');
  },
};
ok('registry 读取抛异常 → 放行（true）', isSessionKnown({ workspaceRegistry: regBoom }, 'sess-x') === true);

// ⑦ 有 workspaces 但一个会话都没有 → 判不在册（这才是「删干净了」的样子）
ok(
  '空工作区集合 → 判不在册',
  isSessionKnown({ workspaceRegistry: { workspaces: { w: { sessionIds: [] } } } }, 'sess-a') === false,
);

console.log('');
console.log(`合计：${pass} 通过，${fail} 失败`);
if (fail) process.exit(1);
fs.rmSync(tmp, { recursive: true, force: true });
