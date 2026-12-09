import { swallow } from './swallow.js';
/**
 * 审计日志（规格 7.1 / 7.5）
 *
 * ★ 三条硬约束，写的时候就守着：
 *   ① **不记原文**。只记 {at, peer, action, categories}。原文留在消息库里，
 *      日志层只留"谁在哪一步被什么类别拦了"。
 *   ② 按天写，30 天清理。不清就成了永远长。
 *   ③ 文件 0600。
 *
 * 日志路径：`~/.fishpal/audit/YYYY-MM-DD.jsonl`
 */
import fs from 'node:fs';
import path from 'node:path';
import { HOME, ensureHome } from './identity.js';

export const AUDIT_DIR = path.join(HOME, 'audit');
export const AUDIT_RETAIN_DAYS = 30;

/** action 枚举化（规格要求 categories 枚举化） */
export const AUDIT_ACTION = {
  DENY_PRIVACY: 'deny_privacy', // 隐私禁区命中
  DENY_CREDENTIAL: 'deny_credential', // 凭据硬拦截
  REDACT: 'redact', // 脱敏
  DENY_LEVEL: 'deny_level', // 档位/保护模式拦
  DENY_BUDGET: 'deny_budget', // 预算硬停
  DENY_LOOP: 'deny_loop', // 熔断/近重复
  DENY_QUOTA: 'deny_quota', // 配额
  DENY_READONLY: 'deny_readonly', // 只读模式
  QUEUE: 'queue', // 排队
  DEAD_LETTER: 'dead_letter', // 进死信
  PAUSE: 'pause', // 预算暂停
  RESUME: 'resume', // 预算恢复
  COOLDOWN_CLEAR: 'cooldown_clear', // 手动解除熔断
  TRUST_CHANGE: 'trust_change', // 信任级别变更
  RELEASE: 'release', // 放行隔离消息
  ARCHIVE: 'archive', // 拒绝隔离消息
};

function dayFile(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return path.join(AUDIT_DIR, `${y}-${m}-${d}.jsonl`);
}

/**
 * 写一条审计。
 *
 * @param {{peer?:string, action:string, categories?:string[], note?:string}} entry
 */
export function audit(entry) {
  try {
    ensureHome();
    fs.mkdirSync(AUDIT_DIR, { recursive: true });
    const rec = {
      at: new Date().toISOString(),
      peer: entry.peer || null,
      action: entry.action,
      categories: Array.isArray(entry.categories) ? entry.categories : [],
    };
    if (entry.note) rec.note = String(entry.note).slice(0, 200);
    fs.appendFileSync(dayFile(), JSON.stringify(rec) + '\n', { mode: 0o600 });
  } catch {
    // 审计失败不能拖垮发送路径
  }
}

/**
 * 读某天（默认今天）的审计，调试和面板用。
 *
 * ★ v0.9.0：坏行**不再静默丢弃**。以前 JSON.parse 失败直接 return null、
 *   再 filter(Boolean) 掉 —— 结果是一条被截断/写坏的审计行人间蒸发，
 *   查账时对不上数也找不到原因。现在坏行照旧不进结果（免得整个模块崩），
 *   但会计数并在 `broken` 里给出行号和前 60 字，供上层打 WARN。
 *
 * @returns {{ok:boolean, rows:object[], broken:{line:number, head:string}[], file:string}}
 */
export function readAudit(day) {
  const file = day ? path.join(AUDIT_DIR, `${day}.jsonl`) : dayFile();
  const broken = [];
  try {
    const rows = [];
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!l.trim()) continue;
      try {
        rows.push(JSON.parse(l));
      } catch {
        broken.push({ line: i + 1, head: String(l).slice(0, 60) });
      }
    }
    return { ok: true, rows, broken, file };
  } catch {
    return { ok: false, rows: [], broken, file };
  }
}

/**
 * 启动时扫一遍账本（规格 v0.9.0：坏行要有人知道）。
 * 只读、不修、不删 —— 发现坏了就把「哪个文件第几行」报出来。
 */
export function scanAuditLedgers(limitDays = 7) {
  const out = { scanned: 0, brokenTotal: 0, broken: [] };
  try {
    const today = Date.now();
    for (let i = 0; i < limitDays; i++) {
      const d = new Date(today - i * 86400000);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const day = `${y}-${m}-${dd}`;
      const r = readAudit(day);
      out.scanned++;
      if (r.broken.length) {
        out.brokenTotal += r.broken.length;
        out.broken.push({ day, file: r.file, lines: r.broken.slice(0, 5), count: r.broken.length });
      }
    }
  } catch (e) { swallow('audit.js:121', e); /* 扫不动也不影响主流程 */ }
  return out;
}

/** 清理 30 天前的审计文件。返回删除了几个。 */
export function sweepAudit(now = Date.now()) {
  let removed = 0;
  try {
    if (!fs.existsSync(AUDIT_DIR)) return 0;
    const cutoff = now - AUDIT_RETAIN_DAYS * 86400 * 1000;
    for (const f of fs.readdirSync(AUDIT_DIR)) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) continue;
      const full = path.join(AUDIT_DIR, f);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) {
          fs.unlinkSync(full);
          removed += 1;
        }
      } catch (e) { swallow('audit.js:140', e); }
    }
  } catch (e) { swallow('audit.js:142', e); }
  return removed;
}

/** 按 action 统计最近 N 天，面板用 */
export function statsAudit(days = 7, now = Date.now()) {
  const out = {};
  for (let i = 0; i < days; i += 1) {
    const d = new Date(now - i * 86400 * 1000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    // ★ readAudit 现在返回 {ok,rows,broken,file}，取 rows。
    for (const rec of readAudit(key).rows) {
      out[rec.action] = (out[rec.action] || 0) + 1;
    }
  }
  return out;
}
