/**
 * 数据目录的唯一来源（规格 11.5「多用户隔离」+ 测试隔离）。
 *
 * ★ 为什么单独抽出来：之前 `identity.js` 和 `state.js` **各自**算了一遍 HOME。
 *   两处一旦不一致，就会出现「身份存 A、消息存 B」——配置看着有、信箱却是空的，
 *   而且不报错，只是永远对不上。这种事只能靠"唯一来源"防，靠人盯是防不住的。
 *
 * 路径规则（按优先级）：
 *   ① FISHPAL_HOME          —— 显式指定（测试隔离、多开调试用这个）
 *   ② FISHPAL_USER          —— 多用户隔离：~/.fishpal/users/<userId>
 *   ③ 默认                  —— ~/.fishpal（单用户老路径，**保持不变**）
 *
 * ★ ①③ 都维持原状，所以老用户升级后数据不会搬家。搬家是最容易丢东西的操作。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hardenDirAcl } from './win-acl.js';
import { swallow } from './swallow.js';

/** 用户标识：只允许安全字符，防止 `..` 之类的路径穿越。 */
function sanitizeUser(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  // 只留字母数字下划线和连字符 —— 路径分隔符、点号一律不认
  const safe = s.replace(/[^A-Za-z0-9_-]/g, '');
  return safe.slice(0, 64);
}

function resolveHome() {
  const explicit = process.env.FISHPAL_HOME;
  if (explicit) return explicit;

  const user = sanitizeUser(process.env.FISHPAL_USER);
  const base = path.join(os.homedir(), '.fishpal');
  if (!user) return base;

  // 多用户：每个用户一个子目录
  return path.join(base, 'users', user);
}

export const HOME = resolveHome();

/**
 * 一个目录看着像不像 fishpal 的数据目录。
 *
 * ★ 为什么需要这个：`FISHPAL_HOME` 是给测试和调试用的显式口子，用户完全可能
 *   手滑指向桌面、D 盘根、或者一个已有内容的目录。`ensureHome()` 会
 *   `mkdir -p` 然后在里面写 identity.json / config.json / mailbox.jsonl ——
 *   那些文件一旦落进别人的目录，既难看又难清，还可能覆盖同名文件。
 *
 * ★ 判据为什么**按类型**而不是列名字：fishpal 会写的文件有十几二十个
 *   （identity / config / friends / mailbox / budget / loop-state / privacy /
 *   audit-<日期>.jsonl / outbox / quarantine / ui.html …），还会长出 .bak 和 .tmp。
 *   列名字一定会漏（我第一次就漏了 budget.jsonl，把三个测试全拦挂了）。
 *   所以反过来：**只认后缀**。这些后缀的归我们管，别的后缀就当不是我们的。
 *
 * 判据：
 *   ① 目录不存在  → 可以认领（后面会建）
 *   ② 目录空着    → 可以认领
 *   ③ 目录里每个文件都是我们的后缀 → 可以认领
 *   ④ 出现任何一个别的后缀（.txt / .xlsx / .jpg / .exe / .lnk …）→ **不认**
 *
 * 保守的地方：子目录算「不是我们的」（我们从不建子目录）。
 */
const OUR_SUFFIXES = ['.json', '.jsonl', '.bak', '.tmp', '.html', '.log'];
/** 允许出现的例外（没有后缀 / 特殊名）——一个都没有就是空表，留着以后加。 */
const OUR_EXACT = new Set();

function looksLikeOurs(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // 读不了就交给后面的 mkdirSync 去报更准确的错，别在这儿吞掉
    return true;
  }
  if (entries.length === 0) return true;

  for (const e of entries) {
    // ★ 子目录跳过，不参与判断。
    //   原因：fishpal 自己就会建 `audit/` 子目录。第一次写审计时目录里只有
    //   `audit/`，如果把它当成「不是我们的」，第二条审计就会被拦、
    //   被 audit() 的 catch 静默吞掉 —— 实测就是这么丢了一条（privacy 套件 2 条红）。
    //   子目录本身也不构成「这是别人的目录」的证据；真正的证据是 .txt/.xlsx 这类文件。
    if (e.isDirectory()) continue;
    const name = e.name;
    if (OUR_EXACT.has(name)) continue;
    const lower = name.toLowerCase();
    // .json.bak / .jsonl.tmp 这种「双后缀」也要认
    if (OUR_SUFFIXES.some((s) => lower.endsWith(s))) continue;
    return false; // 出现一个就不是空目录，也不是我们的
  }
  return true;
}

