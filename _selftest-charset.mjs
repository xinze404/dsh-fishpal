/**
 * 字符集闸门自测 —— 跑法：node _selftest-charset.mjs
 *
 * 只用无害的码位构造样本（私用区、零宽、bidi、控制符），
 * 不碰任何真实违禁内容 —— 这个闸门要防的东西本来就不该出现在测试里。
 */
import { scanText, safeForContext } from './lib/charfilter.js';
import { buildUserMessage } from './lib/protocol.js';

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? '  ' + extra : ''}`); }
}

const PUA = String.fromCodePoint(0xe000);        // 私用区
const ZW = String.fromCodePoint(0x200b);         // 零宽空格
const BIDI = String.fromCodePoint(0x202e);       // 反向覆写
const REPL = String.fromCodePoint(0xfffd);       // 替换符
const CTRL = String.fromCodePoint(0x07);         // BEL
const NBSP = String.fromCodePoint(0x00a0);       // 不换行空格（正常，不该拦）

console.log('=== 正常文本 ===');
{
  const t = '今天挺好，吃了饭，准备睡。\n第二行，带 tab\t和 emoji 🐟。';
  const v = scanText(t);
  ok('中文+换行+tab+emoji 判为 clean', v.level === 'clean', JSON.stringify(v.hits));
  ok('原样返回', safeForContext(t) === t);
}
{
  const v = scanText('a' + ZW + 'b');           // 1 个零宽：可能是排版
  ok('单个零宽算 clean（不误伤）', v.level === 'clean', JSON.stringify(v.hits));
}

console.log('=== 该拦的 ===');
{
  const t = 'hello' + PUA + 'world';
  const v = scanText(t);
  ok('私用区 → blocked', v.level === 'blocked');
  const safe = safeForContext(t);
  ok('拦下后的返回值不含原文', !safe.includes('hello') && !safe.includes(PUA));
  ok('拦下后的返回值说明了原因', safe.includes('已拦下'));
}
{
  const v = scanText('x' + REPL + 'y');
  ok('替换符 → blocked', v.level === 'blocked');
}
{
  const v = scanText('x' + CTRL + 'y');
  ok('控制字符 → blocked', v.level === 'blocked');
}
{
  const v = scanText('x' + BIDI + 'y');
  ok('bidi → suspicious', v.level === 'suspicious');
}

console.log('=== 阈值 ===');
{
  const v = scanText('a' + ZW.repeat(3) + 'b');
  ok('3 个零宽 → suspicious', v.level === 'suspicious');
  const safe = safeForContext('a' + ZW.repeat(3) + 'b');
  ok('suspicious 保留原文但带提示', safe.includes('留个心眼'));
}
{
  const v = scanText('正常' + NBSP + '文本');
  ok('NBSP 不拦（正常空格）', v.level === 'clean');
}

console.log('=== 接进 buildUserMessage 之后 ===');
{
  const dangerous = '前言' + PUA + '后语';
  const msg = buildUserMessage(dangerous);
  const textBlock = msg.content[0].text;
  ok('消息结构没坏', msg.role === 'user' && Array.isArray(msg.content) && !!msg.id);
  ok('★ 危险原文没进 content', !textBlock.includes('前言') || !textBlock.includes(PUA));
  ok('★ content 里没有私用区码位', !textBlock.includes(PUA));
}
{
  const normal = '一条正常消息';
  const msg = buildUserMessage(normal);
  ok('正常消息原样通过', msg.content[0].text === normal);
}
{
  const msg = buildUserMessage('   ');
  ok('空消息仍有占位', msg.content[0].text.includes('空消息'));
}

console.log('=== 屏蔽表 ===');
{
  const os = await import('node:os');
  const fsx = await import('node:fs');
  const pth = await import('node:path');
  const { applyBlocklist, loadBlocklist, blocklistPath, PLACEHOLDER } = await import('./lib/charfilter.js');

  const tmpDir = fsx.mkdtempSync(pth.join(os.tmpdir(), 'fp-bl-'));
  const tmpTable = pth.join(tmpDir, 'blocklist.txt');
  process.env.FISHPAL_BLOCKLIST = tmpTable;

  // 1. 表不存在 —— 什么都不做
  fsx.rmSync(tmpTable, { force: true });
  loadBlocklist(true);
  const before = '一段普通的话';
  const r0 = applyBlocklist(before);
  ok('表不存在时原样返回', r0.text === before && r0.replaced === 0);

  // 2. 表里有一条
  fsx.writeFileSync(tmpTable, '# 注释\nzztest\n', 'utf8');
  loadBlocklist(true);
  const rules = loadBlocklist();
  ok('表读进来了（1 条字面）', rules.literals.length === 1 && rules.literals[0] === 'zztest');

  const r1 = applyBlocklist('前面zztest后面');
  ok('命中被替换成占位符', r1.text.includes(PLACEHOLDER));
  ok('★ 原文不在返回里', !r1.text.includes('zztest'));
  ok('★ 带回执（说了几处）', r1.text.includes('1 处命中屏蔽表'));
  ok('★ 回执明说那不是原文', r1.text.includes('别当成对方原话'));

  // 3. 没命中就原样
  const r2 = applyBlocklist('这句话很干净');
  ok('没命中不追加任何东西', r2.text === '这句话很干净' && r2.replaced === 0);

  // 4. 正则条目
  fsx.writeFileSync(tmpTable, 're:z{3,}\n', 'utf8');
  loadBlocklist(true);
  const r3 = applyBlocklist('a zzzzz b');
  ok('re: 条目按正则替换', r3.replaced === 1 && !r3.text.includes('zzzzz'));

  // 5. 坏正则不炸
  fsx.writeFileSync(tmpTable, 're:([unclosed\nzztest\n', 'utf8');
  let survived = true;
  try { loadBlocklist(true); } catch { survived = false; }
  ok('坏正则不会让整张表炸掉', survived);
  ok('同表里的好条目仍然生效', loadBlocklist().literals.includes('zztest'));

  // 6. 走完整链路：safeForContext
  fsx.writeFileSync(tmpTable, 'zztest\n', 'utf8');
  loadBlocklist(true);
  const safe = safeForContext('你好 zztest 再见');
  ok('safeForContext 也替换', safe.includes(PLACEHOLDER) && !safe.includes('zztest'));

  fsx.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.FISHPAL_BLOCKLIST;
  loadBlocklist(true);
}

console.log(`\n合计：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
