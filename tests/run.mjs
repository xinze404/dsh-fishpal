/**
 * npm test 的总入口。
 *
 * 规格 15.6 第一条就是「npm test 全绿」—— 之前九个自测文件散在根目录、
 * package.json 里连 scripts 都没有，别人 clone 下来不知道该跑什么。
 *
 * 这里只做一件事：依次跑那九个文件，汇总通过/失败，有失败就退出码非 0。
 * 每个文件自己管自己的 FISHPAL_HOME 隔离，这里不插手。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

// ★ 跑之前先确认依赖装没装。
//
// 没装就直接跑的话，实测是这样：12 个套件里 11 个绿、_selftest-guard 红一条
// （它 import 的 transport.js 要 mqtt），报错是英文的
// "Cannot find package 'mqtt'"。第一次上手的人看到「344 通过 1 失败」，
// 只会以为这个包本身是坏的，不会想到是自己漏了 npm install。
//
// 所以这里先探一下，用中文把该干的事说出来。
try {
  await import('mqtt');
} catch {
  console.log('还差一个依赖没装：mqtt（传输层要用）。');
  console.log('');
  console.log('先在当前目录装一下，装完再跑测试：');
  console.log('');
  console.log('  npm install');
  console.log('  npm test');
  console.log('');
  console.log('（这一步不需要联网注册任何账号，只是从 npm 拉一个开源库。）');
  process.exit(1);
}

/**
 * 沙箱探测：这台机器能不能捕获子进程的输出。
 *
 * ★ 为什么要探（2026-11-28，别人在自己机器上跑出来的）：
 *   Windows 的 DSH 沙箱（以及 Linux 的同类）会挡**命名管道**。而
 *   `spawnSync(..., { stdio: ['ignore','pipe','pipe'] })` 拿输出靠的就是管道 ——
 *   被挡之后表现为：退出码 null、stdout 和 stderr 都是 null、一个字都没有。
 *   **看着像测试全崩了，其实是捕获方式不被允许。**
 *
 * ★ 所以先跑一个最小子进程试一次，能用管道就用管道（能拿到「N 通过 M 失败」），
 *   不能用就退回 `stdio: 'inherit'`（输出直接打到终端，只能看退出码）。
 *   两条路都算有效验收，只是第二批数字看不见。
 */
function probePipe() {
  // 环境变量能强制走直通 —— 这样在没有沙箱的机器上也能验证那条降级路径。
  if (process.env.FISHPAL_TEST_PLAIN === '1') return false;
  try {
    const r = spawnSync(process.execPath, ['-e', 'process.stdout.write("PIPE_OK")'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    });
    return !r.error && typeof r.stdout === 'string' && r.stdout.includes('PIPE_OK');
  } catch {
    return false;
  }
}

const canPipe = probePipe();
if (!canPipe) {
  console.log('');
  console.log('⚠️  这台机器的沙箱不允许捕获子进程输出（命名管道被挡）。');
  console.log('   退回直通模式：每套件直接跑，只按退出码判断，汇总数字会少。');
  console.log('   想过一遍有数字的版本，就在允许管道的环境里跑，或者逐个跑。');
  console.log('');
}

