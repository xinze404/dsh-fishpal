import { swallow } from './swallow.js';
/**
 * 本地设置服务：让信箱页面上的开关能真的改配置，而不是只能复制命令。
 *
 * ★ 为什么要有这个
 *   生成的 UI 是 `file://` 打开的静态页，它**写不了盘**。上一版只能把命令摆出来
 *   让人自己复制去跑 —— 但主人的原话是「好麻烦」。那就得让他点一下就好。
 *   静态页唯一能跟本机说话的路，是本地起一个服务。
 *
 * ★ 安全口径（这几条一个都不能松）
 *   1. 只绑 `127.0.0.1` —— 局域网、公网都连不上，不监听 0.0.0.0。
 *   2. token：启动时随机生成 32 字节，只写进那一个 HTML 文件。别的网页拿不到，
 *      猜也猜不中。**这不是"额外一层保险"，这就是唯一的门**。
 *   3. 要求 `Content-Type: application/json` —— 跨站表单只能发 urlencoded，
 *      发不出 JSON；想发 JSON 就得过 preflight，而我们对 preflight 只回自己这一条路径。
 *   4. 只暴露**一个**接口、只做**一件事**：改某个好友的可见设置。
 *      不提供"执行命令""读文件""发消息"—— 那才是把门开成大马路。
 *   5. token 比较用定长比较，别让比较耗时可被数出来。
 *   6. ★ 2026-11-27 补：预算也接了写入口（/api/budget）。
 *      原来预算是「工具能用、界面只有一行字」—— 用户问了一句「预算呢？」。
 *      但**这个入口只做有限几件事**：暂停/恢复/重置/换档位。没有"设任意数字"，
 *      也没有"关掉预算"—— 关掉预算等于把出站闸门拆了，那不属于界面该有的权力。
 */

import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { markPeerRead } from './friends.js';
// 屏蔽表（2026-12-01）：界面里填词 → 写这个文件 → 过滤器读它。
// ★ 只在这个文件里读写，词本身绝不进页面 HTML、不进任何给模型的上下文。
import { blocklistPath, loadBlocklist } from './charfilter.js';

/** 只允许改这些 —— 白名单在服务端，不信任页面传什么。 */
export const SERVER_PATCHABLE = new Set([
  'alias',
  'trustLevel',
  'level',
  'pinned',
  'muted',
  'hidden',
  'blocked',
  'cooldownClear',
  // ★ 2026-11-27 补：好友独立隐私清单。之前 UI 上有「清空清单」按钮、
  //   friends.js 也支持这个字段，但白名单漏了它 —— 那个按钮点了永远是
  //   "不许改这个字段：privacyList"。功能写了，门没开。
  'privacyList',
]);

/**
 * 全局设置的白名单（跟好友级分开）。
 *
 * ★ 为什么要有这一条：`interactionLevel` 以前**全项目只有读、没有写** ——
 *   `guard.js` 读它算有效档位，但没有任何工具或界面能改。
 *   于是「跟随全局」跟的那个"全局"永远是代码里写死的 chat-only，
 *   那个选项和「只聊天」效果一模一样。用户一问就露了。
 */
export const GLOBAL_PATCHABLE = new Set([
  'interactionLevel',
  // 免打扰（规格 11.5）：{enabled, from, to}
  'dnd',
  // 配置锁定（规格 11.5）：true / false。防误触，不是安全边界。
  'locked',
  // 主动心跳（2026-11-29）：{enabled, everyHours, dailyMax, quietFrom, quietTo, intervalMin}
  // ★ 用户的原话是「怎么让鱼主动去」—— 那个开关必须在界面上能点，
  //   藏在配置文件里等于没有。
  'proactive',
  // 漂流瓶（2026-11-29）：{receive}。收不收别人的瓶子 —— 界面上要能点。
  'bottle',
  // 主动闲聊闸门（2026-11-29）：{proactiveChat}。只管放不放行主动发的消息，
  // 同一条 loop 里的限流/冷却/熔断参数不在界面上暴露 —— 那些是刻度，不是开关。
  'loop',
  // ★ 2026-12-04（H2 + H1 方案 C）：回信昵称。
  //   这是「全局默认」那一半 —— 单封覆盖走 fishpal_send 的 nick 参数。
  //   加它之前这一项只能靠改 config.json 或调工具，页面上没有门。
  'replyNick',
]);

/**
 * 审阅门禁只收这两个动作 —— 界面能点的只有「同意阅读 / 拒绝阅读」。
 * list 是只读的，走 /ui 渲染，不需要写接口。
 */
export const REVIEW_ACTIONS = new Set(['release', 'archive', 'report']);

/**
 * 预算能做的只有这四件事（2026-11-27）。
 *
 * ★ 为什么不含「关掉预算」：关掉 = 把出站闸门拆了。预算存在的意义就是
 *   在你忘了的时候替你踩刹车，界面上有权暂停、有权重置，**没权拆刹车**。
 *   真要去掉它得用 fishpal_budget 工具，那是要过一道明示的手。
 */
export const BUDGET_ACTIONS = new Set(['pause', 'resume', 'reset', 'preset']);

/**
 * 额度档位 —— 做成几个固定档，是因为用户那句「有选项的，不要输代码的」。
 * 让人手输 2000000 既不直观也容易数错零，选档就够了。
 * 每个档仍然是**两个上限**：业务池 + 闲聊池（规格 10.4 双池）。
 */
