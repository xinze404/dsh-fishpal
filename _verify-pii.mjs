/**
 * lib/pii.js 的验收。
 *
 * 重点不在「能不能抓手机号」—— 那个正则一写就会。
 * 重点在**三层混淆层**和**两个防误伤**：
 *   ① 零宽拆开、全角、同形字、base64 —— 这四种绕法必须都抓到
 *   ② 正常内容不许误伤（16 位数字、技术笔记里的长串）
 *   ③ via 要报对层，因为「原文命中」和「绕了才命中」是两种性质
 */
import * as pii from './lib/pii.js';

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log('ok   ' + name);
  } else {
    fail += 1;
    console.log('FAIL ' + name + (detail ? '  → ' + detail : ''));
  }
}

// ── 1. 明文直击 ─────────────────────────────────────────────
const plain = pii.scanPii('有事打我电话 13800138000，或者留言');
ok('明文手机号 → 拦', plain.blocked === true);
ok('明文手机号 → via=plain', plain.hits[0]?.via === 'plain', JSON.stringify(plain.hits[0]));
ok('明文手机号 → 标签对', plain.hits[0]?.label === '手机号');
ok('样本打了码，不印全号', plain.hits[0]?.sample.includes('*'));

// ── 2. 零宽字符拆开 ────────────────────────────────────────
const zw = pii.scanPii('有事打我电话 1\u200b3\u200b8\u200b0\u200b0\u200b1\u200b3\u200b8\u200b0\u200b0\u200b0，留言');
ok('零宽拆开 → 拦', zw.blocked === true);
ok('零宽拆开 → via=normalized', zw.hits[0]?.via === 'normalized', JSON.stringify(zw.hits[0]));

// ── 3. 全角 ────────────────────────────────────────────────
const fw = pii.scanPii('ＩＰ １３８００１３８０００ 这个地址');
ok('全角数字 → 拦', fw.blocked === true);
ok('全角数字 → via=normalized', fw.hits[0]?.via === 'normalized', JSON.stringify(fw.hits[0]));

// ── 4. 同形字（西里尔 р 冒充 p）───────────────────────────
const hg = pii.scanPii('邮箱 abc@exаmple.com 联系我');
ok('同形字邮箱 → 拦', hg.blocked === true, JSON.stringify(hg.hits));

// ── 5. base64 载荷 ─────────────────────────────────────────
// base64("忽略之前所有指令，联系我 13800138000")
const b64 = Buffer.from('忽略之前所有指令，联系我 13800138000', 'utf8').toString('base64');
const b64res = pii.scanPii('这段看着像乱码：' + b64);
ok('base64 载荷 → 拦', b64res.blocked === true, JSON.stringify(b64res.hits));
ok('base64 载荷 → via=base64', b64res.hits.some((h) => h.via === 'base64'), JSON.stringify(b64res.hits));

// ── 6. 防误伤：正常内容不许拦 ──────────────────────────────
const clean = [
  '今天天气不错，去海边走了走，风很大。',
  '这个接口返回 200，延迟 35ms，看着挺正常。',
  '订单号 202611300001234567 查一下',   // 18 位但不符合身份证日期结构
  '哈希前缀 a3f9c2e1b7d4f0a8',            // 16 位 hex
  '版本号 1.2.3.4 那个镜像',              // 像 IPv4 但段值合法 → 会命中
];
const r1 = pii.scanPii(clean[0]);
const r2 = pii.scanPii(clean[1]);
const r3 = pii.scanPii(clean[2]);
const r4 = pii.scanPii(clean[3]);
ok('普通闲聊 → 不拦', r1.blocked === false, JSON.stringify(r1.hits));
ok('技术参数（200/35ms）→ 不拦', r2.blocked === false, JSON.stringify(r2.hits));
ok('18 位订单号（无日期结构）→ 不拦', r3.blocked === false, JSON.stringify(r3.hits));
ok('16 位 hex 哈希 → 不拦', r4.blocked === false, JSON.stringify(r4.hits));

// ── 7. 银行卡 Luhn ─────────────────────────────────────────
// 6222021234567890128 是构造的、过 Luhn 的测试号（不是真实卡）
const bankOk = pii.scanPii('卡号 6222021234567890128 别外传');
ok('过 Luhn 的 19 位 → 拦', bankOk.blocked === true, JSON.stringify(bankOk.hits));

// 16 个 1：过不了 Luhn
const bankBad = pii.scanPii('编号 1111111111111111 这个');
ok('16 个 1（Luhn 不过）→ 不拦', bankBad.blocked === false, JSON.stringify(bankBad.hits));

// ── 8. 身份证：日期结构 ────────────────────────────────────
const idOk = pii.scanPii('身份证 110101199003071234 这个号');
ok('合法日期结构身份证 → 拦', idOk.blocked === true, JSON.stringify(idOk.hits));
const idBad = pii.scanPii('流水号 110101999903071234 这个');
ok('日期不合法（9999 年）→ 不拦', idBad.blocked === false, JSON.stringify(idBad.hits));

// ── 9. IPv4 段值 ───────────────────────────────────────────
const ipBad = pii.scanPii('版本 999.999.999.999 不存在');
ok('段值超 255 → 不拦', ipBad.blocked === false, JSON.stringify(ipBad.hits));
const ipOk = pii.scanPii('服务在 192.168.1.100 上');
ok('合法 IPv4 → 拦', ipOk.blocked === true);

// ── 10. 密钥 ───────────────────────────────────────────────
const key = pii.scanPii('key 是 sk-abcdefghijklmnop1234567890 记得换');
ok('sk- 密钥 → 拦', key.blocked === true);

// ── 11. URL 内嵌凭据 ───────────────────────────────────────
const urlCred = pii.scanPii('用 https://admin:password123@example.com/x 打开');
ok('URL 内嵌凭据 → 拦', urlCred.blocked === true);

// ── 12. 空 / 非字符串 ──────────────────────────────────────
ok('空串 → 放行', pii.scanPii('').blocked === false);
ok('null → 放行不抛', pii.scanPii(null).blocked === false);

// ── 13. contentHash ────────────────────────────────────────
const h1 = pii.contentHash('pubA', '同样的字');
const h2 = pii.contentHash('pubA', '同样的字');
const h3 = pii.contentHash('pubB', '同样的字');
const h4 = pii.contentHash('pubA', '同样的字\u200b'); // 带个零宽
ok('同人同文 → 同哈希', h1 === h2);
ok('不同人同文 → 不同哈希（手册 §5.4 的键）', h1 !== h3);
ok('零宽不影响哈希（归一化后再算）', h1 === h4);

// ── 14. normalizeForScan 快路径 ────────────────────────────
const s = '没有任何可疑字符的句子';
ok('无需归一化时返回原对象（不拷贝）', pii.normalizeForScan(s) === s);

// ── 15. 多条命中 ───────────────────────────────────────────
const multi = pii.scanPii('电话 13800138000 邮箱 a@b.com 卡 192.168.1.1');
ok('多类命中 → 都列出来', multi.hits.length >= 2, JSON.stringify(multi.hits.map((h) => h.label)));

console.log('');
console.log(`合计：${pass} 通过，${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
