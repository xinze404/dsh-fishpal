import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const OUT = path.join(ROOT, 'fishpal-plugin.zip');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function walk(rel, acc) {
  const abs = rel ? path.join(ROOT, rel) : ROOT;
  for (const name of fs.readdirSync(abs)) {
    const r = rel ? rel + '/' + name : name;
    const st = fs.statSync(path.join(ROOT, r));
    if (st.isDirectory()) walk(r, acc);
    else if (st.isFile()) acc.push(r);
  }
  return acc;
}
function expand(p) {
  const abs = path.join(ROOT, p);
  if (!p.includes('*')) {
    if (!fs.existsSync(abs)) return [];
    return fs.statSync(abs).isDirectory() ? walk(p, []) : [p];
  }
  const dir = path.dirname(p);
  const base = path.basename(p);
  const re = new RegExp('^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  const d = dir === '.' ? ROOT : path.join(ROOT, dir);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d)
    .map((n) => (dir === '.' ? n : dir + '/' + n))
    .filter((r) => re.test(path.basename(r)) && fs.statSync(path.join(ROOT, r)).isFile());
}

const BAN = [/^node_modules\//, /^\.npm-cache\//, /^package-lock\.json$/, /^fishpal-plugin\.zip$/, /^\.fishpal\//, /^_pack/];
const wanted = new Set(['package.json', 'README.md', 'LICENSE']);
for (const p of pkg.files || []) for (const f of expand(p)) wanted.add(f);
const files = [...wanted]
  .filter((f) => fs.existsSync(path.join(ROOT, f)))
  .filter((f) => !BAN.some((r) => r.test(f)))
  .sort();

const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'fishpal-pack-'));
try {
  for (const f of files) {
    const dst = path.join(staging, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(ROOT, f), dst);
  }
  if (fs.existsSync(OUT)) fs.unlinkSync(OUT);
  const ps = `Compress-Archive -Path '${staging.replace(/'/g, "''")}\\*' -DestinationPath '${OUT.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`;
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });
  if (!fs.existsSync(OUT)) { console.error('✗ 没生成'); process.exit(1); }
  console.log('fishpal-plugin.zip ' + fs.statSync(OUT).size + ' 字节，' + files.length + ' 个文件');
} finally {
  try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
}
