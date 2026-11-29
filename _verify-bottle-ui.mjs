// 漂流瓶表单 UI 三层验收：语法 / renderUi 返回 / 抽出的 <script> 能编译
import * as vm from 'node:vm';
import { renderUi } from './lib/ui.js';

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('ok   ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? '  → ' + detail : '')); }
};

// ── 第 1 层：模块本身能 import（node --check 已在外部跑过） ──
ok('lib/ui.js 能 import', typeof renderUi === 'function');

// ── 第 2 层：renderUi 返回非空字符串 ──
const base = {
  settings: { port: 17321, token: 't' },
  qqGroup: '1135785869',
};
const noBottle = renderUi({ ...base, bottles: null });
const withBottle = renderUi({
  ...base,
  bottles: {
    drafts: [
      { id: 'bd_0123456789abcdef', text: '第一只瓶子', enableLocate: true, qqNick: '晚鱼' },
      { id: 'bd_fedcba9876543210', text: '第二只', enableLocate: false, qqNick: '' },
    ],
    recent: [],
  },
});

ok('renderUi(null bottles) 返回字符串', typeof noBottle === 'string' && noBottle.length > 1000);
ok('renderUi(有草稿) 返回字符串', typeof withBottle === 'string' && withBottle.length > 1000);

// ── 第 2b 层：没有小服务时表单必须整块不出现 ──
ok('无小服务 → 没有 bta 输入框', !noBottle.includes('id="bta"'));
ok('无小服务 → 没有 bsave 按钮', !noBottle.includes('id="bwrite"'));

