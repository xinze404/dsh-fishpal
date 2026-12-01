/**
 * 2026-11-29 验收：把「举报」这个词改诚实。
 *
 * 用户的原话：「没有举报，不是只有拉黑吗？我们做不到。」
 *
 * 查实：report 这一支只做三件事，全在本机（存档快照 / 归档 / 提示拉黑），
 * 没有服务器接收。所以界面和工具描述里不能再叫它「举报」——
 * 那是在给一种不存在的功能起名字。
 *
 * 这份脚本验两件事：
 *   ① 界面文案真的换了（旧的骗人话一个都不该剩）
 *   ② ui.js 的三层验收（语法 / renderUi 返回字符串 / 抽 script 编译）
 */
import fs from 'node:fs';
import vm from 'node:vm';
import * as ui from './lib/ui.js';

let pass = 0;
let fail = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    fails.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? '  → ' + detail : ''}`);
  }
}

// ── 1. 渲染出界面 ────────────────────────────────────────────────────
// ★ 第一版这里传的是 recv: []，结果两条断言红 —— 不是代码没改，
//   是「留证据」那个按钮和下拉**只在有瓶子时才渲染**，空列表里当然找不到。
//   测试数据造得不对，不是被测的东西不对。这里塞一条假的进去。
const html = ui.renderUi({
  bottles: {
    drafts: [],
    quota: null,
    recv: [
      {
        id: 'q-test-1',
        text: '一条测试瓶子',
        nick: '测试署名',
        at: '2026-11-29T23:00:00Z',
        canReply: true,
        replied: false,
      },
    ],
    favorites: { count: 0, items: [], ids: [] },
  },
});
ok('renderUi 返回字符串', typeof html === 'string', typeof html);
ok('界面有实际内容（> 2000 字符）', typeof html === 'string' && html.length > 2000, String(html?.length));

// ── 2. 旧的骗人话必须一个不剩 ────────────────────────────────────────
ok('没有「标记骚扰并本地屏蔽」', !html.includes('标记骚扰并本地屏蔽'));
ok('没有「此来源已在本机屏蔽」', !html.includes('此来源已在本机屏蔽'));
ok('没有「已归档该消息，此来源已在本机屏蔽」', !html.includes('已归档该消息'));

// ── 3. 新的诚实话必须在 ──────────────────────────────────────────────
ok('有「留证据并拒收这条」', html.includes('留证据并拒收这条'));
ok('按钮 title 说了「这不是举报」', html.includes('这不是举报，没有受理方'));
ok('下拉 aria-label 说了「只存本机」', html.includes('只存本机，不会发出去'));

// ── 4. 提示文案里的三句诚实边界 ─────────────────────────────────────
ok('提示里说了「没有服务器接收」', html.includes('没有服务器接收'));
ok('提示里说了「还没真的挡住这个来源」', html.includes('还没真的挡住这个来源'));
ok('提示里说了「换号就绕过」', html.includes('换号就绕过'));

// ── 5. ui.js 的第三层：抽 <script> 编译 ─────────────────────────────
{
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  ok('抽得到 <script> 区', !!m);
  if (m) {
    let compiled = false;
    let err = '';
    try {
      new vm.Script(m[1]);
      compiled = true;
    } catch (e) {
      err = e?.message ?? String(e);
    }
    ok('script 区能编译（模板字符串没被改坏）', compiled, err);
  }
}

// ── 6. 源码里 report 的措辞 ─────────────────────────────────────────
{
  const srcIndex = fs.readFileSync(new URL('./lib/index.js', import.meta.url), 'utf8');
  ok('工具描述里不再写「action=report 举报」', !srcIndex.includes('action=report 举报'));
  ok('工具描述里有「留证据并拒收」', srcIndex.includes('留证据并拒收'));
  ok('工具描述里说清了「没有服务器接收」', srcIndex.includes('没有服务器接收'));
  ok('报告返回里不再写「已举报」', !srcIndex.includes('已举报 '));
  ok('报告返回里有「没有发出去」', srcIndex.includes('**没有发出去**'));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail) {
  for (const f of fails) console.log(`  ✗ ${f.name}  ${f.detail}`);
}
process.exit(fail ? 1 : 0);
