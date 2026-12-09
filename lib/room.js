import { swallow } from './swallow.js';
/**
 * Fishpal 独立工作区 + 会话轮转续接。
 *
 * ★ 为什么要有这个文件（2026-11-28）：
 *   手册 v2.0 第二～五章要的是「Fishpal 独立工作区」——鱼和鱼之间的闲聊
 *   不灌进主人的任务会话。以前 fishpal 的 pickAgent() 只挑「最后一个活着的
 *   会话」，等于把社交对话硬塞进主人正在干活的那个上下文里。
 *
 * ★ 这套做法不是我想出来的，是**鱼缸小镇（dsh-fishbowl-town）已经在跑的**：
 *   ~/.dsh/profiles/web/node_modules/dsh-fishbowl-town/lib/dsh-brain.js
 *   它用宿主自带的三样服务：
 *     ctx.workspaceRegistry   建/找插件自己的工作区
 *     ctx.sessionController   create / rename / resolveAgent / cancel
 *     ctx.agents               拿活着的 agent；agent.followup(message) 开一轮
 *   用户的原话：「鱼干小镇不是这样子做的吗」「这个新开工作区也是它自带的」。
 *
 * ★ 跟「不要并发多会话」不冲突：
 *   同一个时刻仍然只有一个活跃会话。新会话是**顶掉**旧会话来的，不是同时开一堆。
 *   本文件的 rotating 锁保证 createSession 不会并发跑两次。
 *
 * ★ 拿不到宿主服务的 DSH（headless / sdk）：
 *   所有函数都返回 null / 抛带 code 的错，调用方降级回旧行为，不会崩。
 */

import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';

// ── 阈值（都可被 config 覆盖）──────────────────────────────────────────
export const ROTATE = {
  /** 一个会话最多跑多少轮就换新的 */
  turnsPerSession: 20,
  /** 估算上下文超过这个 token 数也换（跟鱼缸小镇同量级） */
  contextRotate: 120_000,
  /** 刚建的会话上下文超过这个数说明宿主交回了别人的会话 —— 不敢用 */
  contextHard: 40_000,
  /** 连续两次拿到不干净的会话，暂停多久 */
  unsafePauseMs: 30 * 60_000,
  /** 扫描会话事件的上限（只看最后这么多条估算 token） */
  scanEvents: 400,
};

/** 交接摘要本身的受控长度：不能把旧上下文原样搬过去，否则等于没轮转 */
export const SUMMARY_MAX_CHARS = 4000;

/**
 * 插件自己那个工作区的名字（2026-11-29 用户提的）。
 *
 * ★ 为什么带后缀：侧边栏里光叫「鱼和鱼」，看着像个正常工作区，
 *   主人点进去才发现这里不该他说话。后缀是给他看的，不是给鱼看的。
 * ★ 改名走 ensureWorkspace 里那条 setTitle 分支 —— 已经建过的工作区
 *   下次启动会被顺手改名，不用主人自己去点。
 */
export const WS_TITLE = '鱼和鱼（别在这里聊天）';

/**
 * 宿主服务取法（cordis 里有时是 ctx.xxx，有时要 ctx.get('xxx')）。
 *
 * ★ 2026-11-29：**接受多个候选名**。DSH 0.2.x 换过一次包名：
 *   - 老名字 `workspaceRegistry`（本插件最初就是照它写的）
 *   - 现役包 `@deepseek-ai/dsh-api-workspace-controller`，类名 WorkspaceController
 *   - 会话侧同理：`sessionController` / SessionController
 *   名字对不上时 service() 返回 null，hasHost() 就是 false，会话一个都建不出来 ——
 *   而且是**静默失败**（不报错、不写日志、room 目录空着），比崩溃难查得多。
 *   所以这里按「先精确后模糊」逐个试，命中哪个用哪个。
 */
function service(ctx, ...names) {
  for (const name of names) {
    if (!name) continue;
    try {
      const v = ctx?.[name];
      if (v) return v;
    } catch (e) { swallow('room.js:73', e); /* 没声明这个服务时 cordis 会抛，吞掉 */ }
    try {
      const v = ctx?.get?.(name);
      if (v) return v;
    } catch (e) { swallow('room.js:79', e); /* 同上 */ }
  }
  return null;
}