const SUITES = [
  '_run-selftest.mjs',
  '_run-selftest-v07.mjs',
  '_selftest-budget.mjs',
  '_selftest-guard.mjs',
  '_selftest-localserver.mjs',
  '_selftest-loop.mjs',
  '_selftest-pair.mjs',
  '_selftest-privacy.mjs',
  '_selftest-client.mjs',
  '_selftest-config-pack.mjs',
  '_selftest-invite.mjs',
  '_selftest-memory-adapter.mjs',
  '_verify-room-reuse.mjs',
  '_verify-bottle-wake.mjs',
  '_verify-favorite-fix.mjs',
  '_verify-bottle-route.mjs',
  '_verify-bottle-ui-data.mjs',
  '_verify-global-panel.mjs',
  '_verify-presence.mjs',
  // 2026-12-01 漂流瓶收藏馆（一条 = 瓶子 + 回信，可收藏 / 删一条 / 全删保留收藏）
  '_verify-history-ui.mjs',
  '_verify-history-api.mjs',
  // 2026-12-01 重启前检查抓到的 5 个边界问题（坏文件留档 / 正文截断 / 收藏塞满不骗 ok / 超 200 条要说 / at=0）
  '_verify-history-safety.mjs',
  // 2026-12-01 两个展览馆的语义钉子：我丢的瓶子被回信**不许**覆盖（曾经真覆盖过）、
  // 收的/丢的不许串、清一个馆不许带走另一个
  '_verify-history-two-halls.mjs',
  // 2026-12-01 字符闸门：字符类 17 项 + 屏蔽表 11 项
  '_selftest-charset.mjs',
  // 2026-12-01 屏蔽词设置页 API：追加 / 清空 / 令牌 / 空内容 / 超长 / 返回体不含词
  '_verify-wordfilter-api.mjs',
  // 2026-12-01 多好友分辨：投递包裹带备注名（引号必须转义）+ 全局设置那道门真的能开
  '_verify-peer-name.mjs',
  // ★ 2026-12-08（0.10.4）：插件本体不再因一个依赖 during import 整个加载失败
  'tests/c5-cjs-compat.mjs',
  // ★ 2026-12-08（0.10.4）：多好友 outbox / acked 分文件，互不覆盖 + 手动重发基础
  'tests/c6-ack-multipeer.mjs',
  // e2e: bottle round-trip (offline, no network). Two independent identities:
  // A drafts+approves -> B verifies (sig/PoW/time-window/tamper) -> B replies -> A has the key.
  // Fills the gap "unit tests cover parts, nobody tested the whole delivery chain".
  // The live step (subscribe pool + real publish) is tests/e2e-pool-live.mjs, manual only.
  'tests/e2e-bottle.mjs', 'tests/e2e-bottle-loop.mjs',
  'tests/e2e-approve-await.mjs',
  // ★ 2026-12-02：两台模拟机走完整链路（配对→确认码→加密收发→篡改→注入→ack→限流）。
  //   用的是生产代码 peer.send/receive，只有 MQTT 那一跳换成了内存管道。
  'tests/e2e-sim.mjs',
  'tests/e2e-sign-in-body.mjs',
  'tests/e2e-review-room.mjs',
  // ★ 2026-12-01：这个列表是**手写的**，新测试文件不会自己进来。
  //   我写完 bottle-loop-storm 跑全量，合计还是 751 —— 说明它压根没被执行。
  //   「写进 tests/ 目录」不等于「被 npm test 跑到」，这两件事不一样。
  //   以后新增测试，记得同时加到这里。
  'tests/bottle-loop-storm.mjs',
  'tests/delivery-map.mjs',
  // ★ 2026-12-04（A3）：没带 thread_id 的入站消息先反查归属，找不到才 bg。
  //   这套盯的是「路口修好了没人接线」那类 bug —— router.routeInbound 写完了
  //   但 index.js 一次没调用过。两边（router / delivery-map）都有人看着。
  'tests/a3-routing.mjs',
  // ★ 2026-12-04（A4）：待回答的问题清单。一半断言在测「销账」——
  //   只记不销的表几天后就会堆满答过的，比没有表更糟。
  'tests/a4-questions.mjs',
  // ★ 2026-12-04（B5/B6）：thread_id 形状三档 + reply_to 在实际路由里优先。
  //   其中「session-* 仍然能路由」那条是**故意的护栏** —— 谁把形状改成一刀切，
  //   它第一个红。线上真数据就是 session-<uuid>，一刀切会断掉每一条现存路由。
  'tests/b5-b6-thread.mjs',
  // ★ 2026-12-04（B7/B8）：thread 静默 24h 自动过期；归档 thread 来信进 unroutable。
  //   「一个回执都没发」那条单独列出来 —— 现在天然成立，但以后谁给 routeInbound
  //   加一行 sendReceipt，它会立刻红。
  'tests/b7-b8-expiry.mjs',
  // ★ 2026-12-04（D1）：传输层五状态机。只测纯函数 nextState ——
  //   transport 一造出来就真去连网，测试里没法在里面验状态。
  //   但转移规则只有一份（nextState），闭包那份只是把四个布尔递进去。
  'tests/c1-mailbox.mjs',
  'tests/c2-qos.mjs',
  'tests/c3-recipient.mjs',
  'tests/c4-broker.mjs',
  'tests/d1-state.mjs',
  // ★ 2026-12-04（E1/E2/E4/E5）：待确认队列的上限、超时、放弃、落盘。
  //   边界值专测：塞 300 条只留 200、正好 64 KiB 收不收、正好 30 分钟过不过期。
  'tests/e1-outbox.mjs',
  // ★ 2026-12-04（G1）：配置体检。读坏了要说得清哪里坏，不许静默变 undefined。
  'tests/g1-config.mjs',
  // ★ 2026-12-04（G2）：外部输入白名单。fp_ 必须 32 hex，id 有长度上限。
  'tests/g2-input.mjs',
  // ★ 2026-12-04（X3）：属性测试。不管输入怎么乱来，outbox 的六条不变式都成立。
  'tests/x3-property.mjs',
  // ★ 2026-12-04（X1）：0 覆盖文件的补测，入站清洗的阈值和 blocked 行为。
  'tests/x1-charfilter.mjs',
  // ★ 2026-12-04（H1）：回信昵称方案 C —— 发送方自带的 fromName 优先，按外部输入收。
  'tests/h1-nick.mjs',
  // ★ 2026-12-04（X1）：隐私脱敏的补测。扫不出来 = 该藏的东西没藏住。
  'tests/x1-pii.mjs',
];

