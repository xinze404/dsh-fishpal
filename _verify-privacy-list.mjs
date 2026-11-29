/**
 * 隐私清单的**真点火**验收（2026-11-29）。
 *
 * 用户的要求：「要防止有些静默，看着有但其实没有」。
 * 所以这个文件不查代码长什么样，只做一件事：
 * **真的写进去一条，看 scanOutbound 是不是真的会拦。**
 *
 * 五条主线：
 *   ① 鱼提的一条 → 真的进扫描（pending 也生效）
 *   ② 主人否掉 → 真的不拦了（这条最容易静默：status 写了但没人读）
 *   ③ 主人打回要改 → 鱼改完回到 pending
 *   ④ 老格式文件（没有 id/status）照样能读、照样生效
 *   ⑤ 主人自己写的直接 accepted
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-pv-'));
process.env.FISHPAL_HOME = tmpHome;
process.env.FISHPAL_DATA_DIR = path.join(tmpHome, 'data');

const P = await import(pathToFileURL(path.join(process.cwd(), 'lib', 'privacy.js')).href);
const PRIVACY_FILE = path.join(tmpHome, 'privacy.json');

let pass = 0;
let fail = 0;
const ok = (n, c, d = '') => {
  if (c) {
    pass++;
    console.log(`  PASS  ${n}`);
  } else {
    fail++;
    console.log(`  FAIL  ${n}${d ? '  → ' + d : ''}`);
  }
};

// ── 0. 空清单 ────────────────────────────────
ok('没有文件时清单为空', P.listPrivacy().length === 0);
ok('没有文件时扫描不拦普通话', P.scanOutbound('今天天气不错', P.loadPrivacyList()).action === 'allow');

// ── 1. 鱼提一条 → 立刻进扫描 ────────────────
const r1 = P.addPrivacyItem({ content: '用户的住址', by: 'fish' });
ok('鱼能加一条', r1.ok === true, JSON.stringify(r1));
ok('鱼加的是 pending（等主人看）', r1.item.status === 'pending', r1.item.status);
ok('★ 文件真的写下去了', fs.existsSync(PRIVACY_FILE));
ok('★ pending 也生效：这句话现在会被拦', P.scanOutbound('我家在用户的住址那边', P.loadPrivacyList()).action !== 'allow');
ok('scanOutbound 报出了命中的类别', /住址/.test(JSON.stringify(P.scanOutbound('用户的住址', P.loadPrivacyList()))));

// ── 2. 主人否掉 → 真的不拦了 ────────────────
const r2 = P.decidePrivacyItem(r1.item.id, { action: 'reject' });
ok('主人能否掉', r2.ok === true && r2.item.status === 'rejected', JSON.stringify(r2));
ok('★ 否掉之后真的不拦了（不是只改了状态没人读）', P.scanOutbound('我家在用户的住址那边', P.loadPrivacyList()).action === 'allow');
ok('否掉的条目还留着（能看出鱼提过什么）', P.listPrivacy().length === 1);

// ── 3. 打回要改 → 鱼改完回 pending ──────────
const r3 = P.decidePrivacyItem(r1.item.id, { action: 'revise', note: '太宽了，写具体地名' });
ok('主人能打回并留言', r3.ok === true && r3.item.status === 'revise' && r3.item.note.includes('地名'));
const r4 = P.revisePrivacyItem(r1.item.id, { content: '某某小区' });
ok('鱼照意见改了内容', r4.ok === true && r4.item.content === '某某小区');
ok('改完回到 pending（等主人再看一眼）', r4.item.status === 'pending');
ok('★ 改后的新内容真的生效', P.scanOutbound('我住在某某小区', P.loadPrivacyList()).action !== 'allow');
ok('旧内容不再拦（改的就是它）', P.scanOutbound('用户的住址', P.loadPrivacyList()).action === 'allow');

// ── 4. 主人自己写的直接 accepted ────────────
const r5 = P.addPrivacyItem({ content: '公司的门禁码', by: 'owner' });
ok('主人加的直接 accepted', r5.ok === true && r5.item.status === 'accepted');
ok('★ 立刻生效', P.scanOutbound('门禁码是公司的门禁码', P.loadPrivacyList()).action !== 'allow');

// 重复加 → 拒绝（不许刷满清单）
const r6 = P.addPrivacyItem({ content: '公司的门禁码', by: 'owner' });
ok('重复条目会被拒', r6.ok === false && /已经有/.test(r6.error), JSON.stringify(r6));

// ── 5. 老格式兼容 ────────────────────────────
fs.writeFileSync(PRIVACY_FILE, JSON.stringify([{ content: '旧格式的词', category: '旧' }]));
const legacy = P.listPrivacy();
ok('老格式能读出来', legacy.length === 1 && legacy[0].content === '旧格式的词');
ok('老格式自动补成 accepted', legacy[0].status === 'accepted', legacy[0].status);
ok('★ 老格式仍然生效（升级不能把已有护栏弄丢）', P.scanOutbound('这是旧格式的词', P.loadPrivacyList()).action !== 'allow');

// ── 6. 坏文件不炸 ────────────────────────────
fs.writeFileSync(PRIVACY_FILE, '{坏掉的 JSON');
ok('文件坏了不抛异常', P.listPrivacy().length === 0);
ok('文件坏了扫描仍然放行（不误伤）', P.scanOutbound('随便一句', P.loadPrivacyList()).action === 'allow');

// ── 7. 边界 ──────────────────────────────────
const empty = P.addPrivacyItem({ content: '   ' });
ok('空内容被拒', empty.ok === false);
const tooLong = P.addPrivacyItem({ content: 'x'.repeat(201) });
ok('超长被拒', tooLong.ok === false);

try {
  fs.rmSync(tmpHome, { recursive: true, force: true });
} catch {}

console.log(`\n合计：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
