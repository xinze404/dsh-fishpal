import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import vm from 'node:vm';

const tmp = path.join(os.tmpdir(), 'fpv-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.FISHPAL_HOME = tmp.replace(/\\/g, '/');

const { renderUi } = await import('./lib/ui.js');

const fr = {
  fp: 'fp_t1', name: '阿鲸', trustLevel: 'trusted', online: true, unread: 0,
  pinned: false, muted: false, hidden: false, blocked: false, alias: '', sas: '7ddb8a5dd5cb',
  lastAt: new Date().toISOString(),
  messages: [
    { direction: 'in', type: 'chat', text: '你好啊，今天怎么样', at: new Date().toISOString() },
    { direction: 'out', type: 'chat', text: '还行，在忙', at: new Date().toISOString() },
  ],
  privacyList: ['住址', '公司代号', '私事', '第四条', '第五条', '第六条'],
};

const html = renderUi({
  me: '测试鱼', connected: true, friends: [fr], quarantine: [], budget: null, loop: null,
  outboxCount: 0, selected: 'fp_t1', globalLevel: 'chat-only',
  dnd: { enabled: false, from: '23:00', to: '07:00' }, dndNow: false, locked: false,
  stats: { pending: 0, expired: 0, outbox: 0 }, settings: { port: 17321, token: 't' },
});

const checks = [];
const add = (name, ok) => checks.push([name, ok]);

add('renderUi 返回 HTML', typeof html === 'string' && html.startsWith('<!doctype html>'));

const re = /<script>([\s\S]*?)<\/script>/g;
let m;
let sIdx = 0;
let allScriptsOk = true;
while ((m = re.exec(html))) {
  sIdx++;
  try {
    new vm.Script(m[1], { filename: 'out-script-' + sIdx + '.js' });
  } catch (e) {
    allScriptsOk = false;
    const lines = m[1].split('\n');
    const mm = (e.stack || '').match(/out-script-\d+\.js:(\d+)/);
    const ln = mm ? Number(mm[1]) : 0;
    console.log('    x 输出里的 script #' + sIdx + ' 语法错: ' + e.message);
    if (ln) {
      for (let k = Math.max(0, ln - 2); k < Math.min(lines.length, ln + 2); k++) {
        console.log('        ' + (k + 1) + ': ' + lines[k]);
      }
    }
  }
}
add('输出里 ' + sIdx + ' 个 script 全部能解析', allScriptsOk && sIdx > 0);

add('filterMsgs 存在', html.includes('function filterMsgs'));
add('delPrivacy 存在', html.includes('function delPrivacy'));
add('toggleDnd 存在', html.includes('function toggleDnd'));
add('toggleLock 存在', html.includes('function toggleLock'));
add('检索框', html.includes('id="msearch"'));
add('折叠清单', html.includes('class="plist"'));
add('六条都在', html.includes('第六条') && html.includes('onclick="delPrivacy(this,5)"'));
add('data-text 可搜', html.includes('data-text='));
add('限高滚动', html.includes('max-height:260px'));

let ok = 0;
for (const [name, hit] of checks) {
  if (hit) ok++;
  console.log('  ' + (hit ? '✓' : '✗') + ' ' + name);
}
console.log('  ' + ok + '/' + checks.length + ' · HTML ' + html.length + ' 字符');

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
process.exit(ok === checks.length ? 0 : 1);
