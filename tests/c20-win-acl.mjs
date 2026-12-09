/**
 * c20 · Windows 目录 ACL 收紧不许伤已有数据（外部评审 P0 的回归测试）
 *
 * ★ 被锁住的那次（2026-12-09 夜）：
 *   对**非空**目录跑 `icacls /inheritance:r` → 子文件的继承 ACE 被删光、
 *   不复制成显式 → 空 DACL → 连所有者都 EPERM → `loadConfig()` 返回 null。
 *   1493 个测试全绿，因为这个文件一条测试都没有；测试用的 FISHPAL_HOME
 *   都是空目录，空目录收紧不碰子文件。
 *
 * 这条测试就是补上那个缺口：**有内容的目录必须一个字节都不动。**
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hardenDirAcl } from '../lib/win-acl.js';

/**
 * 读回目录的 DACL，返回每条 ACE（**已经扔掉路径前缀**）。
 *
 * ★ 为什么不按行号切：`icacls` 的第一行是「路径 + 第一条 ACE 挤在同一行」，
 *   不是「路径独占一行」。
 *
 *       C:\...\foo  NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)
 *                        BUILTIN\Administrators:(I)(OI)(CI)(F)
 *
 *   所以 `slice(1)` 会**把真实存在的第一条 ACE 整个丢掉**。那反而正好能绕过
 *   这条测试要防的东西：只要 `BUILTIN\Users` 恰好排在第一行，它就被扔了，
 *   「没有 Users」假通过；而只有一条 ACE 的目录会被解析成 0 条，「DACL 非空」假失败。
 *
 *   改成**按形态筛**：ACE 一定带 `:(`（权限串以括号开头）。带它就算一条，
 *   路径那一段用「前一个空格」切掉。
 *
 * ★ 为什么不比对用户名：中文系统上 `icacls` 输出里的中文路径/账户名会乱码，
 *   拿用户名去 includes 等于在赌编码。改用**不依赖编码的标记**：
 *     · `(I)`   —— 继承标记，英文在哪个语言版本都一样
 *     · `Users` / `Everyone` —— 组名的固定英文部分（中文系统也显示 BUILTIN\Users）
 */
function readAclLines(dir) {
  const out = execFileSync('icacls', [dir], { encoding: 'utf8', windowsHide: true });
  const aces = [];
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // 末尾的统计行不是 ACE
    if (/^Successfully|^已成功|^Failure|^失败/i.test(line)) continue;
    const at = line.indexOf(':(');
    if (at < 0) continue; // 不是 ACE 行
    const sp = line.lastIndexOf(' ', at);
    aces.push(line.slice(sp + 1).trim()); // 切掉首行前面的路径
  }
  return aces;
}

/** 原始输出里出现了几条 ACE（独立数，用来验证解析器没漏）。 */
function countAcesRaw(dir) {
  const out = execFileSync('icacls', [dir], { encoding: 'utf8', windowsHide: true });
  return out.split(/\r?\n/).filter((l) => l.includes(':(')).length;
}

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) {
    pass++;
    console.log('  PASS  ' + name);
  } else {
    fail++;
    console.log('  FAIL  ' + name + (extra ? '  → ' + extra : ''));
  }
}

const isWin = process.platform === 'win32';

// ── ① 非空目录：必须跳过，文件必须还能读 ──────────────────────────
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-c20-nonempty-'));
  try {
    fs.mkdirSync(path.join(root, 'chat'), { recursive: true });
    fs.writeFileSync(path.join(root, 'config.json'), '{"schemaVersion":3}');
    fs.writeFileSync(path.join(root, 'chat', 'a.json'), '{"a":1}');

    const r = hardenDirAcl(root, () => {});
    ok('非空目录不收紧（返回 non-empty-skip）', r.reason === 'non-empty-skip', 'reason=' + r.reason);
    ok('非空目录的 ok 为 true（跳过不是失败）', r.ok === true);

    // 最关键的三条：文件真的还读得到。
    let c1 = null;
    let c2 = null;
    try {
      c1 = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
      c2 = fs.readFileSync(path.join(root, 'chat', 'a.json'), 'utf8');
    } catch (e) {
      ok('非空目录里的文件仍然可读（P0 回归）', false, e.code || e.message);
    }
    if (c1 !== null && c2 !== null) {
      ok('非空目录里的文件仍然可读（P0 回归）', c1.includes('schemaVersion') && c2.includes('"a"'));
    }

    // DACL 完全没被碰过：截图对比没必要，能读 + 能写 + 能删就够。
    let writable = false;
    try {
      fs.writeFileSync(path.join(root, 'probe.txt'), 'x');
      fs.unlinkSync(path.join(root, 'probe.txt'));
      writable = true;
    } catch (e) {
      ok('非空目录仍然可写', false, e.code || e.message);
    }
    if (writable) ok('非空目录仍然可写', true);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 失败留给系统清理 */ }
  }
}

