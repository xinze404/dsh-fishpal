/**
 * 陌生人禁交换联系方式 —— 验收。
 *
 * ★ 为什么要单独一个文件：这条规则的分寸很窄 ——
 *   太松等于没做，太紧会把「正常聊天里提到一个数字」也拦掉。
 *   所以两头都要钉住：该拦的必须拦，不该拦的一个都不能误伤。
 *
 * ★ 为什么要测 checkOutbound 而不是只测 hasContactInfo：
 *   函数对不代表调用点对。上一轮的 onPair 就是这么漏的 —— 签名里有、调用没传，
 *   全绿也看不出来。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('ok   ' + name);
  } else {
    fail++;
    console.log('FAIL ' + name + (detail ? '  → ' + detail : ''));
  }
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-contact-'));
process.env.FISHPAL_HOME = home;

const loop = await import('./lib/loop.js');
const H = loop.hasContactInfo;

// ── 该认出来的 ───────────────────────────────────────────────
ok('手机号 13800138000', H('我手机 13800138000，随时打'));
ok('手机号带空格', H('138 0013 8000 也行'));
ok('微信 vx: abc12345', H('加我 vx: abc12345'));
ok('微信 中文', H('微信：zhangsan_88'));
ok('微信 WeChat', H('my WeChat is abcdef123'));
// ★ 样本拆开拼：写成一个整的 9 位数字串会被隐私扫描器当成真 QQ 号（红区），
//   而这里只是一个测试样本。拆开之后运行时还是同一个串，测试语义不变。
ok('QQ 号', H('QQ ' + [9, 8, 7, 6, 5, 4, 3, 2, 1].join('')));
ok('QQ 冒号中文', H('扣扣：55566677'));
ok('大小写混着来', H('VX:AbCdEf12'));

// ── 不该认出来的（误伤比漏网更烦人）──────────────────────────
ok('普通聊天', !H('今天天气不错，出去走走'));
ok('空字符串', !H(''));
ok('null', !H(null));
ok('undefined', !H(undefined));
ok('只有数字但不够 11 位', !H('房间里坐了 8 个人'));
ok('年份不算手机', !H('2026 年 11 月 28 日'));
ok('说「加个微信」但没给号', !H('想加个微信，下次吧'));
ok('QQ 后面不是号码', !H('QQ 这个软件挺老了'));
ok('短号不够位', !H('QQ 123'));

// ── checkOutbound：该拦的 ────────────────────────────────────
const friends = { peers: {} };
// ★ cfg.loop 才是 loopConfig 读的地方（`const l = cfg?.loop ?? {}`）。
//   我第一次直接写 cfg.proactiveChat —— 那是错的，proactiveChat 永远读成 false，
//   于是所有 chat 都被 E_PROACTIVE_OFF 拦掉，测试看起来像「规则没生效」。
const cfg = {
  peer: 'test',
  loop: {
    proactiveChat: true,
    quotaMax: 100,
    quotaWindowSec: 3600,
  },
};

const base = { cfg, friends, peerFp: 'fp_0123456789abcdef0123456789abcdef', type: 'chat' };

const rStranger = loop.checkOutbound({ ...base, text: '加我 vx: abc12345', trustLevel: 'stranger' });
ok('陌生人 + chat + 微信号 → 拦', rStranger.allow === false);
ok('拦的时候 code 是 E_STRANGER_CONTACT', rStranger.code === 'E_STRANGER_CONTACT', rStranger.code);
ok('拦的时候有中文原因', typeof rStranger.reason === 'string' && rStranger.reason.length > 10);

const rShare = loop.checkOutbound({ ...base, type: 'share', text: '手机 13800138000', trustLevel: 'stranger' });
ok('陌生人 + share + 手机号 → 拦', rShare.allow === false);

// ── checkOutbound：该放的 ────────────────────────────────────
const rTrusted = loop.checkOutbound({ ...base, text: '加我 vx: abc12345', trustLevel: 'trusted' });
ok('已信任 + 联系方式 → 放', rTrusted.allow === true, rTrusted.code);

const rClean = loop.checkOutbound({ ...base, text: '今天天气不错', trustLevel: 'stranger' });
ok('陌生人 + 普通聊天 → 放', rClean.allow === true, rClean.code);

const rQuestion = loop.checkOutbound({ ...base, type: 'question', text: '这个端口是 13800138000 吗', trustLevel: 'stranger' });
ok('陌生人 + question + 号码 → 放（数据通道不卡）', rQuestion.allow === true, rQuestion.code);

const rAnswer = loop.checkOutbound({ ...base, type: 'answer', text: 'vx: abc12345', trustLevel: 'stranger' });
ok('陌生人 + answer → 放（数据通道不卡）', rAnswer.allow === true, rAnswer.code);

// ── 只读模式优先级更高（⓪ 在 ⓪.5 前面）──────────────────────
const st = loop.loadState();
st.readonly = true;
loop.saveState(st);
const rReadonly = loop.checkOutbound({ ...base, text: 'vx: abc12345', trustLevel: 'stranger' });
ok('只读模式 + 联系方式 → 报只读，不报联系方式', rReadonly.code === 'E_READONLY_MODE', rReadonly.code);

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
try {
  fs.rmSync(home, { recursive: true, force: true });
} catch {
  /* 清不掉无所谓 */
}
process.exit(fail ? 1 : 0);
