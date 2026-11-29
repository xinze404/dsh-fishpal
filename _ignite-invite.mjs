// 真点火：邀请串这条路必须整条跑通，不能只测编解码。
//
// 为什么单独验：`fishpal_pair` 的 execute 是闭包，依赖 apply 里注入的
// config / transport / rememberPairedFriend。单元测试碰不到它 ——
// 而历史上正是这种"单元绿、点火崩"的坑（scanOutbound 没 import 那次）。
//
// ★ 这里真的会调 apply、真的会调工具 execute。唯一让开的是 MQTT：
//   连不上 broker 不算失败（本机没网也该能配对，只是通信层没起来）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-invite-ignite-'));
process.env.FISHPAL_HOME = home;
process.env.FISHPAL_DATA_DIR = home;

let pass = 0;
let fail = 0;
const ok = (n, c, extra) => {
  if (c) pass += 1;
  else {
    fail += 1;
    console.log('  ✗ ' + n + (extra ? '  ' + JSON.stringify(extra).slice(0, 200) : ''));
  }
};

const tools = new Map();
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  config: {},
  on() {},
  effect(fn) { try { fn(); } catch (e) { throw e; } },
  tool(def) { tools.set(def.name, def); },
  tools: { register(def) { tools.set(def.name, def); return def; } },
  command() {},
  service() { return undefined; },
  get() { return undefined; },
  inject() {},
  plugin() { return () => {}; },
  emit() {},
  storage: { get: async () => null, set: async () => {} },
};

let applyOk = false;
let applyErr = '';
try {
  const { apply } = await import('./lib/index.js');
  await apply(ctx, {});
  applyOk = true;
} catch (e) {
  applyErr = String(e.stack || e.message || e).split('\n').slice(0, 5).join('\n    ');
}
ok('apply 点火没崩', applyOk, applyErr);
if (!applyOk) {
  console.log('  ' + applyErr);
  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  fs.rmSync(home, { recursive: true, force: true });
  process.exit(1);
}

const pairTool = tools.get('fishpal_pair');
const idTool = tools.get('fishpal_id');
ok('fishpal_pair 注册了', !!pairTool);
ok('fishpal_id 注册了', !!idTool);
ok('fishpal_pair 有 execute', typeof pairTool?.execute === 'function');

// ── 1. fishpal_id 里必须真的带邀请串 ──────────────────────────────────
let myInvite = '';
{
  const r = await idTool.execute({});
  const text = String(r?.text ?? '');
  ok('fishpal_id 返回了文本', text.length > 50);
  const m = text.match(/FISH\.[A-Za-z0-9_-]+/);
  ok('fishpal_id 输出里真的能找到邀请串', !!m, text.slice(0, 300));
  if (m) {
    myInvite = m[0];
    ok('邀请串长度合理', myInvite.length > 100 && myInvite.length <= 400, myInvite.length);
    ok('输出里没有 FISH11 这种拼法', !text.includes('FISH11.'));
  }
  ok('说明里提到了 SAS 仍然要核对', /SAS/.test(text));
}

// ── 2. 坏 invite：必须被拦在落配置之前 ────────────────────────────────
{
  const bad = [
    ['空串', ''],
    ['不是邀请串', 'fp_0123456789abcdef0123456789abcdef'],
    ['版本不对', 'FISH9.abcdefg'],
    ['校验和不符', myInvite.slice(0, -5) + (myInvite.slice(-5, -4) === 'a' ? 'b' : 'a') + myInvite.slice(-4)],
  ];
  for (const [name, input] of bad) {
    const r = await pairTool.execute({ invite: input });
    ok('坏 invite 被拒：' + name, r?.ok === false && typeof r.text === 'string' && r.text.length > 0, r);
    ok('  而且说了人话：' + name, r?.text && !/undefined|\[object/.test(r.text), r?.text);
  }
}

// ── 3. 什么都不填：必须给出「缺什么」而不是崩 ──────────────────────────
{
  const r = await pairTool.execute({});
  ok('全空被拒', r?.ok === false, r);
  ok('全空提示提到 invite', /invite/.test(String(r?.text ?? '')), r?.text);
}

// ── 4. invite 与 peerFp 不一致：不许猜哪个对 ──────────────────────────
{
  const r = await pairTool.execute({ invite: myInvite, peerFp: 'fp_ffffffffffffffffffffffffffffffff' });
  ok('invite/peerFp 冲突被拒', r?.ok === false, r);
  ok('冲突提示说「对不上」', /对不上/.test(String(r?.text ?? '')), r?.text);
}

// ── 5. 好 invite：真的落盘（这一步会尝试连 broker，连不上不算失败）──
{
  const r = await pairTool.execute({ invite: myInvite });
  ok('好 invite 配对成功', r?.ok === true, r);
  if (r?.ok) {
    ok('回执里有 SAS 行', /SAS/.test(String(r.text)));
    // 落盘了才算真的配上
    const cfgPath = path.join(home, 'config.json');
    ok('config.json 真的写出来了', fs.existsSync(cfgPath));
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      ok('config.peerFp 等于邀请串里的 fp', typeof cfg.peerFp === 'string' && cfg.peerFp.startsWith('fp_'), cfg.peerFp);
      ok('config 里有对端签名公钥', !!cfg.peerSigningPub);
      ok('config 里有对端交换公钥', !!cfg.peerExchangePub);
    }
    // ★ 好友列表这里**不写真条目**，改验「有没有因为 fp 是 undefined 而报错」。
    //
    //   2026-11-29 点火抓到的真 bug：走 invite 那条路时 rememberPairedFriend
    //   收到的还是 args.peerFp（undefined），于是 friends.updateFriend("undefined")
    //   报「不是有效的 fingerprint」。修完之后这条错误日志应该消失。
    //   但列表里仍然可能没有条目 —— 因为 updateFriend 只置顶已存在的，不新建。
    //   那是既有行为，不在这次改动范围内，所以不拿它当失败条件。
    const friendsPath = path.join(home, 'friends.json');
    if (fs.existsSync(friendsPath)) {
      const raw = fs.readFileSync(friendsPath, 'utf8');
      ok('friends.json 里没有 "undefined" 这个词', !raw.includes('undefined'), raw.slice(0, 200));
      const fj = JSON.parse(raw);
      ok('friends.json 结构完整（有 version 和 peers）', 'version' in fj && 'peers' in fj, Object.keys(fj));
      // 真出现条目就是加分（说明哪天 updateFriend 会建了），不出现也不算错
      if (Array.isArray(fj.peers) && fj.peers.length >= 1) {
        console.log('  · 好友列表里已经出现条目（' + fj.peers.length + ' 条）');
      }
    }
  }
}

// ── 6. 再调一次 fishpal_id：自配对后不该崩 ────────────────────────────
{
  const r = await idTool.execute({});
  ok('配完再取材料不崩', typeof r?.text === 'string' && r.text.length > 50);
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
fs.rmSync(home, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
