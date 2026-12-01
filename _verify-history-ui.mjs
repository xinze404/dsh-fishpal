// 验证：漂流瓶收藏馆的 UI 接线
// ① renderUi 能渲染出来（不崩）
// ② 新块出现在 HTML 里（空状态 / 有数据两种）
// ③ 抽出的 inline <script> 能被 new Function 解析（页面上所有函数都靠它）
import { renderUi } from './lib/ui.js';

let pass = 0, fail = 0;
function ck(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

function mkView(history) {
  return {
    me: { nickname: '测试鱼' },
    meFp: 'fp_test',
    // ★ bottles 才是漂流瓶数据（bottle 是收瓶开关那份 config，两个字段名很像，别搞混）
    bottles: { history, recv: [], replies: [], drafts: [], recent: [] },
    rev: 'r1',
    connected: true,
    friends: [],
    recallable: [],
    selected: '',
    quarantine: [],
    budget: null,
    loop: null,
    panel: {},
    outboxCount: 0,
    generatedAt: new Date().toISOString(),
    globalLevel: 'chat-only',
  };
}

function extractScripts(html) {
  const out = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) if (m[1] && m[1].trim()) out.push(m[1]);
  return out;
}

// ── 空账本 ──
let htmlEmpty = '';
try {
  htmlEmpty = renderUi(mkView({ total: 0, replied: 0, unreplied: 0, favorited: 0, items: [], inItems: [], outItems: [] }));
  ck('空账本能渲染（不崩）', typeof htmlEmpty === 'string' && htmlEmpty.length > 1000, 'len=' + htmlEmpty.length);
} catch (e) {
  ck('空账本能渲染（不崩）', false, e.message);
}
// ★ 2026-12-01 用户：「就是有两个展览馆，一个是收的瓶子，一个是丢的瓶子。」
//   所以空账本里也得两块都在 —— 少一个就是「功能没做」。
ck('空账本里「收到的瓶子」在', htmlEmpty.includes('id="bottleHistoryIn"'));
ck('空账本里「丢出去的瓶子」在', htmlEmpty.includes('id="bottleHistoryOut"'));
ck('空账本写明「收的」还空着', htmlEmpty.includes('还没捡到过瓶子'));
ck('空账本写明「丢的」还空着', htmlEmpty.includes('还没扔过瓶子'));