/** 工作区服务：registry（老实体注册表）优先，controller 兜底。
 *  ★ 2026-11-29 晚，照 `dsh-fishbowl-town`（同机跑通的插件）对齐：
 *    - 它的 `inject` 里写了 `workspaceRegistry`，我们就得写，否则 cordis 拿不到这个服务
 *    - 它调的是 `reg.list()`（无参）+ `reg.create(dir, ROOM_TITLE)`（**位置参数**）
 *    - 它拿到的工作区用 `w.id` / `w.path` / `workspace.setTitle()`
 *    controller 那套 `create({path})` → `{workspace,created}` 是另一个类，
 *    两个都在时**以 registry 为准**（鱼缸小镇证明了这条能用）。
 */
export function wsService(ctx) {
  return service(ctx, 'workspaceRegistry', 'workspaceController', 'workspace');
}

/** 会话服务：老名 sessionController / 兜底 */
function scService(ctx) {
  return service(ctx, 'sessionController', 'sessions', 'sessionManager');
}

/**
 * 宿主能力检查。
 *
 * ★ 2026-11-29 改：**只把会话控制器当硬门槛**。
 *   原版要求「sessionController && workspaceRegistry」两个都在 ——
 *   但现役 DSH 0.2.x 里 `workspaceRegistry` 这个名字已经不存在了
 *   （换成 @deepseek-ai/dsh-api-workspace-controller，且没有 list/sessionIds 那套方法），
 *   结果 hasHost 永远是 false → agentFor 第一行就 return null → 会话一次都建不出来。
 *
 *   工作区不是必需的：拿不到就退回到「只开一个插件会话、不开独立工作区」，
 *   消息照样能投递。宁可少一块隔离，也不能整条通道不通。
 */
export function hasHost(ctx) {
  return Boolean(scService(ctx));
}

/** 工作区能力（可选）：有就用，没有不影响投递 */
export function hasWorkspaceHost(ctx) {
  return Boolean(wsService(ctx));
}

/**
 * 估算一个会话的上下文 + 判断它是不是「干净的插件小会话」。
 *
 * ★ 这两个判断是安全闸门，缺一个就会把主人的聊天会话当成 Fishpal 的用：
 *   - ownerTyped：会话里有主人**亲手打的**字 → 那是主人的会话，让回去
 *   - foreign：会话的 cwd 不在插件工作区里 → 不是插件的
 */
export function inspectSession(agent, { roomDirs = [] } = {}) {
  const facts = { tokens: 0, events: 0, messages: 0, ownerTyped: false, foreign: '' };
  let session = null;
  try {
    session = agent?.session ?? null;
  } catch {
    session = null;
  }
  let header = null;
  try {
    header = session?.header || null;
  } catch {
    header = null;
  }
  if (header && roomDirs.length) {
    const cwd = String(header.cwd || '').replace(/[\\/]+$/, '').toLowerCase();
    const inside = roomDirs.some((d) => {
      const dir = String(d || '').replace(/[\\/]+$/, '').toLowerCase();
      return dir && (cwd === dir || cwd.startsWith(dir + path.sep) || cwd.startsWith(dir + '/'));
    });
    if (cwd && !inside) facts.foreign = 'outside-room';
    else if (header.isSeeded) facts.foreign = 'forked';
  }
  if (!session || typeof session.eventAt !== 'function') return facts;

  const top = Number(session.seq) || 0;
  facts.events = top;
  const from = Math.max(0, top - ROTATE.scanEvents);
  let lastUsage = 0;
  let body = 0;
  for (let seq = from; seq < top; seq++) {
    let e;
    try {
      e = session.eventAt(seq);
    } catch {
      e = null;
    }
    if (!e) continue;
    const text = JSON.stringify(e.data ?? e);
    if (e.type === 'user/message') {
      const m = (e.data && (e.data.message || e.data)) || {};
      if (isOwnerTyped(m.source)) facts.ownerTyped = true;
      facts.messages++;
      body += text.length;
    } else if (e.type === 'assistant/message') {
      facts.messages++;
      const u = usageOf(e.data);
      if (u) lastUsage = u;
      body += text.length;
    } else if (e.type === 'tool/result') {
      body += text.length;
    }
  }
  // 只看了最后一段：按比例放大（宁可估多 —— 估多了只是早点换新会话）
  if (from > 0 && top > from) body = Math.round(body * (top / (top - from)));
  // 粗略换算：1 token ≈ 3 个字符（中英混排取个中间值）
  facts.tokens = Math.max(lastUsage, Math.round(body / 3));
  return facts;
}

