/**
 * 2026-11-29 · 验收：ui.js 改了之后的三层检查（memory 里的规矩）。
 *   ① node --check 已由外面跑过
 *   ② renderUi() 必须返回字符串，且含新加的「正文不加密」警告
 *   ③ 抽出 <script> 区用 vm.Script 编译一次 —— 模板字符串里写字最容易在这儿炸
 */
import vm from 'node:vm';
import * as ui from './lib/ui.js';

let pass = 0;
let fail = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log('  ✓ ' + name);
  } else {
    fail += 1;
    fails.push({ name, detail });
    console.log('  ✗ ' + name + (detail ? '  → ' + detail : ''));
  }
}

console.log('=== ui.js 三层验收 ===\n');

/* ② renderUi 返回字符串
 *   ★ 必须喂 bottles —— 不喂的话整块草稿面板不渲染（ui.js:372 默认 null），
 *     我新加的警告就落在这块里，空参数验不到。 */
let html = '';
let err = '';
try {
  html = ui.renderUi({ bottles: { drafts: [], quota: null } });
} catch (e) {
  err = String(e && e.message ? e.message : e);
}
ok('renderUi() 不抛错', !err, err);
ok('renderUi() 返回字符串', typeof html === 'string' && html.length > 1000, typeof html + ' / len=' + String(html).length);

/* 新警告真的进了页面 */
ok(
  '页面里有「正文不加密」警告',
  typeof html === 'string' && html.includes('不加密'),
  typeof html === 'string' ? '正文里找不到那几个字' : 'html 不是字符串'
);
ok(
  '警告里点名了「签名只保证没被改过」',
  typeof html === 'string' && html.includes('没被半路改过'),
  ''
);

/* ③ 抽 <script> 编译 */
if (typeof html === 'string') {
  const m = html.match(/<script[^>]*>([\s\S]*?)<\/script>/g) || [];
  ok('抽到了 <script> 块', m.length > 0, '块数=' + m.length);
  let bad = 0;
  let firstErr = '';
  for (let i = 0; i < m.length; i += 1) {
    const body = m[i].replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
    if (!body.trim()) continue;
    try {
      new vm.Script(body, { filename: 'ui-script-' + i + '.js' });
    } catch (e) {
      bad += 1;
      if (!firstErr) firstErr = 'block ' + i + ': ' + String(e && e.message ? e.message : e);
    }
  }
  ok('<script> 全部能编译', bad === 0, firstErr);
}

console.log('\n────────────────────────────');
console.log('结果：' + pass + ' 通过，' + fail + ' 失败');
if (fail) {
  for (const f of fails) console.log('  · ' + f.name + '\n    ' + f.detail);
  process.exitCode = 1;
}
