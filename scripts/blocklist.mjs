#!/usr/bin/env node
/**
 * 屏蔽表小工具。
 *
 * ★ 设计上的一根硬线：**任何命令都不打印规则内容**。
 *   打印就等于把那个词送进终端输出 —— 而终端输出会进模型上下文。
 *   所以这里只报「几条」「文件多大」「第几行有问题」。
 *
 * 用法：
 *   node scripts/blocklist.mjs path     只看路径
 *   node scripts/blocklist.mjs init     建一份空模板（不含任何词）
 *   node scripts/blocklist.mjs stats    看条数、文件大小、哪几行写坏了
 *   node scripts/blocklist.mjs check    在本地测一句话（★ 要你自己在终端跑，
 *                                       别把带真词的那句话交给我）
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function tablePath() {
  const home = process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
  return process.env.FISHPAL_BLOCKLIST || path.join(home, 'sensitive-blocklist.txt');
}

const TEMPLATE = `# fishpal 屏蔽表
#
# 一行一条。# 开头是注释，空行忽略。
# 想按正则匹配写成 re: 开头，例如：
#   re:某个模式\\d+
#
# ★ 改完不用重启 —— 程序按文件修改时间判断，下次收发消息就生效。
# ★ 这张表只管 fishpal 的消息（进上下文之前 + 发出去之前各查一次），
#   不影响你其他会话。

`;

function parse() {
  const p = tablePath();
  if (!fs.existsSync(p)) return { p, exists: false, literals: 0, regexes: 0, badLines: [] };
  const lines = fs.readFileSync(p, 'utf8').split('\n');
  let literals = 0;
  let regexes = 0;
  const badLines = [];
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    if (line.startsWith('re:')) {
      const src = line.slice(3).trim();
      if (!src) {
        badLines.push(i + 1);
        return;
      }
      try {
        new RegExp(src, 'u');
        regexes++;
      } catch {
        // 只报行号，不报那个正则长什么样
        badLines.push(i + 1);
      }
    } else {
      literals++;
    }
  });
  return { p, exists: true, literals, regexes, badLines };
}

const cmd = process.argv[2] || 'stats';
const p = tablePath();

if (cmd === 'path') {
  console.log(p);
} else if (cmd === 'init') {
  if (fs.existsSync(p)) {
    console.log(`已经有了，没动它：${p}`);
  } else {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, TEMPLATE, 'utf8');
    console.log(`建好了：${p}`);
    console.log('现在你可以用记事本打开它自己写。写之前把它关了，程序读的是磁盘上那份。');
  }
} else if (cmd === 'stats') {
  const r = parse();
  console.log(`表：${r.p}`);
  if (!r.exists) {
    console.log('状态：还没有这个文件（等于纯字符类模式，不按词拦）');
    console.log('要建模板跑：node scripts/blocklist.mjs init');
  } else {
    const size = fs.statSync(r.p).size;
    console.log(`大小：${size} B`);
    console.log(`字面条目：${r.literals}`);
    console.log(`正则条目：${r.regexes}`);
    if (r.badLines.length) {
      console.log(`⚠ 写坏的行：第 ${r.badLines.join('、')} 行（会被跳过，不影响其他条目）`);
    } else {
      console.log('格式：没有写坏的行');
    }
    if (r.literals + r.regexes === 0) {
      console.log('结论：表是空的 —— 现在什么词都不会拦');
    } else {
      console.log(`结论：${r.literals + r.regexes} 条规则生效中`);
    }
  }
} else if (cmd === 'check') {
  // 交互式：从标准输入读一句话，只报命中数。
  // ★ 故意不打印输入内容，也不打印命中的是哪个词。
  const { applyBlocklist } = await import('../lib/charfilter.js');
  const chunks = [];
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    const text = chunks.join('').replace(/\n$/, '');
    const r = applyBlocklist(text);
    if (r.replaced > 0) console.log(`会被拦：命中 ${r.replaced} 处`);
    else console.log('不会被拦');
  });
  process.stdin.resume();
} else {
  console.log('用法：node scripts/blocklist.mjs [path|init|stats|check]');
  process.exitCode = 1;
}
