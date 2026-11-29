/**
 * 出站闸门自测（规格 10.1-10.6）。
 *
 * 重点验六件事：
 *   ① 关掉主动闲聊时，**只拦主动、放过应答**（这是最容易做成"把聊天掐死"的地方）
 *   ② 配额滑窗：5 分钟 5 条，第 6 条进排队，队列满进死信
 *   ③ 排队超时进死信，不静默丢
 *   ④ 近重复 / 改几个字重复说，要被归一化后抓到
 *   ⑤ 软提醒**不拦**，硬熔断要"超线 + 没进展"两条都满足
 *   ⑥ 往返按"一来一回"算，单向连发不累计
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TMP = path.join(os.tmpdir(), 'fishpal-loop-test-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;

const L = await import('./lib/loop.js');

let pass = 0;
let fail = 0;
const ok = (cond, label, extra) => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
  }
};

function fresh() {
  try {
    fs.unlinkSync(L.STATE_FILE);
  } catch {}
}
const st = () => L.loadState();

const CFG_ON = { loop: { proactiveChat: true } };
const CFG_OFF = { loop: { proactiveChat: false } };

const FP = 'fp_' + 'a'.repeat(32);

// ── ① 归一化与相似度 ──────────────────────────────────────────────────────
ok(L.normalize('你好啊，今天天气真好！！') === L.normalize('你好 今天天气真好'), '归一化去掉标点空白和语气词');
ok(L.similarity('今天天气真好', '今天天气真好') === 1, '同一句相似度 = 1');
ok(L.similarity('今天天气真好', '明天天气真好') > 0.6, '改一个字仍然很像（二元组 Jaccard 约 0.67）');
ok(L.similarity('今天天气真好', '我们聊点别的吧') < 0.3, '完全不同的话相似度低');

// ── ② 纯附和 / 无新信息 ───────────────────────────────────────────────────
ok(L.isPureAck('嗯') === true, '「嗯」是纯附和');
ok(L.isPureAck('收到！') === true, '「收到！」是纯附和');
ok(L.isPureAck('好的好的') === true, '「好的好的」是纯附和');
ok(L.isPureAck('我想了一下，这个问题应该这么解') === false, '有内容的不算纯附和');
ok(L.isEmojiOnly('👍👍') === true, '纯表情');
ok(L.isEmojiOnly('哈哈👍') === false, '有字的不算纯表情');
ok(L.hasNewInfo({ text: '好' }) === false, '纯 ack → 没新信息');
ok(L.hasNewInfo({ text: '我跟你说个事，今天遇到一件挺特别的事' }) === true, '有内容 → 有新信息');
ok(
  L.hasNewInfo({ text: '今天天气真好', prevOutbound: ['今天天气真好'] }) === false,
  '★ 重复本机刚说过的 → 算没新信息',
);

// ── ③ 全局只读 ────────────────────────────────────────────────────────────
{
  fresh();
  L.setReadonly(true);
  const r = L.checkOutbound({ cfg: CFG_ON, peerFp: FP, type: 'question', text: 'x' });
  ok(r.allow === false && r.code === 'E_READONLY_MODE', '只读模式拦全部出站（连 question 也拦）', r);
  L.setReadonly(false);
}

// ── ④ 主动闲聊开关：只拦主动，放过应答 ────────────────────────────────────
{
  fresh();
  const a = L.checkOutbound({ cfg: CFG_OFF, peerFp: FP, type: 'chat', text: '你好呀', isReply: false });
  ok(a.allow === false && a.code === 'E_PROACTIVE_OFF', '★ proactiveChat 关 → 主动 chat 被拦', a);

  const b = L.checkOutbound({ cfg: CFG_OFF, peerFp: FP, type: 'chat', text: '我回你一句', isReply: true });
  ok(b.allow === true, '★ proactiveChat 关 → 被动应答**放行**（第一版漏了这个，会把聊天掐死）', b);

  const c = L.checkOutbound({ cfg: CFG_OFF, peerFp: FP, type: 'question', text: '问个问题' });
  ok(c.allow === true, 'question 是高优先级，不受主动闲聊开关限制', c);

  const d = L.checkOutbound({ cfg: CFG_ON, peerFp: FP, type: 'chat', text: '打开后就能主动聊', isReply: false });
  ok(d.allow === true, 'proactiveChat 开 → 主动 chat 放行', d);
}

// ── ⑤ 配额滑窗：5 条之后排队 ─────────────────────────────────────────────
{
  fresh();
  const now = Date.now();
  for (let i = 0; i < 5; i += 1) {
    const r = L.checkOutbound({ cfg: CFG_ON, peerFp: FP, type: 'chat', text: `第${i}条有内容的消息`, now });
    ok(r.allow === true, `第 ${i + 1} 条放行`, r);
    L.noteOutbound({ peerFp: FP, type: 'chat', text: `第${i}条有内容的消息`, now });
  }
  const sixth = L.checkOutbound({ cfg: CFG_ON, peerFp: FP, type: 'chat', text: '第6条要排队了', now });
  ok(sixth.allow === false && sixth.code === 'E_QUOTA_QUEUED', '★ 第 6 条进排队', sixth);
  ok(sixth.queueLen === 1, '队列里有 1 条', sixth.queueLen);

  // 5 分钟后再发，窗口空出来了
  const later = now + 301 * 1000;
  const after = L.checkOutbound({ cfg: CFG_ON, peerFp: FP, type: 'chat', text: '过了五分钟又能发', now: later });
  ok(after.allow === true, '滑窗过了就能再发', after);
}

// ── ⑥ 队列满 → 死信 ──────────────────────────────────────────────────────
{
  fresh();
  const now = Date.now();
  for (let i = 0; i < 5; i += 1) L.noteOutbound({ peerFp: FP, type: 'chat', text: `w${i}`, now });

  let last = null;
  for (let i = 0; i < 8; i += 1) {
    last = L.checkOutbound({ cfg: CFG_ON, peerFp: FP, type: 'chat', text: `排队第${i}条`, now });
    ok(last.code === 'E_QUOTA_QUEUED', `队列第 ${i + 1} 条能排上`, last.code);
  }
  const over = L.checkOutbound({ cfg: CFG_ON, peerFp: FP, type: 'chat', text: '第9条队列满了', now });
  ok(over.allow === false && over.code === 'E_DEAD_LETTER', '★ 队列满（8 条）→ 第 9 条进死信', over);
  const dead = L.listDead({ peerFp: FP });
  ok(dead.length === 1 && dead[0].text === '第9条队列满了', '死信里存了原文（不静默丢）', dead.length);
}

// ── ⑦ 排队超时 → 死信 ────────────────────────────────────────────────────
{
  fresh();
  const now = Date.now();
  for (let i = 0; i < 5; i += 1) L.noteOutbound({ peerFp: FP, type: 'chat', text: `w${i}`, now });
  L.checkOutbound({ cfg: CFG_ON, peerFp: FP, type: 'chat', text: '这条会超时', now });

  const swept = L.sweepQueue({ peerFp: FP, now: now + 121 * 1000 });
  ok(swept.moved === 1, '★ 排 2 分钟后超时，进死信', swept);
  ok(swept.queueLen === 0, '队列清空', swept.queueLen);
  const dead = L.listDead({ peerFp: FP });
  ok(dead.length === 1 && /超时/.test(dead[0].reason), '死信原因写明超时', dead[0]?.reason);
}

// ── ⑧ 近重复检测（含"改几个字重复说"）───────────────────────────────────
{
  fresh();
  L.noteOutbound({ peerFp: FP, type: 'chat', text: '我觉得这个方案挺不错的，可以先试试看' });

  const same = L.checkOutbound({
    cfg: CFG_ON,
    peerFp: FP,
    type: 'chat',
    text: '我觉得这个方案挺不错的，可以先试试看',
  });
  ok(same.code === 'E_LOOP_DETECTED', '原句重发 → 判为原地打转', same.code);

  const tweaked = L.checkOutbound({
    cfg: CFG_ON,
    peerFp: FP,
    type: 'chat',
    text: '我觉得这个方案挺不错的啊，可以先试试看！',
  });
  ok(tweaked.code === 'E_LOOP_DETECTED', '★ 加了语气词和标点的"重复说" → 也被抓到（归一化生效）', tweaked.code);

  const different = L.checkOutbound({
    cfg: CFG_ON,
    peerFp: FP,
    type: 'chat',
    text: '不过我刚想到另一个问题，那个接口的幂等性可能没处理',
  });
  ok(different.allow === true, '真的说了新东西 → 放行', different);
}

// ── ⑨ 软提醒不拦 ─────────────────────────────────────────────────────────
{
  fresh();
  // ★ 把配额调大：这组测的是软提醒，不让配额先把它拦掉
  const CFG = { loop: { proactiveChat: true, quotaMax: 100 } };
  // 陌生人软线 6
  for (let i = 0; i < 6; i += 1) {
    L.noteInbound({ peerFp: FP, type: 'chat' });
    L.noteOutbound({ peerFp: FP, type: 'chat', text: `第${i}轮各不相同的实质内容 ${i}` });
  }
  const r = L.checkOutbound({
    cfg: CFG,
    peerFp: FP,
    type: 'chat',
    text: '再发一条有新内容的消息',
    trustLevel: 'stranger',
  });
  ok(r.allow === true, '★ 软提醒线到了**仍然放行**（只提示不打断）', r);
  ok(r.level === 'soft', '级别是 soft', r.level);
  ok(/6 轮/.test(r.reason || ''), '提示里说了轮数', r.reason);

  // ★ 2026-11-27 新增：到线之后**每次都提醒**，不是只提一次。
  //   旧实现只在第一次置 softWarned 时给 reason，之后静默 —— 鱼再想发就看不见轮次了。
  const again = L.checkOutbound({
    cfg: CFG,
    peerFp: FP,
    type: 'chat',
    text: '又一条新内容，轮次没变',
    trustLevel: 'stranger',
  });
  ok(again.level === 'soft', '★ 第二次调用**仍然**是 soft（不是只提醒一次）', again.level);
  ok(/6 轮/.test(again.reason || ''), '第二次仍然带轮数', again.reason);
  ok(again.roundTrips === 6, '返回值常驻 roundTrips', again.roundTrips);
  ok(again.softLine === 6, '返回值常驻 softLine', again.softLine);
  ok(again.hardLine === 8, '返回值常驻 hardLine', again.hardLine);
}

// ── ⑨b 没到软线时不打扰 ─────────────────────────────────────────────────
{
  fresh();
  const CFG = { loop: { proactiveChat: true, quotaMax: 100 } };
  L.noteInbound({ peerFp: FP, type: 'chat' });
  L.noteOutbound({ peerFp: FP, type: 'chat', text: '第一轮，有实质内容' });
  const r = L.checkOutbound({
    cfg: CFG,
    peerFp: FP,
    type: 'chat',
    text: '第二轮，内容也不一样',
    trustLevel: 'stranger',
  });
  ok(r.level === 'ok', '没到软线 → level 是 ok', r.level);
  ok(!r.reason, '没到软线 → 不塞提示', r.reason);
  ok(r.roundTrips === 1, '没到软线也带 roundTrips', r.roundTrips);
}

// ── ⑩ 硬熔断：超线 + 无进展才触发 ─────────────────────────────────────────
{
  fresh();
  const CFG = { loop: { proactiveChat: true, quotaMax: 100 } };
  // 陌生人硬线 8。造 9 轮，但内容是**不同**的 → 不该触发
  for (let i = 0; i < 9; i += 1) {
    L.noteInbound({ peerFp: FP, type: 'chat' });
    L.noteOutbound({ peerFp: FP, type: 'chat', text: `这是第 ${i} 条完全不一样的内容，讲的是第${i}件事` });
  }
  const r1 = L.checkOutbound({ cfg: CFG, peerFp: FP, type: 'chat', text: '继续讲第十件不一样的事', trustLevel: 'stranger' });
  ok(r1.allow === true, '★ 超线但每轮都有新内容 → **不熔断**（规格：轮数本身不是停聊理由）', r1);

  // 再造一段"原地打转"：连续几条几乎一样
  fresh();
  const CFG2 = { loop: { proactiveChat: true, quotaMax: 100 } };
  for (let i = 0; i < 10; i += 1) {
    L.noteInbound({ peerFp: FP, type: 'chat' });
    L.noteOutbound({ peerFp: FP, type: 'chat', text: '在的', now: Date.now() + i });
  }
  const r2 = L.checkOutbound({ cfg: CFG2, peerFp: FP, type: 'chat', text: '在的在的', trustLevel: 'stranger' });
  // 注意：`在的` 归一化后几乎一样，可能先命中近重复；只要不是放行就行
  ok(r2.allow === false, '★ 超线 + 原地打转 → 拦下（近重复或熔断，都算对）', r2.code);
}

// ── ⑪ 冷却：冷却中拦，手动解除后恢复 ─────────────────────────────────────
{
  fresh();
  const now = Date.now();
  // 直接造一个冷却
  const s = L.loadState();
  s.peers[FP] = {
    ...(s.peers[FP] || {}),
    roundTrips: 99,
    cooldownUntil: now + 1800 * 1000,
  };
  L.saveState(s);

  const r = L.checkOutbound({ cfg: CFG_ON, peerFp: FP, type: 'chat', text: '冷却中还想发', now });
  ok(r.allow === false && r.code === 'E_LOOP_COOLING', '冷却中拦下', r.code);
  ok(r.cooldownLeftSec > 1700, '报剩余秒数', r.cooldownLeftSec);

  L.clearCooldown({ peerFp: FP });
  const r2 = L.checkOutbound({ cfg: CFG_ON, peerFp: FP, type: 'chat', text: '解除后可以聊了', now });
  ok(r2.allow === true, '★ 手动解除冷却后恢复', r2);
  ok(L.report({ cfg: CFG_ON, peerFp: FP }).roundTrips === 0, '解除时轮次清零', L.report({ cfg: CFG_ON, peerFp: FP }).roundTrips);
}

// ── ⑫ 往返轮次口径 ────────────────────────────────────────────────────────
{
  fresh();
  L.noteOutbound({ peerFp: FP, type: 'chat', text: '单向连发第一条' });
  L.noteOutbound({ peerFp: FP, type: 'chat', text: '单向连发第二条' });
  let rep = L.report({ cfg: CFG_ON, peerFp: FP });
  ok(rep.roundTrips === 0, '★ 单向连发不累计轮次', rep.roundTrips);

  L.noteInbound({ peerFp: FP, type: 'chat' });
  rep = L.report({ cfg: CFG_ON, peerFp: FP });
  ok(rep.roundTrips === 1, '对端回一条 → 记 1 轮', rep.roundTrips);

  L.noteInbound({ peerFp: FP, type: 'ack' });
  rep = L.report({ cfg: CFG_ON, peerFp: FP });
  ok(rep.roundTrips === 1, 'ack 不计轮次', rep.roundTrips);

  L.noteInbound({ peerFp: FP, type: 'handoff_result' });
  rep = L.report({ cfg: CFG_ON, peerFp: FP });
  ok(rep.roundTrips === 1, 'handoff_result 不计轮次', rep.roundTrips);
}

// ── ⑬ 按 peer 隔离 ───────────────────────────────────────────────────────
{
  fresh();
  const FP2 = 'fp_' + 'b'.repeat(32);
  for (let i = 0; i < 5; i += 1) L.noteOutbound({ peerFp: FP, type: 'chat', text: `a${i}`, now: Date.now() });
  const other = L.checkOutbound({ cfg: CFG_ON, peerFp: FP2, type: 'chat', text: '另一个人不受影响' });
  ok(other.allow === true, '★ A 聊满不影响 B（按 peer 隔离）', other);
}

// ── ⑭ 死信可清空 ────────────────────────────────────────────────────────
{
  fresh();
  const s = L.loadState();
  s.peers[FP] = { ...(s.peers[FP] || {}), dead: [{ id: 'd1', text: 'x', reason: 'r' }] };
  L.saveState(s);
  ok(L.listDead({ peerFp: FP }).length === 1, '死信读得到');
  ok(L.clearDead({ peerFp: FP }) === 1, '清空返回条数');
  ok(L.listDead({ peerFp: FP }).length === 0, '清空后为空');
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
console.log('临时目录：' + TMP);
process.exit(fail ? 1 : 0);
