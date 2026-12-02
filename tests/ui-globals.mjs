/**
 * UI 全局引用审计（2026-12-02 建）
 *
 * 起因：用户截图里那行红字「连不上本机服务：esc is not defined」。
 * 根因不是网络 —— 是浏览器 <script> 块里调了只存在于 Node 层的 esc()，
 * 执行到就抛 ReferenceError，被 fetch 的 .catch 接住，显示成「连不上」。
 *
 * 这一类 bug 的共同形状：**在浏览器里引用了浏览器没有的名字**，
 * 表现为「点了没反应 / 显示一个不相关的错误 / 整块脚本静默死掉」。
 * 它不会让 node --check 报错（语法是对的），只在真浏览器里炸。
 *
 * 这个脚本抓两类：
 *   A. `<script>` 块里被**调用**、但块内没定义、也不是浏览器内置的名字
 *      （esc 就是这一类）
 *   B. HTML 内联处理器 `on*=“fn(...)”` 里引用的函数，script 块里没有
 *      （函数改名/删掉之后，按钮点了永远没反应 —— 也是静默坏）
 *
 * 判据来源：真实渲染出来的 HTML（renderUi），不是猜模板结构。
 * 这样连服务端拼进 HTML 的东西一起验。
 */

import { renderUi } from '../lib/ui.js';

let pass = 0;
const fails = [];

function ok(cond, label, detail) {
  if (cond) {
    pass += 1;
  } else {
    fails.push(detail ? `${label} —— ${detail}` : label);
  }
}

// ── 渲染真实 HTML ─────────────────────────────────────────────
const html = renderUi({});
ok(typeof html === 'string' && html.length > 5000, 'renderUi 输出非空 HTML', `长度 ${html?.length}`);

// ── 1) 取出所有 <script> 块 ───────────────────────────────────
const scriptBlocks = [];
{
  const re = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    scriptBlocks.push({ code: m[1], at: m.index });
  }
}
ok(scriptBlocks.length >= 1, 'HTML 里至少有一个 <script> 块', `找到 ${scriptBlocks.length} 个`);

const allCode = scriptBlocks.map((b) => b.code).join('\n;\n');

// ── 2) 每个块先过一遍语法（语法错整块都不执行）────────────────
for (let i = 0; i < scriptBlocks.length; i += 1) {
  let syntaxErr = '';
  try {
    // 只解析不执行。new Function 会对函数体做完整的语法检查。
    // eslint-disable-next-line no-new-func
    new Function(scriptBlocks[i].code);
  } catch (e) {
    syntaxErr = e.message;
  }
  ok(!syntaxErr, `<script> 块 #${i + 1} 语法能解析`, syntaxErr);
}

// ── 3) 浏览器里本来就有的名字（白名单）────────────────────────
const BROWSER_GLOBALS = new Set([
  // 语言内建
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Date',
  'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Promise', 'Map',
  'Set', 'WeakMap', 'WeakSet', 'JSON', 'Math', 'Intl', 'Proxy', 'Reflect',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent',
  'decodeURIComponent', 'encodeURI', 'decodeURI', 'escape', 'unescape',
  'Function', 'eval', 'structuredClone', 'queueMicrotask',
  // 浏览器环境
  'window', 'document', 'navigator', 'location', 'history', 'screen', 'console',
  'fetch', 'XMLHttpRequest', 'FormData', 'URL', 'URLSearchParams', 'Blob', 'File',
  'FileReader', 'Headers', 'Request', 'Response', 'AbortController', 'AbortSignal',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback',
  'alert', 'confirm', 'prompt', 'localStorage', 'sessionStorage', 'indexedDB',
  'addEventListener', 'removeEventListener', 'getComputedStyle', 'matchMedia',
  'CustomEvent', 'Event', 'EventTarget', 'Node', 'Element', 'HTMLElement',
  'Image', 'Audio', 'Worker', 'WebSocket', 'Notification', 'CSS', 'TextDecoder',
  'TextEncoder', 'atob', 'btoa', 'crypto', 'performance', 'innerWidth',
  'innerHeight', 'scrollTo', 'scrollBy', 'open', 'close', 'postMessage',
  'MutationObserver', 'IntersectionObserver', 'ResizeObserver', 'DOMParser',
  'ClipboardItem', 'AudioContext', 'webkitAudioContext', 'ReadableStream',
  'Uint8Array', 'Uint16Array', 'Uint32Array', 'Int8Array', 'Int16Array',
  'Int32Array', 'Float32Array', 'Float64Array', 'ArrayBuffer', 'DataView',
  'isArray', 'isInteger', 'isSafeInteger',
]);

// ── 4) script 块里定义了哪些名字 ──────────────────────────────
function collectDefined(code) {
  const names = new Set();
  const patterns = [
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g,
    /\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=/g,
    // window.xxx = ... / window[“xxx”] = ...
    /\bwindow\s*\.\s*([A-Za-z_$][\w$]*)\s*=/g,
    // xxx = function / xxx = (a) => （隐式全局，脚本非严格模式下成立）
    /^\s*([A-Za-z_$][\w$]*)\s*=\s*(?:function|\()/gm,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(code)) !== null) names.add(m[1]);
  }
  return names;
}