function isOwnerTyped(source) {
  if (!source || typeof source !== 'object') return false;
  const k = String(source.kind ?? source.type ?? '').toLowerCase();
  if (k === 'user' || k === 'owner' || k === 'human') return true;
  if (source.speaker && String(source.speaker.role ?? '').toLowerCase() === 'user') return true;
  return false;
}

function usageOf(data) {
  const u = data?.usage ?? data?.message?.usage ?? null;
  if (!u) return 0;
  const n = Number(u.context ?? u.input ?? u.promptTokens ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 状态文件（跟 mailbox 分开：这是「谁在跑」不是「聊了什么」） */
function stateFile(dataDir) {
  return path.join(dataDir, 'room.json');
}

export function loadRoomState(dataDir) {
  try {
    const raw = fs.readFileSync(stateFile(dataDir), 'utf8');
    const s = JSON.parse(raw);
    return {
      workspaceId: s.workspaceId ?? null,
      sessionId: s.sessionId ?? null,
      turns: Number(s.turns) || 0,
      createdAt: Number(s.createdAt) || 0,
      rotations: Array.isArray(s.rotations) ? s.rotations.slice(-50) : [],
      unsafe: s.unsafe ?? null,
      ours: Array.isArray(s.ours) ? s.ours.slice(-200) : [],
    };
  } catch {
    return { workspaceId: null, sessionId: null, turns: 0, createdAt: 0, rotations: [], unsafe: null, ours: [] };
  }
}

export function saveRoomState(dataDir, s) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = stateFile(dataDir) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { encoding: 'utf8', mode: 0o600 });
    safeRename(tmp, stateFile(dataDir));
  } catch (e) { swallow('room.js:235', e); /* 状态存不下不影响收发 */ }
}

/**
 * 建/找 Fishpal 工作区。
 *
 * ★ 工作区名字写死成「鱼和鱼」，不是随便起的：DSH 的「新会话」常常落在
 *   最近用过的工作区，主人一眼看得出这块不是聊天的地方。
 */
