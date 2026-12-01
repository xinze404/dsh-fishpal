// /api/wordfilter 的验收：界面加了词，真的写进表、真的报条数、真的能清空。
// ★ 测试会碰真实屏蔽表 —— 先备份，finally 里原样写回。
import fs from 'node:fs';
import { startSettingsServer } from './lib/localserver.js';
import { blocklistPath } from './lib/charfilter.js';

let pass = 0;
let fail = 0;
const ok = (t) => { pass++; console.log('  PASS  ' + t); };
const no = (t, why) => { fail++; console.log('  FAIL  ' + t + '  → ' + why); };

const file = blocklistPath();
const hadFile = fs.existsSync(file);
const backup = hadFile ? fs.readFileSync(file, 'utf8') : null;

const post = async (port, token, body) => {
  const r = await fetch(`http://127.0.0.1:${port}/api/wordfilter`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ token }, body)),
  });
  return { status: r.status, json: await r.json() };
};

try {
  const srv = await startSettingsServer({ onFriendPatch: () => {}, port: 0 });
  console.log('接口地址：127.0.0.1:' + srv.port + '/api/wordfilter\n');

  // 1) 先清空，拿到基线
  let r = await post(srv.port, srv.token, { action: 'clear' });
  r.json.ok ? ok('清空成功（基线归零）') : no('清空', JSON.stringify(r.json));
  r.json.literals === 0 ? ok('清空后字面条目 = 0') : no('清空后条数', r.json.literals);

  // 2) 追加一条假词
  const fake = 'ZZ测试假词QQ';
  r = await post(srv.port, srv.token, { action: 'append', text: fake });
  r.json.ok ? ok('追加成功') : no('追加', JSON.stringify(r.json));
  r.json.literals === 1 ? ok('追加后条数 = 1') : no('追加后条数', r.json.literals);

  // 3) 文件里真有它（第二证据源）
  const disk = fs.readFileSync(file, 'utf8');
  disk.includes(fake) ? ok('磁盘文件里真的写进去了') : no('磁盘核对', '文件里没有');

  // 4) 过滤器读得到（第三证据源：拦截生效）
  const { loadBlocklist } = await import('./lib/charfilter.js');
  const rules = loadBlocklist(true);
  rules.literals.includes(fake) ? ok('loadBlocklist 读到了这一条') : no('loadBlocklist', '没读到');

  // 5) 令牌不对要拒
  r = await post(srv.port, 'wrong-token', { action: 'append', text: 'x' });
  r.status === 403 ? ok('令牌不对 → 403') : no('令牌校验', '状态 ' + r.status);

  // 6) 空内容要拒
  r = await post(srv.port, srv.token, { action: 'append', text: '   ' });
  r.json.ok === false ? ok('空内容 → 明确拒绝') : no('空内容', '居然成功了');

  // 7) 超长要拒
  r = await post(srv.port, srv.token, { action: 'append', text: 'x'.repeat(201) });
  r.json.ok === false ? ok('单条超 200 字 → 明确拒绝') : no('超长', '居然成功了');

  // 8) 返回里不能带词
  r = await post(srv.port, srv.token, { action: 'append', text: fake });
  const raw = JSON.stringify(r.json);
  raw.includes(fake) ? no('返回体不含词', '返回里出现了词') : ok('返回体只报条数，不含词');

  srv.close();
} finally {
  // 原样写回
  if (hadFile) fs.writeFileSync(file, backup, 'utf8');
  else if (fs.existsSync(file)) fs.unlinkSync(file);
  console.log('\n屏蔽表已还原');
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