const defined = collectDefined(allCode);

// ── 5) script 块里“调用了”哪些名字 ────────────────────────────
// 排除：属性访问 obj.fn( 、字符串里的、注释里的、函数定义本身、new X(
function collectCalled(code) {
  // 去掉注释和字符串，减少误报（粗粒度，够用）
  const clean = code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1 ')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');

  const names = new Set();
  // 前面不是 . 也不是标识符字符 —— 即不是 obj.fn(
  const re = /(^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const name = m[2];
    // 关键字排除
    if (['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof',
      'new', 'delete', 'void', 'in', 'of', 'do', 'else', 'try', 'finally',
      'throw', 'case', 'with', 'yield', 'await', 'async'].includes(name)) continue;
    names.add(name);
  }
  return names;
}

const called = collectCalled(allCode);

// ── 6) A 类：调用了但没定义、也不是浏览器内置 ─────────────────
const undefinedCalls = [];
for (const name of called) {
  if (defined.has(name)) continue;
  if (BROWSER_GLOBALS.has(name)) continue;
  // 大写开头多半是构造器/类（可能来自库全局），也放过 —— 但记录单独列
  if (/^[A-Z]/.test(name)) continue;
  undefinedCalls.push(name);
}

ok(
  undefinedCalls.length === 0,
  'A 类：script 块里没有「调用了不存在的小写名字」',
  undefinedCalls.length ? `未定义：${undefinedCalls.join(', ')}` : '',
);

// 大写开头也查一遍，但只报告不判失败（可能是合法的库全局）
const upperUndefined = [];
for (const name of called) {
  if (defined.has(name) || BROWSER_GLOBALS.has(name)) continue;
  if (!/^[A-Z]/.test(name)) continue;
  upperUndefined.push(name);
}

// ── 7) B 类：内联 on*= 处理器引用的函数是否存在 ───────────────
// HTML 里的 on*="foo(...)" 只认全局函数；script 里没有就是点了没反应。
const JS_KEYWORDS = new Set([
  'if', 'else', 'return', 'for', 'while', 'switch', 'catch', 'function', 'typeof',
  'new', 'delete', 'void', 'in', 'of', 'do', 'try', 'finally', 'throw', 'case',
  'with', 'yield', 'await', 'async', 'let', 'const', 'var',
]);

const inlineHandlers = [];
{
  const re = /\son([a-z]+)\s*=\s*"([^"]*)"/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const body = m[2];
    // 只认“独立的”调用：前面不是 . 也不是标识符字符。
    // 这样 e.preventDefault() 里的 preventDefault 不算缺函数（它是方法），
    // if ( / for ( 这类关键字也不算。
    const callRe = /(^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g;
    let c;
    while ((c = callRe.exec(body)) !== null) {
      const name = c[2];
      if (JS_KEYWORDS.has(name)) continue;
      inlineHandlers.push({ event: m[1], fn: name });
    }
  }
}

const missingHandlers = [];
for (const h of inlineHandlers) {
  if (BROWSER_GLOBALS.has(h.fn)) continue;
  if (/^[A-Z]/.test(h.fn)) continue;
  if (!defined.has(h.fn)) missingHandlers.push(`${h.fn}（on${h.event}）`);
}

ok(
  missingHandlers.length === 0,
  'B 类：内联 on*= 引用的函数都在 script 块里定义过',
  missingHandlers.length ? `缺失：${missingHandlers.join(', ')}` : '',
);

// ── 8) 兜底：esc 这类「Node 与浏览器同名」的坑单独点名 ─────────
// esc 现在两份都该有；少一份就是同类 bug 复发。
{
  const nodeEsc = /^const esc = \(s\) =>/m.test(
    // 源码层面才知道 Node 那份；这里用模块源码读一遍
    (await import('node:fs')).readFileSync(new URL('../lib/ui.js', import.meta.url), 'utf8'),
  );
  ok(nodeEsc, 'Node 层 esc 还在（服务端渲染用）', '没了说明模板拼装会出错');

  const browserEsc = /\bfunction\s+esc\s*\(\s*s\s*\)/.test(allCode);
  ok(browserEsc, '浏览器层 esc 也在（2026-12-02 补的）', '缺了就是「esc is not defined」复发');
}

// ── 输出 ─────────────────────────────────────────────────────
console.log('');
console.log('=== UI 全局引用审计 ===');
console.log(`script 块: ${scriptBlocks.length} 个 · 定义名 ${defined.size} 个 · 被调用名 ${called.size} 个`);
console.log(`内联处理器: ${inlineHandlers.length} 处`);
if (upperUndefined.length) {
  console.log(`⚠️ 大写开头的未定义调用（可能来自库，未判失败）: ${upperUndefined.join(', ')}`);
}
console.log('');

if (fails.length) {
  console.log(`❌ ${fails.length} 条没过，${pass} 条通过`);
  for (const f of fails) console.log('   ✗ ' + f);
  process.exit(1);
} else {
  console.log(`✅ 全部通过（${pass} 条）`);
}