export const BUDGET_PRESETS = {
  tiny: { label: '试水', tokenCap: 200_000, chatShareTokenCap: 50_000 },
  small: { label: '省着用', tokenCap: 500_000, chatShareTokenCap: 100_000 },
  normal: { label: '常用', tokenCap: 2_000_000, chatShareTokenCap: 400_000 },
  wide: { label: '放宽', tokenCap: 5_000_000, chatShareTokenCap: 1_000_000 },
  huge: { label: '很大', tokenCap: 20_000_000, chatShareTokenCap: 4_000_000 },
};

const MAX_BODY = 8 * 1024; // 配置补丁就几十字节，8KB 够到离谱了

// ★ 头像单独放行：512 KB 的位图 base64 之后约 683 KB，8 KB 装不下。
//   上限只对 /api/avatar 生效 —— 别的接口不该因为头像能传大图跟着放宽。
//   720 KB 是「够 512 KB 原图 + base64 膨胀 33% + 余量」。
const MAX_AVATAR_BODY = 720 * 1024;

function json(res, code, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    // file:// 的 Origin 是 "null"，所以 CORS 只能放开；真正的门是 token。
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    // 防 MIME 嗅探、禁缓存、禁引用
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    // ★ 2026-11-28（P0 第 5 条）：API 响应是纯 JSON，不需要加载任何东西。
    //   CSP 收到最紧：default-src 'none' 一刀切掉脚本/样式/图片/连接。
    //   即使哪天有人把 JSON 当 HTML 打开（改了 Content-Type），也什么都跑不起来。
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    // extra 用来挂 Retry-After 这类逐次不同的头（429 时要给）。
    ...(extra && typeof extra === 'object' ? extra : null),
  });
  res.end(body);
}

