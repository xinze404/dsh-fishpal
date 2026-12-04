# 怎么「报出所有 bug」——fishpal 的测试策略

> 2026-12-03 夜，岸问：「怎样才能报到所有的 bug？」
> 这份不是鸡汤，是**能跑的动作**。每条都说清「抓什么类型的 bug」「怎么验收」。

---

## 一、先说清楚：为什么 850 条测试还会漏

今晚一共抓出 4 个 bug。**没有一个是测试该抓而没抓的 —— 是这些 bug 本身就不在「测试」的射程里。**

| bug | 类型 | 现有测试为什么抓不到 |
|---|---|---|
| `inject()` 两处 `return false` 在 try 外 | 控制流 | 路径能跑通，返回 false 是「正常返回值」，不是异常 |
| 空 `try {}` 块 | 代码根本不存在 | 覆盖率统计的是「执行过的行」，**空 try 体没有行可统计** |
| 消息不落盘 | 副作用缺失 | 测试断言的是「返回值对不对」，没断言「文件写没写」 |
| `inject` 同名 | 静态冲突 | 作用域不同，跑起来没问题 |

**四条全中同一个形状：代码「看起来对」，但没做它该做的事。**

这就是为什么**覆盖率骗人**。Thoughtworks 的技术雷达说得比我准：

