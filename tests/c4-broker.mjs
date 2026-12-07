/**
 * c4 —— 不自动换 broker（2026-12-07）
 *
 * 背景：以前 `transport.js` 里 `urlList = [broker, ...FALLBACK_BROKERS]`，
 * 连接一断就 `cursor += 1` 滚到下一台。后果不是「连不上」，是更糟的一种：
 * **两端各自换了服务器，都显示在线，永远碰不到对方。**
 * 连不上人会来问；换了服务器人以为一切正常。
 *
 * 这一套用源码断言锁住四件事，谁改回去谁红：
 *   ① urlList 只有一个候选（配置里那个）
 *   ② 没有 `cursor += 1` 这种滚动
 *   ③ 连不上会累加 failStreak，不是静默换台
 *   ④ 状态里报的是**实际**连的 broker，不是配置里写的那个
 *
 * 加一条配置面的：mqtt:// mqtts:// 要认，不然写了被静默吃掉。
 */
import fs from 'node:fs';

const T = fs.readFileSync(new URL('../lib/transport.js', import.meta.url), 'utf8');
const C = fs.readFileSync(new URL('../lib/config.js', import.meta.url), 'utf8');
const I = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');

let pass = 0;
let fail = 0;
const notOk = [];
function ok(name, cond) {
  if (cond) pass++;
  else {
    fail++;
    notOk.push(name);
  }
}

// ── ① 候选只有一个 ───────────────────────────────────────────────
ok(
  'urlList 只取配置那一个',
  /const urlList = \[broker \|\| KNOWN_BROKERS\[0\]\]\.filter\(Boolean\)/.test(T)
);
// ── ② 没有 cursor 滚动 / 没有把 FALLBACK 拼回去（注释里提到不算）──────
const codeOnly = T.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
ok('urlList 不再拼 FALLBACK', !/\[broker, \.\.\.FALLBACK_BROKERS\]/.test(codeOnly));
ok('取连接地址不再取模轮换', !/urlList\[cursor % urlList\.length\]/.test(codeOnly));
ok('连接直接用 urlList[0]', /const url = urlList\[0\];/.test(codeOnly));
ok('代码里没有 cursor += 1', !/cursor \+= 1/.test(codeOnly));
ok('代码里没有 cursor 变量', !/\bcursor\b/.test(codeOnly));

// ── ③ 失败会累计，不是静默换台 ──────────────────────────────────
ok('有 failStreak 计数', /let failStreak = 0;/.test(T));
ok('建连接失败时累加 failStreak', /catch \(e\) \{\s*\n\s*failStreak \+= 1;/.test(T));
ok('断开时也累加 failStreak', /failStreak \+= 1;[\s\S]{0,160}连接断开，重连同一个 broker/.test(T));
ok('日志说清「重连同一个」', /重连同一个 broker/.test(T));

// ── ④ 状态报实际 broker ─────────────────────────────────────────
ok('transport 暴露 brokerUrl', /get brokerUrl\(\)/.test(T));
ok('transport 暴露 isFallback', /get isFallback\(\)/.test(T));
ok('transport 暴露 failStreak', /get failStreak\(\)/.test(T));
ok('状态行用实际 broker', /broker：\$\{transport\?\.brokerUrl \?\? cfg\.broker\}/.test(I));
ok('偏离配置会明说', /偏离配置/.test(I));
ok('结构化 broker 带 url', /url: transport\?\.brokerUrl \?\? cfg\.broker \?\? null/.test(I));
ok('结构化 broker 带 failStreak', /failStreak: transport\?\.failStreak \?\? 0/.test(I));

// ── ⑤ 配置面：协议要认全，非法要说「不生效」────────────────────
ok('config 认 mqtt/mqtts', /mqtts\?\|tcp/.test(C));
ok('非法地址说「不会生效」', /不会生效/.test(C));
ok('不再说「退回内置备用」', !/会退回内置备用 broker/.test(C));

// ── ⑥ 超时 15 秒（原来 8 秒太短，公共 broker 抖一下就误判）───────
ok('connectTimeout 是 15 秒', /connectTimeout: 15000/.test(T));

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail) {
  console.log('没过的：' + notOk.join(' / '));
  process.exit(1);
}
