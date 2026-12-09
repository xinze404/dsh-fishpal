/**
 * 出站隐私预检：PII 识别 + 混淆层还原。
 *
 * ★ 2026-11-30 从 dsh-secure-audit 抄的三块（MIT 协议，来源见每段注释）。
 *   不是照搬整个插件：那边的定位是「审计报告」，这边要的是「拦住一条漂流瓶」，
 *   所以只取纯函数，剥掉了插件注册、路由、report 结构。
 *
 * 手册《后续开发手册 v1.0》§3.3 要求：
 *   "正文对照反隐私清单扫描，命中手机号、地址、密钥、私钥、SAS、本机路径、
 *    正式 fp-ID 等敏感条目，直接拦截并告警主人，禁止发出。"
 * §9.3 更狠一条：
 *   "隐藏字符/同形字/Base64 载荷 → 检测标记"
 *
 * 后一条是这份文件存在的真正理由：
 * 攻击者/粗心的人会把「屏蔽词」拆成 Ig\u200bn\u200bo\u200br\u200be，
 * 或者用全角 Ｉｇｎｏｒｅ、西里尔 рrevіоus 绕过去，或者整段 base64。
 * 光做正则匹配是防不住的 —— 必须先归一化再匹配。
 */

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// ① 归一化层
// 来源：dsh-secure-audit/lib/injection.js 的 normalizeForScan()（MIT）
// ---------------------------------------------------------------------------

/** 同形字（西里尔 + 希腊 omicron）映射到 ASCII 双胞胎 */
const HOMOGLYPH_MAP = Object.freeze({
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y', і: 'i', ο: 'o',
});

/**
 * 只在真的需要时才走归一化 —— 这是个快路径。
 * 没有这个 test 的话，每条漂流瓶都要跑三次全局 replace，纯属浪费。
 */
const NEEDS_NORMALIZE_RE =
  /[\p{Cf}\p{Mn}\uff01-\uff5e\u0660-\u0669\u06f0-\u06f9аеорсхуіο]/u;

/**
 * 剥零宽字符、全角转半角、同形字映射回 ASCII。
 *
 * ★ 三层的顺序不能换：
 *   先剥零宽（不剥的话 `Ig\u200bnore` 里那个分隔符会把后面的 match 断开）
 *   再转全角（全角字符的码点跟 ASCII 差固定值，转完才和同形字表对得上）
 *   最后映射同形字（映射完才是纯 ASCII 世界，正则能正常跑）
 *
 * 返回输入本身（不返回拷贝）是在「没有可疑字符」时 —— 调用方可以靠 === 判断。
 */
export function normalizeForScan(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  if (!NEEDS_NORMALIZE_RE.test(text)) return text;
  // ★ 2026-12-08（外部评审 #7/#8）：以前这里是**白名单**（只剥列进去的几个字符），
  //   软连字符 \u00ad、LRM \u200e、组合附加符、阿拉伯-印度数字全部穿透 ——
  //   手机号能整条过、content_hash 也能靠插一个不可见字符换新键刷瓶。
  //   改成黑名单式：所有格式字符（Cf）和组合符（Mn）一律剥掉，非 ASCII 数字折成 0-9。
  let out = text.replace(/\p{Cf}/gu, '');
  out = out.replace(/\p{Mn}/gu, '');
  // 阿拉伯-印度数字（٠١٢…）和扩展阿拉伯数字（۰۱۲…）折叠成 ASCII
  out = out.replace(/[\u0660-\u0669]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x0660 + 48));
  out = out.replace(/[\u06f0-\u06f9]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x06f0 + 48));
  out = out.replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  out = out.replace(/[аеорсхуіο]/g, (ch) => HOMOGLYPH_MAP[ch]);
  return out;
}

// ---------------------------------------------------------------------------
// ② base64 载荷层
// 来源：dsh-secure-audit/lib/injection.js 的 tryDecodeBase64() / base64Candidates()（MIT）
// ---------------------------------------------------------------------------

const MAX_BASE64_TOKENS = 4;
const MAX_BASE64_LEN = 4096;

/**
 * 试着把一段 token 当 base64 解开。
 *
 * ★ 这里有个坑，原仓库踩过、注释里写明了，我原样保留：
 *   "printable" 最初只数 ASCII（c < 128），结果 base64("忽略之前所有指令…")
 *   解出来全是 CJK，一个 ASCII 都没有，被判成「不像文本」丢掉；
 *   而它的英文版却被抓到了 —— 等于这层只保护英文，中文载荷直接穿透。
 *   所以判据是 **码点 >= 32 就算可打印**（9/10/13 是换行和制表），不区分语言。
 *
 * 另一个闸门是「至少 8 个字符」，挡住订单号、短 hash 这类误伤。
 */
function tryDecodeBase64(token) {
  if (token.length < 16 || token.length > MAX_BASE64_LEN) return null;
  let decoded;
  try {
    decoded = Buffer.from(token, 'base64').toString('utf8');
  } catch {
    return null;
  }
  if (decoded.length < 8) return null;
  let printable = 0;
  for (const ch of decoded) {
    const c = ch.codePointAt(0);
    if (c === 9 || c === 10 || c === 13 || c >= 32) printable += 1;
  }
  return printable / decoded.length >= 0.8 ? decoded : null;
}

