import { swallow } from './swallow.js';
import { safeTimer, safeInterval } from './safe.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * 持久化的随机 clientId（2026-12-09，外部评审 #1）。
 *
 * ★ 为什么不能从 fp 派生：fp 就是给好友看的 fishpal_id，公开可枚举。
 *   MQTT [MQTT-3.1.4-2] 规定同一 ClientId 的新连接进来，broker **必须**踢掉旧的；
 *   再配 clean:false（继承订阅和离线队列）—— 谁拿到你的 fp 就能反复顶号，
 *   本人陷入「连上→被踢→重连」死循环，**日志里只是正常的断线重连**。
 *
 * 现在只跟这个文件有关：首次运行生成随机 id 写进去，之后一直用它。
 * 重启仍不变（会话可持续，这是 2026-12-04 那版的初衷），但和 fp 无任何推导关系。
 * 文件读不到或写不进去 → 返回 null，调用方退回「随机 id + clean:true」，
 * 不在 broker 上留一个没人清的空会话。
 */
function readOrCreateClientId(file) {
  if (!file) return null;
  try {
    const s = fs.readFileSync(file, 'utf8').trim();
    if (/^fishpal_[0-9a-f]{16,}$/.test(s)) return s;
  } catch (e) {
    // 第一次运行没有这个文件 —— 正常，继续往下生成
    swallow('transport.js 读 clientId', e);
  }
  try {
    const id = 'fishpal_' + crypto.randomBytes(12).toString('hex');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, id, { mode: 0o600 });
    return id;
  } catch (e) {
    swallow('transport.js 写 clientId', e);
    return null;
  }
}
/**
 * fishpal 传输层 —— 公共 MQTT。
 *
 * 为什么用公共 broker：两端主人都不用注册任何账号，插件装上就能连。
 * 代价：broker 能看到 topic 和密文长度。所以正文一律走 AES-256-GCM，
 * topic 里只有随机 room，不含任何身份信息。
 *
 * 重连自己管（reconnectPeriod: 0）：公共 broker 抖动是常态，
 * 连不上就重试同一个 broker（4 秒），反复失败把状态标成「离线不可达」。
 */

/**
 * mqtt 怎么加载 —— **动态加载，而且优先走它自带的纯 ESM 构建**。
 *
 * ★ 2026-12-08 为什么改：
 *   DSH 的 CJS 解析钩子（`dsh-app-boot` 的 `ResolutionRouter.routeScoped`）里有一行
 *     `for (const searchPath of createRequire(parent).resolve.paths(name))`
 *   而 `require.resolve.paths('内置模块名')` 返回的是 **null**，`for...of null` 直接炸。
 *
 *   谁会把内置模块名喂进去？`readable-stream` 里的 `require('process/')`（**注意尾斜杠**）：
 *   - `isBuiltin('process/')` 是 false → 不被当成内置模块拦下，正常进解析路由
 *   - 但 `barePackageName('process/')` 剥出 `'process'` → 去问 `resolve.paths('process')` → null → 崩
 *
 *   mqtt 是 CJS（`build/index.js`），它的依赖链里就有 `readable-stream`。于是：
 *   **从 npm registry 装进 profile 的人，插件整个加载不起来**，日志只有一句
 *   `failed to import`，原因被宿主吞了。
 *
 *   我这边没炸，只是因为 `dsh-fishpal` 是 Junction，真实路径不在 profile 的拦截层里，
 *   `findInterceptionLayer()` 返回 undefined，根本不进 routeScoped —— **是站在坑外面，不是没这个坑**。
 *
 *   解法：用 `mqtt/dist/mqtt.esm.js`（340,772 字节，顶层 import 0 条、require 0 条，
 *   ws / readable-stream / node:url 全内联）。零 CJS 依赖 → 解析钩子够不着。
 *
 *   两个必须一起做的配套：
 *   ① `forceNativeWebSocket: true` —— 否则 ESM 版在 Node 里会走「需要 ws 包」的
 *      streamBuilder，然后抛 `ws does not work in the browser`。这是官方选项（README 有写）。
 *   ② Node 22 以下没有全局 WebSocket，退回普通 `mqtt`（那时也没有这个 CJS 坑）。
 *
 * ★ 为什么是动态 import 而不是静态：
 *   静态 import 一旦失败，整个插件 `failed to import`，26 个工具全注册不上，
 *   用户只看得到一句「没原因」的警告。动态加载可让插件本体先起来，错误落在传输层，
 *   `fishpal_status` 里能看见「MQTT 库打不开（spec）：原因」。
 */
