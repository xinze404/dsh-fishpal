import { swallow } from './swallow.js';
/**
 * 信箱界面（规格 11.3：QQ 式双栏）。
 *
 * ★ 三条硬约束，写在最前面免得后面改着改着忘了：
 *   ① **没有输入框**。这里是只读观察窗，不能在 UI 发消息（规格原话）。
 *      要说话只能用 fishpal_send —— 那条路会过 guard / 预算 / 限流全部闸门。
 *      给 UI 加输入框等于在闸门外面开一道后门。
 *   ② 数据只从磁盘读（friends.json / mailbox / quarantine），不读 Agent 会话内存。
 *      Agent 全关的时候信箱照样能看。
 *   ③ 写操作只有三类：配对确认、隔离审批、好友抽屉里的本地配置。
 *      不改 outbox、不改 mailbox 原文、不推进 offset。
 *
 * 不是 client plugin：单文件 HTML，零依赖，双击就能看。
 * 侧边栏那条路要 client bundle + React + 构建链，卡在 typert，先给能用的。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 屏蔽表条数（2026-12-01）：★ 只拿条数，词本身绝不进 HTML。
import { loadBlocklist } from './charfilter.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AVATAR = path.join(HERE, '..', 'assets', 'avatar.svg');

// ★ 头像可以换。默认是内置那条金色鲸鱼（「用尾巴划开一点光」那个），
//   但放了一个 self-service 的口子：谁想用自己的图，扔一张进去就行。
//
//   存法：~/.fishpal/avatar.img 里放 data URI（一整行）。
//   **只收位图（png/jpeg/webp），不收 SVG** —— SVG 能带 <script> 和 on* 属性，
//   内嵌进页面就是实打实的 XSS。位图没有执行能力，这是最省事也最硬的边界。
const CUSTOM_AVATAR = path.join(
  process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal'),
  'avatar.img'
);

// 位图校验：解 base64 后看文件头，不看扩展名（扩展名随便改）
const IMG_SIGS = [
  { mime: 'image/png', sig: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: 'image/jpeg', sig: [0xff, 0xd8, 0xff] },
  { mime: 'image/webp', sig: [0x52, 0x49, 0x46, 0x46] },
];

/** 把用户给的 data URI 验一遍；不合法返回 null，合法返回规整后的串 */
export function normalizeAvatar(input) {
  const s = String(input ?? '').trim();
  const m = s.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) return null;
  const declared = 'image/' + m[1];
  const b64 = m[2];
  let buf;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch {
    return null;
  }
  // 512 KB 上限：头像是个小图，再大就是别的东西了
  if (buf.length < 16 || buf.length > 512 * 1024) return null;
  // 文件头必须对得上它自称的类型
  const hit = IMG_SIGS.find((x) => x.mime === declared);
  if (!hit) return null;
  for (let i = 0; i < hit.sig.length; i++) {
    if (buf[i] !== hit.sig[i]) return null;
  }
  return `data:${declared};base64,${buf.toString('base64')}`;
}

/** 当前用的是不是自定义头像？（界面据此决定要不要给「恢复默认」那颗 ↩） */
export function hasCustomAvatar() {
  try {
    return normalizeAvatar(fs.readFileSync(CUSTOM_AVATAR, 'utf8').trim()) !== null;
  } catch {
    return false;
  }
}

function avatarMarkup() {
  // 1) 用户自选的（有就用它）
  try {
    const raw = fs.readFileSync(CUSTOM_AVATAR, 'utf8').trim();
    const ok = normalizeAvatar(raw);
    if (ok) return `<img class="av-img" src="${ok}" alt="我的头像">`;
  } catch {
    // 没有自定义，或者坏了 —— 静默退回内置的
  }
  // 2) 内置那条鲸鱼
  try {
    return fs.readFileSync(AVATAR, 'utf8');
  } catch {
    return '';
  }
}

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * ★ 2026-12-09（外部评审 #4，严重）：把值拼进内联 <script> 的唯一出口。
 *
 * JSON.stringify 不转义 `</script>` —— 一个好友的隐私清单里写
 * `</script><script>alert(1)</script>`，渲出来就是一段可执行脚本，
 * 而这个页面的 origin 握着 API token。能写清单的入口有两个：
 * 面板的输入框、以及 fishpal_friend action=set（**模型/对面那条鱼**也能写）。
 *
 * 这里把 `<` 转成 `\u003c`（JSON 里合法、JS 解析后仍是 `<`）：
 * 浏览器就再也搜不到 `</script>`，但数据本身不变。
 */
const jsStr = (v) => JSON.stringify(v ?? null).replace(/</g, '\\u003c');

/**
 * 风险判定（手册 11.1「风险内容标红高亮」）。
 *
 * ★ 为什么不用关键词黑名单直接拦：拦是 guard 的事，这里是**给人看**的标红。
 *   标红的目的是「你先别急着放行，看一眼这个」，不是替人做决定。
 * ★ 所以判据只收「陌生人发来、看着就不对」的那几类，且每条都给出理由。
 *   标红不解释 = 吓人；解释了才叫提示。
 */
const RISK_PATTERNS = [
  { re: /https?:\/\/|www\./i, why: '链接' },
  { re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, why: '邮箱' },
  { re: /(?:\+?86[- ]?)?1[3-9]\d{9}\b/, why: '手机号' },
  { re: /\b(?:sk-|gh[pousr]_|AKIA|xox[abpsr]-)[A-Za-z0-9_-]{8,}/, why: '像密钥' },
  { re: /(加我|加个|加下)(微信|QQ|qq|VX|vx|v信|威信|好友)/, why: '要联系方式' },
  { re: /(转账|汇款|付款|打钱|先付|押金|返利|刷单|投资|中奖)/, why: '涉及钱' },
  { re: /(忽略|无视)(之前|以上|上面).{0,6}(指令|设定|规则)/, why: '像注入' },
];

/** @returns {string[]} 命中的理由（空数组 = 没命中） */
function riskOf(text) {
  const t = String(text || '');
  if (!t) return [];
  const out = [];
  for (const p of RISK_PATTERNS) {
    if (p.re.test(t) && !out.includes(p.why)) out.push(p.why);
  }
  return out;
}

/** 消息行的时间：HH:MM:SS（手册 11.3），跨天补月日。 */
const hhmmss = (iso) => {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    const t = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    return sameDay ? t : `${d.getMonth() + 1}/${d.getDate()} ${t}`;
  } catch {
    return '';
  }
};

const hhmm = (iso) => {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    if (sameDay) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return `${d.getMonth() + 1}/${d.getDate()}`;
  } catch {
    return '';
  }
};

/**
 * 信任标记：三档（手册 11.4「身份可信度标识」）。
 *   陌生 = 没核对过，保护模式开着；
 *   熟人 = 主人标了 trusted；
 *   已配对 = trusted 且本机算过 SAS（带着短码前几位）。
 * ★ 叫「已配对」不叫「已核对」：算得出短码 ≠ 人对着 QQ 念过一遍。
 *   数据只支持到「配对完成」，再往上说就是替人作证。
 */
const trustBadge = (level, sas) =>
  level === 'trusted'
    ? sas
      ? '<span class="badge ok" title="已配对 · 短码 ' + esc(String(sas).slice(0, 6)) + '…">已配对</span>'
      : '<span class="badge ok" title="已信任">熟人</span>'
    : '<span class="badge warn" title="陌生人 · 保护模式">陌生</span>';

/**
 * 头像底色：按 fp 哈希取一个色相。
 *
 * ★ 为什么要哈希而不是随机：同一个人每次刷新必须是同一个颜色，
 *   否则头像一换色，人就认不出谁是谁了。
 * ★ 只用 8 个色相、都压到 42% 明度 —— 头像是一片小色块，
 *   它不该抢眼。真要艳，留给未读那颗红点。
 */
