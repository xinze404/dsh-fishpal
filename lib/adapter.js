import { swallow } from './swallow.js';
import { safeTimer } from './safe.js';
/**
 * 记忆适配层（规格 8.2 / 8.3 / 8.4）
 *
 * ★ 为什么要有这一层
 *   fishpal 不绑定任何一家记忆格式。不同鱼的记忆系统（存储、衰减、检索、去重）
 *   各不相同，插件只认两个动作：**remember（写一条）** 和 **recall（查回来）**。
 *   core 零记忆依赖 —— 没有适配器时，纯通信照常跑。
 *
 * ★ 规格原文的三条硬要求（8.4）
 *   ① 异常隔离沙箱：所有适配器调用包独立 try-catch（含超时）。抛错、超时、崩溃
 *      都**不拖垮** fishpal 主进程；自动标记记忆模块不可用，降级为纯信箱通信。
 *   ② 版本契约校验：适配器上报版本号，插件内置支持列表；不匹配就禁用记忆联动，
 *      给 E_ADAPTER_VERSION，**不静默报错**。
 *   ③ 适配器只经 remember/recall 访问记忆，不读宿主人格/记忆文件本体。
 *      ——这条是纪律，代码层面拦不住，只能写在这儿给接入的人看。
 *
 * ★ 三级降级（8.3）
 *   ① 已接适配器：对话进长期记忆
 *   ② 未接适配器：仅 mailbox 原始记录 + 统计摘要（统计在 stats.js）
 *   ③ 关闭 / 无适配器：纯通信，零额外开销
 *
 * ★ 超时为什么必须真做
 *   `await Promise.race([p, timeout])` 只让**我们**不等了，那个 promise 还在跑。
 *   适配器挂死时，这里每写一条消息都要堆一个挂死的 promise —— 所以超时之后
 *   立刻标记 broken，不再尝试；等主人手动 reset。
 */

/** 支持的适配器契约版本（精确列表，不认 range） */
export const SUPPORTED_ADAPTER_VERSIONS = [1];

/** 单次调用默认超时（毫秒） */
const DEFAULT_TIMEOUT_MS = 8000;

/** 模块状态：none 未接 / ready 可用 / broken 出错停用 / version-mismatch 版本不符 */
let status = 'none';
let adapter = null;
let adapterLabel = null;
let lastError = null;
let timeoutMs = DEFAULT_TIMEOUT_MS;

/** 统计：写了几条、查了几次、错了几次（只在本进程内存里，不落盘） */
const counters = { remember: 0, recall: 0, failed: 0, timedOut: 0 };

function log(msg) {
  try {
    console.warn('[fishpal] ' + msg);
  } catch (e) { swallow('adapter.js:47', e); /* 日志都写不出去就算了 */ }
}

/** 把一个 promise 包上超时；超时不算"结果"，算失败。 */
function withTimeout(promise, ms, what) {
  return new Promise((resolve, reject) => {
    let done = false;
    // ★ 2026-12-09（外部评审 #7）：换 safeTimer，异常有落点；取消也走它返回的函数
    const stopTimer = safeTimer(() => {
      if (done) return;
      done = true;
      counters.timedOut += 1;
      reject(new Error(`E_ADAPTER_TIMEOUT: ${what} 超过 ${ms}ms`));
    }, ms, { name: 'adapter.timeout' });

    Promise.resolve(promise).then(
      (v) => {
        if (done) return;
        done = true;
        stopTimer();
        resolve(v);
      },
      (e) => {
        if (done) return;
        done = true;
        stopTimer();
        reject(e);
      },
    );
  });
}

/** 出错即停用，只记第一次原因（后续同类错误不刷屏）。 */
/**
 * 连续失败多少次才真停用。
 *
 * ★ 2026-12-04：以前**一次**失败就 `status = 'broken'`，永久停掉记忆同步。
 *   实测踩过：12-04 12:18 收到一条 A2A，`remember` 超过 2000ms 超时 →
 *   适配器直接 broken → 那条消息的记忆只写了一半，之后所有记忆都不同步了。
 *
 *   而超时的真相更微妙（本文件 :23 的注释自己写着）：`Promise.race` 只让
 *   **我们**不等了，那个 promise 还在跑 —— 也就是说超时那一刻记忆**很可能已经写成功了**，
 *   只是我们没等到回执。把这种情况判成「适配器坏了，永久停用」，代价远大于收益。
 *
 *   现在：单次超时只记一笔，连续 3 次才停用；中间成功一次就清零。
 */
const BREAK_AFTER_FAILURES = 3;
let consecutiveFailures = 0;

