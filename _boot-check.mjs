/**
 * 重启前自检（用户：「不要又打不开」）。
 *
 * 四件事：
 *   ① 假 ctx 真跑一次 apply() —— 「打不开」通常死在这一步
 *   ② 看 profile 里 fishpal 那行还在不在、格式对不对（上次翻车就在这）
 *   ③ 抓线上 /ui，把 <script> 抽出来编译（当前跑的是旧码，但能证明端口和渲染没坏）
 *   ④ 看桌面包里关键的几个文件在不在
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const PROFILE = path.join(HOME, '.dsh', 'profiles', 'web', 'package.json');
const DESKTOP_ZIP = path.join(HOME, 'Desktop', 'fishpal-plugin.zip');

let bad = 0;
const line = (ok, label, extra = '') => {
  if (!ok) bad++;
  console.log('  ' + (ok ? '✓' : '✗') + ' ' + label + (extra ? '  ' + extra : ''));
};

// ── ① apply() 真跑 ────────────────────────────────────────────────────────
console.log('=== ① apply() 真跑一次（假 ctx）===');
const tmp = path.join(os.tmpdir(), 'boot-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.FISHPAL_HOME = tmp.replace(/\\/g, '/');
// ★ 2026-11-30：apply() 现在会注册记忆适配器（默认接本地记忆桥）。
//   不隔离 DSH_HOME 的话，每次开机自检都会往**真实**记忆库写一条 A2A 样本 ——
//   自检污染主人的记忆，比不检更糟。指到临时目录，跑完自然清掉。
process.env.DSH_HOME = path.join(tmp, 'dsh-home');

let applyOk = false;
let toolCount = 0;
let applyErr = '';
let applyEffectErr = '';
let disposeErr = '';
let disposeRan = 0;
try {
  const mod = await import(pathToFileURL(path.join(HERE, 'lib', 'index.js')).href);
  const names = [];
  const disposers = [];
  const fake = {
    on() {},
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    tools: { register(t) { names.push(String(t?.name ?? t)); return t; } },
    agents: { on() {} },
    config: {},
    // ★ 真执行 effect 体（不是空壳）：不执行的话，包在 effect 里的
    //   transport.start() / settingsServer 起服务 在测试里根本不跑，
    //   「重启安全」就成了没测到。
    effect(fn) {
      try {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
        return dispose;
      } catch (e) {
        applyEffectErr = e?.message ?? String(e);
        return undefined;
      }
    },
    inject() {},
  };
  await mod.apply(fake, {});
  toolCount = names.length;
  // ★ 这个数字是契约：加一个工具就要改这里（不然重启前的自检会误报红，
  //   那种假红比没有检查更危险 —— 人会以为「新版本装不上」）。
  //   2026-11-28：22 → 23（多了 fishpal_bottle 起草入口）。
  //   2026-11-29：23 → 24（多了 fishpal_privacy 出站隐私清单）。
  const EXPECT_TOOLS = 24;
  applyOk = names.length === EXPECT_TOOLS && names.includes('fishpal_config') && names.includes('fishpal_diag');
  console.log('    name=' + mod.name + '  inject=' + JSON.stringify(mod.inject));

  // ★ 再跑一遍所有 disposer —— 这就是「禁用插件」那一刻会发生的事。
  //   任何一个 disposer 抛错，卸载就会中断，资源就漏了。
  for (const d of disposers) {
    try {
      d();
    } catch (e) {
      disposeErr = e?.message ?? String(e);
    }
  }
  disposeRan = disposers.length;
} catch (e) {
  applyErr = e?.message ?? String(e);
}
line(applyOk, 'apply() 没抛错且注册了 24 个工具', applyErr ? '（' + applyErr + '）' : '实际 ' + toolCount);

  // ★ 2026-11-29 事故护栏：apply 的启动路径里不许有异步副作用。
  //   那天我在 apply 里塞了 `void (async () => room.agentFor(...))()` ——
  //   假 ctx 跑得过，真启动让整个 profile 起不来，用户花了一两小时救回来。
  //   假 ctx 骗得过去，源码骗不过去：这里直接扫 apply 函数体。
  //   只认「注册」不认「干活」：ctx.effect 的回调是之后才被调的，不算；
  //   顶层 void / setTimeout / queueMicrotask 才算。
  //   ★★ 2026-11-29 第二版：第一版扫的是 `export function apply` —— 那是箭头函数薄壳，
  //      根本匹配不到，于是 inApply 永远是 false、恒报 0 处。**假护栏比没有更危险。**
  //      真正干活的是 applyInner，扫它。（这条是负向测试逼出来的：塞个雷进去它还绿。）
  const srcLines = fs.readFileSync(path.join(HERE, 'lib', 'index.js'), 'utf8').split(/\r?\n/);
  let inApply = false;
  const badSpawns = [];
  for (let i = 0; i < srcLines.length; i++) {
    const L = srcLines[i];
    const t = L.trim();
    if (/^(export\s+)?(async\s+)?function\s+applyInner\s*\(/.test(t)) {
      inApply = true;
      continue;
    }
    if (!inApply) continue;
    if (/^(export|function)\s/.test(t)) break; // 下一个顶层声明，applyInner 结束
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue; // 注释不算
    if (/(^|[^.\w])void\s*\(async|\bsetTimeout\s*\(|\bsetInterval\s*\(|\bqueueMicrotask\s*\(|\bprocess\.nextTick\s*\(/.test(L)) {
      badSpawns.push(`${i + 1}: ${t.slice(0, 70)}`);
    }
  }
  line(
    badSpawns.length === 0,
    'apply 的启动路径里没有异步副作用（护栏）',
    badSpawns.length ? badSpawns.join(' | ') : '0 处',
  );
line(!applyEffectErr, 'ctx.effect 体执行不抛错', applyEffectErr);
line(!disposeErr && disposeRan > 0, '卸载时 disposer 全部跑完且不抛错', disposeErr ? disposeErr : '跑了 ' + disposeRan + ' 个');

// ── ② profile 里的 fishpal 行 ──────────────────────────────────────────────
console.log('\n=== ② profile 里的 fishpal 条目 ===');
try {
  const raw = fs.readFileSync(PROFILE, 'utf8');
  const pkg = JSON.parse(raw);
  const deps = pkg.dependencies ?? {};
  const fishKey = Object.keys(deps).find((k) => k.includes('fishpal'));
  line(!!fishKey, 'profile 里能找到 fishpal 依赖', fishKey ?? '（找不到）');
  if (fishKey) {
    const spec = deps[fishKey];
    const okSpec = typeof spec === 'string' && (spec.startsWith('link:') || spec.startsWith('file:'));
    line(okSpec, '依赖写法是 link:/file:', String(spec));
    // link: 指向的目录真的存在吗
    if (okSpec) {
      const target = spec.replace(/^(link:|file:)/, '');
      const abs = path.resolve(path.dirname(PROFILE), target);
      line(fs.existsSync(abs), 'link 目标目录存在', abs);
      const pj = path.join(abs, 'package.json');
      if (fs.existsSync(pj)) {
        try {
          const fpk = JSON.parse(fs.readFileSync(pj, 'utf8'));
          line(!!fpk.main, 'fishpal package.json 有 main', String(fpk.main ?? '（无）'));
        } catch (e) {
          line(false, 'fishpal package.json 能解析', e.message);
        }
      }
    }
  }
  // JSON 本身没被 ConvertTo-Json 毁掉：中文路径还在吗
  const hasCJK = /[\u4e00-\u9fa5]/.test(raw);
  const hasMojibake = /锟斤拷|锛|鍙|涓|寮|鏄/.test(raw);
  line(!hasMojibake, 'profile 没有乱码（ConvertTo-Json 那个坑）');
  if (hasCJK) console.log('    （profile 里含中文，说明没被转义毁掉）');
} catch (e) {
  line(false, 'profile 能读能解析', e.message);
}

// ── ③ 线上 /ui ────────────────────────────────────────────────────────────
console.log('\n=== ③ 线上 /ui（当前在跑的那份）===');
try {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 6000);
  const res = await fetch('http://127.0.0.1:17321/ui', { signal: ctrl.signal });
  clearTimeout(to);
  const html = await res.text();
  line(res.status === 200, 'HTTP 200', html.length + ' 字节');
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (m) {
    try {
      new vm.Script(m[1], { filename: 'live.js' });
      line(true, '线上输出的 script 能解析');
    } catch (e) {
      line(false, '线上输出的 script 能解析', e.message);
    }
  } else {
    line(false, '线上 HTML 里有 script');
  }
} catch (e) {
  // 端口没开是正常的（用户还没重启），不算失败
  console.log('  · 端口 17321 没开（' + (e?.code ?? e?.message ?? '') + '）—— 还没重启时这是正常的');
}

// ── ④ 桌面包 ──────────────────────────────────────────────────────────────
console.log('\n=== ④ 桌面包 ===');
if (fs.existsSync(DESKTOP_ZIP)) {
  const st = fs.statSync(DESKTOP_ZIP);
  line(st.size > 150000, '包大小合理', st.size + ' 字节');
  console.log('    改于 ' + st.mtime.toLocaleString('zh-CN'));
} else {
  line(false, '桌面包存在');
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}

console.log('\n' + (bad === 0 ? '=== 全部通过，重启安全 ===' : '=== 有 ' + bad + ' 项没过，先别重启 ==='));
process.exit(bad === 0 ? 0 : 1);
