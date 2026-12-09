import { swallow } from './swallow.js';
/**
 * safe.js —— 统一的异常隔离。
 *
 * 为什么需要它（2026-12-03 一晚上的血账）：
 *   DSH 宿主对插件里的 uncaught exception / unhandled rejection 是 **exit(1)**，
 *   一个定时器里没接住的异常能带走整个进程。11-30 和 12-03 两次 DSH 被带崩
 *   都是这个形状 —— 不是「插件坏了」，是「插件把宿主杀了」。
 *
 * 这个文件不是「到处 try/catch」的糖。它按**失败方向**分三类：
 *
 *   ① 可重试的（网络、IO）→ 记日志 + 吞掉，下一次照常触发；
 *   ② 该改状态的（熔断、降级）→ 走 onError 回调，让调用方决定；
 *   ③ 停机级（配置坏了、身份丢了）→ 不吞，明确抛给上层。
 *
 * 三类的区别不在 try/catch，在**调用方传进来的 onError**。
 *
 * 用法：
 *   import { safe, safeAsync, safeTimer, safeInterval, safeOn } from './safe.js';
 *
 *   safeInterval(() => poll(), 30_000, { name: 'poll', log });   // 定时器，自动兜
 *   safeOn(emitter, 'close', () => {}, { name: 'onClose', log }); // 监听，可解绑
 *   await safeAsync(() => fetch(), { name: 'fetch', log });       // async 包装
 */

/** 只允许一个并发「报错」日志刷屏用的时间窗 */
const FLOOD_WINDOW_MS = 60_000;

/**
 * 同一个 name 每分钟最多记一条日志 —— 不然一个每 100ms 跑一次的定时器
 * 一坏就是 600 条/分钟，日志被冲没，真正的问题反而看不见。
 * @returns {boolean} true = 该记，false = 抑制
 */
function makeFloodGuard() {
  const lastAt = new Map();
  return (name) => {
    const now = Date.now();
    const prev = lastAt.get(name) ?? 0;
    if (now - prev < FLOOD_WINDOW_MS) return false;
    lastAt.set(name, now);
    return true;
  };
}

const floodGuard = makeFloodGuard();

function errText(e) {
  if (e === null || e === undefined) return String(e);
  if (typeof e === 'string') return e;
  if (e instanceof Error) return e.stack || `${e.name}: ${e.message}`;
  return String(e);
}

function report({ name, log, onError }, e) {
  // onError 优先：调用方可以拿它做熔断、降级、计数
  if (typeof onError === 'function') {
    try {
      onError(e);
    } catch (onErrorErr) {
      // onError 自己炸了不能把主流程再带崩一次
      if (log && floodGuard(`onError:${name}`)) {
        log(`⚠️ [safe/${name}] onError 回调自身出错：${errText(onErrorErr)}`);
      }
    }
    return;
  }
  if (log && floodGuard(name)) {
    log(`⚠️ [safe/${name}] ${errText(e)}`);
  }
}

/**
 * 包一个同步函数。返回的包装函数不会把异常抛出去。
 * @param {Function} fn   要保护的函数
 * @param {{name?:string, log?:Function, onError?:Function, fallback?:any}} [opts]
 * @returns {Function} 包装后的函数；出错时返回 opts.fallback（默认 undefined）
 */
export function safe(fn, opts = {}) {
  const { name = fn.name || 'anonymous', fallback } = opts;
  return function safeWrapped(...args) {
    try {
      return fn.apply(this, args);
    } catch (e) {
      report({ name, log: opts.log, onError: opts.onError }, e);
      return fallback;
    }
  };
}

/**
 * 包一个异步函数。同步 throw 和 Promise reject 都兜住。
 * 出错时 resolve 成 opts.fallback（默认 undefined），**不会 reject**。
 * @param {Function} fn
 * @param {{name?:string, log?:Function, onError?:Function, fallback?:any}} [opts]
 * @returns {Function}
 */
