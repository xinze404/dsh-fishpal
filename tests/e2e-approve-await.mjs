// 回归测试：approveDraft 是 async —— 漏 await 会让整条「放行 → 发送」静默失效
//
// 2026-12-01 实际翻的车：index.js 里写的是
//     const r = bottle.approveDraft(dir, id);   // 少了 await
//     if (!r.ok) return r;
// approveDraft 是 async，r 拿到的是 Promise；Promise.ok 是 undefined；
// !undefined === true → 函数在闸门处就 return 了。
// 结果是：草稿被标成 approved，但「扔进公共池」一行都没执行，也没有任何报错。
// 日志里从 11-29 到 12-01 一条「已扔进公共池」都没有 —— 就是这个。
//
// 这个测试不测业务，只钉住「形状」：漏 await 到底会造成什么后果。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bottle from '../lib/bottle.js';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-approve-await-'));

// ── 1. approveDraft 必须是 async ────────────────────────────────
const isAsync = bottle.approveDraft.constructor.name === 'AsyncFunction';
ok(isAsync, 'approveDraft 是 async 函数（constructor = ' + bottle.approveDraft.constructor.name + '）');

// ── 2. 不 await 时拿到的是 Promise，ok 是 undefined ─────────────
const draft = bottle.createDraft(DIR, { text: '回归测试：漏 await 的后果。' });
const draftId = draft.draft?.id || draft.id;
ok(!!draftId, '草稿造好了（' + String(draftId).slice(0, 12) + '…）');

const notAwaited = bottle.approveDraft(DIR, draftId);
ok(notAwaited instanceof Promise, '不 await 拿到的是 Promise（不是结果对象）');
ok(notAwaited.ok === undefined, 'Promise.ok 是 undefined，实际 ' + String(notAwaited.ok));
ok(!notAwaited.ok === true, '!r.ok === true —— 这就是闸门误判「失败」的原因');

// ── 3. 真正的结果要 await 才拿得到 ──────────────────────────────
const awaited = await notAwaited;
ok(awaited && awaited.ok === true, 'await 之后 ok === true，实际 ' + String(awaited?.ok));
ok(typeof awaited.packet === 'object' && awaited.packet.bottle_id, 'await 之后 packet 在（bottle_id = ' + String(awaited.packet?.bottle_id).slice(0, 12) + '…）');
ok(awaited.packet.bottle_id === draftId, 'packet.bottle_id 跟草稿 id 一致（循环排期靠它对上）');

// ── 4. 静态检查：lib/index.js 里对 async 函数漏了 await 的赋值 ──
// 拿 approveDraft 当唯一的 async 已知项，扫它的调用点形状。
const idx = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
const calls = [...idx.matchAll(/=\s*(await\s+)?bottle\.approveDraft\s*\(/g)];
ok(calls.length >= 1, 'index.js 里能找到 approveDraft 调用点（' + calls.length + ' 处）');
for (const c of calls) {
  const line = idx.slice(0, c.index).split('\n').length;
  ok(!!c[1], 'L' + line + ' 的 approveDraft 调用带 await');
}

// ── 5. 反向自检：确认「没有 await」的写法确实会被这个断言抓住 ──
const fakeSrc = 'const r = bottle.approveDraft(dir, id);';
const fakeCalls = [...fakeSrc.matchAll(/=\s*(await\s+)?bottle\.approveDraft\s*\(/g)];
ok(fakeCalls.length === 1 && !fakeCalls[0][1], '静态检查能抓住反面写法（没有 await 会被判红）');

fs.rmSync(DIR, { recursive: true, force: true });

console.log('');
console.log('结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
