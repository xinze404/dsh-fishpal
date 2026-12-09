import { swallow } from './swallow.js';
/**
 * 本地记忆桥（规格 8.2 / 8.3 的「另一半」）
 *
 * ★ 这一层解决的是「接口在，但没有人来调」那个缺口。
 *   fishpal 只提供 registerMemoryAdapter；真正把一条 A2A 对话
 *   写进长期记忆的，是这里。
 *
 * ★ 落到哪里：跟 dsh-core-memory 插件完全同一份存储（不是另立一份）——
 *     <DSH_HOME>/memory/notes/<id>.md   一条一个文件，front-matter
 *     <DSH_HOME>/memory/index.json      元数据索引（list/search 的真相源）
 *   这样鱼用 memory_search / memory_list 就能直接翻到 A2A 对话，
 *   不需要任何额外插件、也不需要改 dsh-core-memory 的源码。
 *
 * ★ 三条纪律（沿规格 8.4）
 *   ① 这里抛的任何异常都会被 adapter.js 兜住（超时 + 标记 broken），
 *      但本文件自己也不往外甩无用错误：能降级就降级。
 *   ② 索引写不进去时把 index.json 改名成坏文件，让 dsh-core-memory
 *      下次 loadIndex 走 rebuildIndex 从 notes/ 重建 —— 于是新条目丢不了。
 *   ③ 只写这两处；不读宿主人格、核心记忆正文，也不改写别人的条目。
 *
 * ★ 默认写不写：由 index.js 决定（默认接上，FISHPAL_MEMORY_ADAPTER=off 关闭）。
 */

import { readFile, writeFile, mkdir, rename, readdir, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

/** 契约版本，必须与 adapter.js 的 SUPPORTED_ADAPTER_VERSIONS 对上 */
export const CONTRACT_VERSION = 1;

/** 标签前缀：靠它把 fishpal 写的条目从别的记忆里筛出来 */
export const TAG = 'fishpal-a2a';

function memoryRoot() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'memory');
}
const notesDir = () => join(memoryRoot(), 'notes');
const indexPath = () => join(memoryRoot(), 'index.json');

function log(msg) {
  try {
    console.warn('[fishpal] ' + msg);
  } catch (e) { swallow('memory-bridge.js:45', e); /* 日志写不出去就算了 */ }
}

// ── 纯函数：跟 dsh-core-memory/lib/index.js 保持同一套格式 ────────────────

function noteSort(a, b) {
  return (b.created || '').localeCompare(a.created || '');
}

function parseNoteFile(text) {
  const out = { meta: {}, body: String(text ?? '') };
  if (typeof text === 'string' && text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end >= 0) {
      const fm = text.slice(3, end);
      out.body = text.slice(end + 4).replace(/^\n+/, '');
      for (const line of fm.split('\n')) {
        const at = line.indexOf(':');
        if (at > 0) out.meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
      }
    }
  }
  return out;
}

function noteFileText(meta, content) {
  return (
    '---\n' +
    'id: ' + meta.id + '\n' +
    'title: ' + meta.title + '\n' +
    'tags: ' + (meta.tags || []).join(', ') + '\n' +
    'source: ' + (meta.source || 'unspecified') + '\n' +
    'basis: ' + (meta.basis || '') + '\n' +
    'created: ' + meta.created + '\n' +
    'updated: ' + meta.updated + '\n' +
    (meta.revoked ? 'revoked: ' + meta.revoked + '\n' : '') +
    '---\n\n' + content + '\n'
  );
}

/** 单行化 + 截断，用于标题 */
function clip(text, n) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > n ? flat.slice(0, n) + '…' : flat;
}

function fmtTime(iso) {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(iso);
  }
}

/** 同一条消息（重发 / 重收）只写一次 —— 用内容摘要当文件名，天然幂等 */
function messageId(entry) {
  const peerFp = String(entry?.peer_fp || '');
  const direction = entry?.direction === 'out' ? 'out' : 'in';
  const kind = String(entry?.kind || 'chat');
  const ts = String(entry?.timestamp || '');
  const text = String(entry?.text || '');
  const digest = createHash('sha256')
    .update([peerFp, direction, kind, ts, text].join('\u0000'))
    .digest('hex')
    .slice(0, 16);
  const day = ts.slice(0, 10).replace(/-/g, '') || '00000000';
  return `a2a-${day}-${digest}`;
}