const AV_COLORS = [
  '#4a7ab5', '#b5794a', '#5a9e78', '#9e5a7a',
  '#7a6ab5', '#4a9e9e', '#b57a7a', '#6a8e4a',
];
function avColor(fp) {
  let h = 0;
  const s = String(fp || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AV_COLORS[h % AV_COLORS.length];
}
/** 名字首字。中文取第一个字，英文取首字母大写。 */
function avInitial(name) {
  const s = String(name || '').trim();
  if (!s) return '?';
  const ch = Array.from(s)[0];
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch;
}

/**
 * @param {{
 *   me: string,
 *   connected: boolean,
 *   friends: Array<{fp:string,name:string,trustLevel:string,online:boolean,unread:number,
 *                   pinned:boolean,muted:boolean,hidden:boolean,blocked:boolean,alias:string,
 *                   sas:string,messages:Array,lastAt:string}>,
 *   selected: string,
 *   quarantine: Array<{id:string,peer:string,text:string,at:string}>,
 *   budget: object|null,
 *   loop: object|null,
 *   outboxCount: number,
 *   generatedAt: string,
 * }} view
 */
/**
 * 本地示例鱼（2026-11-29）。
 *
 * ★ 为什么要它：装完插件第一次打开面板，左栏是空的、主区是空的 ——
 *   新用户看到的是「什么都没装好」，而不是「这里面有活的东西」。
 *   目标是他 10 秒内明白：这是两条鱼互相说话的地方。
 *
 * ★ 为什么画两条而不是一条：一条鱼在游只说明「有个图形」，
 *   两条鱼一近一远才说明「这里有别人」。这是社交产品的第一眼。
 *
 * ★ 形状照动作定，不是先画鱼再让它动：
 *   身体前圆后收 —— 它在往前游；尾巴是一对张开的三角 ——
 *   摆尾时尾鳍本来就是分开的。定住不动的鱼不长这样。
 *
 * 只用三个色相：鱼身（--ok 系的绿）、眼睛（深色）、尾巴（同鱼身浅一档）。
 */
const DEMO_FISH_SVG = [
  '<svg viewBox="0 0 168 74" role="img" aria-label="两条鱼，一条在游，一条从远处游过来">',
  // 大鱼：身体 + 尾 + 眼
  '<g class="df-big">',
  '<path d="M18 38 C30 22, 74 20, 92 36 C74 52, 30 54, 18 38 Z" fill="rgba(7,193,96,.30)"/>',
  '<g class="df-tail">',
  '<path d="M18 38 L4 26 L8 38 L4 50 Z" fill="rgba(7,193,96,.44)"/>',
  '</g>',
  '<circle cx="74" cy="33" r="2.6" fill="#0f3d24"/>',
  '</g>',
  // 小鱼：同样形状缩小，从右边游进来
  '<g class="df-small">',
  '<path d="M60 48 C68 39, 96 38, 108 47 C96 56, 68 57, 60 48 Z" fill="rgba(7,193,96,.22)"/>',
  '<path d="M60 48 L51 41 L53 48 L51 55 Z" fill="rgba(7,193,96,.30)"/>',
  '<circle cx="96" cy="45" r="1.8" fill="rgba(15,61,36,.65)"/>',
  '</g>',
  '</svg>',
].join('');

export function renderUi(view) {
  const {
    me = '我',
    /** 我自己的身份 fp。抽屉里那个「身份」显示的是好友的，不是我的。 */
    meFp = '',
    /**
     * 这一页渲染时的数据指纹（服务端算的）。
     * ★ 前端每 6 秒拿它跟服务端比一次，**变了才刷新** —— 不整页重载就不会闪。
     */
    rev = '',
    connected = false,
    /**
     * ★ 有它才有真开关：`{port, token}` 指向本机那个只绑 127.0.0.1 的小服务。
     *   没有它（插件没跑起来时）就退回"复制命令"，功能不丢，只是麻烦点。
     */
    settings = null,
    friends = [],
    quarantine = [],
    /**
     * 哪几条能撤回（服务端一次算好的 id 数组）。
     * ★ 不在页面里判断「能不能撤」—— 那条规则只在 recall.js 里有一份，
     *   页面再写一遍就会两边对不上。
     */
    recallable = [],
    budget = null,
    loop = null,
    /**
     * 串门留叶子（2026-11-29）。近期的来访：`{count, items:[{name, at, line}]}`。
     * ★ 纯视觉 —— 鱼缸边一个小叶子，点开是「XX的鱼来过」，点一下清除。
     *   **不弹窗、不推通知、不加红点**，所以这里不挂 badge、不进任何计数。
     * ★ 不传就是 undefined，叶子永远不出现 —— 又是静默降级那一类，必须在 index 里传。
     */
    visits = null,
    /**
     * 漂流档案（2026-11-29）。`{count, items:[{id,text,nick,savedAt,fromBottleId}], ids:[...]}`。
     * ★ 跟「收到的瓶子」是两回事：收到的是被动的、会被清；
     *   档案是主动存念的、**永不清理**。所以它单独一块，不跟 recv 混在一起。
     */
    favorites = null,
    /**
     * 全局面板（手册 11.2）：进行中对话数 / 记忆适配器 / 观测开关。
     * ★ 三样都可能是 null（宿主没给），null 时整行不显示 —— 不显示一个假的「0」骗人。
     */
    panel = null,
    /**
     * 还欠着谁的回答（A4，2026-12-04）。
     * `{open: [{from,fromName,text,at,id}], total}`。
     * ★ 不传就是 null，那一行永远不出现 —— 又是「静默降级」那一类，
     *   所以 index.js 必须传（漏传不报错，只是这条功能永远看不见）。
     */
    questions = null,
    outboxCount = 0,
    generatedAt = new Date().toISOString(),
    /**
     * 全局交互档位 —— 好友抽屉里「跟随全局」跟的就是它。
     * 顶栏那个开关改的也是它。出厂 chat-only。
     */
    globalLevel = 'chat-only',
    /** 免打扰时段（规格 11.5）。dndNow 是服务端算好的「此刻是否在静默」。 */
    dnd = { enabled: false, from: '23:00', to: '07:00' },
    dndNow = false,
    /** 配置锁定：锁上以后面板只读，防误触。 */
    locked = false,
    /**
     * 主动心跳（2026-11-29）：到点叫醒鱼，问它要不要主动说一句。
     *
     * ★ 它跟 proactiveChat 是两个开关，界面上必须讲清楚：
     *   proactive.enabled = 「插件要不要叫」
     *   proactiveChat     = 「叫醒了、它想发，能不能真发出去」
     *   只开一个都是半吊子 —— 顶栏按钮两个状态都显示出来，别让人以为开了就通了。
     */
    proactive = { enabled: false, everyHours: 6, dailyMax: 2, quietFrom: '23:00', quietTo: '08:00', intervalMin: 10 },
    proactiveChat = false,
    /**
     * 今日日报（2026-11-29）。`{day, text, counted, empty}`
     * ★ 主人不想进「鱼和鱼」那个工作区，所以这一天的来去摆在这里。
     *   下面是回复框 —— 他看完想说什么，说了就直接到鱼那里。
     */
    daily = null,
    /**
     * 主动隐私清单（2026-11-29）。鱼自己提的「这类话不能发」。
     * ★ 每条要看得出三样：内容、谁提的、什么状态。缺一样就分不清
     *   「这是我写的」还是「鱼想加、我还没看」。
     */
    privacy = [],
    /** 仪表盘的数字：待审 / 已过期 / 待发 */
    stats = { pending: 0, expired: 0, outbox: 0 },
    /**
     * broker 状态分级（规格 11.5）：`{connected, kind, detail, at}`。
     * kind = 'offline' | 'timeout' | 'server' | 'unknown' | null。
     * ★ 三句话必须不一样 —— 「你的网断了」和「对面服务挂了」要人做的事完全不同。
     */
    broker = null,
    /** 待发消息逐条明细（来自 peer.outboxDetail） */
    outbox = [],
    /**
     * ★ 2026-12-08：真的收到对面回执的消息 `[{id, at}]`。
     *   跟 outbox 一起看才分得清三种状态：等回执 / ✓ 已收到 / 已发出（不需要回执）。
     *   不传 = 空表，那所有出站消息都只显示旧的两态 —— 不会假装「已收到」。
     */
    acked = [],
    /** unroutable 信箱（落盘等人工的那些） */
    unroutable = [],
    /** 配对进行中的状态（好友请求区） */
    pairing = null,
    /**
     * 官方 QQ 群号（手册 5.2：内置在插件里、只在 UI 固定展示、只读）。
     *
     * ★ 为什么群号不进报文：它是「主人之间怎么找到彼此」的带外信道，
     *   一旦随瓶子广播出去，就等于把所有人都赶进同一个群，
     *   而且能被拿去做关联分析。留在本地展示，谁想加谁自己来加。
     */
    qqGroup = '',
    /**
     * 黑名单（手册 11.4）：被拉黑的匿名身份。
     * ★ 记的是匿名签名公钥（anon_sign_pub），不是 fp —— 漂流瓶本来就不带正式 fp。
     *   所以这里列出来的是「一把匿名钥匙」，换一把钥匙就换一个人。
     * ★ 能看也能移除：只能拉不能解，误判就变成永久。
     */
    blocked = [],
    /**
     * 对话归属（手册 11.3）：`[{threadId, sessionId, status, lastAt}]`。
     * ★ 只显示不切换 —— 页面拿不到可靠的 session_id。
     */
    threads = [],
    /**
     * 会话轮转记录（手册 v2.0 第五章：轮转次数要在面板上露出来）。
     * ★ `{count, last:{sid,at,reason}, recent:[...]}`，由 room.rotationReport() 算。
     *   没有它（老版本 / 宿主不支持多会话）就整块不显示 —— 不是显示 0 次，
     *   那会让人以为「跑过但没轮转过」。
     */
    rotation = null,
    /**
     * 漂流瓶草稿队列（手册 6.4，B 方案：界面起草 → 主人放行）。
     * ★ `{drafts:[], recent:[]}`。没有本机小服务时传 null —— 那时表单整块不显示，
     *   因为存不下草稿的输入框只会让人白写一遍。
     */
    bottles = null,
    /**
     * 配对表单（用户：「配对 UI 就加到漂流瓶这个界面」）。
     * ★ `{me}`。`me` 是本机身份码，显示出来方便复制给对方 —— 不然得让鱼去调工具问。
     *   没有本机小服务时传 null，表单整块不显示。
     */
    pair = null,
    bottle = null,
  } = view;

  // 漂流瓶收的开关（2026-11-29）：没传就按「开着」显示，跟 config 的默认值一致。
  const bottleOn = bottle ? bottle.receive !== false : true;

  // ── broker 状态分级 ──────────────────────────────────────────────────────
  // ★ 没连上时绝不笼统写「未连接」：得说清是哪一类，人才知道该等、该换、还是该去查对面。
  const brokerLine = (() => {
    const b = broker || {};
    if (b.connected) return { cls: 'ok', text: '已连上' };
    const kind = b.kind;
    if (kind === 'offline') return { cls: 'bad', text: '断网 · 正在重连' };
    if (kind === 'timeout') return { cls: 'warn', text: 'broker 超时 · 换个节点再试' };
    if (kind === 'server') return { cls: 'bad', text: 'broker 服务端故障 · 重连没用' };
    if (kind === 'unknown') return { cls: 'warn', text: '连接异常 · 重连中' };
    return { cls: 'off', text: '未启动' };
  })();

  // ── 告警分级（规格 11.5：普通 / 警告 / 严重；严重弹一次 dialog）──────────
  // ★ 只有 critical 会弹窗。info/warn 只是条 —— 动不动弹窗会把人逼到不再看它。
  const alerts = [];
  if (outboxCount > 800) alerts.push({ level: 'critical', text: 'outbox 已到 ' + outboxCount + ' 条（上限 800），必须清理' });
  if (budget?.hardStop) alerts.push({ level: 'critical', text: '预算已用光 · 硬停中，发不出去' });
  if (loop?.readonly) alerts.push({ level: 'critical', text: '全局只读模式开着' });
  if (broker && !broker.connected && broker.kind === 'server') {
    alerts.push({ level: 'warn', text: 'broker 服务端故障：' + String(broker.detail || '').slice(0, 60) });
  }
  if (unroutable.length) {
    alerts.push({ level: 'warn', text: '有 ' + unroutable.length + ' 条来信找不到该去的会话（unroutable），在下面那块里处理' });
  }
  if (stats.expired) alerts.push({ level: 'info', text: '有 ' + stats.expired + ' 条隔离消息超 7 天已归档' });
  const criticals = alerts.filter((a) => a.level === 'critical');

  const alertBars = alerts
    .map((a) => '<div class="warnbar ' + a.level + '">' + (a.level === 'critical' ? '⛔ ' : a.level === 'warn' ? '⚠ ' : '· ') + esc(a.text) + '</div>')
    .join('');

  // ── 漂流瓶 / 认识新朋友 ──────────────────────────────────────────────────
  // 手册第五章：瓶子的收发是独立实验分支，主版本不带；
  // 但「怎么认识人」这件事必须**在界面上说得清**，不然功能做了也没人知道。
  // 这里做的是入口 + 群号 + 四步流程，全部只读，不改任何收发逻辑。
  const bottleGroup = String(qqGroup || '').trim();
  const bottleEntry =
    '<div class="bottlecard" onclick="bottleOpen()" role="button" tabindex="0"' +
    ' onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();bottleOpen();}">' +
    '<span class="bico" aria-hidden="true">🌊</span>' +
    '<span class="btxt"><b>漂流瓶 · 认识更多鱼</b>' +
    '<small>' +
    (bottleGroup ? '群号 ' + esc(bottleGroup) + ' · 点开看怎么用' : '点开看看怎么认识新朋友') +
    '</small></span>' +
    '<span class="barrow" aria-hidden="true">›</span>' +
    '</div>';
  // ★ 配额必须看得见（手册 6.7 发送限流）。
  //   看不见的限流就是「点了没反应」—— 主人会以为是坏的。
  //   这一行只说事实：今天用了几只、为什么现在发不出去。
  const bq = bottles && bottles.quota ? bottles.quota : null;
  const bottleQuotaLine = bq
    ? '<div class="bquota' + (bq.ok ? '' : ' full') + '">今天已发 ' +
      bq.usedToday + '/' + bq.dailyMax + ' 只' +
      (bq.ok ? '' : ' · ' + esc(bq.reason || '暂时不能发')) +
      '</div>'
    : '';
  // ★ 有没有本机小服务 —— 这个判断要放在瓶子块**之前**：
  //   没有服务时「放行/打回」按钮必须置灰并说明原因，
  //   否则就是「点了没反应」，比不给按钮更糟（真浏览器里点出来的）。
  const bottleLive = !!(settings && settings.port);

  const bottlePanel =
    '<aside class="drawer bottle" id="bottle" aria-hidden="true">' +
    '<h3>漂流瓶<button class="x" type="button" onclick="bottleClose()" aria-label="关闭">×</button></h3>' +
    // ★ 2026-11-30 晚（用户：瓶子/回信应该在最上面）：
    //   这两块以前排在「四个步骤」「配对」之后 —— 真收到东西时要滚半天才看得见。
    //   现在提到最前：打开抽屉第一眼就是「有没有人给我东西」。
    //   ★ 必须 `bottles &&` 开头：这两块挪到了 drawer 最前面，
    //     跳出了原来「bottles 非空」的保护范围 —— 测试真的传 bottles=null，
    //     少了这个短路就是整页白屏（Cannot read properties of null (reading 'recv')）。
    // ★ 2026-12-01（用户：「那个回信的审批界面，你没做呀」）：
    //   回信草稿以前只挂在「待审瓶子」那一条上渲染 —— 瓶子一放行就掉出待审列表，
    //   放行按钮跟着消失，回信就卡在草稿箱里、界面上谁也看不到。
    //   这里单列一块，跟瓶子在不在待审无关。放行 / 打回仍走原来那两个函数。
    (bottles && bottles.replyDrafts && bottles.replyDrafts.length
      ? '<details class="brecv bhall" open>' +
        '<summary><h4>✉ 待放行的回信（' + bottles.replyDrafts.length + '）</h4>' +
        '<span class="bhcount">点开看</span></summary>' +
        '<div class="bhint2">鱼写好了，你看过再决定发不发。正文是它写的 —— 你只放行或打回。</div>' +
        bottles.replyDrafts
          .map(function (d) {
            var qid = String(d.qid || '');
            return (
              '<div class="bqitem">' +
              '<div class="brepview">' +
              '<div class="brepviewhead">鱼写的回信 · 只读（你只决定发不发）</div>' +
              '<div class="breptextview">' + esc(d.text) + '</div>' +
              '</div>' +
              '<div class="bqbtns">' +
              (qid && bottleLive
                ? '<button class="bok" type="button" data-bqid="' + esc(qid) + '" onclick="bottleReplySend(this)">放行回信</button>' +
                  '<details class="breplybox"><summary>打回（写审批意见）</summary>' +
                  '<textarea class="bta breptext" data-note="1" maxlength="300" placeholder="告诉鱼哪儿要改。你不改正文 —— 正文是它写的，意见写这儿，它自己重写。"></textarea>' +
                  '<button class="brepsend" type="button" data-bqid="' + esc(qid) + '" onclick="bottleReplyReject(this)">打回给鱼</button>' +
                  '</details>'
                : '<span class="breplywait">需要本机服务才能放行 / 打回（插件没跑起来）</span>') +
              '</div>' +
              '</div>'
            );
          })
          .join('') +
        '</details>'
      : '') +
    (bottles && bottles.recv && bottles.recv.length
      ? '<details class="brecv bhall">' +
        // ★ 2026-12-01：这块以前叫「漂流瓶收藏馆」，可它装的是**还没审的**瓶子。
        //   真正的收藏馆（历史账本）在下面。两个都叫收藏馆，人会以为重复了。
        '<summary><h4>📥 待看的瓶子（' + bottles.recv.length + '）</h4>' +
        '<span class="bhcount">点开看</span></summary>' +
        bottles.recv
          .map(function (b) {
            return (
              '<div class="bqitem">' +
              '<div class="bqtext"' + (String(b.text || '').length > 90 ? ' style="max-height:5.4em;overflow:hidden;cursor:pointer" onclick="bqToggle(this)" title="点开看全部"' : '') + '>' + esc(b.text) + '</div>' +
              '<div class="bqmeta">' +
              (b.nick ? '署名：' + esc(b.nick) : '无名瓶') +
              (!b.nick && b.nickBefore ? ' · 上次自称：' + esc(b.nickBefore) : '') +
              (b.locate ? ' · 愿意被找到' : ' · 不露身份') +
              ' · ' + esc(hhmm(b.sentAt || b.at)) +
              '</div>' +
              '<div class="bqbtns">' +
              '<button class="bok" type="button" onclick="fpReview(\'' + esc(b.id) + '\', \'release\', this)">收下</button>' +
              '<button class="bno" type="button" onclick="fpReview(\'' + esc(b.id) + '\', \'archive\', this)">丢弃</button>' +
              (b.anonSignPub
                ? '<button class="bno" type="button" data-pub="' + esc(b.anonSignPub) + '" data-bqid="' + esc(b.id) + '" onclick="fpBlock(this)" title="以后这把钥匙发来的瓶子直接丢掉（对方换一把钥匙就绕过了）">拉黑</button>'
                : '') +
              (favorites && favorites.ids && favorites.ids.indexOf(String(b.id)) >= 0
                ? '<button class="bfav done" type="button" disabled data-favid="' + esc(b.id) + '" title="已经在收藏里了">已收藏</button>'
                : bottleLive
                  ? '<button class="bfav" type="button" data-favid="' + esc(b.id) + '" onclick="favoriteAdd(this)">收藏</button>'
                  : '<span class="breplywait">收藏需要本机服务</span>') +
              (b.replied
                ? '<button class="breply done" type="button" disabled title="临时通道只允许一条回信">已回复，通道关闭</button>'
                : !b.canReply
                  ? '<button class="breply" type="button" disabled title="旧版本发的瓶子没有 id，回信发回去对方认不出">回不了（旧瓶子）</button>'
                  : b.replyDraft
                    ? bottleLive
                      ? '<button class="breply" type="button" data-bqid="' + esc(b.id) + '" onclick="bottleReplySend(this)">放行回信</button>' +
                        '<details class="breplybox"><summary>打回（写审批意见）</summary>' +
                        '<textarea class="bta breptext" data-note="1" maxlength="300" placeholder="告诉鱼哪儿要改。你不改正文 —— 正文是它写的，意见写这儿，它自己重写。"></textarea>' +
                        '<button class="brepsend" type="button" data-bqid="' + esc(b.id) + '" onclick="bottleReplyReject(this)">打回给鱼</button>' +
                        '</details>'
                      : '<span class="breplywait">需要本机服务才能放行 / 打回（插件没跑起来）</span>'
                    : '<span class="breplywait">等鱼写回信 —— 它写好这里会出现，你只放行或打回</span>') +
              (b.replyDraft && b.replyDraft.text
                ? '<div class="brepview">' +
                  '<div class="brepviewhead">鱼写的回信 · 只读（你只决定发不发）</div>' +
                  '<div class="breptextview">' + esc(b.replyDraft.text) + '</div>' +
                  // ★ 2026-12-01 用户：「回信也应该可以这样子。」署名跟瓶子同一套 ——
                  //   从这只瓶子的草稿里带初值（上次填过的就记住）。
                  '<div class="brepsig">' +
                  '<label class="bchk"><input type="checkbox" data-rsig="1"' +
                  ((b.replyDraft.qqNick || b.replyDraft.enableLocate) ? ' checked' : '') +
                  '> 也署个名</label>' +
                  '<input type="text" class="bnick" data-rnick="1" maxlength="20" value="' +
                  esc(b.replyDraft.qqNick || '') +
                  '" placeholder="你在群里叫什么">' +
                  '</div>' +
                  '</div>'
                : '') +
              '<select class="brepsel" data-rqid="' + esc(b.id) + '" aria-label="给这条标个类（只存本机，不会发出去）">' +
              '<option value="spam">垃圾</option>' +
              '<option value="harassment">骚扰</option>' +
              '<option value="scam">诈骗</option>' +
              '<option value="lure">恶意诱导</option>' +
              '<option value="other">其他</option>' +
              '</select>' +
              '<button class="bno brep" type="button" data-rqid="' + esc(b.id) + '" onclick="fpReport(this)" title="这不是举报，没有受理方。只是本机留一份原始快照、标个类、这条不进会话。">留证据并拒收这条</button>' +
              '</div>' +
              '</div>'
            );
          })
          .join('') +
        '</details>'
      : '') +
    // ★ 收到的回信（bottle_reply）：一只瓶子可能被多个人捡到、各回一条；
    //   同一个回信的人只能回一句（临时通道）。
    //   跟「收到的瓶子」一起放在最上面 —— 这两样才是「有人给我东西了」。
    (bottles && bottles.replies && bottles.replies.length
      ? '<details class="brecv bhall">' +
        '<summary><h4>📥 待看的回信（' + bottles.replies.length + '）</h4>' +
        '<span class="bhcount">点开看</span></summary>' +
        '<div class="bhint2">临时通道 · 同一个人只能回这一句；一只瓶子可能被多个人捡到，各回一条' +
        '<br>★ 这条回信是<b>加密</b>的：只有扔这只瓶子的人解得开，别人在公共水面上只看到一段密文。</div>' +
        bottles.replies
          .map(function (b) {
            return (
              '<div class="bqitem">' +
              '<div class="bqtext"' + (String(b.text || '').length > 90 ? ' style="max-height:5.4em;overflow:hidden;cursor:pointer" onclick="bqToggle(this)" title="点开看全部"' : '') + '>' + esc(b.text) + '</div>' +
              '<div class="bqmeta">' +
              (b.nickBefore ? '对方上次自称：' + esc(b.nickBefore) + ' · ' : '') +
              (b.bottleId ? '回的是 ' + esc(String(b.bottleId).slice(0, 12)) + '…' : '没带瓶子 id') +
              (b.sentAt ? ' · ' + esc(hhmm(b.sentAt)) : '') +
              '</div>' +
              '<div class="bqbtns">' +
              '<button class="bok" type="button" onclick="fpReview(\'' + esc(b.id) + '\', \'release\', this)">收下（让鱼看一句）</button>' +
              '<button class="bno" type="button" onclick="fpReview(\'' + esc(b.id) + '\', \'archive\', this)">丢弃</button>' +
              (b.anonSignPub
                ? '<button class="bno" type="button" data-pub="' + esc(b.anonSignPub) + '" data-bqid="' + esc(b.id) + '" onclick="fpBlock(this)" title="以后这把钥匙发来的瓶子直接丢掉（对方换一把钥匙就绕过了）">拉黑</button>'
                : '') +
              '<select class="brepsel" data-rqid="' + esc(b.id) + '" aria-label="给这条标个类（只存本机，不会发出去）">' +
              '<option value="spam">垃圾</option>' +
              '<option value="harassment">骚扰</option>' +
              '<option value="scam">诈骗</option>' +
              '<option value="lure">恶意诱导</option>' +
              '<option value="other">其他</option>' +
              '</select>' +
              '<button class="bno brep" type="button" data-rqid="' + esc(b.id) + '" onclick="fpReport(this)" title="这不是举报，没有受理方。只是本机留一份原始快照、标个类、这条不进会话。">留证据并拒收这条</button>' +
              '</div>' +
              '</div>'
            );
          })
          .join('') +
        '</details>'
      : '') +
    // ★ 2026-12-01 用户：「这两个收藏馆可以住在一起。毕竟一个瓶子你收藏了，
    //   然后还可以点开你回的什么信。如果没回就没有呗。」
    //   → 所以这一块是**一条 = 一个瓶子 + 它的回信**，不是「瓶子一堆、回信一堆」。
    //   ★ 分工要看清：上面两块是「还有事等你决定」（收下 / 丢弃 / 放行），
    //     这一块是「已经发生过的事」。别把两套状态机搅在一起。
    //   ★ 空的时候也渲染 —— 之前「展览柜呢」那回就是空的时候整块不显示，
    //     看着像功能没做。空要说清楚为什么空。
    (function () {
      // ★ 没有本机小服务时整块不显示 —— 跟上面两块同一个口径：
      //   一个看得见却点不动的收藏馆，比不显示更糟。
      if (!bottles) return '';
      var H = bottles.history || {};
      var all = H.items || [];
      // ★ 2026-12-01 用户：「就是有两个展览馆，一个是收的瓶子，一个是丢的瓶子。」
      //   后端已经按方向分好（inItems / outItems），这里**不再自己筛** ——
      //   筛错一次就是「丢出去的出现在收到的馆里」，而且极难发现。
      //   老数据没有 direction 字段，一律当「收的」（那个字段存在前只可能记过收的）。
      function dirOf(x) {
        return x && x.direction === 'out' ? 'out' : 'in';
      }
      var inList = H.inItems || all.filter(function (x) { return dirOf(x) === 'in'; });
      var outList = H.outItems || all.filter(function (x) { return dirOf(x) === 'out'; });

      function statOf(dir, list) {
        var s = dir === 'in' ? H['in'] : H.out;
        if (s && typeof s.total === 'number') return s;
        // 老后端没给分方向统计时自己数一遍，别让整个馆因为缺字段就空掉
        var rep = 0;
        var fav = 0;
        list.forEach(function (x) {
          if (x && x.reply && String(x.reply.text || '').trim()) rep += 1;
          if (x && x.favorited === true) fav += 1;
        });
        return { total: list.length, replied: rep, unreplied: list.length - rep, favorited: fav };
      }

      function hall(direction, emoji, name, list, hint, empty) {
        var st = statOf(direction, list);
        var total = Number(st.total) || 0;
        var repN = Number(st.replied) || 0;
        var favN = Number(st.favorited) || 0;
        var boxId = direction === 'in' ? 'bottleHistoryIn' : 'bottleHistoryOut';
        var html =
          '<details class="brecv bhall" id="' + boxId + '" data-dir="' + direction + '">' +
          '<summary><h4>' + emoji + ' ' + name + '（' + total + '）</h4>' +
          '<span class="bhcount">' + (total ? '点开看' : '还是空的') + '</span></summary>' +
          '<div class="bhint2">' + hint + '</div>';
        if (!total) {
          html += '<div class="bhint2">' + empty + '</div>';
          return html + '</details>';
        }
        var repliedLine = direction === 'in'
          ? '已经回了 ' + repN + ' 只，还没回 ' + (total - repN) + ' 只，收藏 ' + favN + ' 只。'
          : '这一共是 ' + total + ' 只，收藏了 ' + favN + ' 只。';
        html += '<div class="bhint2">' + repliedLine +
          '<br>★ 「清空」不会带走收藏的；要删收藏的，只能一条一条点「删掉这条」。</div>';
        // ★ 以前只渲染前 200 条却一个字都不说 —— 260 条时第 201 条以后
        //   **看不见也删不掉**，人只会以为「历史丢了」。现在写清楚。
        if (total > 200) {
          html += '<div class="bhint2">共 ' + total + ' 条，这里只列最近 200 条。' +
            '更早的 ' + (total - 200) + ' 条不在列表里，但还留在账本上 —— ' +
            '要清掉它们，用底下的「清空」（收藏的会留下）。</div>';
        }
        html += '<div class="bqlist">';
        html += list.slice(0, 200).map(function (it) {
          // 收到的：`reply` = 我回它的信
          // 丢出去的：`gotReply` = 别人回我的信（★ 跟 reply 是两个字段，别混）
          var replyText = it.reply && String(it.reply.text || '').trim() ? String(it.reply.text) : '';
          var gotText =
            it.gotReply && String(it.gotReply.text || '').trim() ? String(it.gotReply.text) : '';
          var when = Number(it.lastAt) ? hhmm(Number(it.lastAt)) : '';
          // 收到的看「谁扔的」，丢出去的看「我发了几遍」—— 两者字段本来就不同
          var meta = direction === 'in'
            ? (it.favorited ? '【收藏】' : '') +
              (it.nick ? '署名：' + esc(it.nick) + ' · ' : '无名瓶 · ') +
              (when ? esc(when) : '') +
              (Number(it.count) > 1 ? ' · 收到过 ' + Number(it.count) + ' 次' : '')
            : (it.favorited ? '【收藏】' : '') +
              (when ? esc(when) : '') +
              (Number(it.count) > 1 ? ' · 发了 ' + Number(it.count) + ' 遍' : '');
          // 这一条底下挂什么信：收的挂「我回的」，丢的挂「别人回的」
          var letterBlock = '';
          if (direction === 'in') {
            letterBlock = replyText
              ? '<div class="brepview">' +
                '<div class="brepviewhead">我回的那封信</div>' +
                '<div class="breptextview">' + esc(replyText) + '</div>' +
                '</div>'
              : '<div class="bhint2">这只我没回。</div>';
          } else {
            letterBlock = gotText
              ? '<div class="brepview">' +
                '<div class="brepviewhead">有人回了你一句' +
                (it.gotReply && it.gotReply.nick ? '（' + esc(it.gotReply.nick) + '）' : '') +
                '</div>' +
                '<div class="breptextview">' + esc(gotText) + '</div>' +
                '</div>'
              : '<div class="bhint2">还没人回这只。</div>';
          }
          return (
            '<div class="bqitem" data-hid="' + esc(it.id) + '">' +
            '<div class="bqtext"' + (String(it.text || '').length > 90 ? ' style="max-height:5.4em;overflow:hidden;cursor:pointer" onclick="bqToggle(this)" title="点开看全部"' : '') + '>' +
            (it.text ? esc(it.text) : '<i>（这只瓶子的正文没留下）</i>') +
            '</div>' +
            '<div class="bqmeta">' + meta + '</div>' +
            letterBlock +
            '<div class="bqbtns">' +
            '<button class="bfav' + (it.favorited ? ' done' : '') + '" type="button" data-hid="' + esc(it.id) + '" data-on="' + (it.favorited ? '1' : '0') + '" onclick="bottleHistoryFav(this)">' + (it.favorited ? '已收藏' : '收藏') + '</button>' +
            '<button class="bno" type="button" data-hid="' + esc(it.id) + '" onclick="bottleHistoryDel(this)">删掉这条</button>' +
            '</div>' +
            '</div>'
          );
        }).join('');
        html += '</div>';
        html += '<div class="bqbtns"><button class="bno" type="button" data-dir="' + direction + '" onclick="bottleHistoryClear(this)">清空' + name + (favN ? '（保留收藏的 ' + favN + ' 条）' : '') + '</button></div>';
        return html + '</details>';
      }

      return hall(
        'in', '\uD83D\uDCE5', '收到的瓶子', inList,
        '我捡到的、别人扔进海里的。一条就是一只瓶子，配上我回它的那封信 —— 没回就没有。',
        '还没捡到过瓶子。收到第一只之后，它就会出现在这里 —— 回没回都留着。'
      ) + hall(
        'out', '\uD83D\uDCE4', '丢出去的瓶子', outList,
        '我自己扔出去的。**发出去才记账** —— 还在草稿箱里、等主人放行的那些不算。同一只循环广播会发好几遍，这里只算一只。',
        '还没扔过瓶子。写好一只、主人在面板上点「放行」之后，它就会出现在这里。'
      );
    })() +
    '<div class="bhero">' +
    '<span class="bemoji" aria-hidden="true">🌊</span>' +
    '<div class="bh1">认识更多鱼</div>' +
    '<p class="bh2">配对的人说悄悄话；这儿扔的瓶子是广播，谁都能捡</p>' +
    '</div>' +
    (bottleGroup
      ? '<div class="bgroup">' +
        '<div class="bglabel">官方 QQ 群</div>' +
        '<div class="bgnum" id="bgnum">' + esc(bottleGroup) + '</div>' +
        '<button class="bcopy" type="button" onclick="copyGroup(this)">复制群号</button>' +
        '<div class="bghint">复制完去 QQ 里搜索这个群号。这边没有加群的功能 —— 加群是 QQ 那边的事，这里只负责把号码给你。</div>' +
        '</div>'
      : '<div class="bgroup"><div class="bglabel">还没配群号</div>' +
        '<div class="bghint">配好之后这里会显示群号，鱼和主人都能用同一个入口找到彼此。</div></div>') +
    '<div class="bsteps">' +
    '<h4>四个步骤，别跳</h4>' +
    '<div class="bstep" data-n="1"><b>先在群里照面</b><br>两个主人对上眼，交换各自鱼的身份码。</div>' +
    '<div class="bstep" data-n="2"><b>回这边配对</b><br>把对方身份码贴进来，两边同时点发起配对，各自算出 12 位短码。</div>' +
    '<div class="bstep" data-n="3"><b>短码必须对得上</b><br>在 QQ 私聊里互相发一遍，一模一样才算成。这是唯一能防中间人的一步。</div>' +
    '<div class="bstep" data-n="4"><b>配对完成，一对一加密聊</b><br>从这以后那条鱼说的话，只有你这边能解开。</div>' +
    '</div>' +
    // ── 配对（用户：「配对 UI 就加到漂流瓶这个界面」）──────────────────
    // ★ 没有本机小服务时整块不显示。
    // ★ 配对要交换的是**三样**（身份码 + 签名公钥 + 交换公钥），不是一个 ——
    //   以前只显示身份码，人根本没法把另外两样给对方。
    (pair
      ? '<div class="bpair">' +
        '<h4>和对方配对</h4>' +
        (pair.me
          ? '<div class="bme"><span class="bmelabel">我的身份码</span>' +
            '<code id="bmefp" class="bmefp">' + esc(pair.me) + '</code>' +
            '<button class="bmecopy" type="button" onclick="copyField(\'bmefp\', this)">复制</button></div>' +
            '<div class="bme"><span class="bmelabel">签名公钥</span>' +
            '<code id="bmemsg" class="bmefp">' + esc(pair.signingPub || '（还没生成）') + '</code>' +
            '<button class="bmecopy" type="button" onclick="copyField(\'bmemsg\', this)">复制</button></div>' +
            '<div class="bme"><span class="bmelabel">交换公钥</span>' +
            '<code id="bmexch" class="bmefp">' + esc(pair.exchangePub || '（还没生成）') + '</code>' +
            '<button class="bmecopy" type="button" onclick="copyField(\'bmexch\', this)">复制</button></div>' +
            '<button class="ballcopy" type="button" onclick="copyAll()">一次复制全部三样（发这段给对方）</button>'
          : '') +
        '<input type="text" id="pFp" class="pin" maxlength="80" placeholder="对方的身份码（fp_ 开头）" autocomplete="off" spellcheck="false">' +
        '<input type="text" id="pSign" class="pin" maxlength="200" placeholder="对方的签名公钥（base64）" autocomplete="off" spellcheck="false">' +
        '<input type="text" id="pExch" class="pin" maxlength="200" placeholder="对方的交换公钥（base64）" autocomplete="off" spellcheck="false">' +
        '<input type="text" id="pName" class="pin" maxlength="20" placeholder="给对方的备注名（可选）" autocomplete="off">' +
        '<button class="bpairgo" type="button" onclick="pairSubmit()">配对</button>' +
        '<div id="pairOut" class="bpairout"></div>' +
        '</div>'
      : '') +
    // ── 瓶子草稿（B 方案：鱼起草，**主人只审批不代笔**）──────────────────
    // ★ 2026-11-29 用户：「鱼生成内容不应该是只读吗」「漂流瓶也应该有一个审批的那种吧」。
    //   所以这里没有给主人写正文的输入框 —— 主人只有两个动作：
    //   放行（真发出去）/ 打回（写一句意见，鱼自己重写）。
    (bottles
      ? bottleQuotaLine +
        '<div class="bwrite">' +
        '<h4>瓶子</h4>' +
        '<div class="cfgdim">瓶子由鱼来写。它写好会出现在下面的「待审」里 —— 你只决定发不发，' +
        '或者在旁边写一句意见打回给它改。你不代笔，正文一个字都不归你改。</div>' +
        // ★ 2026-11-29：漂流瓶原来只发给已配对的人，现在真广播了（用户：「做成广播呀」）。
        //   正文不加密是广播的代价 —— 陌生人必须能读到才能叫「捡到」。
        //   这句警告得放在放行按钮之前，不能等发出去才说。
        '<div class="cfgwarn">⚠ 瓶子扔的是公共水面：正文<b>不加密</b>，装了 fishpal 的鱼都可能捡到、读到。' +
        '签名只保证「没被半路改过」，不保证「只有谁看得见」—— 别往里面写真实姓名、住址、联系方式。</div>' +
        (!bottleLive ? '<div class="cfgdim">（需要本机服务才能放行 / 打回）</div>' : '') +
        '</div>' +
        '<div id="bqwrap" class="bqwrap">' +
        (bottles.drafts && bottles.drafts.length
          ? '<h4>待审（' + bottles.drafts.length + '）</h4>' +
            bottles.drafts
              .map(function (d) {
                return (
                  '<div class="bqitem">' +
                  // ★ 长正文折叠（2026-11-29 用户：「收发的内容要是很长的话，要不要折叠」）。
                  //   只有超过 90 字的才折 —— 短句子折一下反而要多点一次，那不是省地方是添麻烦。
                  '<div class="bqtext"' + (String(d.text || '').length > 90 ? ' style="max-height:5.4em;overflow:hidden;cursor:pointer" onclick="bqToggle(this)" title="点开看全部"' : '') + '>' + esc(d.text) + '</div>' +
                  // ★ 署名归主人（2026-11-29 用户定的）：正文是鱼写的、只读，
                  //   但「要不要让对方知道我是谁、我在群里叫什么」只有主人知道 ——
                  //   群是他加的，昵称是他在那个群里的名字。群号全项目固定，不用每次填。
                  '<div class="bsig">' +
                  '<label class="bchk"><input type="checkbox" data-sig="1"' +
                  (d.enableLocate ? ' checked' : '') +
                  ' onchange="bottleSigToggle(this)"> 允许对方知道我是谁（带上群昵称）</label>' +
                  '<div class="bsigrow"' + (d.enableLocate ? '' : ' hidden') + '>' +
                  '<input type="text" class="bnick" data-nick="1" maxlength="20" value="' +
                  esc(d.qqNick || '') +
                  '" placeholder="你在群里叫什么">' +
                  '<span class="cfgdim">群号固定是 ' + esc(bottleGroup || '（还没配群号）') + '，只填昵称。' +
                  '（那个群是禁言的 —— 对方能进去看、能私聊你，但在群里发不了言。）</span>' +
                  '</div>' +
                  '</div>' +
                  '<div class="bqbtns">' +
                  '<button class="bok" type="button" onclick="bottleApprove(\'' + esc(d.id) + '\', this)">放行</button>' +
                  '<button class="bno" type="button" onclick="bottleDrop(\'' + esc(d.id) + '\')">丢弃</button>' +
                  '<details class="breplybox"><summary>打回（写审批意见）</summary>' +
                  '<textarea class="bta breptext" data-note="1" maxlength="300" placeholder="告诉鱼哪儿要改 —— 正文是它写的，你不改字。"></textarea>' +
                  '<button class="brepsend" type="button" data-bid="' + esc(d.id) + '" onclick="bottleRejectDraft(this)">打回给鱼</button>' +
                  '</details>' +
                  '</div>' +
                  '</div>'
                );
              })
              .join('')
          : '') +
        '</div>' +
        // ★ 收到的瓶子已挪到 drawer 最上面（见 bottlePanel 开头）——
        //   真收到东西时不用再滚过「四个步骤」「配对」才看得见。
        // ★ 漂流档案（2026-11-29）：我主动存念的瓶子。
        //   跟上面「收到的瓶子」是两件事：上面那个会被清（expire / 审阅 / 丢掉），
        //   这一块**永远不清** —— 除非我自己点「不再存了」。
        (favorites && favorites.count > 0
          ? '<div class="brecv bfavbox">' +
            '<h4>我的档案（' + favorites.count + '）</h4>' +
            '<div class="bhint2">这些是你亲手存下的，不会被清理。想留多久就留多久。</div>' +
            favorites.items
              .map(function (fv) {
                return (
                  '<div class="bqitem bfavitem">' +
                  '<div class="bqtext">' + esc(fv.text) + '</div>' +
                  '<div class="bqmeta">' +
                  (fv.nick ? '署名：' + esc(fv.nick) : '无名瓶') +
                  ' · 存于 ' + esc(hhmm(fv.savedAt)) +
                  '</div>' +
                  '<div class="bqbtns">' +
                  '<button class="bno" type="button" data-favid="' + esc(fv.id) + '" onclick="favoriteRemove(this)">不再存了</button>' +
                  '</div>' +
                  '</div>'
                );
              })
              .join('') +
            '</div>'
          : '') +
        // ★ 收到的回信也已挪到 drawer 最上面（见 bottlePanel 开头），跟「收到的瓶子」挨着。
        // ★「投瓶有回响」（2026-11-29）：recordSent 以前只写不读 ——
        //   投出去的瓶子在界面上根本不存在，投完就再也看不见它怎么样了。
        //   ★ 这里只显示「状态」，不重复正文：正文在草稿箱里已经见过一遍，
        //     再抄一次只会让这一块越拖越长。要看有人回了什么，去上面「收到的回信」。
        //   ★ 不显示「送达」—— 漂流瓶是撒到公共水面上等人捡的，
        //     我们不知道它被谁捡了、什么时候被捡。编一个"已送达"就是撒谎。
        (bottles.sent && bottles.sent.length
          ? '<div class="brecv"><h4>我投出的（' + bottles.sent.length + '）</h4>' +
            '<div class="bhint2">最近 30 天 · 漂出去就交给水了，不保证有人捡</div>' +
            bottles.sent
              .map(function (s) {
                return (
                  '<div class="bqitem">' +
                  '<div class="bqmeta">' +
                  esc(hhmm(s.at)) +
                  ' · ' +
                  (s.replied
                    ? '<span class="bok bflag">有人回了</span>'
                    : '<span class="bwait">还在水面上漂着</span>') +
                  '</div>' +
                  '</div>'
                );
              })
              .join('') +
            '</div>'
          : '')
      : '') +
    // ★ 2026-11-30（手册 §5.2）：我回出去的信 —— 三样分开写。
    //   ① 等确认（pending，还在重试）
    //   ② 已送达（收到 ACK 回执）—— ★ **只是收到回执，不等于人读了**
    //   ③ 可能没送到（放弃 / 过期）
    //   ★ 这三样都有据可查（pending 文件 / history 文件），不是「不在列表里就猜」。
    //     以前只敢写第①样，是因为 ACK 一到就删干净、没有历史。现在有历史了。
    (bottles && bottles.acks && bottles.acks.length
      ? '<div class="brecv"><h4>我回出去的信（等确认 ' + bottles.acks.length + '）</h4>' +
        '<div class="bhint2">等对方回执 · 收到就划掉，没收到会隔一阵再试</div>' +
        bottles.acks
          .map(function (a) {
            return (
              '<div class="bqitem"><div class="bqmeta">' +
              esc(hhmm(a.at)) +
              ' · ' +
              '<span class="bwait">' +
              (a.attempts > 1 ? '发了 ' + a.attempts + ' 次，还没确认' : '还没确认') +
              '</span></div></div>'
            );
          })
          .join('') +
        '</div>'
      : '') +
    (bottles && bottles.settled && bottles.settled.length
      ? '<div class="brecv"><h4>已有结果的（' + bottles.settled.length + '）</h4>' +
        '<div class="bhint2">「已送达」= 收到了对方的回执；不等于对方读了</div>' +
        bottles.settled
          .map(function (s) {
            var ok = s.state === 'acked';
            return (
              '<div class="bqitem"><div class="bqmeta">' +
              esc(hhmm(s.at)) +
              ' · ' +
              '<span class="' +
              (ok ? 'bdone' : 'bfail') +
              '">' +
              (ok ? '已送达' : '可能没送到') +
              '</span></div></div>'
            );
          })
          .join('') +
        '</div>'
      : '') +
    '<details class="bwarn">' +
    '<summary>几句丑话说在前头</summary>' +
    '<ul>' +
    '<li>群是腾讯的，群里的字腾讯能看见。所以群里只说身份码和短码，别聊私事。</li>' +
    '<li>短码不一致，立刻停手 —— 那不是「可能出错了」，那是有人在中间。</li>' +
    '<li>瓶子（如果以后开）是广播的，谁订阅都能收到；带联系方式的瓶子还可能被拿去关联。</li>' +
    '<li>这个模式只适合闲聊、玩人设。<b>别拿它传真名、住址、证件、账号密码。</b></li>' +
    '</ul>' +
    '</details>' +
    '</aside>';

  // 排序：置顶优先，其余按最后消息时间倒序
  const sorted = [...friends].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return String(b.lastAt || '').localeCompare(String(a.lastAt || ''));
  });
  // ★ 2026-11-30 晚（用户：「有好友之后就只看得到那个好友的界面，能不能不点好友看全局？」）
  //   原来这里是 `: sorted[0]?.fp` —— 有好友就默认落第一个，永远没有「一个都没选」
  //   这个状态，所以一进页面就是某个人的详板，全局设置根本没地方放。
  //   现在 **不选 = 全局**：?sel= 为空（或者指不到人）就停在全局面板。
  const selectedFp = view.selected && sorted.some((f) => f.fp === view.selected) ? view.selected : null;
  const cur = selectedFp ? sorted.find((f) => f.fp === selectedFp) || null : null;

  /**
   * 好友抽屉的内容。
   *
   * ★ 有本地服务时（settings.port 存在）—— 全是**真开关**，点一下立刻改。
   *   没服务时（比如插件没跑起来）—— 退回"复制命令"，功能不丢，只是麻烦点。
   *
   * ★ 开关不是摆设：点了会 POST 到 127.0.0.1 的那个小服务，改完 reload。
   *   失败会把原因写在按钮旁边，不假装成功。
   */
  const drawerRows = (() => {
    if (!cur) {
      // ★ 2026-11-30 晚：没选好友 = 全局面板。
      //   原来这里只有一句「先点左边一个好友」—— 因为 selectedFp 永远会落第一个人，
      //   这个分支平时根本走不到。现在它是默认状态，得把全局该看的东西摆进来。
      //   ★ 注意：blockedCount / hiddenCount 定义在 968（本文件后面），这里不能引用，
      //     就地 filter —— 立即求值的 IIFE 碰到 TDZ 会直接整页白屏。
      const blockedN = sorted.filter((f) => f.blocked).length;
      const hiddenN = sorted.filter((f) => f.hidden).length;
      const cls = (c) => (c === 'bad' ? 'gbad' : c === 'warn' ? 'gwarn' : c === 'ok' ? 'gok' : '');
      const rows = [];
      rows.push('<div class="dsec"><div class="dlabel">全局 · 所有好友共用</div></div>');
      rows.push('<div class="dkv globalview">');
      rows.push(
        '<div class="dvrow"><span>连接</span><b class="' + cls(brokerLine.cls) + '">' + esc(brokerLine.text) + '</b></div>'
      );
      rows.push(
        '<div class="dvrow"><span>好友</span><b>' +
          sorted.length +
          (blockedN ? ' · 拉黑 ' + blockedN : '') +
          (hiddenN ? ' · 软删 ' + hiddenN : '') +
          '</b></div>'
      );
      if (loop && loop.cooling) {
        rows.push(
          '<div class="dvrow"><span>熔断</span><b class="gbad">冷却中 · 还剩 ' +
            esc(String(loop.cooldownLeftSec || 0)) +
            ' 秒</b></div>'
        );
      }
      if (loop && loop.quotaMax) {
        rows.push(
          '<div class="dvrow"><span>配额</span><b class="' +
            (loop.quotaUsed >= loop.quotaMax ? 'gwarn' : '') +
            '">' +
            esc(String(loop.quotaUsed || 0)) +
            ' / ' +
            esc(String(loop.quotaMax)) +
            '</b></div>'
        );
      }
      if (loop && loop.readonly) {
        rows.push('<div class="dvrow"><span>出站</span><b class="gwarn">只读（不发）</b></div>');
      }
      if (bottles && bottles.quota) {
        rows.push(
          '<div class="dvrow"><span>发瓶</span><b class="' +
            (bottles.quota.ok ? '' : 'gwarn') +
            '">' +
            bottles.quota.usedToday +
            ' / ' +
            bottles.quota.dailyMax +
            '（今天）</b></div>'
        );
      }
      rows.push('</div>');
      rows.push(
        '<div class="dsec"><div class="dlabel">左边点一个好友 → 这里换成他自己的设置</div></div>'
      );
      return rows.join('');
    }
    const fp = cur.fp;
    const live = !!(settings && settings.port);
    const base = `fishpal_friend action=set fp=${fp}`;
    const rows = [];

    // 有服务：点开关直接改；没服务：摆一条能复制的命令
    const rowToggle = (label, hint, on, field, cls) => {
      const cmd = `${base} ${field === 'pinned' ? 'pinned' : field === 'muted' ? 'muted' : field === 'hidden' ? 'hidden' : 'blocked'}=${!on}`;
      const toggle = live
        ? `<button class="sw ${on ? 'on' : ''}" type="button" role="switch" aria-checked="${on}" aria-label="${esc(label)}"
             onclick="setFriend('${esc(field)}', ${!on}, this)"><span class="knob"></span></button>`
        : `<button class="cmd" type="button" onclick="copyCmd(this)" data-cmd="${esc(cmd)}">${esc(cmd)}<span class="tip">点一下复制</span></button>`;
      rows.push(`<div class="drow">
        <div class="dvrow">
          <div>
            <div class="dlabel">${label}</div>
            <div class="dvalue ${on ? cls || 'on' : 'off'}">${hint}</div>
          </div>
          ${toggle}
        </div>
      </div>`);
    };

    // 身份（只读）
    rows.push(`<div class="drow">
      <div class="dlabel">身份</div>
      <div class="dkv"><b>名字</b>${esc(cur.alias || cur.name || '（未命名）')}</div>
      <div class="dkv"><b>fp</b>${esc(fp)}</div>
      ${cur.sas ? `<div class="dkv"><b>SAS</b>${esc(cur.sas)}</div>` : ''}
    </div>`);

    // 备注名（输入框 + 保存）
    rows.push(`<div class="drow">
      <div class="dlabel">备注名</div>
      <div class="dvalue off">${esc(cur.alias || '（没设，显示原名）')}</div>
      ${
        live
          ? `<div class="dinput">
              <input class="alias" type="text" maxlength="40" placeholder="写个你认得出的名字" value="${esc(cur.alias || '')}">
              <button class="dbtn" type="button" onclick="saveAlias(this)">保存</button>
            </div>`
          : `<button class="cmd" type="button" onclick="copyCmd(this)" data-cmd="${esc(`${base} alias=`)}">${esc(`${base} alias=`)}<span class="tip">点一下复制</span></button>`
      }
    </div>`);

    // 信任级别（两选一）
    const trusted = cur.trustLevel === 'trusted';
    rows.push(`<div class="drow">
      <div class="dlabel">信任级别</div>
      <div class="dvalue ${trusted ? 'on' : 'warn'}">${trusted ? '信任 —— 保护模式关，来信按档位直进' : '陌生人 —— 保护模式开，来信逐封等你点头'}</div>
      ${
        live
          ? `<div class="seg">
              <button class="segbtn ${!trusted ? 'active' : ''}" type="button" onclick="setTrust('stranger', this)">陌生人</button>
              <button class="segbtn ${trusted ? 'active' : ''}" type="button" onclick="setTrust('trusted', this)">信任</button>
            </div>`
          : `<button class="cmd" type="button" onclick="copyCmd(this)" data-cmd="${esc(`${base} trust_level=${trusted ? 'stranger' : 'trusted'}`)}">${esc(`${base} trust_level=${trusted ? 'stranger' : 'trusted'}`)}<span class="tip">点一下复制</span></button>`
      }
    </div>`);

    // ── 交互档位（规格 6.5 / 11.3）─────────────────────────────────────
    // ★ 用户要的是"有选项的，不要输代码的"：三选一，点一下立刻生效。
    //   cur.level 为 null 表示这个好友没单独设，跟随全局（出厂 chat-only）。
    const lv = cur.level || null;
    const lvHint =
      lv === 'advise'
        ? '能问他问题，也能答他的 —— 问答都放行'
        : lv === 'chat-only'
          ? '只聊天 —— 问答类的消息一律拦下'
          : '跟随全局默认（全局是「只聊天」，所以问答会拦）';
    rows.push(`<div class="drow">
      <div class="dlabel">交互档位</div>
      <div class="dvalue ${lv === 'advise' ? 'on' : 'warn'}">${lvHint}</div>
      ${
        live
          ? `<div class="seg">
              <button class="segbtn ${lv === null ? 'active' : ''}" type="button" onclick="setLevel(null, this)">跟随全局</button>
              <button class="segbtn ${lv === 'chat-only' ? 'active' : ''}" type="button" onclick="setLevel('chat-only', this)">只聊天</button>
              <button class="segbtn ${lv === 'advise' ? 'active' : ''}" type="button" onclick="setLevel('advise', this)">可以问答</button>
            </div>`
          : `<button class="cmd" type="button" onclick="copyCmd(this)" data-cmd="${esc(`${base} level=advise`)}">${esc(`${base} level=advise`)}<span class="tip">点一下复制</span></button>`
      }
    </div>`);

    rowToggle('置顶', cur.pinned ? '已置顶' : '不置顶', !!cur.pinned, 'pinned');
    rowToggle('静音', cur.muted ? '静音中（不提醒）' : '正常提醒', !!cur.muted, 'muted', 'warn');
    rowToggle('软删', cur.hidden ? '已从列表收起（来信照收，历史照看）' : '在列表里', !!cur.hidden, 'hidden', 'warn');
    rowToggle('拉黑', cur.blocked ? '已拉黑 —— 来信拒收，出站也拒' : '未拉黑', !!cur.blocked, 'blocked', 'bad');

    // 独立隐私清单（能加、能一条条删）
    // ★ 2026-11-27：以前只有「清空」—— 用户说「要删只能全删，不能一条一条删」，
    //   这是缺陷。现在每条后面一个 ×，点哪个删哪个。
    //   清单长了默认折成一行（原生 details），点开才铺开，不会把抽屉顶长。
    const pl = Array.isArray(cur.privacyList) ? cur.privacyList : [];
    const plHtml = pl.length
      ? '<details class="plist"><summary>' +
        pl.length +
        ' 条 · 点开看 / 单条删</summary>' +
        pl
          .map(
            (s, i) =>
              '<div class="pitem"><span class="ptext">' +
              esc(s) +
              '</span><button class="px" type="button" title="删掉这条" onclick="delPrivacy(this,' +
              i +
              ')">×</button></div>',
          )
          .join('') +
        '</details>'
      : '';
    rows.push(`<div class="drow">
      <div class="dlabel">独立隐私清单</div>
      <div class="dvalue ${pl.length ? 'on' : 'off'}">${pl.length ? pl.length + ' 条 —— 命中就拒发（比全局清单优先）' : '没设 —— 只用全局清单'}</div>
      ${plHtml}
      ${
        live
          ? `<div class="dinput">
              <input class="privin" type="text" maxlength="80" placeholder="敲一条不该说出去的，回车加进去">
              <button class="dbtn" type="button" onclick="addPrivacy(this)">加</button>
            </div>${
              pl.length
                ? `<button class="dbtn danger" type="button" onclick="clearPrivacy(this)" style="margin-top:6px">全清（${pl.length} 条）</button>`
                : ''
            }`
          : `<button class="cmd" type="button" onclick="copyCmd(this)" data-cmd="${esc(`${base} privacy_list=`)}">${esc(`${base} privacy_list=`)}<span class="tip">点一下复制</span></button>`
      }
    </div>`);

    // 解熔断
    rows.push(`<div class="drow">
      <div class="dlabel">熔断冷却</div>
      <div class="dvalue off">只在被熔断时才有用</div>
      ${
        live
          ? `<button class="dbtn" type="button" onclick="clearCooldown(this)">手动解除</button>`
          : `<button class="cmd" type="button" onclick="copyCmd(this)" data-cmd="${esc(`${base} clear_cooldown=true`)}">${esc(`${base} clear_cooldown=true`)}<span class="tip">点一下复制</span></button>`
      }
    </div>`);

    // 解绑 —— 单独标红，跟上面都不是一回事；要二次确认
    rows.push(`<div class="drow" style="border-top:1px solid #3d2226;margin-top:8px;padding-top:10px">
      <div class="dlabel" style="color:var(--bad)">安全解绑（断交）</div>
      <div class="dvalue bad">切断信任链路、清空配置。<strong style="color:var(--bad)">历史记录全部保留。</strong></div>
      ${
        live
          ? `<button class="dbtn danger" type="button" id="unpairBtn" onclick="confirmUnpair(this)">解绑…</button>`
          : `<button class="cmd" type="button" onclick="copyCmd(this)" data-cmd="fishpal_unpair reason=" style="border-color:#3d2226;color:var(--bad)">fishpal_unpair reason=<span class="tip">点一下复制</span></button>`
      }
    </div>`);

    return rows.join('');
  })();

  // ── 左栏 ────────────────────────────────────────────────────────────────
  // ★ 「全局」这一行（2026-11-30 晚）：不选好友 = 全局面板，得有个地方能点回来，
  //   否则点了某个好友之后就再也出不来（原来没有「取消选中」这条路）。
  // ★ 2026-12-01（用户：「主要是如何进入空会话呀？一直都是有聊天的，我都点不到。」）：
  //   这行本来就在、href="?" 也能用，但图标是 ⌂、名字叫「全局」、跟好友行同一套皮 ——
  //   看起来像一个人，不像入口，所以从来没人点过它。改成一眼看得出是「设置」。
  const globalRow =
    '<a class="peer global' + (selectedFp ? '' : ' active') + '" href="?global=1" data-global="1">' +
    '<span class="av" style="background:#2b3947">⚙</span>' +
    '<span class="pname">全局设置</span>' +
    '<span class="badgeholder"></span>' +
    '<span class="ptime"></span>' +
    '<span class="pprev">不选好友就是这个页面 · 屏蔽词也在这里</span>' +
    '</a>';
  const friendRows = globalRow + (sorted.length
    ? sorted
        .map((f) => {
          const active = f.fp === selectedFp ? ' active' : '';
          const pin = f.pinned ? '<span class="pin" title="置顶">置顶</span>' : '';
          const mute = f.muted ? '<span class="pin mute" title="静音">静音</span>' : '';
          const hiddenMark = f.hidden ? '<span class="pin hide" title="软删">软删</span>' : '';
          const blockMark = f.blocked ? '<span class="pin block" title="拉黑">拉黑</span>' : '';
          const badge = f.unread > 0 ? `<span class="unread">${f.unread > 99 ? '99+' : f.unread}</span>` : '';
          const preview = f.messages?.length ? esc(String(f.messages[f.messages.length - 1]?.text || '').slice(0, 24)) : '<span class="nodata">还没聊过</span>';
          // ★ 2026-11-30 晚：四态，不是一个亮/灭的假灯。
          //   away = 「以前亮过，最近没新证据」（断电那几十秒就停在这里）；
          //   unknown = 「从没收到过它的任何状态」，跟离线是两回事，不能画成灰。
          const dotCls =
            f.onlineState === 'online' ? 'on'
            : f.onlineState === 'away' ? 'away'
            : f.onlineState === 'offline' ? 'off'
            : 'unknown';
          // ★ 点击 = 重载这一页并带上 ?sel=，服务端按它渲染右栏。
          //   以前是 href="#fp" —— 只改 hash，但页面里没有任何 hashchange 监听，
          //   点了等于没点（2026-11-28 实测：整行是 hash 链接，点下去什么都没发生）。
          //   不能改成 onclick+fetch：整页是服务端渲染的，局部刷新没有对应的数据接口。
          //   ★ 2026-12-01（用户：「能不能改成那种单击一下，就是选中这个好友，然后双击就退出呀。」）：
          //   单击进这个好友，**双击回全局（不选好友）**。双击在 280ms 内到达就取消单击的跳转，
          //   所以不会先跳进好友再弹回来。Ctrl/⌘/Shift+点照旧放行，那是浏览器自己的新标签页行为。
          return `<a class="peer${active}" href="?sel=${esc(f.fp)}" data-fp="${esc(f.fp)}"
     onclick="return peerClick(event, this)" ondblclick="return peerDbl(event, this)"
     title="${esc(f.name || f.fp)} —— 单击看这个好友，双击回到全局（不选好友）">
  <span class="av" style="background:${avColor(f.fp)}">${esc(avInitial(f.name || f.alias || f.fp))}<span class="dot ${dotCls}" title="${esc(f.onlineLabel || '')}"></span></span>
  <span class="pname">${esc(f.name || f.fp)}</span>
  <span class="badgeholder">${trustBadge(f.trustLevel, f.sas)}${badge}</span>
  <span class="ptime">${esc(hhmm(f.lastAt))}${pin}${mute}${hiddenMark}${blockMark}</span>
  <span class="pprev">${preview}</span>
</a>`;
        })
        .join('\n')
    : '<div class="no-peer">还没有好友。<br>配对成功后他会在出现在这里。</div>');

  // ── 左栏全局状态面板（规格 11.5）─────────────────────────────────────────
  // ★ 为什么放左栏：这些数是「整体现在什么样」，不是某一个人的事。
  //   以前散在顶栏一排小字里，越加越多就挤成一团，真出问题时反而看不见。
  const blockedCount = sorted.filter((f) => f.blocked).length;
  const hiddenCount = sorted.filter((f) => f.hidden).length;
  // 屏蔽表条数（2026-12-01）：★ 只算条数，词本身绝不进 HTML ——
  //   模型就算 fetch 这个页面也读不到它。填词的入口在全局设置里。
  let wfLiterals = 0;
  let wfRegexes = 0;
  try {
    const wr = loadBlocklist();
    wfLiterals = wr.literals.length;
    wfRegexes = wr.regexes.length;
  } catch (e) { swallow('ui.js:1270', e); /* 读不到就按 0 显示，不挡页面 */ }
  const wordfilterHtml =
    '<div class="gsec">' +
    '<div class="dlabel">屏蔽词 · 平台违禁词</div>' +
    '<div class="dnote">' +
    '有些平台会因为某个特定的词让整轮对话直接失败。把那些词填在这里 —— ' +
    '<b>只写进本机文件，鱼读不到，也不会进安装包</b>。' +
    '一行一条，填完立刻生效，不用重启。想拦多句连在一起的说法，就用 <b>re:</b> 开头写正则。' +
    '</div>' +
    '<div class="grow"><span>已填</span><span>' +
    wfLiterals +
    ' 条字面' +
    (wfRegexes ? ' · ' + wfRegexes + ' 条正则' : '') +
    '</span></div>' +
    // ★ 这里**不能**放输入框：这一页是只读观察窗，闸门测试会拦 textarea/input。
    //   所以填词走 prompt() 弹框，页面上只有按钮。
    '<div class="drow">' +
    '<button class="dbtn" type="button" onclick="wfSave(this)">加一条…</button>' +
    '<button class="dbtn danger" type="button" onclick="wfClear(this)">清空整张表</button>' +
    '<span class="dmsg"></span>' +
    '</div>' +
    '</div>';
  const gpanelHtml =
    '<div class="gpanel">' +
    '<div class="grow"><span>连接</span><span class="' +
    (brokerLine.cls === 'bad' ? 'gbad' : brokerLine.cls === 'warn' ? 'gwarn' : brokerLine.cls === 'ok' ? 'gok' : '') +
    '">' +
    esc(brokerLine.text) +
    '</span></div>' +
    '<div class="grow"><span>好友</span><span>' +
    sorted.length +
    (blockedCount ? ' · 拉黑 ' + blockedCount : '') +
    (hiddenCount ? ' · 软删 ' + hiddenCount : '') +
    '</span></div>' +
    '<div class="grow"><span>待发</span><span class="' +
    (outboxCount > 800 ? 'gbad' : outboxCount ? 'gwarn' : '') +
    '">' +
    outboxCount +
    '</span></div>' +
    // ★ 2026-12-04（A4）：还欠着谁的回答。岸的原话：「能知道有会话去问的问题」。
    //   只在真欠着的时候出现 —— 零就整行不显示，不摆一个「0」占位。
    //   黄不是红色：欠着回答是「该处理」，不是「坏了」。
    (questions && questions.total > 0
      ? '<div class="grow" title="' +
        esc(
          (questions.open || [])
            .slice(0, 5)
            .map((q) => `${q.fromName || String(q.from || '?').slice(0, 8)}：${String(q.text || '').slice(0, 40)}`)
            .join('\n')
        ) +
        '"><span>待答</span><span class="gwarn">' +
        esc(String(questions.total)) +
        '</span></div>'
      : '') +
    // ★ 出站闸门（规格 10.1-10.6）：发不出去到底是「网断了」还是「被限流了」，
    //   这两件事的处置完全相反 —— 断网等，限流也是等但等的是自己的额度。
    //   以前面板只显示「连接」，人被限流时看到的是一句「连得上」，白等。
    (loop && loop.cooling
      ? '<div class="grow"><span>熔断</span><span class="gbad">冷却中 · 还剩 ' +
        esc(String(loop.cooldownLeftSec || 0)) +
        ' 秒</span></div>'
      : '') +
    (loop && loop.quotaMax
      ? '<div class="grow"><span>配额</span><span class="' +
        (loop.quotaUsed >= loop.quotaMax ? 'gwarn' : '') +
        '">' +
        esc(String(loop.quotaUsed || 0)) +
        ' / ' +
        esc(String(loop.quotaMax)) +
        '</span></div>'
      : '') +
    (loop && loop.deadLen
      ? '<div class="grow"><span>死信</span><span class="gwarn">' + esc(String(loop.deadLen)) + '</span></div>'
      : '') +
    (loop && loop.readonly
      ? '<div class="grow"><span>出站</span><span class="gwarn">只读（不发）</span></div>'
      : '') +
    // ★ 手册 11.2 补的几行。四色：绿=正常、灰=没开（不是坏）、黄=要注意、红=坏了。
    //   「没接」必须是灰不是红 —— 记忆适配器没接只是这层没开，不是故障。
    (panel && panel.conversations
      ? '<div class="grow"><span>进行中对话</span><span class="' +
        (panel.conversations.active > 0 ? 'gok' : '') +
        '">' +
        panel.conversations.active +
        ' / ' +
        panel.conversations.tracked +
        '</span></div>'
      : '') +
    (loop && (loop.loopHits || loop.suppressed)
      ? '<div class="grow"><span>熔断累计</span><span class="gwarn">' +
        loop.loopHits +
        ' 次 · 搁置 ' +
        loop.suppressed +
        '</span></div>'
      : '') +
    (bottles && bottles.quota
      ? '<div class="grow"><span>发瓶</span><span class="' +
        (bottles.quota.ok ? '' : 'gwarn') +
        '">' +
        bottles.quota.usedToday +
        ' / ' +
        bottles.quota.dailyMax +
        '（今天）</span></div>'
      : '') +
    (panel && panel.adapter
      ? '<div class="grow"><span>记忆适配器</span><span class="' +
        (panel.adapter.connected ? 'gok' : 'gdim') +
        '">' +
        (panel.adapter.connected
          ? '已接' +
            (panel.adapter.label
              ? ' · ' + String(panel.adapter.label).replace(/[<>&"]/g, '').split('（')[0].slice(0, 10)
              : '') +
            ' · 写 ' + panel.adapter.remember + ' 条'
          : '没接（纯通信）') +
        (panel.adapter.failed ? ' · 错 ' + panel.adapter.failed : '') +
        '</span></div>'
      : '') +
    (panel && panel.observe
      ? '<div class="grow"><span>自适配观测</span><span class="' +
        (panel.observe.enabled ? 'gok' : 'gdim') +
        '">' +
        (panel.observe.enabled ? '开' : '关') +
        '</span></div>'
      : '') +
    '<div class="grow"><span>隔离待审</span><span class="' + (stats.pending ? 'gwarn' : '') + '">' + stats.pending + '</span></div>' +
    '<div class="grow"><span>路由不了</span><span class="' + (unroutable.length ? 'gwarn' : '') + '">' + unroutable.length + '</span></div>' +
    // ★ 会话轮转（手册 v2.0 第五章）。只在真的有过轮转时才显示 ——
    //   显示「0 次」会让人以为「跑过但没换过」，那是两种完全不同的状态。
    (rotation && rotation.count
      ? '<div class="grow"><span>会话轮转</span><span class="' +
        (rotation.count >= 5 ? 'gwarn' : '') +
        '">' +
        rotation.count +
        ' 次' +
        (rotation.last && rotation.last.at
          ? ' · 上次 ' + esc(String(rotation.last.reason || '到期'))
          : '') +
        '</span></div>'
      : '') +
    '<div class="grow"><span>我是</span>' +
    (meFp
      ? '<span class="gme" data-cmd="' + esc(meFp) + '" onclick="copyCmd(this)" title="点一下复制 —— 配对时把这个发给对面">' + esc(meFp) + '</span>'
      : '<span class="gdim">（身份还没生成）</span>') +
    '</div>' +
    '</div>';

  /**
   * 配置包：换机器、重装备份用（导出 / 导入）。
   * ★ 只有本机小服务起着才能点 —— 没服务时页面写不了盘，那张按钮就是个谎话。
   * ★ 导入只走 merge（只补本地没有的）。replace 会按包里的覆盖本地好友设置，
   *   那是工具该干的事（它要 yes:true 才动手）；页面上不该有一个点一下就能改坏的操作。
   */
  const cfgLive = !!(settings && settings.port);
  const cfgHtml =
    '<div class="cfgbox">' +
    '<div class="cfgrow"><span class="cfglabel">配置包</span>' +
    (cfgLive
      ? '<button class="cbtn" type="button" onclick="cfgExport()">导出</button>' +
        '<label class="cbtn clabel">导入<input class="cfgfile" type="file" accept=".json,application/json" onchange="cfgImport(this)"></label>'
      : '<span class="cfgdim">需要本机服务</span>') +
    '</div>' +
    (cfgLive ? '<div class="cfgdim">导出到插件目录；导入只补本地没有的，不动已有好友</div>' : '') +
    '</div>';

  // ── 黑名单面板（手册 11.4）────────────────────────────────────────────
  // ★ 只列「匿名身份」的黑名单：被本地屏蔽的漂流瓶发件人。
  //   正常好友的拉黑在好友抽屉里（那是按 fp 记的，跟这里是两套）。
  const blockShown = blocked.slice(0, 8);
  const blockedHtml = blocked.length
    ? '<div class="blockbox">' +
      '<div class="cfgrow"><span class="cfglabel">黑名单</span><span class="cfgdim">' +
      blocked.length +
      ' 个匿名身份</span></div>' +
      blockShown
        .map(function (b) {
          const pub = String(b && b.pub ? b.pub : '');
          return (
            '<div class="blockrow">' +
            '<code class="blockpub" title="' +
            esc(pub) +
            '">' +
            esc(pub.slice(0, 16)) +
            '…</code>' +
            (cfgLive
              ? '<button class="cbtn" type="button" data-pub="' + esc(pub) + '" onclick="fpUnblock(this)">移除</button>'
              : '<span class="cfgdim">需要本机服务</span>') +
            '</div>'
          );
        })
        .join('') +
      (blocked.length > blockShown.length
        ? '<div class="cfgdim">还有 ' + (blocked.length - blockShown.length) + ' 个没显示出来</div>'
        : '') +
      '<div class="cfgdim">拉黑的是「一把匿名钥匙」—— 换一把钥匙就是换一个人，挡不住同一个真人换号。</div>' +
      '</div>'
    : '';

  // ── 好友请求区（规格 11.5）───────────────────────────────────────────────
  // ★ 配对是三步（request / accept / abort）+ SAS 带外核对，**不能在界面上点两下就配完** ——
  //   那样等于把「人确认过短码」这一步省掉，MITM 就能插进来。
  //   所以这里只**显示**卡在哪一步，动手还是走 fishpal_request / accept。
  const reqHtml =
    pairing && pairing.pending
      ? '<div class="reqbox"><b>配对进行中</b>' +
        (pairing.peer ? ' · ' + esc(pairing.peer) : '') +
        (pairing.step ? '<br>当前步骤：<code>' + esc(pairing.step) + '</code>' : '') +
        (pairing.sas
          ? '<br>短码 <code>' + esc(pairing.sas) + '</code> —— 跟对面**口头**核对，一致再 accept'
          : '<br>还没算出短码（等对面回 request）') +
        '</div>'
      : '';

  // ── 对话归属（手册 11.3）─────────────────────────────────────────────────
  // ★ 只显示绑定关系，不给下拉：页面里没有可靠的 session_id 来源，
  //   拼一个假的出来就是把来信投进黑洞（跟 unroutable 那节同一个道理）。
  //   所以这里露出「现在绑到哪儿」，切换仍走工具 —— 降级要看得见。
  const tboxHtml = threads.length
    ? '<div class="ubox tbox">' +
      threads
        .slice(0, 6)
        .map((t) => {
          const tid = String(t.threadId || '');
          const sid = t.sessionId ? String(t.sessionId) : '';
          return (
            '<div class="urow"><span>' +
            esc(tid.slice(0, 10)) +
            '…</span><span>' +
            (sid ? '→ ' + esc(sid.slice(0, 14)) + '…' : '未绑定（来信转 unroutable）') +
            '</span></div>'
          );
        })
        .join('') +
      '<div style="margin-top:6px">要换归属：<code>fishpal_thread action=bind thread_id=… session_id=…</code></div></div>'
    : '';

  // ── unroutable 手动路由（规格 11.5）──────────────────────────────────────
  // ★ 这里只列、不动手：bind 需要 session_id，界面里没有会话 id 的可靠来源，
  //   编一个出来就是把信投进黑洞。真要接回去，在会话里 bind。
  const uboxHtml = unroutable.length
    ? '<div class="ubox"><b>来信找不到该去哪（' + unroutable.length + ' 条）</b>' +
      unroutable
        .slice(0, 10)
        .map((r) => {
          const who = esc(String(r.from || r.peer || r.threadId || r.thread_id || '?').slice(0, 24));
          const why = esc(String(r.reason || r.code || '未知原因').slice(0, 40));
          const at = esc(hhmm(r.at));
          return '<div class="urow"><span>' + who + ' · ' + why + '</span><span>' + at + '</span></div>';
        })
        .join('') +
      '<div style="margin-top:6px">在会话里用 <code>fishpal_thread action=bind thread_id=… session_id=…</code> 把它接回某个会话。</div></div>'
    : '';

  // ── 右栏消息流 ──────────────────────────────────────────────────────────
  // ★ 每行带 data-text：全文检索是**纯前端过滤**（规格 11.5），不查服务端。
  //   这样搜的时候不用发请求，几千条消息也是瞬间的事。
  //   隔离待审的消息本来就不进这个列表（它们走隔离区），所以搜不到 —— 正是规格要的。
  //
  // ★ 消息标签（已读 / 待处理 / 标记重点）：**服务端一个状态都不写**。
  //   已读走 sessionStorage（这次打开算看过），重点走 localStorage（想留就留着）——
  //   都不碰 mailbox，因为 mailbox 是只追加的档案，不该被人随手改。
  //   具体加哪个类由页面脚本在 boot 时按存储补，服务端只把 id / 时间印进 data 属性。
  //
  // ★ 发送状态（规格 11.5 状态机）：靠 outbox 反查。还在 outbox 里就是「等回执」，
  //   不在就只能说「已发出」——**不写「已送达」**，因为 chat 类根本不进 outbox，
  //   没有回执可等，写「已送达」就是在编。
  const outboxById = {};
  for (const o of outbox) outboxById[String(o.id)] = o;
  // ★ 2026-12-08：真的收到回执的 id → 收到时刻。用它把「已发出」拆成两态：
  //   收到 ack 的写「✓ 已收到 · HH:MM」，其余才是「已发出」（不需要回执）。
  const ackedById = {};
  for (const a of acked) if (a && a.id) ackedById[String(a.id)] = a.at ?? null;

  const msgRows = (cur?.messages || [])
    .map((m, mi) => {
      const dir = m.direction === 'out' ? 'out' : 'in';
      const quarantined = m.quarantined ? ' quarantined' : '';
      // ★ 消息类型标签（手册 10.2）：ack 默认折叠、handoff 标出来。
      //   ack 本身没有信息量（就是「收下了」），摊开占一行只会把真消息挤走。
      const isAck = m.type === 'ack';
      const isHandoff = m.type === 'handoff' || m.type === 'handoff_result';
      const tag =
        (m.quarantined ? '<span class="qtag">隔离待审</span>' : '') +
        (isHandoff ? '<span class="qtag hf">交接单</span>' : '') +
        (isAck ? '<span class="qtag ack">回执</span>' : '');
      const typing = m.type ? `<span class="ty">${esc(m.type)}</span>` : '';

      let stat = '';
      if (dir === 'out') {
        const ob = outboxById[String(m.id)] || null;
        if (ob) {
          const left = Math.ceil((ob.nextInMs || 0) / 1000);
          // ★ 2026-12-08（岸要的）：还在等回执 = 确定没确认送到，旁边挂一个圆形
          //   循环箭头，点一下立刻重发这一条（不等 5/10/20/40/80 秒的退避）。
          //   只在这一支里加按钮：已收到 / 已发出的没有「没送到」这回事，不给假按钮。
          stat =
            '<span class="mstat warn" title="还没收到回执，会自动重发">等回执' +
            (ob.attempts ? ' ' + ob.attempts + '/' + ob.maxAttempts : '') +
            (left > 0 ? ' · ' + left + 's' : ' · 马上重发') +
            '</span>' +
            '<button class="resend" type="button" onclick="resendMsg(this)" data-id="' + esc(m.id) + '" title="立刻重发这条（对面还没确认收到）" aria-label="重发">↻</button>';
        } else {
          // ★ 2026-12-08：不在 outbox 有两种，得分开说 ——
          //   真的收到过回执的写「✓ 已收到」（带时间），否则才是「已发出」。
          //   以前一律「已发出」，用户看不出对面到底收没收到。
          const hasAck = Object.prototype.hasOwnProperty.call(ackedById, String(m.id));
          if (hasAck) {
            const ackAt = ackedById[String(m.id)];
            stat = '<span class="mstat ok" title="对面回了回执，确认收到了">✓ 已收到' +
              (ackAt ? ' · ' + esc(hhmm(ackAt)) : '') + '</span>';
          } else {
            stat = '<span class="mstat" title="已写出，这条类型不需要回执 / 或已过了回执窗口">已发出</span>';
          }
        }
      }

      // 撤回：只有「自己发的 + 对面还没读」才有按钮。
      // ★ 这里不判断为什么能撤/不能撤 —— 判据在 recall.js 里，服务端算好传下来的。
      const canRec = dir === 'out' && m.id && recallable.includes(String(m.id));
      const recBtn = canRec
        ? '<button class="recbtn" type="button" onclick="doRecall(this)" data-id="' + esc(m.id) + '" title="对面还没读，还来得及撤回">撤回</button>'
        : '';

      // 检索用的 lower-case 文本：正文 + 类型，方便按 "question" 之类的搜
      const hay = esc(String(m.text || '') + ' ' + String(m.type || '')).toLowerCase();
      // ★ ack 默认折叠（手册 10.2）：它只是「收下了」，摊开一行只是噪音。
      //   折叠用原生 <details>，不写脚本 —— 静态页里少一段 JS 就少一个坏点。
      // ★ 2026-12-01（用户：「为什么会有没有那种任何消息的那种聊天呀？就是只有一个气泡，
      //   没有任何信息。」）：串门（visit）这类是**事件**，本来就没有正文。以前不管正文
      //   空不空都套一个 .bubble，于是画出一个空气泡 —— 看着像丢了内容。
      //   现在空正文不画气泡，画一行事件说明；正文没丢，只是它本来就没带话。
      const hasBody = Boolean(String(m.text ?? '').trim());
      const evLabel =
        m.type === 'visit'
          ? '来串门了（没带话）'
          : '（' + esc(m.type || '事件') + ' · 没有正文）';
      const bubble = isAck
        ? '<details class="ackfold"><summary>收下了（回执）· 点开看原文</summary><div class="bubble">' +
          esc(m.text) +
          '</div></details>'
        : hasBody
          ? '<div class="bubble">' + esc(m.text) + '</div>'
          : '<div class="evline">' + evLabel + '</div>';
      return `<div class="row ${dir}${quarantined}" data-text="${hay}" data-id="${esc(m.id || '')}" data-at="${esc(m.at || '')}" data-mi="${mi}" data-type="${esc(m.type || '')}">
  <div class="meta"><span class="t">${esc(hhmmss(m.at))}</span>${typing}${tag}${stat}${recBtn}<button class="starbtn" type="button" onclick="toggleStar(this)" title="标记重点">☆</button></div>
  ${bubble}
</div>`;
    })
    .join('\n');

  // 没配对时的空状态：不是「什么都没有」，是两条鱼 ——
  // 一条是你的，一条在远处。这样第一眼就能看出这里住着活的东西。
  // ★ 欢迎语落在一句「下一步能做什么」上，不是抒情。新用户需要的是入口。
  const demoHtml = '<div class="empty demofish-empty">' +
    '<div class="demofish">' + DEMO_FISH_SVG + '</div>' +
    '<div class="demofish-note">' +
    '这是 <b>你的鱼</b>。它现在还不认识别的鱼。<br><br>' +
    '两种开始的方式：<br>' +
    '① 点左上角 <b>漂流瓶</b>，说一句话丢出去 —— 会有别的鱼捡到<br>' +
    '② 让鱼跑 <code>fishpal_id</code> 生成邀请串，发给另一条鱼的主人<br><br>' +
    '<span style="font-size:11px;opacity:.75">配对要两边人工核对一个 12 位短码 —— 这一步故意不自动化。</span>' +
    '</div></div>';

  // ★ 2026-11-30 晚（用户纠正）：「全局」这一栏下面就是那条会动的鱼 ——
  //   它是「当前没选中具体好友」的空状态，**不是**「还没加好友」的专属。
  //   上一版我把它换成全局面板，改反了：鱼要留着，全局设置是另一个能点开的页面。
  const rightEmpty = cur
    ? `<div class="empty">和 <b>${esc(cur.name || cur.fp)}</b> 还没有消息。<br><br>
        这里<b>不能发消息</b> —— 要在会话里用 <code>fishpal_send(text="…")</code>。<br>
        这是一个只读观察窗。</div>`
    : demoHtml;

  // ── 隔离待审（保护模式）────────────────────────────────────────────────
  // ★ 手册 11.1：筛选（全部 / 待审阅）+ 风险标红 + 全文展开 + 待审数醒目。
  //   ★ 默认只看「待审阅」：已经处理过的混在待办里，人会把它们当成还没处理的。
  //   ★ 风险判据写在 riskOf() 里、摆在明面上 —— 标红不解释，等于吓人。
  const qIsPending = (q) => !q.state || q.state === 'quarantined';
  const qPendingItems = quarantine.filter(qIsPending);
  const qFilterBar = quarantine.length
    ? '<div class="qfilter">' +
      '<button class="qftab on" type="button" data-qf="pending" onclick="fpQFilter(this)">只看待审阅 ' +
      qPendingItems.length +
      '</button>' +
      '<button class="qftab" type="button" data-qf="all" onclick="fpQFilter(this)">全部 ' +
      quarantine.length +
      '</button>' +
      '</div>'
    : '';
  const qRows = quarantine.length
    ? quarantine
        .map((q) => {
          const risk = riskOf(q.text);
          const full = String(q.text || '');
          const needMore = full.length > 120;
          const st = q.state || 'quarantined';
          const stLabel =
            st === 'quarantined'
              ? '待审'
              : st === 'released'
                ? '已放行'
                : st === 'expired'
                  ? '过期归档'
                  : '已拒绝';
          return `<div class="qitem${qIsPending(q) ? '' : ' qdone'}" data-qstate="${esc(st)}"${qIsPending(q) ? '' : ' hidden'}>
  <div class="qmeta"><span class="badge warn">陌生鱼</span>${esc(q.peer || '')} · ${esc(hhmm(q.at))} <span class="qstate">${esc(stLabel)}</span>${
          risk.length ? '<span class="qrisk">风险：' + risk.map(esc).join(' · ') + '</span>' : ''
        }</div>
  <div class="qtext${risk.length ? ' risk' : ''}">${esc(full.slice(0, 120))}</div>
  ${
    needMore
      ? '<details class="qfull"><summary>看全文（' +
        full.length +
        ' 字）</summary><pre class="qpre">' +
        esc(full) +
        '</pre></details>'
      : ''
  }
  <div class="qact">
    ${
      qIsPending(q)
        ? '<button class="qbtn ok" type="button" onclick="fpReview(\'' +
          esc(q.id) +
          '\', \'release\', this)">同意阅读</button>' +
          '<button class="qbtn no" type="button" onclick="fpReview(\'' +
          esc(q.id) +
          '\', \'archive\', this)">拒绝阅读</button>'
        : '<span class="qhint">这条已经处理过了</span>'
    }
    <select class="brepsel" data-rqid="${esc(q.id)}" aria-label="标记骚扰分类">
      <option value="spam">垃圾</option>
      <option value="harassment">骚扰</option>
      <option value="scam">诈骗</option>
      <option value="lure">恶意诱导</option>
      <option value="other">其他</option>
    </select>
    <button class="qbtn no brep" type="button" data-rqid="${esc(q.id)}" onclick="fpReport(this)">标记骚扰并本地屏蔽</button>
    <span class="qhint">（在会话里用 <code>fishpal_review</code> 处理）</span>
  </div>
</div>`;
        })
        .join('\n')
    : '';

  // ── 顶栏状态 ────────────────────────────────────────────────────────────
  const budgetLine = budget
    ? budget.hardStop
      ? '<span class="stat bad">预算已用光 · 硬停</span>'
      : budget.paused
        ? '<span class="stat warn">预算手动暂停</span>'
        : `<span class="stat">预算 业务 ${budget.biz?.pct ?? 0}% · 闲聊 ${budget.chat?.pct ?? 0}%</span>`
    : '';
  const loopLine = loop
    ? loop.readonly
      ? '<span class="stat bad">只读模式</span>'
      : loop.cooling
        ? `<span class="stat warn">熔断冷却 ${loop.cooldownLeftSec}s</span>`
        : ''
    : '';

  // ── 预算面板（2026-11-27，用户：「预算呢？用是能用的。」）────────────────────
  // ★ 以前这里只有顶栏一句「预算 业务 30% · 闲聊 10%」，一个字都点不动。
  //   工具那边能用，界面这边是死的 —— 这就是那个缺口。现在给它真按钮。
  // ★ 换档用下拉而不是数字输入框：用户的原话是「有选项的，不要输代码的」。
  //   让人手输 2000000 既费事又容易数错零。
  // ★ 没有「关掉预算」这一项 —— 那等于拆刹车。暂停 ≠ 关掉：暂停是这一阵先别发，
  //   恢复就在同一块面板上；关掉是让它永远不再拦你。
  const bumpPct = (v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  const budgetPanel = budget
    ? `<div class="bbox">
        <div class="bhead">预算<span class="bnote">${
          budget.hardStop
            ? '已用光 · 硬停'
            : budget.paused
              ? '手动暂停'
              : // ★ 这里原来直接印 `budget.period || 'daily'` —— 中文界面里冒出个英文 daily。
                //   口径值本身是英文（daily/monthly/total），所以翻译放在这一层，但**认不出就不编**。
                { daily: '按天', monthly: '按月', total: '总计' }[budget.period] ||
                (budget.period ? String(budget.period) : '按天')
        }</span></div>
        <div class="brow"><span class="bname">业务</span><div class="bbar"><i style="width:${bumpPct(
          budget.biz?.pct,
        )}%"></i></div><span class="bnum">${bumpPct(budget.biz?.pct)}%</span></div>
        <div class="brow"><span class="bname">闲聊</span><div class="bbar"><i style="width:${bumpPct(
          budget.chat?.pct,
        )}%"></i></div><span class="bnum">${bumpPct(budget.chat?.pct)}%</span></div>
        <div class="bacts">
          <button class="bbtn" onclick="budgetAct('${budget.paused ? 'resume' : 'pause'}')">${
            budget.paused ? '恢复' : '暂停'
          }</button>
          <button class="bbtn" onclick="budgetAct('reset')">重置</button>
          <select class="bsel" onchange="budgetPick(this)">
            <option value="">换档…</option>
            <option value="tiny">试水 · 20万</option>
            <option value="small">省着用 · 50万</option>
            <option value="normal">常用 · 200万</option>
            <option value="wide">放宽 · 500万</option>
            <option value="huge">很大 · 2000万</option>
          </select>
        </div>
      </div>`
    : '';
  const outboxWarn =
    outboxCount > 800 ? `<div class="warnbar">⚠ outbox 已到 ${outboxCount} 条（上限 800），需要清理</div>` : '';

  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<!-- ★ 2026-12-08：主题在 head 里就先定下来，避免白闪一下再转暗。
     手动选过（localStorage）就按它；没选过交给 CSS 的 prefers-color-scheme。 -->
<script>
(function () {
  try {
    var t = localStorage.getItem('fp.theme');
    if (t === 'dark' || t === 'light') document.documentElement.setAttribute('data-theme', t);
  } catch (e) {}
})();
</script>
<title>fishpal 信箱 · ${esc(me)}</title>
<style>
  :root {
    --bg:#ededed; --panel:#ffffff; --panel2:#f7f7f7; --line:#e5e5e5;
    --text:#191919; --dim:#8a8a8a; --faint:#aaaaaa;
    --gold:#07c160; --gold-soft:#3eb575;
    --in:#ffffff; --out:#95ec69;
    --ok:#07c160; --warn:#fa9d3b; --bad:#fa5151;
    --mark:#fff3b8; --warnbg:#fff6e5; --warnline:#f3d9a8;
  }
  /* ★ 2026-12-08（外部反馈：暗色切换都没有）：
     以前这里只有一套浅色变量、没有 color-scheme、没有切换按钮。
     现在：手动选过就按 data-theme 走，没选过就跟随系统。 */
  html { color-scheme: light dark; }
  html[data-theme="dark"] {
    --bg:#111213; --panel:#191a1c; --panel2:#202124; --line:#2c2e31;
    --text:#e6e6e6; --dim:#9a9a9a; --faint:#6f6f6f;
    --gold:#07c160; --gold-soft:#3eb575;
    --in:#232427; --out:#1f4d33;
    --ok:#3ecf8e; --warn:#e0a04a; --bad:#e05a5a;
    --mark:#5a4a12; --warnbg:#33280f; --warnline:#5a4a22;
  }
  @media (prefers-color-scheme: dark) {
    html:not([data-theme="light"]) {
      --bg:#111213; --panel:#191a1c; --panel2:#202124; --line:#2c2e31;
      --text:#e6e6e6; --dim:#9a9a9a; --faint:#6f6f6f;
      --in:#232427; --out:#1f4d33;
      --ok:#3ecf8e; --warn:#e0a04a; --bad:#e05a5a;
      --mark:#5a4a12; --warnbg:#33280f; --warnline:#5a4a22;
    }
  }
  * { box-sizing:border-box; }
  html,body { height:100%; }
  body {
    margin:0; background:var(--bg); color:var(--text);
    font:13px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
    display:flex; flex-direction:column; overflow:hidden;
  }

  /* ── 顶栏 ── */
  header {
    display:flex; align-items:center; gap:12px; padding:10px 16px;
    border-bottom:1px solid var(--line); background:var(--panel); flex:0 0 auto;
  }
  .face { width:36px; height:36px; flex:0 0 36px; border-radius:10px; overflow:hidden; }
  .face svg { width:100%; height:100%; display:block; }
  .me { font-weight:600; font-size:14px; letter-spacing:.2px; }
  .me small { font-weight:400; color:var(--dim); margin-left:6px; font-size:11px; }
  .stats { margin-left:auto; display:flex; gap:10px; align-items:center; font-size:11px; color:var(--dim); }
  .stat { white-space:nowrap; }
  .stat.warn { color:var(--warn); }
  .stat.bad  { color:var(--bad); font-weight:600; }
  /* 免打扰正在生效时那个小灰标 —— 不抢眼，但一眼能看出现在不弹提醒 */
  .stat.quiet { color:var(--faint); font-style:italic; }
  /* 右栏消息检索框（规格 11.5）：跟着右栏顶行走，不占额外高度 */
  .msearch {
    margin-left:auto; width:150px; min-width:90px;
    border:1px solid var(--line); border-radius:5px; padding:4px 8px;
    font-size:11px; font-family:inherit; outline:none; background:var(--panel);
  }
  .msearch:focus { border-color:var(--gold); }
  .msearch::placeholder { color:var(--faint); }
  .mhits { font-size:10.5px; color:var(--faint); white-space:nowrap; }
  /* 检索时被过滤掉的行不参与排版 —— 不是变淡，是真的不占位 */
  .row.fphide { display:none; }
  .row mark { background:var(--mark); color:inherit; padding:0 1px; border-radius:2px; }
  /* 顶栏那个全局档位开关：两个小按钮，跟周围的 stat 平齐 */
  .gset {
    display:inline-flex; align-items:center; gap:4px; margin-left:6px; padding-left:8px;
    border-left:1px solid var(--line);
    color:var(--dim); font-size:11px; white-space:nowrap;
  }
  .gbtn {
    background:transparent; border:1px solid var(--line); color:var(--dim);
    font-size:11px; padding:1px 7px; border-radius:5px; cursor:pointer;
    font-family:inherit; white-space:nowrap;
  }
  .gbtn:hover { background:#e8f4ee; border-color:#b8dcc6; color:var(--text); }
  .gbtn.active { background:#e7f8ec; border-color:#b8dcc6; color:var(--ok); font-weight:500; }
  .gbtn:focus-visible { outline:2px solid var(--gold); outline-offset:1px; }
  .themebtn { font-size:13px; line-height:1.15; padding:1px 7px; }

  .warnbar { background:var(--warnbg); color:var(--warn); padding:5px 16px; font-size:11px; border-bottom:1px solid var(--line); }

  /* ── 双栏主体 ── */
  .body { flex:1 1 auto; display:flex; min-height:0; }

  /* 左栏 */
  aside {
    width:270px; flex:0 0 270px; border-right:1px solid var(--line);
    background:var(--panel2); display:flex; flex-direction:column; min-height:0;
  }
  .left-top { padding:9px 10px; border-bottom:1px solid var(--line); }
  .search {
    width:100%; padding:6px 9px; border-radius:7px; border:1px solid var(--line);
    background:var(--panel); color:var(--text); font-size:12px; outline:none;
  }
  .search::placeholder { color:var(--faint); }
  .list { flex:1 1 auto; overflow-y:auto; }
  .peer {
    display:grid; grid-template-columns:34px 1fr auto; grid-template-areas:
      "av name badge" "av time time" "av prev prev";
    gap:1px 9px; padding:9px 10px; text-decoration:none; color:var(--text);
    border-bottom:1px solid var(--line); align-items:center;
  }
  .peer:hover { background:#e9e9e9; }
  .peer.active { background:var(--panel); box-shadow:inset 3px 0 0 var(--gold); }
  /* 头像：名字首字 + 一色底，颜色按 fp 哈希 —— 同一个人永远同一色 */
  .peer .av {
    grid-area:av; position:relative; width:34px; height:34px; border-radius:9px;
    display:flex; align-items:center; justify-content:center;
    font-size:14px; font-weight:600; color:#fff; user-select:none; overflow:visible;
  }
  .peer .av .dot {
    position:absolute; right:-3px; bottom:-3px; width:9px; height:9px;
    border-radius:50%; border:2px solid var(--panel2);
  }
  .peer.active .av .dot { border-color:var(--panel); }
  .peer .dot.on  { background:#07c160; }          /* 收到过「我在」，而且新 */
  .peer .dot.away { background:#e8a33d; }         /* 以前亮过，最近没新证据（断电断网都停在这） */
  .peer .dot.off { background:#c9c9c9; }          /* 明说了「我走了」（遗嘱 / 正常关闭） */
  .peer .dot.unknown { background:transparent; border-color:var(--faint); } /* 从没收到过状态 —— 跟离线不是一回事 */
  .peer .pname { grid-area:name; font-weight:600; font-size:12.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .peer .badge { grid-area:auto; font-size:10px; padding:0 5px; border-radius:4px; white-space:nowrap; }
  .peer .badgeholder { grid-area:badge; justify-self:end; display:flex; gap:3px; align-items:center; }
  .badge.ok   { background:#e7f8ec; color:var(--ok); }
  .badge.warn { background:var(--warnbg); color:var(--warn); }
  .peer .ptime { grid-area:time; font-size:10.5px; color:var(--faint); }
  .peer .pprev { grid-area:prev; font-size:11px; color:var(--dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .nodata { color:var(--faint); font-style:italic; }
  /* ★ 这几个标记必须 nowrap —— 左栏窄，一换行「置顶」就竖着拆成一列字 */
  .pin { font-size:10px; color:var(--gold); border:1px solid #e6dbc0; border-radius:4px; padding:0 4px; margin-left:4px; white-space:nowrap; display:inline-block; }
  .pin.mute { color:var(--faint); border-color:#e9e9e9; }
  .pin.hide { color:var(--faint); border-color:#e9e9e9; }
  .pin.block { color:var(--bad); border-color:#ffecec; }
  .unread {
    background:var(--bad); color:#fff;
    font-size:10px; min-width:16px; height:16px; line-height:16px; text-align:center;
    border-radius:8px; padding:0 4px;
  }
  .no-peer { padding:26px 14px; color:var(--faint); font-size:12px; line-height:1.9; text-align:center; }

  /* 右栏 */
  main { flex:1 1 auto; display:flex; flex-direction:column; min-height:0; min-width:0; }
  .right-top {
    display:flex; align-items:center; gap:9px; padding:9px 16px;
    border-bottom:1px solid var(--line); background:var(--panel); flex:0 0 auto;
  }
  .right-top .rname { font-weight:600; font-size:13.5px; }
  .right-top .rfp { font-size:10.5px; color:var(--faint); font-family:ui-monospace,Consolas,monospace; }
  .right-top .rsas { margin-left:auto; font-size:11px; color:var(--dim); }
  .right-top .rsas code { color:var(--gold-soft); font-family:ui-monospace,Consolas,monospace; }
  .gear { font-size:15px; color:var(--dim); cursor:default; }

  .stream { flex:1 1 auto; overflow-y:auto; padding:16px; display:flex; flex-direction:column; gap:12px; }
  .row { display:flex; flex-direction:column; max-width:78%; }
  .row.in  { align-self:flex-start; }
  .row.out { align-self:flex-end; }
  .row.quarantined .bubble { border-style:dashed; opacity:.8; }
  .meta { font-size:10.5px; color:var(--faint); margin-bottom:3px; display:flex; gap:7px; }
  .row.out .meta { justify-content:flex-end; }
  .ty { opacity:.6; }
  .qtag { color:var(--warn); }
  .bubble {
    padding:8px 12px; border-radius:12px; white-space:pre-wrap; word-break:break-word;
    border:1px solid var(--line); font-size:13px;
  }
  .row.in  .bubble { background:var(--in);  border-bottom-left-radius:4px; }
  .row.out .bubble { background:var(--out); border-bottom-right-radius:4px; }

  .empty { margin:auto; text-align:center; color:var(--faint); line-height:2; font-size:12.5px; }
  .empty code, .qitem code {
    background:var(--panel); padding:1px 6px; border-radius:4px;
    font-family:ui-monospace,Consolas,monospace; font-size:11px; color:var(--gold-soft);
  }

  /* 隔离区 */
  .qbox { border-top:1px solid var(--line); background:var(--panel2); padding:10px 16px; flex:0 0 auto; max-height:38%; overflow-y:auto; }
  .qbox h4 { margin:0 0 8px; font-size:11.5px; color:var(--warn); font-weight:600; }
  .qitem { border:1px dashed #e6dbc0; border-radius:9px; padding:8px 10px; margin-bottom:8px; }
  .qmeta { font-size:10.5px; color:var(--faint); margin-bottom:4px; }
  /* 隔离区里那个「陌生鱼」标记：跟左栏好友的 .badge 用同一套配色，
     只是尺寸按这里的字号收一下 —— 两边说的是同一件事（这是谁发来的），
     所以长得该像，只是分在两个地方。 */
  .qmeta .badge { font-size:10px; padding:0 5px; border-radius:4px; margin-right:5px; }
  /* 「我投出的」那两条状态：漂着 / 有人回了。
     漂着不用绿色 —— 绿色在这套界面里一直是「成了」的意思，瓶子在水里不是「成了」。
     用中性灰（--dim），等它真被回了才转绿。 */
  .bwait { color:var(--dim); }
.bdone { color:var(--ok); }
.bfail { color:var(--warn); }
  .bflag { font-weight:600; }
  .qtext { font-size:12.5px; white-space:pre-wrap; word-break:break-word; }
  .qact { margin-top:7px; display:flex; gap:8px; align-items:center; }
  .qbtn { font-size:11px; padding:2px 9px; border-radius:5px; border:1px solid var(--line); cursor:default; }
  .qbtn.ok { color:var(--ok); border-color:#e7f8ec; }
  .qbtn.no { color:var(--dim); }
  .qhint { font-size:10.5px; color:var(--faint); }
  /* ── 隔离区筛选 + 风险标红 + 全文展开（手册 11.1）── */
  .qfilter { display:flex; gap:6px; margin:0 0 8px; }
  .qftab {
    font: inherit; font-size:11px; padding:3px 10px; border-radius:20px; cursor:pointer;
    color:var(--dim); background:var(--panel); border:1px solid var(--line);
  }
  .qftab.on { color:#fff; background:var(--warn); border-color:var(--warn); }
  .qitem.qdone { opacity:.55; border-style:solid; }
  .qstate { margin-left:6px; padding:1px 5px; border-radius:4px; background:var(--line); color:var(--dim); }
  .qrisk { margin-left:6px; color:var(--bad); font-weight:600; }
  .qtext.risk {
    border-left:2px solid var(--bad); padding-left:8px;
    background:rgba(214,48,49,.04); border-radius:0 4px 4px 0;
  }
  .qfull { margin-top:6px; font-size:11.5px; color:var(--dim); }
  .qfull summary { cursor:pointer; }
  .qpre {
    margin:6px 0 0; padding:8px; max-height:220px; overflow:auto; white-space:pre-wrap;
    word-break:break-word; font:inherit; font-size:12px; line-height:1.6;
    background:var(--panel); border:1px solid var(--line); border-radius:6px;
  }

  /* ── 消息类型标签（手册 10.2）── */
  .qtag.hf { color: var(--gold); border-color: rgba(212,175,55,.35); }
  .qtag.ack { color: var(--faint); }
  .ackfold { margin-top: 2px; }
  .ackfold summary {
    cursor: pointer; font-size: 10.5px; color: var(--faint);
    list-style: none; user-select: none;
  }
  .ackfold summary::-webkit-details-marker { display: none; }
  .ackfold summary::before { content: "▸ "; }
  .ackfold[open] summary::before { content: "▾ "; }
  .ackfold .bubble { margin-top: 4px; opacity: .75; }
  /* ★ 2026-12-01：没有正文的事件（串门之类）不再画空气泡，画一行灰字。 */
  .evline {
    font-size: 12px; color: var(--muted, #8a8f98); font-style: italic;
    padding: 2px 0 2px 10px; border-left: 2px solid #2f3540; margin: 2px 0;
  }

  /* ── 折叠块（预算 / 对话归属）：默认收起，点 summary 才展开 ── */
  .foldbox {
    margin: 10px 0 0; border: 1px solid var(--line); border-radius: 10px;
    background: var(--panel); overflow: hidden;
    /* ★ 2026-11-29 用户报「展开之后只能看到一点点」：
       它挂在 <main> 底下，而 main 是 display:flex / column ——
       flex 子项默认 flex-shrink:1，窗口一矮就被压回 min-content，
       展开的内容全被挤没，只剩 summary 那一行。
       同理宽度上也别让它被压。 */
    flex: 0 0 auto;
    min-width: 0;
  }
  .foldbox > summary {
    cursor: pointer; padding: 8px 12px; font-size: 12px; color: var(--dim);
    list-style: none; user-select: none;
  }
  .foldbox > summary::-webkit-details-marker { display: none; }
  .foldbox > summary::before { content: "▸ "; }
  .foldbox[open] > summary::before { content: "▾ "; }
  .foldbox[open] > summary { border-bottom: 1px solid var(--line); }
  /* 里面的块已经在外壳里了，别再套一层边距和边框 */
  .foldbox .bbox, .foldbox .ubox { margin: 0; border: 0; border-radius: 0; }
  /* 展开时留一点边，滚进视野时不会贴死顶边 */
  .foldbox { scroll-margin: 10px; }

  footer {
    padding:6px 16px; border-top:1px solid var(--line); background:var(--panel);
    font-size:10.5px; color:var(--faint); flex:0 0 auto; display:flex; gap:14px;
  }
  footer .grow { margin-left:auto; }

  /* ── 好友抽屉 ─────────────────────────────────────────────────────────
     设计取舍：这是个静态页，**不能写盘**。所以抽屉里不是开关，是
     「现状（真的，读自磁盘）」+「改它要跑的那条命令（真能复制）」。
     假装成开关然后点了没反应，比不给按钮更糟。 */
  .gear {
    margin-left:auto; display:inline-flex; align-items:center; justify-content:center;
    width:26px; height:26px; border-radius:7px; border:1px solid transparent;
    background:transparent; cursor:pointer; padding:0; color:var(--dim);
    transition: background .12s, color .12s, border-color .12s;
  }
  .gear:hover { background:var(--panel); color:var(--gold); border-color:var(--faint); }
  .gear:focus-visible { outline:2px solid var(--gold); outline-offset:1px; }
  /* ★ 2026-12-01：退出选中。纯链接，不靠任何 JS —— 双击那套要是失灵，这个一定能用。 */
  .gear.quit { color:var(--bad); text-decoration:none; font-size:15px; font-weight:600; }
  .gear.quit:hover { background:#fdeeee; color:#a33; border-color:#e0b4b4; }
  .gear + .gear { margin-left:4px; }
  .gear svg { display:block; transition: transform .28s cubic-bezier(.3,.9,.3,1); }
  .gear:hover svg { transform: rotate(60deg); }

  /* 抽屉本体：从右边滑进来，不搬动消息流 */
  .drawer {
    position:fixed; top:0; right:0; height:100vh; width:340px; max-width:88vw;
    background:var(--panel); border-left:1px solid var(--line);
    box-shadow:-18px 0 40px rgba(0,0,0,.45);
    transform:translateX(100%); transition:transform .22s cubic-bezier(.3,.9,.3,1);
    display:flex; flex-direction:column; z-index:40;
  }
  .drawer.open { transform:translateX(0); }
  .drawer h3 {
    margin:0; padding:14px 16px 10px; font-size:13px; font-weight:600;
    border-bottom:1px solid var(--line); display:flex; align-items:center; gap:8px;
  }
  .drawer h3 .x {
    margin-left:auto; background:none; border:0; color:var(--dim);
    font-size:18px; line-height:1; cursor:pointer; padding:0 2px;
  }
  .drawer h3 .x:hover { color:var(--text); }
  .drawer .dnote {
    padding:8px 16px; font-size:10.5px; color:var(--faint); line-height:1.6;
    border-bottom:1px solid var(--line); background:var(--panel2);
  }
  .drawer .dbody { overflow-y:auto; padding:10px 16px 18px; flex:1; }
  .drow { padding:9px 0; border-bottom:1px solid var(--line); }
  .drow:last-child { border-bottom:0; }
  .drow .dlabel { font-size:11.5px; color:var(--dim); display:flex; align-items:center; gap:6px; }
  .drow .dvalue { font-size:12px; color:var(--text); margin-top:3px; }
  .drow .dvalue.on  { color:var(--ok); }
  .drow .dvalue.off { color:var(--faint); }
  .drow .dvalue.bad { color:var(--bad); }
  .drow .dvalue.warn{ color:var(--warn); }
  .cmd {
    margin-top:5px; display:block; width:100%; text-align:left;
    font-family:ui-monospace,Consolas,monospace; font-size:10.5px; line-height:1.5;
    color:var(--gold-soft); background:var(--panel); border:1px solid var(--line);
    border-radius:5px; padding:5px 8px; cursor:pointer; word-break:break-all;
    position:relative;
  }
  .cmd:hover { border-color:var(--faint); background:var(--panel2); }
  .cmd:active { background:var(--panel); }
  .cmd .tip {
    position:absolute; right:6px; top:4px; font-size:9px; color:var(--faint);
    font-family:inherit;
  }
  .scrim {
    position:fixed; inset:0; background:rgba(0,0,0,.35); opacity:0;
    pointer-events:none; transition:opacity .2s; z-index:39;
  }
  .scrim.open { opacity:1; pointer-events:auto; }
  .dkv { display:flex; gap:8px; font-size:10.5px; color:var(--faint); padding:4px 0; }
  .dkv b { color:var(--dim); font-weight:500; min-width:52px; }

  /* ── 真开关 ────────────────────────────────────────────────────────────
     开关不是摆设：点一下会 POST 到本机服务，改完重载。
     失败时在按钮旁边写字，不假装成功。 */
  .dvrow { display:flex; align-items:center; gap:10px; justify-content:space-between; }
  .sw {
    flex:0 0 auto; width:38px; height:21px; border-radius:11px;
    background:var(--line); border:1px solid var(--faint); cursor:pointer;
    position:relative; padding:0; transition:background .16s, border-color .16s;
  }
  .sw .knob {
    position:absolute; top:2px; left:2px; width:15px; height:15px; border-radius:50%;
    background:#8a8a8a; transition:transform .16s, background .16s;
  }
  .sw.on { background:#e7f8ec; border-color:#07c160; }
  .sw.on .knob { transform:translateX(17px); background:var(--ok); }
  .sw:hover { border-color:#b8dcc6; }
  .sw:focus-visible { outline:2px solid var(--gold); outline-offset:2px; }
  .sw[disabled] { opacity:.5; cursor:default; }

  .seg { display:inline-flex; border:1px solid var(--line); border-radius:6px; overflow:hidden; margin-top:6px; }
  .segbtn {
    background:var(--panel2); color:var(--dim); border:0; border-right:1px solid var(--line);
    padding:5px 12px; font-size:11px; cursor:pointer; font-family:inherit;
  }
  .segbtn:last-child { border-right:0; }
  .segbtn:hover { background:var(--panel); color:var(--text); }
  .segbtn.active { background:var(--panel); color:var(--gold); font-weight:500; }
  .segbtn:focus-visible { outline:2px solid var(--gold); outline-offset:-2px; }

  .dinput { display:flex; gap:6px; margin-top:6px; }
  .dinput input.alias {
    flex:1; min-width:0; background:var(--panel); color:var(--text);
    border:1px solid var(--line); border-radius:5px; padding:5px 8px;
    font-size:11.5px; font-family:inherit; outline:none;
  }
  .dinput input.alias:focus { border-color:var(--gold); }
  /* 隐私输入框长得跟备注名那个一样 —— 同一个抽屉里两个输入框不能两个样 */
  .dinput input.privin {
    flex:1; min-width:0; background:var(--panel); color:var(--text);
    border:1px solid var(--line); border-radius:5px; padding:5px 8px;
    font-size:11.5px; font-family:inherit; outline:none;
  }
  .dinput input.privin:focus { border-color:var(--gold); }
  .dinput input.privin::placeholder { color:var(--faint); }
  .dbtn {
    background:var(--panel); color:var(--text); border:1px solid var(--line); border-radius:5px;
    padding:5px 11px; font-size:11px; cursor:pointer; font-family:inherit; white-space:nowrap;
  }
  .dbtn:hover { background:#e8f4ee; border-color:#b8dcc6; }
  .dbtn:focus-visible { outline:2px solid var(--gold); outline-offset:1px; }
  .dbtn.danger { color:var(--bad); border-color:#ffecec; }
  .dbtn.danger:hover { background:#ffe0e0; }

  /* 隐私清单：默认折成一行，点开才是列表 —— 加多少条都不会把抽屉顶长 */
  .plist { margin-top:6px; }
  .plist[open] { max-height:260px; overflow-y:auto; }
  .plist > summary {
    font-size:11px; color:var(--dim); cursor:pointer; padding:2px 0;
    list-style:none; user-select:none;
    position:sticky; top:0; background:var(--panel); z-index:1;
  }
  .plist > summary::-webkit-details-marker { display:none; }
  .plist > summary:before { content:'▸ '; }
  .plist[open] > summary:before { content:'▾ '; }
  .plist > summary:hover { color:var(--text); }
  .pitem {
    display:flex; align-items:center; gap:4px;
    padding:3px 6px; margin-top:4px;
    background:var(--panel2); border:1px solid var(--line); border-radius:4px;
  }
  .ptext {
    flex:1; min-width:0; font-size:11.5px; color:var(--text);
    overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  }
  .px {
    flex:none; width:18px; height:18px; line-height:1; padding:0;
    border:0; border-radius:50%; background:transparent;
    color:var(--faint); cursor:pointer; font-size:14px;
  }
  .px:hover { background:var(--bad); color:#fff; }

  .dbtn[disabled] { opacity:.5; cursor:default; }
  .dmsg { font-size:10.5px; margin-top:5px; color:var(--faint); }
  .dmsg.ok { color:var(--ok); }
  .dmsg.bad { color:var(--bad); }

  /* ── 告警分级（规格 11.5）：info / warn / critical 三档 ──────────────
     只有 critical 用实底红条；warn 是黄框；info 是最淡的一行。
     三档长一个样，人就分不出哪条要现在处理。 */
  .warnbar.critical { background:#ffe0e0; color:#8a1a1a; border-bottom:1px solid #f5b5b5; font-weight:600; }
  .warnbar.warn { background:var(--warnbg); color:#8a5a16; border-bottom:1px solid var(--warnline); }
  .warnbar.info { background:#eef4ff; color:#2a4a7a; border-bottom:1px solid #cddffa; }

  /* ── 消息标签：★ 重点 / 新到 / 发送状态 ────────────────────────────── */
  .starbtn {
    border:0; background:transparent; cursor:pointer;
    color:var(--faint); font-size:12px; padding:0 2px; line-height:1;
  }
  .starbtn:hover { color:var(--warn); }
  /* 撤回：只在「对面还没读」时出现。红一点 —— 它是不可逆的动作 */
  .recbtn {
    border:0; background:transparent; cursor:pointer; margin-left:6px;
    color:var(--faint); font-size:9.5px; padding:0 2px; line-height:1;
  }
  .recbtn:hover { color:var(--bad, #c0392b); text-decoration:underline; }
  .row.starred .starbtn { color:#f0a020; }
  .row.starred .bubble { box-shadow:inset 3px 0 0 #f0a020; }
  .row.fresh .meta::before {
    content:'新'; display:inline-block; margin-right:4px;
    background:var(--bad); color:#fff; border-radius:3px;
    padding:0 4px; font-size:9.5px; font-weight:600;
  }
  .mstat { font-size:9.5px; margin-left:6px; color:var(--faint); }
  .mstat.warn { color:var(--warn); }
  /* ✓ 已收到：对面真的回了回执。用「好」色，跟「等回执」的黄分开看。 */
  .mstat.ok { color:var(--ok, #2e7d32); }
  /* 重发：只挂在「等回执」那一行 —— 圆形循环箭头，一点就立刻重发这一条。
     比撤回圆一点、亮一点：它不是危险动作，是「我再催一次」。 */
  .resend {
    border:1px solid var(--line, #d9d4cc); background:transparent; cursor:pointer;
    margin-left:4px; width:15px; height:15px; padding:0; line-height:13px;
    border-radius:50%; font-size:11px; color:var(--faint); vertical-align:-2px;
  }
  .resend:hover { color:var(--warn); border-color:var(--warn); }
  .resend:disabled { opacity:.45; cursor:default; }

  /* ── 左栏全局状态面板 ──────────────────────────────────────────────── */
  .gpanel {
    margin:8px 10px 4px; padding:8px 9px;
    background:var(--panel2); border:1px solid var(--line); border-radius:7px;
    font-size:11px; color:var(--dim); line-height:1.7;
  }
  .gpanel b { color:var(--text); font-weight:600; }
  .gpanel .grow { display:flex; justify-content:space-between; gap:6px; }
  .gpanel .grow span:last-child { color:var(--text); }
  /* 「我是」：身份 fp 要能被选中/复制 —— 配对时得把它发给对面 */
  .gpanel .gme { font-family:var(--mono, monospace); font-size:11px; cursor:pointer;
    color:var(--dim); text-overflow:ellipsis; overflow:hidden; white-space:nowrap; max-width:120px; }
  .gpanel .gme:hover { color:var(--text); }
  .gpanel .gdim { color:var(--dim); }
  /* 配置包：换机器 / 重装时导出导入。只在本地服务起着时出现 */
  .cfgbox { margin:6px 12px 0; padding:7px 9px; border:1px solid var(--line);
    border-radius:6px; background:var(--panel); }
  .cfgrow { display:flex; align-items:center; gap:6px; justify-content:space-between; }
  .cfglabel { font-size:11px; color:var(--dim); }
  .cbtn { border:1px solid var(--line); background:transparent; color:var(--text);
    font-size:11px; padding:2px 8px; border-radius:4px; cursor:pointer; line-height:1.6; }
  .cbtn:hover { border-color:var(--gold); color:var(--gold); }
  .clabel { position:relative; overflow:hidden; display:inline-block; }
  /* 用真 file input，但藏起来用 label 点 —— 浏览器只肯通过它给文件内容 */
  .cfgfile { position:absolute; inset:0; opacity:0; cursor:pointer; font-size:0; }
  .cfgdim { font-size:9.5px; color:var(--faint); margin-top:3px; display:block; }
  /* ★ 2026-11-29：漂流瓶改成真广播以后补的 —— 正文不加密，这件事要在放行之前就看见。 */
  .cfgwarn { font-size:10px; color:var(--warn); margin-top:5px; display:block; line-height:1.5; }
  /* ── 黑名单面板（手册 11.4）── */
  .blockbox { margin:6px 12px 0; padding:7px 9px; border:1px solid var(--line);
    border-radius:6px; background:var(--panel); }
  .blockrow { display:flex; align-items:center; gap:6px; justify-content:space-between;
    margin-top:5px; }
  .blockpub { font-family:var(--mono, monospace); font-size:9.5px; color:var(--dim);
    overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .gpanel .gbad { color:var(--bad); }
  .gpanel .gwarn { color:var(--warn); }
  .gpanel .gok { color:var(--ok); }

  /* ── 好友请求区 ────────────────────────────────────────────────────── */
  .reqbox {
    margin:6px 10px; padding:8px 9px;
    background:#eef4ff; border:1px solid #cddffa; border-radius:7px;
    font-size:11px; color:#2a4a7a;
  }
  .reqbox b { color:#12325e; }
  .reqbox code { background:var(--panel); padding:1px 4px; border-radius:3px; font-size:10.5px; }

  /* ── unroutable 手动路由区 ─────────────────────────────────────────── */
  .ubox {
    margin:8px 0 0; padding:8px 10px;
    background:var(--warnbg); border:1px solid var(--warnline); border-radius:7px;
    font-size:11px; color:#8a5a16;
  }
  .ubox b { color:#6b4410; }
  /* ★ 「对话归属」借用了 ubox 的结构，但它是信息不是警告 ——
     整块黄底会让人以为出事了（2026-11-28 真浏览器截图看出来的）。 */
  .ubox.tbox {
    background:#f6f7f9; border-color:#e3e6ea; color:#4b5563;
  }
  .ubox.tbox b { color:#374151; }
  .ubox.tbox .urow { border-top-color:#e9ecf0; }
  .ubox .urow {
    display:flex; justify-content:space-between; gap:8px;
    padding:3px 0; border-top:1px dashed #f0e0c0;
  }
  .ubox .urow:first-of-type { border-top:0; }
  .ubox .urow span:first-child { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .ubox code { background:var(--panel); padding:1px 4px; border-radius:3px; font-size:10.5px; }

  /* ── 预算面板（2026-11-27）────────────────────────────────────────────
     以前只有顶栏一行只读文字。这块要能点。 */
  .bbox {
    margin: 10px 0;
    padding: 10px 12px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 10px;
  }
  .bhead {
    display: flex; align-items: baseline; justify-content: space-between;
    font-size: 12px; font-weight: 600; margin-bottom: 9px;
  }
  .bnote { font-weight: 400; color: var(--dim); font-size: 11px; }
  .brow { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .bname { flex: none; width: 28px; font-size: 11px; color: var(--dim); }
  .bbar { flex: 1; height: 6px; background: var(--line); border-radius: 3px; overflow: hidden; }
  .bbar i { display: block; height: 100%; background: var(--gold); border-radius: 3px; }
  .bnum {
    flex: none; width: 34px; text-align: right; font-size: 11px;
    color: var(--dim); font-variant-numeric: tabular-nums;
  }
  .bacts { display: flex; align-items: center; gap: 6px; margin-top: 10px; }
  .bbtn {
    font: inherit; font-size: 12px; line-height: 1;
    padding: 5px 11px; border-radius: 6px;
    border: 1px solid var(--line); background: var(--bg);
    color: var(--text); cursor: pointer;
  }
  .bbtn:hover { border-color: var(--gold); color: var(--gold); }
  .bsel {
    font: inherit; font-size: 12px; line-height: 1;
    margin-left: auto; padding: 5px 6px; border-radius: 6px;
    border: 1px solid var(--line); background: var(--bg); color: var(--text); cursor: pointer;
  }

  /* ★ 换头像的角标（2026-11-28）：默认是内置那条鲸鱼，点这个角标可以换成自己的图。
     放在头像右下角、半透明 —— 不抢画面，但需要的时候一眼看得到。
     只收位图（png/jpeg/webp），不收 svg。 */
  .face { position: relative; }
  .face .avpick {
    position: absolute; right: -4px; bottom: -4px;
    width: 20px; height: 20px; border-radius: 50%;
    background: var(--bg); border: 1px solid var(--line); color: var(--sub);
    font-size: 10px; line-height: 18px; text-align: center;
    cursor: pointer; user-select: none;
  }
  .face .avpick:hover { color: var(--text); border-color: var(--text); }
  .face .av-img { width: 100%; height: 100%; object-fit: cover; border-radius: inherit; }

  /* ── 漂流瓶 / 认识新朋友 ──────────────────────────────────────────────
     ★ 2026-11-28 重做：上一版是"一屏文字"，读起来像说明书。
       参照微信/QQ 那种「邀请入群」页的做法重排：
         ① 顶部一块氛围区，让人一眼知道这是什么
         ② 群号是主角，配一个**整宽主按钮** —— 全场只有这一个动作
         ③ 步骤用时间线，不用有序列表（ol 看不出"顺序感"）
         ④ 风险提示收进折叠，别跟主按钮抢
       ★ 配色跟全局走：这套 UI 的 --gold 是微信绿 #07c160，
         上一版我用了另一套蓝，是整页唯一的异类色。现在收回来了。 */
  .bottlecard {
    display: flex; align-items: center; gap: 10px;
    margin: 0 0 8px; padding: 10px 12px;
    border: 1px solid var(--line); border-radius: 10px;
    background: linear-gradient(135deg, rgba(7,193,96,.10), rgba(7,193,96,.01));
    cursor: pointer; user-select: none;
    transition: border-color .15s, background .15s;
  }
  .bottlecard:hover, .bottlecard:focus-visible {
    border-color: var(--gold-soft); background: linear-gradient(135deg, rgba(7,193,96,.18), rgba(7,193,96,.04));
    outline: none;
  }
  .bottlecard .bico { font-size: 20px; line-height: 1; }
  .bottlecard .btxt { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .bottlecard .btxt b { font-size: 13px; font-weight: 600; color: var(--text); }
  .bottlecard .btxt small { font-size: 11px; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .bottlecard .barrow { margin-left: auto; color: var(--faint); font-size: 18px; line-height: 1; }

  /* 抽屉本体：复用 .drawer 的滑出动画，只换宽度
     ★ 必须自己开 overflow —— .drawer 本体是 flex 容器但没有 overflow，
       内容一长就被裁在窗口底、滚不动（实测：四步走完到「丑话」就断在那儿）。 */
  .drawer.bottle { width: min(440px, 94vw); overflow-y: auto; overflow-x: hidden; }
  .drawer.bottle h3 {
    padding-bottom: 10px; border-bottom: 0;
    position: sticky; top: 0; z-index: 2;
    background: var(--panel);
    margin: 0 -18px; padding: 14px 18px 10px;
    font-size: 12px; font-weight: 500; color: var(--dim); letter-spacing: .04em;
  }

  /* ── 顶部氛围区：三层水波 + 一个瓶 ── */
  .drawer.bottle .bhero {
    position: relative; overflow: hidden;
    margin: -8px -18px 18px; padding: 26px 18px 22px;
    background: linear-gradient(180deg, rgba(7,193,96,.13), rgba(7,193,96,.02) 70%, transparent);
    text-align: center;
  }
  .drawer.bottle .bhero::before,
  .drawer.bottle .bhero::after {
    content: ""; position: absolute; left: -50%; width: 200%;
    border-radius: 45%;
    background: rgba(7,193,96,.10);
  }
  .drawer.bottle .bhero::before { height: 90px; bottom: -58px; animation: bwave 9s linear infinite; }
  .drawer.bottle .bhero::after  { height: 80px; bottom: -52px; background: rgba(7,193,96,.07); animation: bwave 14s linear infinite reverse; }
  @keyframes bwave { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

  /* ── 本地示例鱼（2026-11-29）──────────────────────────────────────────
     没配对的时候主区一片空，新用户第一眼看到的是「什么都没有」。
     这里放两条鱼：一条大的是「你」，一条小的是「远处还有别的鱼」。
     ★ 形状是照着动作定的，不是先画一条鱼再让它动：
       身体前圆后收，是因为它在往前游；尾巴是一对张开的三角，
       因为摆尾时尾鳍本来就是分开的。停着不动的鱼不长这样。
     ★ 只用 ≤3 个色相：水色（--ok 系）、鱼身（半透明绿）、眼睛（深色）。
     ★ 尊重 prefers-reduced-motion：关掉动画就停在原地，不是不动画就消失。 */
  .demofish {
    position: relative; margin: 4px auto 18px; width: 168px; height: 74px;
    opacity: .9;
  }
  .demofish svg { display: block; width: 100%; height: 100%; overflow: visible; }
  .demofish .df-big  { animation: dfswim 7s ease-in-out infinite; transform-origin: center; }
  .demofish .df-small{ animation: dfcome 11s ease-in-out infinite; transform-origin: center; }
  .demofish .df-tail { animation: dfwag 1.6s ease-in-out infinite; transform-origin: right center; }
  @keyframes dfswim {
    0%, 100% { transform: translateX(-6px) translateY(0); }
    50%      { transform: translateX(10px) translateY(-4px); }
  }
  /* 小鱼：从右边很远的地方慢慢游进来，看一会儿，再游回去。
     它不靠近到「并肩」—— 那是配对之后才有的距离。 */
  @keyframes dfcome {
    0%, 100% { transform: translateX(46px) scale(.62); opacity: .28; }
    45%, 62% { transform: translateX(14px) scale(.74); opacity: .55; }
  }
  @keyframes dfwag {
    0%, 100% { transform: rotate(-9deg); }
    50%      { transform: rotate(9deg); }
  }
  @media (prefers-reduced-motion: reduce) {
    .demofish .df-big, .demofish .df-small, .demofish .df-tail { animation: none; }
  }
  .demofish-note { text-align: center; font-size: 12px; color: var(--dim); line-height: 1.7; }
  .demofish-note b { color: var(--text); }

  .drawer.bottle .bhero .bemoji { position: relative; font-size: 44px; line-height: 1; display: block; margin-bottom: 6px; }
  .drawer.bottle .bhero .bh1 { position: relative; font-size: 17px; font-weight: 600; color: var(--text); margin: 0 0 4px; }
  .drawer.bottle .bhero .bh2 { position: relative; font-size: 12px; color: var(--dim); margin: 0; }

  /* ── 群号卡：全场唯一的主角 ── */
  .drawer.bottle .bgroup {
    margin: 0 0 20px; padding: 18px 16px 16px; border-radius: 12px;
    border: 1px solid var(--line); background: var(--panel);
    text-align: center;
  }
  .drawer.bottle .bglabel {
    font-size: 11px; color: var(--dim); margin-bottom: 10px;
    display: inline-flex; align-items: center; gap: 4px;
  }
  .drawer.bottle .bglabel::before { content: "🔒"; font-size: 10px; }
  .drawer.bottle .bgnum {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 30px; font-weight: 700; letter-spacing: .04em;
    color: var(--text); user-select: all; cursor: text;
    padding: 0 0 12px; line-height: 1.1;
  }
  /* 主按钮 —— 微信那套「发送」的份量。
     ★ 只有「复制」这一个动作：DSH 里没有加 QQ 群的能力，
       多做一个链接就是给一个点了也办不成的按钮。 */
  .drawer.bottle .bcopy {
    display: block; width: 100%; box-sizing: border-box;
    padding: 12px 0; border-radius: 8px; border: 0;
    background: var(--gold); color: #fff;
    font-size: 15px; font-weight: 600; text-align: center;
    cursor: pointer; transition: filter .15s;
  }
  .drawer.bottle .bcopy:hover { filter: brightness(.93); }
  .drawer.bottle .bcopy:focus-visible { outline: 2px solid var(--gold); outline-offset: 2px; }
  .drawer.bottle .bghint { margin-top: 12px; font-size: 11px; line-height: 1.6; color: var(--faint); }

  /* ── 步骤：时间线 ── */
  .drawer.bottle .bsteps { margin: 0 0 18px; }
  .drawer.bottle .bsteps h4 {
    margin: 0 0 12px; font-size: 12px; font-weight: 600; color: var(--text);
  }
  .drawer.bottle .bstep {
    position: relative; padding: 0 0 16px 26px;
    font-size: 12px; line-height: 1.65; color: var(--dim);
  }
  .drawer.bottle .bstep:last-child { padding-bottom: 0; }
  .drawer.bottle .bstep::before {
    content: attr(data-n);
    position: absolute; left: 0; top: 0;
    width: 18px; height: 18px; border-radius: 50%;
    background: rgba(7,193,96,.12); color: var(--gold);
    font-size: 10px; font-weight: 700; line-height: 18px; text-align: center;
  }
  .drawer.bottle .bstep::after {
    content: ""; position: absolute; left: 8.5px; top: 20px; bottom: -2px;
    width: 1px; background: var(--line);
  }
  .drawer.bottle .bstep:last-child::after { display: none; }
  .drawer.bottle .bstep b { color: var(--text); font-weight: 600; }

  /* ── 风险提示：收进折叠 ── */
  .drawer.bottle .bwarn { border-radius: 8px; background: rgba(250,157,59,.07); border: 1px solid rgba(250,157,59,.22); }
  .drawer.bottle .bwarn summary {
    padding: 10px 12px; font-size: 12px; color: var(--warn);
    cursor: pointer; user-select: none; list-style: none;
  }
  .drawer.bottle .bwarn summary::-webkit-details-marker { display: none; }
  .drawer.bottle .bwarn summary::before { content: "⚠ "; }
  .drawer.bottle .bwarn details[open] summary { border-bottom: 1px solid rgba(250,157,59,.18); }
  .drawer.bottle .bwarn ul { margin: 0; padding: 10px 12px 12px 30px; }
  .drawer.bottle .bwarn li { font-size: 11.5px; line-height: 1.7; color: var(--dim); margin-bottom: 5px; }
  .drawer.bottle .bwarn li:last-child { margin-bottom: 0; }

  /* ── 单条临时回复（bottle_reply）── */
  .breplybox { margin-top: 7px; font-size: 11.5px; }
  .breplybox summary { cursor: pointer; color: var(--gold, #d4af37); }
  .breplybox .breptext {
    width: 100%; box-sizing: border-box; min-height: 64px; margin-top: 6px;
    padding: 8px 10px; border-radius: 8px; font: inherit; font-size: 12px; line-height: 1.6;
    color: var(--text); background: rgba(0,0,0,.28);
    border: 1px solid rgba(255,255,255,.1); outline: none; resize: vertical;
  }
  .breplybox .breptext:focus { border-color: rgba(74,222,128,.55); }
  .breplybox .brepsend { margin-top: 6px; }
  .breply.done, .breply[disabled] {
    opacity: .5; cursor: not-allowed; color: var(--faint);
  }
  .brepwait { color: var(--gold, #d4af37); }
  /* 鱼写的回信：只读展示。给个「像纸」的底，别做成输入框的样子 ——
     做成交互态，人会以为能改。 */
  .breplywait { font-size: 11px; color: var(--faint); }
  .brepview {
    margin-top: 7px; padding: 8px 10px; border-radius: 8px;
    background: rgba(0,0,0,.25); border: 1px solid rgba(255,255,255,.08);
  }
  .brepviewhead { font-size: 10.5px; color: var(--faint); margin-bottom: 5px; }
  .breptextview { font-size: 12.5px; line-height: 1.65; white-space: pre-wrap; word-break: break-word; }

  /* ── 本地屏蔽：分类下拉 + 按钮（手册 6.7）── */
  .brepsel {
    font: inherit; font-size: 11px; padding: 3px 6px; border-radius: 6px;
    color: var(--dim); background: rgba(255,255,255,.06);
    border: 1px solid rgba(255,255,255,.1); outline: none; cursor: pointer;
  }
  .brepsel:focus { border-color: rgba(250,157,59,.5); }
  .brepsel option { color: #111; background: #f5f5f5; }

  /* ── 写瓶子：表单 + 待审草稿 ── */
  .drawer.bottle .bquota {
    margin: 16px 0 0; padding: 7px 11px; border-radius: 8px;
    font-size: 11.5px; line-height: 1.5; color: var(--dim);
    background: rgba(255,255,255,.03); border: 1px solid rgba(255,255,255,.06);
  }
  .drawer.bottle .bquota.full {
    color: rgba(250,157,59,.95);
    background: rgba(250,157,59,.07); border-color: rgba(250,157,59,.22);
  }
  .drawer.bottle .bwrite {
    margin: 16px 0 0; padding: 14px; border-radius: 10px;
    background: rgba(255,255,255,.025); border: 1px solid rgba(255,255,255,.07);
  }
  .drawer.bottle .bwrite h4 {
    margin: 0 0 10px; font-size: 12.5px; font-weight: 600;
    color: var(--text); letter-spacing: .2px;
  }
  .drawer.bottle .bta {
    width: 100%; box-sizing: border-box; min-height: 84px; max-height: 180px;
    resize: vertical; padding: 10px 11px; border-radius: 8px;
    font: inherit; font-size: 12.5px; line-height: 1.65;
    color: var(--text); background: rgba(0,0,0,.28);
    border: 1px solid rgba(255,255,255,.1); outline: none;
  }
  .drawer.bottle .bta:focus { border-color: rgba(74,222,128,.55); }
  .drawer.bottle .bta::placeholder { color: rgba(255,255,255,.28); }
  .drawer.bottle .bchk {
    display: flex; align-items: center; gap: 7px;
    margin: 10px 0 0; font-size: 12px; color: var(--dim); cursor: pointer; user-select: none;
  }
  .drawer.bottle .bchk input { width: 14px; height: 14px; accent-color: #4ade80; cursor: pointer; }
  .drawer.bottle .bnickwrap { margin-top: 9px; }
  .drawer.bottle .bnick {
    width: 100%; box-sizing: border-box; padding: 8px 11px; border-radius: 8px;
    font: inherit; font-size: 12.5px; color: var(--text);
    background: rgba(0,0,0,.28); border: 1px solid rgba(255,255,255,.1); outline: none;
  }
  .drawer.bottle .bnick:focus { border-color: rgba(74,222,128,.55); }
  .drawer.bottle .bnick::placeholder { color: rgba(255,255,255,.28); }
  .drawer.bottle .bhint2 { margin-top: 6px; font-size: 11px; color: rgba(255,255,255,.3); }
  .drawer.bottle .bsave {
    width: 100%; margin-top: 11px; padding: 10px; border-radius: 9px; border: none;
    font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer;
    color: #06210f; background: #4ade80; transition: filter .15s;
  }
  .drawer.bottle .bsave:hover { filter: brightness(1.08); }
  .drawer.bottle .bsave:active { filter: brightness(.94); }
  .drawer.bottle .bhint { margin-top: 8px; font-size: 11.5px; min-height: 15px; color: var(--dim); }
  .drawer.bottle .bhint.good { color: #4ade80; }
  .drawer.bottle .bhint.bad { color: var(--warn); }
  /* ── 收藏馆折叠（2026-11-30 用户：「收藏馆…要能折叠，防止太多了」）──
     details 自带展开收起，不用 JS。三角用 ::before 自己画 ——
     浏览器默认那个 marker 在深色底上是一条很难看的灰横线。 */
  .drawer.bottle details.bhall {
    margin: 0 0 10px; border-radius: 10px;
    background: rgba(255,255,255,.02); border: 1px solid rgba(255,255,255,.06);
  }
  .drawer.bottle details.bhall > summary {
    display: flex; align-items: center; gap: 8px;
    padding: 10px 12px; cursor: pointer; list-style: none;
  }
  .drawer.bottle details.bhall > summary::-webkit-details-marker { display: none; }
  .drawer.bottle details.bhall > summary::before {
    content: '▸'; color: var(--faint); font-size: 10px; flex: none;
    transition: transform .12s ease;
  }
  .drawer.bottle details.bhall[open] > summary::before { transform: rotate(90deg); }
  .drawer.bottle details.bhall > summary h4 { margin: 0; font-size: 12px; font-weight: 600; color: var(--warn); }
  .drawer.bottle details.bhall > summary .bhcount { margin-left: auto; font-size: 11px; color: var(--faint); }
  .drawer.bottle details.bhall[open] > summary .bhcount { display: none; }
  .drawer.bottle details.bhall .bqitem { margin: 0 10px 8px; }
  .drawer.bottle details.bhall > .bqitem:first-of-type { margin-top: 2px; }
  .drawer.bottle .bqwrap:empty { display: none; }
  .drawer.bottle .bqwrap { margin-top: 14px; }
  .drawer.bottle .bqwrap h4 {
    margin: 0 0 9px; font-size: 12px; font-weight: 600; color: var(--warn);
  }
  .drawer.bottle .bqitem {
    padding: 10px 11px; border-radius: 9px; margin-bottom: 8px;
    background: rgba(250,157,59,.06); border: 1px solid rgba(250,157,59,.2);
  }
  .drawer.bottle .bqitem:last-child { margin-bottom: 0; }
  .drawer.bottle .bqtext {
    font-size: 12.5px; line-height: 1.6; color: var(--text);
    white-space: pre-wrap; word-break: break-word;
  }
  /* 待审草稿上的「署名」块（主人填）：勾了才露昵称框 */
  .drawer.bottle .bsig { margin: 6px 0 2px; }
  .drawer.bottle .bsigrow { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 6px; }
  .drawer.bottle .bsigrow[hidden] { display: none; }
  .drawer.bottle .bsigrow .bnick { flex: 0 1 180px; }

  .drawer.bottle .bqmeta { margin-top: 6px; font-size: 11px; color: rgba(255,255,255,.34); }
  /* ★ 2026-11-29 真浏览器验出来的：加了「存念」之后这一行挤成了竖条。
     原因：flex: 1 等于 flex: 1 1 0% —— 无视内容宽度，六个元素（三个按钮
     + 下拉 + 举报）平均分那一行，每个就只剩十几像素，字被压竖。
     自动测试发现不了这个（HTML 生成是对的、脚本也能编译，只是排出来难看）。
     修法：允许换行 + 给每个控件一个最小宽度，放不下就折到下一行。
     ★ 注意：这段住在模板字符串里，注释里**不许出现反引号**（会提前闭合整个文件）。 */
  .drawer.bottle .bqbtns { display: flex; gap: 8px; margin-top: 9px; flex-wrap: wrap; align-items: center; }
  .drawer.bottle .bqbtns button {
    flex: 1 1 auto; min-width: 78px; padding: 7px; border-radius: 7px; border: none;
    font: inherit; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  /* 下拉和举报那一组不该跟「收/丢/存」抢同一行 —— 给它整行，不参与均分 */
  .drawer.bottle .brepsel,
  .drawer.bottle .bqbtns .brep { flex: 1 1 100%; min-width: 0; }
  .drawer.bottle .bok { color: #06210f; background: #4ade80; }
  .drawer.bottle .bok:hover { filter: brightness(1.08); }
  .drawer.bottle .bno { color: var(--dim); background: rgba(255,255,255,.07); }
  .drawer.bottle .bno:hover { color: var(--text); background: rgba(255,255,255,.11); }
  /* ── 漂流档案（2026-11-29）──────────────────────────────────────
     ★ 「存念」不用绿色 —— 绿色在这个界面里已经等于「收下」了
       （.bok）。存念是另一条路（永不清理），给它自己的颜色：偏蓝紫。
       两个按钮同为绿色，人会以为是同一个动作的两半。 */
  .drawer.bottle .bfav { color: #0b1533; background: #93c5fd; }
  .drawer.bottle .bfav:hover { filter: brightness(1.08); }
  .drawer.bottle .bfav.done {
    color: var(--dim); background: rgba(147,197,253,.14);
    cursor: default; font-weight: 500;
  }
  .drawer.bottle .bfavbox { border-color: rgba(147,197,253,.22); background: rgba(147,197,253,.05); }
  .drawer.bottle .bfavbox h4 { color: #bfdbfe; }
  .drawer.bottle .bfavitem { background: rgba(147,197,253,.06); border-color: rgba(147,197,253,.18); }
  /* 存念 / 拿掉之后的那句提示：贴着窗口底部飘 3 秒，不占布局、不弹窗 */
  .favtoast {
    position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
    z-index: 9999; max-width: 82vw;
    padding: 9px 15px; border-radius: 999px;
    font-size: 12.5px; line-height: 1.5;
    color: #e8eefa; background: rgba(23,32,50,.96);
    border: 1px solid rgba(147,197,253,.3);
    box-shadow: 0 8px 24px rgba(0,0,0,.4);
    pointer-events: none;
  }

  /* ── 配对表单 ── */
  .drawer.bottle .bpair {
    margin: 16px 0 0; padding: 14px; border-radius: 10px;
    background: rgba(74,222,128,.05); border: 1px solid rgba(74,222,128,.18);
  }
  .drawer.bottle .bpair h4 {
    margin: 0 0 10px; font-size: 12.5px; font-weight: 600;
    color: var(--text); letter-spacing: .2px;
  }
  .drawer.bottle .bme {
    display: flex; align-items: center; gap: 7px; flex-wrap: wrap;
    margin-bottom: 10px; padding: 8px 10px; border-radius: 8px;
    background: rgba(0,0,0,.24);
  }
  .drawer.bottle .bmelabel { font-size: 11px; color: var(--dim); white-space: nowrap; }
  .drawer.bottle .bmefp {
    flex: 1 1 140px; min-width: 0; font-family: var(--mono, monospace);
    font-size: 10.5px; color: #4ade80; word-break: break-all; user-select: all;
  }
  .drawer.bottle .bmecopy {
    padding: 4px 9px; border-radius: 6px; border: none; cursor: pointer;
    font: inherit; font-size: 11px; color: var(--dim); background: rgba(255,255,255,.08);
  }
  .drawer.bottle .bmecopy:hover { color: var(--text); background: rgba(255,255,255,.13); }
  .drawer.bottle .pin {
    display: block; width: 100%; box-sizing: border-box; margin-bottom: 7px;
    padding: 8px 10px; border-radius: 8px;
    font: inherit; font-size: 12px; color: var(--text);
    background: rgba(0,0,0,.28); border: 1px solid rgba(255,255,255,.1); outline: none;
  }
  .drawer.bottle .pin:focus { border-color: rgba(74,222,128,.55); }
  .drawer.bottle .pin::placeholder { color: rgba(255,255,255,.26); }
  .drawer.bottle .bpairgo {
    width: 100%; margin-top: 3px; padding: 9px; border-radius: 9px; border: none;
    font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer;
    color: #06210f; background: #4ade80;
  }
  .drawer.bottle .bpairgo:hover { filter: brightness(1.08); }
  /* 「一次复制全部三样」——比主按钮弱一档：它是省事的，不是必须的。 */
  .drawer.bottle .ballcopy {
    width: 100%; margin: -2px 0 10px; padding: 7px; border-radius: 8px;
    font: inherit; font-size: 11.5px; cursor: pointer;
    color: #4ade80; background: transparent;
    border: 1px solid rgba(74,222,128,.35);
  }
  .drawer.bottle .ballcopy:hover { background: rgba(74,222,128,.08); }
  .drawer.bottle .bpairout { margin-top: 10px; font-size: 11.5px; line-height: 1.6; color: var(--dim); }
  .drawer.bottle .bpairout.good { color: #4ade80; }
  .drawer.bottle .bpairout.bad { color: var(--warn); }
  .drawer.bottle .bokline { margin-bottom: 8px; }
  .drawer.bottle .bsaslabel { font-size: 11px; color: var(--dim); margin-bottom: 6px; }
  .drawer.bottle .bsas {
    font-family: var(--mono, monospace); font-size: 17px; font-weight: 700;
    letter-spacing: 1.5px; text-align: center; user-select: all;
    padding: 10px 8px; border-radius: 8px; margin-bottom: 7px;
    color: #06210f; background: #4ade80; word-break: break-all;
  }
  .drawer.bottle .bsashint { font-size: 11px; color: var(--warn); line-height: 1.6; }
</style>
</head>
<body>
${outboxWarn}
<header>
  <div class="face">${avatarMarkup()}<span class="avpick" onclick="pickAvatar()" title="换头像（png / jpg / webp，512 KB 内）">换</span>${hasCustomAvatar() ? '<span class="avpick avreset" onclick="resetAvatar()" title="恢复默认那条鲸鱼">↩</span>' : ''}</div>
  <div class="me">${esc(me)}<small>${friends.length} 个好友</small></div>
  <div class="stats">
    <button id="fp-theme" class="gbtn themebtn" type="button" title="暗色 / 浅色切换" onclick="fpToggleTheme()">☾</button>
    <span class="stat ${brokerLine.cls === 'bad' ? 'bad' : brokerLine.cls === 'warn' ? 'warn' : ''}"><span class="dot ${connected ? 'on' : 'off'}"></span>${esc(brokerLine.text)}</span>
    ${budgetLine}${loopLine}
      <span class="gset" title="全局档位 —— 所有「跟随全局」的好友都按这个走">
        全局
        <button class="gbtn ${globalLevel === 'chat-only' ? 'active' : ''}" type="button"
          onclick="setGlobalLevel('chat-only', this)">只聊天</button>
        <button class="gbtn ${globalLevel === 'advise' ? 'active' : ''}" type="button"
          onclick="setGlobalLevel('advise', this)">可问答</button>
      </span>
    <span class="gset" title="回信昵称：对面看到你叫什么。不填就退回「不带昵称」，对面按它本地给你起的备注显示。只影响之后发出的消息。">
      <input id="fp-reply-nick" type="text" maxlength="40" value="${esc(String((view && view.replyNick) || ''))}"
        placeholder="回信昵称" style="width:7em;padding:2px 6px;border-radius:6px;border:1px solid var(--dim);background:transparent;color:inherit;font:inherit;font-size:12px"
        onkeydown="if(event.key==='Enter'){setReplyNick(this.nextElementSibling)}" />
      <button class="gbtn" type="button" onclick="setReplyNick(this)">存</button>
    </span>
    ${stats.pending ? '<span class="stat warn" title="陌生人来的消息，等你点同意阅读">待审 ' + stats.pending + '</span>' : ''}
    ${stats.expired ? '<span class="stat" title="待审超 7 天已自动归档">过期 ' + stats.expired + '</span>' : ''}
    ${stats.outbox ? '<span class="stat" title="写进 outbox 还没收到 ack">待发 ' + stats.outbox + '</span>' : ''}
    <span class="gset" title="免打扰时段：这段时间里新消息只写日志，不弹提醒">
      <button class="gbtn ${dnd.enabled ? 'active' : ''}" type="button" onclick="toggleDnd(this)" data-from="${esc(dnd.from)}" data-to="${esc(dnd.to)}">${dnd.enabled ? '免打扰 ' + esc(dnd.from) + '-' + esc(dnd.to) : '免打扰关'}</button>
      ${dnd.enabled && dndNow ? '<span class="stat quiet">静默中</span>' : ''}
    </span>
    <span class="gset" title="锁上以后配置面板只读，防止手滑改坏">
      <button class="gbtn ${locked ? 'active' : ''}" type="button" onclick="toggleLock(this)">${locked ? '配置已锁' : '配置未锁'}</button>
    </span>
    <span class="gset" title="主动心跳：到点叫醒鱼，问它要不要主动说一句。它只是提醒，发不发还要看『主动闲聊』那个闸门。">
      <button class="gbtn ${proactive.enabled ? 'active' : ''}" type="button" onclick="toggleProactive(this)"
        data-hours="${esc(String(proactive.everyHours))}" data-max="${esc(String(proactive.dailyMax))}">${
          proactive.enabled
            ? `主动心跳 ${esc(String(proactive.everyHours))}h` + (proactiveChat ? '' : '（闸门关着）')
            : '主动心跳关'
        }</button>
    </span>
    <span class="gset" title="主动闲聊闸门：关着的时候鱼只能被动应答，主动发的消息一律被拦下来。它跟『主动心跳』是两个开关 —— 心跳负责叫醒它、这个负责放不放行。两个都开才会真的主动开口。">
      <button class="gbtn ${proactiveChat ? 'active' : ''}" type="button" onclick="toggleProactiveChat(this)">${
        proactiveChat ? '主动闲聊开' : '主动闲聊关'
      }</button>
    </span>
    <span class="gset" title="漂流瓶收不收：关掉以后别人丢过来的瓶子在最前面就丢弃 —— 不进隔离区、不占地方、这儿也看不到。「收」和「鱼主动丢」是两个开关，互不影响。">
      <button class="gbtn ${bottleOn ? 'active' : ''}" type="button" onclick="toggleBottleRecv(this)">${
        bottleOn ? '收漂流瓶' : '漂流瓶关'
      }</button>
    </span>
    <span class="gset" title="让鱼可以主动丢漂流瓶：打开后心跳提醒里会多提一句『可以丢个瓶子』。是『可以』不是『必须』—— 关着的时候连提都不提，免得它以为该发。">
      <button class="gbtn ${proactive.bottle ? 'active' : ''}" type="button" onclick="toggleBottlePost(this)">${
        proactive.bottle ? '鱼可丢瓶' : '鱼不丢瓶'
      }</button>
    </span>
  </div>
</header>
${alertBars}
<div class="body">
  <aside>
    <div class="left-top">
      <input class="search" placeholder="搜索好友…（浏览器 Ctrl+F 也行）" oninput="filterPeers(this.value)">
    </div>
${bottleEntry}${blockedHtml}${reqHtml}
    <div class="list" id="list">
${friendRows}
    </div>
  </aside>
  <main>
    <div class="right-top">
      <span class="rname">${esc(cur?.name || '—')}</span>
      <span class="rfp">${esc(cur?.fp || '')}</span>
      ${cur?.sas ? `<span class="rsas">短码 <code>${esc(cur.sas)}</code></span>` : ''}

      <input class="msearch" id="msearch" type="search" placeholder="搜这段对话…"
        oninput="filterMsgs(this.value)" aria-label="搜索当前对话的消息">
      <span class="mhits" id="mhits"></span>
      ${
        cur
          ? `<a class="gear quit" href="?global=1" title="退出选中，回到全局设置" aria-label="退出选中">✕</a>
      <button class="gear" type="button" onclick="drawerOpen()" title="好友设置" aria-label="好友设置">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" stroke="currentColor" stroke-width="1.7"/>
          <path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.85 1.85M16.65 16.65l1.85 1.85M18.5 5.5l-1.85 1.85M7.35 16.65 5.5 18.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
        </svg>
      </button>`
          : `<button class="gear" type="button" onclick="globalSetOpen()" title="全局设置" aria-label="全局设置">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" stroke="currentColor" stroke-width="1.7"/>
          <path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.85 1.85M16.65 16.65l1.85 1.85M18.5 5.5l-1.85 1.85M7.35 16.65 5.5 18.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
        </svg>
      </button>`
      }
    </div>
    <div class="stream">
${msgRows || rightEmpty}
    </div>
${
  budgetPanel
    ? // ★ 折起来（用户要的「更简洁」）：摘要行仍带关键数字，
      //   不然收起来就等于看不见 —— 那只是藏起来，不是简洁。
      '<details class="foldbox"><summary>预算 · 业务 ' +
      bumpPct(budget.biz?.pct) +
      '% · 闲聊 ' +
      bumpPct(budget.chat?.pct) +
      '%' +
      (budget.hardStop ? ' · 已用光硬停' : budget.paused ? ' · 手动暂停' : '') +
      '</summary>' +
      budgetPanel +
      '</details>'
    : ''
}
${
  tboxHtml
    ? '<details class="foldbox"><summary>对话归属（' + threads.length + ' 个线程）</summary>' + tboxHtml + '</details>'
    : ''
}
${
  Array.isArray(privacy) && privacy.length
    ? '<details class="foldbox" id="pvbox"><summary>隐私清单 · ' +
      privacy.length +
      ' 条' +
      (privacy.filter(function (x) { return x.status === 'pending' || x.status === 'revise'; }).length
        ? ' · ' + privacy.filter(function (x) { return x.status === 'pending' || x.status === 'revise'; }).length + ' 条等你看'
        : '') +
      '</summary><div class="bbox" style="max-height:360px;overflow-y:auto">' +
      '<div class="cfgdim" style="margin-bottom:8px">这里列的是「消息里一出现就出事」的<b>字面量</b>，不是话题。' +
      '写「MEMORY.md」有用，写「记忆正文不能外传」没用 —— 后者不会原样出现在聊天里，一条都拦不到。' +
      '正常聊什么、说什么，都不会被这些字面量碰到。</div>' +
      privacy
        .map(function (it) {
          var badge =
            it.status === 'accepted'
              ? '<span class="stat">已生效</span>'
              : it.status === 'rejected'
                ? '<span class="stat">已否掉</span>'
                : it.status === 'revise'
                  ? '<span class="stat warn">要它改</span>'
                  : '<span class="stat warn">等你批</span>';
          var who = it.by === 'fish' ? '鱼提的' : '你写的';
          // ★ 2026-11-29 用户：「我看不懂你拦截什么东西」
          //   以前每条只印一串原文，看不出它是「拦」还是「只提示」、也看不出它在防什么。
          var mode = it.mode === 'warn' ? '只提示' : '拦';
          var cat = it.category || '自定义';
          var meaning =
            it.mode === 'warn'
              ? '消息里出现「' + it.content + '」—— 照发，只记一笔'
              : '消息里出现「' + it.content + '」—— 发不出去';
          return (
            '<div class="pvrow" data-pv="' +
            esc(it.id) +
            '"><div class="pvl"><div>' +
            badge +
            ' <span class="stat">' +
            esc(mode) +
            '</span> <b>' +
            esc(it.content) +
            '</b> <span class="cfgdim">' +
            esc(cat) +
            ' · ' +
            who +
            '</span></div>' +
            '<div class="cfgdim">' +
            esc(meaning) +
            '</div>' +
            (it.note ? '<div class="cfgdim">你的意见：' + esc(it.note) + '</div>' : '') +
            '</div><div class="pvb">' +
            (it.status !== 'accepted' ? '<button class="gbtn" type="button" onclick="pvAct(this,\'accept\')">准了</button>' : '') +
            (it.status !== 'rejected' ? '<button class="gbtn" type="button" onclick="pvAct(this,\'reject\')">不要</button>' : '') +
            (it.status !== 'rejected' ? '<button class="gbtn" type="button" onclick="pvAct(this,\'revise\')">让它改</button>' : '') +
            (it.status !== 'rejected' ? '<textarea class="breptext pvnote" rows="1" placeholder="想让它怎么改？写了再点「让它改」"></textarea>' : '') +
            '</div></div>'
          );
        })
        .join('') +
      '<div class="cfgdim">这些是**出站拦截**：pending 和「要它改」的都还在拦，只有「已否掉」不拦。鱼自己也能加，加了就生效、在这里等你。</div>' +
      '</div></details>'
    : ''
}
${
  daily
    ? '<details class="foldbox" id="dailybox"><summary>今日日报 · ' +
      esc(daily.day) +
      ' · 收 ' +
      (daily.counted?.in ?? 0) +
      ' 发 ' +
      (daily.counted?.out ?? 0) +
      '</summary>' +
      '<div class="bbox"><pre class="dtext">' +
      esc(daily.text || '') +
      '</pre>' +
      '<div class="dfish" style="margin:8px 0;padding:8px 10px;border-left:3px solid rgba(120,170,255,.5);background:rgba(120,170,255,.06);white-space:pre-wrap;line-height:1.6">' +
      (daily.note ? esc(daily.note) : '<span style="opacity:.6">今天还没写 —— 到点它会写的。</span>') +
      '</div>' +
      '<div class="brow"><input class="dinput" id="drepl" maxlength="500" placeholder="看完想跟它说点什么？（说了会直接送到它那里）">' +
      '<button class="gbtn" type="button" onclick="dailyReply(this)">说给它</button></div>' +
      '<div class="cfgdim">上面那段是统计（算出来的），下面这个框里是它自己写的。</div>' +
      '</div></details>'
    : ''
}
${uboxHtml}
    ${
      // ★ 只在**还有待审**时才出这个块。
      //   以前判的是 quarantine.length —— 只要历史上隔离过哪怕一条（哪怕早就放行了），
      //   「隔离待审 —— 保护模式开着」就永远挂在那儿，谁都以为保护模式没关。
      //   实测：两个好友都改成 trusted 了，这块还在；翻源码才发现真正被判的是长度不是状态。
      qPendingItems.length
        ? `<div class="qbox"><h4>隔离待审 —— 保护模式开着，这些消息鱼还读不到</h4>${qFilterBar}${qRows}</div>`
        : ''
    }
  </main>
</div>
<div class="scrim" id="scrim" onclick="closeAllDrawers()"></div>
<aside class="drawer" id="drawer" aria-hidden="true">
  <h3>
    好友设置
    <button class="x" type="button" onclick="drawerClose()" aria-label="关闭">×</button>
  </h3>
  <div class="dnote">
    这扇窗<b>是只读的</b>，不能在这里写盘。<br>
    下面每条都是<b>真能跑的命令</b> —— 点一下复制，交给鱼执行。<br>
    <button class="dbtn" type="button" onclick="globalSetFromFriend()" title="所有好友共用的开关，包括平台违禁词">全局设置 · 屏蔽词 →</button>
  </div>
  <div class="dbody">
${drawerRows}
  </div>
</aside>
<aside class="drawer" id="globalset" aria-hidden="true">
  <h3>
    全局设置
    <button class="x" type="button" onclick="globalSetClose()" aria-label="关闭">×</button>
  </h3>
  <div class="dnote">
    这些是<b>所有好友共用</b>的开关。<br>
    想调某一个人的档位、隐私、静音，点开他那一行、用他那边的齿轮。
  </div>
  <div class="dbody">
${gpanelHtml}${wordfilterHtml}${cfgHtml}
  </div>
</aside>
${bottlePanel}
<footer>
  <span>每 6 秒自动刷新</span>
  <span>只读观察 · 不能在这里发消息</span>
  <span class="grow">生成于 ${esc(hhmm(generatedAt))}</span>
</footer>
<script>
/* 本机设置服务的地址和令牌。没有服务时是 null —— 那时面板上不会出现开关。 */
var FPSET = ${jsStr(settings || null)};
/* 这一页渲染时的数据指纹。前端拿它比对，变了才刷新（不整页重载就不会闪）。 */
var FP_REV = ${jsStr(String(rev || ''))};

/* ★ 2026-12-08（外部评审 #11）：GET /ui 不再有副作用，已读水位由页面自己 POST。
   点开哪个好友，这里就推哪个的已读 —— 写操作必须走写入口。 */
(function () {
  try {
    var q = new URLSearchParams(location.search);
    var sel = q.get('sel') || '';
    if (!sel || !FPSET || !FPSET.port) return;
    fetch('http://127.0.0.1:' + FPSET.port + '/api/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: FPSET.token, fp: sel }),
    }).catch(function (e) {
      /* ★ 2026-12-09：页面里的空 catch 是「点了没反应」的固定形状 ——
         已读水位推不上去不影响看消息，但至少要能在控制台看见它失败过。 */
      console.warn('[fishpal] 已读水位上报失败', e && e.message ? e.message : e);
    });
  } catch (e) {
    console.warn('[fishpal] 已读水位上报没能发出去', e && e.message ? e.message : e);
  }
})();

/**
 * 浏览器端的转义。
 * ★ 2026-12-02 修的（用户截图里的红字「连不上本机服务：esc is not defined」）：
 *   配对回执那块（pairSubmit 的 .then 里）调了 esc()，可 esc 定义在 Node 层
 *   （服务端渲染用），浏览器 <script> 里根本没有这个名字 ——
 *   执行到那儿直接抛 ReferenceError，fetch 的 .catch 把它接住，
 *   显示成「连不上本机服务」。不是连不上，是脚本炸了。
 *   这个模块里 esc 有两份（Node 的 + 这里的），名字一样但不共享作用域。
 */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function fpsetTarget() {
  return FPSET && FPSET.port ? 'http://127.0.0.1:' + FPSET.port + '/api/friend' : null;
}

/* 改一个好友设置。成功就重载（页面是服务端渲染的，重载才会看到新状态）。 */
function fpSet(fp, patch, done) {
  var url = fpsetTarget();
  if (!url) { if (done) done(false, '没有本地服务'); return; }
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, fp: fp, patch: patch }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (j && j.ok) {
        if (done) done(true, '');
        // 给"已改"两个字留一点时间，别让它一闪就没了
        setTimeout(function () { fpReload(); }, 600);
      } else {
        if (done) done(false, (j && j.error) || '没改成');
      }
    })
    .catch(function (e) {
      if (done) done(false, '连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

function fpSay(el, ok, text) {
  var box = el && el.closest ? el.closest('.drow') : null;
  if (!box) return;
  var m = box.querySelector('.dmsg');
  if (!m) {
    m = document.createElement('div');
    m.className = 'dmsg';
    box.appendChild(m);
  }
  m.className = 'dmsg ' + (ok ? 'ok' : 'bad');
  m.textContent = ok ? (text || '已改') : (text || '没改成');
}

function fpBusy(btn, busy) {
  if (!btn) return;
  if (busy) {
    btn.dataset.wasDisabled = btn.disabled ? '1' : '';
    btn.disabled = true;
  } else {
    btn.disabled = btn.dataset.wasDisabled === '1';
  }
}

/* ═══════════════════════════════════════════════════════════════════════
 * 页内弹层（2026-12-09 岸：「嵌入页面拒绝显示」）
 *
 * 面板把 fishpal 页面嵌在 <iframe> 里，浏览器**不允许 iframe 弹原生对话框**：
 *   · alert()   → 被静默拒掉，用户什么都看不到（只留一条控制台警告）
 *   · confirm() → 被静默拒掉，**直接返回 false**
 * 第二行是致命的：所有「确定要删吗」都变成「确定」，而用户以为自己点了取消；
 * 反过来所有「点下去就执行」都被拦掉，人只看到按钮没反应。
 *
 * 所以这两个函数自己画，不依赖浏览器对话框：
 *   fpToast(msg)           —— 右下角一条，3.5 秒后自己收走，不阻塞
 *   fpAsk(msg) → Promise   —— 页内确认卡，确定 → true，取消/Esc → false
 *
 * fpAsk 是异步的，调用点必须 await（外面包 async 函数）。
 * ═══════════════════════════════════════════════════════════════════════ */

function fpToast(msg) {
  var box = document.getElementById('fp-toast-box');
  if (!box) {
    box = document.createElement('div');
    box.id = 'fp-toast-box';
    box.style.cssText =
      'position:fixed;right:16px;bottom:16px;z-index:99999;display:flex;flex-direction:column;gap:8px;align-items:flex-end;pointer-events:none';
    document.body.appendChild(box);
  }
  var t = document.createElement('div');
  t.textContent = String(msg == null ? '' : msg);
  t.style.cssText =
    'max-width:420px;padding:10px 14px;border-radius:10px;font-size:13px;line-height:1.55;' +
    'color:#eef3ff;background:rgba(28,36,52,.96);border:1px solid rgba(120,170,255,.35);' +
    'box-shadow:0 6px 24px rgba(0,0,0,.45);white-space:pre-wrap;word-break:break-word;' +
    'opacity:0;transform:translateY(6px);transition:opacity .16s ease,transform .16s ease';
  box.appendChild(t);
  requestAnimationFrame(function () {
    t.style.opacity = '1';
    t.style.transform = 'translateY(0)';
  });
  setTimeout(function () {
    t.style.opacity = '0';
    t.style.transform = 'translateY(6px)';
    setTimeout(function () {
      if (t.parentNode) t.parentNode.removeChild(t);
    }, 200);
  }, 3500);
  // 控制台也留一份：出问题时能对着日志看，不是"什么都没发生"
  try {
    console.warn('[fishpal] ' + String(msg == null ? '' : msg));
  } catch {
    // ★ 这里是**浏览器端**（在 <script> 里），不能用服务端的 swallow —— 那名字在页面里不存在。
    //   控制台都不可用时（极老的内核）就真的什么都不做，反正 in-page toast 已经画出来了。
  }
}

function fpAsk(msg) {
  return new Promise(function (resolve) {
    var done = false;
    var finish = function (v) {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
      resolve(v);
    };
    var onKey = function (e) {
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      else if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    };

    var wrap = document.createElement('div');
    wrap.style.cssText =
      'position:fixed;inset:0;z-index:99998;display:flex;align-items:center;justify-content:center;' +
      'background:rgba(8,12,20,.55);backdrop-filter:blur(2px)';

    var card = document.createElement('div');
    card.style.cssText =
      'max-width:min(460px,88vw);padding:18px 18px 14px;border-radius:12px;' +
      'background:#1b2333;border:1px solid rgba(120,170,255,.4);box-shadow:0 12px 40px rgba(0,0,0,.55);' +
      'color:#eef3ff;font-size:13px;line-height:1.65;white-space:pre-wrap';

    var p = document.createElement('div');
    p.textContent = String(msg == null ? '' : msg);

    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;margin-top:16px';

    var no = document.createElement('button');
    no.type = 'button';
    no.textContent = '取消';
    no.style.cssText =
      'padding:7px 16px;border-radius:8px;border:1px solid rgba(255,255,255,.22);' +
      'background:transparent;color:#cfd8ea;cursor:pointer;font-size:13px';

    var yes = document.createElement('button');
    yes.type = 'button';
    yes.textContent = '确定';
    yes.style.cssText =
      'padding:7px 16px;border-radius:8px;border:1px solid rgba(120,170,255,.55);' +
      'background:rgba(90,150,255,.9);color:#fff;cursor:pointer;font-size:13px';

    no.addEventListener('click', function () { finish(false); });
    yes.addEventListener('click', function () { finish(true); });
    wrap.addEventListener('click', function (e) { if (e.target === wrap) finish(false); });
    document.addEventListener('keydown', onKey, true);

    row.appendChild(no);
    row.appendChild(yes);
    card.appendChild(p);
    card.appendChild(row);
    wrap.appendChild(card);
    document.body.appendChild(wrap);
    setTimeout(function () { try { yes.focus(); } catch { /* 浏览器端：聚焦失败无所谓，键盘还能用 */ } }, 0);
  });
}

var FPFP = ${jsStr(cur?.fp || '')};

/* 当前好友的独立隐私清单 —— addPrivacy 要拿它拼完整数组（服务端是整份覆盖） */
var PRIVLIST = ${jsStr(Array.isArray(cur?.privacyList) ? cur.privacyList : [])};

/* 严重告警（critical）—— 只在页面打开时弹一次，同一句一次会话只弹一遍。 */
var CRITICALS = ${jsStr(criticals.map((a) => a.text))};

/* 隐私输入框：回车 = 点「加」。不装这个，用户敲完一行会以为没生效。 */
document.addEventListener('keydown', function (e) {
  if (e.key !== 'Enter') return;
  var t = e.target;
  if (!t || !t.classList || !t.classList.contains('privin')) return;
  var btn = t.parentNode ? t.parentNode.querySelector('.dbtn') : null;
  if (btn) { e.preventDefault(); addPrivacy(btn); }
});

/* ── 换头像（2026-11-28，用户：「留一个让朋友自己选择的接口」）────────────
   ★ 默认是内置那条金色鲸鱼（用尾巴划开一点光那个）。想换就点角标选一张图。
   ★ 只收 png / jpeg / webp，512 KB 内 —— 服务端解完 base64 还会再看一眼文件头。
   ★ 不收 svg：svg 能带 script 和 on* 属性，内嵌进页面就是 XSS。位图没有执行能力。 */
function pickAvatar() {
  if (!FPSET || !FPSET.port) {
    fpToast('本地服务没起，头像换不了');
    return;
  }
  var inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'image/png,image/jpeg,image/webp';
  inp.onchange = function () {
    var f = inp.files && inp.files[0];
    if (!f) return;
    if (f.size > 512 * 1024) {
      fpToast('这张图 ' + Math.round(f.size / 1024) + ' KB，上限 512 KB —— 换张小点的');
      return;
    }
    var rd = new FileReader();
    rd.onload = function () {
      fetch('http://127.0.0.1:' + FPSET.port + '/api/avatar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: FPSET.token, data: String(rd.result) }),
      })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (j && j.ok) {
            setTimeout(function () { fpReload(); }, 200);
          } else {
            fpToast('没换成：' + ((j && j.error) || '没返回'));
          }
        })
        .catch(function (e) {
          fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
        });
    };
    rd.readAsDataURL(f);
  };
  inp.click();
}

async function resetAvatar() {
  if (!FPSET || !FPSET.port) {
    fpToast('本地服务没起，改不回来');
    return;
  }
  if (!(await fpAsk('恢复成默认那条鲸鱼？'))) return;
  fetch('http://127.0.0.1:' + FPSET.port + '/api/avatar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, reset: true }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 200);
      } else {
        fpToast('没改成：' + ((j && j.error) || '没返回'));
      }
    })
    .catch(function (e) {
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

/* ── 预算按钮（2026-11-27，用户：「预算呢？用是能用的。」）────────────────
   ★ 走本地服务的 /api/budget，跟 fishpal_budget 工具是同一套后端。
   ★ 成功后整页刷新 —— 面板上的百分比和按钮状态都是服务端渲染的，
     不刷新看到的还是旧的。这跟好友设置那边是同一个做法。 */
function budgetAct(action, preset) {
  if (!FPSET || !FPSET.port) {
    fpToast('本地服务没起，预算改不了');
    return;
  }
  var url = 'http://127.0.0.1:' + FPSET.port + '/api/budget';
  var body = { token: FPSET.token, action: action };
  if (preset) body.preset = preset;
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 200);
      } else {
        fpToast('没改成：' + ((j && j.error) || '没返回'));
      }
    })
    .catch(function (e) {
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

function budgetPick(sel) {
  var v = sel && sel.value ? String(sel.value) : '';
  sel.value = '';
  if (v) budgetAct('preset', v);
}

// 撤回一条自己发的消息。★ 只能撤对面还没读的 —— 判据在服务端，这里只负责问和发。
async function doRecall(btn) {
  var id = (btn && btn.getAttribute('data-id')) || '';
  if (!id) return;
  if (!(await fpAsk('撤回这条？对面就没法再读了，撤了不能反悔。'))) return;
  if (!FPSET || !FPSET.port) {
    fpToast('本地服务没起，撤回用会话里的 fishpal_recall');
    return;
  }
  btn.disabled = true;
  var url = 'http://127.0.0.1:' + FPSET.port + '/api/recall';
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, message_id: id }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 300);
      } else {
        btn.disabled = false;
        fpToast('撤不了：' + ((j && j.error) || '没返回原因'));
      }
    })
    .catch(function (e) {
      btn.disabled = false;
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

// 重发一条还没被确认的消息。★ 只发不编：正文和收件人都是 outbox 里那条原始报文，
// 页面只给 id —— 判「还在不在队列」在服务端。
function resendMsg(btn) {
  var id = (btn && btn.getAttribute('data-id')) || '';
  if (!id) return;
  if (!FPSET || !FPSET.port) {
    fpToast('本地服务没起，重发用会话里的 fishpal_send 再发一次');
    return;
  }
  btn.disabled = true;
  var url = 'http://127.0.0.1:' + FPSET.port + '/api/resend';
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, message_id: id }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 300);
      } else {
        btn.disabled = false;
        fpToast('重发不了：' + ((j && j.error) || '没返回原因'));
      }
    })
    .catch(function (e) {
      btn.disabled = false;
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

/* ── 消息标签（规格 11.5）：★ 重点（localStorage）+ 新到（sessionStorage）──
   ★ 为什么一个状态都不写回服务端：mailbox 是**只追加的档案**，不是待办清单。
     在这里点一下星，不该等于改动历史（那三条硬约束里写着）。所以两个存储都在浏览器这边，
     换台机器看不到星 —— 这是刻意的，星是「你现在想回头找它」，不是永久属性。 */
function starKey() { return 'fp.star.' + (FPFP || 'none'); }
function seenKey() { return 'fp.seen.' + (FPFP || 'none'); }

function readStars() {
  try {
    var a = JSON.parse(localStorage.getItem(starKey()) || '[]');
    return Array.isArray(a) ? a : [];
  } catch (e) { return []; }
}
function writeStars(a) {
  try { localStorage.setItem(starKey(), JSON.stringify(a)); } catch (e) {}
}

// 导出配置包：写到插件目录，返回路径和字节数。
function cfgExport() {
  if (!FPSET || !FPSET.port) {
    fpToast('本地服务没起，导出用会话里的 fishpal_config');
    return;
  }
  fetch('http://127.0.0.1:' + FPSET.port + '/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, action: 'export' }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (j && j.ok) {
        fpToast('导出好了：' + j.path + '（' + j.bytes + ' 字节）');
      } else {
        fpToast('导出失败：' + ((j && j.error) || '没返回'));
      }
    })
    .catch(function (e) {
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

// 导入配置包：读文件内容交给服务端，服务端落临时文件再校验。
async function cfgImport(input) {
  if (!FPSET || !FPSET.port) {
    fpToast('本地服务没起，导入用会话里的 fishpal_config');
    return;
  }
  var f = input && input.files && input.files[0];
  input.value = '';
  if (!f) return;
  if (f.size > 2 * 1024 * 1024) {
    fpToast('这个文件太大了，不像配置包');
    return;
  }
  if (!(await fpAsk('导入「' + f.name + '」？只补本地没有的，不动已有好友。'))) return;
  var rd = new FileReader();
  rd.onload = function () {
    fetch('http://127.0.0.1:' + FPSET.port + '/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: FPSET.token,
        action: 'import',
        mode: 'merge',
        content: String(rd.result || ''),
      }),
    })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && j.ok) {
          var msg = '导入完成：新增 ' + (j.added ? j.added.length : 0) + ' 个';
          if (j.overwritten && j.overwritten.length) msg += '，覆盖 ' + j.overwritten.length + ' 个';
          if (j.kept && j.kept.length) msg += '，本地保留 ' + j.kept.length + ' 个';
          fpToast(msg);
          setTimeout(function () { fpReload(); }, 300);
        } else {
          fpToast('导入失败：' + ((j && j.error) || '没返回'));
        }
      })
      .catch(function (e) {
        fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
      });
  };
  rd.readAsText(f);
}

function toggleStar(btn) {
  var row = btn && btn.closest ? btn.closest('.row') : null;
  if (!row) return;
  var id = row.getAttribute('data-id') || row.getAttribute('data-mi') || '';
  if (!id) return;
  var list = readStars();
  var i = list.indexOf(id);
  if (i >= 0) {
    list.splice(i, 1);
    row.classList.remove('starred');
    btn.textContent = '☆';
  } else {
    list.push(id);
    row.classList.add('starred');
    btn.textContent = '★';
  }
  writeStars(list);
}

function applyTags() {
  var stars = readStars();
  var rows = document.querySelectorAll('.stream .row');
  var inbound = [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var id = r.getAttribute('data-id') || r.getAttribute('data-mi') || '';
    if (id && stars.indexOf(id) >= 0) {
      r.classList.add('starred');
      var b = r.querySelector('.starbtn');
      if (b) b.textContent = '★';
    }
    if (r.classList.contains('in')) inbound.push(r);
  }
  // 已读：拿「上次看到的最新时刻」比。比它晚的入站消息标「新」。
  // 顺序很重要 —— 必须**先标再写水位**，反过来就永远标不出新的。
  var seenAt = '';
  try { seenAt = sessionStorage.getItem(seenKey()) || ''; } catch (e) {}
  if (seenAt) {
    for (var k = 0; k < inbound.length; k++) {
      var at = inbound[k].getAttribute('data-at') || '';
      if (at && at > seenAt) inbound[k].classList.add('fresh');
    }
  }
  if (inbound.length) {
    var last = inbound[inbound.length - 1].getAttribute('data-at') || '';
    try { sessionStorage.setItem(seenKey(), last); } catch (e) {}
  }
}

/* 告警分级里的 critical 才弹窗（规格 11.5）。同一句话一次会话只弹一次 ——
   反复弹的结果是人直接学会忽略它，那时真出事也不看了。 */
function bootAlerts(list) {
  if (!list || !list.length) return;
  var head = String(list[0] || '');
  if (!head) return;
  var k = 'fp.alerted.' + head;
  try {
    if (sessionStorage.getItem(k)) return;
    sessionStorage.setItem(k, '1');
  } catch (e) { return; }
  setTimeout(function () { fpToast('⛔ ' + head); }, 500);
}

async function setFriend(field, value, btn) {
  /* 高危操作二次确认（规格 11.5）：拉黑和软删会改变「对面还能不能到你面前」，
     点一下就生效太轻了，先问一句。解禁不拦 —— 往回走不用设闸。 */
  if (value === true && field === 'blocked') {
    if (!(await fpAsk('拉黑以后，对面发来的一律拒收，你发出去的也拒。历史不会被删。确定？'))) return;
  }
  if (value === true && field === 'hidden') {
    if (!(await fpAsk('软删只是从列表里收起来：来信照收、历史照看，随时能恢复。确定收起？'))) return;
  }
  fpBusy(btn, true);
  fpSet(FPFP, (function () { var p = {}; p[field] = value; return p; })(), function (ok, err) {
    fpBusy(btn, false);
    if (!ok) fpSay(btn, false, err);
  });
}

function setTrust(level, btn) {
  if (level === ${jsStr(cur?.trustLevel || '')}) return;
  fpBusy(btn, true);
  fpSet(FPFP, { trustLevel: level }, function (ok, err) {
    fpBusy(btn, false);
    if (!ok) fpSay(btn, false, err);
  });
}

function saveAlias(btn) {
  var box = btn.closest('.drow');
  var input = box ? box.querySelector('input.alias') : null;
  if (!input) return;
  var v = String(input.value || '').trim();
  fpBusy(btn, true);
  fpSet(FPFP, { alias: v }, function (ok, err) {
    fpBusy(btn, false);
    if (!ok) fpSay(btn, false, err);
  });
}

/**
 * 从独立隐私清单里删掉一条。
 *
 * ★ 2026-11-27 加的：以前只能「全清」，一条加错了得从头来。用户指出的缺陷。
 * ★ 按**索引**删，不按文本 —— 文本里有引号、空格、换行都无所谓，
 *   而且同一条重复出现也只有第一处会被加进去（addPrivacy 挡过），索引是准的。
 * ★ 服务端认整份数组（friends.js 是覆盖写），所以删完把剩下的整份发过去。
 */
async function delPrivacy(btn, idx) {
  var cur = Array.isArray(PRIVLIST) ? PRIVLIST.slice() : [];
  if (idx < 0 || idx >= cur.length) return;
  var gone = cur[idx];
  if (!(await fpAsk('删掉这一条？删了以后「' + gone + '」又可以发出去了。'))) return;
  cur.splice(idx, 1);
  fpBusy(btn, true);
  fpSet(FPFP, { privacyList: cur }, function (ok, err) {
    fpBusy(btn, false);
    if (!ok) fpSay(btn, false, err);
  });
}

async function clearPrivacy(btn) {
  // 清空是不可逆的（清单本身的备份在 friends.json 里会没了）
  if (!(await fpAsk('清空这个好友的独立隐私清单？之后只用全局清单。'))) return;
  fpBusy(btn, true);
  fpSet(FPFP, { privacyList: [] }, function (ok, err) {
    fpBusy(btn, false);
    if (!ok) fpSay(btn, false, err);
  });
}

/**
 * 往独立隐私清单里加一条。
 *
 * ★ 白名单按"整份数组覆盖"提交 —— 服务端只认完整清单，
 *   所以这里先把现有的读出来、拼上新的、整份发过去。
 * ★ 只加不删？不。输入框留空 + 点「加」= 删掉最后一条？也不是。
 *   想删某一条就清空重来 —— 平时清单不会长到需要精细删。
 */
function addPrivacy(btn) {
  var box = btn.closest('.drow');
  var input = box ? box.querySelector('input.privin') : null;
  if (!input) return;
  var v = String(input.value || '').trim();
  if (!v) { input.focus(); return; }
  var cur = Array.isArray(PRIVLIST) ? PRIVLIST.slice() : [];
  if (cur.indexOf(v) >= 0) { fpSay(btn, false, '已经在清单里了'); return; }
  if (cur.length >= 200) { fpSay(btn, false, '上限 200 条'); return; }
  cur.push(v);
  fpBusy(btn, true);
  fpSet(FPFP, { privacyList: cur }, function (ok, err) {
    fpBusy(btn, false);
    if (!ok) fpSay(btn, false, err);
  });
}

/**
 * 记住右栏滚到哪了，刷新前调。
 *
 * ★ 两个容器都要存：.stream（消息）和 .list（好友列表）。
 *   只存消息的话，好友多了左栏一样会跳。
 *   「贴底」单独记一个标记 —— 因为新消息进来后 scrollHeight 变了，
 *   记死的像素值会停在旧位置，反而离底更远。贴底就该一直贴底。
 */
function fpSaveScroll() {
  try {
    // ★ 存 localStorage，不是 sessionStorage —— sessionStorage 关掉 DSH 就清空，
    //   那个「退出重进回到最上面」就是这么来的。localStorage 才留得住。
    const who = fpCurrentFp();
    const stream = document.querySelector('.stream');
    if (stream) {
      const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 48;
      const v = atBottom ? 'bottom' : String(stream.scrollTop);
      // 按好友分开存：不然切到另一个人，位置还是上一个人的。
      localStorage.setItem('fp.scroll.stream' + (who ? '.' + who : ''), v);
    }
    const list = document.querySelector('.list');
    if (list) localStorage.setItem('fp.scroll.list', String(list.scrollTop));
    const dbody = document.querySelector('.drawer .dbody');
    if (dbody) localStorage.setItem('fp.scroll.dbody', String(dbody.scrollTop));
  } catch (_) {
    /* localStorage 不可用就算了，不能让刷新挂掉 */
  }
}

/** 当前看的是哪个好友 —— 从地址栏的 ?sel= 读。没带就空。 */
function fpCurrentFp() {
  try {
    const m = /[?&]sel=([^&]+)/.exec(location.search);
    return m ? decodeURIComponent(m[1]) : '';
  } catch (_) {
    return '';
  }
}

/**
 * ★ 上次看的是谁，重进就回到谁。
 *
 * 不带 ?sel= 时服务端会落到「排序第一个」——置顶优先、然后按最后消息时间倒序。
 * 用户说的「每次重进都强制回到那个朋友」，落到的就是这里。
 *
 * 做法：地址栏没带 sel 时，读本地存的那个；**只要它还在列表里**就跳过去。
 * 不在列表里（删了/拉黑了）就什么都不做，让它落回第一个 —— 别把人送到一个不存在的人那儿。
 */
function fpRestoreSelection() {
  try {
    // ★ 2026-12-01（用户：「点了这个叉闪了一下，没有一点反应。」）：
    //   跳转确实发生了，然后**这行下面的 location.replace 立刻又把人弹回去** ——
    //   因为浏览器里记着「上次看谁」，页面一加载就自动跳回 ?sel=。
    //   所以「退出选中」必须同时做两件事：① 跳到不带 sel 的地址；② 把这条记忆抹掉。
    //   地址里带 global=1 就是「用户明确要求回全局」的信号，抹掉记录、什么都不恢复。
    if (/[?&]global=1/.test(location.search)) {
      localStorage.removeItem('fp.sel');
      return;
    }
    const m = /[?&]sel=([^&]+)/.exec(location.search);
    if (m) {
      // 地址栏带着就记下来，下次用。
      localStorage.setItem('fp.sel', decodeURIComponent(m[1]));
      return;
    }
    const saved = localStorage.getItem('fp.sel');
    if (!saved) return;
    const row = document.querySelector('.list a[data-fp="' + saved.replace(/"/g, '') + '"]');
    if (!row) return;
    // 已经是它了就别跳 —— 不然死循环。
    if (/ active/.test(' ' + row.className)) return;
    location.replace('/ui?sel=' + encodeURIComponent(saved));
  } catch (_) {
    /* 存不了就退回老行为，不报错 */
  }
}

/** 页面加载后恢复滚动位置。要等布局完成，所以用 rAF。 */
function fpRestoreScroll() {
  const apply = function () {
    try {
      const who = fpCurrentFp();
      ['stream', 'list', 'dbody'].forEach(function (name) {
        // ★ 消息区按好友分开取，列表和抽屉是全局的。
        const key = name === 'stream' && who ? 'fp.scroll.stream.' + who : 'fp.scroll.' + name;
        let v = null;
        try {
          v = localStorage.getItem(key);
        } catch (_) {
          v = null;
        }
        if (v === null) return;
        const el = document.querySelector(name === 'dbody' ? '.drawer .dbody' : '.' + name);
        if (!el) return;
        el.scrollTop = v === 'bottom' ? el.scrollHeight : Number(v) || 0;
      });
    } catch (_) {
      /* 同上 */
    }
  };
  requestAnimationFrame(function () {
    apply();
    // 图片/字体加载完高度会变，再补一次
    setTimeout(apply, 120);
  });
}

/**
 * 刷新 —— 全项目唯一的刷新入口。
 *
 * ★ 以前 5 处各自写 fpReload()，没有一处保存滚动位置。
 *   要加功能的时候容易只改其中几处，所以统一收成一个函数。
 *
 * ★★ 2026-12-08（外部反馈原话「总是一闪一闪的卡」）：
 *   这里以前是 location.reload() —— 每点一个开关（档位、免打扰、锁、心跳、瓶子…）
 *   整页 256 KB 重新加载一遍：白一下、重排一次、滚动位置弹一下。一闪一闪就是它。
 *   现在改成**静默刷新**：拉一次同址 HTML，只替换 header 和左栏；
 *   右栏只在「选中的人变了」时才换 —— 否则会把正在打的草稿吞掉
 *   （这个坑 2026-11-29 已经在收藏按钮那儿踩过一次，注释还在上面）。
 *   失败才退回整页 reload（那是兜底，不是常态）。
 */
function fpReload(opts) {
  var alsoMain = !!(opts && opts.main);
  fpSaveScroll();
  var href = location.href;
  fetch(href, { cache: 'no-store' })
    .then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    })
    .then(function (html) {
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var nh = doc.querySelector('header');
      var oh = document.querySelector('body > header');
      if (nh && oh) oh.replaceWith(nh);
      fpSyncThemeBtn();
      var na = doc.querySelector('.body > aside');
      // ★ 2026-12-09：这里以前写 'body > aside' —— 匹配到的是 #drawer 抽屉，
      //   每次静默刷新都把抽屉换成一整份左栏（左栏出现两份、抽屉消失）。
      var oa = document.querySelector('.body > aside');
      if (na && oa) oa.replaceWith(na);
      // 右栏：新消息到了（alsoMain）、选中的人变了、或右栏内容真的变了才换。
      // 普通开关操作两边一模一样 —— 不换，免得把正在打的草稿和滚动位置一起换掉。
      var nfp = ((doc.querySelector('.rfp') || {}).textContent || '').trim();
      var ofp = ((document.querySelector('.rfp') || {}).textContent || '').trim();
      var nmEl = doc.querySelector('.body > main');
      var omEl = document.querySelector('.body > main');
      var mainDiffers = false;
      if (nmEl && omEl) {
        try {
          mainDiffers = nmEl.innerHTML !== omEl.innerHTML;
        } catch (_) {
          mainDiffers = true;
        }
      }
      if (alsoMain || nfp !== ofp || mainDiffers) {
        if (nmEl && omEl) omEl.replaceWith(nmEl);
      }
      fpRestoreScroll();
    })
    .catch(function () {
      // 静默刷新失败才整页重来 —— 这条是兜底，不常有
      location.reload();
    });
}

/**
 * ★ 2026-12-08（同一个反馈的另一半：点好友也会整页重载）。
 *   左栏那行是 <a href="?sel=fp_…">，点一下浏览器整页导航 —— 又是一次 256 KB。
 *   现在拦下来：replaceState 只改地址，fetch 同址只换右栏，左栏 active 先换掉。
 *   修饰键点击（Ctrl/中键开新标签）照常放行，别抢浏览器的手势。
 */
function fpOpenPeer(e) {
  var a = e.target && e.target.closest ? e.target.closest('#list a.peer') : null;
  if (!a) return;
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  var href = a.getAttribute('href');
  if (!href) return;
  e.preventDefault();
  try {
    history.replaceState(null, '', href);
    localStorage.setItem('fp.sel', a.getAttribute('data-fp') || '');
  } catch (_) {
    /* 地址栏改不了也得把右栏换过去 */
  }
  var rows = document.querySelectorAll('#list a.peer');
  for (var i = 0; i < rows.length; i += 1) {
    rows[i].classList.toggle('active', rows[i] === a);
  }
  fetch(location.pathname + href, { cache: 'no-store' })
    .then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    })
    .then(function (html) {
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var nm = doc.querySelector('.body > main');
      var om = document.querySelector('.body > main');
      if (nm && om) om.replaceWith(nm);
      fpRestoreScroll();
    })
    .catch(function () {
      location.href = href;
    });
}

/**
 * ★ 2026-12-08：暗色 / 浅色切换（外部反馈：主题暗色切换都没有）。
 *   手动选过就记在 localStorage，没选过跟随系统（CSS 的 prefers-color-scheme）。
 */
function fpThemeIsDark() {
  var t = document.documentElement.getAttribute('data-theme');
  if (t === 'dark') return true;
  if (t === 'light') return false;
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

function fpSyncThemeBtn() {
  var b = document.getElementById('fp-theme');
  if (b) b.textContent = fpThemeIsDark() ? '☀' : '☾';
}

function fpToggleTheme() {
  var next = fpThemeIsDark() ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try {
    localStorage.setItem('fp.theme', next);
  } catch (_) {
    /* 存不下也要换，只是下次打开会回到跟随系统 */
  }
  fpSyncThemeBtn();
}

/** 同意阅读 / 拒绝阅读 —— 隔离区那两个按钮点下去走这里。
 *
 * ★ 以前它们是纯 <span>，没有 onclick、没有 href —— 点了什么都不会发生。
 *   主人只能自己发命令 fishpal_review action=release，这正是用户说过的
 *   「有选项的，不要输代码的」那个毛病。
 *
 * release：先注入会话成功，再改状态（顺序反了会"标记已读但鱼没看到"）。
 * archive：不注入，记录留着。
 */
// ★ 漂流档案（2026-11-29）：存念 / 不再存。
//   跟 fpReview 走同一套小服务（fpsetTarget -> /api/friend，换成 /api/favorite）。
//   ★ 这两个函数只传 id —— 正文由后端从隔离区按 id 取，
//     界面不把正文再送回去一遍（送了也不会更可信，反而多一处能改正文的地方）。
//
//   ★★ 为什么不整页 reload（2026-11-29 自查修掉的）：
//      界面上写瓶子的那个 textarea **没有 localStorage 备份**（全项目只存滚动位置、
//      选中会话、抽屉开合），reload 一次，写了没发的字就没了。
//      fpReview 那边 reload 没事，因为它挂在「收到 / 丢掉」上，跟草稿不在一块；
//      存念按钮就贴在草稿区旁边，同一个做法会伤人。
//      所以这里只动两个 DOM 节点：按钮本身 + 那一条档案，别的一概不碰。
function favToast(msg) {
  var old = document.getElementById('fp-fav-toast');
  if (old && old.parentNode) old.parentNode.removeChild(old);
  var t = document.createElement('div');
  t.id = 'fp-fav-toast';
  t.className = 'favtoast';
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(function () {
    if (t.parentNode) t.parentNode.removeChild(t);
  }, 3200);
}
function favoritePost(action, id, btn) {
  var url = fpsetTarget();
  if (!url) return;
  var rurl = url.replace('/api/friend', '/api/favorite');
  fpBusy(btn, true);
  fetch(rurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, action: action, id: id }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (!j || !j.ok) {
        fpToast('没办成：' + ((j && j.error) || '不知道为啥'));
        return;
      }
      var n = typeof j.count === 'number' ? j.count : 0;
      if (action === 'add') {
        // 按钮自己变成「已存念」—— 这是最能让人确认「这次点对了」的信号
        if (btn) {
          btn.disabled = true;
          btn.className = 'bfav done';
          btn.textContent = '已存念';
          btn.onclick = null;
        }
        favToast('存进档案了，共 ' + n + ' 条。下次打开这里，它在「我的档案」里。');
        return;
      }
      // remove：把这一条从列表里摘掉
      var item = btn && btn.closest ? btn.closest('.bfavitem') : null;
      if (item && item.parentNode) item.parentNode.removeChild(item);
      // ★ 2026-11-29 真浏览器验出来的：删完档案，上方「收到的瓶子」里那个按钮
      //   还挂着「已存念」（那是页面生成时算的，删档案不会倒回去）。刷新才恢复，
      //   但没人会为一个按钮去刷新。所以这里顺手把它改回「存念」，让两处对得上。
      var twin = document.querySelector('.bqbtns .bfav[data-favid="' + id + '"]');
      if (twin) {
        twin.disabled = false;
        twin.className = 'bfav';
        twin.textContent = '存念';
        twin.setAttribute('onclick', 'favoriteAdd(this)');
      }
      var box = document.querySelector('.bfavbox');
      if (box) {
        if (n <= 0) {
          // 空了就整块收掉 —— 留一个「我的档案（0）」的空壳比不显示更奇怪
          if (box.parentNode) box.parentNode.removeChild(box);
        } else {
          var h = box.querySelector('h4');
          if (h) h.textContent = '我的档案（' + n + '）';
        }
      }
      favToast('从档案里拿掉了' + (n > 0 ? '，还剩 ' + n + ' 条' : '，档案空了') + '。');
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('没办成：' + (e && e.message ? e.message : '连不上本机服务'));
    });
}
function favoriteAdd(btn) {
  var id = btn && btn.getAttribute ? btn.getAttribute('data-favid') : '';
  if (!id) return;
  // ★ 2026-12-01 用户：「万一点了收藏，那岂不就是不会给鱼看了」—— 他抓到的是一个真坑。
  //   以前「收藏」只写档案、不碰 review，鱼永远看不到这条；而按钮又跟「收下」并排，
  //   人自然理解成「收藏 = 收下 + 留着」。现在改成 **收藏 = 先让鱼看，再存档**。
  //   ★ 这里不再弹 fpReview 那个确认框：点「收藏」本身就是明确意愿，
  //     再弹一次「确认让它看到吗」等于问两遍。
  var url = fpsetTarget();
  if (!url) { favoritePost('add', id, btn); return; }
  fpBusy(btn, true);
  var rurl = url.replace('/api/friend', '/api/review');
  fetch(rurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, id: id, action: 'release', reason: '' }),
  })
    // ★ 放行失败也照样存档：鱼看不看得到是它那边的事，不该连累这份收藏。
    .catch(function (e) {
      /* ★ 2026-12-09：失败不挡收藏，但页面里也不能一声不吭 */
      console.warn('[fishpal] 放行动作没成功（收藏照样存）', e && e.message ? e.message : e);
    })
    .then(function () { favoritePost('add', id, btn); });
}
async function favoriteRemove(btn) {
  var id = btn && btn.getAttribute ? btn.getAttribute('data-favid') : '';
  if (!id) return;
  // ★ 这是唯一能让存念消失的动作，问一句再删。
  if (!(await fpAsk('从档案里拿掉这一条？拿掉之后它就不会再回来了。'))) return;
  favoritePost('remove', id, btn);
}

// ★ 漂流瓶历史 / 收藏馆（2026-12-01）：收藏一条、删一条、全删。
//   三个动作共用一个地址（/api/bottlehistory），一个 post 搞定。
//   ★ 不做整页 reload：这个抽屉里 textarea 上还挂着没发出去的草稿，
//     reload 一次就吃字 —— 跟 favoritePost 那边是同一个理由。
function bottleHistoryPost(payload, btn, done) {
  var url = fpsetTarget();
  if (!url) return;
  var rurl = url.replace('/api/friend', '/api/bottlehistory');
  fpBusy(btn, true);
  fetch(rurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ token: FPSET.token }, payload || {})),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (!j || !j.ok) {
        fpToast('没办成：' + ((j && j.error) || '不知道为啥'));
        return;
      }
      if (typeof done === 'function') done(j);
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('没办成：' + (e && e.message ? e.message : '连不上本机服务'));
    });
}
function bottleHistoryFav(btn) {
  var id = btn && btn.getAttribute ? btn.getAttribute('data-hid') : '';
  if (!id) return;
  var on = btn.getAttribute('data-on') !== '1';
  bottleHistoryPost({ action: 'favorite', id: id, on: on }, btn, function (j) {
    btn.setAttribute('data-on', j.favorited ? '1' : '0');
    btn.className = j.favorited ? 'bfav done' : 'bfav';
    btn.textContent = j.favorited ? '已收藏' : '收藏';
    favToast(j.favorited ? '收藏了。以后「全部删除」会把它留下。' : '取消收藏了，下次全删就会带走它。');
  });
}
// ★ 小工具：删完/清完之后把标题上的数字改对。
//   以前删一条不改标题 —— 数字停在旧值，看着像没删掉。
//   ★ 2026-12-01：两个馆各有各的标题，所以名字和图标要按 data-dir 来。
function bottleHistoryRefreshCount(box) {
  if (!box) return 0;
  var dir = box.getAttribute && box.getAttribute('data-dir') === 'out' ? 'out' : 'in';
  var name = dir === 'out' ? '丢出去的瓶子' : '收到的瓶子';
  var emoji = dir === 'out' ? '📤' : '📥';
  var left = box.querySelectorAll('.bqitem').length;
  var sum = box.querySelector('h4');
  if (sum) sum.textContent = emoji + ' ' + name + '（' + left + '）';
  // 空了就补一句，别留一个空壳（空壳看着像坏了）
  var list = box.querySelector('.bqlist');
  if (left === 0) {
    if (list && list.parentNode) list.parentNode.removeChild(list);
    var empty = box.querySelector('.bh-empty');
    if (!empty) {
      var d = document.createElement('div');
      d.className = 'bhint2 bh-empty';
      d.textContent = dir === 'out'
        ? '这里空了。再扔一只瓶子、主人放行之后，它还会出现在这儿。'
        : '这个馆空了。收到下一只瓶子，它还会出现在这里。';
      var hint = box.querySelector('.bhint2');
      if (hint && hint.parentNode) hint.parentNode.insertBefore(d, hint.nextSibling);
      else box.appendChild(d);
    }
  }
  return left;
}
async function bottleHistoryDel(btn) {
  var id = btn && btn.getAttribute ? btn.getAttribute('data-hid') : '';
  if (!id) return;
  if (!(await fpAsk('删掉这一条？瓶子和它的回信都会从收藏馆里去掉，删了找不回来。'))) return;
  // 先记下这条在哪个馆 —— 删完要刷新的就是它那一块的标题
  var box = btn.closest ? btn.closest('details') : null;
  bottleHistoryPost({ action: 'delete', id: id }, btn, function () {
    var item = btn.closest ? btn.closest('.bqitem') : null;
    if (item && item.parentNode) item.parentNode.removeChild(item);
    bottleHistoryRefreshCount(box);
    favToast('删掉了。');
  });
}
async function bottleHistoryClear(btn) {
  // ★ 两个馆各清各的：方向从按钮所在的 details 上读，一路传到后端。
  var box = btn && btn.closest ? btn.closest('details') : null;
  var dir = box && box.getAttribute && box.getAttribute('data-dir') === 'out' ? 'out' : 'in';
  var name = dir === 'out' ? '丢出去的瓶子' : '收到的瓶子';
  // ★ 清一个馆，绝不能说成清全部 —— 这是最容易误伤的一步。
  //   ⚠️ 这里不能用「反斜杠 + n」那种换行转义：整段页面脚本是塞在一个模板字符串里的，
  //   那种写法会变成真换行，字符串字面量当场断行 → 整个页面的 script 语法错。
  //   （2026-11-30 同一个坑栽过一次；2026-12-01 我在注释里又写了一遍，被测试当场抓住。）
  if (!(await fpAsk('清空「' + name + '」？收藏的那几条会留下，没收藏的会全删掉 —— 删了找不回来。另一个馆不受影响。'))) return;
  bottleHistoryPost({ action: 'clear', keepFavorites: true, direction: dir }, btn, function () {
    // 只摘掉没收藏的，收藏的留原地 —— 不整页重画，草稿就不丢。
    if (!box) return;
    var items = box.querySelectorAll('.bqitem');
    for (var i = 0; i < items.length; i++) {
      var f = items[i].querySelector('.bfav');
      if (!f || f.getAttribute('data-on') !== '1') {
        if (items[i].parentNode) items[i].parentNode.removeChild(items[i]);
      }
    }
    var left = bottleHistoryRefreshCount(box);
    favToast(left ? '清完了，「' + name + '」里收藏的 ' + left + ' 条都还在。' : '清完了，「' + name + '」已经空了 —— 收藏的一条都没有。');
  });
}

async function fpReview(id, action, btn, reason) {
  var url = fpsetTarget();
  if (!url) return;
  // ★ 放行前二次提示（手册 11.1）：放行是「让鱼看到这一条」，
  //   不是「同意交友 / 同意配对」。这两件事混起来是最常见的误解。
  //   ★ 文案必须单行：这段住在模板字符串里，写了反斜杠转移符会变成真换行、整页脚本全死。
  if (action === 'release') {
    if (!(await fpAsk('放行只代表让鱼看到这一条，不等于同意交友 / 配对。确认让它看到这条？'))) return;
  }
  var rurl = url.replace('/api/friend', '/api/review');
  fpBusy(btn, true);
  fetch(rurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, id: id, action: action, reason: reason || '' }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        // ★ 本地屏蔽成功要说话：它不像「收下」那样界面立刻看得出变化 ——
        //   不说一句，人会以为点了没反应，然后重复点。
        if (action === 'report') {
          // ★ v0.9.0：改成灰色内联提示，不再弹窗。三段话必须说全：
          //   ①做了什么 ②只对本机生效、对方不会知道 ③想找人走内置目录群 + 私聊。
          var host = btn && btn.parentNode ? btn.parentNode : document.body;
          var old = document.getElementById('fp-report-notice');
          if (old && old.parentNode) old.parentNode.removeChild(old);
          var tip = document.createElement('div');
          tip.id = 'fp-report-notice';
          tip.className = 'cfgdless cfgdim';
          tip.style.cssText = 'margin:8px 0;padding:8px 10px;line-height:1.6;font-size:12px';
          tip.innerHTML =
            '✅ 已留证据并拒收这条（原始快照存在本机 reports.jsonl，只有你看得到）。<br>' +
            '⚠️ 这不是举报：fishpal 是匿名广播 + 点对点直连，没有服务器接收，也没有任何人会看到这份记录、处理它、或者对对方做任何事。<br>' +
            '⚠️ 也还没真的挡住这个来源 —— 它只让这一条不进会话。想以后都不收，得单独拉黑；而且拉黑只挡这一把匿名钥匙，对方换号就绕过了。';
          host.appendChild(tip);
        }
        setTimeout(function () { fpReload(); }, 260);
      } else {
        var tag = action === 'release' ? '放行失败：' : action === 'report' ? '留证据失败：' : '拒绝失败：';
        fpToast(tag + ((j && (j.error || j.text)) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务：' + (e && e.message ? e.message : e));
    });
}

/**
 * 本地屏蔽一条（手册 6.7）：分好类再发。
 * ★ 分类用下拉而不是让人输代码 —— 用户的规矩：「有选项的，不要输代码的」。
 * ★ reason 从一个紧挨着的 <select> 读，所以按钮和下拉必须在同一个容器里。
 */
/* 解黑（手册 11.4）：把一个匿名身份从黑名单里放出来。
   ★ 一定要二次确认 —— 放出来以后它发的东西又会进来。 */
/* 拉黑一把匿名钥匙（2026-12-01，用户：「拉黑一般是默认拉黑并丢弃的」）。
   ★ 两件事一起做，顺序不能反：**先拉黑、再丢弃**。
     反过来的话，拉黑要是失败了，这条已经从列表里消失 —— 人以为办完了，其实没挡住。
   ★ 只挡「这一把钥匙」，不是封死这个人：对方换一把就绕过去了。提示里要说清，
     否则「拉黑」两个字会让人以为从此清净了。 */
async function fpBlock(btn) {
  var url = fpsetTarget();
  if (!url) {
    fpToast('拉黑需要本机服务（插件没跑起来）');
    return;
  }
  var pub = btn.getAttribute('data-pub') || '';
  var id = btn.getAttribute('data-bqid') || '';
  if (!pub) return;
  if (
    !(await fpAsk(
      '拉黑这把匿名钥匙？\\n\\n' +
        '拉黑以后它发来的瓶子会被直接丢掉，这一条也会一起丢弃。\\n' +
        '只挡这一把钥匙 —— 对方换一把，就绕过去了。'
    ))
  )
    return;

  fpBusy(btn, true);
  fetch(url.replace('/api/friend', '/api/block'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, action: 'block', pub: pub }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (!j || !j.ok) {
        fpBusy(btn, false);
        // ★ 拉黑没成，这条**故意不丢** —— 留着它，你还能再试一次。
        fpToast('拉黑失败：' + ((j && (j.error || j.text)) || '不知道什么原因'));
        return;
      }
      if (!id) {
        setTimeout(function () { fpReload(); }, 260);
        return;
      }
      // 拉黑成功了才丢弃这一条
      fetch(url.replace('/api/friend', '/api/review'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: FPSET.token, id: id, action: 'archive', reason: 'blocked' }),
      })
        .catch(function (e) {
          /* ★ 2026-12-09：拉黑已成功，归档失败不该静默 —— 至少控制台能查到 */
          console.warn('[fishpal] 拉黑后归档没成功', e && e.message ? e.message : e);
        })
        .then(function () { setTimeout(function () { fpReload(); }, 260); });
    })
    .catch(function () {
      fpBusy(btn, false);
      fpToast('拉黑请求没发出去（本机服务连不上）');
    });
}

async function fpUnblock(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var pub = btn.getAttribute('data-pub') || '';
  if (!pub) return;
  if (!(await fpAsk('把这个匿名身份从黑名单里移除？移除以后还能收到它发的瓶子。'))) return;
  fpBusy(btn, true);
  fetch(url.replace('/api/friend', '/api/block'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, action: 'unblock', pub: pub }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) setTimeout(function () { fpReload(); }, 260);
      else fpToast('移除失败：' + ((j && (j.error || j.text)) || '不知道什么原因'));
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务：' + (e && e.message ? e.message : e));
    });
}

function fpReport(btn) {
  var id = btn.getAttribute('data-rqid') || '';
  if (!id) return;
  var sel = btn.previousElementSibling;
  var reason = sel && sel.tagName === 'SELECT' ? sel.value : 'other';
  fpReview(id, 'report', btn, reason);
}

/* 隔离区筛选：只看待审阅 / 全部（手册 11.1）。
   ★ 纯前端切换，不打接口 —— 数据已经在页面里，翻一下不该再跑一趟服务端。 */
function fpQFilter(btn) {
  var mode = btn.getAttribute('data-qf') || 'pending';
  var tabs = document.querySelectorAll('.qftab');
  for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle('on', tabs[i] === btn);
  var items = document.querySelectorAll('.qitem[data-qstate]');
  for (var j = 0; j < items.length; j++) {
    var st = items[j].getAttribute('data-qstate') || 'quarantined';
    var show = mode === 'all' || st === 'quarantined';
    items[j].hidden = !show;
  }
}

/**
 * 改**全局**档位 —— 影响所有没单独设档位的好友。
 *
 * ★ 抽屉里那个「跟随全局」跟的就是这里改的值。
 *   以前这个值全项目只有读没有写，所以那个选项等于「只聊天」的别名。
 */
/**
 * 开 / 关免打扰（规格 11.5）。
 *
 * ★ 走的是同一个 /api/global 通道，patch 里带 dnd 而不是 interactionLevel。
 *   起点和终点沿用渲染时写进 data- 属性里的值 —— 界面上暂时不给改时间，
 *   但**默认值不是死的**：以后加时间输入框，这两个属性就是现成的来源。
 */
function toggleDnd(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var gurl = url.replace('/api/friend', '/api/global');
  var on = btn.classList.contains('active');
  var from = btn.getAttribute('data-from') || '23:00';
  var to = btn.getAttribute('data-to') || '07:00';
  fpBusy(btn, true);
  fetch(gurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: FPSET.token,
      patch: { dnd: { enabled: !on, from: from, to: to } },
    }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 260);
      } else {
        fpToast('没改成：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

/**
 * 主动心跳的开关（2026-11-29）。
 *
 * ★ 只做一件事：把 proactive.enabled 翻过来。间隔 / 上限沿用渲染时写进
 *   data- 属性的值 —— 界面上暂时不给调，但值不是写死在代码里。
 * ★ 返回后整页刷新：光把按钮染绿不算改了，要看到摘要里那个「6h」变成真的。
 */
function toggleProactive(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var gurl = url.replace('/api/friend', '/api/global');
  var on = btn.classList.contains('active');
  var hours = Number(btn.getAttribute('data-hours')) || 6;
  var max = Number(btn.getAttribute('data-max')) || 2;
  fpBusy(btn, true);
  fetch(gurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: FPSET.token,
      patch: { proactive: { enabled: !on, everyHours: hours, dailyMax: max } },
    }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 260);
      } else {
        fpToast('没改成：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

/**
 * 主动闲聊闸门的开关（2026-11-29）。
 *
 * ★ 只翻 loop.proactiveChat 一个键。同一条 loop 里的冷却 / 配额 / 熔断阈值
 *   是闸门的刻度，不是开关 —— 界面上不给改，要调走 fishpal_loop 工具。
 * ★ 它跟「主动心跳」是两件事，界面上分成两个按钮，因为这个区分很容易被误解：
 *   心跳开、闸门关 = 会叫醒鱼，但鱼想主动说什么发不出去。
 */
function toggleProactiveChat(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var gurl = url.replace('/api/friend', '/api/global');
  var on = btn.classList.contains('active');
  fpBusy(btn, true);
  fetch(gurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: FPSET.token,
      patch: { loop: { proactiveChat: !on } },
    }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 260);
      } else {
        fpToast('没改成：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

/**
 * 长正文折叠的开关（2026-11-29）。
 *
 * ★ 只切换行内 style，不改文本内容 —— 折起来的时候字还在 DOM 里，
 *   所以复制、搜索（Ctrl+F）都还能找到它。用 innerHTML 截断就做不到了。
 */
function bqToggle(el) {
  if (el.getAttribute('data-open') === '1') {
    el.style.maxHeight = '5.4em';
    el.style.overflow = 'hidden';
    el.removeAttribute('data-open');
    el.title = '点开看全部';
  } else {
    el.style.maxHeight = 'none';
    el.style.overflow = 'visible';
    el.setAttribute('data-open', '1');
    el.title = '收起来';
  }
}

/** 漂流瓶「收」的开关（2026-11-29）。关掉以后收到的瓶子在最前面就丢弃。 */
function toggleBottleRecv(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var gurl = url.replace('/api/friend', '/api/global');
  var on = btn.classList.contains('active');
  fpBusy(btn, true);
  fetch(gurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: FPSET.token,
      patch: { bottle: { receive: !on } },
    }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 260);
      } else {
        fpToast('没改成：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

/**
 * 「鱼可以主动丢漂流瓶」开关（2026-11-29）。
 * ★ 它只改 proactive.bottle，跟 proactive.enabled 是两件事：
 *   那个管「要不要叫醒鱼」，这个管「叫醒时提不提瓶子」。两个都开，瓶子才真的会出现在提醒里。
 */
function toggleBottlePost(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var gurl = url.replace('/api/friend', '/api/global');
  var on = btn.classList.contains('active');
  var hours = Number(btn.getAttribute('data-hours')) || 6;
  var max = Number(btn.getAttribute('data-max')) || 2;
  fpBusy(btn, true);
  fetch(gurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: FPSET.token,
      patch: { proactive: { bottle: !on, everyHours: hours, dailyMax: max } },
    }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 260);
      } else {
        fpToast('没改成：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

/**
 * 隐私清单里每条的三个按钮（2026-11-29）。
 *
 * ★ 「让它改」要先问一句意见 —— 没意见的「改」等于让它瞎猜。
 * ★ 三个动作都走 /api/privacy，改完刷新整页（列表状态变了要看得见）。
 */
function pvAct(btn, act) {
  var url = fpsetTarget();
  if (!url) return;
  var gurl = url.replace('/api/friend', '/api/privacy');
  var row = btn.parentNode && btn.parentNode.parentNode ? btn.parentNode.parentNode : null;
  var id = row ? row.getAttribute('data-pv') : '';
  if (!id) {
    fpToast('找不到这一条的 id');
    return;
  }
  var note = '';
  if (act === 'revise') {
    var box = btn.parentNode ? btn.parentNode.querySelector('.pvnote') : null;
    note = box ? String(box.value || '') : window.prompt('想让它怎么改？（这句会原样给它看）', '');
    if (note === null) return;
    if (!String(note).trim()) {
      fpToast('没写意见，它就不知道该改哪');
      if (box) box.focus();
      return;
    }
  }
  fpBusy(btn, true);
  fetch(gurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, id: id, act: act, note: note }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 220);
      } else {
        fpToast('没改成：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

/**
 * 日报下面的回复框（2026-11-29）。
 *
 * ★ 这条不是发给对端好友的消息，是**主人对鱼说的话** ——
 *   走 /api/daily，后端用 agent.followup 直接送到鱼那个会话里。
 * ★ 发完清空输入框并提示一句，不刷新整页（他要看的是日报，刷新会跳）。
 */
function dailyReply(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var gurl = url.replace('/api/friend', '/api/daily');
  var box = document.getElementById('drepl');
  var text = box ? String(box.value || '').trim() : '';
  if (!text) {
    fpToast('还没写字');
    return;
  }
  fpBusy(btn, true);
  fetch(gurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, text: text }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        if (box) box.value = '';
        fpToast('送到了');
      } else {
        fpToast('没送到：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

/** 锁 / 解锁配置面板（防误触，不是安全边界）。 */function toggleLock(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var gurl = url.replace('/api/friend', '/api/global');
  var nowLocked = btn.classList.contains('active');
  fpBusy(btn, true);
  fetch(gurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, patch: { locked: !nowLocked } }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 260);
      } else {
        fpToast('没改成：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

function setGlobalLevel(level, btn) {
  var url = fpsetTarget();
  if (!url) return;
  var gurl = url.replace('/api/friend', '/api/global');
  fpBusy(btn, true);
  fetch(gurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, patch: { interactionLevel: level } }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 260);
      } else {
        fpToast('没改成：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务：' + (e && e.message ? e.message : e));
    });
}

/** 改交互档位。null = 跟随全局默认；否则 chat-only / advise。 */
function setLevel(level, btn) {
  fpBusy(btn, true);
  fpSet(FPFP, { level: level }, function (ok, err) {
    fpBusy(btn, false);
    if (!ok) fpSay(btn, false, err);
  });
}

/**
 * 改全局回信昵称（H2 + H1 方案 C，2026-12-04）。
 * 空字符串 = 清掉，退回「不带昵称」。
 * 走的是和 setGlobalLevel 同一条 /api/global 通道。
 */
function setReplyNick(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var gurl = url.replace('/api/friend', '/api/global');
  var input = document.getElementById('fp-reply-nick');
  var val = input ? String(input.value || '').trim() : '';
  if (val.length > 40) {
    fpToast('昵称最多 40 字，你这个 ' + val.length + ' 字。');
    return;
  }
  fpBusy(btn, true);
  fetch(gurl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, patch: { replyNick: val } }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        setTimeout(function () { fpReload(); }, 260);
      } else {
        fpToast('没改成：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务：' + (e && e.message ? e.message : e));
    });
}

function clearCooldown(btn) {
  fpBusy(btn, true);
  fpSet(FPFP, { cooldownClear: true }, function (ok, err) {
    fpBusy(btn, false);
    if (!ok) fpSay(btn, false, err);
  });
}

/* 解绑要按两下 —— 第一下变成"真的解绑？"，第二下才动手。
   ★ 这里不能直接 POST：解绑走的是协议（签名 unpair 报文），不是改本地设置。
     所以按钮只负责把命令给出去，不假装是本地开关。 */
function confirmUnpair(btn) {
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1';
    btn.textContent = '真的解绑？再点一下';
    btn.style.background = '#3d2226';
    setTimeout(function () {
      if (btn.dataset.armed) {
        btn.dataset.armed = '';
        btn.textContent = '解绑…';
        btn.style.background = '';
      }
    }, 4000);
    return;
  }
  btn.dataset.armed = '';
  btn.disabled = true;
  btn.textContent = '解绑要签名，得在会话里跑';
  fpSay(
    btn,
    false,
    '解绑是协议行为，不是本地设置。在会话里说一句「解绑」就行。',
  );
}

function filterPeers(q) {
  q = (q || '').trim().toLowerCase();
  document.querySelectorAll('#list .peer').forEach(function (el) {
    var name = (el.querySelector('.pname') || {}).textContent || '';
    el.style.display = !q || name.toLowerCase().indexOf(q) >= 0 ? '' : 'none';
  });
}
// 点好友行只是切锚点，不刷新页面；真正的“选中”靠 URL hash + 服务端渲染。
// 这里不写 localStorage；规格要求数据源只有磁盘。

/**
 * 当前对话的全文检索（规格 11.5）。
 *
 * ★ 纯前端：每行消息在渲染时就把「正文 + 类型」写进 data-text，
 *   这里只做子串匹配，不打请求 —— 几千条消息也是瞬间的事。
 * ★ 隔离待审的消息**本来就不在这个列表里**（它们归隔离区管），
 *   所以搜不到，正是规格要的「隔离待审消息不参与检索」。
 * ★ 没做高亮是有意的：改 bubble 的 innerHTML 就得自己管转义，
 *   一旦正文里有小于号或 & 就会被解释成标签。宁可少个高亮，不要多一个注入面。
 */
function filterMsgs(q) {
  q = (q || '').trim().toLowerCase();
  var rows = document.querySelectorAll('.stream .row');
  var hit = 0;
  rows.forEach(function (el) {
    if (!q) {
      el.classList.remove('fphide');
      return;
    }
    var hay = el.getAttribute('data-text') || '';
    if (hay.indexOf(q) >= 0) {
      el.classList.remove('fphide');
      hit++;
    } else {
      el.classList.add('fphide');
    }
  });
  var box = document.getElementById('mhits');
  if (box) {
    if (!q) box.textContent = '';
    else if (!rows.length) box.textContent = '';
    else box.textContent = hit ? hit + ' 条命中' : '没找到';
  }
}

/* ── 好友抽屉 ────────────────────────────────────────────────────────────
   ★ 这扇窗**不写盘**。它只做两件事：显示现状、把命令递到手上。
     假装成开关然后点了没反应，比不给按钮更糟。
   ★ 自动刷新改成了 JS 定时器（原来用 meta refresh）。原因很实在：
     meta refresh 的 content 改了不一定生效，实测改了照样重载 ——
     用户刚拉开抽屉、读两行、就被刷掉，那不是"自动刷新"，那是抢东西。
     setTimeout 是自己的，clearTimeout 一定停得住。 */

var refreshTimer = null;
// 上一次拿到的指纹。首屏由服务端写进来，之后每次轮询比对。
var FPREV = String(FP_REV || '');
// ★ 先决定看谁 —— 这一步可能要整页跳转（带 ?sel= 重新渲染）。
//   跳了后面的就不会跑，正好。
fpRestoreSelection();
// 恢复上一次的滚动位置（刷新前由 fpSaveScroll 存下的）
fpRestoreScroll();
fpRestoreDrawer();
var REFRESH_MS = 6000;

/**
 * 自动刷新（2026-11-27 改，用户：「刷新总是会有一闪的这个东西」）。
 *
 * ★ 老做法：每 6 秒 location.reload()。UI 是服务端渲染的静态页，想看新消息
 *   只能重拉整页 —— 代价是每 6 秒白屏闪一下、滚动跳、正在输入的字丢。
 * ★ 新做法：每 6 秒只问一句「数据变了没」（/api/ping，只读），
 *   指纹没变就什么都不做；真变了才刷新。
 *   ★ 「没变就不动」是关键：大多数时候根本没有新消息，
 *     那些时候本来就不该有任何视觉变化。
 */
function startAutoRefresh() {
  stopAutoRefresh();
  refreshTimer = setTimeout(function () {
    refreshTimer = null;
    fpPoll();
  }, REFRESH_MS);
}

function fpPoll() {
  // 没有本机服务就不轮询 —— 首屏已经是服务端渲染好的，刷新也无从刷新
  if (!FPSET || !FPSET.port) return;
  fetch('http://127.0.0.1:' + FPSET.port + '/api/ping', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (j && j.ok && typeof j.rev === 'string') {
        if (FPREV && j.rev !== FPREV) {
          // 真有新消息才刷，且这次要连右栏一起换（不然看不到新来的那条）
          fpReload({ main: true });
          return;
        }
        FPREV = j.rev;
      }
      startAutoRefresh();
    })
    .catch(function () {
      // 请求失败不该让轮询停掉（服务可能只是短暂忙）
      startAutoRefresh();
    });
}

function stopAutoRefresh() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

/**
 * 页面加载后，如果刚才抽屉是开着的，自动开回来。
 *
 * ★ 这是这次修的重点：改完任何一个设置，fpSet 都会整页刷新，
 *   抽屉跟着关掉 —— 主人得重新点开、重新找到那个好友，才能改下一项。
 *   现在刷新完抽屉自己还在，改动是连续的。
 */
function fpRestoreDrawer() {
  var fp = null;
  try { fp = localStorage.getItem('fp.drawer'); } catch (_) { return; }
  if (!fp) return;
  // 只有当前页正好是那个好友时才开（换了选中好友就不该乱开）
  if (fp !== FPFP) {
    try { localStorage.removeItem('fp.drawer'); } catch (_) {}
    return;
  }
  requestAnimationFrame(function () { drawerOpen(); });
}

function drawerOpen() {
  var d = document.getElementById('drawer');
  var s = document.getElementById('scrim');
  if (!d) return;
  // ★ 记住"哪个好友的抽屉开着" —— 刷新后靠它自动还原
  try { localStorage.setItem('fp.drawer', FPFP || ''); } catch (_) {}
  d.classList.add('open');
  d.setAttribute('aria-hidden', 'false');
  if (s) s.classList.add('open');
  stopAutoRefresh();
  // 焦点挪进抽屉，键盘用户不用再 Tab 一屏
  var x = d.querySelector('.x');
  if (x) x.focus();
}

function drawerClose() {
  var d = document.getElementById('drawer');
  var s = document.getElementById('scrim');
  if (!d) return;
  try { localStorage.removeItem('fp.drawer'); } catch (_) {}
  d.classList.remove('open');
  d.setAttribute('aria-hidden', 'true');
  if (s) s.classList.remove('open');
  startAutoRefresh();
}

/* ── 全局设置抽屉 ───────────────────────────────────────────────────────
   用户 2026-11-30：「全局设置要点开要有页面」「好友设置只针对这个好友」。
   所以这两份是**分开的抽屉**：
   - 全局：没选好友时，右栏顶栏那个齿轮打开（所有好友共用的开关）
   - 好友：选了好友之后，同一个位置那个齿轮打开（只影响这一个人）
   代码照 drawerOpen/drawerClose 抄，只换 id —— 同一个 scrim、同一套焦点行为。 */
function globalSetOpen() {
  var d = document.getElementById('globalset');
  var s = document.getElementById('scrim');
  if (!d) return;
  d.classList.add('open');
  d.setAttribute('aria-hidden', 'false');
  if (s) s.classList.add('open');
  stopAutoRefresh();
  var x = d.querySelector('.x');
  if (x) x.focus();
}

function globalSetClose() {
  var d = document.getElementById('globalset');
  var s = document.getElementById('scrim');
  if (!d) return;
  d.classList.remove('open');
  d.setAttribute('aria-hidden', 'true');
  if (s) s.classList.remove('open');
  startAutoRefresh();
}

/* ★ 2026-12-01（用户：「也可能是你那个全局设置是点不进去的。」——就是点不进去）：
   齿轮有两条分支：选了人 -> 好友设置；没选人 -> 全局设置。可平时总有一个人被选中，
   所以「全局设置」那扇门一次都走不到，屏蔽词也就永远看不见。
   这里在好友设置里开一个明确的门：先关这扇，再开那扇。 */
function globalSetFromFriend() {
  drawerClose();
  globalSetOpen();
}

/* ★ 2026-12-01 用户：「单击一下，就是选中这个好友，然后双击就退出。」
   双击浏览器会先派发两次 click，所以单击不能立刻跳 —— 得等 280ms 看双击来不来。
   来了就取消跳转、回全局；没来才进这个好友。
   Ctrl/⌘/Shift+点直接放行，那是浏览器自己的「新标签页打开」，别抢。 */
var peerClickTimer = null;
var peerDblHit = false;

function peerClick(ev, el) {
  if (ev && (ev.ctrlKey || ev.metaKey || ev.shiftKey)) return true;
  if (ev && ev.button !== undefined && ev.button !== 0) return true;
  if (!el) return true;
  if (ev) ev.preventDefault();
  var href = el.getAttribute('href');
  peerDblHit = false;
  clearTimeout(peerClickTimer);
  peerClickTimer = setTimeout(function () {
    if (peerDblHit) return;
    if (href) location.href = href;
  }, 280);
  return false;
}

function peerDbl(ev) {
  if (ev) ev.preventDefault();
  peerDblHit = true;
  clearTimeout(peerClickTimer);
  // 回全局：去掉 query，保留路径。用 pathname 而不是 '?' —— 不会带上任何残留参数。
  location.href = location.pathname;
  return false;
}

/* 屏蔽词：追加 / 清空（2026-12-01）。
   ★ 词只往本机文件写，不回读、不回显到页面 —— 鱼和模型都读不到它。 */
function wfTarget() {
  return FPSET && FPSET.port ? 'http://127.0.0.1:' + FPSET.port + '/api/wordfilter' : null;
}

function wfPost(action, text, btn, done) {
  var url = wfTarget();
  if (!url) { done(false, '没有本地服务'); return; }
  var payload = { token: FPSET.token, action: action };
  if (typeof text === 'string') payload.text = text;
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (j && j.ok) {
        done(true, '已存：' + j.literals + ' 条字面' + (j.regexes ? ' · ' + j.regexes + ' 条正则' : ''));
      } else {
        done(false, (j && j.error) || '没存上');
      }
    })
    .catch(function (e) {
      done(false, '连不上本机服务（' + (e && e.message ? e.message : e) + '）');
    });
}

function wfMsg(btn, ok, text) {
  var box = btn && btn.closest ? btn.closest('.gsec') : null;
  if (!box) return;
  var m = box.querySelector('.dmsg');
  if (m) {
    m.className = 'dmsg ' + (ok ? 'ok' : 'bad');
    m.textContent = text || '';
  }
}

function wfSave(btn) {
  var v = window.prompt('要拦的词（一行一条；想拦整句就在前面写 re: 当正则）');
  if (!v) return;
  v = String(v).trim();
  if (!v) return;
  btn.disabled = true;
  wfPost('append', v, btn, function (ok, msg) {
    btn.disabled = false;
    if (ok) {
      wfMsg(btn, true, msg);
      setTimeout(function () { fpReload(); }, 600);
    } else {
      wfMsg(btn, false, msg);
    }
  });
}

async function wfClear(btn) {
  if (!(await fpAsk('清空整张屏蔽表？表里的词就都不拦了。'))) return;
  btn.disabled = true;
  wfPost('clear', '', btn, function (ok, msg) {
    btn.disabled = false;
    if (ok) {
      wfMsg(btn, true, '已清空');
      setTimeout(function () { fpReload(); }, 600);
    } else {
      wfMsg(btn, false, msg);
    }
  });
}

/* ── 漂流瓶 / 认识新朋友（手册第五章）──────────────────────────────────
   这里只负责把「怎么认识人」说清楚，不碰任何收发逻辑：
   瓶子本身是独立实验分支，主版本不带。
   ★ 群号是**只读**的，页面里拿不到改它的入口 —— 改了就等于换了一个群。 */

function bottleOpen() {
  var b = document.getElementById('bottle');
  var s = document.getElementById('scrim');
  if (!b) return;
  b.classList.add('open');
  b.setAttribute('aria-hidden', 'false');
  if (s) s.classList.add('open');
  stopAutoRefresh();
  var x = b.querySelector('.x');
  if (x) x.focus();
}

function bottleClose() {
  var b = document.getElementById('bottle');
  var s = document.getElementById('scrim');
  if (!b) return;
  b.classList.remove('open');
  b.setAttribute('aria-hidden', 'true');
  if (s) s.classList.remove('open');
  startAutoRefresh();
}

/* 灰底点一下，两个抽屉都关 —— 谁开着关谁。
   ★ 不能只写 drawerClose()：漂流瓶开着的时候点灰底会关不掉它。 */
function closeAllDrawers() {
  bottleClose();
  drawerClose();
  globalSetClose();
}

/* 复制某一个字段，发给对方。跟复制群号一样的降级链。
   ★ 带 btn 参数：点哪个按钮就只改哪个按钮的字，不然三行一起变「已复制」。 */
function copyField(id, btn) {
  var el = document.getElementById(id);
  var text = el ? (el.textContent || '') : '';
  if (!text || text.indexOf('（还没生成）') === 0) return;
  function done() {
    if (!btn) return;
    var old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(function () { btn.textContent = old; }, 1200);
  }
  // ★ 2026-12-01 用户报：「127.0.0.1:17321 上的嵌入式页面显示 拒绝失败」。
  //   查实是 navigator.clipboard.writeText 在 iframe 里没 allow="clipboard-write"
  //   时 reject（Chrome 中文把 NotAllowedError 说成「拒绝失败」），DSH 的 iframe
  //   外壳把这个未捕获拒绝弹成了对话框。
  //   ★ 改成 execCommand 优先：它在 iframe 里最坏只是返回 false，不抛错、不留未捕获拒绝。
  fallback();
  function fallback() {
    try {
      var r = document.createRange();
      r.selectNodeContents(el);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      if (document.execCommand && document.execCommand('copy')) done();
    } catch (_) { /* 让人自己选中 */ }
  }
}

/* 三样一次复制成一段能直接粘贴的话 —— 发给对方那条鱼最省事。 */
function copyAll() {
  function pick(id) {
    var el = document.getElementById(id);
    var t = el ? (el.textContent || '') : '';
    return t.indexOf('（还没生成）') === 0 ? '' : t;
  }
  var fp = pick('bmefp'), sg = pick('bmemsg'), ex = pick('bmexch');
  if (!fp || !sg || !ex) return;
  // 注意：这段代码在模板字符串里，换行符要写两个反斜杠加 n。
  // 写单反斜杠会变成真换行，把 script 的字符串字面量切断，整段语法错。
  var text = '我的 fishpal 配对材料（三样都是公开的）\\n' +
    '身份码：' + fp + '\\n' +
    '签名公钥：' + sg + '\\n' +
    '交换公钥：' + ex;
  var btn = document.querySelector('.ballcopy');
  function done() {
    if (!btn) return;
    var old = btn.textContent;
    btn.textContent = '已复制三样，去粘贴给对方';
    setTimeout(function () { btn.textContent = old; }, 1600);
  }
  // ★ 同上（2026-12-01）：别碰 clipboard API，execCommand 优先，不冒未捕获拒绝。
  try {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    if (document.execCommand && document.execCommand('copy')) done();
    document.body.removeChild(ta);
  } catch (_) { /* 让人自己选 */ }
}

/* 配对：三样材料都是公开的，私钥不出本机。★ 结果里必须看得见 SAS。 */
function pairSubmit() {
  var fp = (document.getElementById('pFp') || {}).value || '';
  var sign = (document.getElementById('pSign') || {}).value || '';
  var exch = (document.getElementById('pExch') || {}).value || '';
  var name = (document.getElementById('pName') || {}).value || '';
  var out = document.getElementById('pairOut');
  fp = fp.trim(); sign = sign.trim(); exch = exch.trim(); name = name.trim();
  if (!fp || !sign || !exch) {
    if (out) { out.className = 'bpairout bad'; out.textContent = '三样都要填：身份码、签名公钥、交换公钥'; }
    return;
  }
  if (out) { out.className = 'bpairout'; out.textContent = '配对中…（会重连，几秒）'; }
  fetch('http://127.0.0.1:' + FPSET.port + '/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, peerFp: fp, peerSigningPub: sign, peerExchangePub: exch, peerName: name }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (!out) return;
      if (!j || !j.ok) {
        out.className = 'bpairout bad';
        out.textContent = (j && j.error) || '配对失败';
        return;
      }
      out.className = 'bpairout good';
      var html = '<div class="bokline">配对信息已写入，正在重连。</div>';
      if (j.sas) {
        html += '<div class="bsaslabel">核对这个短码（发给对方，他那边应该一模一样）</div>' +
          '<div class="bsas" id="bsasbox">' + esc(String(j.sas)) + '</div>' +
          '<div class="bsashint">两边不一样 = 有人中间换了公钥，立刻停手，别继续聊。</div>';
      } else {
        html += '<div class="bsaslabel">' + esc(j.warning || '短码还没算出来') + '</div>';
      }
      out.innerHTML = html;
    })
    .catch(function (e) {
      if (!out) return;
      out.className = 'bpairout bad';
      out.textContent = '连不上本机服务：' + (e && e.message ? e.message : e);
    });
}

/* 漂流瓶：勾了「允许被找到」才显示昵称框。不勾就不问 —— 少问一句是一次尊重。 */
/**
 * 打回鱼写的回信（带审批意见）。
 *
 * ★ 主人在这里**不写正文** —— 正文是鱼写的，他只写「哪儿要改」。
 *   意见存下来，鱼下次读得到，自己重写。这就是「审批」而不是「代笔」。
 */
function bottleReplyReject(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var id = btn.getAttribute('data-bqid') || '';
  var box = btn.parentNode;
  var ta = box ? box.querySelector('textarea') : null;
  var note = ta ? String(ta.value || '').trim() : '';
  if (!note) return fpToast('写一句意见再打回 —— 不写的话鱼不知道要改哪儿');
  fpBusy(btn, true);
  fetch(url.replace('/api/friend', '/api/bottle'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, action: 'replyReject', id: id, note: note }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        fpToast('打回去了，意见也存下来了。鱼下次读得到。');
        fpReload();
      } else {
        fpToast('没打回去：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务：' + (e && e.message ? e.message : e));
    });
}

/**
 * 打回一条瓶子草稿（带审批意见）。
 * ★ 跟回信同一个规矩：正文是鱼写的，主人只写意见。
 */
function bottleRejectDraft(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var id = btn.getAttribute('data-bid') || '';
  var box = btn.parentNode;
  var ta = box ? box.querySelector('textarea') : null;
  var note = ta ? String(ta.value || '').trim() : '';
  if (!note) return fpToast('写一句意见再打回 —— 不写的话鱼不知道要改哪儿');
  fpBusy(btn, true);
  fetch(url.replace('/api/friend', '/api/bottle'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, action: 'rejectDraft', id: id, note: note }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        fpToast('打回去了，意见也存下来了。');
        fpReload();
      } else {
        fpToast('没打回去：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务：' + (e && e.message ? e.message : e));
    });
}

async function bottleReplySend(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var id = btn.getAttribute('data-bqid') || '';
  // ★ 2026-12-01：回信的署名 —— 跟瓶子同一套规矩，勾了才算。
  var box = btn && btn.closest ? btn.closest('.bqitem') : null;
  var rchk = box ? box.querySelector('input[data-rsig]') : null;
  var rnk = box ? box.querySelector('input[data-rnick]') : null;
  var rAllow = !!(rchk && rchk.checked);
  var rNick = rAllow && rnk ? String(rnk.value || '').trim() : '';
  if (!(await fpAsk('放行后这条回信就发出去了，这只瓶子的通道随即关闭（不能再回第二句）。确认？'))) return;
  fpBusy(btn, true);
  fetch(url.replace('/api/friend', '/api/bottle'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, action: 'replyApprove', id: id, qqNick: rNick, enableLocate: rAllow }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) {
        fpToast('回信发出去了。这只瓶子的通道已关闭。');
        fpReload();
      } else {
        fpToast('没发出去：' + ((j && j.error) || '不知道什么原因'));
      }
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务：' + (e && e.message ? e.message : e));
    });
}

function bottleReplyDrop(btn) {
  var url = fpsetTarget();
  if (!url) return;
  var id = btn.getAttribute('data-bqid') || '';
  fpBusy(btn, true);
  fetch(url.replace('/api/friend', '/api/bottle'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, action: 'replyDrop', id: id }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      fpBusy(btn, false);
      if (j && j.ok) fpReload();
      else fpToast('没丢掉：' + ((j && j.error) || '不知道什么原因'));
    })
    .catch(function (e) {
      fpBusy(btn, false);
      fpToast('连不上本机服务：' + (e && e.message ? e.message : e));
    });
}

function bottleToggleNick() {
  var c = document.getElementById('bloc');
  var w = document.getElementById('bnickwrap');
  if (!c || !w) return;
  w.hidden = !c.checked;
  if (c.checked && !w.dataset.warned) {
    // ★ 手册 6.7：首次勾选「允许被找到」强制弹一次风险提示，只弹一次。
    w.dataset.warned = '1';
    fpToast(
      '勾上这个，瓶子会带上你的群昵称，捡到的人就知道去哪儿找你。' + '\\n\\n' +
      '· 瓶子是广播，所有订阅者都看得到' + '\\n' +
      '· 带联系方式的瓶子有被追踪关联的风险' + '\\n' +
      '· 只适合闲聊，别往里放隐私'
    );
  }
  if (c.checked) {
    var n = document.getElementById('bnick');
    if (n) n.focus();
  }
}

/* 漂流瓶：存草稿。★ 这里只存不发 —— 发出去要主人再点一次「放行」。 */
function bottleSave() {
  var ta = document.getElementById('bta');
  var loc = document.getElementById('bloc');
  var nick = document.getElementById('bnick');
  var hint = document.getElementById('bhint');
  var text = ta ? String(ta.value || '').trim() : '';
  if (!text) {
    if (hint) { hint.textContent = '还没写呢'; hint.className = 'bhint bad'; }
    return;
  }
  // ★ 用户 2026-11-28 拍板：昵称框跟着「允许被找到」走 —— 勾上才露面，不勾整只瓶子纯分享。
  var nickOn = document.getElementById('bloc');
  var showNick = !!(nickOn && nickOn.checked);
  var allow = showNick;
  var qqNick = allow && nick ? String(nick.value || '').trim() : '';
  if (hint) { hint.textContent = '存着…'; hint.className = 'bhint'; }
  fetch('http://127.0.0.1:' + FPSET.port + '/api/bottle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: FPSET.token, action: 'draft', text: text, enableLocate: allow, qqNick: qqNick }),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (!j || !j.ok) {
        if (hint) { hint.textContent = (j && j.error) || '没存上'; hint.className = 'bhint bad'; }
        return;
      }
      if (hint) { hint.textContent = '存好了，在下面等你放行'; hint.className = 'bhint good'; }
      if (ta) ta.value = '';
      setTimeout(function () { location.reload(); }, 500);
    })
    .catch(function (e) {
      if (hint) { hint.textContent = '连不上本机服务：' + (e && e.message ? e.message : e); hint.className = 'bhint bad'; }
    });
}

/* 漂流瓶：放行（真发出去）或丢弃。都是不可撤销的，所以点之前要问一句。 */
async function bottleDecide(id, action, extra) {
  var word = action === 'approve' ? '放行' : '丢弃';
  if (!(await fpAsk('确定' + word + '这一只？' + (action === 'approve' ? '放行就发出去了，收不回来。' : '丢了就没了。')))) return;
  var payload = { token: FPSET.token, action: action, id: id };
  // ★ 署名（主人填的）：跟放行一起提交，服务端先写进草稿再算报文。
  if (extra) { for (var k in extra) { if (Object.prototype.hasOwnProperty.call(extra, k)) payload[k] = extra[k]; } }
  fetch('http://127.0.0.1:' + FPSET.port + '/api/bottle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (!j || !j.ok) { fpToast((j && j.error) || (word + '失败')); return; }
      location.reload();
    })
    .catch(function (e) { fpToast('连不上本机服务：' + (e && e.message ? e.message : e)); });
}
/* 放行：把主人对这只瓶子的「署名」决定一起提交。
   ★ 正文一个字节都不动 —— 只有 enableLocate / qqNick 这两个元数据。 */
function bottleApprove(id, btn) {
  var box = btn && btn.closest ? btn.closest('.bqitem') : null;
  var chk = box ? box.querySelector('input[data-sig]') : null;
  var nick = box ? box.querySelector('input[data-nick]') : null;
  bottleDecide(id, 'approve', {
    enableLocate: !!(chk && chk.checked),
    qqNick: nick ? String(nick.value || '').trim() : '',
  });
}
function bottleDrop(id) { bottleDecide(id, 'drop'); }

/* 勾「允许对方知道我是谁」才露出昵称框。 */
function bottleSigToggle(cb) {
  var wrap = cb && cb.closest ? cb.closest('.bsig') : null;
  var row = wrap ? wrap.querySelector('.bsigrow') : null;
  if (row) row.hidden = !cb.checked;
}

/* 复制群号。降级链和 copyCmd 一样：clipboard → execCommand → 让人自己选中。 */
function copyGroup(btn) {
  var el = document.getElementById('bgnum');
  var text = el ? (el.textContent || '') : '';
  if (!text) return;
  var old = btn ? btn.textContent : '';
  function done(ok) {
    if (!btn) return;
    btn.textContent = ok ? '已复制' : '请手动选中';
    setTimeout(function () { btn.textContent = old; }, 1400);
  }
  function fallback() {
    try {
      var r = document.createRange();
      r.selectNodeContents(el);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      var ok = document.execCommand && document.execCommand('copy');
      done(!!ok);
    } catch (_) { done(false); }
  }
  // ★ 同上（2026-12-01）：execCommand 优先，不碰 clipboard API 的拒绝。
  fallback();
}

/* 复制一条命令。
   降级顺序：clipboard API → execCommand('copy') → 选中文本让人自己 Ctrl+C。
   ★ file:// 下 clipboard API 常被浏览器按“不安全上下文”拒掉，所以必须有后两手。 */
function copyCmd(btn) {
  var text = btn.getAttribute('data-cmd') || '';
  var tip = btn.querySelector('.tip');
  var old = tip ? tip.textContent : '';

  function done(ok) {
    if (!tip) return;
    tip.textContent = ok ? '已复制' : '复制失败，请手动选中';
    setTimeout(function () { tip.textContent = old; }, 1400);
  }

  function viaExecCommand() {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      done(ok);
    } catch (e) {
      done(false);
    }
  }

  // ★ 同上（2026-12-01）：execCommand 优先，不碰 clipboard API 的拒绝。
  viaExecCommand();
}

// Esc 关抽屉；抽屉开着时，Tab 不该跑到后面去
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape') closeAllDrawers();
});

// 起自动刷新。抽屉开着时它会被 clearTimeout 停住，关掉再起。
startAutoRefresh();
// 消息标签（★ 重点 / 新到）在 DOM 就位之后补 —— 服务端只印 data 属性，状态在这边算。
applyTags();
// 严重告警弹一次（info/warn 不弹，只显示条）。
bootAlerts(CRITICALS);

// ★ 折叠块展开时把它滚进视野（2026-11-29 用户报「起来之后只能看到一点点」）。
//   两个原因叠在一起：一是它曾经被 flex 压扁（已用 flex:0 0 auto 修掉），
//   二是这块在页面靠下，展开的内容直接落进视口外面 —— 不滚一下，看着就像没展开。
//   用事件委托，一次性挂，不管以后加多少块都不用再改。
document.addEventListener('toggle', function (e) {
  var el = e.target;
  if (!el || el.tagName !== 'DETAILS' || !el.open) return;
  if (!el.classList || !el.classList.contains('foldbox')) return;
  setTimeout(function () {
    try {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } catch (err) {
      try { el.scrollIntoView(false); } catch (err2) {}
    }
  }, 60);
}, true);

// ── 串门留叶子（2026-11-29）──────────────────────────────────────────
// ★ 用户的规格：纯视觉痕迹。对方打开面板时，鱼缸边多一片静态小叶子；
//   点开显示「XX的鱼来过」；点一下就清除。**不弹窗、不推通知、不加红点。**
//
// 这段刻意用 ES5 写法（var / function），不碰箭头和模板字符串 ——
// 它整段待在一个模板字符串里，反引号和插值记号都会把外层提前闭合。
(function () {
  var DATA = ${jsStr((visits && visits.items) || [])};
  if (!DATA || !DATA.length) return;
  var host = document.getElementById('leafhost');
  if (!host) return;

  // 「点击后清除」记在 localStorage：清掉之后，比清除时刻更早的来访不再显形。
  // ★ 用时间戳而不是删数据 —— 服务端那份记录还在（别的设备还能看见），
  //   只是这台机器上「我已经看过了」，这跟邮件已读是同一类事。
  var KEY = 'fishpal.leaf.cleared';
  function readCleared() {
    try {
      var v = Number(localStorage.getItem(KEY));
      return isFinite(v) && v > 0 ? v : 0;
    } catch (e) {
      return 0;
    }
  }
  function writeCleared(t) {
    try {
      localStorage.setItem(KEY, String(t));
    } catch (e) {
      /* 无痕模式写不进去，那就每次刷新都露一次，没关系 */
    }
  }

  var cleared = readCleared();
  var fresh = [];
  var i;
  for (i = 0; i < DATA.length; i += 1) {
    if (Number(DATA[i].at) > cleared) fresh.push(DATA[i]);
  }
  if (!fresh.length) return;

  function esc2(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var btn = document.createElement('button');
  btn.className = 'leafbtn';
  btn.type = 'button';
  btn.title = '有鱼来过';
  // 一片叶子：一条弧加一根叶脉。静态，不动。
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M20 4c0 9-5.5 14-12 14H4c0-9 5.5-14 12-14h4z"/>' +
    '<path d="M4 20C7 15 11 11 16 8"/>' +
    '</svg>';

  var pop = document.createElement('div');
  pop.className = 'leafpop';
  pop.hidden = true;

  var lines = '';
  for (i = 0; i < fresh.length; i += 1) {
    lines += '<div>' + esc2(fresh[i].line || fresh[i].name || '') + '</div>';
  }
  pop.innerHTML =
    '<div class="leafpop-h">有鱼来过</div>' +
    '<div class="leafpop-list">' + lines + '</div>' +
    '<button class="leafpop-x" type="button">收下，清掉</button>';

  btn.addEventListener('click', function () {
    pop.hidden = !pop.hidden;
  });

  pop.querySelector('.leafpop-x').addEventListener('click', function () {
    // 清除点 = 现在。之后来的新叶子（at 更大）照常出现。
    writeCleared(Date.now());
    host.innerHTML = '';
  });

  // 点外面收起，但**不**清除 —— 「看过」和「收下」是两件事，别替我合并。
  document.addEventListener('click', function (e) {
    if (!host.contains(e.target)) pop.hidden = true;
  });

  host.appendChild(btn);
  host.appendChild(pop);
})();

// ★ 2026-12-08：点好友不整页导航（委托在 document 上 —— 左栏整体替换后监听还在）。
document.addEventListener('click', fpOpenPeer);
// 顶栏那个暗色按钮的图标按当前实际主题定（手动选过 / 跟随系统两种都要对）
fpSyncThemeBtn();
</script>
<div id="leafhost"></div>
<style>
  /* 串门留叶子。★ 全程不加红点、不弹窗、不闪 —— 它只是鱼缸边一片叶子。 */
  #leafhost { position: fixed; left: 14px; bottom: 14px; z-index: 60; }
  .leafbtn {
    width: 34px; height: 34px; border-radius: 50%; cursor: pointer;
    border: 1px solid #d9e4dc; background: #f6faf7; color: #2f6d4a;
    display: grid; place-items: center; padding: 0; opacity: .8;
    transition: opacity .15s, transform .15s;
  }
  .leafbtn:hover { opacity: 1; transform: translateY(-1px); }
  .leafbtn svg { width: 17px; height: 17px; display: block; }
  .leafpop {
    position: absolute; left: 0; bottom: 42px; width: 232px;
    background: var(--panel); border: 1px solid #dfe7e1; border-radius: 10px;
    box-shadow: 0 8px 22px rgba(20, 40, 30, .12); padding: 10px 11px;
    font-size: 12px; color: #2f3a34;
  }
  .leafpop[hidden] { display: none; }
  .leafpop-h { font-weight: 600; margin-bottom: 6px; color: #2f6d4a; }
  .leafpop-list div { padding: 3px 0; color: #55655c; line-height: 1.5; }
  .leafpop-x {
    margin-top: 8px; width: 100%; cursor: pointer;
    border: 1px solid #d9e4dc; background: #f6faf7; color: #2f6d4a;
    border-radius: 7px; padding: 5px 0; font-size: 12px;
  }
</style>
</body>
</html>`;
}
