/**
 * 版本闸门验收（2026-11-28 加）。
 *
 * ★ 为什么要单开一个：朋友在自己机器上抓到过一个真会咬人的 bug ——
 *   硬编码清单 `['0.2.1','0.2.2','0.2.1-rc.2']` 没跟上宿主 0.2.1-rc.5，
 *   apply 直接抛错，22 个工具全不出现。而它自己的 engines.dsh 明明容得下 rc.5。
 *
 * ★ 这里守两条底线，比"某个具体版本通过"更重要：
 *   ① **永远不抛错**。加载时一刀切 = 插件全废，用户手里没有可操作的办法。
 *   ② 判断走 package.json 的 engines.dsh，不再有第二份清单。
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// 先隔离数据目录再 import —— 老规矩，防污染。
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-ver-'));
process.env.FISHPAL_HOME = HOME;
process.env.FISHPAL_PORT = '0';

const here = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;

function ok(label, cond, extra) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${label}${extra ? '  → ' + extra : ''}`);
  }
}

let mod;
try {
  mod = await import('./lib/index.js');
} catch (e) {
  console.log(`✗ 连 lib/index.js 都 import 不了：${e && e.message}`);
  console.log('');
  console.log('结果：0 通过，1 失败');
  fs.rmSync(HOME, { recursive: true, force: true });
  process.exit(1);
}

const { checkHostVersion } = mod;

console.log('— 这个包自己声明的范围 —');
const pkg = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'));
const range = pkg.engines && pkg.engines.dsh;
ok('engines.dsh 存在', typeof range === 'string' && range.length > 0, String(range));
console.log(`    engines.dsh = ${range}`);

console.log('');
console.log('— 曾经炸过的那个版本 —');
{
  const r = checkHostVersion({ version: '0.2.1-rc.5' });
  ok('0.2.1-rc.5 通过', r.ok === true, JSON.stringify(r));
  ok('0.2.1-rc.5 判为 in-range（不是靠放行）', !r.outOfRange && !r.bypassed && !r.unverified, JSON.stringify(r));
}

console.log('');
console.log('— 范围内该放行的 —');
for (const v of ['0.2.1-rc.2', '0.2.1-rc.9', '0.2.1', '0.2.2', '0.2.99']) {
  const r = checkHostVersion({ version: v });
  ok(`${v} 通过`, r.ok === true && !r.outOfRange, JSON.stringify(r));
}

console.log('');
console.log('— 范围外：不通过，但**不许抛错** —');
for (const v of ['0.1.9', '0.3.0', '0.3.1', '1.0.0', '0.2.1-rc.1']) {
  let threw = null;
  let r = null;
  try {
    r = checkHostVersion({ version: v });
  } catch (e) {
    threw = e;
  }
  ok(`${v} 没抛错`, threw === null, threw && threw.message);
  ok(`${v} 标成 outOfRange`, r && r.ok === true && r.outOfRange === true, JSON.stringify(r));
}

console.log('');
console.log('— 拿不到 / 解析不了 —');
{
  const r1 = checkHostVersion({});
  ok('没有 ctx.version → 放行且标 bypassed', r1.ok === true && r1.bypassed === 'no-host-version', JSON.stringify(r1));

  const r2 = checkHostVersion(null);
  ok('ctx 是 null 也不炸', r2.ok === true, JSON.stringify(r2));

  const r3 = checkHostVersion({ version: 'not-a-version' });
  ok('乱码版本 → 放行且标 unverified', r3.ok === true && r3.unverified === true, JSON.stringify(r3));

  const r4 = checkHostVersion({ version: 123 });
  ok('版本是数字也不炸', r4.ok === true, JSON.stringify(r4));
}

console.log('');
console.log('— 逃生舱 —');
{
  process.env.FISHPAL_SKIP_VERSION_CHECK = '1';
  const r = checkHostVersion({ version: '0.3.0' });
  ok('FISHPAL_SKIP_VERSION_CHECK=1 → 直接放行', r.ok === true && r.bypassed === 'env', JSON.stringify(r));
  delete process.env.FISHPAL_SKIP_VERSION_CHECK;
}

console.log('');
console.log('— 不再有第二份清单 / 不再抛错 —');
{
  ok('没导出 SUPPORTED_HOST_VERSIONS（旧硬编码清单已删）', mod.SUPPORTED_HOST_VERSIONS === undefined);

  const src = fs.readFileSync(path.join(here, 'lib/index.js'), 'utf8');

  // ★ 这条才是这次修的核心：不许因为版本号把整个插件拦死。
  //   旧代码抛的是「fishpal 只支持 DSH ...」，钉住这句文案就不存在了。
  ok('没有「fishpal 只支持 DSH ...」这种拒绝加载的报错', !src.includes('fishpal 只支持 DSH'));

  // 抓 checkHostVersion 的函数体，里面一个 throw 都不许有。
  const start = src.indexOf('export function checkHostVersion');
  let depth = 0;
  let body = '';
  if (start >= 0) {
    const open = src.indexOf('{', start);
    for (let i = open; i < src.length; i += 1) {
      const c = src[i];
      if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) {
          body = src.slice(open, i + 1);
          break;
        }
      }
    }
  }
  ok('抓到了 checkHostVersion 的函数体', body.length > 200, `${body.length} 字符`);
  ok('函数体里没有 throw', body.length > 0 && !/\bthrow\b/.test(body));
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);

fs.rmSync(HOME, { recursive: true, force: true });
process.exit(fail > 0 ? 1 : 0);
