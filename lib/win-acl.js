/**
 * Windows 目录 ACL 收紧（外部评审 #12，**第二版，第一版有 P0**）。
 *
 * ★ 问题：`fs.writeFileSync(f, s, { mode: 0o600 })` 在 Windows 上是**空操作**。
 *   Node 的 mode 只映射到「只读」位，不设 ACL；文件继承父目录的默认 ACL，
 *   而 `%USERPROFILE%` 下新建目录的默认 ACL 是「Users 可读」。
 *
 * ★★ 第一版干了什么蠢事（2026-12-09 夜，外部评审复现）：
 *   对**已有内容**的目录直接跑
 *     icacls <dir> /inheritance:r /grant:r <user>:F /grant:r SYSTEM:F
 *   `/inheritance:r` 是「删掉全部继承 ACE」**且不复制成显式**。
 *   子文件原来的 ACE 全是继承来的，删完之后它们一个 ACE 都不剩 ——
 *   **空 DACL 表示谁也不许访问，连文件所有者都不行。**
 *   实测：三个文件全部 EPERM，`loadConfig()` 返回 null，备份也失败。
 *   装上去等于把老用户的数据锁死。
 *
 * ★★★ 现在的规则（唯一重要的一条）：
 *   **只对空目录做收紧。** 目录里只要有任何一项，就什么都不做。
 *   · 全新安装：目录刚建、是空的 → 收紧 → 之后创建的文件继承 user+SYSTEM ✓
 *   · 已装过（有数据）：完全不碰 → 维持原状（Users 还能读，但不丢数据）
 *   这是刻意的取舍：**「别人能读」是低危，「自己读不了」是灾难。**
 *   要收紧老目录，得先设计一个「给子项重新挂继承」的迁移方案，而不是在这里顺手删。
 *
 * ★ 失败一律只记一行日志、不抛 —— 权限收紧失败不该让插件起不来。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

/** 已经成功收紧过的目录（同一次进程里不重复跑 icacls）。 */
const done = new Set();

/** 只给一次机会、最多 5 秒 —— 漫游配置/网络盘/杀软拦进程时别把启动拖死。 */
const TIMEOUT_MS = 5000;

/**
 * @param {string} dir 要收紧的目录（**只在它是空目录时才动**）
 * @param {(msg: string) => void} [log]
 * @returns {{ ok: boolean, reason?: string, user?: string }}
 */
export function hardenDirAcl(dir, log) {
  if (process.platform !== 'win32') return { ok: false, reason: 'not-windows' };
  if (!dir) return { ok: false, reason: 'no-dir' };
  const key = String(dir).toLowerCase();
  if (done.has(key)) return { ok: true, reason: 'cached' };

  // ★★ 最关键的一道闸：目录里只要有任何东西，就完全不碰。
  //    这一行是 P0 的修复本身 —— 不是把命令换掉，是**根本不进那个分支**。
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (e) {
    return { ok: false, reason: 'unreadable:' + (e?.code || e?.message) };
  }
  if (entries.length > 0) return { ok: true, reason: 'non-empty-skip' };

  let user = '';
  try {
    user = os.userInfo().username;
  } catch {
    user = process.env.USERNAME || '';
  }
  if (!user) return { ok: false, reason: 'no-user' };

  // (OI)(CI) 让它向下继承：之后在这个目录里新建的文件/子目录自动带上这两条 ACE。
  const args = [
    dir,
    '/inheritance:r',
    '/grant:r',
    user + ':(OI)(CI)F',
    '/grant:r',
    'SYSTEM:(OI)(CI)F',
    '/Q',
  ];
  try {
    execFileSync('icacls', args, { stdio: 'ignore', timeout: TIMEOUT_MS, windowsHide: true });
    done.add(key);
    return { ok: true, user };
  } catch (e) {
    try {
      if (typeof log === 'function') log(`[fishpal] 收紧目录权限失败（${dir}）：${e?.message ?? e}`);
    } catch {
      /* 记日志本身也不该抛 */
    }
    return { ok: false, reason: String(e?.message ?? e) };
  }
}