// ── 有数据：**收的**和**丢的**各归各的馆 ──
const inItems = [
  { id: 'b1', bottleId: 'b1', direction: 'in', text: '第一只瓶子：你好呀', nick: '', reply: { text: '我回你一句', at: Date.now(), status: 'approved' }, favorited: true, firstAt: Date.now(), lastAt: Date.now(), count: 1 },
  { id: 'b2', bottleId: 'b2', direction: 'in', text: '第二只瓶子：今天下雨', nick: '匿名者', reply: null, favorited: false, firstAt: Date.now(), lastAt: Date.now(), count: 3 },
];
const outItems = [
  { id: 's1', bottleId: 's1', direction: 'out', text: '我扔出去的那只', nick: '', reply: null, gotReply: { text: '捡到的人回了我一句', at: Date.now(), nick: '捡到的人' }, favorited: false, firstAt: Date.now(), lastAt: Date.now(), count: 4 },
  { id: 's2', bottleId: 's2', direction: 'out', text: '还没人理的那只', nick: '', reply: null, gotReply: null, favorited: false, firstAt: Date.now(), lastAt: Date.now(), count: 1 },
];
let htmlData = '';
try {
  htmlData = renderUi(
    mkView({
      total: 3, replied: 1, unreplied: 2, favorited: 1,
      in: { total: 2, replied: 1, unreplied: 1, favorited: 1 },
      out: { total: 2, replied: 1, unreplied: 1, favorited: 0 },
      items: [...inItems, ...outItems],
      inItems,
      outItems,
    })
  );
  ck('有数据能渲染', typeof htmlData === 'string' && htmlData.includes('第一只瓶子'));
} catch (e) {
  ck('有数据能渲染', false, e.message);
}
// 两头都出现在页面里
ck('收的瓶子出现', htmlData.includes('第一只瓶子') && htmlData.includes('第二只瓶子'));
ck('丢出去的瓶子也出现', htmlData.includes('我扔出去的那只'));
// ★ 关键：**不许串馆**。丢出去的正文如果出现在「收的」那个 details 里，就是最坏的那种错。
function sliceHall(html, id) {
  const i = html.indexOf('id="' + id + '"');
  if (i < 0) return '';
  const j = html.indexOf('</details>', i);
  return j > i ? html.slice(i, j) : html.slice(i, i + 20000);
}
const inHall = sliceHall(htmlData, 'bottleHistoryIn');
const outHall = sliceHall(htmlData, 'bottleHistoryOut');
ck('「收的」馆里只有收的', inHall.includes('第一只瓶子') && !inHall.includes('我扔出去的那只'));
ck('「丢出去的」馆里只有丢的', outHall.includes('我扔出去的那只') && !outHall.includes('第一只瓶子'));
ck('回了的那条显示回信', inHall.includes('我回的那封信') && inHall.includes('我回你一句'));
ck('没回的那条写「这只我没回」', inHall.includes('这只我没回'));
ck('收藏标记出现', htmlData.includes('【收藏】') && htmlData.includes('已收藏'));
// 丢出去的那只讲的是「发了几遍」，不是「收到过几次」
ck('发了好几遍要标出来（不是「收到过」）', outHall.includes('发了 4 遍') && !outHall.includes('收到过 4 次'));
// ★ 2026-12-01：别人回了我丢的瓶子，回信要挂在**丢的**那条旁边（用户原话「也是附在那个瓶子那边」）
ck('丢出去的被回了 → 显示「有人回了你一句」', outHall.includes('有人回了你一句'));
ck('回信正文出现在丢的馆里', outHall.includes('捡到的人回了我一句'));
ck('没被回的那只写「还没人回这只」', outHall.includes('还没人回这只'));
// 反向：丢的馆里不该出现「我回的那封信」（那是我回别人，属收到的馆）
ck('丢的馆里不混「我回的那封信」', !outHall.includes('我回的那封信'));
// 两个馆各有一个清空按钮，而且名字分开
ck('「收的」有清空按钮', inHall.includes('清空收到的瓶子'));
ck('「丢出去的」有清空按钮', outHall.includes('清空丢出去的瓶子'));
ck('带「清空（保留收藏的 1 条）」', inHall.includes('保留收藏的 1 条'));
ck('三个前端函数都在页面里',
  htmlData.includes('function bottleHistoryFav') &&
  htmlData.includes('function bottleHistoryDel') &&
  htmlData.includes('function bottleHistoryClear'));
// ★ 清空必须带方向，否则清一个馆会连另一个一起清 —— 这是最容易误伤的一步
ck('清空请求带方向', htmlData.includes("direction: dir") || htmlData.includes('direction: dir'));

// ── inline script 能不能解析（这是页面上所有按钮的命）──
const scripts = extractScripts(htmlData);
ck('抽到 inline script', scripts.length > 0, 'n=' + scripts.length);
let parseOk = true, parseErr = '';
for (const s of scripts) {
  try { new Function(s); } catch (e) { parseOk = false; parseErr = e.message; break; }
}
ck('inline script 能被 new Function 解析', parseOk, parseErr);

// ── 没有 history 字段时也不能崩（老 view / 降级路径）──
let htmlNoHist = '';
try {
  const v = mkView(null);
  delete v.bottles.history;
  htmlNoHist = renderUi(v);
  ck('没有 history 字段也不崩', typeof htmlNoHist === 'string');
} catch (e) {
  ck('没有 history 字段也不崩', false, e.message);
}

// ── 没有本机小服务（bottles 整个是 null）时，两块都不该出现 ──
let htmlNoSrv = '';
try {
  const v = mkView(null);
  v.bottles = null;
  htmlNoSrv = renderUi(v);
  ck('没有本机服务时不渲染两个馆',
    !htmlNoSrv.includes('id="bottleHistoryIn"') && !htmlNoSrv.includes('id="bottleHistoryOut"'));
} catch (e) {
  ck('没有本机服务时不渲染两个馆', false, e.message);
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
