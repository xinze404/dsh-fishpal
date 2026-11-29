// 漂流瓶 + 配对 UI 三层验收
import * as vm from 'node:vm';
import { renderUi } from './lib/ui.js';

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('ok   ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? '  → ' + detail : '')); }
};

const base = { settings: { port: 17321, token: 't' }, qqGroup: '1135785869' };
// ★ 假身份码：形状跟真的一样（`fp_` + 32 位十六进制），但换掉了。
//   验收看的是「显示出来了没」，不需要真的我的身份码 —— 对外发包更不能带。
const MYFP = 'fp_0123456789abcdef0123456789abcdef';

const none = renderUi({ ...base, bottles: null, pair: null });
const SIG = 'SIGPUBfakeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const EXC = 'EXCPUBfakeBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=';
const full = renderUi({
  ...base,
  bottles: {
    drafts: [{ id: 'bd_0123456789abcdef', text: '第一只瓶子', enableLocate: true, qqNick: '晚鱼' }],
    recent: [],
  },
  pair: { me: MYFP, signingPub: SIG, exchangePub: EXC, name: '测试鱼' },
});

// ── 1. 返回字符串 ──
ok('renderUi(都关) 返回字符串', typeof none === 'string' && none.length > 1000);
ok('renderUi(都开) 返回字符串', typeof full === 'string' && full.length > 1000);

// ── 2. 关着的时候两块都不出现 ──
ok('无服务 → 没有配对表单', !none.includes('id="pFp"'));
ok('无服务 → 没有写瓶子表单', !none.includes('id="bta"'));

// ── 3. 开着的时候都在 ──
ok('有服务 → 配对表单在', full.includes('id="pFp"'));
ok('有服务 → 签名公钥输入框', full.includes('id="pSign"'));
ok('有服务 → 交换公钥输入框', full.includes('id="pExch"'));
ok('有服务 → 配对按钮', full.includes('onclick="pairSubmit()"'));
ok('有服务 → 显示我的身份码', full.includes(MYFP));
ok('有服务 → 复制身份码按钮', full.includes("copyField('bmefp'"));
ok('有服务 → 结果区', full.includes('id="pairOut"'));
ok('有服务 → 也没有给主人代笔的写瓶子表单（正文归鱼）', !full.includes('id="bta"'));
ok('有服务 → 有「瓶子由鱼来写」', full.includes('瓶子由鱼来写'));

// ── 4. 关键安全线：私钥字样不许出现在页面里 ──
for (const w of ['privateKey', 'signingPrivate', 'exchangePrivate', 'PRIVATE KEY']) {
  ok('页面里没有 ' + w, !full.includes(w));
}

// ── 5. 函数都定义了 ──
for (const fn of ['pairSubmit', 'copyField', 'copyAll', 'bottleSave', 'bottleApprove', 'bottleDrop', 'bottleToggleNick', 'copyGroup']) {
  ok('定义了 ' + fn, full.includes('function ' + fn + '('));
}

// ── 5b. ★ 三样公开材料都要能看到、能复制 ──
//   配对交换的是三样（身份码 + 签名公钥 + 交换公钥），只给身份码等于配对做不成。
ok('显示我的身份码（bmefp）', full.includes('id="bmefp"'));
ok('显示我的签名公钥（bmemsg）', full.includes('id="bmemsg"'));
ok('显示我的交换公钥（bmexch）', full.includes('id="bmexch"'));
ok('身份码有复制按钮', /copyField\('bmefp'/.test(full));
ok('签名公钥有复制按钮', /copyField\('bmemsg'/.test(full));
ok('交换公钥有复制按钮', /copyField\('bmexch'/.test(full));
ok('有「一次复制全部三样」', full.includes('copyAll()'));
ok('旧的 copyMe 已不再被引用', !full.includes('copyMe()'));
// 复制的内容必须真的是公钥值，不是把私钥漏出来
ok('页面里出现了我的签名公钥', full.includes(SIG));
ok('页面里出现了我的交换公钥', full.includes(EXC));
for (const w of ['privateKey', 'signingPrivate', 'exchangePrivate']) {
  ok('页面里没有 ' + w, !full.includes(w));
}

// ── 6. 群号 + 没有「去加群」 ──
ok('群号仍在', full.includes('1135785869'));
ok('没有「去加群」', !full.includes('去加群'));

// ── 7. 第三层：抽 <script> 编译 ──
const scripts = [...full.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
ok('页面里有 <script>', scripts.length > 0, '找到 ' + scripts.length + ' 段');
let compiled = 0, firstErr = null;
for (let i = 0; i < scripts.length; i++) {
  const src = scripts[i];
  if (!src.trim()) continue;
  try { new vm.Script(src, { filename: 'ui-' + i + '.js' }); compiled++; }
  catch (e) { if (!firstErr) firstErr = '第 ' + i + ' 段：' + e.message; }
}
ok('所有 <script> 都能编译', firstErr === null, firstErr || '');
ok('至少编译 1 段', compiled > 0, '编译了 ' + compiled + ' 段');

// ── 8. 没有裸反引号 ──
ok('输出里没有裸反引号', !full.includes('`'));

// ── 9. SAS 显示元素存在（函数体里要能看到 bsas 类） ──
ok('SAS 显示样式存在', full.includes('.bsas') || full.includes('bsas'));
ok('SAS 提示「两边不一样」在函数里', full.includes('两边不一样'));

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
