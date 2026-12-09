/**
 * C2：MQTT 会话必须可持续 —— 「重连窗口」不能吞消息。
 *
 * 2026-12-04 立。起因是岸转来的一张截图：对面的鱼用「已发出」显示了
 * 13:28:47 的一条，我们这边一条都没有，两侧的账对不上。
 *
 * 查下来是三个参数一起犯的错：
 *   ① `clientId: 'fishpal_' + Math.random()...` —— 每次重连换一个身份，
 *      broker 眼里是个陌生人，之前那个客户端的会话和订阅全不认识
 *   ② `clean: true` —— 每次重连都是一个全新的空会话，broker 不替你留离线消息
 *   ③ `qos: 0`（订阅和发送都是）—— 「交出去就不管了」，丢了不回执、不重试、不报错
 *
 * 三者叠加出的固定形状：断线 → 新连接 → CONNACK（broker 认为你在线了）→
 * subscribe() 发出去 → 等 SUBACK。**这一段就是重连窗口**。窗口里别人发的消息，
 * broker 找到了你这个客户端，但你还没有这个订阅，按 QoS 0 直接丢。
 *
 * 判据：三处必须一起对，缺一个都不算修好 ——
 *   · clientId 从指纹派生（重启/重连都不变）+ clean 跟着它走
 *   · 订阅和发送都用 QOS（broker 只在「发布 ≥ 订阅」时才替你保留离线消息）
 *
 * ★ 为什么这条测试读源码而不是 import 后断言：
 *   transport.js 一 import 就会准备好连网（start() 才真连，但参数是 connect() 里的
 *   字面量），没有办法从外面读到「它实际会用什么 clean / qos」。
 *   这里要锁的恰好就是**那两个字面量别被人改回去**，所以直接读源码是对的口径。
 *   正则都锚在对象字面量上（带 {} 或 , ），不匹配注释里的说明文字。
 */
import fs from 'node:fs';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}`);
  }
}

const src = fs.readFileSync(new URL('../lib/transport.js', import.meta.url), 'utf8');

// ── ① QoS：订阅和发送都不能是 0 ──────────────────────────────
ok('订阅没有用 qos: 0', !/subscribe\([^)]*\{\s*qos:\s*0\s*\}/.test(src));
ok('发送没有用 qos: 0', !/publish\([^)]*\{\s*qos:\s*0\s*\}/.test(src));
ok('定义了 QOS 常量且值为 1', /const QOS = 1;/.test(src));
ok('订阅用的是 QOS', /subscribe\(todo,\s*\{\s*qos:\s*QOS\s*\}/.test(src));
ok('发送用的是 QOS', /publish\(topicOut,\s*sealed,\s*\{\s*qos:\s*QOS\s*\}/.test(src));

// ── ② 会话：clean 不能写死 true ──────────────────────────────
// 锚成 `clean: true,`（对象字面量），注释里那句「clean: true」后面跟的是引号，不会命中
ok('clean 没有写死 true', !/clean:\s*true,/.test(src));
ok('clean 跟着「有没有持久化 id」走', /clean:\s*!persistedId,/.test(src));

// ── ③ clientId：必须随机 + 本地持久化，**绝不能**从 fp 派生 ───
// ★ 2026-12-09 外部评审 #1 把这条原来的断言推翻了。原来这里要求
//   「clientId 从 myFp 派生」——那正是漏洞：fp 是公开的（给好友看的 fishpal_id），
//   而 MQTT [MQTT-3.1.4-2] 规定同 ClientId 的新连接会让 broker 踢掉旧的；
//   再配 clean:false（继承订阅和离线队列），知道 fp 就能反复顶号，
//   本人陷入「连上→被踢→重连」死循环，日志里只是正常断线重连。
//   现在改成断言相反面：不许出现从 myFp 派生，必须走持久化的随机 id。
ok('clientId 不从 myFp 派生（防顶号）', !/const stableId = myFp \?/.test(src) && !/myFp \? 'fishpal_' \+ myFp\.slice\(/.test(src));
ok('clientId 走 readOrCreateClientId 持久化', /readOrCreateClientId\(clientIdFile\)/.test(src));
ok('兜底 clientId 是随机 hex', /crypto\.randomBytes\(\d+\)\.toString\('hex'\)/.test(src));

// ── ④ 三处必须同时存在（防「只修一半」）─────────────────────
// 只把 qos 提到 1 而 clean 还是 true：broker 重建会话，离线消息照样不存。
// 只改 clean 而 id 不持久：broker 认不出是同一个客户端，会话照样是新的。
const hasPersist = /readOrCreateClientId\(clientIdFile\)/.test(src);
const hasCleanFollow = /clean: !persistedId,/.test(src);
const hasQosBoth = /subscribe\(todo, \{ qos: QOS \}/.test(src) && /publish\(topicOut, sealed, \{ qos: QOS \}/.test(src);
ok('三处同时到位（持久化 id + clean + 收发 QOS）', hasPersist && hasCleanFollow && hasQosBoth);

// ── ⑤ 在线状态那条路本来就该是 QoS 1（别被顺手改成 QOS 时改坏）──
// ★ 2026-12-09 夜：presence 播报**换了形状** —— 原来是 "publish(myPresenceTopic, buildPacket(myFp,…))"
//   那种「topic 里带 fp、payload 里也带 fp」。现在按好友逐个发密封报文（topic 是 HMAC 假名）。
//   这条断言早先锁的是旧实现，要跟着改成锁新行为：qos:1 + retain 这两条属性没变。
ok('presence 播报仍是 qos: 1 + retain（但换成密封 topic）',
  /client\.publish\(t\.topicOut,\s*buildSealedPacket\(t\.key,[\s\S]{0,80}qos:\s*1[\s\S]{0,40}retain:\s*true/.test(src),
  '没找到 qos:1 + retain 的密封发布');
ok('★ presence 播报**不再**往 fp 明文 topic 发', !/publish\(myPresenceTopic/.test(src), '还在发');

// ★ 结尾这两行是 run.mjs 认的格式（它拿 /结果：(\d+) 通过，(\d+) 失败/ 抓数字），
//   别把「结果：」去掉，不然整套跑起来会报「没吐结果」。
console.log(`\n  c2-qos.mjs`);
console.log(`  结果：${pass} 通过，${fail} 失败`);
if (fail) {
  console.log('  失败项：\n    - ' + failures.join('\n    - '));
  process.exitCode = 1;
}
