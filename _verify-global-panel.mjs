// 回归：没选好友 = 全局面板（2026-11-30 晚用户：「有好友之后就只看得到那个好友的界面，
// 能不能不点好友看全局？」原行为：selectedFp 默认落 sorted[0]，永远没有「没选」这个状态。）
import fs from 'node:fs';
import assert from 'node:assert/strict';

const SRC = fs.readFileSync(new URL('./lib/ui.js', import.meta.url), 'utf8');
// ★ 注释里会原样引用旧代码（我写注释习惯写「原来这里是 …」），
//   所以**每一段**静态断言前都要先剥注释，不只是整文件。
//   2026-11-30 同一个坑踩了第三次 —— 所以做成函数，切出来的块也过一遍。
const strip = (s) =>
  s
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');
const CODE = strip(SRC);
let pass = 0;
const ok = (name, cond) => {
  assert.ok(cond, name);
  pass++;
  console.log('  ✓ ' + name);
};

// 1. 不再默认选第一个好友
ok('selectedFp 不再回落到 sorted[0]', !/:\s*sorted\[0\]\?\.fp/.test(CODE));
ok('selectedFp 选不到人时为 null', /: null;\s*$/m.test(SRC.split('\n').find((l) => l.includes('const selectedFp')) || ''));

// 2. 没选人时右栏是全局，而不是一句「先点左边一个好友」
const drawerStart = SRC.indexOf('const drawerRows = (() => {');
const drawerEnd = SRC.indexOf('// ── 左栏', drawerStart);
assert.ok(drawerStart > 0 && drawerEnd > drawerStart, '找不到 drawerRows 块');
const drawer = strip(SRC.slice(drawerStart, drawerEnd));
ok('没选人时走全局分支（不再提示先点好友）', !/先点左边一个好友/.test(drawer));
ok('全局分支有「全局 · 所有好友共用」', /全局 · 所有好友共用/.test(drawer));
ok('全局分支就地算拉黑/软删（不引用 TDZ 变量）', /sorted\.filter\(\(f\) => f\.blocked\)/.test(drawer));

// 3. 左栏有回到全局的入口
// ★ 2026-12-01：地址从 "?" 改成 "?global=1" —— 那个 global=1 是给前端看的信号，
//   光跳过来不够，还得让 fpRestoreSelection 知道「这次是用户主动退出的」，
//   否则它会读 localStorage 里记的上次好友、立刻把人弹回去（用户看到的「闪一下」）。
ok('左栏有「全局」这一行', /href="\?global=1" data-global="1"/.test(SRC));
ok('全局行在选中好友时不带 active', /'<a class="peer global' \+ \(selectedFp \? '' : ' active'\)/.test(SRC));

// 4. 逻辑等价表：sel 指不到人 / 为空 → cur 为 null
const pick = (sorted, sel) =>
  sel && sorted.some((f) => f.fp === sel) ? sorted.find((f) => f.fp === sel) : null;
const friends = [{ fp: 'A' }, { fp: 'B' }];
ok('点好友 A → 显示 A 的设置', pick(friends, 'A')?.fp === 'A');
ok('sel 为空 → 全局（cur 为 null）', pick(friends, '') === null);
ok('sel 指向已删好友 → 回全局', pick(friends, 'GONE') === null);
ok('一个好友都没有 → 全局', pick([], '') === null);

console.log(`\n结果：${pass} 通过，0 失败`);
