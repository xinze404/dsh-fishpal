// L2 假环境验证：client.js 的 factory + apply 不许抛。
//
// 这一级只证明「不炸」，证明不了「好看」（工程手册 17.1）。
// 但它抓的正是 2026-11-27 那次翻车的那一类错：
//   - factory 返回形状不对（写成 exports.apply）→ import failed
//   - apply 里没包 try-catch → 宿主缺 slots 时抛出去 → 插件不激活
//
// 跑法：node _selftest-client.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, 'lib', 'client.js'), 'utf8')

let pass = 0
let fail = 0
function ok(label, cond, detail) {
  if (cond) {
    pass++
    console.log('  ok   ' + label)
  } else {
    fail++
    console.log('  FAIL ' + label + (detail ? ' — ' + detail : ''))
  }
}

// ── 假的 React：只要 createElement 能返回一个对象就够 ─────────────────
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
}

// ── 假的 ModuleLoader：抓住被 load 进来的模块 ─────────────────────────
function loadModule() {
  let captured = null
  const fakeWindow = {
    __ModuleLoader__: {
      load(mod) {
        captured = mod
      },
    },
  }
  // client.js 是自注册脚本，要给它 window 和 console
  const fn = new Function('window', 'console', 'setTimeout', 'clearTimeout', 'fetch', 'AbortController', src)
  fn(fakeWindow, console, setTimeout, clearTimeout, () => Promise.reject(new Error('no net')), undefined)
  if (!captured) throw new Error('client.js 没有调用 __ModuleLoader__.load')
  return captured
}

console.log('== client.js 形状 ==')
let mod
try {
  mod = loadModule()
  ok('调用了 __ModuleLoader__.load', true)
} catch (e) {
  ok('调用了 __ModuleLoader__.load', false, e.message)
  process.exit(1)
}

ok('id 是包名 dsh-fishpal', mod.id === 'dsh-fishpal', String(mod.id))
ok('有 factory 函数', typeof mod.factory === 'function')

// ── factory 必须 **返回** { inject, apply }（不是 exports.apply）─────
let app
try {
  app = mod.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error('unexpected require: ' + name)
  })
  ok('factory 返回了对象', !!app && typeof app === 'object')
} catch (e) {
  ok('factory 返回了对象', false, e.message)
  process.exit(1)
}

ok('导出带 apply/inject（dsh-sentinel 同款）', typeof app.apply === 'function' && Array.isArray(app.inject))
ok('inject 包含 slots（client service 名）', app.inject.includes('slots'), JSON.stringify(app.inject))
// sentinel 的结构：module/exports 在 factory 内自己声明，最后 exports.apply + return module.exports
ok('factory 内自己声明了 module/exports', /var\s+module\s*=\s*\{\s*exports:\s*\{\s*\}\s*\}/.test(src))
ok('结尾是 return module.exports', /return\s+module\.exports/.test(src))

function fakeReactRequire(name) {
  if (name === 'react') return fakeReact
  throw new Error('unexpected require: ' + name)
}

// ── apply 在各种坏环境下都不许抛 ──────────────────────────────────────
console.log('\n== apply 不许抛（规格 1083 行）==')

const cases = [
  ['ctx 是空对象', {}],
  ['ctx.get 抛错', { get() { throw new Error('boom') } }],
  ['ctx.get 返回 undefined（没有 slots）', { get: () => undefined }],
  ['ctx.get 返回 null', { get: () => null }],
  ['slots 没有 inject 方法', { get: () => ({ register() {} }) }],
  ['slots.inject 抛错', { get: () => ({ inject() { throw new Error('nope') }, register() {} }) }],
  ['slots.register 抛错', { get: () => ({ inject: (_, f) => f(), register() { throw new Error('reg fail') } }) }],
  ['ctx 本身是 null', null],
]

for (const [label, ctx] of cases) {
  let threw = null
  try {
    app.apply(ctx)
  } catch (e) {
    threw = e
  }
  ok(label + ' → 不抛', threw === null, threw && threw.message)
}

// ── 正常环境：两个 slot 都要注册上 ────────────────────────────────────
console.log('\n== 正常环境：两个 slot 都注册 ==')
const registered = []
const goodSlots = {
  inject(name, fn) {
    registered.push(['inject', name])
    fn()
  },
  register(def, comp) {
    registered.push(['register', def.name, def.id || def.key, typeof comp])
    return {}
  },
}
let threw = null
try {
  // 照 dsh-sentinel：inject 声明后直接 ctx.slots，不走 ctx.get
  app.apply({ slots: goodSlots })
} catch (e) {
  threw = e
}
ok('正常环境不抛', threw === null, threw && threw.message)
ok('注册了 sidebar.panellist', registered.some((r) => r[1] === 'sidebar.panellist'), JSON.stringify(registered))
ok('注册了 main', registered.some((r) => r[1] === 'main'), JSON.stringify(registered))
ok('main 用的是 key 不是 id', registered.some((r) => r[1] === 'main' && r[2] === 'fishpal'), JSON.stringify(registered))
ok('两个组件都是函数', registered.filter((r) => r[0] === 'register').every((r) => r[3] === 'function'))

console.log('')
console.log(`结果：${pass} 通过，${fail} 失败`)
if (fail) process.exit(1)
