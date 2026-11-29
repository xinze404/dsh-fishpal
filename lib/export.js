/**
 * 单好友导出（规格 11.5）。
 *
 * ★ 为什么单独一个模块：导出是**只读**操作，但它要碰三样东西 ——
 *   消息流（state）、隔离区（guard）、好友档案（friends）。
 *   塞进 index.js 会跟着插件的加载顺序一起变，单独拿出来才测得了。
 *
 * ★ 范围可选：只导已放行的 / 连隔离归档一起导。
 *   默认**不**导隔离区 —— 那是主人还没点头的内容，
 *   导出这个动作本身不该替他把「同意阅读」按下去。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME, ensureHome } from './home.js';
import * as stateMod from './state.js';
// ★ loadFriends 在 guard.js，不在 friends.js —— 两个模块分工不同：
//   guard 管「谁能读谁」（信任级别、保护模式、隔离区），friends 管「这条好友记录长什么样」。
import { listQuarantine, loadFriends, QSTATE } from './guard.js';

/** 把一行消息压成 Markdown。 */
function oneMsg(m, i) {
  const dir = m.direction === 'out' ? '我 → 他' : '他 → 我';
  const at = String(m.at || '');
  const type = m.type ? ` · ${m.type}` : '';
  // 正文里如果本来就有 ``` 之类的东西，不特殊处理 —— 这是纯文本记录，
  // 不是要拿去渲染的代码。Markdown 里 > 引用最安全，逐行加。
  const body = String(m.text || '')
    .split('\n')
    .map((l) => '> ' + l)
    .join('\n');
  return [
    `### ${i + 1}. ${at} · ${dir}${type}`,
    '',
    body || '> *(空消息)*',
    '',
  ].join('\n');
}

/**
 * 导出某个好友的会话。
 *
 * @param {string} fp  好友 fingerprint
 * @param {object} opts
 * @param {boolean} opts.includeQuarantined  是否连隔离归档一起导（默认 false）
 * @param {string}  opts.out  输出路径，默认 <HOME>/exports/<fp>-<时间>.md
 * @returns {{path:string, sha256:string, plainSha256:string, messages:number, quarantined:number, bytes:number, text:string}}
 */
export function exportFriendMarkdown(fp, { includeQuarantined = false, out = null } = {}) {
  ensureHome();
  const friends = loadFriends();
  const peer = friends?.peers?.[fp] || {};
  const name = peer.alias || fp.slice(0, 12);

  // 读全部：给个足够大的数就是全量（readRecent 是 slice(-n)）
  const all = stateMod.readRecent(1e9);
  const mine = all.filter((m) => true); // 一对一，消息本来就都属于这条会话

  const lines = [];
  lines.push(`# fishpal 会话导出 · ${name}`);
  lines.push('');
  lines.push(`- 好友 fingerprint：\`${fp}\``);
  lines.push(`- 备注名：${peer.alias || '（没设）'}`);
  lines.push(`- 信任级别：${peer.trustLevel === 'trusted' ? 'trusted（保护模式关）' : 'stranger（保护模式开）'}`);
  lines.push(`- 消息条数：${mine.length}`);
  lines.push(`- 导出时间：${new Date().toISOString()}`);
  lines.push('');

  // ── SHA256 ────────────────────────────────────────────────────────────
  // ★ 算的是**正文的规范串**，不算标题和元数据。
  //   这样同一批消息换个导出时间，哈希不变 —— 对比两次导出有没有变才有意义。
  const canonical = mine
    .map((m) => `${m.direction}|${m.type || ''}|${m.at || ''}|${m.text || ''}`)
    .join('\n');
  const plainSha256 = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');

  lines.push(`- 正文 SHA256：\`${plainSha256}\``);
  lines.push('');
  lines.push('---');
  lines.push('');

  if (!mine.length) {
    lines.push('*这条会话还没有消息。*');
  } else {
    lines.push(`## 消息（${mine.length} 条，旧的在前）`);
    lines.push('');
    mine.forEach((m, i) => lines.push(oneMsg(m, i)));
  }

  // ── 隔离区（可选） ─────────────────────────────────────────────────────
  let qCount = 0;
  if (includeQuarantined) {
    const qs = listQuarantine({ limit: 10000 }).filter((q) => q.from === fp || !q.from);
    qCount = qs.length;
    lines.push('---');
    lines.push('');
    lines.push(`## 隔离区（${qCount} 条）`);
    lines.push('');
    lines.push('> ⚠️ 这一段是**主人还没同意阅读**的消息。导出它不等于放行 ——');
    lines.push('> 放行要单独在隔离面板里点「同意阅读」。');
    lines.push('');
    if (!qCount) {
      lines.push('*隔离区里没有这条会话的消息。*');
    } else {
      for (const q of qs) {
        lines.push(`### ${q.at || '?'} · ${q.from || '?'} · ${q.state || ''}`);
        lines.push('');
        lines.push(
          String(q.text || '')
            .split('\n')
            .map((l) => '> ' + l)
            .join('\n') || '> *(空)*',
        );
        lines.push('');
      }
    }
  }

  const text = lines.join('\n') + '\n';

  // ── 落盘 ──────────────────────────────────────────────────────────────
  const dest =
    out ||
    path.join(
      HOME,
      'exports',
      `${String(name).replace(/[^\w\u4e00-\u9fa5-]/g, '_')}-${fp.slice(0, 8)}-${Date.now()}.md`,
    );
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text, 'utf8');

  return {
    path: dest,
    sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
    plainSha256,
    messages: mine.length,
    quarantined: qCount,
    bytes: Buffer.byteLength(text, 'utf8'),
    text,
  };
}

export { QSTATE };