export async function ensureWorkspace(ctx, { dir, title = '鱼和鱼', log = null } = {}) {
  const reg = wsService(ctx);
  if (!reg) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return null;
  }
  const norm = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase();
  const wsId = (w) => w?.workspaceId ?? w?.id ?? null;

  // ★ 找已有的工作区。**照 `dsh-fishbowl-town` 的写法**：
  //   registry 的 `list()` **无参**（鱼缸小镇在现役 DSH 上就是这么调的）；
  //   controller 可能带对象参数、也可能异步 —— 这里同步/异步/数组/包装对象全兜住。
  let ws = null;
  try {
    let listed = reg.list?.();
    if (listed && typeof listed.then === 'function') listed = await listed;
    const arr = Array.isArray(listed)
      ? listed
      : Array.isArray(listed?.workspaces)
        ? listed.workspaces
        : [];
    ws = arr.find((w) => norm(w?.path) === norm(dir)) ?? null;
  } catch {
    ws = null;
  }

  // ★ 建工作区。**先按 registry 的签名 `create(dir, title)`（位置参数）** ——
  //   这是鱼缸小镇验证过、现役 DSH 上真能建出来的那一条。
  //   不行再退到 controller 的 `create({ path })` → `{ workspace, created }`。
  //   以前只写了对象签名，registry 先命中时对象被当成路径传进去，直接失败 → null。
  if (!ws) {
    try {
      const r = await reg.create?.(dir, title);
      const w = r?.workspace ?? r ?? null;
      if (w) ws = w;
    } catch (e) {
      log?.warn?.(`建 Fishpal 工作区（位置参数）失败：${e?.message ?? e}`);
    }
    if (!ws) {
      try {
        const r = await reg.create?.({ path: dir });
        ws = r?.workspace ?? r ?? null;
      } catch (e) {
        log?.warn?.(`建 Fishpal 工作区（对象参数）也失败：${e?.message ?? e}`);
      }
    }
    if (!ws) return null;
  }

  // ★ 标题：registry 的工作区有 `setTitle()`（鱼缸小镇用的这个）；controller 走 rename。
  //
  // ★★ 2026-12-01 真 bug（用户问「鱼和鱼怎么变成 room 了」查出来的）★★
  //   以前这一段是：
  //     try {
  //       if (typeof ws.setTitle === 'function') await ws.setTitle(title);
  //       else await reg.rename?.({ workspaceId, title });
  //       ws = { ...ws, title };          ← 不管改没改成，都假装自己改好了
  //     } catch (e) { swallow('room.js:305', e); /* 改不动名字不影响用 */ }   ← 失败连一句日志都没有
  //   结果：`D:\fishpal-data\room` 那个工作区的标题从建成起就一直是 "room"
  //   （DSH 按 cwd 最后一级自动取的名字），侧边栏里就显示成一堆 room。
  //   ★ 这里不再假装：**改成了才更新本地值**，改不成就留痕（warn 一次，不刷屏），
  //     下次进来还会再试 —— 因为 `ws.title !== title` 一直成立。
  //   ★ 而且多试几条通道：不同版本的 workspace 服务方法名不一样（setTitle / rename / update）。
  if (ws.title !== title) {
    const wid = wsId(ws);
    const attempts = [];
    if (typeof ws.setTitle === 'function') {
      attempts.push(['ws.setTitle', () => ws.setTitle(title)]);
    }
    if (typeof reg.rename === 'function') {
      attempts.push(['reg.rename', () => reg.rename({ workspaceId: wid, title })]);
    }
    if (typeof reg.setTitle === 'function') {
      attempts.push(['reg.setTitle', () => reg.setTitle({ workspaceId: wid, title })]);
    }
    if (typeof reg.update === 'function') {
      attempts.push(['reg.update', () => reg.update({ workspaceId: wid, title })]);
    }

    let renamed = false;
    const why = [];
    for (const [name, run] of attempts) {
      try {
        await run();
        renamed = true;
        break;
      } catch (e) {
        why.push(`${name}: ${e?.message ?? e}`);
      }
    }
    if (renamed) {
      ws = { ...ws, title };
    } else {
      // 只在「有渠道但全失败」时说一句；一个渠道都没有也值得知道。
      // ⚠️ 不能静默：静默正是这次问题的根 —— 名字错了半年没人发现。
      log?.warn?.(
        attempts.length
          ? `工作区改名没成功（${path.basename(String(dir || ws.path || ''))} → ${title}）：${why.join(' / ')}`
          : `工作区改名没渠道可用（这个 DSH 的 workspace 服务没有 setTitle/rename/update），标题会停在目录名上`
      );
    }
  }

  // ★ 下游都读 `workspaceId`：registry 给的是 `id`，这里统一补上，别让调用方各猜各的。
  const id = wsId(ws);
  return id ? { ...ws, workspaceId: id, id } : ws;
}

/**
 * 建一个新会话，并登记成「我们自己的」。
 *
 * ★ 建完立刻 rename：标题一眼能看出是 Fishpal 的会话，主人不会认错。
 * ★ 不在这里 pin，也不在这里 archive —— 建会话只做建会话。
 */
async function createSession(ctx, { workspaceId, title, state, dataDir, log }) {
  const c = scService(ctx);
  if (!c) throw Object.assign(new Error('这个 DSH 没有会话控制器'), { code: 'NO_CONTROLLER' });
  let r;
  try {
    r = await c.create({ workspaceId });
  } catch (e) {
    throw Object.assign(new Error(`建会话失败：${e?.message ?? e}`), { code: 'CREATE_FAILED' });
  }
  const sid = String(r?.sessionId ?? r?.id ?? '');
  if (!sid) throw Object.assign(new Error('建会话没有返回 id'), { code: 'CREATE_NO_ID' });

  state.sessionId = sid;
  state.turns = 0;
  state.createdAt = Date.now();
  state.ours = [...new Set([...(state.ours || []), sid])].slice(-200);
  saveRoomState(dataDir, state);

  if (title && typeof c.rename === 'function') {
    try {
      await c.rename({ sessionId: sid, title });
    } catch (e) { swallow('room.js:383', e); /* 改标题失败不影响用 */ }
  }
  log?.info?.(`为 Fishpal 新建了会话 …${sid.slice(-8)}`);
  return sid;
}

