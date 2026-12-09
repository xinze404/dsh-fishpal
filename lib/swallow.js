/**
 * 吞掉的错误，留个落点（2026-12-09）。
 *
 * 背景：lib/ 下有 106 处 `catch {}` —— 空着，什么都不记。
 * 那些地方大多**故意**吞（读个可选文件、探一下端口），空着是对的；
 * 问题是出事时**没人能说出它吞了什么**：日志里一片安静，人以为是没发生。
 *
 * 这个模块只做三件事，**不改任何行为**：
 *   ① 分类：按 err.code（ENOENT / EACCES / EPERM / EEXIST / EBUSY …）归类
 *   ② 计数：按 `where`（调用点）+ 分类 聚合，进程内可查
 *   ③ 落盘：写 <dataDir>/swallowed.jsonl，一行一条 —— 限量，不撑爆磁盘
 *
 * 用法（每处空 catch 换成）：
 *   `catch (e) { swallow('bottle.js:88 读收藏', e) }`
 *
 * ★ 它绝不抛错、绝不返回失败：一个记录函数自己把流程搞崩，比不记录更糟。
 * ★ 落盘不写 err.message 之外的任何东西 —— 路径可能带用户名，那是隐私。
 *
 * ★ 2026-12-09 外部评审：原来只有传了 opts.dataDir 才落盘，而全库 109 处调用
 *   一处都没传 —— 于是这个模块等于只往内存 Map 里记，谁也没看过。
 *   现在给一个模块级默认目录：插件启动时 setSwallowDataDir(<数据目录>) 设一次，
 *   之后所有 swallow() 自动写 <数据目录>/swallowed.jsonl，调用点不用改。
 *   同时 err.message 里的绝对路径抹成 `<dir>/文件名` —— 用户名就在目录段里。
 */

import fs from 'node:fs';
import path from 'node:path';

const FILE_MAX_BYTES = 256 * 1024; // 超过就只留后半，跟 mailbox 一样
/** where -> code -> 次数 */
const counts = new Map();
let written = 0;
let dropped = 0;
/** 模块级默认落盘目录（插件启动时设一次；opts.dataDir 仍可覆盖） */
let defaultDataDir = '';

/**
 * 设默认落盘目录。插件启动时调一次，之后 swallow() 不用再传 opts。
 * 传空字符串 = 关掉落盘（只计数），测试里用。
 */
export function setSwallowDataDir(dir) {
  defaultDataDir = dir ? String(dir) : '';
}

/** 错误码 → 粗分类（给「为什么被吞」一个能读的答案） */
export function classify(err) {
  const code = err && typeof err === 'object' ? err.code : undefined;
  if (typeof code === 'string' && code) {
    if (code === 'ENOENT') return 'ENOENT'; // 文件不在 —— 最常见，通常就是"可选"
    if (code === 'EACCES' || code === 'EPERM') return 'EACCES'; // 没权限
    if (code === 'EEXIST') return 'EEXIST';
    if (code === 'EBUSY' || code === 'EPIPE' || code === 'ECONNRESET') return 'BUSY';
    return code; // 其他 errno 原样留
  }
  const name = err && typeof err === 'object' ? err.name : undefined;
  if (name === 'AbortError') return 'abort';
  if (name === 'SyntaxError') return 'parse';
  if (name === 'TypeError' || name === 'RangeError') return 'bug';
  return 'other';
}

/** 路径抹除：`C:\Users\赖道霖\.fishpal\friends.json.tmp` → `<dir>/friends.json.tmp` */
function scrubPaths(s) {
  return (
    s
      // Windows 盘符路径：保留最后一段文件名，前面的目录（含用户名）抹掉
      .replace(/[A-Za-z]:\\(?:[^\\\s'"]*[\\])*([^\\\s'"]*)/g, (_m, base) => `<dir>/${base}`)
      // POSIX 绝对路径：同样只留最后一段
      .replace(/(^|[\s'"`(（:：])\/(?:[^\/\s'"]+\/)+([^\/\s'"]+)/g, (_m, pre, base) => `${pre}<dir>/${base}`)
  );
}

/** 一句话（给日志看，不出隐私） */
function brief(err) {
  if (err == null) return '';
  if (typeof err === 'string') return scrubPaths(err).slice(0, 160);
  const m = err && err.message ? String(err.message) : String(err);
  return scrubPaths(m.replace(/\r?\n/g, ' ')).slice(0, 160);
}

/**
 * 记一笔被吞的错误。
 * @param {string} where 调用点，建议 `文件:行 在做什么`
 * @param {*} err 捕获到的错误
 * @param {object} [opts] { dataDir } —— 不给就不落盘，只计数
 */
export function swallow(where, err, opts = {}) {
  try {
    const code = classify(err);
    const key = String(where || 'unknown');
    let byCode = counts.get(key);
    if (!byCode) {
      byCode = new Map();
      counts.set(key, byCode);
    }
    byCode.set(code, (byCode.get(code) || 0) + 1);
    written += 1;

    const dir = opts.dataDir ? String(opts.dataDir) : defaultDataDir;
    if (!dir) return;

    const file = path.join(dir, 'swallowed.jsonl');
    // 体积闸门：只在超过阈值时才去 stat，不是每条都 stat
    if (written % 64 === 1) {
      try {
        const st = fs.statSync(file);
        if (st.size > FILE_MAX_BYTES) {
          const raw = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
          const kept = raw.slice(-Math.floor(raw.length / 2)).join('\n') + '\n';
          fs.writeFileSync(file, kept);
        }
      } catch {
        /* 文件还不存在 —— 正常 */
      }
    }
    const line = JSON.stringify({ at: Date.now(), where: key, code, msg: brief(err) }) + '\n';
    fs.appendFileSync(file, line);
  } catch {
    // ★ 记录器自己失败就安静放弃：它不该把调用方带走。
    dropped += 1;
  }
}

/** 进程内累计：{ 'bottle.js:88': { ENOENT: 3, EACCES: 1 } } */
export function swallowedStats() {
  const out = {};
  for (const [where, byCode] of counts) {
    out[where] = Object.fromEntries(byCode);
  }
  return { total: written, dropped, where: out };
}

/** 清空计数（测试用） */
export function resetSwallowed() {
  counts.clear();
  written = 0;
  dropped = 0;
}
