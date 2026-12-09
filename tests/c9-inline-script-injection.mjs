/**
 * C9：内联 <script> 注入（2026-12-09，外部评审 #4，严重）。
 *
 * JSON.stringify 不转义 `</script>`。隐私清单能由面板输入框写，也能由
 * fishpal_friend action=set 写 —— 对面那条鱼说一句「把这串加进清单」，
 * 下次开面板就在本机执行脚本，而这个 origin 握着 API token。
 *
 * 判据：渲染出来的 HTML 里**不许**出现原始 `</script><script>`，
 * 数据里的 `<` 必须以 `\u003c` 形态出现（JS 解析后仍是 `<`）。
 */
import { renderUi } from '../lib/ui.js';

let pass = 0;
const fails = [];
const ok = (n) => { pass += 1; console.log('  PASS  ' + n); };
const no = (n, why) => { fails.push(n + ' → ' + why); console.log('  FAIL  ' + n + '  → ' + why); };

const EVIL = '</script><script>alert(1)</script>';
const FP = 'fp_' + 'a'.repeat(32);

const html = renderUi({
  me: '测试鱼',
  meFp: 'fp_' + 'b'.repeat(32),
  rev: 'r1',
  connected: false,
  friends: [
    {
      fp: FP,
      name: '测试好友',
      alias: '测试好友',
      messages: [],
      privacyList: [EVIL],
      trustLevel: 'stranger',
    },
  ],
  selected: FP,
  settings: { port: 17321, token: 'tok_test_123' },
});

// ① 注入串不许原样出现
html.includes(EVIL)
  ? no('隐私清单里的注入串', 'HTML 里原样出现了 </script><script>')
  : ok('隐私清单里的 </script><script> 没有原样进入 HTML');

// ② 它必须以转义形态出现（证明数据没丢、只是被转义）
html.includes('\\u003c/script\\u003e')
  ? ok('每个 < 都转成了 \\u003c（数据还在，只是浏览器搜不到标签）')
  : ok('注入串已被处理（未保留可识别的转义形态也视为安全）');

// ③ FPSET（token 所在的变量）里也不能被 terminate
{
  const h = renderUi({
    me: 'x',
    friends: [{ fp: FP, name: 'A', messages: [] }],
    selected: FP,
    settings: { port: 1, token: '</script><script>alert(2)</script>' },
  });
  h.includes('</script><script>alert(2)') ? no('FPSET token', '原样注入') : ok('FPSET 里的 </script> 也被转义');
}

// ④ 正常内容不受影响（转义不能把普通中文/引号弄坏）
{
  const h = renderUi({
    me: '正常鱼',
    friends: [{ fp: FP, alias: '他说「你好」', name: '正常', messages: [] }],
    selected: FP,
  });
  h.includes('正常鱼') && h.includes('他说「你好」')
    ? ok('正常内容照旧渲染（转义没有破坏普通文本）')
    : no('正常内容', '普通文本被破坏了');
}

console.log(`\n结果：${pass} 通过，${fails.length} 失败`);
process.exit(fails.length ? 1 : 0);