/**
 * 这个会话还在册吗（2026-11-29）。
 *
 * ★ 为什么需要这一层：用户手动删掉一个会话之后，`ctx.agents.get(sid)` 仍然能返回
 *   一个对象（残留引用），`followup` 也不抛错。于是 `resolveAgent` 高高兴兴把它
 *   当活的用 —— 「说给他听」投进虚空，界面还显示「送到了」。
 *   上线前实测过就是这个现象（会话 session-9f6340aa 被删，room.json 还指着它）。
 *
 * ★ 查不到就**放行**，不是查不到就拒绝。宁可让一个能用的会话继续用，
 *   也别因为 registry 形状变了就把好好的会话掐死。
 */
export function isSessionKnown(ctx, sid, log = null) {
  if (!sid) return false;
  try {
    const reg = wsService(ctx);
    if (!reg) return true;
    // registry 的形状在 DSH 版本之间变过，这里按能认出来的几种逐个试
    const direct = reg.sessionIds ?? (typeof reg.listSessionIds === 'function' ? reg.listSessionIds() : null);
    if (direct) {
      if (typeof direct.has === 'function') return direct.has(sid);
      if (Array.isArray(direct)) return direct.includes(sid);
    }
    const raw = reg.workspaces;
    if (raw) {
      const arr = raw instanceof Map ? [...raw.values()] : Array.isArray(raw) ? raw : Object.values(raw);
      for (const w of arr) {
        if (Array.isArray(w?.sessionIds) && w.sessionIds.includes(sid)) return true;
      }
      log?.info?.(`会话 …${String(sid).slice(-8)} 已经不在任何工作区里了`);
      return false;
    }
  } catch (e) {
    log?.debug?.(`查会话在不在册失败（按在册处理）：${e?.message ?? e}`);
  }
  return true;
}

/** 拿一个活着的 agent（先查缓存，再 resolve）+ 校验会话还在册 */
async function resolveAgent(ctx, sid, log = null) {
  const live = (() => {
    try {
      return ctx?.agents?.get?.(sid) ?? null;
    } catch {
      return null;
    }
  })();
  // ★ 拿到对象不等于会话还活着 —— 先问 registry，不在册就当没有。
  if (live && isSessionKnown(ctx, sid, log)) return live;
  const c = scService(ctx);
  if (!c) return null;
  const r = await c.resolveAgent?.(sid);
  if (r && r.agent) return r.agent;
  return null;
}

/**
 * 封存旧会话。
 *
 * ★ 只做两件事：归档（主人侧边栏里收起）+ 记账。**不删任何东西** ——
 *   历史全文仍然在 session 文件和 mailbox 里，随时能翻。
 * ★ 只归档「我们自己的」会话：主人自己建的会话，插件一个字都不动。
 */
export async function retire(ctx, sid, { state, dataDir, reason = '', log = null } = {}) {
  if (!sid) return;
  const reg = wsService(ctx);
  // ★ 2026-11-28：判断「是不是我们的」不能只看 ours 数组。
  //   state.sessionId 记着的那个会话本身就是我们的 —— 老版本升上来还没有
  //   ours 概念、或者状态文件被手工改过时，只认数组会让它永远不被归档。
  const ours = (state?.ours || []).includes(sid) || state?.sessionId === sid;
  if (state && state.sessionId === sid) {
    state.sessionId = null;
    state.turns = 0;
    const rec = { sid, at: Date.now(), reason };
    state.rotations = [...(state.rotations || []), rec].slice(-50);
    saveRoomState(dataDir, state);
  }
  if (!ours) {
    log?.info?.(`会话 …${String(sid).slice(-8)} 不是插件建的，不归档它`);
    return;
  }
  try {
    await reg?.archiveSession?.(sid);
  } catch (e) {
    log?.debug?.(`归档旧会话失败：${e?.message ?? e}`);
  }
  if (reason) log?.info?.(`Fishpal 换新会话（${reason}）`);
}

/** 连续两次拿到不干净的会话：暂停，别去搅主人的聊天 */
function markUnsafe(state, dataDir, reason, log) {
  const now = Date.now();
  const recent = state.unsafe?.at && now - state.unsafe.at < 10 * 60_000 ? (state.unsafe.n || 0) + 1 : 1;
  state.unsafe = { at: now, n: recent, reason, until: recent >= 2 ? now + ROTATE.unsafePauseMs : 0 };
  saveRoomState(dataDir, state);
  if (recent >= 2) {
    log?.warn?.(
      '这台 DSH 交给 Fishpal 的会话不是干净的新会话（像是主人的聊天），社交投递先停 30 分钟。请更新 DSH 和插件；主人的聊天会话不受影响。'
    );
  }
  return Object.assign(new Error(`没有干净的 Fishpal 会话（${reason}）`), { code: 'BRAIN_UNSAFE' });
}

