/**
 * 2026-11-29 · 验收：打回意见不许为了它新建会话。
 *
 * 用户的原话：「（漂流瓶打回、隐私清单打回）都新开一个会话，这样太多次了。」
 *
 * ★ 这次能真跑 —— `room.agentFor()` 是导出的纯函数，不用 apply、不用 mock 整套启动链。
 *   上一轮验 inject 时栽在「room 启动依赖链太长」上，这次换个切面就绕开了。
 *
 * 三条：
 *   ① 没有现成会话 + allowNew:false → 返回 null（安静跳过，不建）
 *   ② 没有现成会话 + allowNew:true  → 它会去建（证明闸门是这条，不是别的）
 *   ③ 有现成会话 + allowNew:false → 照样复用（闸门只拦「新建」，不拦「使用」）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-noNew-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-noNew-data-'));
process.env.FISHPAL_HOME = home;
process.env.FISHPAL_DATA_DIR = data;

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? '  → ' + detail : ''}`);
  }
}

const room = await import('./lib/room.js');

const ROOM_DIR = path.join(data, 'room');

/** 一个「房间在场」的 agent（能被 resolveAgent 找到、能过 inspectSession 的两道闸） */
function mkAgent(sid) {
  return {
    session: {
      id: sid,
      events: [],
      messages: [],
      cwd: ROOM_DIR,
    },
    cwd: ROOM_DIR,
    followup() {},
    inject() {},
    steer() {},
  };
}

function mkCtx({ withAgent = false } = {}) {
  const agent = withAgent ? mkAgent('session-room-exist') : null;
  return {
    // ★ hasHost 只认会话控制器
    sessionController: {
      create: async () => ({ sessionId: 'session-should-not-be-created' }),
      rename: () => {},
    },
    agents: {
      on() {},
      get: () => agent,
      list: () => (agent ? [agent] : []),
      create: () => agent,
    },
    workspaceRegistry: {
      list: () => [],
      // ★ 只要 allowNew 没拦住，它就会调到这里 —— 用一个标记证明「它本来要建」
      create: async () => {
        throw new Error('SHOULD_NOT_REACH_HERE');
      },
    },
    config: {},
    on() {},
  };
}

const log = { info() {}, warn() {}, error() {}, debug() {} };
const baseOpts = { dataDir: data, roomDir: ROOM_DIR, title: '鱼和鱼 · 社交', log };

console.log('=== 打回不许新建会话 ===\n');

/* ① 没有现成会话 + allowNew:false → 必须返回 null */
{
  const ctx = mkCtx({ withAgent: false });
  let r;
  let threw = null;
  try {
    r = await room.agentFor(ctx, { ...baseOpts, state: { sessionId: null }, allowNew: false });
  } catch (e) {
    threw = e;
  }
  ok(
    '没有现成会话 + allowNew:false → 返回 null（安静跳过）',
    threw === null && r === null,
    threw ? '抛错了：' + threw.message : '返回：' + JSON.stringify(r)
  );
}

/* ② 没有现成会话 + allowNew:true → 它会去建（撞到我们埋的雷，说明闸门确实在这） */
{
  const ctx = mkCtx({ withAgent: false });
  let msg = '';
  try {
    await room.agentFor(ctx, { ...baseOpts, state: { sessionId: null }, allowNew: true });
  } catch (e) {
    msg = String(e?.message ?? e);
  }
  ok(
    '没有现成会话 + allowNew:true → 它会去建（证明闸门是这条）',
    /SHOULD_NOT_REACH_HERE|开不了鱼和鱼工作区/.test(msg),
    '实际错误：' + (msg || '（没抛错，可能真建了）')
  );
}

/* ③ 有现成会话 + allowNew:false → 照样复用 */
{
  const ctx = mkCtx({ withAgent: true });
  let r;
  let threw = null;
  try {
    r = await room.agentFor(ctx, {
      ...baseOpts,
      state: { sessionId: 'session-room-exist', turns: 0 },
      allowNew: false,
    });
  } catch (e) {
    threw = e;
  }
  ok(
    '有现成会话 + allowNew:false → 照样复用（闸门不拦「用」，只拦「建」）',
    threw === null && r?.sid === 'session-room-exist',
    threw ? '抛错了：' + threw.message : '返回：' + JSON.stringify(r && { sid: r.sid })
  );
}

console.log('\n────────────────────────────');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail) {
  console.log('\n失败明细：');
  for (const f of failures) console.log(`  · ${f.name}\n    ${f.detail}`);
  process.exitCode = 1;
}

try {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
} catch {
  /* ignore */
}
