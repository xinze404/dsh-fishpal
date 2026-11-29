/**
 * 消息撤回（规格 5.7）
 *
 * 规则只有一条硬的：**只允许撤回本方已发送、对端尚未同意阅读的消息。**
 *   一旦对端主人已经点了「同意阅读」，撤回窗口永久关闭。
 *
 * 为什么这条不能松：撤回不是编辑权。
 * 如果对端已经读过、而且已经基于它做了判断，撤回就等于篡改历史——
 * 那比不撤回更糟：对方记得自己读过，却找不到原文，只会怀疑自己。
 *
 * 报文设计：
 *   撤回 = 一条 `recall` 报文，reply_to 指向被撤回的消息 id
 *   对端处理完回一条 `recall`，reply_to 指向**发起撤回那条**，text 写结果：
 *     "recalled"  = 撤了
 *     "refused"   = 已读，撤不了
 *     "missing"   = 找不到那条消息
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = () => process.env.FISHPAL_HOME || path.join(os.homedir(), '.fishpal');
const mailboxPath = () => path.join(HOME(), 'mailbox.jsonl');

export const RECALL_RESULT = Object.freeze({
  RECALLED: 'recalled',
  REFUSED: 'refused',
  MISSING: 'missing',
});

/** 撤了之后展示的占位文本 */
export const RECALLED_TEXT = '（这条消息已被发送方撤回）';

function readLines(p) {
  try {
    return fs
      .readFileSync(p, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function writeLines(p, rows) {
  const body = rows.map((r) => JSON.stringify(r)).join('\n');
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, body + (rows.length ? '\n' : ''));
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* Windows 上尽力而为 */
  }
  fs.renameSync(tmp, p);
}

/**
 * 本地检查：这条能不能发起撤回？
 *
 * @param {string} messageId 要撤回的消息 id
 * @returns {{ok: boolean, code?: string, detail?: string}}
 */
export function canRecall(messageId) {
  const rows = readLines(mailboxPath());
  const row = rows.find((r) => r && r.message && r.message.id === messageId);
  if (!row) return { ok: false, code: 'not_found', detail: '本机记录里没有这条' };
  if (row.direction !== 'out') {
    return { ok: false, code: 'not_mine', detail: '只能撤回自己发出去的' };
  }
  if (row.recalled) return { ok: false, code: 'already_recalled', detail: '已经撤过了' };
  if (row.recallPending) return { ok: false, code: 'pending', detail: '撤回已经发出去了，在等对面回执' };
  return { ok: true };
}

/**
 * 一次算出「所有现在能撤回的消息 id」。
 *
 * ★ 为什么要有这个：`canRecall` 每次都把整个 mailbox 读一遍再 find。
 *   界面上要标出哪几条能撤，逐条问它 = N 次读盘。消息一多就是灾难。
 *   这里读一次，返回 Set，界面按 id 查表。
 *
 * 判据跟 canRecall 完全一致 —— 这里和那里要是两套逻辑，迟早对不上。
 */
export function recallableIds() {
  const rows = readLines(mailboxPath());
  const out = new Set();
  for (const r of rows) {
    if (!r || !r.message || !r.message.id) continue;
    if (r.direction !== 'out') continue;
    if (r.recalled) continue;
    if (r.recallPending) continue;
    out.add(r.message.id);
  }
  return out;
}

/** 标记「发起过撤回，等回执」 */
export function markRecallPending(messageId) {
  const rows = readLines(mailboxPath());
  const row = rows.find((r) => r && r.message && r.message.id === messageId);
  if (!row) return false;
  row.recallPending = true;
  row.recallAt = new Date().toISOString();
  writeLines(mailboxPath(), rows);
  return true;
}

/**
 * 处理「对方发来的撤回请求」——看看本机能不能让这条消失。
 *
 * ★ 判据是本机那条 in 消息的 `readAt`（同意阅读的时间）。
 *   有 readAt = 主人已经读过 = 拒绝撤回。
 *
 * @param {object} msg 收到的 recall 报文（reply_to = 要撤回的那条）
 * @returns {{ok: boolean, result: string, targetId?: string, error?: string}}
 */
export function applyInboundRecall(msg, { now = new Date() } = {}) {
  if (!msg || msg.type !== 'recall') return { ok: false, result: RECALL_RESULT.MISSING, error: '不是 recall 报文' };
  const targetId = msg.reply_to;
  if (!targetId) return { ok: false, result: RECALL_RESULT.MISSING, error: 'recall 没带 reply_to' };

  const rows = readLines(mailboxPath());
  const row = rows.find((r) => r && r.message && r.message.id === targetId);
  if (!row) return { ok: true, result: RECALL_RESULT.MISSING, targetId, detail: '本机没有这条' };

  // 只处理别人发给我们的
  if (row.direction !== 'in') {
    return { ok: true, result: RECALL_RESULT.MISSING, targetId, detail: '那不是对方发的' };
  }

  // ★ 已经同意阅读 = 撤回窗口关闭
  if (row.readAt) {
    return {
      ok: true,
      result: RECALL_RESULT.REFUSED,
      targetId,
      detail: `已在 ${row.readAt} 读过，不能撤回`,
    };
  }

  row.recalled = true;
  row.recalledAt = now.toISOString();
  row.recalledBy = 'peer';
  row.originalText = row.message.text; // 留原文给 audit 核对，展示用占位
  row.message.text = RECALLED_TEXT;
  writeLines(mailboxPath(), rows);

  return { ok: true, result: RECALL_RESULT.RECALLED, targetId };
}

/**
 * 处理「撤回回执」——对面告诉我们撤没撤成。
 * @returns {{ok: boolean, result?: string}}
 */
export function applyRecallReceipt(msg) {
  if (!msg || msg.type !== 'recall') return { ok: false };
  const targetId = msg.reply_to;
  if (!targetId) return { ok: false };
  const result = String(msg.text || '').trim();
  if (!Object.values(RECALL_RESULT).includes(result)) return { ok: false, result };

  const rows = readLines(mailboxPath());
  const row = rows.find((r) => r && r.message && r.message.id === targetId);
  if (!row) return { ok: false, result };

  row.recallPending = false;
  row.recallResult = result;
  row.recallDoneAt = new Date().toISOString();
  if (result === RECALL_RESULT.RECALLED) {
    row.recalled = true;
    row.originalText = row.message.text;
    row.message.text = RECALLED_TEXT;
  }
  writeLines(mailboxPath(), rows);
  return { ok: true, result };
}

/** 本机那条消息有没有被读过（决定能撤不能撤） */
export function isRead(messageId) {
  const rows = readLines(mailboxPath());
  const row = rows.find((r) => r && r.message && r.message.id === messageId);
  return !!(row && row.readAt);
}