export function safeAsync(fn, opts = {}) {
  const { name = fn.name || 'anonymous', fallback } = opts;
  return function safeAsyncWrapped(...args) {
    try {
      const r = fn.apply(this, args);
      if (r && typeof r.then === 'function') {
        return r.catch((e) => {
          report({ name, log: opts.log, onError: opts.onError }, e);
          return fallback;
        });
      }
      return r;
    } catch (e) {
      report({ name, log: opts.log, onError: opts.onError }, e);
      return Promise.resolve(fallback);
    }
  };
}

/**
 * 安全地起一个 setTimeout。回调异常不会冒到事件循环顶层。
 * @returns {Function} 一个取消函数（调用即 clearTimeout，可重复调用）
 */
export function safeTimer(fn, ms, opts = {}) {
  const name = opts.name || 'timer';
  let handle = null;
  let done = false;
  const run = () => {
    if (done) return;
    handle = null;
    try {
      const r = fn();
      // async 回调的 reject 也必须接住 —— 只包同步 try 等于没包
      if (r && typeof r.then === 'function') {
        r.catch((e) => report({ name, log: opts.log, onError: opts.onError }, e));
      }
    } catch (e) {
      report({ name, log: opts.log, onError: opts.onError }, e);
    }
  };
  try {
    handle = setTimeout(run, ms);
    // 定时器不该拖住进程退出（DSH 关的时候要能干净退）
    if (handle && typeof handle.unref === 'function') handle.unref();
  } catch (e) {
    report({ name, log: opts.log, onError: opts.onError }, e);
  }
  return () => {
    done = true;
    if (handle) {
      try {
        clearTimeout(handle);
      } catch (e) { swallow('safe.js:148', e); /* 定时器已经跑过或已被清，没有可做的 */ }
      handle = null;
    }
  };
}

/**
 * 安全地起一个 setInterval。**每次触发都单独兜异常** —— 一次坏不影响下一跳。
 * @returns {Function} 取消函数
 */
export function safeInterval(fn, ms, opts = {}) {
  const name = opts.name || 'interval';
  let handle = null;
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    try {
      const r = fn();
      // ★ 关键：async 回调的 reject 也必须接住。
      //   以前只 try 同步 —— `setInterval(() => void scan(), 60_000)` 这种
      //   scan 是 async，reject 会变成 unhandled rejection，照样能带走进程。
      if (r && typeof r.then === 'function') {
        r.catch((e) => report({ name, log: opts.log, onError: opts.onError }, e));
      }
    } catch (e) {
      report({ name, log: opts.log, onError: opts.onError }, e);
    }
  };
  try {
    handle = setInterval(tick, ms);
    if (handle && typeof handle.unref === 'function') handle.unref();
  } catch (e) {
    report({ name, log: opts.log, onError: opts.onError }, e);
  }
  return () => {
    stopped = true;
    if (handle) {
      try {
        clearInterval(handle);
      } catch (e) { swallow('safe.js:189', e); /* 已经停了 */ }
      handle = null;
    }
  };
}

/**
 * 已经挂上的包装函数登记表：emitter → (原回调 → (事件名 → 包装函数))。
 *
 * ★ 2026-12-09（外部评审 #3）：原来「先解绑再挂」掉的是**原始 fn**，
 *   而真正注册上去的是 handler 包装 —— `remove(event, fn)` 永远删不到东西。
 *   实测同一回调挂两次，发一次事件 fn 被调两次、listenerCount=2。
 *   现在把包装函数记下来，重挂时先删旧的那个。
 *   用 WeakMap：emitter 被回收时登记表跟着走，不拖内存。
 */
const handlerStore = new WeakMap();

function storeOf(emitter) {
  let byFn = handlerStore.get(emitter);
  if (!byFn) {
    byFn = new Map();
    handlerStore.set(emitter, byFn);
  }
  return byFn;
}

