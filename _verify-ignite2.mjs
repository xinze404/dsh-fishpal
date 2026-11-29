/**
 * 真点火：mock 掉 ctx 跑起 apply，调 fishpal_ui，看两个好友的消息分不分得开。
 * 这是唯一能验到「buildMailboxHtml 里的真分组逻辑」的办法 —— 静态检查验不到。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fp-ignite2-"));
process.env.FISHPAL_HOME = tmp;

let pass = 0, fail = 0;
const ok = (n, c, d = "") => {
  if (c) { pass++; console.log(`  PASS  ${n}`); }
  else { fail++; console.log(`  FAIL  ${n}${d ? "  " + d : ""}`); }
};

const A = "fp_aaaa00000000000000000000000000aa";
const B = "fp_bbbb00000000000000000000000000bb";

// ── 铺数据：两个好友，各说各的 ────────────────────────────────
const cfgMod = await import(pathToFileURL(path.join(process.cwd(), "lib", "config.js")).href);
const state = await import(pathToFileURL(path.join(process.cwd(), "lib", "state.js")).href);

// config：主好友 = A，另有一个 B
const c0 = cfgMod.createConfig({ me: "tester", meFp: "fp_me00000000000000000000000000me" });
cfgMod.upsertPeer(c0, { peerFp: A, name: "甲鱼", signingPub: "x", exchangePub: "y" });
cfgMod.upsertPeer(c0, { peerFp: B, name: "乙鱼", signingPub: "x", exchangePub: "y" });
cfgMod.saveConfig(c0);

// friends.json
const guardMod = await import(pathToFileURL(path.join(process.cwd(), "lib", "guard.js")).href);
guardMod.saveFriends({
  peers: {
    [A]: { alias: "甲鱼", trustLevel: "trusted", pinned: true },
    [B]: { alias: "乙鱼", trustLevel: "trusted", pinned: false },
  },
});

// mailbox：A 两条、B 两条
const mk = (id, text) => ({ id, type: "chat", from: "fp_me", text, seq: 1 });
state.appendMessage({ direction: "out", message: mk("a1", "给甲鱼的第一句"), peerFp: A });
state.appendMessage({ direction: "in", message: mk("a2", "甲鱼回的话"), peerFp: A });
state.appendMessage({ direction: "out", message: mk("b1", "给乙鱼的第一句"), peerFp: B });
state.appendMessage({ direction: "in", message: mk("b2", "乙鱼回的话"), peerFp: B });

// ── mock ctx，跑 apply ───────────────────────────────────────
const tools = new Map();
const cleanups = [];
const ctx = {
  version: "0.2.1",
  agents: { list: () => [] },
  on: () => {},
  effect: (fn, label) => {
    const r = fn();
    if (typeof r === "function") cleanups.push(r);
    return () => {};
  },
  tools: { register: (t) => { tools.set(t.name, t); return () => {}; } },
};

const mod = await import(pathToFileURL(path.join(process.cwd(), "lib", "index.js")).href);
console.log("=== 插件导出 ===");
ok("有 name", mod.name === "fishpal", String(mod.name));
ok("有 inject", Array.isArray(mod.inject), JSON.stringify(mod.inject));
ok("有 apply", typeof mod.apply === "function");

console.log("");
console.log("=== 跑 apply（mock ctx）===");
try {
  await mod.apply(ctx, { enabled: true });
  ok("apply 没抛错", true);
} catch (e) {
  ok("apply 没抛错", false, e.message);
}
ok(`注册了工具（${tools.size} 个）`, tools.size >= 20, String(tools.size));
ok("有 fishpal_ui", tools.has("fishpal_ui"));

console.log("");
console.log("=== 调 fishpal_ui 生成页面 ===");
const uiTool = tools.get("fishpal_ui");
let uiOut = "";
try {
  const r = await uiTool.execute({ limit: 50 });
  uiOut = typeof r === "string" ? r : (r?.text ?? JSON.stringify(r));
  ok("fishpal_ui 返回了内容", uiOut.length > 0, `${uiOut.length} 字符`);
} catch (e) {
  ok("fishpal_ui 没抛错", false, e.message);
}

// 它写的 ui.html
const uiPath = path.join(tmp, "ui.html");
const exists = fs.existsSync(uiPath);
ok("ui.html 落地了", exists, uiPath);
const html = exists ? fs.readFileSync(uiPath, "utf8") : "";

console.log("");
console.log("=== 分组逻辑（纯函数，和产品同一份）===");
// ★ 不再靠切 HTML 猜：UI 只渲染「选中」那个好友的正文，
//   别人只有最后一条预览。按文字切段必然串台，那验的是排版不是分组。
const { groupMessagesByPeer } = await import(
  pathToFileURL(path.join(process.cwd(), "lib", "mailbox-group.js")).href
);
const rows = state.readRecent(500);
const pick = groupMessagesByPeer(rows, { limit: 50, mainFp: "" });
const a = pick(A), b = pick(B);
ok("甲鱼 2 条", a.length === 2, String(a.length));
ok("乙鱼 2 条", b.length === 2, String(b.length));
ok("甲鱼只有自己的", a.map(m => m.text).join("|") === "给甲鱼的第一句|甲鱼回的话", a.map(m => m.text).join("|"));
ok("乙鱼只有自己的", b.map(m => m.text).join("|") === "给乙鱼的第一句|乙鱼回的话", b.map(m => m.text).join("|"));
ok("不存在的 fp 拿空", pick("fp_nope").length === 0);

console.log("");
console.log("=== 页面里有什么（只验「选中那个的正文 + 别人的预览」）===");
ok("页面里有甲鱼的正文", html.includes("给甲鱼的第一句"), "选中=第一个好友");
ok("页面里有乙鱼的预览", html.includes("乙鱼回的话"), "非选中只显示最后一条");

for (const fn of cleanups) { try { fn(); } catch {} }
console.log("");
console.log(`结果：${pass} 通过，${fail} 失败`);
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
process.exit(fail ? 1 : 0);