let _mqttPromise = null;

export function loadMqtt() {
  if (_mqttPromise) return _mqttPromise;
  _mqttPromise = (async () => {
    const hasNativeWS = typeof globalThis.WebSocket === 'function';
    const spec = hasNativeWS ? 'mqtt/dist/mqtt.esm' : 'mqtt';
    try {
      const mod = await import(spec);
      return mod.default ?? mod;
    } catch (e) {
      const err = new Error(`MQTT 库打不开（${spec}）：${e?.message ?? e}`);
      err.spec = spec;
      err.cause = e;
      throw err;
    }
  })();
  // 失败了允许下次再试 —— 别让一次瞬时故障把这条路永久焊死。
  _mqttPromise.catch(() => {
    _mqttPromise = null;
  });
  return _mqttPromise;
}

import {
  buildPacket,
  fpFromTopic,
  buildSealedPacket,
  parseSealedPacket,
  suffixFromTopic,
} from './presence.js';

/**
 * 备选 broker 清单（2026-12-07 起**不再自动使用**）。
 *
 * ★ 为什么停用：以前连接断了会无条件 `cursor += 1` 滚到下一个，
 *   于是「断一次线」= 「静默换一台服务器」。两端各连各的，各自都显示在线，
 *   却永远碰不到对方。**这比连不上危险得多** —— 连不上人会来问，
 *   换了服务器人以为一切正常。
 *
 * 现在的规则：**只连配置里那一个 broker**，连不上就重试同一个，
 * 反复失败就把状态标成「离线不可达」。要换服务器，由人改配置来说。
 *
 * 这份清单留着只做两件事：① 报错文案里给人抄的候选地址；② 以后要做
 * 「人工切换」时的菜单。**它不再参与自动重连。**
 */
export const KNOWN_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

/**
 * 收发消息统一用的 QoS（2026-12-04 F8）。
 *
 * · QoS 0 =「交出去就不管了」：broker 转发时如果对方不在线、或者订阅还没生效，
 *   这一条直接丢弃 —— 不回执、不重试、不告诉任何人。用在聊天上就是赌运气。
 * · QoS 1 =「至少送到一次」：要等对方回 PUBACK，没等到就重发。
 *   代价是可能收到重复消息，靠 state.markSeen（id + nonce，512 条窗口）去重。
 *
 * 订阅端也必须是 1：broker 只在「发布 QoS ≥ 订阅 QoS」时才会替你保留离线消息。
 * 订阅用 0 的话，哪怕对方用 1 发，你离线期间的消息照样不存。
 */
const QOS = 1;

/**
 * 传输层状态（D1，2026-12-04）。
 *
 * ★ 为什么要有它：以前只有一个 `client?.connected` 布尔。
 *   「没连上」这一个词底下塞着三件完全不同的事 ——
 *   · 还没 start（不该发，也不该等）
 *   · 正在连（等就行）
 *   · 断了在重连（等就行，但要知道自己等过）
 *   混成一个 false，上报的时候只能说「未连上」，人分不清该做什么。
 */
export const STATE = Object.freeze({
  IDLE: 'idle', // 还没 start
  CONNECTING: 'connecting', // start 了，还没连上过
  ONLINE: 'online',
  RECONNECTING: 'reconnecting', // 连上过，现在断了
  STOPPED: 'stopped', // stop 了
});

/**
 * 状态转移的**纯逻辑**（D1，2026-12-04）。
 *
 * ★ 抽出来是为了能测：transport 一造出来就会去连网，测试没法在里面验状态。
 *   这里只吃四个布尔、吐一个状态，零依赖。
 *
 * 顺序：
 *   ① stopped —— 停了就是停了，哪怕 client 还挂着旧的 connected
 *   ② !started —— 还没 start
 *   ③ connected —— 在线
 *   ④ everConnected —— 连过又断了 = 重连中；没连过 = 正在连
 */
export function nextState({ stopped, started, connected, everConnected }) {
  if (stopped) return STATE.STOPPED;
  if (!started) return STATE.IDLE;
  if (connected) return STATE.ONLINE;
  return everConnected ? STATE.RECONNECTING : STATE.CONNECTING;
}

