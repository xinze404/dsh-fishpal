import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const profDir = process.argv[2]
const req = createRequire(join(profDir, 'package.json'))

console.log('=== 1. 从 profile 解析 dsh-fishpal/package.json ===')
let pkgPath
try {
  pkgPath = req.resolve('dsh-fishpal/package.json')
  console.log('  OK ->', pkgPath)
} catch (e) {
  console.log('  FAIL:', e.code, e.message)
  process.exit(1)
}

console.log('\n=== 2. 读它的 dsh.client ===')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
const decl = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh.client : undefined
console.log('  dsh.client =', JSON.stringify(decl))

console.log('\n=== 3. 模拟 dsh-client-modules 的判定 ===')
if (decl === undefined || decl.platform !== 'web') {
  console.log('  → 会被静默跳过（decl 缺失，或 platform 不是 web）')
  process.exit(0)
}
console.log('  platform = web ✓，不会跳过')

const exp = pkg.exports && pkg.exports['./client']
console.log('  exports["./client"] =', JSON.stringify(exp))
const rel = typeof exp === 'string' ? exp : exp && exp.default
if (!rel) {
  console.log('  → 会抛错：declares dsh.client but exports no "./client" bundle')
  process.exit(0)
}

const clientPath = join(dirname(pkgPath), rel)
console.log('  clientPath =', clientPath)
try {
  const buf = readFileSync(clientPath)
  console.log('  bundle 可读：' + buf.length + ' 字节')
  console.log('  前 3 字节:', [...buf.slice(0, 3)].join(' '))
} catch (e) {
  console.log('  bundle 读不到:', e.code)
  process.exit(1)
}

console.log('\n=== 4. 结论 ===')
console.log('  三项检查全过 → 它应该能进 manifest。')
console.log('  如果实际没进，是扫描时机/缓存问题，不是声明问题。')
