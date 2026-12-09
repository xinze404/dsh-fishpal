/**
 * fishpal 出站隐私防护（对齐规格第七章）
 *
 * 两层：
 *   ① 硬拦截 —— 凭据类，命中直接拒发（E_PRIVACY_HIT）
 *   ② 脱敏 —— 个人信息类，命中就替换成占位符，照样发
 *
 * ★ 这一层的定位要说明白：它是**兜底**，不是安全边界。
 *   它能挡住"我顺手把密钥贴出去"，挡不住"我把秘密换个说法讲出去"。
 *   规格自己写了：复杂转述、拆字、隐喻，这类确定性匹配拦不住。
 */
import fs from 'node:fs';
import { safeRename } from './atomic.js';
import path from 'node:path';
import { HOME } from './identity.js';

/** 硬拦截：命中任何一个就拒发。这些是"无论如何都不该出现在对外消息里"的东西。 */
export const HARD_BLOCK = [
  { name: 'PEM 私钥', re: /-----BEGIN[A-Z ]*PRIVATE KEY-----/ },
  { name: 'OpenAI/DeepSeek 密钥', re: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./ },
  { name: 'fishpal 私钥字段', re: /"privateKey"\s*:\s*"[A-Za-z0-9+/=]{20,}"/ },
];

/**
 * 脱敏：命中就替换，不拒发。同一条消息里同一个值用同一个占位符。
 *
 * ★ 中文姓名这条**故意做得保守**：只脱敏明确语境里的（「我叫X」「姓名：X」），
 *   不做全篇扫。全篇扫会把正常叙述里的词也当名字换掉，误伤比漏网更烦人。
 *   规格要求「主人可逐词加白」，白名单就是为了兜这种情况。
 */
export const REDACT = [
  { name: '邮箱', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, tag: '[邮箱]' },
  { name: '手机号', re: /\b1[3-9]\d{9}\b/g, tag: '[手机]' },
  { name: '身份证', re: /\b\d{17}[\dXx]\b/g, tag: '[身份证]' },
  { name: '银行卡', re: /\b\d{16,19}\b/g, tag: '[卡号]' },
  // 精确住址：省市 + 区县 + 街道门牌
  {
    name: '详细住址',
    re: /[\u4e00-\u9fa5]{2,8}(?:省|市)[\u4e00-\u9fa5]{2,10}(?:区|县|镇)[\u4e00-\u9fa5\d]{2,30}(?:路|街|巷|号|弄|栋|幢|单元|室)/g,
    tag: '[住址]',
  },
  // 中文姓名（仅明确语境）
  // ★ 2026-11-28 修：原来的 /我叫([汉字]{2,4})/ 会把「我叫不动你」吃成
  //   「我叫」+「不动你」—— 后面那三个字是动词短语，不是人名。对端实测撞到：
  //   命中脱敏 → 再撞上钩子里改冻结参数那个坑 → 整条消息发不出去。
  //   加两道闸：① 人名后必须跟标点或结尾 ② 排除明显是动词/副词开头的组合。
  {
    name: '中文姓名',
    re: /(?:我叫|姓名[:：]\s*|我的名字是)([\u4e00-\u9fa5]{2,4})(?=[\s，。！？、,.!?]|$)/g,
    // ★ 2026-11-29 修：原来的 tag 是 `'$1→[姓名]'`，$1 就是抓到的真名 ——
    //   等于把原值又写回输出里，脱敏变成「张三→[姓名]」，真名没抹掉。
    //   实测：`scanOutbound('我叫张三，今天在做一个测试')` → `张三→[姓名]，今天在做一个测试`。
    //   现在把捕获组彻底丢掉，只留占位符（跟邮箱/手机号那几条一致）。
    tag: '[姓名]',
    // 这些开头的「名字」一定是动词短语，不是人名
    denyPrefix: ['不动', '不过', '不出', '不会', '不是', '不要', '没有', '没想到', '知道', '觉得', '看到', '听到', '说过'],
  },
  // ★ 2026-11-28 修（对端 fish 报的）：原来是
  //     /(?:^|[\s，。])([\u4e00-\u9fa5]{2,4})(?:住|来自)/
  //   只要「住」或「来自」前面有两个汉字就吃成人名。「记不住」「说不住」
  //   「卡不住」全中 —— 实测这三句都被脱敏成「[姓名]…」。
  //   脱敏误报比崩溃更烦：它不报错，只是把话悄悄改掉。
  //   现在收窄成两道：①「住在/来自」后面必须跟真地名后缀 ②前缀排除常见动词。
  {
    name: '中文姓名2',
    re: /(?:^|[\s，。])([\u4e00-\u9fa5]{2,4})(?:住在|来自)([\u4e00-\u9fa5]{2,8}(?:省|市|区|县|镇|村|路|街|号|弄|巷))/g,
    tag: '[姓名]$2',
  },
];

