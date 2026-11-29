/**
 * 举报（手册 6.7）的验收。
 *
 * ★ 这一项最容易做错的地方不是「能不能举报」，是**快照是不是原件**：
 *   如果存的是「截了 300 字的摘要」，以后想核对当时那句到底怎么说的就没了 ——
 *   摘要等于把证据编辑了一遍。所以这里专门有一条断言：正文一个字没裁。
 *
 * ★ 举报 ≠ 拉黑：举报只留证据 + 归档（鱼读不到），拉黑是收件侧的事（_verify-block.mjs）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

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

function req(port, { method = 'POST', path: p = '/api/review', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : JSON.stringify(body);
    const r = http.request(
      { host: '127.0.0.1', port, method, path: p, headers: { 'Content-Type': 'application/json' }, timeout: 4000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            /* 非 JSON 就算了 */
          }
          resolve({ status: res.statusCode, json, raw });
        });
      },
    );
    r.on('error', reject);
    r.on('timeout', () => r.destroy(new Error('timeout')));
    if (data) r.write(data);
    r.end();
  });
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-rep-'));
process.env.FISHPAL_HOME = home;

const guard = await import('./lib/guard.js');
const report = await import('./lib/report.js');
const { startSettingsServer, REVIEW_ACTIONS } = await import('./lib/localserver.js');

// ── 造一条长文本隔离记录（验证快照不裁剪）───────────────────────
const long = '这是一条很长的陌生人来信，每一句都要原样留下来。'.repeat(20);
const q1 = guard.quarantineMessage({ id: 'm1', type: 'chat', from: 'fp_evil', text: long, seq: 3, thread_id: 't1' });
ok('隔离记录写进去了', guard.listQuarantine({ state: guard.QSTATE.PENDING }).length === 1);

// ── 五个分类都能记 ────────────────────────────────────────────
for (const k of report.REPORT_REASON_KEYS) {
  const r = report.addReport(home, { quarantine: q1, reason: k });
  ok('分类 ' + k + ' 记下来了', r.ok === true && r.report.reason === k);
  ok('分类 ' + k + ' 有中文标签', typeof r.report.reasonLabel === 'string' && r.report.reasonLabel.length > 0);
}

// ── 完整原始快照 ──────────────────────────────────────────────
const all = report.listReports(home, { limit: 100 });
ok('五次举报都在', all.length === 5, String(all.length));
const snap = all[0].snapshot;
ok('快照有 text', typeof snap.text === 'string');
ok('快照正文一个字没裁', snap.text === long, snap.text.length + ' vs ' + long.length);
ok('快照保留 from/type/seq', snap.from === 'fp_evil' && snap.type === 'chat' && snap.seq === 3);
ok('快照保留 threadId', snap.threadId === 't1');
ok('快照是深拷贝（不是同一个对象）', snap !== q1);
ok('快照是原状态 quarantined（没被举报动作改掉）', snap.state === guard.QSTATE.PENDING);
ok('每条举报都有自己的 id', new Set(all.map((r) => r.id)).size === all.length && all.every((r) => /^rp_/.test(r.id)));

// ── 非法分类兜底 ──────────────────────────────────────────────
const rBad = report.addReport(home, { quarantine: q1, reason: '随便写的' });
ok('不认识的分类落 other', rBad.ok && rBad.report.reason === 'other');
ok('other 的中文标签是「其他」', rBad.report.reasonLabel === '其他');
ok('没有隔离记录 → 拒绝', report.addReport(home, { quarantine: null, reason: 'spam' }).ok === false);
ok('备注最多 300 字', report.addReport(home, { quarantine: q1, reason: 'spam', note: 'x'.repeat(500) }).report.note.length === 300);

// ── 匿名公钥提炼（漂流瓶）────────────────────────────────────
const pkt = JSON.stringify({ type: 'bottle', text: 'hi', anon_sign_pub: 'PUB123', anon_pub: 'EX123' });
const q2 = guard.quarantineMessage({ id: 'm2', type: 'bottle', from: 'fp_x', text: pkt, seq: 4 });
const r2 = report.addReport(home, { quarantine: q2, reason: 'spam' });
ok('漂流瓶能拎出匿名公钥', r2.report.anonSignPub === 'PUB123');
ok(
  '普通来信没有匿名公钥 → null',
  report.listReports(home, { limit: 100 }).find((x) => x.targetId === 'm1').anonSignPub === null,
);
ok('同一个匿名公钥被举报 1 次', report.countReportsFor(home, 'PUB123') === 1);
ok('空 pub 计数 0（不把空白当同一个人）', report.countReportsFor(home, '') === 0);

// ── 汇总 ──────────────────────────────────────────────────────
const sum = report.reportSummary(home);
ok('汇总总数对', sum.total === 8, String(sum.total));
ok('汇总覆盖五个分类', Object.keys(sum.by).length === 5);
ok('汇总带中文标签', sum.labels.spam === '垃圾' && sum.labels.lure === '恶意诱导');

// ── 坏行容错 ──────────────────────────────────────────────────
fs.appendFileSync(path.join(home, 'reports.jsonl'), '{坏行\n', 'utf8');
ok('坏行不炸、别的还看得见', report.listReports(home, { limit: 1000 }).length === 8);

// ── 真服务：/api/review 认 report 并透传 reason ───────────────
ok('REVIEW_ACTIONS 里有 report', REVIEW_ACTIONS.has('report'));
const got = [];
const server = await startSettingsServer({
  onFriendPatch: () => ({ ok: true }),
  onReview: (id, action, opts) => {
    got.push({ id, action, opts });
    return { ok: true, text: '已举报（测试）' };
  },
});
const P = server.port;
const T = server.token;

const r3 = await req(P, { body: { token: T, id: 'm1', action: 'report', reason: 'scam' } });
ok('report 请求 200', r3.status === 200, String(r3.status));
ok('reason 一路透传到回调', got[0] && got[0].opts && got[0].opts.reason === 'scam', JSON.stringify(got[0] || null));
const r4 = await req(P, { body: { token: T, id: 'm1', action: 'nope' } });
ok('不认识的 action 400', r4.status === 400, String(r4.status));
const r5 = await req(P, { body: { token: T, id: '', action: 'report', reason: 'spam' } });
ok('缺 id 400', r5.status === 400, String(r5.status));
const r6 = await req(P, { body: { token: 'deadbeef'.repeat(8), id: 'm1', action: 'report', reason: 'spam' } });
ok('错令牌 403', r6.status === 403, String(r6.status));
server.close();

console.log('');
console.log('合计：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
