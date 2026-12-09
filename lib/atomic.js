import { swallow } from './swallow.js';
/**
 * 原子写 + 备份（规格 12.2）
 *
 * 规格原文：「所有持久化配置/好友文件统一：先写 .tmp 临时文件，校验 JSON 合法后
 * 原子 os.replace() 替换；**每次保存前生成 .bak 备份**。启动时校验文件完整性；
 * 损坏时先尝试 .bak 副本，失败则提示可重置为默认配置，不直接崩溃。」
 *
 * 之前只做了 .tmp + rename，**没有 .bak** —— 写坏了就只剩"推倒重来"。
 * 这个文件把两件事收在一起，三个存盘点（state / config / mailbox）共用。
 *
 * 几个约束：
 *   ① 备份失败不能拖垮保存 —— 备份是加分项，主写入才是必须成的。
 *   ② 先写 tmp、再 rename：崩溃时最多丢这一次，不会留下半截文件。
 *   ③ 权限 0o600：这些文件里有 seq、非ce、好友指纹，不给别人读。
 */
import fs from 'node:fs';

/** 把已有文件复制成 .bak（不存在就跳过，复制失败只警告不抛）。 */
function backupOnce(file) {
  try {
    if (!fs.existsSync(file)) return false;
    fs.copyFileSync(file, file + '.bak');
    return true;
  } catch (e) {
    try {
      console.warn(`[fishpal] 备份 ${file} 失败（不影响保存）：${e?.message || e}`);
    } catch (e) { swallow('atomic.js:27', e); /* 日志都写不出去就算了 */ }
    return false;
  }
}

/**
 * 同步睡一会。
 * ★ 为什么不用 setTimeout：atomicWrite 是**同步**接口，调用方（saveConfig 之类）
 *   全在同步路径里。改成 async 会一路传染到十几个调用点，那是大改。
 *   Atomics.wait 是 Node 里唯一干净的同步阻塞（主线程可用）。
 */
function sleepSync(ms) {
  if (!(ms > 0)) return;
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch (e) { swallow('atomic.js:45', e); /* 极端环境没有 SharedArrayBuffer 就退化成忙等一小会 */
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* 短退避，能接受 */ }
  }
}

/** Windows 上「文件被占用」的错误码 —— 只有这几种值得重试。 */
const RETRYABLE = new Set(['EBUSY', 'EPERM', 'EACCES']);

/**
 * 跑一个 fs 操作，遇到「被占用」就退避重试。
 * ★ 为什么需要它：Windows 上杀毒软件扫描、编辑器开着文件、另一个进程正在读，
 *   都会让 writeFileSync / renameSync 抛 EBUSY·EPERM。这不是我们的 bug，
 *   是 Windows 的文件锁语义 —— 等一下就好，不该让保存直接失败。
 *   实测：杀软实时扫描时 rename 偶发 EPERM，重试一次就过。
 */
function withRetry(what, fn, attempts = 3) {
  const delays = [30, 60, 120];
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return fn();
    } catch (e) {
      lastErr = e;
      const code = e?.code;
      if (!RETRYABLE.has(code) || i === attempts - 1) throw e;
      try {
        console.warn(`[fishpal] ${what} 被占用（${code}），${delays[i]}ms 后重试`);
      } catch (e) { swallow('atomic.js:76', e); /* 同上 */ }
      sleepSync(delays[i]);
    }
  }
  throw lastErr;
}

/**
 * 原子写一个文件：先 .bak，再 .tmp，再 rename。
 *
 * ★ 2026-12-09（外部评审 #4）：上面规格引文写着「校验 JSON 合法后原子替换」，
 *   但实现里拿到 text 直接写 —— 写坏了当场不报，下次读静默回退 .bak，
 *   表现成人看到的「改了的设置自己又变回去了」。
 *   现在对 `.json` 目标先 JSON.parse 一遍：非法就**不写**，直接抛。
 *   抛在 .bak 之前、.tmp 之前，所以磁盘上什么都不动 —— 宁可这次不保存，
 *   也不要把上一份好的换成坏的。
 *
 * @param {string} file 目标路径
 * @param {string} text 已序列化好的内容
 * @param {{validateJson?:boolean}} [opts] 默认按扩展名（.json 校验），可显式覆盖
 */
export function atomicWrite(file, text, opts = {}) {
  const wantJson = opts.validateJson !== undefined ? Boolean(opts.validateJson) : /\.json$/i.test(file);
  if (wantJson) {
    try {
      JSON.parse(String(text));
    } catch (e) {
      throw new Error(`atomicWrite 拒绝写入非法 JSON：${file}（${e?.message || e}）`);
    }
  }
  backupOnce(file);
  const tmp = file + '.tmp';
  // 先清掉可能残留的 tmp（上次崩在中途留下的），再写
  try {
    fs.unlinkSync(tmp);
  } catch (e) { swallow('atomic.js:96', e); /* 不存在是常态 */ }
  withRetry('写临时文件', () => fs.writeFileSync(tmp, text, { mode: 0o600 }));
  withRetry('替换目标文件', () => fs.renameSync(tmp, file));
}

/**
 * ★ 2026-12-09（外部评审 #1）：给「自己写 tmp 再 rename」的那些存盘点用的替换函数。
 *
 * 全项目 20+ 处是裸 `fs.renameSync(tmp, file)`，没有 EBUSY/EPERM 重试 ——
 * Windows 上杀软/索引器占着文件时，那一下就抛错，而多数调用点的 catch 是空的，
 * 于是一次「文件被占用」= 静默丢掉一次写入，下次读出来是旧数据。
 * 这正是全量测试偶发红（v07 好友隐私清单那条）的根因。
 *
 * 不改各文件的 tmp 写法（那是它们自己的事），只把最后一步换成带重试的。
 */
export function safeRename(from, to) {
  return withRetry('替换目标文件', () => fs.renameSync(from, to));
}

/**
 * 读一个 JSON 文件，坏了就回退 .bak。
 * @returns {{ data: any, source: 'main'|'bak'|'none', error?: string }}
 */
export function readJsonWithFallback(file) {
  const tryOne = (p) => {
    try {
      const raw = fs.readFileSync(p, 'utf8');
      return { ok: true, data: JSON.parse(raw) };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  };

  const main = tryOne(file);
  if (main.ok) return { data: main.data, source: 'main' };

  const bak = tryOne(file + '.bak');
  if (bak.ok) {
    try {
      console.warn(`[fishpal] ${file} 损坏，已回退到 .bak（原因：${main.error}）`);
    } catch (e) { swallow('atomic.js:138', e); /* 同上 */ }
    return { data: bak.data, source: 'bak', error: main.error };
  }

  return { data: null, source: 'none', error: main.error };
}
