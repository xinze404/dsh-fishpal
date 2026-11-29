// 重启前体检：一次跑完所有机械检查。只读，不改任何东西。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
process.chdir(root);

const lines = [];
let red = 0;
const ok = (m) => lines.push('  ✅ ' + m);
const bad = (m) => { red++; lines.push('  ❌ ' + m); };
const note = (m) => lines.push('  ·  ' + m);

// ── 1. 语法 ──────────────────────────────────────────────
const { spawnSync } = await import('node:child_process');
const libs = fs.readdirSync('lib').filter((f) => f.endsWith('.js'));
const syntaxBad = [];
let syntaxSkipped = 0;
for (const f of libs) {
  const r = spawnSync(process.execPath, ['--check', path.join('lib', f)], { encoding: 'utf8' });
  // ★ 2026-11-29 修：本沙箱下 spawnSync 默认 pipe 会 EPERM ——
  //   `r.error` 有值、`r.status` 是 null。以前直接判 status !== 0，
  //   把「管道被挡」当成「语法错」，**36 个模块全红是假的**（直接 node --check 是 exit 0）。
  //   判据改成：**真语法错 status 是非 0 数字；环境报错的 status 是 null 且带 error**。
  if (r.error) {
    syntaxSkipped += 1;
    continue;
  }
  if (r.status !== 0) syntaxBad.push(`${f}: ${(r.stderr || '').split('\n').find((l) => l.includes('Error')) || '语法错'}`);
}
if (syntaxSkipped === libs.length) {
  bad(`${libs.length} 个模块都没验成（spawnSync 被环境挡了，EPERM）—— 这不是语法问题，换个跑法`);
} else if (syntaxBad.length) {
  bad(`${syntaxBad.length}/${libs.length} 个模块语法错 — ${syntaxBad.join(' / ')}`);
} else {
  ok(`lib 下 ${libs.length - syntaxSkipped} 个模块语法全过${syntaxSkipped ? `（${syntaxSkipped} 个没能验）` : ''}`);
}

// ── 2. 真加载（排除浏览器端）─────────────────────────────
const clientOnly = new Set(['client.js']);
const loadBad = [];
for (const f of libs) {
  if (clientOnly.has(f)) { note(`${f} 跳过（浏览器端，Node 里没有 window 是正常的）`); continue; }
  try { await import('./lib/' + f + '?t=' + Date.now()); }
  catch (e) { loadBad.push(`${f}: ${String(e.message || e).slice(0, 100)}`); }
}
loadBad.length ? loadBad.forEach((x) => bad('加载失败 ' + x)) : ok(`${libs.length - clientOnly.size} 个服务端模块真加载通过`);

// ── 3. 界面三层 ──────────────────────────────────────────
try {
  const { renderUi } = await import('./lib/ui.js');
  const html = renderUi({ friends: [], settings: {}, status: {}, bv: '' });
  if (typeof html !== 'string' || html.length < 5000) bad(`renderUi 返回异常（${typeof html}, 长度 ${html && html.length}）`);
  else ok(`renderUi 返回字符串 ${html.length} 字符`);

  const m = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  if (!m) bad('renderUi 输出里抽不到 <script> 块');
  else {
    try { new vm.Script(m[1]); ok(`<script> 块编译通过（${m[1].length} 字符）`); }
    catch (e) { bad(`<script> 块编译失败：${String(e.message).slice(0, 120)}`); }
  }
  // 「举报」必须彻底消失
  const srcUi = fs.readFileSync('lib/ui.js', 'utf8').split('举报').length - 1;
  const outUi = html.split('举报').length - 1;
  (srcUi === 0 && outUi === 0) ? ok('源码与渲染结果里「举报」均 0 处') : bad(`「举报」残留：源码 ${srcUi} / 渲染 ${outUi}`);
  // 这个按钮是**按需渲染**的：没有草稿/待审项时整条分支不输出。
  // 所以要查源码，不能查渲染结果 —— 查渲染结果会永远报红。
  const btnSrc = fs.readFileSync('lib/ui.js', 'utf8').split('标记骚扰并本地屏蔽').length - 1;
  btnSrc >= 3 ? ok(`「标记骚扰并本地屏蔽」源码里 ${btnSrc} 处（按需渲染，渲染输出 0 处正常）`) : bad(`按钮文案只剩 ${btnSrc} 处（应在 3 处以上）`);
} catch (e) {
  bad('renderUi 调用崩溃：' + String(e.message || e).slice(0, 140));
}

