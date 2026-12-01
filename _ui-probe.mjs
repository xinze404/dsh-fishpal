// UI 交互体检：把本机设置服务（127.0.0.1:<port>）的每个 /api 都打一遍。
// 只做**只读或可逆**的探针：不删、不真发、不改开关。
// 判据：HTTP 状态 + 返回里的 ok / error。接口活着但报参数错 = 正常；挂 = 真 bug。
import fs from 'node:fs';

const htmlPath = process.argv[2];
const html = fs.readFileSync(htmlPath, 'utf8');

// 页面里写过 var FPSET = {"port":17321,"token":"…"}
const portM = html.match(/FPSET\s*=\s*\{[^}]*"port"\s*:\s*(\d+)/);
const tokenM = html.match(/"token"\s*:\s*"([^"]+)"/);
const port = portM ? Number(portM[1]) : 17321;
const token = tokenM ? tokenM[1] : '';
console.log('port =', port, '| token =', token ? token.slice(0, 6) + '…' : '(没抽到!)');

const base = `http://127.0.0.1:${port}`;

async function hit(path, method = 'GET', body = null) {
  const t0 = Date.now();
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    const r = await fetch(base + path, {
      method,
      signal: ctl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify({ token, ...body }) : undefined,
    });
    clearTimeout(timer);
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* 不是 JSON */ }
    const ms = Date.now() - t0;
    const ok = j ? j.ok !== false : r.ok;
    return { path, method, status: r.status, ok, ms, sample: text.slice(0, 90).replace(/\s+/g, ' ') };
  } catch (e) {
    return { path, method, status: 0, ok: false, ms: Date.now() - t0, sample: 'ERR ' + (e.message || e) };
  }
}

const probes = [
  ['/api/ping', 'GET'],
  ['/api/config', 'GET'],
  ['/api/daily', 'GET'],
  ['/api/budget', 'GET'],
  ['/api/recall', 'GET'],
  ['/api/privacy', 'GET'],
  ['/api/friend', 'POST', { fp: 'fp_probe_nonexistent', patch: {} }],
  ['/api/global', 'POST', { patch: {} }],
  ['/api/review', 'POST', { id: 'probe-nonexistent', action: 'release' }],
  ['/api/bottle', 'POST', { action: 'probe-unknown-action' }],
  ['/api/favorite', 'POST', { action: 'list' }],
  ['/api/pair', 'POST', { peerFp: 'fp_probe' }],
  ['/api/block', 'POST', { fp: 'fp_probe' }],
  ['/api/avatar', 'POST', { }],
];

const results = [];
for (const [p, m, b] of probes) {
  const r = await hit(p, m, b);
  results.push(r);
  console.log(
    (r.ok ? '✓' : '✗') + ' ' + String(r.status).padEnd(4) + m.padEnd(5) + p.padEnd(22) + r.ms + 'ms  ' + r.sample
  );
}

const dead = results.filter((r) => r.status === 0);
const broken = results.filter((r) => r.status >= 500);
console.log('\n结果：' + results.length + ' 个探针 | 连不上 ' + dead.length + ' | 500 ' + broken.length);
if (dead.length) console.log('连不上：', dead.map((r) => r.path).join(', '));
if (broken.length) console.log('500：', broken.map((r) => r.path).join(', '));
