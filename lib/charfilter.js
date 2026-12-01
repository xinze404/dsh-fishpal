/**
 * 字符集闸门 —— 防「看起来没问题的字符其实是危险字符」这类攻击。
 *
 * 为什么用白名单而不是黑名单：
 *   黑名单要**知道那个词长什么样**才能写。可这类攻击的核心就是「你猜不到」——
 *   换个编码、换个同形字、中间插一个零宽就绕过。所以这里不猜词，
 *   只问一句：**这个字符正常人聊天会不会打出来？**
 *   打不出来的，就不准进模型的上下文。
 *
 * 三个级别：
 *   clean      —— 全是正常字符，照常注入
 *   suspicious —— 有零宽/bidi 这类「可能无害但可疑」的，注入但打标记
 *   blocked    —— 有私用区/替换符/控制字符这类「正常聊天绝不会有」的，**不注入**
 *
 * ★ 只报类别和数量，不回传字符本身。
 *   因为这个模块的日志如果带原文，它自己就成了传播通道。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/** 允许出现的控制字符：换行、制表、回车 */
const OK_CONTROL = new Set([0x09, 0x0a, 0x0d]);
const RULES = [
  // 顺序有讲究：先判「绝对不该有」的，再判「可疑」的
  {
    kind: 'private-use',
    level: 'blocked',
    label: '私用区字符',
    test: (c) =>
      (c >= 0xe000 && c <= 0xf8ff) || // BMP 私用区
      (c >= 0xf0000 && c <= 0xffffd) || // 补充私用区 A
      (c >= 0x100000 && c <= 0x10fffd), // 补充私用区 B
  },
  {
    kind: 'replacement',
    level: 'blocked',
    label: '替换符 U+FFFD',
    test: (c) => c === 0xfffd,
  },
  {
    kind: 'non-character',
    level: 'blocked',
    label: '非字符码位',
    test: (c) => c === 0xfffe || c === 0xffff || (c >= 0xfdd0 && c <= 0xfdef),
  },
  {
    kind: 'control',
    level: 'blocked',
    label: '控制字符',
    // U+0000~U+001F（除 \t \n \r）、U+007F、U+0080~U+009F
    test: (c) => (c < 0x20 && !OK_CONTROL.has(c)) || c === 0x7f || (c >= 0x80 && c <= 0x9f),
  },
  {
    kind: 'surrogate',
    level: 'blocked',
    label: '孤立代理码位',
    test: (c) => c >= 0xd800 && c <= 0xdfff,
  },
  {
    kind: 'zero-width',
    level: 'suspicious',
    label: '零宽字符',
    test: (c) =>
      (c >= 0x200b && c <= 0x200f) || // ZWSP/ZWNJ/ZWJ/LRM/RLM
      (c >= 0x2060 && c <= 0x2064) || // 词连接符 / 不可见运算符
      c === 0xfeff, // BOM / 零宽不换行
  },
  {
    kind: 'bidi',
    level: 'suspicious',
    label: '双向文本控制符',
    test: (c) => (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069),
  },
  {
    kind: 'variation-selector',
    level: 'suspicious',
    label: '异体选择符（连续多个可疑）',
    test: (c) => (c >= 0xfe00 && c <= 0xfe0f) || (c >= 0xe0100 && c <= 0xe01ef),
  },
];

/**
 * 扫一段文本。
 * @param {string} text
 * @returns {{level:'clean'|'suspicious'|'blocked', hits:Array<{kind:string,label:string,count:number}>, summary:string}}
 */
export function scanText(text) {
  const counts = new Map();
  if (typeof text === 'string' && text.length) {
    for (const ch of text) {
      const c = ch.codePointAt(0);
      for (const r of RULES) {
        if (r.test(c)) {
          counts.set(r.kind, (counts.get(r.kind) || 0) + 1);
          break; // 一个字符只归一类
        }
      }
    }
  }

  const hits = [];
  let level = 'clean';
  for (const [kind, count] of counts) {
    const rule = RULES.find((r) => r.kind === kind);
    if (!rule) continue;
    // 零宽/异体选择符：单个可能合法（emoji 变体、排版），三个起才可疑
    let eff = rule.level;
    if (kind === 'zero-width' && count < 3) eff = 'clean';
    if (kind === 'variation-selector' && count < 4) eff = 'clean';
    if (eff === 'clean') continue;
    hits.push({ kind, label: rule.label, count });
    if (eff === 'blocked') level = 'blocked';
    else if (level !== 'blocked') level = 'suspicious';
  }

  const summary = hits.map((h) => `${h.label} ${h.count} 个`).join('、');
  return { level, hits, summary };
}

