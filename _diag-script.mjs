import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(process.argv[2], 'utf8');
const re = /<script>([\s\S]*?)<\/script>/g;
let m;
let i = 0;
while ((m = re.exec(html))) {
  i++;
  const code = m[1];
  const startLine = html.slice(0, m.index).split('\n').length;
  try {
    new vm.Script(code, { filename: 'inline-script-' + i + '.js' });
    console.log(`  ✓ script #${i}  语法通过  ${code.length} 字符  (HTML 第 ${startLine} 行开始)`);
  } catch (e) {
    console.log(`  ✗ script #${i}  语法错误  ${code.length} 字符  (HTML 第 ${startLine} 行开始)`);
    console.log(`      ${e.message}`);
    if (e.stack) {
      const line = e.stack.split('\n')[0];
      console.log(`      ${line}`);
    }
    // 把出错行号找出来，打印上下文
    const vm2 = e.stack || '';
    const mm = vm2.match(/inline-script-\d+\.js:(\d+)/);
    if (mm) {
      const ln = Number(mm[1]);
      const lines = code.split('\n');
      console.log(`      --- 第 ${ln} 行附近 ---`);
      for (let k = Math.max(0, ln - 4); k < Math.min(lines.length, ln + 3); k++) {
        console.log(`      ${k + 1}: ${lines[k]}`);
      }
    }
  }
}
console.log(`  共 ${i} 个 script 块`);