/**
 * 安全地挂一个事件监听，**先 off 再 on**（防止同一个回调挂两次）。
 *
 * 支持三种接口（宿主和库混着用，不能只认一种）：
 *   - Node EventEmitter： .on / .off / .removeListener
 *   - EventTarget / DOM： .addEventListener / .removeEventListener
 *   - 老 Node EventEmitter： .on / .removeListener（没有 off）
 *
 * @returns {Function} 解绑函数
 */
export function safeOn(emitter, event, fn, opts = {}) {
  const name = opts.name || `on:${event}`;
  if (!emitter) {
    if (opts.log) opts.log(`⚠️ [safe/${name}] emitter 是空的，监听没挂上`);
    return () => {};
  }

  // 选一套接口
  const hasOn = typeof emitter.on === 'function';
  const hasAel = typeof emitter.addEventListener === 'function';
  if (!hasOn && !hasAel) {
    if (opts.log) opts.log(`⚠️ [safe/${name}] emitter 既没有 on() 也没有 addEventListener()`);
    return () => {};
  }
  const useAel = !hasOn && hasAel;
  const add = useAel ? (e, h) => emitter.addEventListener(e, h) : (e, h) => emitter.on(e, h);
  const remove = useAel
    ? (e, h) => emitter.removeEventListener(e, h)
    : typeof emitter.off === 'function'
      ? (e, h) => emitter.off(e, h)
      : (e, h) => emitter.removeListener(e, h);

  // 先解绑旧引用 —— 掉的是上次注册的**包装函数**，不是原始 fn
  const byFn = storeOf(emitter);
  let byEvent = byFn.get(fn);
  if (!byEvent) {
    byEvent = new Map();
    byFn.set(fn, byEvent);
  }
  const prevHandler = byEvent.get(event);
  if (prevHandler) {
    try {
      remove(event, prevHandler);
    } catch (e) { swallow('safe.js:250', e); /* 已经没了，正常 */ }
    byEvent.delete(event);
  }

  const handler = (...args) => {
    try {
      fn(...args);
    } catch (e) {
      report({ name, log: opts.log, onError: opts.onError }, e);
    }
  };
  // 记着原回调是谁 —— 排查「这个监听是哪的」时用得上
  handler.__safeFor = fn;

  try {
    add(event, handler);
  } catch (e) {
    report({ name, log: opts.log, onError: opts.onError }, e);
    return () => {};
  }
  byEvent.set(event, handler);

  return () => {
    try {
      remove(event, handler);
    } catch (e) { swallow('safe.js:279', e); /* 解绑失败不影响进程 */ }
    try {
      byEvent.delete(event);
      if (!byEvent.size) byFn.delete(fn);
    } catch { /* 记账失败无所谓 */ }
  };
}

/**
 * 熔断器：连续失败 N 次就打开，打开期间直接短路，等 coolDownMs 后半开。
 * 用于「网络/存储持续失败时，不要再每 100ms 撞一次」的场景。
 */
export function createBreaker({ name = 'breaker', threshold = 5, coolDownMs = 60_000, log } = {}) {
  let fails = 0;
  let openedAt = 0;
  return {
    /** 是否处于打开（熔断）状态 */
    get isOpen() {
      if (!openedAt) return false;
      if (Date.now() - openedAt >= coolDownMs) {
        // 半开：允许再试一次，失败会立刻重新打开
        openedAt = 0;
        fails = 0;
        return false;
      }
      return true;
    },
    /** 成功一次，清零 */
    ok() {
      fails = 0;
      openedAt = 0;
    },
    /** 失败一次；返回 true 表示刚刚熔断（调用方可以只在这时报警） */
    fail(e) {
      fails += 1;
      if (fails >= threshold && !openedAt) {
        openedAt = Date.now();
        if (log) log(`🔌 [safe/${name}] 连续失败 ${fails} 次，熔断 ${Math.round(coolDownMs / 1000)}s`);
        return true;
      }
      return false;
    },
    /** 给日志/状态查询用 */
    stats() {
      return { fails, open: Boolean(openedAt), openedAt: openedAt || null };
    },
  };
}