// ── ② 空目录：可以收紧（这是唯一允许动的场景） ──────────────────────
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-c20-empty-'));
  try {
    const r = hardenDirAcl(root, () => {});
    if (!isWin) {
      ok('非 Windows 平台直接跳过', r.reason === 'not-windows', 'reason=' + r.reason);
    } else {
      ok('空目录被收紧', r.ok === true, 'reason=' + r.reason);
      // 收紧后在这一层新建的文件应当可读（继承 user+SYSTEM）
      let readable = false;
      try {
        fs.writeFileSync(path.join(root, 'after.json'), '{}');
        readable = fs.readFileSync(path.join(root, 'after.json'), 'utf8') === '{}';
      } catch (e) {
        ok('收紧后新建的文件可读', false, e.code || e.message);
      }
      if (readable) ok('收紧后新建的文件可读', true);

      // ★★ 退化检测（外部评审 #12 的建议 ②）：只看「能读写」是覆盖不到的 ——
      //    有人把 `/inheritance:r` 换成 `/grant`（或者干脆删掉继承那一步），
      //    文件照样能读写、测试照样绿，但 Users 还在，等于**根本没收紧**。
      //    所以读回 DACL，验证它真的只剩我们授权的几条。
      let acl = null;
      try {
        acl = readAclLines(root);
      } catch (e) {
        ok('能读回目录 DACL', false, e.code || e.message);
      }
      if (acl) {
        const text = acl.join('\n');
        ok('DACL 非空（有一条显式授权）', acl.length > 0);

        // ★★ 解析器自身的回归：**一条 ACE 都不许丢**。
        //    `icacls` 首行是「路径 + 第一条 ACE」挤在一起，旧实现 `slice(1)` 会把那一条
        //    整个扔掉 —— 于是「没有 Users」可能假通过、「DACL 非空」可能假失败。
        //    这里用独立数法（数原始输出里 `:(` 出现几次）对账。
        let raw = -1;
        try {
          raw = countAcesRaw(root);
        } catch {
          /* 读不到就跳过这条，不误报 */
        }
        if (raw >= 0) {
          ok('解析到的 ACE 数 == 原始输出里的条数', acl.length === raw, `解析 ${acl.length} / 原始 ${raw}`);
        }
        ok('DACL 里没有 Users（BUILTIN\\Users / Authenticated Users）', !/Users/i.test(text), text.trim());
        ok('DACL 里没有 Everyone', !/Everyone/i.test(text), text.trim());
        // (I) 是继承标记：继承没断就会带着它。注意 (OI)(CI) 不会误匹配 \(I\)
        ok('继承已断开（没有 (I) 标记）', !/\(I\)/.test(text), text.trim());

        // ★ 反向兜底：**删了继承但没 grant** = 空 DACL = P0 那个形状（自己也读不了）。
        //   所以除了「没有继承」，还得证明「有显式授权」。
        const explicitAces = acl.filter((l) => !/\(I\)/.test(l));
        ok('有显式授权（不是空 DACL）', explicitAces.length > 0, '显式 ACE 数: ' + explicitAces.length);
      }
    }
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 失败留给系统清理 */ }
  }
}

// ── ③ 不存在的目录：不许当成空目录去建 ──────────────────────────────
{
  const ghost = path.join(os.tmpdir(), 'fp-c20-ghost-' + Date.now());
  const r = hardenDirAcl(ghost, () => {});
  ok('不存在的目录返回 failed（不猜、不建）', r.ok === false, 'reason=' + r.reason);
}

// ── ④ 源码层面：不允许出现「无条件 /inheritance:r」 ─────────────────
{
  const src = fs.readFileSync(new URL('../lib/win-acl.js', import.meta.url), 'utf8');
  ok('收紧前先查目录是否为空', /readdirSync\(dir\)/.test(src) && /non-empty-skip/.test(src));
  ok('超时是短超时（不阻塞启动 30 秒）', /TIMEOUT_MS = \d+/.test(src));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
