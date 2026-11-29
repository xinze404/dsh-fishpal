// 邀请串（invite string）
//
// ★ 只装公开材料：身份 ID + 两个公钥。**私钥一个字都不进来。**
// ★ 这不是二维码的替代品，是二维码的**内容**。二维码解决的是"手抄三个字符串很烦"，
//   但这三个字符串本来就能压成一个 —— 先把压缩做对，二维码只是换个画法。
// ★ 不引任何依赖（至今只有 mqtt 一个）。base64url 是 30 行的事，不值得为它加个包。
// ★ 校验和是给**手抄**用的：抄错一位、串看起来还是"像个串"，只有校验和能拦下。
//   而扫码抄错一位的概率低得多 —— 但人是会手敲的，别假设他不会。

// ★ 前缀只写 FISH，不带版本号。
//   一开始写成 `FISH1`，拼出来是 `FISH11.…` —— 读起来像「FISH 版本 11」，
//   既丑又容易让人以为版本号在那；而真正的版本号本来就在 payload 的 v 字段里。
//   前缀管「这是不是一条邀请串」，版本管「能不能解」，两件事分开。
const MAGIC = 'FISH';
const PREFIX = `${MAGIC}.`;
const VERSION = 1;

/** 标准 base64 → base64url（去掉填充，省得复制时多一个字符要处理） */
function toB64u(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64u(s) {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

/**
 * 4 位十六进制校验和。
 * ★ 不是加密散列，就是让抄错能被发现。别拿它当完整性证明 —— 完整性靠签名。
 */
function checksum(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0').slice(0, 4);
}

/**
 * 生成邀请串。
 * @param {{fp:string, signingPub:string, exchangePub:string, name?:string}} m
 * @returns {{ok:true, code:string, length:number} | {ok:false, code:string, why:string}}
 */
export function encodeInvite(m = {}) {
  const { fp, signingPub, exchangePub, name = '' } = m;
  if (!fp || !String(fp).startsWith('fp_')) {
    return { ok: false, code: 'E_INVITE_FP', why: '身份 ID 必须以 fp_ 开头' };
  }
  if (!signingPub || !exchangePub) {
    return { ok: false, code: 'E_INVITE_PUB', why: '两个公钥都不能空' };
  }
  // ★ 私钥字段一律拒绝 —— 万一调用方手滑把 identity 整个传进来。
  //   不是防攻击，是防自己人写错代码。加依赖加不出来，这种错只能靠这一行挡。
  for (const k of ['signingPriv', 'exchangePriv', 'privateKey', 'priv', 'signingPrivate', 'exchangePrivate']) {
    if (k in m && m[k]) {
      return { ok: false, code: 'E_INVITE_PRIV', why: `邀请串不许带私钥字段（${k}）` };
    }
  }

  const payload = JSON.stringify({
    v: VERSION,
    f: String(fp),
    s: String(signingPub),
    e: String(exchangePub),
    n: name ? String(name).slice(0, 32) : '',
  });
  const body = toB64u(Buffer.from(payload, 'utf8'));
  const sum = checksum(body);
  const code = `${PREFIX}${body}${sum}`;
  return { ok: true, code, length: code.length };
}

/**
 * 解析邀请串。容忍首尾空白和二维码里常见的换行。
 * @returns {{ok:true, fp:string, signingPub:string, exchangePub:string, name:string}
 *          | {ok:false, code:string, why:string}}
 */
export function decodeInvite(input) {
  const raw = String(input ?? '').replace(/\s+/g, '');
  if (!raw) return { ok: false, code: 'E_INVITE_EMPTY', why: '邀请串是空的' };

  if (!raw.startsWith(PREFIX)) {
    // 给一句能自己救的话，而不是只说"格式不对"
    const alt = raw.toLowerCase().startsWith(MAGIC.toLowerCase())
      ? '开头对，但后面少了个点'
      : '没看到 FISH 开头';
    return {
      ok: false,
      code: 'E_INVITE_FORMAT',
      why: `不是邀请串（${alt}）。它应该长这样：FISH.<一串字符>。别把身份 ID 或公钥单独贴进来。`,
    };
  }

  const rest = raw.slice(PREFIX.length);
  if (rest.length < 5) {
    return { ok: false, code: 'E_INVITE_SHORT', why: '太短了，像是被截断了' };
  }
  const body = rest.slice(0, -4);
  const sum = rest.slice(-4);
  if (checksum(body) !== sum) {
    return {
      ok: false,
      code: 'E_INVITE_CHECKSUM',
      why: '校验和不一致 —— 多半是复制时漏了或多了一个字符。重新复制一遍整串（别手动挑着选）。',
    };
  }

  let obj;
  try {
    obj = JSON.parse(fromB64u(body).toString('utf8'));
  } catch {
    return { ok: false, code: 'E_INVITE_PARSE', why: '解出来不是合法内容（可能串本身坏了）' };
  }
  if (obj.v !== VERSION) {
    return { ok: false, code: 'E_INVITE_VERSION', why: `版本 ${obj.v} 不认识，本机只认 ${VERSION}` };
  }
  if (!obj.f || !String(obj.f).startsWith('fp_')) {
    return { ok: false, code: 'E_INVITE_FP', why: '里面没有合法的身份 ID' };
  }
  if (!obj.s || !obj.e) {
    return { ok: false, code: 'E_INVITE_PUB', why: '里面缺公钥' };
  }

  // ★ 只挑这四个字段返回。将来邀请串里多塞了别的东西也不往外带。
  return {
    ok: true,
    fp: String(obj.f),
    signingPub: String(obj.s),
    exchangePub: String(obj.e),
    name: String(obj.n ?? ''),
  };
}
