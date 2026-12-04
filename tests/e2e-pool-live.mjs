// 单连接先订阅后发布：证明公共池真的能收到
import mqtt from 'mqtt';
// ★ 2026-12-04 修：原来是 './lib/bottle.js' —— tests/ 下没有 lib，少写一个点，
//   这个测试从写下来那天起就一直 ERR_MODULE_NOT_FOUND（而且它没进 SUITES，所以没人发现）。
import * as bottle from '../lib/bottle.js';

const DIR = 'D:/fishpal-data';
const POOL = 'fishpal/bottle/pool';

const client = mqtt.connect('wss://broker.emqx.io:8084/mqtt', {
  clientId: 'fp-round-' + Math.random().toString(16).slice(2, 10),
  connectTimeout: 20000,
  reconnectPeriod: 0,
});

const got = [];
client.on('message', (topic, payload) => {
  const raw = payload.toString('utf8');
  try {
    const p = JSON.parse(raw);
    got.push({ bottleId: p.bottle_id, textLen: (p.text || '').length, bytes: raw.length });
    console.log(`  ← 收到 ${raw.length} 字节  bottle=${p.bottle_id}`);
  } catch {
    console.log(`  ← 收到 ${raw.length} 字节（非 JSON）`);
  }
});

await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('连接超时 20s')), 21000);
  client.once('connect', () => { clearTimeout(t); res(); });
  client.once('error', (e) => { clearTimeout(t); rej(e); });
});
console.log('✓ 已连上 broker');

await new Promise((res, rej) => {
  client.subscribe(POOL, { qos: 1 }, (err) => (err ? rej(err) : res()));
});
console.log('✓ 已订阅池子（同一个连接）');

const draft = bottle.createDraft(DIR, { text: '投递探针：一个连接自己订自己发，验证公共池能不能收到。' });
const approved = await bottle.approveDraft(DIR, draft.draft?.id || draft.id);
if (!approved.ok) { console.error('✗ 造瓶子失败:', approved.error); process.exit(1); }
const pid = approved.packet.bottle_id;

console.log('✓ 瓶子造好：' + pid);
await new Promise((r) => setTimeout(r, 800));

await new Promise((res, rej) => {
  client.publish(POOL, JSON.stringify(approved.packet), { qos: 1 }, (err) => (err ? rej(err) : res()));
});
console.log('✓ 已发布，等 10 秒……');
console.log('');

await new Promise((r) => setTimeout(r, 10000));
client.end(true);

console.log('');
console.log('── 结果 ──');
console.log(`收到 ${got.length} 条`);
const hit = got.find((g) => g.bottleId === pid);
console.log(hit
  ? `✓ 通！自己的瓶子 ${pid} 从公共池转了一圈回到自己手里（${hit.bytes} 字节，正文 ${hit.textLen} 字）`
  : `✗ 没收到 ${pid}`);
process.exit(hit ? 0 : 1);