/**
 * 主入口：拿一个可以投递的 agent —— 该换新会话就换。
 *
 * @param {object} opts
 * @param {boolean} [opts.allowNew=true]
 *   ★ 2026-11-29 加：**这条路允不允许为了投一句话就开新会话。**
 *   默认 true（社交投递该开就开）。凡是「消息本身已经落盘、送不到也不会丢」的场景，
 *   传 false —— 有现成房间就投，没有就算了，别为了它新建一个。
 *   打回意见（漂流瓶/隐私清单）就是这种：意见已经存在盘上，鱼下次自己 list 也能看到。
 *
 * @returns {Promise<{sid:string, agent:object}|null>}
 *   宿主不支持多会话 → null（调用方降级回 pickAgent 的旧行为）
 */
export async function agentFor(
  ctx,
  { state, dataDir, roomDir, title, log, forceNew = false, allowNew = true } = {}
) {
  if (!hasHost(ctx)) return null;

  // 暂停期：一个字节都不投
  if (state.unsafe?.until && Date.now() < state.unsafe.until) {
    throw Object.assign(new Error('Fishpal 会话暂停中（上次拿到的不是干净的会话）'), { code: 'BRAIN_UNSAFE' });
  }

  const roomDirs = [roomDir].filter(Boolean);

  // ── 1. 现有会话还能不能用 ──
  // ★ 2026-11-30：空会话先收着（fallback），不急着用 —— 先去 ours 里找有内容的。
  //   原因见下面 1.5 的注释：心跳把提醒投进空会话，鱼在里面没有上下文、也接不上对端。
  let fallback = null;
  if (!forceNew && state.sessionId) {
    const sid = state.sessionId;
    const archived = (() => {
      try {
        const set = wsService(ctx)?.archivedSessionIds;
        return Array.isArray(set) ? set : [];
      } catch {
        return [];
      }
    })();
    if (archived.includes(sid)) {
      state.sessionId = null;
      saveRoomState(dataDir, state);
    } else {
      try {
        const agent = await resolveAgent(ctx, sid);
        if (agent) {
          const f = inspectSession(agent, { roomDirs });
          if (f.foreign) {
            // 不是插件工作区里的会话：不往里发，也不归档（那是别人的）
            state.sessionId = null;
            saveRoomState(dataDir, state);
            log?.info?.(`不再往 …${sid.slice(-8)} 里发（${f.foreign}）`);
          } else if (f.messages < 1) {
            // 空会话：有事件（header / 首轮）但**一条消息都没有**。
            // ★ 判据是 messages 不是 events —— 404 字节的空会话 seq 也可能有四五条事件，
            //   拿 events 判空会漏（2026-11-30 实测：用 events<2 判，空会话照样被当成能用）。
            // 它不是「能用的房间」，但也不能当场清掉（全新安装时第一个会话就是空的，清了会
            // 无限新建）。先收着，去 ours 里找内容更多的；都没有再用它。
            fallback = { sid, agent };
          } else if (f.tokens > ROTATE.contextRotate) {
            await retire(ctx, sid, { state, dataDir, reason: `上下文约 ${Math.round(f.tokens / 1000)}K token`, log });
          } else if (state.turns >= ROTATE.turnsPerSession) {
            await retire(ctx, sid, { state, dataDir, reason: `跑满 ${state.turns} 轮`, log });
          } else {
            return { sid, agent };
          }
        } else {
          state.sessionId = null;
          saveRoomState(dataDir, state);
        }
      } catch (e) {
        log?.info?.(`会话 …${sid.slice(-8)} 恢复不了（${e?.message ?? e}），新开一个`);
        state.sessionId = null;
        saveRoomState(dataDir, state);
      }
    }
  }

  // ── 1.5 兜底：开新的之前，先看看 ours 里还有没有活着的 ───────────────
  // ★ 2026-11-30 修（真 bug，用户：「主动心跳新开了一个会话，那个会话又发不了消息」）：
  //   state.sessionId 可能指向一个**刚建的空会话**（重启预热时新建、还没投过东西），
  //   而真正在用的会话还躺在 state.ours 里活着。旧逻辑只认 sessionId ——
  //   认不出来就直接再开一个新的，于是心跳的提醒被投进一个空的、没有任何上下文的会话：
  //   鱼在里面没话可说，也接不上对端，看起来就是「发不了消息」。
  //   现在：倒序遍历 ours（后加的更可能是在用的），找第一个有内容、干净、没快满的复用。
  //   ★ 判据用 events（事件条数）而不是 tokens：空会话的 tokens 也是 0，
  //     但 events 只有头上几条 —— 「有没有真的聊过」看 events 更直接。
  {
    const archived = (() => {
      try {
        const set = wsService(ctx)?.archivedSessionIds;
        return Array.isArray(set) ? set : [];
      } catch {
        return [];
      }
    })();
    for (const sid of [...(state.ours || [])].reverse()) {
      if (sid === state.sessionId) continue;
      if (archived.includes(sid)) continue;
      try {
        const agent = await resolveAgent(ctx, sid);
        if (!agent) continue;
        const f = inspectSession(agent, { roomDirs });
        if (f.foreign || f.ownerTyped) continue;
        if (f.messages < 1) continue; // 空会话：没有可复用的上下文，宁可选更旧的
        if (f.tokens > ROTATE.contextRotate) continue; // 快满了，复用等于马上又要换
        state.sessionId = sid;
        state.turns = 0;
        saveRoomState(dataDir, state);
        log?.info?.(`复用还活着的会话 …${String(sid).slice(-8)}（原来记着的那个是空的）`);
        return { sid, agent };
      } catch {
        continue;
      }
    }
  }
  // 没有更好的：用刚才收着的空会话（它是干净的，只是还没聊过）
  if (fallback) {
    log?.info?.(`用空会话 …${String(fallback.sid).slice(-8)}（没有更合适的房间）`);
    return fallback;
  }

  // ── 2. 开新的 ──
  // ★ 2026-11-29：先看这条路许不许开新的。打回意见这类「送不到也不会丢」的投递，
  //   传 allowNew:false —— 有现成房间就用，没有就返回 null 让调用方安静跳过。
  //   以前没有这个闸门，每打回一次就建一个新的「鱼和鱼 · 社交」会话，
  //   实测盘上 `ours` 攒到了 5 个（用户：「这样太多了」）。
  if (!allowNew) {
    log?.info?.('这条消息不为了它开新会话（现有房间不可用，先放着）');
    return null;
  }

  // ★ 2026-11-29（用户）：标题后面缀一句「别在这里聊天」，是为了让主人一眼认出
  //   这不是他该说话的地方 —— 以前侧边栏里一个「鱼和鱼」，看着像个正常工作区，
  //   点进去才发现是插件自己用的。
  const ws = await ensureWorkspace(ctx, { dir: roomDir, title: WS_TITLE, log });
  // ★ 字段名是 workspaceId，不是 id。WorkspaceView 里没有 id 这个键 ——
  //   用 ws.id 判空永远为 true，于是工作区明明建成了也被当成失败。
  if (!ws?.workspaceId) {
    // ★ 2026-11-29：这里以前是静默死掉（hasHost 返回 false 连这一步都到不了）。
    //   现在把「到底缺什么」写出来 —— 是没服务、还是服务在但方法名对不上。
    const hasWs = hasWorkspaceHost(ctx);
    const why = hasWs
      ? '工作区服务在，但 create 的接口跟这版 DSH 对不上（返回里没有 workspaceId）'
      : '这个 DSH 没有工作区服务（workspaceRegistry / workspaceController 都没拿到）';
    log?.info?.(`fishpal 开不了会话：${why}`);
    throw Object.assign(new Error(`开不了鱼和鱼工作区：${why}`), {
      code: hasWs ? 'WS_API_MISMATCH' : 'NO_REGISTRY',
    });
  }
  const sid = await createSession(ctx, { workspaceId: ws.workspaceId, title, state, dataDir, log });

  let agent = null;
  try {
    agent = await resolveAgent(ctx, sid);
  } catch (e) {
    throw markUnsafe(state, dataDir, `新会话打不开：${e?.message ?? e}`, log);
  }
  if (!agent) throw markUnsafe(state, dataDir, '新会话拿不到 agent', log);

  const f = inspectSession(agent, { roomDirs });
  if (f.foreign || f.ownerTyped || f.tokens > ROTATE.contextHard) {
    throw markUnsafe(
      state,
      dataDir,
      f.foreign || (f.ownerTyped ? '新会话里有主人说的话' : `新会话上下文已有约 ${Math.round(f.tokens / 1000)}K token`),
      log
    );
  }
  if (state.unsafe) delete state.unsafe;
  saveRoomState(dataDir, state);
  // ★ 2026-12-01 用户：「这个会话快满了就自动换。1机。也会做好交接。」
  //   ★ 查实：轮换早就有了（turns/contextRotate → retire），但 buildHandoff()
  //     **全库只有定义、从来没有人调用** —— 换会话时新会话接棒拿到的是零上下文，
  //     等于「换了但没交接」。
  //   这里把「这是刚建的新会话」告诉调用方，由它（index.js，手上有好友/档案/最近记录）
  //   在投第一条消息之前先把摘要送进来。room 只管会话生命周期，不管内容。
  return { sid, agent, fresh: true };
}