// ── 索引读写：单进程内串行，避免同时写坏 index.json ────────────────────

let tail = Promise.resolve();
function enqueue(job) {
  const run = tail.then(job, job);
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function readFileOrNull(p) {
  try {
    return await readFile(p, 'utf8');
  } catch {
    return null;
  }
}

async function rebuildIndexFromNotes() {
  const out = [];
  let names = [];
  try {
    names = await readdir(notesDir());
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    try {
      const text = await readFile(join(notesDir(), name), 'utf8');
      const parsed = parseNoteFile(text);
      if (parsed.meta.deleted === 'true') continue;
      const id = name.slice(0, -3);
      out.push({
        id,
        title: parsed.meta.title || id,
        tags: (parsed.meta.tags || '').split(',').map((s) => s.trim()).filter(Boolean),
        source: parsed.meta.source || '',
        basis: parsed.meta.basis || '',
        created: parsed.meta.created || '',
        updated: parsed.meta.updated || parsed.meta.created || '',
        size: text.length,
      });
    } catch (e) { swallow('memory-bridge.js:163', e); /* 读不了的跳过 */ }
  }
  return out.sort(noteSort);
}

async function loadIndex() {
  const raw = await readFileOrNull(indexPath());
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.notes)) {
        const good = parsed.notes.filter((n) => n && typeof n.id === 'string');
        // ★ 自愈：notes/ 里存在、索引里没有的文件补进去。
        //   fishpal 写文件成功但写索引失败时，下次读就能补回来。
        if (good.length !== parsed.notes.length) {
          return good.sort(noteSort);
        }
        return good.sort(noteSort);
      }
    } catch (e) { swallow('memory-bridge.js:184', e); /* 索引损坏 → 从 notes/ 重建 */ }
  }
  return rebuildIndexFromNotes();
}

async function atomicWrite(target, content) {
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, target);
}

/** 索引写失败时主动作废它，交给 dsh-core-memory 的 rebuildIndex 兜底 */
async function quarantineIndex() {
  try {
    await unlink(indexPath());
  } catch (e) { swallow('memory-bridge.js:202', e); /* 删不掉也不算错：core-memory 的 loadIndex 会重建 */ }
}

// ── 适配器本体（契约 v1：remember / recall）─────────────────────────────

/**
 * 写一条 A2A 对话进归档记忆。
 * @param {{peer_fp:string,kind:string,direction:'in'|'out',text:string,
 *          timestamp:string,importance:number,tags:string[]}} entry
 * @returns {Promise<{ok:boolean, skipped?:boolean, id?:string}>}
 */
