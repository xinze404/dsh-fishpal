/**
 * 一键回滚：把 dsh-fishpal 从 profile 里摘掉。
 *
 * 用法（不接参数 = 只预演，不动文件）：
 *   node _rollback.mjs              # 看会改什么
 *   node _rollback.mjs --apply      # 真改
 *   node _rollback.mjs --apply --profile web   # profile 不是 web 时指定
 *
 * ★ 绝不使用 JSON.parse/JSON.stringify —— 那会把中文路径转成 \uXXXX，
 *   而 profile 里可能存着带中文/空格的插件路径，一转换就毁。
 *   这个坑 2026-11-27 踩过。所以这里只做**逐行文本过滤**，其余字节一个不动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APPLY = process.argv.includes('--apply');
// ★ profile 名可以传：--profile xxx 。不传就试 web，找不到再试 default。
const profArgIdx = process.argv.indexOf('--profile');
const profArg = profArgIdx > -1 ? process.argv[profArgIdx + 1] : null;
const PROFILES_ROOT = path.join(os.homedir(), '.dsh', 'profiles');
const PROFILE = profArg
  ? path.join(PROFILES_ROOT, profArg)
  : [path.join(PROFILES_ROOT, 'web'), path.join(PROFILES_ROOT, 'default')].find((p) =>
      fs.existsSync(path.join(p, 'package.json')),
    ) || path.join(PROFILES_ROOT, 'web');
const PKG = path.join(PROFILE, 'package.json');

if (!fs.existsSync(PKG)) {
  console.error('✗ 找不到 profile：' + PKG);
  process.exit(1);
}

const raw = fs.readFileSync(PKG, 'utf8');
const lines = raw.split(/\r?\n/);

// 找出所有提到 dsh-fishpal 的行（依赖声明 + 插件数组各一行）
const hits = [];
lines.forEach((l, i) => {
  if (/dsh-fishpal/.test(l)) hits.push({ no: i + 1, text: l });
});

if (!hits.length) {
  console.log('✓ 里面已经没有 dsh-fishpal 了，不用回滚');
  process.exit(0);
}

console.log('准备删掉这些行（其余内容一个字节不动）：\n');
for (const h of hits) console.log(`  L${h.no}: ${h.text.trim()}`);

// 逐行过滤 —— 整行删掉。依赖和插件数组两处都要删，
// 少了哪一处都会在启动时报"找不到插件"或"patch entry not found"。
const kept = lines.filter((l) => !/dsh-fishpal/.test(l));

// 保险：删完必须是能解析的 JSON（这里只校验，不重写）
let ok = true;
try {
  JSON.parse(kept.join('\n'));
} catch (e) {
  ok = false;
  console.error('\n✗ 删完不是合法 JSON：' + e.message);
  console.error('  不动文件。请手动处理。');
  process.exit(1);
}

if (!ok) process.exit(1);

if (!APPLY) {
  console.log(`\n（预演）会删 ${hits.length} 行，删除后 JSON 仍合法。`);
  console.log('真改就加参数：node _rollback.mjs --apply');
  console.log(`\n备份会写到：${PKG}.bak-before-rollback`);
  process.exit(0);
}

// 备份 → 写回（保留原换行风格）
const backup = `${PKG}.bak-before-rollback`;
fs.copyFileSync(PKG, backup);
fs.writeFileSync(PKG, kept.join(raw.includes('\r\n') ? '\r\n' : '\n'), 'utf8');

// 复核：写回去的中文路径还在不在
const after = fs.readFileSync(PKG, 'utf8');
// ★ 别的插件有没有被误删 —— 动态查，不写死某个插件名。
//   （原来这里写死 dsh-sentinel，是我自己机器才有的插件；
//    朋友装的时候根本没有它，会误报"不见了"。）
const otherDsh = [...new Set(
  (raw.match(/"(dsh-[a-z0-9-]+)"/g) || []).map((s) => s.slice(1, -1)),
)].filter((n) => n !== 'dsh-fishpal');
const lostOther = otherDsh.filter((n) => !after.includes(n));

console.log(`\n✓ 已删除 ${hits.length} 行`);
console.log('  备份：' + backup);
console.log('  复核 JSON：' + (() => { try { JSON.parse(after); return '合法'; } catch { return '✗ 坏了'; } })());
if (otherDsh.length) {
  console.log('  复核其他插件：' + (lostOther.length ? '✗ 少了 ' + lostOther.join(', ') : '✓ ' + otherDsh.length + ' 个都在'));
} else {
  console.log('  复核其他插件：（本来就没有别的 dsh- 插件）');
}

if (lostOther.length || after.includes('dsh-fishpal')) {
  console.error('\n⚠ 还有残留，请手动检查');
  process.exit(1);
}

console.log('\n接下来：重启 DSH。fishpal 不在了，就不该有任何 fishpal 相关的东西拦路。');