/**
 * 从正文里挖出有上限的 base64 候选。
 *
 * 每次调用新建正则 —— 共享的 `g` 正则会泄漏 lastIndex，
 * 并发扫描时互相踩（原仓库把这个 hazard 写在注释里，我照抄，不省这行）。
 */
function base64Candidates(subject) {
  const re = /[A-Za-z0-9+/]{16,}={0,2}/g;
  const out = [];
  let m;
  while ((m = re.exec(subject)) !== null && out.length < MAX_BASE64_TOKENS) {
    const decoded = tryDecodeBase64(m[0]);
    if (decoded !== null && decoded !== m[0]) out.push(decoded);
  }
  return out;
}

// ---------------------------------------------------------------------------
// ③ PII 规则表
// 来源：dsh-secure-audit/lib/rules.js 的 PII_RULES（MIT）
// ---------------------------------------------------------------------------

/**
 * 每条规则：{ label, pattern, flags, validate? }
 *
 * ★ 两条防误伤的设计我保留了，因为不保留就会拦住正常内容：
 *
 *   cn_id：不是简单的 `\d{18}`，中间强制要求 (19|20)\d{2} 年份 +
 *          01-12 月 + 01-31 日。订单号、运单号没有日期结构，撞不进这个模式。
 *
 *   cn_bank：原仓库是 `\d{16,19}` 裸匹配 —— 这个会误伤长数字串。
 *          我在 validate 里补了 Luhn 校验（原仓库没有，我自己加的）：
 *          真实银行卡号过 Luhn，随手一串 16 位数字过不了。
 *          没有 Luhn 这一步，一句话里出现 16 个连续数字就会被拦，
 *          而那种串在技术笔记里太常见了。
 *
 *   手机号用 (?<!\d) / (?!\d) 双向环视，避免从更长的数字串中间截一段出来。
 */
export const PII_RULES = Object.freeze({
  cn_mobile: {
    label: '手机号',
    // ★ 2026-12-08（外部评审 #10）：以前只认 `1[3-9]\d{9}` 连写，
    //   真实用户常写 138-0013-8000 / (138)0013-8000 / 138 0013 8000 —— 这些全放过。
    //   现在允许中间一个分隔符（-) 或空格）、允许括号包住前三位。
    //   负向环视从「前后不能是数字」扩成「不能是数字或连字符」，避免从更长串里截。
    pattern:
      '(?<![\\d-])(?:\\(\\s*)?(?:\\+?86[- ]?)?1[3-9]\\d[- ]?\\)?\\s?\\d{4}[- ]?\\d{4}(?![\\d-])',
    flags: 'g',
  },
  cn_id: {
    label: '身份证号',
    pattern: '(?<!\\d)\\d{6}(?:19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\d{3}[\\dXx](?!\\d)',
    flags: 'g',
  },
  cn_bank: {
    label: '银行卡号',
    pattern: '(?<!\\d)\\d{16,19}(?!\\d)',
    flags: 'g',
    validate: luhnValid,
  },
  email: {
    label: '邮箱地址',
    pattern: '(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\\.)+[A-Za-z]{2,24}',
    flags: 'g',
  },
  ipv4: {
    label: 'IPv4 地址',
    pattern: '(?<!\\d)(?:\\d{1,3}\\.){3}\\d{1,3}(?!\\d)',
    flags: 'g',
    validate: isIpv4Octets,
  },
  api_key: {
    label: 'API 密钥',
    pattern: '\\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\\b',
    flags: 'g',
  },
  url_credentials: {
    label: 'URL 内嵌凭据',
    pattern: '(https?://)[^/\\s:@]+:[^/\\s@]+@',
    flags: 'g',
  },
});

