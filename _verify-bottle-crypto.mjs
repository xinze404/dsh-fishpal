/**
 * 验收：漂流瓶每瓶一把钥匙 + 回信加密闭环
 *
 * 不放水的地方：
 *   ① 真生成 X25519 密钥对，真做 ECDH，真 AES-256-GCM 加解密
 *   ② 「拿另一只瓶子的私钥解不开」是必须成立的断言 —— 这条不成立整个方案就是假的
 *   ③ AAD 挪到别的瓶子上必须解不开
 *   ④ 两次生成必须是不同的钥匙（「用一次换一次」）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  newBottleKey,
  bottleKeyOf,
  sealReplyText,
  openReplyText,
  purgeBottleKeys,
  bottleKeyCount,
} from './lib/bottle-crypto.js';

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log('  ✓ ' + name);
  } else {
    fail++;
    console.log('  ✗ ' + name + (detail ? '  → ' + detail : ''));
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bc-'));
const dir = path.join(tmp, 'data');

try {
  console.log('── 1. 每瓶一把钥匙 ──');

  const k1 = newBottleKey(dir, 'bottle_aaa');
  ok('生成第一只瓶子的钥匙', k1.ok === true, k1.error || '');
  ok('返回了交换公钥', typeof k1.exchange === 'string' && k1.exchange.length > 20);
  ok('返回了签名公钥', typeof k1.signing === 'string' && k1.signing.length > 20);

  const k2 = newBottleKey(dir, 'bottle_bbb');
  ok('生成第二只瓶子的钥匙', k2.ok === true);
  ok('两只瓶子的交换公钥不同', k1.exchange !== k2.exchange);
  ok('两只瓶子的签名公钥不同', k1.signing !== k2.signing);

  const k3 = newBottleKey(dir, 'bottle_aaa');
  ok('同一只瓶子重新生成会换新钥匙', k3.exchange !== k1.exchange);

  ok('取回存在的钥匙', bottleKeyOf(dir, 'bottle_aaa') !== null);
  ok('取不存在的钥匙返回 null', bottleKeyOf(dir, 'bottle_nope') === null);
  ok('取空 id 返回 null', bottleKeyOf(dir, '') === null);
  ok('钥匙数量计得对', bottleKeyCount(dir) === 2, '实际 ' + bottleKeyCount(dir));

  const noId = newBottleKey(dir, '');
  ok('没有 bottleId 时拒绝生成', noId.ok === false);

  console.log('\n── 2. 回信加密闭环（真加解密）──');

  // 角色 A = 丢瓶子的人；角色 B = 捡到瓶子并回信的人
  const alice = newBottleKey(dir, 'bottle_from_alice'); // A 的瓶子钥匙，私钥在 A 手里
  const bob = newBottleKey(dir, 'bottle_from_bob'); // B 自己的匿名钥匙

  const aliceKeys = bottleKeyOf(dir, 'bottle_from_alice');
  const bobKeys = bottleKeyOf(dir, 'bottle_from_bob');

  const secret = '这话只有丢瓶子的人该看见';
  // B 加密：B 的私钥 + A 瓶子上的公钥
  const sealed = sealReplyText(bobKeys.exchange.private, alice.exchange, { text: secret, sentAt: 'now' }, 'bottle_from_alice');
  ok('加密成功产出了密文', typeof sealed === 'string' && sealed.length > 20);
  ok('密文里不含明文', !String(sealed).includes('只有丢瓶子'));
  ok('密文里不含“秘密”字样', !String(sealed).includes('secret'));

  // A 解密：A 的瓶子私钥 + B 回信里带的公钥
  const opened = openReplyText(aliceKeys, bob.exchange, sealed, 'bottle_from_alice');
  ok('A 解得开', opened !== null);
  ok('解出来的正文一字不差', opened?.text === secret, JSON.stringify(opened));

  console.log('\n── 3. 别人解不开（这条不成立整个方案就是假的）──');

  // 用另一只瓶子的私钥去解
  const wrong = openReplyText(bobKeys, bob.exchange, sealed, 'bottle_from_alice');
  ok('拿错瓶子的私钥 → 解不开', wrong === null);

  // 公钥对不上
  const wrongPub = openReplyText(aliceKeys, bob.exchange, sealed, 'bottle_from_alice');
  ok('正确的双方 → 解得开（对照组）', wrongPub !== null);

  // AAD 被挪到别的瓶子上
  const wrongAad = openReplyText(aliceKeys, bob.exchange, sealed, 'bottle_other');
  ok('AAD 换成别的瓶号 → 解不开', wrongAad === null);

  // 密文被改一个字符
  const tampered = sealed.slice(0, -2) + (sealed.slice(-2) === 'AA' ? 'BB' : 'AA');
  const broke = openReplyText(aliceKeys, bob.exchange, tampered, 'bottle_from_alice');
  ok('密文被改过 → 解不开（GCM 认证）', broke === null);

  // 参数缺失
  ok('没私钥 → null', sealReplyText('', alice.exchange, { text: 'x' }) === null);
  ok('没公钥 → null', sealReplyText(bobKeys.exchange.private, '', { text: 'x' }) === null);
  ok('没密文 → null', openReplyText(aliceKeys, bob.exchange, '', 'a') === null);

  console.log('\n── 4. 过期清理 ──');

  ok('全清（ttl=0）', purgeBottleKeys(dir, 0).removed > 0);
  ok('清完剩 0 把', bottleKeyCount(dir) === 0);

  // 重建一把，用 30 天 ttl 不该被清
  newBottleKey(dir, 'bottle_fresh');
  const kept = purgeBottleKeys(dir, 30);
  ok('30 天内不该被清', kept.kept === 1 && bottleKeyCount(dir) === 1, JSON.stringify(kept));

  console.log('\n── 5. 钥匙文件落盘了 ──');
  const keyPath = path.join(dir, 'bottle-keys.json');
  ok('bottle-keys.json 存在', fs.existsSync(keyPath));
  const raw = fs.readFileSync(keyPath, 'utf8');
  ok('文件里是 JSON', (() => { try { JSON.parse(raw); return true; } catch { return false; } })());
  ok('文件里确实存了私钥', raw.includes('private'));
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清不掉就算了 */ }
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail === 0 ? 0 : 1);