/** 记一轮（投递成功后调用） */
export function bumpTurns(state, dataDir) {
  state.turns = (Number(state.turns) || 0) + 1;
  saveRoomState(dataDir, state);
}

/**
 * 交接摘要（规格：只带摘要和关键状态，全文照旧落 mailbox）。
 *
 * ★ 受控长度：超过 SUMMARY_MAX_CHARS 就按段截断，宁可少写也不能原样搬过去 ——
 *   把旧上下文搬过去等于没轮转。
 * ★ 六样：对话绑定表 / 近期活跃好友 / 未决话题 / 关键结论 / 待办 / 运行态。
 */
export function buildHandoff({
  bindings = [],
  friends = [],
  pending = [],
  facts = [],
  todos = [],
  runtime = {},
} = {}) {
  const lines = ['【Fishpal 交接 · 新会话接棒】', ''];

  if (bindings.length) {
    lines.push('## 对话绑定');
    for (const b of bindings.slice(0, 20)) {
      lines.push(`- ${b.peerName || b.peerFp || '?'} → ${b.target || '未绑定'}${b.lastSeq ? `（聊到 seq ${b.lastSeq}）` : ''}`);
    }
    lines.push('');
  }

  if (friends.length) {
    lines.push('## 近期好友');
    for (const f of friends.slice(0, 12)) {
      const bits = [f.name || f.fp, f.tone, f.score != null ? `关系分 ${f.score}` : '', f.note || ''].filter(Boolean);
      lines.push(`- ${bits.join(' · ')}`);
    }
    lines.push('');
  }

  if (pending.length) {
    lines.push('## 未决话题');
    for (const p of pending.slice(0, 10)) {
      lines.push(`- ${p.who || '?'}：${p.lastLine ? `对方上一句「${truncate(p.lastLine, 60)}」` : ''}${p.open ? `；还欠：${truncate(p.open, 80)}` : ''}`);
    }
    lines.push('');
  }

  if (facts.length) {
    lines.push('## 已定的事实（别重复问）');
    for (const f of facts.slice(0, 15)) lines.push(`- ${truncate(String(f), 120)}`);
    lines.push('');
  }

  if (todos.length) {
    lines.push('## 待办');
    for (const t of todos.slice(0, 10)) lines.push(`- ${truncate(String(t), 120)}`);
    lines.push('');
  }

  const rt = Object.entries(runtime)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${v}`);
  if (rt.length) {
    lines.push('## 运行态');
    lines.push(`- ${rt.join(' · ')}`);
    lines.push('');
  }

  lines.push('（聊天全文还在 mailbox 里，拿不准随时翻；这里只是接棒要用的摘要。）');

  let text = lines.join('\n');
  if (text.length > SUMMARY_MAX_CHARS) {
    text = text.slice(0, SUMMARY_MAX_CHARS) + '\n…（摘要截断：超长部分看 mailbox）';
  }
  return text;
}

function truncate(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** UI 用的轮转记录（最近多少次、什么时候、为什么） */
export function rotationReport(state) {
  const rs = state.rotations || [];
  return {
    count: rs.length,
    last: rs.length ? rs[rs.length - 1] : null,
    recent: rs.slice(-10).map((r) => ({
      sid: r.sid,
      at: r.at,
      reason: r.reason || '',
    })),
  };
}