> Mutation testing remains the most honest signal for evaluating the real fault-detection capability of a test suite. Unlike traditional code coverage, which only tracks line execution, this technique introduces deliberate bugs, or mutations, into source code to verify that tests fail when behavior breaks.
> —— [Thoughtworks Technology Radar](https://www.thoughtworks.com/en-th/radar/techniques/mutation-testing)

翻译：**覆盖率只证明「这行跑过」，不证明「跑错会红」。**

---

## 二、三层方法（从便宜到贵）

### 第一层：覆盖率 —— 只看下限，别当成绩

**作用**：找出「从来没跑过的代码」。
**不能**：证明测试有用。

fishpal 现在的问题：`node tests/run.mjs` 打完就完了，**没有覆盖率数字**。

**动作**：
```bash
# Node 20+ 自带
node --experimental-test-coverage tests/run.mjs
# 或者用 c8
npx c8 node tests/run.mjs
```

**验收**：出一份 `lib/*.js` 的行覆盖 / 分支覆盖。**先看哪些是 0，不看总分。**

★ **只有当它指向「某个文件一行没跑过」时才有用。** 盯着 85% 这个数字没有意义。

---

### 第二层：变异测试 —— 这才是真正的答案

**作用**：往源码里**故意注入 bug**，看测试会不会红。
- 红了 = 这个变异被你抓到了（mutant killed）
- 没红 = **你的测试漏了**（surviving mutation）

**这是唯一能回答「我的测试到底管不管用」的方法。**

Thoughtworks 的原话：
> If a mutation goes undetected, it reveals a gap in validation rather than just a lack of coverage.
> 如果变异没被发现，它揭示的是**验证的缺口**，而不只是覆盖的缺口。

**工具**：JS 用 [Stryker](https://stryker-mutator.io/)。

**它怎么抓今晚那 4 个 bug**：

| 变异 | 测试会不会红 |
|---|---|
| 把 `queuePendingInject(m, suspicious)` 这行**删掉** | 如果不会红，说明「攒着等补投」从来没被验证过 |
| 把 `return true` 改成 `return false` | 如果不会红，说明投递成功与否没被断言 |
| 把 `if (!agent)` 改成 `if (agent)` | 如果不会红，说明空会话分支没测 |

**动作**：
```bash
npm i -D @stryker-mutator/core @stryker-mutator/javascript
npx stryker run
```

配置只需要指 `lib/` 和测试命令。

**验收**：出一份 mutation score。**先只跑 `protocol.js` / `router.js` / `peer.js` 三个文件**（纯逻辑、无 IO，跑得快），别一上来全库。

★ 预期：这三个文件能跑出 70%+ 就算不错。**低于 50% 的文件，说明它的测试基本是摆设。**

---

### 第三层：属性测试 —— 抓「我没想到的输入」

**作用**：不用手写用例，让框架**自动生成**输入，找反例。

fast-check 的杀手锏是**收缩（shrinking）**：找到失败输入后，自动缩到最小可复现的那个。

> When a failure is found, it automatically 'shrinks' the input to find the smallest possible case that still reproduces the bug.
> —— [fast-check 文档](https://docsearch.algolia.com/mcp/docs/repo/dubzzz/fast-check)

**几类fishpal 最该做的属性**：

| 属性 | 说法 | 抓什么 |
|---|---|---|
| **封包/解包往返** | 任何合法消息，`unpackEnvelope(packEnvelope(m))` 必须等于 `m` | 编码边界 |
| **签名对称** | 任何消息，`verifySign(sign(m))` 必须 true；改一个字节必须 false | 签名逻辑 |
| **AAD 一致性** | 换 channel / 换 from / 换 seq 任一，解密必须失败 | 跨通道搬运 |
| **分片重组** | 任意长度文本，切片后重组必须等于原文 | 分片边界（2 的幂附近最容易出事） |
| **分类不崩** | 任何字符串（含空、超长、emoji、控制字符），`classifyInbound` 不抛异常 | 输入健壮性 |
| **路由不崩** | 任何 `thread_id`（含 null / 超长 / 奇怪字符），`routeInbound` 不抛异常 | 路由健壮性 |

**动作**：
```bash
npm i -D fast-check
```

写一个 `tests/property/` 目录，每条属性 10-20 行，`numRuns: 1000`。

**验收**：1000 次随机输入全过。**跑出反例就贴进普通测试**（固化成回归用例）。

★ 这一层的价值：**它找的是「你压根没想到要测的输入」** —— 人工写用例永远比不过随机生成 1000 个。

---

## 三、还有两件「不靠测试」的抓 bug 办法

### 方法 A：扫「说了但没做」的代码模式

今晚 4 个 bug 里有 3 个是这类。**可以机器扫**：

```bash
# ① 空 try 块（今晚 BUG-2 就是它）
grep -rn "try {" lib/ -A2 | grep -B1 "^--$" 

# ② try 块里只有注释
# ③ catch 里是空块（静默吞异常）
# ④ 声明了但没被调用的函数
```

**建议写一个 `scripts/lint-dead.mjs`**：
- 空 `try {}` / 只有注释的 `try {}`
- 空 `catch {}`（或只有注释）—— 这是静默失败的高发区
- 导出了但全库没人 import 的函数
- 定义了但没被调用的顶层函数

**验收**：跑一次出一份清单，**逐条判断「是有意留的还是忘了」** —— 今晚那个空 try 就是「忘了」。

### 方法 B：日志对账（今晚就是这么抓到 BUG-1 的）

**做法**：拿「日志里说了什么」对「代码里应该打什么」。

今晚的过程：
1. 日志里有 5 条 `收到 xxx，投递失败`
2. 代码里 `❌ 投递失败` 会打详情
3. **日志里 `❌ 投递失败` 是 0 条** ← 矛盾
4. 顺着矛盾找到：两处 `return false` 在 try 外面

**这个方法的判据一句话：日志说的和代码说的不一致，中间就藏着 bug。**

**可以固化成检查**：写一个脚本，扫 `log(\`...\`)` 里的模板，对照最近日志看哪些**从来没出现过** —— 那些要么是死代码，要么是「走不到的分支」。

---

## 四、优先级（按性价比排）

| 顺序 | 做什么 | 抓什么 | 成本 |
|---|---|---|---|
| **1** | `lint-dead.mjs` 扫空 try / 空 catch / 死函数 | 今晚 3/4 的 bug 类型 | 半天 |
| **2** | Stryker 跑 `protocol.js` / `router.js` / `peer.js` | 测试有没有用 | 半天 |
| **3** | fast-check 六条属性 | 没想到的输入 | 一天 |
| **4** | 覆盖率（c8）盯 0 覆盖文件 | 没跑过的代码 | 两小时 |
| **5** | 日志对账脚本 | 走不到的日志 / 死分支 | 半天 |

**先做 1** —— 它最便宜，而且今晚已经证明它能抓到真 bug。

---

## 五、一句实话

**「报到所有 bug」做不到。** 这是停机问题的一个变种。

能做到的是：**把「同一类 bug 再来一次」的概率压到很低**。

今晚那 4 个 bug 是同一类 ——「看起来做了，其实没做」。所以第一优先级不是「加测试」，是**造一个专门抓这一类的工具**（方法 A）。

工具造出来之后，这一类 bug 每来一次就被抓一次。**这比再写 500 条测试有用。**