// ★ 2026-12-08（外部评审 #14）：这个列表是手写的，漏过 ui-endpoints / ui-globals 两个文件。
//   现在目录里凡是没列进来的 tests/*.mjs 自动补在末尾 —— 「写进目录」就等于「会被跑到」。
//   ★ 例外：需要真 broker 的手动套件（文件头写着 manual only）不自动进来，
//     否则每次全量都红，红久了就没人看红了。
const MANUAL_ONLY = new Set(['tests/e2e-pool-live.mjs']);
try {
  const onDisk = fs
    .readdirSync(path.join(root, 'tests'))
    .filter((f) => f.endsWith('.mjs') && f !== 'run.mjs')
    .map((f) => 'tests/' + f);
  const listed = new Set(SUITES.map((s) => s.replace(/\\/g, '/')));
  for (const f of onDisk) {
    if (listed.has(f)) continue;
    if (MANUAL_ONLY.has(f)) {
      console.log(`  （跳过手动套件：${f}）`);
      continue;
    }
    SUITES.push(f);
    console.log(`  （自动补进未登记的测试：${f}）`);
  }
} catch (e) {
  console.log('  ⚠ 自动扫 tests 目录失败：' + (e?.message || e));
}

let totalPass = 0;
let totalFail = 0;
const failedSuites = [];