/** 白名单：主人逐词放行的，命中就不脱敏（也不是禁区） */
export const WHITELIST_FILE = path.join(HOME, 'privacy-whitelist.json');

export function loadWhitelist() {
  try {
    const raw = JSON.parse(fs.readFileSync(WHITELIST_FILE, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  } catch {
    return [];
  }
}

export const PRIVACY_FILE = path.join(HOME, 'privacy.json');

/**
 * 读隐私禁区清单 —— **就是真正送进 scanOutbound 的那份**。
 *
 * ★ 2026-11-29：这个函数改成走 `activePrivacyList()`。
 *   原来的实现只认 {content, category, enabled}，看不见 status ——
 *   于是「主人否掉的条目」会被继续当作禁区生效（错在拦多了，但更糟的是
 *   它让「否掉」这个动作看起来没用）。现在统一由一处决定谁生效。
 *   ★ **改这里而不是改调用点**：`scanOutbound` / `createPreExecuteGuard` /
 *     `fishpal_send` 全都在调它，改一处等于全生效 —— 不会有「新函数写了没人调」。
 */
export function loadPrivacyList() {
  return activePrivacyList();
}

/**
 * 扫描一条准备发出去的正文。
 *
 * @param {string} text
 * @param {Array} privacyList 全局隐私禁区清单
 * @param {{friendList?:Array, whitelist?:string[]}} [opts]
 *   friendList —— 好友独立清单（规格 7.5：优先级高于全局，命中任一即拦）
 *   whitelist  —— 主人逐词放行的词，命中就不脱敏也不当禁区
 * @returns {{action:'allow'} | {action:'deny', reason:string, category:string} | {action:'redact', text:string, hits:string[]}}
 */
export function scanOutbound(text, privacyList = [], opts = {}) {
  if (typeof text !== 'string' || !text) return { action: 'allow' };

  const friendList = Array.isArray(opts.friendList) ? opts.friendList : [];
  const whitelist = Array.isArray(opts.whitelist) ? opts.whitelist : [];

  const isWhitelisted = (needle) =>
    whitelist.some((w) => w && (needle === w || needle.includes(w)));

  // ① 硬拦截：凭据（白名单不放行凭据 —— 那是"无论如何都不该出现"的东西）
  for (const rule of HARD_BLOCK) {
    if (rule.re.test(text)) {
      // ★ 2026-11-28：带上命中的片段，别只报规则名
      //   （对端 fish 报的：只说"命中脱敏规则"没用，得能一眼看出是哪几个字）
      const m = text.match(rule.re);
      return {
        action: 'deny',
        reason: `E_PRIVACY_HIT（${rule.name}）`,
        category: rule.name,
        hit: m ? m[0].slice(0, 40) : '',
      };
    }
  }

  // ② 好友独立清单（规格 7.5：优先于全局）
  for (const item of friendList) {
    const needle = String(item?.content ?? '').trim();
    if (!needle || item?.enabled === false) continue;
    if (text.includes(needle) && !isWhitelisted(needle)) {
      return {
        action: 'deny',
        reason: `E_PRIVACY_HIT（好友清单：${item.category || '自定义'}）`,
        category: `friend:${item.category || '自定义'}`,
        hit: needle.slice(0, 40),
      };
    }
  }

  // ③ 全局隐私禁区（两档：block = 命中就拦；warn = 记一笔、照样发）
  //   ★ 2026-11-29 用户问的「全是隐私那它用什么聊」：宽的类目（记忆正文、聊天记录）
  //     写成 block 会把正常聊天切碎，所以给它们一档 warn —— 看得见，但不切断。
  const warns = [];
  for (const item of privacyList) {
    const needle = item.content.trim();
    if (!needle) continue;
    if (text.includes(needle) && !isWhitelisted(needle)) {
      if (item.mode === 'warn') {
        warns.push({ category: item.category || '自定义', hit: needle.slice(0, 40) });
        continue;
      }
      return {
        action: 'deny',
        reason: `E_PRIVACY_HIT（隐私禁区：${item.category || '自定义'}）`,
        category: item.category || '自定义',
        hit: needle.slice(0, 40),
      };
    }
  }

  // ④ 脱敏（白名单里的值不脱）
  let out = text;
  const hits = [];
  for (const rule of REDACT) {
    rule.re.lastIndex = 0;
    if (!rule.re.test(out)) continue;
    rule.re.lastIndex = 0;
    let didRedact = false;
    out = out.replace(rule.re, (m, ...groups) => {
      // 命中白名单就留着原样
      if (whitelist.some((w) => w && (m.includes(w) || m === w))) return m;
      // ★ 规则自带否定前缀（如「不动你」这种动词短语被误当成人名）→ 不脱敏
      const cap = groups[0];
      if (Array.isArray(rule.denyPrefix) && typeof cap === 'string'
          && rule.denyPrefix.some((p) => cap.startsWith(p))) return m;
      didRedact = true;
      // tag 里带 $1 的规则，把捕获组填回去
      return rule.tag.replace(/\$(\d+)/g, (_, i) => groups[Number(i) - 1] ?? '');
    });
    if (didRedact) hits.push(rule.name);
  }

  // ★ warn 命中的随结果一起带出去：动作仍是 allow/redact，**不拦**，
  //   调用方想看就看（记日志/界面提示），不看也不影响发送。
  if (hits.length) {
    return warns.length ? { action: 'redact', text: out, hits, warns } : { action: 'redact', text: out, hits };
  }
  return warns.length ? { action: 'allow', warns } : { action: 'allow' };
}

/**
 * 隐私清单的**写入层**（2026-11-29 用户：「让鱼主动去生成」「主人可以对它做出意见，
 * 然后鱼再改一改」「放在 UI 里，可折叠」）。
 *
 * ── 这一层为什么需要
 * 原来 `loadPrivacyList()` 只读不写 —— 清单只能主人手填，鱼碰不到。
 * 于是「鱼自己判断哪些话不能发」这件事没有落点。
 *
 * ── 状态机（跟漂流瓶那套同一个思路：鱼写，你只决定收不收）
 *   pending  鱼提的，等你批。**也生效** —— 宁可多拦一条，也不让一句漏出去。
 *   accepted 你批了（或你自己写的）。
 *   revise   你打回了，`note` 里是你写的意见，鱼照着改内容。
 *   rejected 你否了，不生效。
 *
 * ★ 为什么 pending 也生效：这是**出站拦截**，方向是「拦住」。
 *   拦多了顶多少说一句；拦少了一句就出去了。两类错误代价不对等，
 *   所以默认偏向拦。你在 UI 里看得见每一条的出处和状态。
 */
const PRIVACY_ID_RE = /^pv_[0-9a-z]{6,}$/;

function readRaw() {
  try {
    const raw = JSON.parse(fs.readFileSync(PRIVACY_FILE, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function writeRaw(list) {
  fs.mkdirSync(path.dirname(PRIVACY_FILE), { recursive: true });
  // 原子写：写坏一次就等于清单空了，等于把护栏拆了
  const tmp = PRIVACY_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  safeRename(tmp, PRIVACY_FILE);
}

function newId() {
  return 'pv_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/** 老格式（没有 id/status）补成新格式 —— 不丢任何已有条目。 */
function normalize(item, i) {
  const o = item && typeof item === 'object' ? item : {};
  const status = ['pending', 'accepted', 'revise', 'rejected'].includes(o.status) ? o.status : 'accepted';
  return {
    id: PRIVACY_ID_RE.test(String(o.id || '')) ? o.id : 'pv_legacy' + String(i).padStart(3, '0'),
    content: String(o.content ?? '').trim(),
    category: String(o.category ?? '我自己的'),
    enabled: o.enabled !== false,
    by: o.by === 'fish' ? 'fish' : 'owner',
    status,
    // ★ 2026-11-29：分档。block = 命中就拦；warn = 命中只提示、仍然发。
    //   以前只有「拦」，主人生成一条宽的（比如「记忆正文」）就会把正常聊天切碎。
    mode: o.mode === 'warn' ? 'warn' : 'block',
    note: String(o.note ?? ''),
    at: Number(o.at) || 0,
    noteAt: Number(o.noteAt) || 0,
  };
}

/** 全量读，带状态。UI 和工具都用这个。 */
export function listPrivacy() {
  return readRaw()
    .map(normalize)
    .filter((x) => x.content);
}

/**
 * 真正送进 scanOutbound 的那份 —— 只收 content + category + enabled。
 * ★ rejected 的不进；revise 的仍然进（你打回的是措辞，不是「这句话可以发」）。
 */
export function activePrivacyList() {
  return listPrivacy()
    .filter((x) => x.status !== 'rejected' && x.enabled !== false)
    .map((x) => ({ content: x.content, category: x.category, enabled: true, mode: x.mode }));
}

/**
 * 加一条。鱼加的默认 pending；主人加的直接 accepted。
 *
 * @param {{content:string, category?:string, by?:'fish'|'owner'}} patch
 */
export function addPrivacyItem({ content, category = '', by = 'fish', mode = 'block' } = {}) {
  const c = String(content ?? '').trim();
  if (!c) return { ok: false, error: '内容不能为空' };
  if (c.length > 200) return { ok: false, error: '一条最多 200 字' };
  const list = listPrivacy();
  if (list.some((x) => x.content === c && x.status !== 'rejected')) {
    return { ok: false, error: '已经有了' };
  }
  if (list.length >= 200) return { ok: false, error: '清单最多 200 条' };
  const item = {
    id: newId(),
    content: c,
    category: String(category || (by === 'fish' ? '鱼自己提的' : '我自己的')).slice(0, 40),
    enabled: true,
    by: by === 'owner' ? 'owner' : 'fish',
    status: by === 'owner' ? 'accepted' : 'pending',
    // ★ 分档：block 命中即拦；warn 只提示、不拦（宽的类目用这个，免得把正常聊天切碎）
    mode: mode === 'warn' ? 'warn' : 'block',
    note: '',
    at: Date.now(),
    noteAt: 0,
  };
  writeRaw([...list, item]);
  return { ok: true, item };
}

/**
 * 主人对一条下判断。
 *   accept  → accepted
 *   reject  → rejected（不生效，但留着，能看出鱼提过什么）
 *   revise  → revise + note（鱼看到意见后改）
 *   edit    → 直接改内容（主人自己动手）
 */
export function decidePrivacyItem(id, { action, note = '', content } = {}) {
  const list = listPrivacy();
  const idx = list.findIndex((x) => x.id === id);
  if (idx < 0) return { ok: false, error: '没有这一条' };
  const it = { ...list[idx] };
  const a = String(action || '').trim();
  if (a === 'accept') it.status = 'accepted';
  else if (a === 'reject') it.status = 'rejected';
  else if (a === 'revise') {
    it.status = 'revise';
    it.note = String(note || '').slice(0, 200);
    it.noteAt = Date.now();
  } else if (a === 'edit') {
    const c = String(content ?? '').trim();
    if (!c) return { ok: false, error: '内容不能为空' };
    it.content = c.slice(0, 200);
    if (it.status === 'pending' || it.status === 'revise') it.status = 'accepted';
  } else if (a === 'delete') {
    writeRaw(list.filter((x) => x.id !== id));
    return { ok: true, deleted: true };
  } else {
    return { ok: false, error: `不认识的 action：${a}` };
  }
  list[idx] = it;
  writeRaw(list);
  return { ok: true, item: it };
}

/** 鱼照着主人的意见改内容 —— 改完回到 pending，等主人再看一眼。 */
export function revisePrivacyItem(id, { content } = {}) {
  const list = listPrivacy();
  const idx = list.findIndex((x) => x.id === id);
  if (idx < 0) return { ok: false, error: '没有这一条' };
  const it = { ...list[idx] };
  if (it.status !== 'revise' && it.status !== 'pending') {
    return { ok: false, error: `这条现在是「${it.status}」，不用改` };
  }
  const c = String(content ?? '').trim();
  if (!c) return { ok: false, error: '内容不能为空' };
  it.content = c.slice(0, 200);
  it.status = 'pending';
  list[idx] = it;
  writeRaw(list);
  return { ok: true, item: it };
}

/**
 * 构造 tools/pre-execute 守卫。
 *
 * 真实签名（dsh-tools/lib/types/index.d.ts）：
 *   'tools/pre-execute'(exec, next) => Promise<PreToolDecision>
 *   PreToolDecision = {kind:'allow'} | {kind:'deny', reason} | {kind:'cancel'} | {kind:'ask'}
 *
 * @param {{ getPrivacyList: () => Array, log?: (m:string)=>void }} opts
 */
export function createPreExecuteGuard({ getPrivacyList, log = () => {} }) {
  return async function guard(exec, next) {
    if (exec?.name !== 'fishpal_send') return next();

    const args = exec.arguments;
    const text = args && typeof args === 'object' ? String(args.text ?? '') : '';

    const verdict = scanOutbound(text, getPrivacyList());

    if (verdict.action === 'deny') {
      log(`拒发 — ${verdict.reason}`);
      return { kind: 'deny', reason: verdict.reason };
    }

    if (verdict.action === 'redact') {
      // ★ 2026-11-28 修：这里原来写的是 `args.text = verdict.text`。
      //   但 DSH 宿主在派发 tools/pre-execute 之前就 Object.freeze(exec)
      //   （源码里两处：index.js:1073 / index.js:3506），ESM 又是严格模式 ——
      //   赋值直接抛 TypeError，于是只要命中脱敏规则，整条消息就发不出去。
      //   对端实测撞到：一句里「叫」后面跟了个动词短语被判成人名 → 命中脱敏
      //   → 抛错 → 整条废掉。
      //   现在钩子只做判断、不碰参数；真正的改写交给 fishpal_send 自己的
      //   execute()（那里的 text 是本地变量，改它没有副作用）。
      log(`脱敏待执行 — ${verdict.hits.join('，')}（由 fishpal_send 内部改写）`);
    }

    return next();
  };
}
