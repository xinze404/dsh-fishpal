/**
 * 真点火：单条临时回复的**工具入口**。
 *
 * ★ 为什么必须真点火：`doReplyDraft` 住在 applyInner 的闭包里，
 *   里面套着「联系方式拦截 → 隐私过滤 → 建草稿」三步。
 *   静态读代码只能证明「写了这行」，证明不了它真的拦住。
 *
 * ★ 发送那一步（replyApprove）走的是 localserver 回调，这里**故意不测** ——
 *   那要往固定的 17321 端口打请求，而真实插件可能正占着它。
 *   把测试打到真插件上，比不测更糟。发送路径用静态断言钉住「先发后标记」的顺序。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-reply-ignite-'));
process.env.FISHPAL_HOME = tmp;
process.env.FISHPAL_DATA_DIR = tmp;
// 端口给个不常用的：万一真起了服务也别撞上 17321
process.env.FISHPAL_PORT = '17391';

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

const cfgMod = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'config.js')).href);
const guardMod = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'guard.js')).href);
const C = cfgMod.createConfig({ me: 'tester', meFp: 'fp_me00000000000000000000000000me' });
cfgMod.saveConfig(C);
guardMod.saveFriends({ peers: {} });

// 造一条「收到的瓶子」隔离记录（带 bottle_id）
const BID = 'bd_test00000000reply';
const packet = {
  type: 'bottle',
  ver: 1,
  bottle_id: BID,
  text: '海边的风真大，你那边怎么样',
  enable_locate: false,
  qq_nick: null,
  anon_pub: 'ANON_EX',
  anon_sign_pub: 'ANON_SIGN',
  sent_at: new Date().toISOString(),
  expire_at: new Date(Date.now() + 86400_000).toISOString(),
};
const qrec = guardMod.quarantineMessage({
  id: 'q_reply_0001',
  type: 'bottle',
  from: 'fp_peer0000000000000000000000000',
  text: JSON.stringify(packet),
  seq: 7,
});

// ── mock ctx，跑 apply ─────────────────────────────────────
const tools = new Map();
const cleanups = [];
const ctx = {
  version: '0.2.1',
  agents: { list: () => [] },
  on: () => {},
  effect: (fn) => {
    const r = fn();
    if (typeof r === 'function') cleanups.push(r);
    return () => {};
  },
  tools: {
    register: (t) => {
      tools.set(t.name, t);
      return () => {};
    },
  },
};

const mod = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'index.js')).href);
try {
  await mod.apply(ctx, { enabled: true });
  ok('apply 没抛错', true);
} catch (e) {
  ok('apply 没抛错', false, e.message);
}

const tool = tools.get('fishpal_bottle');
ok('有 fishpal_bottle', Boolean(tool));
ok('工具支持 replyTo 参数', Boolean(tool?.parameters?.properties?.replyTo), JSON.stringify(Object.keys(tool?.parameters?.properties || {})));

// ── ① 带手机号的回信：必须被拦 ─────────────────────────────
const r1 = await tool.execute({ replyTo: qrec.id, text: '我手机 13800138000，加我' });
ok('★ 带手机号的回信被拦', r1.ok === false, String(r1.ok));
ok('★ 拒绝理由说清是联系方式/临时通道', /联系方式|临时通道/.test(r1.text || ''), String(r1.text).slice(0, 60));

// ── ② 带链接的回信：拦 ─────────────────────────────────────
const r2 = await tool.execute({ replyTo: qrec.id, text: '你看这个 https://example.com/x' });
ok('★ 带链接的回信被拦', r2.ok === false, String(r2.text).slice(0, 60));

// ── ③ 普通话：放行成草稿 ───────────────────────────────────
const r3 = await tool.execute({ replyTo: qrec.id, text: '谢谢你的瓶子，海边风大注意保暖。' });
ok('普通回信能进草稿箱', r3.ok === true, String(r3.text).slice(0, 60));
ok('提示里说明「一条就关」', /一条|关/.test(r3.text || ''), String(r3.text).slice(0, 80));

const replyFile = path.join(tmp, 'bottle-replies.json');
ok('回信落盘了', fs.existsSync(replyFile), replyFile);
if (fs.existsSync(replyFile)) {
  const raw = JSON.parse(fs.readFileSync(replyFile, 'utf8'));
  const rec = raw.replies.find((x) => x.bottleId === BID);
  ok('落盘的草稿绑在 bottle_id 上', Boolean(rec) && rec.status === 'draft', JSON.stringify(rec || null));
}

// ── ④ 不存在的瓶子：拒绝 ───────────────────────────────────
const r4 = await tool.execute({ replyTo: 'q_not_exist', text: '随便写一句' });
ok('找不到瓶子 → 拒绝', r4.ok === false);
ok('拒绝理由说「找不到」', /找不到/.test(r4.text || ''), String(r4.text).slice(0, 40));

// ── ⑤ 静态钉住「先发后标记」的顺序（发送路径没法在这里点）──
const src = fs.readFileSync(path.join(process.cwd(), 'lib', 'index.js'), 'utf8');
ok('onBottle 有 replyApprove', src.includes("action === 'replyApprove'"));
// ★ 2026-11-29：回信早就从 peer.send 改成 transport.publish 公共池了（广播改造），
//   这里原来还找 'peer.send({ type: 'bottle_reply'' —— 那是旧通道，永远找不到，一直假红。
const sendIdx = src.indexOf('await transport.publish(P.BOTTLE_POOL_TOPIC');
const markIdx = src.indexOf('bottle.markReplyApproved(dir, hit.bottleId)');
ok('先 send 再 mark（发失败不会把通道锁死）', sendIdx > 0 && markIdx > sendIdx, `send=${sendIdx} mark=${markIdx}`);
ok('回信有限流检查', src.includes('bottle.checkReplyQuota'));
ok('回信入口走 doReplyDraft（工具与界面共用）', src.includes('function doReplyDraft'));

// 收尾：把 effect 的清理器跑一遍，别留定时器让进程挂住
for (const c of cleanups) {
  try {
    c();
  } catch {
    /* 清理失败不影响结论 */
  }
}

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
