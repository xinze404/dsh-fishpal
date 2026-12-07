/**
 * G1：配置体检。
 *
 * 2026-12-04 立。清单原文：「启动时校验配置类型/范围/路径，缺失给明确报错，
 * **不许静默变 undefined**」。
 *
 * ★ 这套测的重点是「说得出哪里不对」：
 *   以前配置读坏一律返 null，人只看到「怎么又变回没配了」。
 *   validateConfig 必须把每一条问题**点名**出来。
 */

import { strict as assert } from 'node:assert';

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

const { validateConfig, SCHEMA_VERSION } = await import('../lib/config.js');

// ── 1. 好配置：零问题 ────────────────────────────────────────────────
{
  const r = validateConfig({
    schemaVersion: SCHEMA_VERSION,
    broker: 'wss://broker.emqx.io:8084/mqtt',
    me: 'xixi',
    meFp: 'fp_' + 'a'.repeat(32),
    peers: { ['fp_' + 'b'.repeat(32)]: { name: '阿零', signingPub: 'AAA', exchangePub: 'BBB' } },
  });
  ok('好配置 ok=true', r.ok === true);
  ok('好配置零问题', r.problems.length === 0);
}

// ── 2. me / meFp 是硬的 ─────────────────────────────────────────────
{
  ok('没 me → 报出来', validateConfig({ meFp: 'fp_x' }).problems.some((p) => /me 必须/.test(p)));
  ok('me 是空串 → 报出来', validateConfig({ me: '   ', meFp: 'fp_x' }).problems.some((p) => /me 必须/.test(p)));
  ok('没 meFp → 报出来', validateConfig({ me: 'xixi' }).problems.some((p) => /meFp 必须/.test(p)));
  ok('meFp 不是 fp_ 开头 → 报出来', validateConfig({ me: 'x', meFp: 'abc' }).problems.some((p) => /meFp 必须/.test(p)));
  ok('me 是数字 → 报出来', validateConfig({ me: 123, meFp: 'fp_x' }).problems.some((p) => /me 必须/.test(p)));
}

// ── 3. broker：写坏了要说清「这个值不生效」─────────────────────────
//    ★ 2026-12-07：以前这里断言的是「提到会退备用」—— 那说的是旧行为。
//      旧行为有两个毛病：① 静默退回默认 broker，人以为自己连的是写的那台；
//      ② 只认 ws:// http://，写 mqtts:// 会被判非法然后又被静默吃掉。
//      两个都改了，所以断言跟着改：要说清「不生效」，而且四种协议都认。
{
  const r = validateConfig({ me: 'x', meFp: 'fp_x', broker: '不是地址' });
  ok('broker 不像地址 → 报出来', r.problems.some((p) => /broker/.test(p)));
  ok('报的理由里说清这个值不生效', r.problems.some((p) => /不会生效/.test(p)));
  ok('broker 没配（undefined）不报', validateConfig({ me: 'x', meFp: 'fp_x' }).problems.length === 0);
  for (const u of ['ws://localhost:1/mqtt', 'wss://broker.emqx.io:8084/mqtt', 'mqtt://localhost:1883', 'mqtts://broker.emqx.io:8883']) {
    ok(`${u.split(':')[0]}:// 认`, validateConfig({ me: 'x', meFp: 'fp_x', broker: u }).problems.length === 0);
  }
}

// ── 4. schemaVersion 对不上要说 ─────────────────────────────────────
{
  const r = validateConfig({ me: 'x', meFp: 'fp_x', schemaVersion: 2 });
  ok('老版本号 → 报出来', r.problems.some((p) => /schemaVersion/.test(p)));
}

// ── 5. peers 逐条检 ────────────────────────────────────────────────
{
  ok('peers 是数组 → 报出来', validateConfig({ me: 'x', meFp: 'fp_x', peers: [] }).problems.some((p) => /peers 必须是对象/.test(p)));
  ok('peers 的键不是 fp_ → 报出来', validateConfig({ me: 'x', meFp: 'fp_x', peers: { abc: {} } }).problems.some((p) => /不是 fp_ 开头/.test(p)));
  ok('peers 的值不是对象 → 报出来', validateConfig({ me: 'x', meFp: 'fp_x', peers: { ['fp_' + 'c'.repeat(32)]: 'x' } }).problems.some((p) => /不是对象/.test(p)));
  ok(
    'peers 的公钥是数字 → 报出来',
    validateConfig({ me: 'x', meFp: 'fp_x', peers: { ['fp_' + 'c'.repeat(32)]: { signingPub: 123 } } }).problems.some((p) => /signingPub 不是字符串/.test(p))
  );
  ok('peers 没配不报', validateConfig({ me: 'x', meFp: 'fp_x' }).problems.length === 0);
}

// ── 6. 数值范围 ────────────────────────────────────────────────────
{
  ok('budgetDaily 超范围 → 报出来', validateConfig({ me: 'x', meFp: 'fp_x', budgetDaily: -1 }).problems.some((p) => /budgetDaily/.test(p)));
  ok('budgetDaily 是乱码 → 报出来', validateConfig({ me: 'x', meFp: 'fp_x', budgetDaily: 'abc' }).problems.some((p) => /budgetDaily/.test(p)));
  ok('outboxMax 超范围 → 报出来', validateConfig({ me: 'x', meFp: 'fp_x', outboxMax: 999999 }).problems.some((p) => /outboxMax/.test(p)));
  ok('数值正常不报', validateConfig({ me: 'x', meFp: 'fp_x', budgetDaily: 100 }).problems.length === 0);
}

// ── 7. 完全不是对象 ────────────────────────────────────────────────
{
  ok('null → 报出来', validateConfig(null).ok === false);
  ok('字符串 → 报出来', validateConfig('x').ok === false);
  ok('数组 → 报出来', validateConfig([]).problems.some((p) => /不是一个对象/.test(p)));
}

// ── 8. 多条问题一起报（不是只报第一条）─────────────────────────────
{
  const r = validateConfig({ me: '', meFp: 'abc', broker: 'x', schemaVersion: 1 });
  ok('四条问题全报出来（不是只给第一条）', r.problems.length >= 4);
  ok('ok=false', r.ok === false);
}

console.log('');
console.log(`结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.log('没过的：' + failures.join(' / '));
  process.exit(1);
}