// ── 4. 关键导出 ──────────────────────────────────────────
const mustHave = [
  ['lib/protocol.js', ['checkMsgBytes', 'MSG_MAX_BYTES', 'MSG_HARD_MAX_BYTES']],
  ['lib/peer.js', ['channelOf']],
  ['lib/audit.js', ['readAudit', 'scanAuditLedgers', 'statsAudit']],
  ['lib/privacy.js', ['scanOutbound']],
];
for (const [file, names] of mustHave) {
  try {
    const mod = await import('./' + file + '?t=' + Date.now());
    const miss = names.filter((n) => !(n in mod));
    miss.length ? bad(`${file} 缺导出：${miss.join(', ')}`) : ok(`${file} 导出齐全（${names.length} 个）`);
  } catch (e) { bad(`${file} 加载失败：${String(e.message).slice(0, 100)}`); }
}

// ── 5. 64KB 闸门真跑 ─────────────────────────────────────
try {
  const { checkMsgBytes } = await import('./lib/protocol.js?t=' + Date.now());
  const a = checkMsgBytes('a'.repeat(100));
  const b = checkMsgBytes('中'.repeat(30000));
  (a.ok === true && b.ok === false) ? ok(`字节闸门生效：100B 放行 / 87.9KB 拦下（${b.detail || ''}）`) : bad('字节闸门行为不对');
} catch (e) { bad('字节闸门调用崩：' + String(e.message).slice(0, 100)); }

// ── 6. package.json ──────────────────────────────────────
try {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const p = [];
  pkg.main ? p.push('main=' + pkg.main) : null;
  pkg.version ? p.push('v' + pkg.version) : null;
  pkg.license ? p.push(pkg.license) : null;
  pkg.repository ? bad('还留着 repository 字段（岸没给 GitHub 地址，会指到假地址）') : ok(`package.json 干净（${p.join(' ')}）；无 repository`);
  const files = pkg.files || [];
  const missing = files.filter((f) => !fs.existsSync(f.replace(/\/$/, '')));
  missing.length ? bad(`files 里列的路径不存在：${missing.join(', ')}`) : ok(`files 里 ${files.length} 项全部真实存在`);
} catch (e) { bad('package.json 解析失败：' + String(e.message).slice(0, 120)); }

// ── 7. 文档齐不齐 ────────────────────────────────────────
const docs = ['README.md', 'CHANGELOG.md', 'Troubleshooting.md', 'threat-model.md', 'SECURITY.md', 'LICENSE'];
const docMiss = docs.filter((d) => !fs.existsSync(d));
docMiss.length ? bad(`文档缺失：${docMiss.join(', ')}`) : ok(`${docs.length} 份文档齐全`);

// ── 8. 数据目录健康 ──────────────────────────────────────
const home = process.env.FISHPAL_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.fishpal');
if (fs.existsSync(home)) {
  const idf = path.join(home, 'identity.json');
  note(`数据目录 ${home}`);
  if (fs.existsSync(idf)) {
    try { JSON.parse(fs.readFileSync(idf, 'utf8')); ok('identity.json 能被正确解析'); }
    catch { bad('identity.json 已损坏（重启会炸）'); }
  } else note('还没有 identity.json（首次使用会自己生成，属正常）');
} else note('还没有数据目录（首次使用会自己建，属正常）');

// ── 输出 ────────────────────────────────────────────────
console.log(lines.join('\n'));
console.log('\n' + (red === 0 ? '━━ 体检全绿，重启安全 ━━' : `━━ 有 ${red} 处红灯，重启前请先处理 ━━`));
process.exit(red === 0 ? 0 : 1);
