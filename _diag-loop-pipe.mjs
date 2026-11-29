// 复现 run.mjs 的管道分支：用 spawnSync + pipe 跑 loop 套件，
// 看它在「捕获输出」这个条件下到底怎么了。
import { spawnSync } from 'node:child_process';

const env = { ...process.env };
delete env.FISHPAL_DATA_DIR;
delete env.FISHPAL_HOME;

const r = spawnSync(process.execPath, ['_selftest-loop.mjs'], {
  cwd: process.cwd(),
  env,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
  timeout: 300000,
});

console.log('status   =', r.status);
console.log('signal   =', r.signal);
console.log('error    =', r.error ? String(r.error.message || r.error) : 'null');
console.log('stdout 长度 =', (r.stdout || '').length);
console.log('stderr 长度 =', (r.stderr || '').length);
const out = (r.stdout || '') + (r.stderr || '');
const m = out.match(/结果：(\d+) 通过，(\d+) 失败/);
console.log('正则匹配  =', m ? m[0] : '没匹配到');
if (!m) {
  console.log('---- stdout 尾部 ----');
  console.log((r.stdout || '').slice(-500));
  console.log('---- stderr 尾部 ----');
  console.log((r.stderr || '').slice(-1500));
}