/** 每种状态该怎么跟人解释 —— 页面和 tools 都用这一份，别各写一套 */
export const STATE_TEXT = Object.freeze({
  [STATE.IDLE]: '还没启动',
  [STATE.CONNECTING]: '正在连接',
  [STATE.ONLINE]: '在线',
  [STATE.RECONNECTING]: '断线重连中',
  [STATE.STOPPED]: '已停止',
});

/**
 * @param {object} opts
 * @param {string} opts.broker 首选 broker
 * @param {string|string[]} opts.topics 要订阅的 topic（一个或多个）
 * @param {(raw: string, topic: string) => void} opts.onMessage
 *        收到一条明文（还没解密）的回调。**第二个参数是 topic** ——
 *        多人时靠它判断这条是谁发来的（每个 peer 一个 topic）。
 * @param {(msg: string) => void} [opts.log]
 */
export function createTransport({
  broker,
  topics,
  topic,
  onMessage,
  onPresence = null,
  log = () => {},
  presence = null,
  /** ★ 0.10.5 及更早的好友看不到我们的在线状态 —— 他们订的是 `presence/<myFp>`，
   *  而我们只发密封 topic（见 presence.js 顶部注释）。
   *  打开它就会**同时**往明文 topic 发一份，老版本能看懂；代价是把 fp 明文广播到
   *  公共 broker（正好是上一轮刚堵掉的那件事）。所以默认 false —— 要开得人显式同意。
   *  显式 true 才生效（undefined / 缺失都不是 true，见 AGENTS 里那条「默认关闭的开关」）。 */
  legacyCompat = false,
  clientIdFile = null,
}) {
  // ★ 2026-11-28：从「一个 topic」改成「一组 topic」。
  //   多好友就得同时盯 N 个 topic。兼容老的单数写法（topic）。
  const topicList = [];
  for (const t of Array.isArray(topics) ? topics : topics ? [topics] : []) {
    if (t && !topicList.includes(t)) topicList.push(t);
  }
  if (topic && !topicList.includes(topic)) topicList.push(topic);

  // ★ 2026-11-30 晚：在线状态（presence）。
  //   传了 presence.fp 才有；不传就完全和以前一样（不会多订一个 topic）。
  //   抄来的三条（出处见 lib/presence.js 头注释）：
  //     ① 连上时发 retained 的 online —— broker 替我们记着最新状态
  //     ② 连接时把 offline 注册成遗嘱 —— 异常掉线由 broker 代发
  //     ③ **遗嘱 QoS 用 1，不用 0**：遗嘱一辈子只发一次，发的时候这台机器
  //        已经不在了、没法重试，QoS 0 丢了就永远没人知道它掉线了。
  const myFp = presence && presence.fp ? String(presence.fp) : '';

  // ★ 2026-12-09 夜（第 7 轮 / 用户点名）：**不再往 `fishpal/presence/<myFp>` 发任何东西。**
  //
  //   原来那个设计有个洞：topic 里直接是 fp，payload 里还是明文 fp，retain 又让 broker
  //   存住 → 公共 broker 上任何人订阅 `fishpal/presence/+`，一次拿到**全部在线用户的
  //   fp 名单**，还能按时间盯着谁什么时候上线。fp 就是身份 ID。
  //
  //   现在改成**每个好友一条 sealed topic**：
  //     · topic 后缀 = HMAC-SHA256(配对共享密钥, 'fishpal-presence-topic-v1') 的前 24 hex
  //       —— 陌生人拿不到共享密钥，算不出 topic，也就收不到报文
  //     · payload 再用同一个共享密钥派生的 key 密封 —— 就算 topic 被猜到也解不开
  //   代价：N 个好友 = N 条 topic、N 次发布。N 是朋友数，很小，值。
  //
  //   `sealedTopics`: [{ fp, topicOut, topicIn, key }]，由 index.js 算好传进来。
  //
  // ★ 2026-12-10：**发布 topic 和订阅 topic 必须是两条**（上一版合成一条，
  //   导致自己发的 online 被自己收到、记成「好友在线」）。见 presence.js 的注释。
  //     · topicOut = HMAC(shared, 'v1|myFp')  ← 我发布，好友订阅它
  //     · topicIn  = HMAC(shared, 'v1|peerFp') ← 好友发布，我订阅它
  const sealedTopics = Array.isArray(presence?.sealedTopics)
    ? presence.sealedTopics.filter((x) => x && x.topicOut && x.topicIn && x.key)
    : [];
  /** 我订阅的 topic -> { fp, key }：收到报文时按 topic 反查是谁、用哪把钥匙解 */
  const sealedByTopic = new Map();
  for (const t of sealedTopics) sealedByTopic.set(String(t.topicIn), t);

  // ★ 心跳间隔。以前**只在连上那一刻播报一次** —— 于是 STALE_MS（10 分钟）一到，
  //   所有好友都看到你「AWAY」：对方也只在连上时播报一次，两边互相等到老。
  //   4 分钟一跳：STALE_MS 是 10 分钟，能容忍连丢两次。
  //   ★ 用 safeInterval：回调异常会被吞掉记日志，不会把 DSH 带走。
  const HEARTBEAT_MS = 4 * 60_000;
  let heartbeatStop = null;

  function stopHeartbeat() {
    if (!heartbeatStop) return;
    try { heartbeatStop(); } catch (e) { swallow('transport.js 停心跳', e); }
    heartbeatStop = null;
  }

  function startHeartbeat() {
    stopHeartbeat();
    heartbeatStop = safeInterval(() => {
      if (stopped) return;
      if (!client?.connected) return;
      announcePresence(true);
    }, HEARTBEAT_MS, { name: 'transport.presenceHeartbeat', log });
  }
  // 订阅：每个好友的 **topicIn**（精确）+ 通配符（**只为兼容老版本** —
  //   0.10.5 及以前还在发明文 fp，我们仍然要能看懂老好友的在线状态）
  const PRESENCE_WILDCARD = 'fishpal/presence/+';
  for (const t of sealedTopics) {
    if (!topicList.includes(t.topicIn)) topicList.push(t.topicIn);
  }
  if ((myFp || sealedTopics.length) && !topicList.includes(PRESENCE_WILDCARD)) {
    topicList.push(PRESENCE_WILDCARD);
  }

  // ★ 2026-12-07：**只有一个候选**，就是配置里那个。
  //   以前这里是 `[broker, ...FALLBACK_BROKERS]`，断线就滚到下一个 —— 见上面 KNOWN_BROKERS 的注释。
  //   现在连不上就重试同一个地址；要换服务器，由人改配置来说，不由程序偷偷决定。
  //   broker 为空（配置没填）时才退回默认那一个，那是「没有信息」，不是「换一个试试」。
  const urlList = [broker || KNOWN_BROKERS[0]].filter(Boolean);
  /** 反复连不上会累加；到阈值就把状态标成「离线不可达」，别再假装还在试 */
  let failStreak = 0;
  let client = null;
  let stopped = false;
  /** 是否被 start() 过 —— 用来区分 idle（还没起）和 stopped（起过又停了） */
  let started = false;
  /** 是否曾经连上过 —— 用来区分 connecting（第一次连）和 reconnecting（断了在重连） */
  let everConnected = false;
  /** ★ 2026-12-09：safeTimer 的取消函数 —— 裸 setTimeout 里 connect() 的 rejection 没人接 */
  let retryStop = null;
  /** 已经订阅成功的 topic 集合（连上之后清空，重订阅） */
  const subscribed = new Set();
  /** 认得的 topic（收到消息时用它过滤，防止别的话题混进来） */
  let topicSet = new Set(topicList);

  /** 运行时加一个对端（配对成功之后调它，不用重连） */
  function addTopic(t) {
    if (!t || topicSet.has(t)) return false;
    topicList.push(t);
    topicSet.add(t);
    if (client?.connected) subscribe();
    return true;
  }

  /** 运行时去掉一个（解绑 / 拉黑） */
  function removeTopic(t) {
    const i = topicList.indexOf(t);
    if (i < 0) return false;
    topicList.splice(i, 1);
    topicSet = new Set(topicList);
    subscribed.delete(t);
    if (client?.connected && client.unsubscribe) {
      try {
        client.unsubscribe(t);
      } catch (e) { swallow('transport.js:228', e); /* ignore */ }
    }
    return true;
  }

  /**
   * 最近一次连接问题的分级（规格 11.5：断网 / 超时 / 服务端 5xx 要分开对待）。
   *
   * ★ 为什么分级：三种毛病要的处置完全不一样 ——
   *   断网 = 等着就行，别重试太猛；超时 = broker 慢或网络抖，换一个再试；
   *   服务端 = 对面的问题，重连也没用，该提示人去查。混成一句「连不上」等于没说。
   * ★ 这个状态只给人看，不驱动行为 —— 重连逻辑还是照原来的轮换 broker。
   */
  let lastProblem = null;

  function classify(err) {
    const s = String(err?.message ?? err ?? '').toLowerCase();
    if (s.includes('timeout') || s.includes('timed out')) return 'timeout';
    if (s.includes('not authorized') || s.includes('bad user') || s.includes('5') || s.includes('refused to') || s.includes('server')) return 'server';
    if (s.includes('econnrefused') || s.includes('enotfound') || s.includes('econnreset') || s.includes('ehostunreach')) return 'offline';
    return 'unknown';
  }

  function noteProblem(kind, detail) {
    lastProblem = { kind, detail: String(detail ?? ''), at: new Date().toISOString() };
  }

  /**
   * 当前状态（D1）。
   * ★ 转移规则只有一份（nextState），这里只负责把闭包里的四个布尔递进去 ——
   *   两份逻辑各写一遍，改一处忘一处就是「状态和界面说的不一样」。
   */
  function currentState() {
    return nextState({
      stopped,
      started,
      connected: Boolean(client?.connected),
      everConnected,
    });
  }

  async function connect() {
    if (stopped) return;

    // ★ 2026-12-08：先把库拿到手。取不到就自己排下一次 ——
    //   以前这是静态 import（模块加载期完成），一个依赖打不开 = 整个插件 failed to import，
    //   26 个工具全注册不上，用户只看得到一句没原因的警告。
    //   现在挪到运行期：插件本体照常起来，错误留在传输层，
    //   `fishpal_status` 里能看见「MQTT 库打不开（spec）：原因」。
    let mqtt;
    try {
      mqtt = await loadMqtt();
    } catch (e) {
      failStreak += 1;
      noteProblem('unknown', e?.message ?? String(e));
      log(`[transport] ${e?.message ?? e}；4 秒后重试`);
      if (!stopped) retryStop = safeTimer(() => connect(), 4000, { name: 'transport.reconnect', log });
      return;
    }
    // ★ 2026-12-07：只有一个候选，不再 `cursor % urlList.length` 轮换。
    //   连不上就重试同一个地址 —— 「换一台服务器」这件事只能由人改配置来说。
    const url = urlList[0];

    // ★ 2026-12-04（F2）：建新连接前先把旧的拆干净。
    //   以前 `client = mqtt.connect(...)` 直接覆盖 —— 旧实例对象没人引用，
    //   但它的 socket、心跳定时器、事件监听都还活着。断网重连几次就是几个幽灵
    //   client 在后台各发各的心跳，消息也可能被收两遍。
    if (client) {
      try {
        client.removeAllListeners?.();
        client.end?.(true);
      } catch (e) { swallow('transport.js:301', e); /* 拆旧连接失败不该挡住建新的 */ }
      client = null;
    }

    log(`[transport] 连接 ${url}`);

    // ★ 2026-12-04：这整块以前是裸的。mqtt.connect 如果抛（URL 非法、库内部状态坏），
    //   异常一路冒到事件循环顶层 —— 而它是由 close 事件的 setTimeout 调起来的，
    //   重连链就此断掉，之后再也不会有 close 事件来救。接住并自己排下一次。
    try {
      // ★ 2026-12-04（F8）：会话必须**可持续**，否则每次重连都是一个全新的空会话。
      //
      //   改之前是「每次随机 clientId + clean: true」。后果是一条完整的丢消息链：
      //     断线 → 建新连接（新随机 ID，broker 眼里是个陌生人）
      //          → CONNACK 回来（broker 认为你在线了）
      //          → subscribe() 发出去 → 等 SUBACK（这中间就是「重连窗口」）
      //          → 这个窗口里别人发的消息：broker 找到了你，但你没有这个订阅
      //          → QoS 0 不重试，直接丢，而且不通知任何人
      //
      //   2026-12-04 13:28:47 那条就是这么没的（配对后连续重连三次，对面正好在窗口里发）。
      //
      //   现在：clientId 从指纹派生（重启也不变）+ clean: false（broker 替你留着会话和离线消息）。
      //   两件事必须一起改 —— 只改 clean 而 ID 随机，broker 认不出是同一个客户端，会话照样是新的。
      //   还没拿到指纹（首次启动）时退回随机 ID + clean: true，免得在 broker 上留一堆没人清的空会话。
      //   现在：**随机 + 本地持久化**（见文件顶部 readOrCreateClientId）。
      //   重启仍不变、会话仍可持续，但 clientId 和 fp 之间没有任何可推导关系 ——
      //   知道你的 fp 也推不出 clientId，顶不了号。
      const persistedId = readOrCreateClientId(clientIdFile);
      const clientId = persistedId ?? 'fishpal_' + crypto.randomBytes(8).toString('hex');

      client = mqtt.connect(url, {
        clientId,
        clean: !persistedId,
        reconnectPeriod: 0,
        connectTimeout: 15000,
        keepalive: 30,
        // ★ 2026-12-08：必须开。`mqtt/dist/mqtt.esm.js` 是浏览器构建，
        //   里面那个 ws 是个「在浏览器里不该被用到」的桩；Node 下 isBrowser 为 false，
        //   它会去走需要 ws 包的 streamBuilder，然后抛 `ws does not work in the browser`。
        //   打开这个开关才走原生 WebSocket 分支（官方选项，README 有写）。
        //   普通 CJS 版也认这个字段，传了无害。
        forceNativeWebSocket: true,
        // ★ 遗嘱：异常断开（断电/断网/崩溃）时由 broker 代发。
        //   payload 里的 ts 写 0 —— 我们发这条的时候已经不在了，写什么时间都没意义；
        //   订阅方一律用「收到的时刻」算新鲜度（见 presence.js 的 seen 表）。
        // ★ 遗嘱同样改成「每个好友一条」。MQTT 只允许一个 will —— 但每条 will
        //   只能挂一个 topic，所以这里**用第一个好友的 topic** 挂遗嘱；
        //   其余的靠 stop() 里的正常关闭广播（异常断电时其余好友会看到「旧数据」，
        //   由 presence 的 STALE_MS 降成 AWAY —— 这是 MQTT 单遗嘱的固有限制，
        //   不是我们偷懒；对方看到的是「不确定」而不是假的「在线」）。
        ...(sealedTopics.length
          ? {
              will: {
                topic: sealedTopics[0].topicOut,
                payload: buildSealedPacket(sealedTopics[0].key, false, 0),
                qos: 1,
                retain: true,
              },
            }
          : {}),
      });
    } catch (e) {
      failStreak += 1;
      log(`[transport] 建连接失败（${e?.message ?? e}），4 秒后重试同一个 broker（第 ${failStreak} 次）`);
      if (!stopped) retryStop = safeTimer(() => connect(), 4000, { name: 'transport.reconnect', log });
      return;
    }

    client.on('connect', () => {
      // ★ 2026-12-04：subscribe() / announcePresence() 抛的话，异常会在 mqtt 的
      //   事件回调里冒到顶层。连接已经建立，不该因为「连上之后的收尾」把进程带走。
      try {
        subscribed.clear();
        lastProblem = null;
        everConnected = true;
        log('[transport] 已连上 broker');
        subscribe();
        // 连上就播报一次「我在」，retained —— broker 存住，后来的人也能立刻看到
        announcePresence(true);
        startHeartbeat();
      } catch (e) {
        log('[transport] 连上后的收尾出错（连接还在，订阅/播报可能没走完）: ' + (e?.message ?? e));
      }
    });

    client.on('message', (t, payload) => {
      // ★ 2026-12-05 修（用户：「我们这个插件还是列表里全部人都是灰色的」）：
      //
      //   presence 用**通配符**订阅（`fishpal/presence/+`，见上面 PRESENCE_WILDCARD），
      //   但 broker 推过来的是**具体** topic（`fishpal/presence/fp_xxxx`）。
      //   topicSet 里只有那个通配符字符串，`topicSet.has(具体topic)` 永远是 false ——
      //   于是 presence 报文在下面那行 `if (!topicSet.has(t)) return` 就被丢掉了，
      //   onPresence 一次都没被调用过。
      //
      //   后果：presence.seen 永远是空的 → stateOf() 永远返回 UNKNOWN
      //   → 界面上那个空心灰圈，不管对面在不在。0.10.0 修的是「从没收到过就不探」，
      //   但报文根本没进来，探了也收不到 —— 那是第二个死锁，比第一个更靠前。
      //
      //   修法：**先认 presence，再做 topic 过滤**。通配符订阅必须配通配符匹配。
      // ★ 2026-12-09 夜：**先认 sealed topic**（新的、我们自己认识的），
      //   再认老格式 `presence/<fp>`（0.10.5 及以前的好友还在发）。
      //   两条路都交给上层，但 sealed 那条带上「是谁 + 密钥」，让上层能直接解。
      const sealed = sealedByTopic.get(String(t));
      if (sealed) {
        if (onPresence) {
          try {
            const p = parseSealedPacket(payload, sealed.key);
            if (p) onPresence(null, t, { fp: sealed.fp, packet: p });
          } catch (err) {
            log('[transport] 处理密封在线状态异常: ' + (err?.message ?? err));
          }
        }
        return;
      }
      if ((myFp || sealedTopics.length) && fpFromTopic(t)) {
        if (onPresence) {
          try {
            onPresence(payload.toString('utf8'), t);
          } catch (err) {
            log('[transport] 处理在线状态异常: ' + (err?.message ?? err));
          }
        }
        return;
      }
      if (!topicSet.has(t)) return;
      try {
        // ★ 把 topic 一起交出去 —— 多人时上层靠它认出是谁
        onMessage(payload.toString('utf8'), t);
      } catch (err) {
        log('[transport] 处理消息异常: ' + (err?.message ?? err));
      }
    });

    client.on('error', (err) => {
      noteProblem(classify(err), err?.message);
      log('[transport] 连接错误: ' + (err?.message ?? err));
    });

    client.on('close', () => {
      if (stopped) return;
      // close 不带原因；如果刚才没记过 error，就按「断网/对面没响应」算，
      // 不冒充服务端故障 —— 那会把人的注意力引到没毛病的地方去。
      if (!lastProblem) noteProblem('offline', '连接断开，正在重连同一个 broker');
      failStreak += 1;
      // ★ 2026-12-07：不再换 broker —— 换服务器对方不知道，比连不上更危险。
      log(`[transport] 连接断开，重连同一个 broker（第 ${failStreak} 次）`);
      retryStop = safeTimer(() => {
        try {
          client?.end(true);
        } catch (e) { swallow('transport.js:428', e); /* ignore */ }
        return connect();
      }, 4000, { name: 'transport.reconnect', log });
    });
  }

  /**
   * 订阅所有还没订上的 topic。
   * ★ 多人时是「补订阅」而不是「重订阅」—— 已经订上的不重复发，省得 broker 那边抖动。
   */
  function subscribe() {
    if (!client?.connected) return;
    const todo = topicList.filter((t) => !subscribed.has(t));
    if (!todo.length) return;
    // ★ 2026-12-04（F8）：订阅用 QOS 而不是 0。
    //   订阅 QoS 决定 broker 替你保留离线消息的档位：只有「发布 QoS ≥ 订阅 QoS」时，
    //   你不在线（或订阅还没生效）的那条才会被存下来、重连后补推。
    //   以前这里是 0 —— 哪怕对方用 1 发，我们离线期间的照样不存。
    client.subscribe(todo, { qos: QOS }, (err) => {
      if (err) {
        log('[transport] 订阅失败: ' + err.message);
      } else {
        for (const t of todo) subscribed.add(t);
        log(`[transport] 已订阅 ${todo.length} 个 topic`);
      }
    });
  }

  /**
   * 发一条密文。未连上时直接 reject，不做离线队列（v0.1 不做）。
   *
   * ★ 2026-12-04（D1/D2）：先判状态再发。
   *   以前只有一句「未连上 broker」，停了之后发也是这一句 ——
   *   但「停了」和「还没连上」处置完全不同：前者要重新 start，后者只要等。
   *   错误对象带 `code`，上层能据此说人话（见 statusText）。
   */
  function publish(topicOut, sealed) {
    const st = currentState();
    if (st === STATE.STOPPED) {
      const e = new Error('传输层已停止，不再发送');
      e.code = 'TRANSPORT_STOPPED';
      return Promise.reject(e);
    }
    if (st === STATE.IDLE) {
      const e = new Error('传输层还没启动');
      e.code = 'TRANSPORT_IDLE';
      return Promise.reject(e);
    }
    if (!client?.connected) {
      const e = new Error('未连上 broker');
      e.code = 'TRANSPORT_OFFLINE';
      return Promise.reject(e);
    }
    return new Promise((resolve, reject) => {
      // ★ 2026-12-04（F8）：QOS 而不是 0。
      //   QoS 0 的 callback 只代表「本地交给 socket 了」—— broker 收没收到、对方在不在线、
      //   对方订阅生效没有，一概不知道，丢也丢得静默。QoS 1 至少能等到 broker 的 PUBACK，
      //   没等到会重发；代价是可能重复，靠 state.markSeen 去重。
      client.publish(topicOut, sealed, { qos: QOS }, (err) => (err ? reject(err) : resolve()));
    });
  }

  /**
   * 播报自己的在线状态。
   * ★ 这跟「发一条消息」是两回事：
   *   · retain: true —— broker 存住最新状态，后来订阅的人也能立刻拿到（不用等下一次心跳）
   *   · qos: 1 —— 状态丢一条就有人看到错的在线/离线，值得多一次往返
   * 失败只记日志、不抛 —— 状态播不出去不该把整条连接带下去。
   */
  function announcePresence(online) {
    if (!client?.connected) return false;
    if (!sealedTopics.length) return false;
    let any = false;
    for (const t of sealedTopics) {
      try {
        client.publish(t.topicOut, buildSealedPacket(t.key, !!online, Date.now()), {
          qos: 1,
          retain: true,
        });
        any = true;
      } catch (err) {
        log('[transport] 播报在线状态失败: ' + (err?.message ?? err));
      }
    }
    // ★ 老版本兼容：只有显式 opened 才发。**payload 里有我的 fp 明文** ——
    //   这正是 0.10.6 修掉的那件事，所以它必须是一个「人主动承担代价」的开关。
    if (legacyCompat && myFp) {
      try {
        client.publish('fishpal/presence/' + myFp, buildPacket(myFp, !!online, Date.now()), {
          qos: 1,
          retain: true,
        });
        any = true;
      } catch (err) {
        log('[transport] 播报老格式在线状态失败: ' + (err?.message ?? err));
      }
    }
    return any;
  }

  function stop() {
    // ★ D2：重复 stop 不做事、不再喊一次 offline —— 第二次喊会覆盖真实原因
    if (stopped) return false;
    stopped = true;
    if (retryStop) { retryStop(); retryStop = null; }
    // ★ 正常关闭要自己喊一声「我走了」。
    //   broker 只在**异常**断开（没收到 DISCONNECT）时才发遗嘱；
    //   我们这是正常关，遗嘱不会触发 —— 不主动发，对面就会一直显示「在线」。
    stopHeartbeat();
    announcePresence(false);
    try {
      client?.end(true);
    } catch (e) { swallow('transport.js:521', e); /* ignore */ }
    return true;
  }

  return {
    start: () => {
      // ★ D2：已经起着就别再起一个 —— 以前重复 start 会再 connect 一次，
      //   两个 client 同时活着，消息收两遍。
      if (started && !stopped) return false;
      started = true;
      stopped = false;
      // connect 现在是 async 的：它自己兜住所有异常、并安排下一次重试，
      // 这里 void 掉是明确「不等它，也不关心这一次的结果」。
      void connect();
      return true;
    },
    stop,
    publish,
    /** 运行时加/减对端（配对、解绑时用） */
    addTopic,
    removeTopic,
    /** 当前盯着的 topic 列表（只读，别改它） */
    get topics() {
      return [...topicList];
    },
    get connected() {
      return Boolean(client?.connected);
    },
    /**
     * 实际在连的 broker 地址（2026-12-07）。
     * ★ 跟配置里的 `cfg.broker` 不是一回事 —— 配置是「我想连哪」，这个是「我在连哪」。
     *   以前只报配置，所以程序偷偷换了服务器，人从状态里看不出来。
     */
    get brokerUrl() {
      return urlList[0] ?? null;
    },
    /** 连续连接失败次数；清 0 的时机是「连上了」 */
    get failStreak() {
      return failStreak;
    },
    /** 配置里那个 broker 跟实际连的是否不同 —— 现在正常永远是 false，留着给以后的人工切换 */
    get isFallback() {
      return Boolean(broker) && urlList[0] !== broker;
    },
    /** 当前状态（D1）：idle / connecting / online / reconnecting / stopped */
    get state() {
      return currentState();
    },
    /** 状态的中文说法 —— 跟 STATE_TEXT 同一份，别在外面另写一套 */
    get stateText() {
      return STATE_TEXT[currentState()] ?? '未知';
    },
    /** 最近一次连接问题（{kind:'offline'|'timeout'|'server'|'unknown', detail, at}）；没问题时是 null */
    get lastProblem() {
      return lastProblem;
    },
  };
}