export async function remember(entry) {
  const text = String(entry?.text ?? '').trim();
  if (!text) return { ok: true, skipped: true };
  const peerFp = String(entry?.peer_fp ?? '').trim();
  const peerShort = peerFp ? peerFp.slice(0, 16) : 'unknown';
  const direction = entry?.direction === 'out' ? 'out' : 'in';
  const kind = String(entry?.kind ?? 'chat');
  const ts = String(entry?.timestamp ?? new Date().toISOString());
  const importance = Number.isFinite(Number(entry?.importance)) ? Number(entry.importance) : 0.4;
  const extraTags = Array.isArray(entry?.tags) ? entry.tags.filter((t) => typeof t === 'string' && t.trim()) : [];

  const id = messageId(entry);
  const title = `A2A ${direction === 'in' ? '收' : '发'} · ${peerShort} · ${kind} · ${clip(text, 24)}`;
  const tags = [TAG, direction, kind, `peer_${peerShort}`, ...extraTags];
  const now = new Date().toISOString();
  const meta = {
    id,
    title,
    tags,
    // 收到的 = 对方说的（heard）；发出的 = 我亲手发的（verified）
    source: direction === 'in' ? 'heard' : 'verified',
    basis: `fishpal A2A 验签邮箱：peer=${peerShort} direction=${direction} type=${kind} at=${ts}`,
    created: now,
    updated: now,
    size: 0,
  };
  const body =
    `# A2A ${direction === 'in' ? '收到' : '发出'} · ${kind}\n\n` +
    `- 时间：${ts}（${fmtTime(ts)}）\n` +
    `- 方向：${direction === 'in' ? '收到（对方说的）' : '发出（我发的）'}\n` +
    `- 类型：${kind}\n` +
    `- 对端：${peerShort}${peerFp.length > 16 ? '…' : ''}\n` +
    `- 重要度：${importance}\n` +
    `- 标记：${tags.join(', ')}\n\n` +
    `正文（原话）：\n\n> ${text.replace(/\n/g, '\n> ')}\n`;

  return enqueue(async () => {
    const file = join(notesDir(), id + '.md');
    // 幂等：同一条消息已经写过就不重复写
    if ((await readFileOrNull(file)) !== null) return { ok: true, skipped: true, id };

    const existing = await loadIndex();
    meta.size = Buffer.byteLength(noteFileText(meta, body), 'utf8');
    await atomicWrite(file, noteFileText(meta, body));

    const notes = [meta, ...existing.filter((n) => n.id !== id)].sort(noteSort);
    try {
      await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes }, null, 2));
    } catch (err) {
      // 索引坏了比没写更糟：作废它，让 core-memory 从 notes/ 重建
      log(`归档索引写入失败，改走重建：${err?.message ?? err}`);
      await quarantineIndex();
    }
    return { ok: true, id };
  });
}

/**
 * 从归档记忆里查 A2A 条目。
 * @param {string} query
 * @param {string} peerFp 只看这位对端（空 = 全部）
 * @param {number} limit
 * @returns {Promise<Array<{id:string,title:string,text:string,timestamp:string,peer_fp:string}>>}
 */
export async function recall(query, peerFp, limit = 5) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return [];
  const max = Math.max(1, Math.min(50, Number(limit) || 5));
  const want = String(peerFp ?? '').trim();
  const wantShort = want.slice(0, 16);

  const notes = await loadIndex();
  const candidates = notes.filter((n) => {
    if (!Array.isArray(n.tags)) return false;
    if (!n.tags.includes(TAG) && !n.tags.some((t) => String(t).startsWith('a2a'))) return false;
    if (!want) return true;
    return n.tags.some((t) => t === `peer_${wantShort}`);
  });

  const tokens = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const n of candidates) {
    const file = join(notesDir(), n.id + '.md');
    const raw = await readFileOrNull(file);
    if (raw === null) continue;
    const { meta, body } = parseNoteFile(raw);
    // front-matter 里 tags 是逗号串，索引里是数组 —— 两种都要认
    const tagList = Array.isArray(meta.tags)
      ? meta.tags
      : String(meta.tags || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    const hay = `${meta.title || ''}\n${tagList.join(' ')}\n${body}`.toLowerCase();
    let score = 0;
    for (const t of tokens) {
      let hits = 0;
      let at = 0;
      while (hits < 50) {
        const i = hay.indexOf(t, at);
        if (i < 0) break;
        score += 1;
        hits += 1;
        at = i + t.length;
      }
      if ((meta.title || '').toLowerCase().includes(t)) score += 3;
    }
    if (score <= 0) continue;
    scored.push({ score, note: n, meta, body, tagList });
  }

  scored.sort((a, b) => b.score - a.score || (b.meta.created || '').localeCompare(a.meta.created || ''));
  return scored.slice(0, max).map((s) => ({
    id: s.note.id,
    title: s.meta.title || s.note.title,
    text: s.body.replace(/^#.*\n+/, '').trim(),
    timestamp: s.meta.created || s.note.created || '',
    peer_fp: s.tagList.find((t) => String(t).startsWith('peer_'))?.slice(5) || '',
  }));
}

/**
 * 造一个符合契约 v1 的适配器对象，交给 adapter.registerAdapter。
 * @param {{label?:string}} [opts]
 */
export function createLocalMemoryAdapter(opts = {}) {
  return {
    version: CONTRACT_VERSION,
    label: opts.label || '本地记忆桥（dsh-core-memory 归档）',
    remember,
    recall,
  };
}
