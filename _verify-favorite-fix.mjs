// 回归：存念（/api/favorite）不能引用不存在的 quarantine 变量。
// 2026-11-30 真 bug：onFavorite 里写 `resolveBottleBody(quarantine, id)`，
// 而 quarantine 只在视图组装函数里存在 —— 按「存念」就抛 ReferenceError。
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { resolveBottleBody } from './lib/bottle.js';

const SRC = fs.readFileSync(new URL('./lib/index.js', import.meta.url), 'utf8');
let pass = 0;
const ok = (name, cond) => {
  assert.ok(cond, name);
  pass++;
  console.log('  ✓ ' + name);
};

console.log('静态：onFavorite 里不引用裸 quarantine');
// 抽 onFavorite 那一段
const s = SRC.indexOf('onFavorite: (');
const e = SRC.indexOf('onDailyReply:', s);
assert.ok(s > 0 && e > s, '找不到 onFavorite / onDailyReply');
const block = SRC.slice(s, e);
// 注释里会提到旧写法（那是解释为什么修），剥掉注释只看真代码
const codeOnly = block
  .split('\n')
  .filter((l) => !/^\s*\/\//.test(l))
  .join('\n');
ok('代码里没有 resolveBottleBody(quarantine', !/resolveBottleBody\(\s*quarantine\b/.test(codeOnly));
ok('改成现取 guard.listQuarantine', /resolveBottleBody\(\s*guard\.listQuarantine\(/.test(codeOnly));

console.log('行为：resolveBottleBody 对不存在的 id 只返回失败，不抛');
{
  let threw = null;
  let r = null;
  try {
    r = resolveBottleBody([], 'bottle_no_such_id');
  } catch (e2) {
    threw = e2;
  }
  ok('空队列不抛', threw === null);
  ok('返回 ok:false', r && r.ok === false);
  ok('带了说明', Boolean(r && (r.error || r.text)));
}

console.log(`\n结果：${pass} 通过，0 失败`);