for (const f of SUITES) {
  const target = path.join(root, f);

  // ★★ 别让父进程的 FISHPAL_* 漏进子进程（2026-11-29 实测抓到的真因）★★
  //
  // 本机用户级环境变量里有 `FISHPAL_DATA_DIR=D:\fishpal-data`（真实聊天数据目录）。
  // spawnSync 不传 env 时子进程继承父进程 —— 于是十个套件全部读写**同一个**真实目录。
  // 单独跑谁都没事（只有自己一人在写），一起跑就互相踩：实测症状是「红的位置每次
  // 都不一样、总数还从 364 掉到 297」，一度被误判成代码不稳定。
  //
  // ⚠️ 正确做法是**删掉**，不是**覆盖**：每个套件自己会 mkdtemp 建隔离环境
  //    （如 fishpal-loop-test-xxx）。先前我强行塞一个空 FISHPAL_HOME，反而把它们
  //    自己的假设破坏了 —— 照样 297/1。删干净，它们各自管自己。
  const childEnv = { ...process.env };
  delete childEnv.FISHPAL_DATA_DIR;
  delete childEnv.FISHPAL_HOME;
  // ★ 2026-11-30：记忆适配默认会写 DSH_HOME/memory —— 测试绝不能污染真实记忆库。
  //   这里显式关掉；需要验记忆桥的套件（_selftest-memory-adapter）自己开、
  //   并自己把 DSH_HOME 指到临时目录。
  childEnv.FISHPAL_MEMORY_ADAPTER = 'off';
  const cleanup = () => { /* 套件自己清的临时目录，这里不用管 */ };

  if (!canPipe) {
    // 直通模式：不捕获输出，只看退出码。子进程的打印会直接出现在屏幕上。
    const r = spawnSync(process.execPath, [target], {
      cwd: root,
      env: childEnv,
      stdio: ['ignore', 'inherit', 'inherit'],
      timeout: 300000,
    });
    // ★ 只有「跑完且没报错」才算过。r.status 为 null ＝ 没跑起来（超时或被信号杀），
    //   这时不能当成通过 —— 那正是这次要避免的误判。
    const ok = !r.error && r.status === 0;
    if (ok) {
      totalPass += 1;
      console.log(`  ${f.padEnd(30)} 退出码 0（直通模式，无数字）`);
    } else {
      totalFail += 1;
      failedSuites.push(f);
      const why = r.error ? String(r.error.message || r.error) : `退出码 ${r.status}`;
      console.log(`  ${f.padEnd(30)} 失败：${why}`);
    }
    cleanup();
    continue;
  }

  const r = spawnSync(process.execPath, [target], {
    cwd: root,
    env: childEnv,
    encoding: 'utf8',
    // 有些套件会往 stderr 打警告（那是设计如此），别让它显得像炸了
    stdio: ['ignore', 'pipe', 'pipe'],
    // ★ 这个分支以前**没有 timeout** —— 哪个套件卡住就一直等，跑批会像死了一样。
    //   和直通模式对齐，别让「不稳定」里混进「卡死」这一种。
    timeout: 300000,
  });
  cleanup();
  const out = (r.stdout || '') + (r.stderr || '');
  const m = out.match(/结果：(\d+) 通过，(\d+) 失败/);
  // ★ 2026-12-08（外部评审 #14 的连带）：有些套件用「✅ 全部通过（N 条）」当结尾，
  //   以前它们被当成「没吐结果」直接判失败 —— 明明全过，报出来是红的。
  const m2 = m ? null : out.match(/全部通过（(\d+)\s*条）/);
  if (m || m2) {
    const p = m ? Number(m[1]) : Number(m2[1]);
    const f2 = m ? Number(m[2]) : 0;
    totalPass += p;
    totalFail += f2;
    if (f2 > 0) failedSuites.push(f);
    console.log(`  ${f.padEnd(30)} ${p} 通过，${f2} 失败`);
  } else {
    totalFail += 1;
    failedSuites.push(f);
    console.log(`  ${f.padEnd(30)} 没吐结果（退出码 ${r.status}）`);
    const tail = out.trim().split('\n').slice(-6).join('\n    ');
    if (tail) console.log('    ' + tail);
  }
}

console.log('');
if (canPipe) {
  console.log(`合计：${totalPass} 通过，${totalFail} 失败`);
} else {
  // 直通模式下手里只有「第几个套件过了」，没有每套的条数 ——
  // 所以不能报成「合计 10 通过」，那会被读成「只测了 10 项」。
  console.log(`合计：${totalPass} 个套件退出码全 0，${totalFail} 个失败（直通模式，无逐项数字）`);
}
if (failedSuites.length) {
  console.log('没过的：' + failedSuites.join(', '));
  process.exit(1);
}