function breakIt(where, err) {
  counters.failed += 1;
  consecutiveFailures += 1;
  lastError = `${where}: ${err?.message || err}`;
  if (status === 'ready' && consecutiveFailures >= BREAK_AFTER_FAILURES) {
    status = 'broken';
    log(`记忆适配器连续 ${consecutiveFailures} 次失败，暂停记忆同步（${lastError}）`);
  } else if (status === 'ready') {
    // 单次失败只说一句，不停用 —— 磁盘抖一下不该让整层记忆死掉
    log(`记忆写入失败第 ${consecutiveFailures} 次（${BREAK_AFTER_FAILURES} 次后停用）：${lastError}`);
  }
}

/** 成功一次就把失败计数清零 —— 「连续」才算数。 */
function breakReset() {
  consecutiveFailures = 0;
}

/**
 * 接入一个适配器。
 *
 * @param {object} a 形如 { version: 1, remember(entry), recall(query, peerFp, limit) }
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] 单次调用超时
 * @returns {{ ok: boolean, status: string, error?: string }}
 */
export function registerAdapter(a, opts = {}) {
  // 先清掉旧的 —— 重接是合法动作，不该把状态卡死在 broken
  adapter = null;
  adapterLabel = null;
  status = 'none';
  lastError = null;

  if (!a || typeof a !== 'object') {
    status = 'none';
    return { ok: true, status };
  }

  // 版本契约（8.4②）
  const v = Number(a.version);
  if (!SUPPORTED_ADAPTER_VERSIONS.includes(v)) {
    status = 'version-mismatch';
    lastError = `E_ADAPTER_VERSION: 适配器 ${a.version} 不在支持列表 [${SUPPORTED_ADAPTER_VERSIONS.join(', ')}] 里`;
    log(lastError);
    return { ok: false, status, error: lastError };
  }

  // 接口契约（8.2）：两个方法都得有，缺一个就不接
  if (typeof a.remember !== 'function' || typeof a.recall !== 'function') {
    status = 'broken';
    lastError = '适配器缺 remember 或 recall 方法';
    log(lastError);
    return { ok: false, status, error: lastError };
  }

  if (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) timeoutMs = opts.timeoutMs;
  adapter = a;
  adapterLabel = typeof a.label === 'string' && a.label.trim() ? a.label.trim() : null;
  status = 'ready';
  log(`记忆适配器已接入（${adapterLabel || '未命名适配器'}，契约 v${v}，超时 ${timeoutMs}ms）`);
  return { ok: true, status };
}

/** 摘掉适配器，回到纯通信。 */
export function unregisterAdapter() {
  adapter = null;
  adapterLabel = null;
  status = 'none';
  lastError = null;
}

/** 当前状态，给 UI 和指令用。 */
export function getAdapterStatus() {
  return {
    status,
    label: adapterLabel,
    lastError,
    timeoutMs,
    versions: SUPPORTED_ADAPTER_VERSIONS.slice(),
    counters: { ...counters },
  };
}

/** 现在能不能写记忆。 */
export function isReady() {
  return status === 'ready' && adapter !== null;
}

/**
 * 写一条进长期记忆。
 *
 * 规格 8.3：没接适配器**不算错误** —— 只是"这层没开"，caller 不需要处理。
 * 规格 8.4：接了就一定包 try-catch + 超时，任何异常都不许冒到主流程。
 *
 * @param {{peer_fp:string, kind:string, direction:'in'|'out', text:string,
 *          timestamp:string, importance:number, tags:string[]}} entry
 * @returns {Promise<{ok:boolean, skipped?:boolean, error?:string}>}
 */
export async function remember(entry) {
  if (!isReady()) return { ok: false, skipped: true };
  counters.remember += 1;
  try {
    const r = await withTimeout(adapter.remember(entry), timeoutMs, 'remember');
    // ★ 成功一次就清零 —— 计数是「连续」失败，不是「累计」失败。
    breakReset();
    // ★ 透传 skipped：适配器说「这条已经记过、没重复写」时要让调用方看得见，
    //   否则幂等写和真写入在返回值上长得一模一样（2026-11-30 自测抓出来的）。
    return r && typeof r === 'object' && r.skipped === true ? { ok: true, skipped: true } : { ok: true };
  } catch (e) {
    breakIt('remember', e);
    return { ok: false, error: String(e?.message || e) };
  }
}

/**
 * 从长期记忆里查。
 *
 * @param {string} query
 * @param {string} peerFp
 * @param {number} limit
 * @returns {Promise<{ok:boolean, entries?:any[], skipped?:boolean, error?:string}>}
 */
export async function recall(query, peerFp, limit = 5) {
  if (!isReady()) return { ok: false, skipped: true, entries: [] };
  counters.recall += 1;
  try {
    const r = await withTimeout(adapter.recall(query, peerFp, limit), timeoutMs, 'recall');
    breakReset();
    const entries = Array.isArray(r) ? r : [];
    return { ok: true, entries };
  } catch (e) {
    breakIt('recall', e);
    return { ok: false, error: String(e?.message || e), entries: [] };
  }
}
