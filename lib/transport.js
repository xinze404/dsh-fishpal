/**
 * fishpal 传输层 —— 公共 MQTT。
 *
 * 为什么用公共 broker：两端主人都不用注册任何账号，插件装上就能连。
 * 代价：broker 能看到 topic 和密文长度。所以正文一律走 AES-256-GCM，
 * topic 里只有随机 room，不含任何身份信息。
 *
 * 重连自己管（reconnectPeriod: 0）：公共 broker 抖动是常态，
 * 挂了就换下一个备用 broker，4 秒后重试。
 */
import mqtt from 'mqtt';
import { presenceTopic, buildPacket, fpFromTopic } from './presence.js';

const FALLBACK_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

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
  const myPresenceTopic = myFp ? presenceTopic(myFp) : '';
  // ★ 订阅用**通配符**，不是订阅自己那条 —— 在线状态是「每人一条 topic」，
  //   只订自己的那条就永远收不到别人的。一条通配符收所有人，
  //   自己的那条也在里面（自己发的自己会收到一次，无害：上层按 fp 区分）。
  const PRESENCE_WILDCARD = 'fishpal/presence/+';
  if (myFp && !topicList.includes(PRESENCE_WILDCARD)) topicList.push(PRESENCE_WILDCARD);

  const urlList = [...new Set([broker, ...FALLBACK_BROKERS].filter(Boolean))];
  let cursor = 0;
  let client = null;
  let stopped = false;
  let retryTimer = null;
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
      } catch {
        /* ignore */
      }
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

  function connect() {
    if (stopped) return;
    const url = urlList[cursor % urlList.length];

    log(`[transport] 连接 ${url}`);

    client = mqtt.connect(url, {
      clientId: 'fishpal_' + Math.random().toString(16).slice(2, 10),
      clean: true,
      reconnectPeriod: 0,
      connectTimeout: 8000,
      keepalive: 30,
      // ★ 遗嘱：异常断开（断电/断网/崩溃）时由 broker 代发。
      //   payload 里的 ts 写 0 —— 我们发这条的时候已经不在了，写什么时间都没意义；
      //   订阅方一律用「收到的时刻」算新鲜度（见 presence.js 的 seen 表）。
      ...(myFp
        ? {
            will: {
              topic: myPresenceTopic,
              payload: buildPacket(myFp, false, 0),
              qos: 1,
              retain: true,
            },
          }
        : {}),
    });

    client.on('connect', () => {
      subscribed.clear();
      lastProblem = null;
      log('[transport] 已连上 broker');
      subscribe();
      // 连上就播报一次「我在」，retained —— broker 存住，后来的人也能立刻看到
      announcePresence(true);
    });

    client.on('message', (t, payload) => {
      if (!topicSet.has(t)) return;
      // ★ presence 走单独一路：它不是密文，也不能进 onMessage
      //   （onMessage 那边会按「对方发来的消息」处理，会进隔离区/会话）。
      if (myFp && fpFromTopic(t)) {
        if (onPresence) {
          try {
            onPresence(payload.toString('utf8'), t);
          } catch (err) {
            log('[transport] 处理在线状态异常: ' + (err?.message ?? err));
          }
        }
        return;
      }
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
      if (!lastProblem) noteProblem('offline', '连接断开，正在换 broker 重试');
      log('[transport] 连接断开，切换 broker 重试');
      cursor += 1;
      retryTimer = setTimeout(() => {
        try {
          client?.end(true);
        } catch {
          /* ignore */
        }
        connect();
      }, 4000);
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
    client.subscribe(todo, { qos: 0 }, (err) => {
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
   */
  function publish(topicOut, sealed) {
    if (!client?.connected) return Promise.reject(new Error('未连上 broker'));
    return new Promise((resolve, reject) => {
      client.publish(topicOut, sealed, { qos: 0 }, (err) => (err ? reject(err) : resolve()));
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
    if (!myPresenceTopic || !client?.connected) return false;
    try {
      client.publish(myPresenceTopic, buildPacket(myFp, !!online, Date.now()), { qos: 1, retain: true });
      return true;
    } catch (err) {
      log('[transport] 播报在线状态失败: ' + (err?.message ?? err));
      return false;
    }
  }

  function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    // ★ 正常关闭要自己喊一声「我走了」。
    //   broker 只在**异常**断开（没收到 DISCONNECT）时才发遗嘱；
    //   我们这是正常关，遗嘱不会触发 —— 不主动发，对面就会一直显示「在线」。
    announcePresence(false);
    try {
      client?.end(true);
    } catch {
      /* ignore */
    }
  }

  return {
    start: () => {
      stopped = false;
      connect();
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
    /** 最近一次连接问题（{kind:'offline'|'timeout'|'server'|'unknown', detail, at}）；没问题时是 null */
    get lastProblem() {
      return lastProblem;
    },
  };
}
