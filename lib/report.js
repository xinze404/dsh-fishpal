import { swallow } from './swallow.js';
/**
 * 举报（手册 6.7）。
 *
 * ★ 留**完整原始快照**，不是摘要。
 *   摘要等于把证据编辑了一遍 —— 以后想核对「当时那条到底怎么说的、
 *   从哪个匿名身份来的、什么时候到的」，原文没了就再也补不回来。
 *   所以这里存的是整条隔离记录原样（深拷贝），一个字不裁。
 *
 * ★ 举报 ≠ 拉黑。举报是「记下来、留证据」，拉黑是「以后不收」。
 *   两件事分开：有的垃圾只值得记一笔，有的要直接挡在门外。
 *   举报结果里带 `anonSignPub`，就是为了让「举报完顺手拉黑」少一步。
 *
 * ★ 本机只有主人一个人，所以手册里的「被多人举报」在这台机器上
 *   只能落成「同一个匿名身份被举报过几次」—— 说清楚，别假装有跨节点黑名单。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 手册 6.7 的五个分类。key 用英文，标签给人看。 */
export const REPORT_REASONS = {
  harassment: '骚扰',
  scam: '诈骗',
  spam: '垃圾',
  lure: '恶意诱导',
  other: '其他',
};

export const REPORT_REASON_KEYS = Object.keys(REPORT_REASONS);

function reportFile(dataDir) {
  return path.join(dataDir, 'reports.jsonl');
}

/**
 * 从一条隔离记录里挖出匿名公钥（漂流瓶才有）。
 * ★ 挖不到就返回 null —— 普通来信没有匿名公钥，这是正常的，不是错。
 */
export function extractAnonSignPub(rec) {
  const t = rec && typeof rec.text === 'string' ? rec.text : '';
  if (!t) return null;
  try {
    const p = JSON.parse(t);
    return typeof p?.anon_sign_pub === 'string' && p.anon_sign_pub ? p.anon_sign_pub : null;
  } catch {
    return null;
  }
}

/**
 * 记一次举报。
 * @param {string} dataDir
 * @param {object} opts
 * @param {object} opts.quarantine 整条隔离记录（guard.listQuarantine 返回的那种）
 * @param {string} opts.reason      harassement / scam / spam / lure / other
 * @param {string} [opts.note]      一句话备注（最多 300 字）
 * @param {string} [opts.reporterFp] 举报人（本机身份，可选）
 */
export function addReport(dataDir, { quarantine, reason, note = '', reporterFp = '' } = {}) {
  if (!quarantine || typeof quarantine !== 'object' || !quarantine.id) {
    return { ok: false, error: '要说明举报哪一条（缺隔离记录）' };
  }
  const key = REPORT_REASON_KEYS.includes(reason) ? reason : 'other';
  const rec = {
    schemaVersion: 1,
    id: 'rp_' + crypto.randomBytes(8).toString('hex'),
    at: new Date().toISOString(),
    // ★ 分类 + 人话标签都存：以后分了档想改文案，老记录不会变成空白
    reason: key,
    reasonLabel: REPORT_REASONS[key],
    note: String(note ?? '').slice(0, 300),
    targetId: quarantine.id,
    targetType: quarantine.type ?? null,
    targetFrom: quarantine.from ?? null,
    // ★ 完整原始快照：整条隔离记录，一个字不裁
    snapshot: JSON.parse(JSON.stringify(quarantine)),
    // ★ 顺手把匿名公钥拎出来：举报完想拉黑，不用再去解一遍 JSON
    anonSignPub: extractAnonSignPub(quarantine),
    reporterFp: String(reporterFp || ''),
  };
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(reportFile(dataDir), JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    return { ok: false, error: '举报记不下来（磁盘或权限问题）：' + (e?.message ?? e) };
  }
  return { ok: true, report: rec };
}

/** 读举报记录（最新在前）。坏行跳过，不因为一行坏了看不见别的。 */
export function listReports(dataDir, { limit = 50 } = {}) {
  let raw = '';
  try {
    raw = fs.readFileSync(reportFile(dataDir), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      out.push(JSON.parse(s));
    } catch (e) { swallow('report.js:105', e); /* 坏行跳过 */ }
  }
  return out.reverse().slice(0, Math.max(1, Number(limit) || 50));
}

/** 某个匿名公钥被举报过几次（本机视角，不是跨节点）。 */
export function countReportsFor(dataDir, anonSignPub) {
  const key = String(anonSignPub || '');
  if (!key) return 0;
  return listReports(dataDir, { limit: 10000 }).filter((r) => r && r.anonSignPub === key).length;
}

/** 按分类汇总 —— 面板上用，一眼看出这台机器最常挡什么。 */
export function reportSummary(dataDir) {
  const all = listReports(dataDir, { limit: 10000 });
  const by = {};
  for (const k of REPORT_REASON_KEYS) by[k] = 0;
  for (const r of all) {
    const k = REPORT_REASON_KEYS.includes(r?.reason) ? r.reason : 'other';
    by[k] += 1;
  }
  return { total: all.length, by, labels: REPORT_REASONS };
}