export function ensureHome() {
  // ★ 只管「显式指定」的那条路。
  //
  // 为什么默认路径不查：`~/.fishpal` 是插件自己挑的，天底下不会有别人的东西
  // 正好放在那儿，所以那边根本不存在「污染别人」的风险；反过来，用户用久了
  // 目录里会攒出 `mailbox.jsonl.before-clean-<时间戳>` 这类历史残留，
  // 拿后缀白名单去卡只会把自己卡死（实测：把默认目录也拒了）。
  //
  // `FISHPAL_HOME` 才是真有风险的口子 —— 手滑指向桌面 / D 盘根 / 一个已有内容的
  // 目录，`mkdir -p` 之后往里面写 identity.json 就是在别人地盘上拉屎。
  const explicit = process.env.FISHPAL_HOME;
  if (explicit && fs.existsSync(HOME) && !looksLikeOurs(HOME)) {
    throw new Error(
      `FISHPAL_HOME 指向的目录里有不属于 fishpal 的文件（只认 ${OUR_SUFFIXES.join(' / ')} 后缀）：\n` +
        `  ${HOME}\n` +
        `为了不往别人的目录里写文件，这里不继续。\n` +
        `换个空目录，或者确认这就是你要的位置、把不相干的文件挪走再试。`,
    );
  }
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  // ★ 2026-12-09 夜（外部评审 #12）：`mode: 0o700 / 0o600` 在 Windows 上是**空操作**。
  //   Node 只改只读位、不设 ACL；文件继承 %USERPROFILE% 的默认 ACL = 「Users 可读」。
  //   真正的边界得用 icacls：断开继承，只给当前用户 + SYSTEM（见 win-acl.js）。
  //   失败只记一行，绝不让插件起不来。
  try {
    hardenDirAcl(HOME, (m) => {
      try { console.warn(m); } catch { /* 日志通道不可用也不能抛 */ }
    });
  } catch (e) {
    swallow('home.js 收紧目录 ACL', e);
  }
}

/**
 * 聊天记录目录（2026-11-28 新增）。
 *
 * ★ 为什么单独抽一个变量：聊天记录是唯一会「一直长」的东西 ——
 *   身份/好友/配置都是几百字节不动的，只有 mailbox 会越聊越大。
 *   用户想让插件本体和数据都留在 C 盘、只把聊天记录放到别的盘，
 *   避免聊久了把 C 盘塞满。`FISHPAL_HOME` 是**整目录**搬，满足不了这个。
 *
 * 路径规则：
 *   ① FISHPAL_DATA_DIR  —— 显式指定（只影响聊天记录，不影响身份/好友/配置）
 *   ② 默认              —— 等于 HOME（**保持原状**，老用户升级后不会搬家）
 */
function resolveDataDir() {
  const explicit = process.env.FISHPAL_DATA_DIR;
  if (explicit) {
    // ★ 隔离护栏（2026-11-28 实测踩到，真丢过一次数据谱系）：
    //   `FISHPAL_HOME` 指到系统临时目录 ＝ 测试 / 调试。这时候如果还让
    //   `FISHPAL_DATA_DIR` 生效，测试写消息就会落进**真实的聊天记录目录**。
    //   本机实测：跑一次 1000 条增长测试，往 D:\fishpal-data 灌了 3002 条测试数据。
    //   所以：隔离必须彻底 —— 临时 HOME 下，DATA 一律跟随 HOME。
    //   （生产环境不会把 HOME 指到 temp，所以这条不影响「只想把聊天记录放大盘」的用法。）
    const homeAbs = path.resolve(HOME).toLowerCase();
    const tmpAbs = path.resolve(os.tmpdir()).toLowerCase();
    if (homeAbs === tmpAbs || homeAbs.startsWith(tmpAbs + path.sep)) return HOME;
    return explicit;
  }
  return HOME;
}

export const DATA = resolveDataDir();

/** 聊天记录目录是不是被单独指到别处了。 */
export const DATA_IS_CUSTOM = DATA !== HOME;

/**
 * 建聊天记录目录。
 * ★ 只在 DATA 被单独指定时才建 —— 默认情况下它就是 HOME，ensureHome() 已经建过了。
 *   盲目 mkdir 一个用户手滑写错的路径，比不建更糟。
 */
export function ensureData() {
  if (!DATA_IS_CUSTOM) return;
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
}