/** 定长比较：先各自 hash 再 timingSafeEqual，避免长度差泄露信息。 */
function tokenMatches(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * @param {object} opts
 * @param {(fp: string, patch: object) => object} opts.onFriendPatch 真正的写入动作
 * @param {(patch: object) => object} [opts.onGlobalPatch] 全局设置的写入动作（可选）
 * @param {() => string} [opts.getUiHtml] 返回信箱页面的 HTML（供侧边栏按钮打开）
 * @param {number} [opts.port] 0 = 让系统挑一个空闲端口
 * @returns {Promise<{port:number, token:string, close:()=>void}>}
 */
export function startSettingsServer({ onFriendPatch, onGlobalPatch, onReview, onBudget, onRecall, onResend, onRead, onConfig, onPing, onAvatar, onBottle, onPair, onUnblock, onBlock, onDailyReply, onPrivacy, onFavorite, onBottleHistory, getUiHtml, port = 0 } = {}) {
  if (typeof onFriendPatch !== 'function') {
    throw new Error('startSettingsServer 需要 onFriendPatch');
  }
  /**
   * ★ 全局写入是可选的 —— 没传就明确拒绝 /api/global，
   *   而不是假装写成功。一个人用不着全局档位时，这个入口就该是关的。
   */
  const writeGlobal = typeof onGlobalPatch === 'function' ? onGlobalPatch : null;
  /** ★ 审阅同理：没传就明确拒绝，不假装成功。 */
  const writeReview = typeof onReview === 'function' ? onReview : null;
  /** ★ 预算同理。不传回调 = 界面上的预算按钮点了会明确报错，而不是默默无效。 */
  const writeBudget = typeof onBudget === 'function' ? onBudget : null;
  /**
   * ★ 撤回同理。这个入口比其他三个特殊：它**会发出一条报文**（recall），
   *   不是只改本机文件。所以边界要卡死在：
   *   页面只能给一个 message_id，能不能撤、撤的是谁的、对面读没读，全由服务端判。
   *   页面不给收件人、不给正文，也就不可能借这个口子往任意方向发东西。
   */
  const writeRecall = typeof onRecall === 'function' ? onRecall : null;
  /**
   * ★ 2026-12-08（界面上的圆形重发按钮）：跟撤回同一类边界 ——
   *   页面只能给 message_id，「这还在不在待确认队列里」「发得出去吗」全在服务端判。
   *   不给收件人、不给正文：重发的永远是 outbox 里那条原始报文，不是页面新编的。
   */
  const writeResend = typeof onResend === 'function' ? onResend : null;
  /**
   * ★ 2026-12-08（外部评审 #11）：已读水位从 GET /ui 搬到这个写入口。
   *   页面打开时自己 POST 一次 {fp}；GET 不再有任何副作用。
   */
  const writeRead = typeof onRead === 'function' ? onRead : null;
  /**
   * 配置打包（导出 / 导入）。
   * ★ 导入这条要特别小心：页面送来的是一段 JSON 文本，服务端**不信任它的内容** ——
   *   先写到临时文件，再交给 config-pack 自己校验版本和结构。页面这边永远碰不到路径。
   */
  const writeConfig = typeof onConfig === 'function' ? onConfig : null;
  /** ★ 解黑同理：没传回调 → 界面上点「移除」会明确报错，不假装成功。 */
  const writeUnblock = typeof onUnblock === 'function' ? onUnblock : null;
  // ★ 2026-12-01（用户：「收藏并给鱼看，丢弃，拉黑」）：拉黑以前只有后端函数、没有入口，
  //   「拉黑」这个词在界面上一处都点不到。这里把它接上，跟解黑同一个接口。
  const writeBlock = typeof onBlock === 'function' ? onBlock : null;
  /**
   * 头像（2026-11-28，用户：「留一个让朋友自己选择的接口」）。
   *
   * ★ 边界卡死在三处，缺一不可：
   *   1. 只收 data:image/(png|jpeg|webp);base64 —— **不收 SVG**（能带 script 和 on* 属性，
   *      内嵌进页面就是实打实的 XSS）；
   *   2. 解完 base64 看**文件头**，不看扩展名（扩展名随便改）；
   *   3. 512 KB 上限，超了直接 413。
   * ★ 页面给的是字符串，服务端不信任它 —— 校验和落盘都在插件那边做（normalizeAvatar）。
   */
  const writeAvatar = typeof onAvatar === 'function' ? onAvatar : null;
  /**
   * 漂流瓶（手册 v2.0 第六章，B 方案：UI 表单起草 → 主人审阅 → 放行）。
   *
   * ★ 页面只能「存草稿 / 放行 / 丢弃」这三件事，**不能直接发** ——
   *   真正发出去的那一步在插件的闸门里，这里拿不到 transport。
   *   所以就算这个接口被人打穿，也发不出一个瓶子。
   */
  const writeBottle = typeof onBottle === 'function' ? onBottle : null;
  /**
   * 日报回复（2026-11-29）：主人看完日报，往下说给鱼听的那句话。
   *
   * ★ 它不走 MQTT、不出站闸门 —— 那句话是**主人对鱼说的**，
   *   后端用 agent.followup 直接注入鱼那个会话。拿不到会话就明确报错。
   */
  const writeDaily = typeof onDailyReply === 'function' ? onDailyReply : null;
  /**
   * 主动隐私清单（2026-11-29）：主人在界面上对鱼提的条目下判断。
   *
   * ★ 只有三个动作：accept / reject / revise（带意见）。**没有 add** ——
   *   加条目是鱼的事（或者用 fishpal_friend），这里只做「收不收」。
   *   ★ 为什么不让界面 add：主人想加的词本来就能通过好友级 privacyList 加，
   *     两条口子并存会让「这条到底谁写的」变得不可查。
   */
  const writePrivacy = typeof onPrivacy === 'function' ? onPrivacy : null;
  /**
   * 配对（用户：「配对 UI 就加到漂流瓶这个界面」）。
   *
   * ★ 页面只能填「对方的身份码 + 两个公钥」这三样公开材料 ——
   *   私钥永远不出本机，也永远不经这个接口。
   * ★ SAS 短码由插件算完回给页面，**必须让人看见并去核对**。
   *   不显示 SAS 的配对界面等于把防中间人那一步删了。
   */
  const writePair = typeof onPair === 'function' ? onPair : null;
  /**
   * 漂流档案（2026-11-29）：把一只收到的瓶子「存念」，或者从档案里拿掉。
   *
   * ★ 这是**主动**动作，跟「收到」是两回事：
   *   收到的会被 expire / 进隔离区 / 清掉；存进档案的**永不清理**，
   *   只有人自己点「不再存了」才消失。所以它独立成套（add / remove），
   *   不搭 review 那条路 —— 搭在一起就会被「已处理」的逻辑带走。
   */
  const writeFavorite = typeof onFavorite === 'function' ? onFavorite : null;
  /**
   * 漂流瓶历史 / 收藏馆（2026-12-01，用户：「这两个收藏馆可以住在一起。毕竟
   * 一个瓶子你收藏了，然后还可以点开你回的什么信。如果没回就没有呗。」）。
   *
   * ★ 它是**账本**，不是操作台：一条记录 = 一个瓶子 + 它配的那封回信。
   *   收信时不写它、回信失败也不写它 —— 所以这里不做「收下 / 丢弃 / 放行」，
   *   那三件事还留在 /api/bottle，别把两套状态机搅在一起。
   * ★ 三个动作：favorite（收藏 / 取消）、delete（删一条）、clear（全删，
   *   收藏的默认保留）。「保留收藏」是这条接口唯一的不对称，理由在
   *   bottle-history.clearHistory 的注释里：收藏的意思是「防误删」。
   */
  const writeBottleHistory = typeof onBottleHistory === 'function' ? onBottleHistory : null;
  /**
   * 轮询指纹（2026-11-27，用户：「刷新总是会有一闪的这个东西」）。
   *
   * ★ 老的做法是页面每 6 秒 location.reload() —— UI 是服务端渲染的静态页，
   *   想看新消息只能重拉整页。代价：每 6 秒白屏闪一下、滚动跳、输入框内容丢。
   * ★ 现在每 6 秒只问一句「数据变了没」，指纹变了才真刷新。
   *   指纹由插件算（它知道 mailbox / friends.json 在哪），服务端只转发。
   * ★ 不传回调 = 页面退化成「不自动刷新」，而不是每 6 秒乱刷 ——
   *   看不到新消息比闪屏好。
   */
  const pingRev = typeof onPing === 'function' ? onPing : null;

  const token = crypto.randomBytes(32).toString('hex');

  // ★ 2026-11-28（P0 第 2、4 条）：并发闸。
  //   不设上限的时候，一个页面卡住可以持续挂着请求，堆到几百个也不报错。
  //   16 是「同时开三个浏览器标签 + 页面 6 秒一轮询」的余量。
  /** 同时还在处理中的请求数。 */
  let inflight = 0;
  const MAX_INFLIGHT = 16;

  /**
   * Host 头是否指向本机。
   * ★ 只绑 127.0.0.1 挡不住 DNS rebinding：恶意页面能把自己的域名解析到
   *   127.0.0.1，请求确实打到了本机 —— 但 Host 是攻击者的域名。
   *   校验 Host 是这类攻击的最后一道。
   */
  function hostIsLocal(rawHost) {
    const h = String(rawHost || '').trim().toLowerCase();
    if (!h) return false;
    // 去掉端口；IPv6 写成 [::1]:17321 这种形式
    const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.replace(/:\d+$/, '');
    return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name === '::1';
  }

  const server = http.createServer((req, res) => {
    // ── P0-2：Host 校验（防 DNS rebinding）──
    if (!hostIsLocal(req.headers.host)) {
      return json(res, 421, { ok: false, error: 'Host 不是本机地址，拒绝' });
    }

    // ── P0-4：并发闸 ──
    inflight += 1;
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      inflight -= 1;
    };
    res.on('close', release);
    res.on('finish', release);
    if (inflight > MAX_INFLIGHT) {
      // ★ 429 而不是 503：这是「你太快了，等会儿再来」，不是「我坏了」。
      //   Retry-After 给 1 秒 —— 页面本来就是 6 秒一轮询，1 秒足够。
      return json(res, 429, { ok: false, error: '请求太密集，稍后再试' }, { 'Retry-After': '1' });
    }

    // ── 只读页面：GET /ui ──
    // 两个入口共用这一个页面：
    //   1. 侧边栏面板用 iframe 嵌它（DSH 的 3080 → 本服务的 17321，跨源）
    //   2. 浏览器直接打开（存成书签）
    // 安全口径：只绑 127.0.0.1、只读、**不发 CORS 头**（跨源 fetch 读不到内容）、
    // 禁缓存、禁 MIME 嗅探。
    // ★ 这里**故意不设 X-Frame-Options**：要嵌进侧边栏就得放行跨源 frame。
    //   防护不靠这道头 —— 没有 CORS，别的网站的 JS 读不到 iframe 里的 DOM；
    //   而页面本身只读，没有可被诱导触发的写操作。
    // 内容里本来就有 fp 和别名 —— 但那是本机数据，本机进程本来就读得到。
    // 2026-11-27 教训：getUiHtml 可能返回字符串，也可能返回 { html }（buildMailboxHtml
    // 就是后者）。直接 String() 会吐出 "[object Object]" —— 线上翻过一次。
    // ★ 2026-11-28：以前是 `req.url === '/ui'` 精确匹配，带 ?sel= 直接 404。
    //   左栏好友行改成 href="?sel=fp" 之后必须放行 query，否则点一下变 404。
    //   sel 只决定右栏显示谁的消息记录，不碰任何写操作。
    if (req.method === 'GET' && (req.url === '/ui' || req.url === '/ui/' || req.url.startsWith('/ui?'))) {
      if (typeof getUiHtml !== 'function') {
        return json(res, 404, { ok: false, error: '没有页面' });
      }
      let sel = '';
      const qIdx = req.url.indexOf('?');
      if (qIdx >= 0) {
        try {
          sel = new URLSearchParams(req.url.slice(qIdx + 1)).get('sel') || '';
        } catch {
          sel = '';
        }
      }
      // ★ 2026-12-08（外部评审 #11）：GET 不该有副作用。
      //   以前这里调 markPeerRead(sel) —— 任意网页一句
      //   <img src="http://127.0.0.1:17321/ui?sel=fp_…"> 就能把未读红点抹掉
      //   （Host 头就是 127.0.0.1，过得去）。现在 GET 只渲染；
      //   已读水位由页面自己 POST /api/read 来推 —— 写操作必须走写入口。
      let html;
      try {
        const got = getUiHtml(sel);
        html = typeof got === 'string' ? got : String(got?.html ?? '');
        if (!html) throw new Error('页面是空的');
      } catch (err) {
        return json(res, 500, { ok: false, error: String(err?.message || err) });
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        // ★ 2026-11-28（P0 第 5 条）：面板页加 CSP。
        //   和 API 那份不一样 —— 这页本身就有内嵌 <style> 和内嵌 <script>，
        //   所以必须放 'unsafe-inline'，否则 onclick 全死、页面全白。
        //   真正收紧的是「不许从外面加载任何东西」：
        //     default-src 'none' 断掉字体/媒体/iframe，
        //     img-src 只留 data:（头像走 data URI），
        //     connect-src 'self' 只许打自己的 /api。
        //   ★ 2026-12-08（外部评审 #12）：这页上早就有放行瓶子、删历史、拉黑、
        //     重发这些**写按钮**了，「页面只读」的理由不成立了 —— 任意站点 iframe
        //     它再做点击劫持，请求就是同源的，CSRF 那道门管不到。
        //     现在 frame-ancestors 只放本机回环（DSH 侧边栏就是 127.0.0.1:3080）。
        // ★ 2026-11-28（P0 第 5 条）：面板页加 CSP。
        //   和 API 那份不一样 —— 这页本身就有内嵌 <style> 和内嵌 <script>，
        //   所以必须放 'unsafe-inline'，否则 onclick 全死、页面全白。
        // ★ 2026-12-18（外部反馈）：DSH Desktop 的页面跑在自定义协议源
        //   `dsh-app://app` 上，iframe 嵌 /ui 时 Origin 就是它 —— 不放行的话
        //   Desktop 里点开鱼伴是白屏（DevTools: CSP blocks some resources —
        //   frame-ancestors）。这里补上 dsh-app 的两种写法。
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
          "img-src data:; connect-src 'self'; form-action 'none'; base-uri 'none'; " +
          "frame-ancestors 'self' http://127.0.0.1:* http://localhost:* dsh-app://app dsh-app:",
      });
      return res.end(html);
    }

    // 预检：只放行我们自己这一条路径 + 这一个方法
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'content-type',
        'Access-Control-Max-Age': '600',
      });
      return res.end();
    }

    // 六个写入口：好友级 /api/friend，全局级 /api/global，审阅 /api/review，
    // 预算 /api/budget，撤回 /api/recall，配置 /api/config，还有头像 /api/avatar
    const isFriend = req.url === '/api/friend';
    const isGlobal = req.url === '/api/global';
    const isReview = req.url === '/api/review';
    const isBudget = req.url === '/api/budget';
    const isRecall = req.url === '/api/recall';
    // ★ 重发（2026-12-08）：界面消息行「等回执」旁边的圆形箭头。
    const isResend = req.url === '/api/resend';
    // ★ 已读水位（2026-12-08）：写操作走 POST，GET /ui 不再有副作用。
    const isRead = req.url === '/api/read';
    const isConfig = req.url === '/api/config';
    const isPing = req.url === '/api/ping';
    const isAvatar = req.url === '/api/avatar';
    const isBottle = req.url === '/api/bottle';
    const isPair = req.url === '/api/pair';
    // ★ 黑名单管理（手册 11.4）：拉黑能点，解黑也得能点 ——
    //   只能拉不能解等于把误判变成永久。
    const isBlock = req.url === '/api/block';
    // 日报下面的回复框（2026-11-29）：主人看完日报说给鱼听的话
    const isDaily = req.url === '/api/daily';
    // 主动隐私清单（2026-11-29）：鱼提的条目，主人在这里批 / 否 / 打回
    const isPrivacy = req.url === '/api/privacy';
    // 漂流档案（2026-11-29）：存念 / 不再存。★ 独立于 /api/review ——
    //   「存进档案」不该被「已审阅」那条状态机带走。
    const isFavorite = req.url === '/api/favorite';
    // 漂流瓶历史 / 收藏馆（2026-12-01）：收藏一条、删一条、全删。
    const isBottleHistory = req.url === '/api/bottlehistory';
    // 屏蔽表（2026-12-01）：界面里填词 → 写文件 → 过滤器读它。
    // ★ 词只进文件，不进页面 HTML —— 模型就算 fetch /ui 也读不到它。
    const isWordfilter = req.url === '/api/wordfilter';
    if (req.method !== 'POST' || (!isFriend && !isGlobal && !isReview && !isBudget && !isRecall && !isResend && !isRead && !isConfig && !isPing && !isAvatar && !isBottle && !isPair && !isBlock && !isDaily && !isPrivacy && !isFavorite && !isBottleHistory && !isWordfilter)) {
      return json(res, 404, { ok: false, error: '没有这个接口' });
    }

    // 头像能传大图，别的接口还是 8 KB
    const bodyLimit = isAvatar ? MAX_AVATAR_BODY : MAX_BODY;

    // 跨站表单发不出 JSON —— 这一步挡掉一大类 CSRF
    const ctype = String(req.headers['content-type'] || '');
    if (!ctype.toLowerCase().startsWith('application/json')) {
      return json(res, 415, { ok: false, error: '只收 JSON' });
    }

    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (c) => {
      if (tooBig) return;
      size += c.length;
      if (size > bodyLimit) {
        // ★ 只标记、不断连接。在 data 事件里 destroy() 的话，客户端还在发正文，
        //   它会先看到一个 "socket closed" 而不是 413 —— 分不清是「太大了」还是「服务挂了」。
        //   标记之后继续把剩下的读完（丢掉不存），在 end 里给一个明确的 413。
        tooBig = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', async () => {
      // 超限：正文已经读完了，这时候才给一个明确的 413
      if (tooBig) {
        return json(res, 413, { ok: false, error: '正文太大了（上限 ' + bodyLimit + ' 字节）' });
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return json(res, 400, { ok: false, error: '正文不是 JSON' });
      }

      if (!body || typeof body !== 'object') {
        return json(res, 400, { ok: false, error: '正文不是对象' });
      }
      if (!tokenMatches(body.token, token)) {
        // 不告诉对面"token 不对"和"路径不对"的区别以外的任何信息
        return json(res, 403, { ok: false, error: '令牌不对' });
      }

      // ── 配对（漂流瓶界面里的那个表单）──────────────────────────────────
      // ★ 只收三样公开材料。私钥不出本机、不经这个接口。
      // ★ 返回里必须带 SAS —— 不显示 SAS 的配对界面等于删了防中间人那一步。
      if (isPair) {
        if (!writePair) {
          return json(res, 503, { ok: false, error: '配对没接上（插件没传回调）' });
        }
        try {
          const result = await writePair({
            peerFp: body.peerFp,
            peerSigningPub: body.peerSigningPub,
            peerExchangePub: body.peerExchangePub,
            peerName: body.peerName,
          });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 漂流瓶（草稿队列）─────────────────────────────────────────────
      // ★ 只做三件事：draft / approve / drop。**没有 send** ——
      //   放行只把报文算出来交给插件，发不发由插件那边的闸门决定。
      if (isBottle) {
        if (!writeBottle) {
          return json(res, 503, { ok: false, error: '漂流瓶没接上（插件没传回调）' });
        }
        try {
          // ★ await：approve 要真的把报文发出去（peer.send 是异步的），
          //   不等就会先返回「已放行」而发送还在跑 —— 那是个谎。
          const result = await writeBottle({
            action: String(body.action ?? 'draft'),
            id: body.id,
            text: body.text,
            // ★ 审批意见：主人打回时写的那句（正文归鱼，主人只写意见）
            note: body.note,
            enableLocate: body.enableLocate === true,
            qqNick: body.qqNick,
          });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 漂流档案（存念 / 不再存）────────────────────────────────────
      // ★ 只有两个动作。它跟 /api/bottle 是两条路，别合：
      //   一条管「这只瓶子收到之后怎么办」，一条管「我要把这一只永远留着」。
      if (isFavorite) {
        if (!writeFavorite) {
          return json(res, 503, { ok: false, error: '档案没接上（插件没传回调）' });
        }
        try {
          const result = await writeFavorite({
            action: String(body.action ?? 'add'),
            id: body.id,
            text: body.text,
            nick: body.nick,
            fromBottleId: body.fromBottleId,
          });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 漂流瓶历史 / 收藏馆（收藏一条、删一条、全删）──────────────────
      // ★ 三个动作，没有第四个。这里**不做**「收下 / 丢弃 / 放行」——
      //   那三件事是收件箱的操作台（/api/bottle），历史只记账本。
      // ★ clear 默认保留收藏：收藏的意思是「防误删」，一个「全删」把它带走
      //   就等于把收藏这件事白做了。要连收藏一起删只能一条一条点。
      if (isBottleHistory) {
        if (!writeBottleHistory) {
          return json(res, 503, { ok: false, error: '漂流瓶历史没接上（插件没传回调）' });
        }
        const action = typeof body.action === 'string' ? body.action : '';
        if (action !== 'favorite' && action !== 'delete' && action !== 'clear') {
          return json(res, 400, { ok: false, error: 'action 只认 favorite / delete / clear，收到 ' + action });
        }
        if (action !== 'clear' && !(typeof body.id === 'string' && body.id.trim())) {
          return json(res, 400, { ok: false, error: '要给 id' });
        }
        try {
          const result = await writeBottleHistory({
            action,
            id: typeof body.id === 'string' ? body.id.trim() : '',
            on: body.on === true,
            keepFavorites: body.keepFavorites !== false,
            // ★ 两个馆（收的 / 丢的）各清各的 —— 白名单校验，别把脏值往下传
            direction: body.direction === 'in' || body.direction === 'out' ? body.direction : '',
          });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 头像（换自己的图）──────────────────────────────────────────────
      // ★ 这里是唯一一个「写一个文件进去」的入口。所以判据全在最前面：
      //   不收 SVG、看文件头、512 KB 封顶。插件那边的 normalizeAvatar 再校一遍
      //   —— 两层都查，因为这一层只看得见字符串，看不见文件。
      if (isAvatar) {
        if (!writeAvatar) {
          return json(res, 503, { ok: false, error: '头像没接上（插件没传回调）' });
        }
        try {
          const result = writeAvatar({ data: body.data, reset: body.reset === true });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 预算（暂停 / 恢复 / 重置 / 换档）───────────────────────────────
      // ★ 只认这四个动作，不认「随便设个数字」也不认「关掉预算」。
      //   档位在服务端查表，页面传什么都只可能落到 BUDGET_PRESETS 里的一个。
      if (isBudget) {
        if (!writeBudget) {
          return json(res, 503, { ok: false, error: '预算没接上（插件没传回调）' });
        }
        const action = typeof body.action === 'string' ? body.action : '';
        if (!BUDGET_ACTIONS.has(action)) {
          return json(res, 400, { ok: false, error: 'action 只认 pause / resume / reset / preset，收到 ' + action });
        }
        let presetKey = '';
        if (action === 'preset') {
          presetKey = typeof body.preset === 'string' ? body.preset : '';
          if (!Object.prototype.hasOwnProperty.call(BUDGET_PRESETS, presetKey)) {
            return json(res, 400, { ok: false, error: '不认识的档位：' + presetKey });
          }
        }
        try {
          const result = writeBudget({ action, preset: presetKey || undefined });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 撤回（只撤自己发的、对面还没读的）────────────────────────────
      // ★ 页面能给的只有 message_id。「能不能撤」在 recall.js 里判，「对面读没读」
      //   在 mailbox 的 readAt 里判 —— 两个判断都不在这条通道上重写一遍。
      if (isRecall) {
        if (!writeRecall) {
          return json(res, 503, { ok: false, error: '撤回没接上（插件没传回调）' });
        }
        const id = typeof body.message_id === 'string' ? body.message_id.trim() : '';
        if (!id) {
          return json(res, 400, { ok: false, error: '要给 message_id' });
        }
        try {
          const result = writeRecall({ messageId: id });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 重发（2026-12-08：界面「等回执」那行的圆形箭头）──────────────
      // ★ 页面只给 message_id。这条还在不在待确认队列、原始报文是否还在，
      //   全在服务端查 —— 页面编不出正文，也选不了收件人。
      if (isResend) {
        if (!writeResend) {
          return json(res, 503, { ok: false, error: '重发没接上（插件没传回调）' });
        }
        const id = typeof body.message_id === 'string' ? body.message_id.trim() : '';
        if (!id) {
          return json(res, 400, { ok: false, error: '要给 message_id' });
        }
        try {
          // ★ await：真的发出去才回「发了」——
          //   不等就回「已重发」而报文还在路上，那又是个假绿。
          const result = await writeResend({ messageId: id });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 已读水位（2026-12-08：从 GET /ui 搬过来的写入口）──────────────
      // ★ 页面打开时对当前选中的好友 POST 一次。GET 不再有任何副作用。
      if (isRead) {
        if (!writeRead) {
          return json(res, 503, { ok: false, error: '已读没接上（插件没传回调）' });
        }
        const id = typeof body.fp === 'string' ? body.fp.trim() : '';
        if (!id || !id.startsWith('fp_')) {
          return json(res, 400, { ok: false, error: '要给 fp' });
        }
        try {
          const result = writeRead({ fp: id });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: true });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 配置打包（导出 / 导入）──────────────────────────────────────
      // ★ 页面只能给 action / content / mode 三样。导出写到哪儿由服务端定；
      //   导入的内容当**不可信文本**处理 —— 落临时文件，交给 config-pack 自己校验。
      if (isConfig) {
        if (!writeConfig) {
          return json(res, 503, { ok: false, error: '配置打包没接上（插件没传回调）' });
        }
        const action = typeof body.action === 'string' ? body.action : 'export';
        if (action !== 'export' && action !== 'import') {
          return json(res, 400, { ok: false, error: 'action 只认 export / import，收到 ' + action });
        }
        if (action === 'import') {
          const content = typeof body.content === 'string' ? body.content : '';
          if (!content.trim()) {
            return json(res, 400, { ok: false, error: '导入要带上包的内容' });
          }
          // 8MB 上限：一个配置包撑死几十 KB，超过这个数一定不对劲
          if (Buffer.byteLength(content, 'utf8') > 8 * 1024 * 1024) {
            return json(res, 413, { ok: false, error: '这个文件太大了，不像配置包' });
          }
          const mode = body.mode === 'replace' ? 'replace' : 'merge';
          try {
            const result = writeConfig({ action, content, mode });
            return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
          } catch (err) {
            return json(res, 400, { ok: false, error: String(err?.message || err) });
          }
        }
        try {
          const result = writeConfig({ action: 'export' });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 屏蔽表（2026-12-01）────────────────────────────────────────
      // ★ 词只进文件，不进页面 HTML、不进任何给模型的上下文。
      //   action='append'（默认）追加；action='clear' 清空。
      //   返回只报条数 —— 词本身永不回传。
      if (isWordfilter) {
        const action = typeof body.action === 'string' ? body.action : 'append';
        const file = blocklistPath();
        const HEADER =
          '# fishpal 屏蔽表（本机私有，不会进包、不会进页面、模型看不到）\n' +
          '# 一行一条；# 开头是注释；re: 开头当正则。\n' +
          '# 改完不用重启，下一次收发就生效。\n';
        try {
          if (action === 'clear') {
            fs.writeFileSync(file, HEADER, 'utf8');
          } else {
            const raw = typeof body.text === 'string' ? body.text : '';
            const lines = raw
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean);
            if (!lines.length) {
              return json(res, 400, { ok: false, error: '没填东西' });
            }
            for (const l of lines) {
              if (l.length > 200) {
                return json(res, 400, { ok: false, error: '单条太长了（上限 200 字）' });
              }
            }
            let cur = '';
            try {
              cur = fs.readFileSync(file, 'utf8');
            } catch {
              cur = HEADER;
            }
            if (!cur) cur = HEADER;
            if (!cur.endsWith('\n')) cur += '\n';
            fs.writeFileSync(file, cur + lines.join('\n') + '\n', 'utf8');
          }
          const rules = loadBlocklist(true);
          return json(res, 200, {
            ok: true,
            literals: rules.literals.length,
            regexes: rules.regexes.length,
          });
        } catch (err) {
          return json(res, 500, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 轮询指纹（只读，回答「变了没」，不改任何东西）──────────────────
      // ★ 这是六条写入口里唯一一条**只读**的。它拿令牌只是为了不让人无脑打，
      //   不产生任何状态变更 —— 所以哪怕被反复调用也没有副作用。
      if (isPing) {
        if (!pingRev) {
          return json(res, 503, { ok: false, error: '指纹没接上（插件没传回调）' });
        }
        try {
          return json(res, 200, { ok: true, rev: String(pingRev()) });
        } catch (err) {
          return json(res, 500, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 审阅门禁（同意阅读 / 拒绝阅读）─────────────────────────────
      if (isReview) {
        if (!writeReview) {
          return json(res, 503, { ok: false, error: '审阅没接上（插件没传回调）' });
        }
        const action = typeof body.action === 'string' ? body.action : '';
        const id = typeof body.id === 'string' ? body.id : '';
        if (!REVIEW_ACTIONS.has(action)) {
          return json(res, 400, { ok: false, error: `action 只认 release / archive / report，收到 ${action}` });
        }
        if (!id) return json(res, 400, { ok: false, error: '缺 id（要处理哪一条）' });
        try {
          // ★ reason 只给 report 用；别的动作带了也不理（多一个字段不该让老调用方失败）
          const result = writeReview(id, action, { reason: typeof body.reason === 'string' ? body.reason : '' });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 黑名单管理（手册 11.4）─────────────────────────────────────
      //   ★ pub 原样透传，长度卡一下 —— 它会被写进 bottle-blocked.json。
      if (isBlock) {
        const action = typeof body.action === 'string' ? body.action : '';
        const pub = typeof body.pub === 'string' ? body.pub.trim() : '';
        // ★ 2026-12-01（用户连说三次：「收藏并给鱼看，丢弃，拉黑」）：
        //   这里以前**只开了解黑**，注释还写着「拉黑在举报/审阅那边发生」——
        //   实际上那边也没有。后端 blockAnon、文件 bottle-blocked.json 全是齐的，
        //   唯独界面上一个按钮都没有，等于「拉黑」这个词根本不存在。
        //   现在同一个接口认两个动作；谁没接上谁单独报，不让一个缺失拖死另一个。
        const fn = action === 'block' ? writeBlock : action === 'unblock' ? writeUnblock : null;
        if (!fn) {
          return json(res, action === 'block' ? 503 : 400, {
            ok: false,
            error:
              action === 'block'
                ? '拉黑没接上（插件没传 onBlock）'
                : 'action 只认 block / unblock，收到 ' + action,
          });
        }
        if (!pub || pub.length > 400) return json(res, 400, { ok: false, error: '缺 pub（要动哪一个）' });
        try {
          const result = fn(pub);
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 全局设置（没有 fp）─────────────────────────────────────────────
      if (isGlobal) {
        if (!writeGlobal) {
          return json(res, 503, { ok: false, error: '全局设置没接上（插件没传写入回调）' });
        }
        const gpatch = body.patch;
        if (!gpatch || typeof gpatch !== 'object' || Array.isArray(gpatch)) {
          return json(res, 400, { ok: false, error: 'patch 必须是对象' });
        }
        const gsafe = {};
        for (const [k, v] of Object.entries(gpatch)) {
          if (!GLOBAL_PATCHABLE.has(k)) {
            return json(res, 400, { ok: false, error: `全局不许改这个字段：${k}` });
          }
          gsafe[k] = v;
        }
        if (Object.keys(gsafe).length === 0) {
          return json(res, 400, { ok: false, error: 'patch 是空的' });
        }
        try {
          const result = writeGlobal(gsafe);
          return json(res, 200, { ok: true, result: result ?? null });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 日报回复（2026-11-29）───────────────────────────────────────
      // ★ 这是主人说给**鱼**的话，不是发给好友的消息。
      //   所以它不走出站闸门 —— 那句话根本不上 MQTT，只在本地注入。
      if (isDaily) {
        if (!writeDaily) {
          return json(res, 503, { ok: false, error: '日报回复没接上（插件没传回调）' });
        }
        const t = String(body.text ?? '').trim();
        if (!t) return json(res, 400, { ok: false, error: '没写字' });
        if (t.length > 500) return json(res, 400, { ok: false, error: '太长了（上限 500 字）' });
        try {
          const result = await writeDaily({ text: t });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      // ── 主动隐私清单（2026-11-29）──────────────────────────────────
      // ★ 只收「对已有条目下判断」，不收新增 —— 加条目是鱼的事，
      //   主人自己加走好友级 privacyList。两条口子并存会让出处不可查。
      if (isPrivacy) {
        if (!writePrivacy) {
          return json(res, 503, { ok: false, error: '隐私清单没接上（插件没传回调）' });
        }
        try {
          const result = await writePrivacy({
            id: body.id,
            action: String(body.act ?? '').trim(),
            note: body.note,
            content: body.content,
          });
          return json(res, result?.ok ? 200 : 400, result ?? { ok: false, error: '没有返回' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) });
        }
      }

      const fp = typeof body.fp === 'string' ? body.fp : '';
      if (!fp) return json(res, 400, { ok: false, error: '缺 fp' });

      const patch = body.patch;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return json(res, 400, { ok: false, error: 'patch 必须是对象' });
      }

      // 服务端再筛一遍白名单 —— 页面传什么都不信
      const safe = {};
      for (const [k, v] of Object.entries(patch)) {
        if (!SERVER_PATCHABLE.has(k)) {
          return json(res, 400, { ok: false, error: `不许改这个字段：${k}` });
        }
        safe[k] = v;
      }
      if (Object.keys(safe).length === 0) {
        return json(res, 400, { ok: false, error: 'patch 是空的' });
      }

      try {
        const result = onFriendPatch(fp, safe);
        return json(res, 200, { ok: true, result: result ?? null });
      } catch (err) {
        return json(res, 400, { ok: false, error: String(err?.message || err) });
      }
    });

    req.on('error', () => {
      try {
        res.destroy();
      } catch (e) { swallow('localserver.js:917', e); /* 已经断了 */ }
    });
  });

  // ★ 2026-12-01 真事故：DSH 被启动了两次，第二个实例去抢 3080 直接 startup failed，
  //   而 fishpal 这边撞的是 17321 —— 它只是记一条日志、退回复制命令，**不致命**。
  //   但「不致命」不等于「没事」：那 40 分钟里设置页一直是残的。
  //   ★ 所以这里加一层：**默认端口被占就往后找**（17321 → 17322 … 最多试 10 个），
  //     页面拿到的是实际端口，功能照常。
  //   ⚠️ 只有默认端口才自动漂。**显式设了 FISHPAL_PORT 就不漂** ——
  //     那种场合人要的就是那个确切的号，偷偷换掉比报错更难查。
  const allowPortDrift = !process.env.FISHPAL_PORT;

  function probeFree(p) {
    return new Promise((resolve) => {
      const tester = net.createServer();
      tester.once('error', () => resolve(false));
      tester.once('listening', () => {
        // 一定要等 close 完成再借出这个号，否则紧接着的 listen 可能撞上自己
        tester.close(() => resolve(true));
      });
      tester.listen(p, '127.0.0.1');
    });
  }

  function listenOn(p) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, '127.0.0.1', () => {
        const actual = server.address().port;
        resolve({
          port: actual,
          token,
          close: () => {
            try {
              server.close();
            } catch (e) { swallow('localserver.js:955', e); /* 已经关了 */ }
          },
        });
      });
    });
  }

  if (!allowPortDrift) return listenOn(port);

  return (async () => {
    for (let i = 0; i < 10; i++) {
      const candidate = port + i;
      if (await probeFree(candidate)) return await listenOn(candidate);
    }
    // 十个全被占：交回原端口，让原来的 EADDRINUSE 路径照常报出来
    return await listenOn(port);
  })();
}