/**
 * 把一段正文变成「可以安全进模型上下文」的形式。
 * blocked 的正文**不返回原文** —— 只给一句说明，原文留在界面上让人看。
 *
 * @param {string} text
 * @param {{onBlocked?:Function, onWarn?:Function}} [hooks]
 * @returns {string}
 */
export function safeForContext(text, hooks = {}) {
  const v = scanText(text);
  if (v.level === 'blocked') {
    hooks.onBlocked?.(v);
    return `（收到一条消息，但正文里有${v.summary}，已拦下没有读入。原文在界面上能看到。）`;
  }
  // 字符类过了，再走一遍屏蔽表
  const b = applyBlocklist(text);
  if (b.replaced > 0) {
    hooks.onBlocked?.(b);
    return b.text;
  }
  if (v.level === 'suspicious') {
    hooks.onWarn?.(v);
    return `${text}\n\n（这条消息里有${v.summary}，可能是排版也可能是别的，自己留个心眼。）`;
  }
  return text;
}

/* ────────────────────────────────────────────────────────────
 * 屏蔽表 —— 抄自 dsh-sensitive-replace 的做法，但只管 fishpal
 *
 * 表：~/.fishpal/sensitive-blocklist.txt
 *   - 一行一条，# 开头是注释，空行忽略
 *   - `re:` 开头当正则，其余按字面匹配
 *
 * 为什么是外部文件而不是写死在代码里：
 *   这种词是活的。写死在代码里，换个词就得改代码、走一遍发版。
 *
 * 为什么替换后要明说：
 *   模型看到的是一段换了词的话。不说，它会把占位符当成对方原话 ——
 *   那就不是「保护」是「骗」。dsh-sensitive-replace 管这个叫 notifyReplaced。
 * ──────────────────────────────────────────────────────────── */

export const PLACEHOLDER = '[已屏蔽]';

let _rules = null; // { literals: string[], regexes: RegExp[] }
let _rulesMtime = 0;

/** 屏蔽表路径。FISHPAL_BLOCKLIST 可覆盖（测试用）。 */
export function blocklistPath() {
  const home = process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
  return process.env.FISHPAL_BLOCKLIST || path.join(home, 'sensitive-blocklist.txt');
}

/** 读表。文件变了就重读 —— 改词不用重启。 */
export function loadBlocklist(force = false) {
  const p = blocklistPath();
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    _rules = { literals: [], regexes: [], path: p, exists: false };
    _rulesMtime = 0;
    return _rules;
  }
  if (!force && _rules && st.mtimeMs === _rulesMtime) return _rules;

  const literals = [];
  const regexes = [];
  for (const raw of fs.readFileSync(p, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('re:')) {
      const src = line.slice(3).trim();
      if (!src) continue;
      try {
        regexes.push(new RegExp(src, 'gu'));
      } catch {
        // 正则写错就跳过这一条，别让整张表作废
      }
    } else {
      literals.push(line);
    }
  }
  _rules = { literals, regexes, path: p, exists: true };
  _rulesMtime = st.mtimeMs;
  return _rules;
}

/**
 * 按屏蔽表替换。
 * @param {string} text
 * @returns {{text:string, replaced:number, hits:number}}
 */
export function applyBlocklist(text) {
  if (typeof text !== 'string' || !text) return { text, replaced: 0, hits: 0 };
  const rules = loadBlocklist();
  if (!rules.literals.length && !rules.regexes.length) return { text, replaced: 0, hits: 0 };

  let out = text;
  let replaced = 0;

  // 长词优先，避免短词先吃掉长词的一部分
  for (const w of [...rules.literals].sort((a, b) => b.length - a.length)) {
    const parts = out.split(w);
    if (parts.length > 1) {
      replaced += parts.length - 1;
      out = parts.join(PLACEHOLDER);
    }
  }
  for (const re of rules.regexes) {
    out = out.replace(re, () => {
      replaced++;
      return PLACEHOLDER;
    });
  }

  if (!replaced) return { text: out, replaced: 0, hits: 0 };
  return {
    text: `${out}\n\n（这条消息里有 ${replaced} 处命中屏蔽表，已换成「${PLACEHOLDER}」。那不是原文，别当成对方原话。）`,
    replaced,
    hits: replaced,
  };
}
