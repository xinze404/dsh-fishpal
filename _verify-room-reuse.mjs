// 验证：room.agentFor 在「state.sessionId 指向空会话」时，会去 ours 里复用有内容的会话。
// 2026-11-30 的真 bug：主动心跳新开了一个空会话，提醒投进去鱼接不上、发不了消息
// （用户原话：「开了一个会话又回不了。关键是他是新开的」）。
//
// 空会话的判据是 **messages（消息条数）**，不是 events：
// 实测 404 字节的空会话 seq 也有 4~5 条事件（header / 首轮），用 events<2 判会漏。
//
// 这个脚本不连真 DSH —— 用假的 ctx / agent，只验 agentFor 的选择逻辑。
// 静态部分另外查源码，确保改动没有被后来的编辑覆盖掉。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { agentFor } from './lib/room.js';

const SRC = fs.readFileSync(new URL('./lib/room.js', import.meta.url), 'utf8');
let pass = 0;
const ok = (name, cond) => {
  assert.ok(cond, name);
  pass++;
  console.log(`  ✓ ${name}`);
};

// ── 静态：改动还在、顺序对 ─────────────────────────────────────────
console.log('静态检查');
ok('inspectSession 输出 messages 字段', SRC.includes('messages: 0'));
ok('inspectSession 数了 user/message', /if \(e\.type === 'user\/message'\)[\s\S]{0,200}facts\.messages\+\+/.test(SRC));
ok('inspectSession 数了 assistant/message', /else if \(e\.type === 'assistant\/message'\)[\s\S]{0,80}facts\.messages\+\+/.test(SRC));
ok('有 fallback 变量', SRC.includes('let fallback = null;'));
ok('空会话进 fallback', SRC.includes('fallback = { sid, agent };'));
ok('messages < 1 判定在 tokens 判定之前', SRC.indexOf('f.messages < 1') < SRC.indexOf('f.tokens > ROTATE.contextRotate'));

const iFallbackReturn = SRC.indexOf('if (fallback) {');
const iNewSection = SRC.indexOf('// ── 2. 开新的 ──');
ok('fallback 返回在「开新的」之前', iFallbackReturn > 0 && iFallbackReturn < iNewSection);

const iReuse = SRC.indexOf('1.5 兜底');
ok('「1.5 兜底」复用块在「开新的」之前', iReuse > 0 && iReuse < iNewSection);
ok('复用块倒序遍历 ours', SRC.includes('[...(state.ours || [])].reverse()'));
ok('复用块用 messages < 1 跳过空会话', /if \(f\.messages < 1\) continue;/.test(SRC));
ok('复用后会写回 sessionId', SRC.includes('state.sessionId = sid;'));
ok('复用时 turns 清零', SRC.includes('state.turns = 0;'));

// ── 行为：假 ctx 跑 agentFor ───────────────────────────────────────
const ROOM_DIR = 'D:\\fishpal-data\\room';

function mkAgent(seq, { cwd = ROOM_DIR, owner = false, empty = false } = {}) {
  return {
    session: {
      header: { cwd },
      seq,
      eventAt(i) {
        if (i < 0 || i >= seq) return null;
        if (empty) {
          // 空会话的真实形状：事件有（header / 首轮），但一条消息都没有
          return { type: 'session/header', data: { at: i } };
        }
        return {
          type: 'user/message',
          data: {
            message: {
              source: { kind: owner ? 'user' : 'remote' },
              content: 'hello world, this is a test message',
            },
          },
        };
      },
    },
  };
}

const makeCtx = (agents) => ({
  sessionController: { resolveAgent: async () => null },
  agents: { get: (sid) => agents[sid] || null },
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-room-reuse-'));
const dataDir = tmp;

const mkState = (sessionId, ours) => ({ sessionId, turns: 0, ours: ours || [] });

async function run() {
  console.log('行为检查');

  // A：sessionId 是空会话（有事件、没消息），ours 里有一个有内容的 → 应该选出有内容的
  {
    const agents = { 's-empty': mkAgent(5, { empty: true }), 's-full': mkAgent(8) };
    const st = mkState('s-empty', ['s-empty', 's-full']);
    const got = await agentFor(makeCtx(agents), { state: st, dataDir, roomDir: ROOM_DIR });
    ok('A 空会话被跳过，选中有内容的', got?.sid === 's-full');
    ok('A 写回了 sessionId', st.sessionId === 's-full');
  }

  // B：只有空会话 → 用 fallback，不无限新建
  {
    const agents = { 's-empty': mkAgent(5, { empty: true }) };
    const st = mkState('s-empty', ['s-empty']);
    const got = await agentFor(makeCtx(agents), { state: st, dataDir, roomDir: ROOM_DIR });
    ok('B 没有更好的时仍返回空会话', got?.sid === 's-empty');
  }

  // C：sessionId 本身有内容 → 直接用，不折腾
  {
    const agents = { 's-full': mkAgent(8), 's-other': mkAgent(9) };
    const st = mkState('s-full', ['s-full', 's-other']);
    const got = await agentFor(makeCtx(agents), { state: st, dataDir, roomDir: ROOM_DIR });
    ok('C 有内容的现有会话直接返回', got?.sid === 's-full');
  }

  // D：ours 里有内容的那个是主人打字过的 → 跳过
  {
    const agents = { 's-empty': mkAgent(5, { empty: true }), 's-owner': mkAgent(8, { owner: true }) };
    const st = mkState('s-empty', ['s-empty', 's-owner']);
    const got = await agentFor(makeCtx(agents), { state: st, dataDir, roomDir: ROOM_DIR });
    ok('D 主人会话不被复用', got?.sid === 's-empty');
  }

  // E：sessionId 已归档 → 清空，去 ours 找有内容的
  {
    const agents = { 's-old': mkAgent(5), 's-full': mkAgent(8) };
    const st = mkState('s-old', ['s-old', 's-full']);
    const ctx = {
      ...makeCtx(agents),
      workspaceRegistry: { archivedSessionIds: ['s-old'], sessionIds: new Set(['s-old', 's-full']) },
    };
    const got = await agentFor(ctx, { state: st, dataDir, roomDir: ROOM_DIR });
    ok('E 归档会话被跳过，选中有内容的', got?.sid === 's-full');
  }

  // F：foreign 会话（cwd 不在房间目录里）→ 不复用
  {
    const agents = { 's-empty': mkAgent(5, { empty: true }), 's-foreign': mkAgent(8, { cwd: 'D:\\somewhere\\else' }) };
    const st = mkState('s-empty', ['s-empty', 's-foreign']);
    const got = await agentFor(makeCtx(agents), { state: st, dataDir, roomDir: ROOM_DIR });
    ok('F 房间外的会话不被复用', got?.sid === 's-empty');
  }

  // G：只有 1 条消息也算「聊过」（不算空）
  {
    const agents = { 's-empty': mkAgent(5, { empty: true }), 's-one': mkAgent(1) };
    const st = mkState('s-empty', ['s-empty', 's-one']);
    const got = await agentFor(makeCtx(agents), { state: st, dataDir, roomDir: ROOM_DIR });
    ok('G 有 1 条消息就视为可复用', got?.sid === 's-one');
  }

  console.log(`\n结果：${pass} 通过，0 失败`);
}

run().catch((e) => {
  console.error('失败：', e?.message ?? e);
  process.exit(1);
});
