/**
 * delivery-map 的测试。
 *
 * ★ 为什么单独测它（2026-12-01）：
 *   这个模块存在的唯一理由是「回信别投错屋」。它要是悄悄坏了，
 *   外面看到的现象就是「答非所问」—— 而那要等到真的有人问、又过了 20 轮
 *   让会话轮换之后才会暴露。等到那时候再查，成本是几十分钟的日志翻找。
 *   所以把它的每条规则钉死在这里。
 */

import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as dm from '../lib/delivery-map.js';

let pass = 0;
let fail = 0;
const ok = (name, cond) => {
  if (cond) {
    pass += 1;
  } else {
    fail += 1;
    console.error(`  ✗ ${name}`);
  }
};

const dir = mkdtempSync(join(tmpdir(), 'fishpal-dm-'));

try {
  // ── 1. 记了就能查回来 ────────────────────────────────────────────
  dm.remember(dir, { id: 'q1', sessionId: 'session-A' });
  ok('记住 q1 后能按 id 查回 session-A', dm.sessionFor(dir, { replyTo: 'q1' }) === 'session-A');
  ok('没记过的 id 返回 null', dm.sessionFor(dir, { replyTo: 'nope' }) === null);
  ok('什么都不传返回 null', dm.sessionFor(dir, {}) === null);

  // ── 2. reply_to 优先于 thread_id ─────────────────────────────────
  dm.remember(dir, { id: 'q2', threadId: 'T-1', sessionId: 'session-B' });
  dm.remember(dir, { id: 'q3', threadId: 'T-1', sessionId: 'session-C' });
  ok(
    'reply_to 精确命中时优先于 thread_id',
    dm.sessionFor(dir, { replyTo: 'q2', threadId: 'T-1' }) === 'session-B',
  );
  ok(
    '没有 reply_to 时按 thread_id 取最近那条',
    dm.sessionFor(dir, { threadId: 'T-1' }) === 'session-C',
  );

  // ── 3. 同一个 id 再记一次是覆盖，不是追加 ────────────────────────
  dm.remember(dir, { id: 'q1', sessionId: 'session-D' });
  ok('同 id 覆盖后查回新会话', dm.sessionFor(dir, { replyTo: 'q1' }) === 'session-D');
  ok('覆盖没有让条数翻倍', dm.inspect(dir).count === 3);

  // ── 4. 缺 id 或 sessionId 时不记 ─────────────────────────────────
  const before = dm.inspect(dir).count;
  dm.remember(dir, { id: '', sessionId: 'session-E' });
  dm.remember(dir, { id: 'q9', sessionId: '' });
  ok('缺 id 或 sessionId 时不记账', dm.inspect(dir).count === before);

  // ── 5. 超过上限只留最近 MAX 条 ──────────────────────────────────
  for (let i = 0; i < 320; i += 1) {
    dm.remember(dir, { id: `bulk-${i}`, sessionId: 'session-X' });
  }
  const after = dm.inspect(dir).count;
  ok('上限生效（不超过 300）', after <= 300);
  ok('最新的那条还在', dm.sessionFor(dir, { replyTo: 'bulk-319' }) === 'session-X');
  ok('最老的已经被挤掉', dm.sessionFor(dir, { replyTo: 'bulk-0' }) === null);
  // ── 6. 源码级：社交消息不许落回「最近活跃会话」──────────────────
  //   这条不是 delivery-map 自己的行为，但只有放在这里才跑得到。
  //   而且它一旦退回旧写法，症状是「回答投进主人正在干活的窗口」——
  //   人看不出来，只能等下次有人问问题才发现。所以钉死在这里。
  {
    const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
    ok('inject 不再拿 hasHost 决定 allowFallback', !/allowFallback:\s*!hostHasRoom/.test(src));
    ok('inject 的 allowFallback 改由 ctx.agents 判断', /allowFallback:\s*!canInject/.test(src));
    ok(
      'canInject 读的是 ctx.agents.get（hasHost 会抖，它不会）',
      /canInject\s*=\s*Boolean\(ctx\.agents\?\.get\)/.test(src),
    );
    ok('回信会先查 delivery-map 找原会话', /deliveryMap\.sessionFor\(/.test(src));
    ok('投递成功会记账（不然下次回信找不回来）', /deliveryMap\.remember\(/.test(src));
    // ── 7. 房间只留提示、正文不进门（用户选的方案 C）─────────────────
    //   症状：正文投给了原会话后，房间里「对话凭空断了」——问出去的没影，答回来的也没影。
    //   这里钉死两件事：① 分流的判据是「目标会话 ≠ 房间」；
    //                 ② 提示文案里明说正文不在房间里（不然看的人以为正文丢了）。
    ok(
      '分流判据：目标会话和房间不同才走提示分支',
      /targetSid\s*&&\s*roomSid\s*&&\s*targetSid\s*!==\s*roomSid/.test(src),
    );
    ok('房间提示明说正文不在这间屋子', /正文已送回到提问它的那个会话/.test(src));
    ok('房间提示会真的投出去（不是只拼了个字符串）', /roomAgent\.inject\(/.test(src));
    // ── 8. 出站要把发起它的会话 id 记下来（不然回答没有归处）──────────
    ok('fishpal_send 收 from_session 参数', /from_session/.test(src));
    ok(
      '给了 from_session 就用它当 thread_id（对端会原样带回）',
      /const routeKey = String\(args\.thread_id \?\? ''\)\.trim\(\) \|\| fromSid/.test(src),
    );
    ok('对端能看到的 origin 里带上会话短标识', /shownOrigin/.test(src) && /fromSid\.slice\(-8\)/.test(src));
    // ── 9. 会话 id 由插件自己拿，不靠模型填（2026-12-01 用户：「借鉴中枢那套」）──
    //   中枢那套每个工具都写 `async execute(args, exec)`，DSH 把调用者 Agent 放进
    //   exec.agent，而 Agent.id 就是 SessionId。我原来少接一个参数，只能让模型手填，
    //   模型一忘就断链 —— 这条钉住「不许再退回去」。
    ok(
      'fishpal_send 的 execute 接了 exec 参数',
      /async execute\(args,\s*exec\)\s*\{[\s\S]{0,200}isPaired\(cfg\)/.test(src),
    );
    ok('会话 id 自动从 exec.agent.id 取', /exec\?\.agent\?\.id/.test(src));
    ok('显式 from_session 仍然优先于自动值', /args\.from_session[\s\S]{0,40}\|\|\s*execSid/.test(src));
    // ── 10. 自己发的瓶子绕回来必须拦住（2026-12-01 用户实测）──────────────
    //   上一版拿 mine.exchange.public 比 pkt.anon_pub —— 那是**两套身份**：
    //   bottle-key.json（单数、固定 bp_*）vs bottle-keys.json（复数、每瓶一把 bd_*）。
    //   真正发瓶子用后者，前者永远对不上，闸等于没装。
    //   现在改用 bottle-sent.json 里的 draft id 判。这三条钉住「不许退回去」。
    ok('绕回来判定用「我发过的瓶子清单」', /mySentDrafts/.test(src));
    ok('清单来自 bottle.loadSent(dir)', /bottle\s*\n?\s*\.loadSent\(dir\)|bottle\.loadSent\(dir\)/.test(src));
    ok('只拦 type === bottle，不误伤 bottle_reply', /pkt\.type === 'bottle' &&[\s\S]{0,160}mySentDrafts\.has/.test(src));
  }
} finally {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 清不掉临时目录不影响结果 */
  }
}

console.log(`结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
