/**
 * fishpal 收发核心
 *
 * 发送链（规格 12.1 硬顺序）：
 *   build → sign → seal(AAD=channel|from|seq) → 装信封 → publish → (可靠消息) 进 outbox
 *
 * 接收链（规格 12.1 硬顺序）：
 *   限流 → 拆信封 → 算 AAD → 解密 → 结构校验 → 验签 → 时间窗 → nonce 去重 → 路由
 *
 * ★ 封包格式（规格没写死，这里定）：
 *     <headerB64url>.<sealed>
 *     header = { from, seq }   —— 明文，因为 AAD 需要它
 *   AAD 覆盖 header，所以篡改 from/seq 会让解密直接失败。
 *
 * ★ 三件规格要求、之前在类型表里"有名字没实现"的东西，这一版补上：
 *   ① 前向保密：AES 密钥按天派生（hkdf info 掺 epoch），跨零点双钥兼容
 *   ② outbox + ack：可靠消息发出去没人确认就指数退避重发，最多 5 次
 *   ③ 限流：一分钟超过 30 条直接拒，先挡住刷屏再谈内容
 */
import { deriveSharedKey, sasCode, seal, open, signPayload, verifyPayload } from './crypto.js';
import * as P from './protocol.js';
import * as state from './state.js';
// ★ 2026-12-04（E1/E2/E4/E5）：outbox 从「闭包里一个数组」改成独立模块。
//   原来那份没有条数上限、没有超时淘汰、只活在内存（重启即丢）——
//   而它管的恰恰是「发出去了但还没人确认」的消息，最该活过重启的那种。
import { createOutbox, createOutboxFile } from './outbox.js';
import { HOME } from './home.js';

export function channelOf(myFp, peerFp) {
  return P.channelHash(myFp, peerFp);
}

export function topicOf(channel) {
  return `fishpal/${channel}`;
}

/** 装信封：明文头 + 密文 */
export function packEnvelope(m, key, channel) {
  const header = Buffer.from(JSON.stringify({ from: m.from, seq: m.seq }), 'utf8').toString('base64url');
  const aad = `${channel}|${m.from}|${m.seq}`;
  const sealed = seal(JSON.stringify(m), key, aad);
  return `${header}.${sealed}`;
}

/** 拆信封：拿回 header 计算 AAD，再解密。任何一步不对都抛出带错误码的异常。 */
export function unpackEnvelope(raw, key, channel) {
  if (typeof raw !== 'string') throw fail(P.ERR.AAD_MISMATCH, '不是字符串');
  const dot = raw.indexOf('.');
  if (dot <= 0) throw fail(P.ERR.AAD_MISMATCH, '信封格式不对');
  let header;
  try {
    header = JSON.parse(Buffer.from(raw.slice(0, dot), 'base64url').toString('utf8'));
  } catch {
    throw fail(P.ERR.AAD_MISMATCH, '明文头解析失败');
  }
  if (!header?.from || !Number.isInteger(header?.seq)) throw fail(P.ERR.AAD_MISMATCH, '头字段缺失');
  const aad = `${channel}|${header.from}|${header.seq}`;
  try {
    return JSON.parse(open(raw.slice(dot + 1), key, aad));
  } catch (err) {
    throw fail(P.ERR.AAD_MISMATCH, err?.message ?? '解密失败');
  }
}

function fail(code, detail) {
  const e = new Error(`${code}: ${detail}`);
  e.code = code;
  e.detail = detail;
  return e;
}

// ── 常量 ─────────────────────────────────────────────────────────────────
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 30;
const OUTBOX_MAX_ATTEMPTS = 5;
const OUTBOX_BASE_DELAY_MS = 5_000;

/**
 * 建一个「对这个人的通信端」。
 *
 * ★ 2026-11-28：从「只认 cfg 里那一个」改成「可以明确指定是谁」——
 *   多好友时一个人一个 peer 实例，各自一条 channel / 一套密钥。
 *   不传 peerFp 时退回 cfg（老调用点不用改）。
 */
