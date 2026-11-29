/**
 * 出站隐私 + 审计自测（规格 7.1 / 7.5）。
 *
 * 重点验五件事：
 *   ① 凭据硬拦 —— 白名单也放不过（"无论如何都不该出现"）
 *   ② 好友独立清单优先于全局，命中任一层都拦
 *   ③ 白名单真的能放行被误伤的词
 *   ④ 脱敏规则真的在换（含住址、中文姓名），且中文姓名只认明确语境
 *   ⑤ 审计只记 {at,peer,action,categories}，**绝不记原文**
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TMP = path.join(os.tmpdir(), 'fishpal-priv-test-' + Math.random().toString(36).slice(2));
fs.mkdirSync(TMP, { recursive: true });
process.env.FISHPAL_HOME = TMP;

const P = await import('./lib/privacy.js');
const A = await import('./lib/audit.js');

let pass = 0;
let fail = 0;
const ok = (cond, label, extra) => {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + label);
  } else {
    fail += 1;
    console.log('FAIL  ' + label + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
  }
};

// ── ① 凭据硬拦 ───────────────────────────────────────────────────────────
{
  const pem = 'hello\n-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n';
  const r = P.scanOutbound(pem);
  ok(r.action === 'deny' && /私钥/.test(r.reason), 'PEM 私钥 → 拒发', r);

  const sk = 'my key is sk-abcdefghijklmnopqrstuvwxyz123';
  const r2 = P.scanOutbound(sk);
  ok(r2.action === 'deny', 'DeepSeek/OpenAI 密钥 → 拒发', r2);

  const gh = 'token ghp_abcdefghijklmnopqrstuvwxyz';
  ok(P.scanOutbound(gh).action === 'deny', 'GitHub token → 拒发');

  // 白名单放不过凭据
  const r3 = P.scanOutbound(sk, [], { whitelist: ['sk-abcdefghijklmnopqrstuvwxyz123'] });
  ok(r3.action === 'deny', '★ 白名单也放不过凭据（这是硬线）', r3);
}

// ── ② 隐私禁区 + 双层清单 ─────────────────────────────────────────────────
{
  const globalList = [{ content: '我家住在幸福小区', category: '住址' }];
  const friendList = [{ content: '那个项目代号', category: '特定项目' }];
  const text = '我跟你讲，那个项目代号是蓝色的';

  // 只有全局清单时，不拦
  ok(P.scanOutbound(text, globalList).action === 'allow', '不在全局清单里 → 放行');

  // 好友清单命中
  const r = P.scanOutbound(text, globalList, { friendList });
  ok(r.action === 'deny' && /好友清单/.test(r.reason), '★ 好友独立清单命中 → 拒发', r);

  // 全局命中
  const r2 = P.scanOutbound('我家住在幸福小区3号楼', globalList, { friendList });
  ok(r2.action === 'deny' && /隐私禁区/.test(r2.reason), '全局清单命中 → 拒发', r2);

  // 停用的条目不生效
  const r3 = P.scanOutbound(text, globalList, { friendList: [{ ...friendList[0], enabled: false }] });
  ok(r3.action === 'allow', '停用的好友条目 → 不拦', r3);
}

// ── ③ 白名单 ─────────────────────────────────────────────────────────────
{
  const globalList = [{ content: '测试鱼', category: '自定义' }];
  const r = P.scanOutbound('我是测试鱼，你好', globalList);
  ok(r.action === 'deny', '禁区词「测试鱼」→ 拒发（默认）', r);

  const r2 = P.scanOutbound('我是测试鱼，你好', globalList, { whitelist: ['测试鱼'] });
  ok(r2.action === 'allow', '★ 白名单放行「测试鱼」', r2);
}

// ── ④ 脱敏 ───────────────────────────────────────────────────────────────
{
  const r = P.scanOutbound('联系我 test@example.com 或者 13812345678');
  ok(r.action === 'redact', '邮箱+手机 → 脱敏', r);
  ok(/\[邮箱\]/.test(r.text) && /\[手机\]/.test(r.text), '占位符正确', r.text);
  ok(!/test@example\.com/.test(r.text), '原文邮箱不在了', r.text);

  const id = P.scanOutbound('身份证 110101199003078888');
  ok(id.action === 'redact' && /\[身份证\]/.test(id.text), '身份证 → 脱敏', id.text);

  // 按顺序：16~19 位纯数字会被"银行卡"先吃掉，所以用非纯数字的地址来验
  const addr = P.scanOutbound('我住在浙江省杭州市西湖区文三路 123 号');
  ok(/\[住址\]/.test(addr.text), '★ 详细住址 → 脱敏', addr.text);

  // 中文姓名：只认明确语境
  // ★ 2026-11-29 晚：这里的期望原来写的是 `张三→[姓名]`，**跟着一起错了**。
  //   实现里 tag 曾经是 '$1→[姓名]'（$1=真名），等于脱敏时把真名又写回输出 ——
  //   那等于没脱。实现已改成只留 '[姓名]'，这条断言的期望当时没跟上。
  //   判据跟上面第 89 行一致：**发出去的文本里不能有原文**。
  const name1 = P.scanOutbound('我叫张三，很高兴认识你');
  ok(/\[姓名\]/.test(name1.text) && !/张三/.test(name1.text), '★ 「我叫张三」→ 脱敏（且真名不残留）', name1.text);

  const name2 = P.scanOutbound('张三这个人挺有意思'); // 没明确语境，不该动
  ok(name2.action === 'allow', '★ 没有明确语境的姓名 → 不乱动（防误伤）', name2);

  // 白名单能救回被脱敏的词
  const wl = P.scanOutbound('发到 test@example.com 吧', [], { whitelist: ['test@example.com'] });
  ok(wl.action === 'allow', '★ 白名单救回邮箱', wl);
}

// ── ⑤ 审计：只记元数据，不记原文 ──────────────────────────────────────────
{
  A.audit({ peer: 'fp_aaa', action: A.AUDIT_ACTION.DENY_PRIVACY, categories: ['住址'] });
  A.audit({ peer: 'fp_bbb', action: A.AUDIT_ACTION.REDACT, categories: ['邮箱', '手机'] });

  const recs = A.readAudit().rows;
  ok(recs.length === 2, '写了两条', recs.length);
  ok(recs[0].action === 'deny_privacy', 'action 是枚举值', recs[0].action);
  ok(Array.isArray(recs[0].categories), 'categories 是数组');
  ok(typeof recs[0].at === 'string' && recs[0].at.includes('T'), 'at 是 ISO 时间', recs[0].at);

  // 关键：整条记录里没有原文
  const raw = fs.readFileSync(
    path.join(A.AUDIT_DIR, fs.readdirSync(A.AUDIT_DIR)[0]),
    'utf8',
  );
  ok(!/住址内容|邮箱内容|原文/.test(raw), '★ 审计里没有原文');
  ok(raw.includes('deny_privacy'), '审计里有 action');

  // 统计
  const st = A.statsAudit(1);
  ok(st.deny_privacy === 1 && st.redact === 1, '统计按 action 分组', st);
}

// ── ⑥ 审计清理（30 天）────────────────────────────────────────────────────
{
  const oldDay = path.join(A.AUDIT_DIR, '2000-01-01.jsonl');
  fs.writeFileSync(oldDay, '{"at":"2000-01-01","action":"x"}\n');
  const old = new Date('2000-01-01');
  fs.utimesSync(oldDay, old, old);
  const removed = A.sweepAudit();
  ok(removed >= 1, '★ 30 天前的审计被清掉', removed);
  ok(!fs.existsSync(oldDay), '旧文件真的没了');
}

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
console.log('临时目录：' + TMP);
process.exit(fail ? 1 : 0);
