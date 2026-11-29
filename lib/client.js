/**
 * dsh-fishpal —— 浏览器半边：左侧栏「鱼伴」面板
 *
 * ★ 结构照 `dsh-sentinel`（0.15.0，本机在用、带侧栏）的 lib/client.js 抄的。
 *   它是 tsdown 构建产物，是这个 DSH 版本上**验证过能跑**的第三方 client 插件。
 *   三处以前搞错的地方：
 *     ① `module` / `exports` 不是 loader 注入的，要在 factory 里自己声明
 *     ② 导出是 `exports.apply = apply; exports.inject = inject; return module.exports`
 *     ③ inject 数组放的是 **client service 名**（"slots"），不是包名；
 *        包名写在 package.json 的 dsh.client.inject 里 —— 两回事
 *
 * ★ slot 名：`sidebar.panellist`（左栏图标）+ `main`（点开的整页，用 key 不是 id）。
 *   这是 sentinel 第 1163/1170 行原样。
 *
 * ★ apply 里每一步都包 try-catch：规格 1083 行要求 slots 缺失时不崩、只警告。
 */
window.__ModuleLoader__.load({
  id: 'dsh-fishpal',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const react = require('react');
    const h = react.createElement;

    // host 半边的固定回环端口。浏览器拿不到 host 内存，只能写死。
    const UI_URL = 'http://127.0.0.1:17321/ui';
    const PANEL_ID = 'fishpal';
    const LABEL = '鱼伴';

    // ── 图标：一条简笔小鱼（24×24，跟随 currentColor）──────────────────
    function FishIcon() {
      return h(
        'svg',
        {
          width: 18,
          height: 18,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M3 12c2.5-3.3 5.4-4.9 9-4.9s6.5 1.6 9 4.9c-2.5 3.3-5.4 4.9-9 4.9S5.5 15.3 3 12Z' }),
        h('circle', { cx: 17.6, cy: 11.3, r: 0.95, fill: 'currentColor', stroke: 'none' }),
        h('path', { d: 'M3 12 1.1 9.4v5.2L3 12Z', fill: 'currentColor', stroke: 'none' }),
      );
    }

    // ── 面板：iframe 嵌本地信箱页面 ───────────────────────────────────
    // ★ 2026-11-27 线上教训：**这里不要做跨域探测**。
    //   面板跑在 127.0.0.1:3080，目标是 127.0.0.1:17321 —— 端口不同就是跨域。
    //   跨域 fetch 受 CORS / 混合内容 / 扩展拦截影响，失败时 JS **分不清**是
    //   "服务没起"还是"被浏览器拦了"，只能一律显示"服务没起来" —— 假警报。
    //   （第一版就是这么翻的：服务明明在听、/ui 明明 200，面板却说没起来。）
    //   而 iframe 加载**不走 CORS**（只要目标不设 X-Frame-Options 就能嵌），
    //   服务真没起时 iframe 会显示浏览器自己的连接拒绝页，那是真的。
    //   所以：不做探测，直接渲染 iframe。
    function FishpalPanel() {
      return h('iframe', {
        src: UI_URL,
        title: '鱼伴信箱',
        style: {
          height: '100%',
          width: '100%',
          border: 'none',
          display: 'block',
          background: 'transparent',
        },
      });
    }

    // ── 入口（sentinel 第 1146 行同款）───────────────────────────────
    const inject = ['slots'];

    function apply(ctx) {
      const warn = (msg, e) => {
        try {
          console.warn('[fishpal] ' + msg + '（不影响收发）', e || '');
        } catch (_) {}
      };

      try {
        if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') {
          // 规格 1083 行：slots 缺失 → 不崩、通信可用、信箱不可用、打警告。
          warn('宿主没有 slots 服务，侧边栏不显示');
          return;
        }

        try {
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              { name: 'sidebar.panellist', id: PANEL_ID, order: 55, label: LABEL },
              FishIcon,
            ),
          );
        } catch (e) {
          warn('左侧栏图标注册失败', e);
        }

        try {
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PANEL_ID }, FishpalPanel),
          );
        } catch (e) {
          warn('主面板注册失败', e);
        }
      } catch (e) {
        warn('侧边栏挂载失败', e);
      }
    }

    exports.FishIcon = FishIcon;
    exports.FishpalPanel = FishpalPanel;
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