export function createPeer({ cfg, identity, transport, peerFp, peerSigningPub, peerExchangePub, log = () => {} }) {
  const fp = peerFp || cfg.peerFp;
  const signingPub = peerSigningPub || cfg.peerSigningPub;
  const exchangePub = peerExchangePub || cfg.peerExchangePub;

  if (!fp) throw new Error('fishpal 还没配对：缺 peerFp');
  if (!signingPub) throw new Error('fishpal 还没配对：缺 peerSigningPub');
  if (!exchangePub) throw new Error('fishpal 还没配对：缺 peerExchangePub');

  const channel = channelOf(identity.id, fp);
  const topic = topicOf(channel);

  // 基础密钥（不带 epoch）：算 SAS 用。SAS 必须稳定，否则每天变一次没法核对。
  const baseKey = deriveSharedKey(identity.exchange.privateKey, exchangePub);
  const sas = sasCode(baseKey);

  // 按天的子密钥：今天 + 昨天（跨零点那几分钟两边可能不在同一天，双钥兜住）
  let epoch = null;
  let keyToday = null;
  let keyYesterday = null;

  function refreshKeys(now = new Date()) {
    const today = P.epochOf(now);
    if (epoch === today) return false;
    epoch = today;
    keyToday = deriveSharedKey(identity.exchange.privateKey, exchangePub, today);
    const y = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    keyYesterday = deriveSharedKey(identity.exchange.privateKey, exchangePub, P.epochOf(y));
    log(`消息密钥已轮换到 ${today}`);
    return true;
  }
  refreshKeys();

  // ── 限流 ────────────────────────────────────────────────────────────────
  const rate = { winStart: Date.now(), count: 0, dropped: 0 };

  function withinRate(nowMs) {
    if (nowMs - rate.winStart >= RATE_WINDOW_MS) {
      rate.winStart = nowMs;
      rate.count = 0;
    }
    rate.count += 1;
    if (rate.count > RATE_MAX) {
      rate.dropped += 1;
      return false;
    }
    return true;
  }

  // ── outbox ──────────────────────────────────────────────────────────────
  // ★ 2026-12-04（E1~E5）：换成独立模块 + 落盘。
  //   旧版是一个裸数组：没有条数上限、没有超时、重启就丢。
  //   它管的恰恰是「发出去了还没人确认」——最该活过重启的那类消息。
  //   落盘文件放 HOME 下（跟 state.json 同一层，别塞进 DATA —— 那是 mailbox 专用的）。
  const outboxFile = createOutboxFile(`${HOME}/outbox.json`);
  const outbox = createOutbox({ persist: outboxFile.write });
  // 启动时把上次没发完的捞回来
  const restoredOutbox = outbox.restore(outboxFile.read());
  if (restoredOutbox) log(`outbox 从磁盘恢复 ${restoredOutbox} 条待确认消息`);

  function enqueue(m) {
    if (!P.RELIABLE_TYPES.has(m.type)) return;
    const r = outbox.add(m);
    // ★ 塞不进去要出声 —— 静默丢一条可靠消息，对面就是永远没收到，
    //   而这边以为发了（跟「投递失败写成已排队」是同一类静默降级）。
    if (!r.ok) log(`⚠️ 这条进不了待确认队列（${r.reason}）：${m.type} ${String(m.id).slice(0, 10)}`);
  }

  function dropAcked(ackId) {
    return outbox.ack(ackId);
  }

  async function publish(m) {
    await transport.publish(topic, packEnvelope(m, keyToday, channel));
  }

  function buildMessage({ type, text = '', threadId = null, replyTo = null, context = null, interrupt = false, origin = null, nick = null }) {
    const seq = state.nextSeq();
    // ★ 2026-12-04（H1 发送侧，方案 C：全局默认 + 单封可改）：
    //   单封传了 nick 就用它，没传就用配置里的全局默认（cfg.replyNick）。
    //   两个都空就是 null —— 老行为，对面照旧按本地备注显示。
    const fromName = nick ?? cfg.replyNick ?? null;
    const m = P.newMessage({ type, from: identity.id, text, seq, threadId, replyTo, context, interrupt, origin, fromName });
    m.signature = signPayload(P.signingInput(m), identity.signing.privateKey);
    return m;
  }

  /**
   * 发一条。返回消息本体（含 seq 与签名）。
   * 可靠类消息（question/answer/handoff/handoff_result）自动进 outbox 等 ack。
   */
  async function send(args) {
    refreshKeys();
    const m = buildMessage(args);
    await publish(m);
    enqueue(m);
    // ack 是协议内部的回执，不进 mailbox（否则历史里全是它）
    if (m.type !== 'ack') {
      try {
        state.appendMessage({ direction: 'out', message: m, peerFp: fp });
      } catch {
        /* 存档失败不该挡住发信 */
      }
    }
    return m;
  }

  /**
   * 重发到期未确认的消息。由外部定时调用（index.js 里每 15 秒一次）。
   * 指数退避：5s → 10s → 20s → 40s → 80s，5 次还没 ack 就放弃并告知。
   *
   * ★ 2026-12-04（E1/E2/E4）：超时淘汰和「该发了」由 outbox.due() 一趟算完，
   *   这里只负责真去发、发完调 bump 更新退避时间。
   */
  async function retryOutbox(nowMs = Date.now()) {
    const due = outbox.due(nowMs);
    if (!due.length) {
      // 没有该发的，但 due() 可能刚淘汰了一批过期的 —— 那些已经记进 failed 了
      const f = outbox.stats();
      return { resent: 0, dropped: f.expired + (f.failed || 0) > 0 ? 0 : 0 };
    }
    refreshKeys();
    let resent = 0;
    let dropped = 0;
    for (const entry of due) {
      try {
        await publish(entry.message);
        outbox.bump(entry, nowMs);
        resent += 1;
      } catch (err) {
        // ★ 发不出去不涨 attempts —— 那不是「对面没回音」，是「根本没发出去」。
        //   以前这里不区分，断网 5 次就把消息判死，网络回来也不会再试。
        dropped += 1;
        log(`重发失败 ${entry.id}：${err?.message ?? err}`);
      }
    }
    return { resent, dropped };
  }

  /**
   * 处理一条入站密文。
   * 返回 {ok, message, code, detail, suspicious, hits, ack}
   * 这个函数不碰 Agent —— 只管密码学与协议，路由交给调用方。
   */
  function receive(raw, { nowMs = Date.now() } = {}) {
    // ① 限流（先挡量，再谈内容）
    if (!withinRate(nowMs)) {
      return { ok: false, code: 'E_RATE_LIMIT', detail: `一分钟超过 ${RATE_MAX} 条` };
    }

    refreshKeys(new Date(nowMs));

    // ② 解密（先今天的钥匙，失败再试昨天的 —— 跨零点那会儿两边可能差一天）
    let m;
    let firstErr;
    try {
      m = unpackEnvelope(raw, keyToday, channel);
    } catch (err) {
      firstErr = err;
      try {
        m = unpackEnvelope(raw, keyYesterday, channel);
      } catch {
        return { ok: false, code: P.ERR.AAD_MISMATCH, detail: firstErr.detail ?? '解密失败' };
      }
    }

    // ③ 结构校验
    const struct = P.validateStructure(m);
    if (!struct.ok) return { ok: false, code: struct.code, detail: struct.detail };

    // ④ 只收对面发来的
    //   ★ 2026-11-28：MQTT 会把自己 publish 的消息也推回来（自己也订阅了这个 topic）。
    //     以前这里只判断「不是对面」就报错，于是每发一条消息，自己就先拒收自己一条，
    //     stats.rejected / lastProblem 全被自己的回声污染（实测：发完 seq=19，
    //     状态里躺着一条 E_BAD_SIGNATURE，来源写的是我自己的 fp）。
    //     现在分三种：自己的回声 → 静默丢弃；对面 → 放行；其余 → 冒充，照旧报错。
    //   ★ 另外这里必须用 fp（这个 peer 自己的），不能用 cfg.peerFp —— 多好友时
    //     cfg.peerFp 只是「主好友」那一个，别的好友发来的会被误判成冒充。
    if (m.from === identity.id) {
      return { ok: false, code: 'E_SELF_ECHO', detail: '自己发出的回声', silent: true };
    }
    if (m.from !== fp) {
      return { ok: false, code: P.ERR.BAD_SIGNATURE, detail: `来源不是已配对的对端：${m.from}` };
    }

    // ⑤ 验签
    //   ★ 这里必须用这个 peer 自己的 signingPub，不能用 cfg.peerSigningPub ——
    //     多好友时 cfg 里只有「主好友」那把，第二位好友发来的会一律验签失败。
    if (!m.signature || !verifyPayload(P.signingInput(m), m.signature, signingPub)) {
      return { ok: false, code: P.ERR.BAD_SIGNATURE, detail: '验签失败' };
    }

    // ⑥ 时间窗
    const ts = P.validateTimestamp(m, nowMs);
    if (!ts.ok) return { ok: false, code: ts.code, detail: ts.detail };

    // ⑦ nonce / id 去重
    if (!state.markSeen({ id: m.id, nonce: m.nonce })) {
      // ★ 2026-11-29 修：**重复消息也要回 ack**。
      //   以前这里直接 return，跳过了 ⑨ 的自动 ack —— 于是：对面发一条，我收到了、
      //   ack 却在路上丢了 → 对面按 5/10/20/40/80 秒重发最多 5 次（全在 5 分钟时间窗内）
      //   → 每次都被判重复、每次都不回 ack → 对面 outbox 放弃并报「对面可能不在」，
      //   而实际上我一条都没漏。**对方以为丢包，我这边以为没事。**
      //   补一条 ack 成本是零（还没解密、还没进模型），换来的是对面 outbox 能划掉。
      if (P.RELIABLE_TYPES.has(m.type)) {
        send({ type: 'ack', replyTo: m.id }).catch((err) => {
          log(`重复消息补回 ack 失败 ${m.id}：${err?.message ?? err}`);
        });
      }
      return { ok: false, code: P.ERR.MSG_DUPLICATE, detail: `重复消息 ${m.id}` };
    }

    // ⑧ ack：只代表"对面收到了"，不进模型、不进 mailbox
    if (m.type === 'ack') {
      dropAcked(m.reply_to);
      return { ok: true, ack: true, message: m };
    }

    // ⑨ 可靠消息：自动回一条 ack，让对面把 outbox 里那一条划掉
    if (P.RELIABLE_TYPES.has(m.type)) {
      send({ type: 'ack', replyTo: m.id }).catch((err) => {
        log(`回 ack 失败 ${m.id}：${err?.message ?? err}`);
      });
    }

    try {
      // ★ 漂流瓶 / 单条回信：落 mailbox 只作快照（日志、举报、回溯用），
      //   **不进任何好友会话**（peerFp = null）——
      //   临时通道不该在好友对话里长出一条看起来像聊天的记录。
      const isTempChannel = m.type === 'bottle' || m.type === 'bottle_reply';
      state.appendMessage({ direction: 'in', message: m, peerFp: isTempChannel ? null : fp });
    } catch {
      /* 存档失败不该挡住收信 */
    }

    // ⑩ 方向性风险（只对 answer / handoff_result / steer）
    const risk = P.checkDirectionalRisk(m);

    return { ok: true, message: m, suspicious: risk.suspicious, hits: risk.hits };
  }

  return {
    channel,
    topic,
    sas,
    /** 当前日期的消息密钥（测试与诊断用；不带 epoch 的基础钥不暴露） */
    key: keyToday,
    send,
    receive,
    retryOutbox,
    /**
     * 待发消息的逐条明细（规格 11.5 消息状态机用）。
     *
     * ★ 只暴露「还在等 ack」的那些，不编造「已送达」——
     *   收到 ack 的已经从 outbox 里删掉了，这里查不到；界面那边据此分开说
     *   「还在等」和「没在等」，而不是笼统标一个绿色的「已送达」骗人。
     */
    outboxDetail: () =>
      outbox.entries.map((e) => ({
        id: e.id,
        attempts: e.attempts,
        nextAt: e.nextAt,
        nextInMs: Math.max(0, e.nextAt - Date.now()),
        maxAttempts: OUTBOX_MAX_ATTEMPTS,
        type: e.type ?? '',
      })),
    /** 诊断用：当前 epoch、outbox 深度、限流丢了几条 */
    stats: () => {
      const o = outbox.stats();
      return {
        epoch,
        outbox: o.pending,
        acked: o.acked,
        rateDropped: rate.dropped,
        // ★ 2026-12-04（E2/E4）：这几个是新漏掉的账 —— 以前「扔了多少」根本看不见
        expired: o.expired,
        rejected: o.rejected,
        droppedByCap: o.droppedByCap,
        failed: o.failed,
      };
    },
    /** 最近被放弃的消息（E4）—— 状态页能说出「哪几条、为什么没送到」 */
    failedEntries: () => outbox.failedEntries,
  };
}