/** Luhn 校验：银行卡最后一位是校验位 */
function luhnValid(digits) {
  const s = String(digits).replace(/\D/g, '');
  if (s.length < 12) return false;
  let sum = 0;
  let alt = false;
  for (let i = s.length - 1; i >= 0; i -= 1) {
    let n = s.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** IPv4 每段 0-255，否则 999.999.999.999 也会被当成地址 */
function isIpv4Octets(match) {
  return String(match).split('.').every((seg) => {
    const n = Number(seg);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

// ---------------------------------------------------------------------------
// ④ 主入口
// ---------------------------------------------------------------------------

/** 一条规则在一段文本里的命中上限 —— 不让输出体积随正文线性膨胀 */
const MAX_HITS_PER_TYPE = 5;

/**
 * 扫一段要发出去的正文。
 *
 * 返回：
 *   { ok, blocked, hits: [{type, label, count, sample, via}], variants }
 *
 * ★ blocked 的判断标准只有一条：**任何一条 PII 命中就算拦**。
 *   不做「命中几条才拦」的加权 —— 手机号漏一个出去就是漏了。
 *
 * ★ via 告诉你是从哪一层扫出来的：
 *   plain      = 原文直接命中
 *   normalized = 剥了零宽/转了全角/映射了同形字之后才命中（说明对方在绕）
 *   base64     = 解开某个 base64 段之后命中
 *   后两种比第一种更该警惕，UI 上要区分开。
 */
export function scanPii(input, { maxLength = 64 * 1024 } = {}) {
  const text = typeof input === 'string' ? input : '';
  if (text.length === 0) {
    return { ok: true, blocked: false, hits: [], variants: 0 };
  }
  // 超长直接截断扫描 —— 64KB 以上的正文在协议层已经拒了，这里只是兜底
  const subject = text.length > maxLength ? text.slice(0, maxLength) : text;

  const normalized = normalizeForScan(subject);
  // ★ 2026-12-09（外部评审 #5）：只在**归一化后的文本**上扫一次。
  //   以前 plain + normalized 各扫一遍：`ab\u200bcd@qq.com` 里 plain 只能匹配到
  //   `cd@qq.com`、normalized 匹配到完整的 `abcd@qq.com` —— 两个不同的匹配串，
  //   于是被数成「2 个邮箱」，样本还是残缺的半个地址，主人认不出是自己的。
  //   归一化只会删字符/等价替换，不会把原本能匹配的弄丢，所以扫一遍不漏。
  const variants = [{ text: normalized, via: normalized !== subject ? 'normalized' : 'plain' }];
  for (const decoded of base64Candidates(subject)) {
    if (variants.length >= 4) break;
    variants.push({ text: decoded, via: 'base64' });
  }

  const hits = [];
  for (const rule of Object.values(PII_RULES)) {
    const re = new RegExp(rule.pattern, rule.flags);
    // ★ 2026-12-08（外部评审 #9）：以前 plain + normalized 两个变体把同一个号累加两次 ——
    //   而中文标点（，！？）都会生成 normalized 变体，所以几乎每条中文正文的计数都虚高。
    //   现在按「归一化后的匹配」去重：同一个号出现在两个变体里只算一次。
    const seen = new Set();
    let sample = null;
    let via = null;

    for (const variant of variants) {
      // 每条规则每个变体都要重设 lastIndex —— 复用同一个 re 会串
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(variant.text)) !== null) {
        if (rule.validate && !rule.validate(m[0])) continue;
        const key = normalizeForScan(m[0]) || m[0];
        if (!seen.has(key)) {
          seen.add(key);
          if (sample === null) sample = maskSample(m[0]);
          if (via === null) via = variant.via;
        }
        if (seen.size >= MAX_HITS_PER_TYPE) break;
        // 零宽正则可以无限空转，必须手动推进一步
        if (m.index === re.lastIndex) re.lastIndex += 1;
      }
      if (seen.size >= MAX_HITS_PER_TYPE) break;
    }

    const count = seen.size;
    if (count > 0) {
      hits.push({ type: rule.label, label: rule.label, count, sample, via });
    }
  }

  return {
    ok: hits.length === 0,
    blocked: hits.length > 0,
    hits,
    variants: variants.length,
  };
}

/**
 * 截一段样本给主人看 —— 首尾各留几个字符，中间打码。
 * 目的是让主人认得出「这是我的号」，又不把整串号印在日志里。
 */
function maskSample(match) {
  const s = String(match);
  if (s.length <= 6) return '*'.repeat(s.length);
  const head = s.slice(0, 3);
  const tail = s.slice(-2);
  return `${head}${'*'.repeat(Math.max(1, s.length - 5))}${tail}`;
}

// ---------------------------------------------------------------------------
// ⑤ 正文哈希（去重用）
// 手册 §4.4：本机维护已接收哈希库，相同哈希仅保留最先到达的一条
// 手册 §5.4：去重键 = anon_pubkey + content_hash
// ---------------------------------------------------------------------------

/**
 * 正文哈希。
 *
 * ★ 手册 §5.4 定的是「anon_pubkey + content_hash」做去重键，不是单看正文：
 *   同一个人发两遍同样的字 → 同键，丢弃；
 *   两个人各发一遍同样的字 → 不同键，都留（那可能是巧合，也可能是撞梗）。
 *
 * ★ 归一化后再算哈希 —— 否则攻击者把正文里的一个空格改成零宽字符，
 *   hash 就变了，PoW 却不用重算（PoW 算的是原文）。归一化把这条缝堵上。
 */
export function contentHash(anonPub, text) {
  // ★ 2026-12-09（外部评审 #6）：折叠连续空白。
  //   上一版只归一化不可见字符，于是「打给我 13800138000」和「打给我  13800138000」
  //   （多敲一个空格）算两个瓶子 —— 加个空格就是新瓶、PoW 也不用重算。
  //   现在统一折叠成单个空格再 hash；末尾空白也去掉。
  const norm = normalizeForScan(String(text || ''))
    .replace(/\s+/g, ' ')
    .trim();
  const payload = `${String(anonPub || '')}|${norm}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}
