// 把 fishpal 装回 web profile。
// ★ 只动两样：package.json 的 dependencies + bundles，以及 node_modules 下那个 junction。
// ★ 改之前先备份 package.json（带时间戳，覆盖式，不留过期备份的坑）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const H = path.join(os.homedir(), '.dsh', 'profiles', 'web');
const PKG = path.join(H, 'package.json');
const SRC = 'D:/deep seek/fishpal';
const LINK = path.join(H, 'node_modules', 'dsh-fishpal');
const NAME = 'dsh-fishpal';
const SPEC = 'link:D:/deep seek/fishpal';

const out = [];
const say = (s) => { out.push(s); console.log(s); };

// ── 0. 前置检查 ──
if (!fs.existsSync(PKG)) throw new Error('找不到 profile 的 package.json：' + PKG);
if (!fs.existsSync(SRC)) throw new Error('找不到 fishpal 源码：' + SRC);
const mainEntry = path.join(SRC, 'lib', 'index.js');
if (!fs.existsSync(mainEntry)) throw new Error('找不到入口 ' + mainEntry);

// ── 1. 备份 ──
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const bak = `${PKG}.bak-${stamp}`;
fs.copyFileSync(PKG, bak);
say('备份：' + bak);

const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'));
let changed = 0;

// ── 2. dependencies ──
pkg.dependencies = pkg.dependencies || {};
if (pkg.dependencies[NAME] !== SPEC) {
  pkg.dependencies[NAME] = SPEC;
  changed++;
  say('dependencies 写入：' + NAME + ' = ' + SPEC);
} else {
  say('dependencies 已经有 ' + NAME + '，不动');
}

// ── 3. bundles ──
pkg.dsh = pkg.dsh || {};
pkg.dsh.profile = pkg.dsh.profile || {};
pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || [];
if (!pkg.dsh.profile.bundles.includes(NAME)) {
  // 放在 dsh-loop 后面，跟原来差不多的位置
  pkg.dsh.profile.bundles.push(NAME);
  changed++;
  say('bundles 追加：' + NAME + '（现在 ' + pkg.dsh.profile.bundles.length + ' 个）');
} else {
  say('bundles 已经有 ' + NAME + '，不动');
}

// ── 4. junction ──
fs.mkdirSync(path.join(H, 'node_modules'), { recursive: true });
if (fs.existsSync(LINK) || fs.lstatSync(LINK, { throwIfNoEntry: false })) {
  say('node_modules/' + NAME + ' 已存在，先删掉重建');
  fs.rmSync(LINK, { recursive: true, force: true });
}
fs.symlinkSync(SRC, LINK, 'junction');
say('junction 建好：' + LINK + ' → ' + SRC);

// ── 5. 写回 ──
if (changed) {
  fs.writeFileSync(PKG, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  say('package.json 已写回（改了 ' + changed + ' 处）');
} else {
  say('package.json 不需要改');
}

// ── 6. 立刻自证：不靠「我刚才写了」──
const recheck = JSON.parse(fs.readFileSync(PKG, 'utf8'));
const linkStat = fs.lstatSync(LINK);
const entryViaLink = path.join(LINK, 'lib', 'index.js');
say('');
say('=== 磁盘上的实际状态 ===');
say('dependencies 里有：' + Boolean(recheck.dependencies?.[NAME]));
say('bundles 里有：' + Boolean(recheck.dsh?.profile?.bundles?.includes(NAME)));
say('junction 是符号链接：' + linkStat.isSymbolicLink());
say('从 junction 摸得到入口：' + fs.existsSync(entryViaLink));
say('从 junction 读到的 package 名：' +
  (fs.existsSync(path.join(LINK, 'package.json'))
    ? JSON.parse(fs.readFileSync(path.join(LINK, 'package.json'), 'utf8')).name
    : '（读不到）'));