// ── 第 2c 层：有小服务且有草稿时该出现的都在 ──
// ★ 关键：**主人不代笔**。漂瓶正文是鱼写的，界面只给放行/丢弃/打回。
//   这条是用户 2026-11-29 定的，别为了「方便」把输入框加回来。
ok('★ 没有给主人写正文的 textarea', !withBottle.includes('id="bta"'));
ok('★ 没有「允许被找到」勾选框（那也是代笔的一部分）', !withBottle.includes('id="bloc"'));
ok('★ 没有「存成草稿交给主人」按钮', !withBottle.includes('onclick="bottleSave()"'));
ok('写清了「瓶子由鱼来写」', withBottle.includes('瓶子由鱼来写'));
ok('写清了「你不代笔」', withBottle.includes('你不代笔'));
ok('有服务 → 待审标题带数量', withBottle.includes('待审（2）'));
ok('有服务 → 放行按钮绑了 id', withBottle.includes("bottleApprove('bd_0123456789abcdef', this)"));
ok('有服务 → 丢弃按钮绑了 id', withBottle.includes("bottleDrop('bd_fedcba9876543210')"));
ok('有服务 → 打回按钮在', withBottle.includes('打回给鱼'));
// ★ 署名归主人（2026-11-29）：正文只读，但「露不露身份 / 群里叫什么」得他自己填。
ok('★ 待审上能勾「允许对方知道我是谁」', withBottle.includes('data-sig="1"'));
ok('★ 待审上有群昵称输入框（主人填）', withBottle.includes('data-nick="1"'));
ok('★ 群号固定展示、只填昵称', withBottle.includes('只填昵称'));
ok('放行按钮把这一行的署名一起带上', /bottleApprove\('[^']+', this\)/.test(withBottle));

// ── 第 2d 层：审批相关的函数必须都定义在页面里 ──
for (const fn of ['bottleDecide', 'bottleApprove', 'bottleDrop', 'bottleRejectDraft']) {
  ok('定义了 ' + fn, withBottle.includes('function ' + fn + '('));
}

// ── 第 2e 层：群号还在（没被我的改动弄丢） ──
ok('群号仍然显示', withBottle.includes('1135785869'));
ok('复制群号按钮还在', withBottle.includes('onclick="copyGroup(this)"'));
ok('没有「去加群」按钮', !withBottle.includes('去加群'));

// ── 第 3 层：把每个 <script> 抽出来，扔进 vm 编译（前两层抓不到这层） ──
const scripts = [...withBottle.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
ok('页面里有 <script>', scripts.length > 0, '找到 ' + scripts.length + ' 段');

let compiled = 0, firstErr = null;
for (let i = 0; i < scripts.length; i++) {
  const src = scripts[i];
  if (!src.trim()) continue;
  try {
    new vm.Script(src, { filename: 'ui-inline-' + i + '.js' });
    compiled++;
  } catch (e) {
    if (!firstErr) firstErr = '第 ' + i + ' 段：' + e.message;
  }
}
ok('所有 <script> 都能编译', firstErr === null, firstErr || '');
ok('至少编译了 1 段脚本', compiled > 0, '编译了 ' + compiled + ' 段');

// ── 第 3b 层：CSS 里不该有反引号残留（会提前截断模板字符串） ──
ok('输出的 HTML 里没有裸反引号', !withBottle.includes('`'));

// ── 第 4 层：收到的瓶子（用户 2026-11-28：UI 上完全看不到）──
//   ★ 以前它们只是隔离区里一坨 JSON。现在必须解包成人话、单独一块、能收能丢。
const withRecv = renderUi({
  ...base,
  bottles: {
    drafts: [],
    recent: [],
    recv: [
      { id: 'bq_aaaaaaaaaaaaaaaa', from: 'fp_peer1', at: '2026-11-28T20:00:00Z', text: '海边的风真大', locate: false, nick: '', sentAt: '2026-11-28T19:59:00Z', canReply: true },
      { id: 'bq_bbbbbbbbbbbbbbbb', from: 'fp_peer2', at: '2026-11-28T20:10:00Z', text: '想认识你', locate: true, nick: '小鱼', sentAt: '2026-11-28T20:09:00Z' },
    ],
  },
});
const emptyRecv = renderUi({ ...base, bottles: { drafts: [], recent: [], recv: [] } });

ok('有瓶子 → 出现「收到的瓶子」', withRecv.includes('收到的瓶子'));
ok('有瓶子 → 显示数量（2）', withRecv.includes('收到的瓶子（2）'));
ok('瓶子内容被解包成人话', withRecv.includes('海边的风真大') && withRecv.includes('想认识你'));
ok('不该出现 JSON 的 type 字段', !withRecv.includes('&quot;type&quot;') && !withRecv.includes('"type":'));
ok('无名瓶标成「无名瓶」', withRecv.includes('无名瓶'));
ok('带昵称的显示昵称', withRecv.includes('署名：小鱼'));
ok('带定位的标出来', withRecv.includes('愿意被找到'));
ok('有「收下」按钮', withRecv.includes("fpReview('bq_aaaaaaaaaaaaaaaa', 'release'"));
ok('有「丢掉」按钮', withRecv.includes("fpReview('bq_aaaaaaaaaaaaaaaa', 'archive'"));
ok('空的时候说「现在没有收到的瓶子」', emptyRecv.includes('现在没有收到的瓶子'));

// ── 第 4b 层：单条临时回复（bottle_reply）──
//   ★ 用户的原话：「鱼生成内容不应该是只读吗」——所以界面**不给主人代笔的输入框**，
//     主人只有「放行」和「打回（写意见）」两个动作。
//     这条是这一层的核心断言，别为了好看把它改回去。
ok('★ 没草稿时说「等鱼写」（不是给主人一个输入框）', withRecv.includes('等鱼写回信'));
ok('★ 回信区没有代笔按钮（旧的 bottleReplySave 已删）', !withBottle.includes('function bottleReplySave('));
ok('有打回函数（回信）', withBottle.includes('function bottleReplyReject('));
ok('有打回函数（瓶子草稿）', withBottle.includes('function bottleRejectDraft('));
ok('放行调 bottleReplySend', withBottle.includes('function bottleReplySend('));
ok('打回要填意见（没意见不让打）', withBottle.includes('写一句意见再打回'));

const withReplied = renderUi({
  ...base,
  bottles: {
    drafts: [],
    recent: [],
    recv: [
      { id: 'bq_cccccccccccccccc', from: 'fp_p', at: '2026-11-28T20:00:00Z', text: '已经回过的瓶子', canReply: true, replied: true },
      { id: 'bq_dddddddddddddddd', from: 'fp_p', at: '2026-11-28T20:00:00Z', text: '旧版本的瓶子', canReply: false, replied: false },
      {
        id: 'bq_eeeeeeeeeeeeeeee',
        from: 'fp_p',
        at: '2026-11-28T20:00:00Z',
        text: '草稿已写好的',
        canReply: true,
        replied: false,
        replyDraft: { text: '鱼写的这一句回信', createdAt: Date.now() },
      },
    ],
  },
});
ok('回过的按钮置灰', withReplied.includes('disabled') && withReplied.includes('已回复，通道关闭'));
ok('回过的按钮带 done 类', withReplied.includes('class="breply done"'));
ok('旧瓶子说「回不了」', withReplied.includes('回不了（旧瓶子）'));
ok('有草稿时显示「放行回信」', withReplied.includes('>放行回信<'));
ok('★ 鱼写的回信正文被展示出来（只读）', withReplied.includes('鱼写的这一句回信'));
ok('★ 只读块标题写明「你只决定发不发」', withReplied.includes('只读（你只决定发不发）'));
ok('有打回入口', withReplied.includes('打回（写审批意见）'));

// ★ 没有本机服务时，放行/打回按钮必须是灰的并说明原因。
//   真浏览器里点过：不置灰的话点了静默无反应 —— 比不给按钮更糟。
const noServiceBottle = renderUi({
  ...base,
  settings: null,
  bottles: {
    drafts: [],
    recent: [],
    recv: [{ id: 'bq_no', from: 'fp_p', at: '2026-11-28T20:00:00Z', text: 'x', canReply: true, replyDraft: { text: '鱼写的' } }],
  },
});
ok('没服务时不渲染放行按钮', !noServiceBottle.includes('onclick="bottleReplySend(this)"'));
ok('没服务时说清「需要本机服务」', noServiceBottle.includes('需要本机服务才能放行'));
ok('没服务时鱼写的正文照样看得到（只读）', noServiceBottle.includes('鱼写的'));

// ── 第 5 层：瓶子草稿的审批语义（2026-11-29 改：主人只审批不代笔）──
//   ★ 原来的「昵称框跟着允许被找到」那套控件的宿主输入框已经被撤掉了：
//     署名是鱼写进瓶子里的，主人要改就写意见打回。所以这一层改成验审批语义。
ok('待审区有「放行」', withBottle.includes('>放行<'));
ok('待审区有「丢弃」', withBottle.includes('>丢弃<'));
ok('待审区有「打回（写审批意见）」', withBottle.includes('打回（写审批意见）'));
ok('打回的输入框写明「你不改字」', withBottle.includes('正文是它写的，你不改字'));
ok('瓶子是广播的风险提示还在', withBottle.includes('瓶子是广播'));

// ── 第 6 层：配额看得见（手册 6.7 发送限流）──
//   ★ 看不见的限流就是「点了没反应」：主人会以为按钮坏了，而不是「今天发够了」。
const withQuotaOk = renderUi({
  ...base,
  bottles: { drafts: [], recent: [], recv: [], quota: { ok: true, usedToday: 1, dailyMax: 5, remaining: 4, minGapMin: 10 } },
});
const withQuotaFull = renderUi({
  ...base,
  bottles: {
    drafts: [],
    recent: [],
    recv: [],
    quota: { ok: false, usedToday: 5, dailyMax: 5, remaining: 0, minGapMin: 10, reason: '今天已经发过 5 只了（上限 5 只/天），明天再说吧' },
  },
});
const noQuota = renderUi({ ...base, bottles: { drafts: [], recent: [], recv: [] } });

ok('能发时显示「今天已发 1/5 只」', withQuotaOk.includes('今天已发 1/5 只'));
ok('能发时不带 full 样式', !withQuotaOk.includes('class="bquota full"'));
ok('发满了显示理由', withQuotaFull.includes('明天再说吧'));
ok('发满了带 full 样式（标黄）', withQuotaFull.includes('class="bquota full"'));
ok('没有配额信息时不硬编一个', !noQuota.includes('今天已发'));
// ★ 加了新块也不能把 script 弄坏（这是三层验收里最贵的一层）
const quotaScripts = [...withQuotaFull.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
let quotaCompileErr = null;
for (const src of quotaScripts) {
  if (!src.trim()) continue;
  try {
    new vm.Script(src);
  } catch (e) {
    quotaCompileErr = e.message;
  }
}
ok('加配额行后 <script> 仍能编译', quotaCompileErr === null, quotaCompileErr || '');

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
