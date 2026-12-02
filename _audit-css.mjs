/**
 * 查 CSS 类名 / data 属性是否对得上。
 * 纯字符串 includes —— 不写正则，不让 shell 有吞引号的机会。
 */
import fs from 'node:fs';

const src = fs.readFileSync('lib/ui.js', 'utf8');

console.log('=== CSS 选择器有没有定义 ===');
const cls = [
  '.starred', '.fresh', '.starbtn', '.mstat',
  '.gpanel', '.reqbox', '.ubox', '.warnbar',
  '.row.starred', '.row.fresh', '.mstat.warn',
];
let miss = 0;
for (const c of cls) {
  // 在 <style> 区里找（找 CSS 语法形态：类名后跟空格/{/逗号/冒号）
  const forms = [c + ' {', c + '{', c + ',', c + ' ', c + ':', c + '\n'];
  const hit = forms.some((f) => src.includes(f));
  if (!hit) miss++;
  console.log('  ' + (hit ? '✓' : '✗') + ' ' + c);
}

console.log('\n=== data 属性：印的和读的是不是同一套 ===');
/**
 * ★ 2026-12-02 修：原来这里是一个手写的 7 项清单
 * （data-id/at/mi/text/from/to/cmd），只拿它去比 getAttribute 读到的名字。
 * 实际代码里有几十个 data-*，所以凡是清单外的全报 ✗ —— 验证器自己在骗人。
 * 判据应该是「代码里真的印了哪些 data-*」，那就去扫，别手写。
 */
const printSet = new Set();
{
  // ① HTML 属性写法：data-foo=" / data-foo=' / data-foo=${...}
  const re = /\b(data-[a-z][a-z0-9-]*)\s*=/g;
  let m;
  while ((m = re.exec(src)) !== null) printSet.add(m[1]);
  // ② setAttribute('data-foo', ...) —— 运行时设的也算“印出来”，
  //    否则 bqToggle 这种自己设自己读的会误报。
  const re2 = /setAttribute\(\s*['"](data-[a-z][a-z0-9-]*)['"]/g;
  while ((m = re2.exec(src)) !== null) printSet.add(m[1]);
}
const prints = [...printSet].sort();
console.log('  印出（扫出来的 ' + prints.length + ' 个）：' + prints.join(', '));

const reads = [];
const lines = src.split('\n');
for (let i = 0; i < lines.length; i++) {
  const l = lines[i];
  const idx = l.indexOf('getAttribute(');
  if (idx < 0) continue;
  const tail = l.slice(idx);
  const m = /getAttribute\(\s*['"]([^'"]+)['"]/.exec(tail);
  if (m) reads.push([m[1], i + 1]);
}
console.log('  读取：');
let dataMiss = 0;
for (const [n, ln] of reads) {
  // ★ 2026-12-02：只比 data-* 开头的读名。
  //   getAttribute('href') 这种是标准属性，跟「有没有印出来」无关，
  //   拿它去比 data 清单是类别错误（原来会误报 ✗ href）。
  if (!n.startsWith('data-')) continue;
  const ok = prints.includes(n);
  if (!ok) dataMiss++;
  console.log('    ' + (ok ? '✓' : '✗') + ' L' + ln + ' ' + n);
}

console.log('\n=== 星标 id 的兜底一致性 ===');
// toggleStar 和 applyTags 是不是都用了 data-id || data-mi
const tStart = src.indexOf('function toggleStar');
const aStart = src.indexOf('function applyTags');
const toggle = src.slice(tStart, tStart + 900);
const apply = src.slice(aStart, aStart + 1400);
console.log('  toggleStar 有 data-mi 兜底：' + (toggle.includes('data-mi') ? '✓' : '✗'));
console.log('  applyTags  有 data-mi 兜底：' + (apply.includes('data-mi') ? '✓' : '✗'));

console.log('\n' + (miss === 0 ? 'CSS 全部定义' : 'CSS 缺 ' + miss + ' 个'));
