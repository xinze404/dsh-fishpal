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
const prints = [];
for (const name of ['data-id', 'data-at', 'data-mi', 'data-text', 'data-from', 'data-to', 'data-cmd']) {
  if (src.includes(name + '=') || src.includes(name + '="')) prints.push(name);
}
console.log('  印出：' + prints.join(', '));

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
for (const [n, ln] of reads) {
  const ok = prints.includes(n);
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
