# 出问题了怎么办

按症状找。每条都写清「先看什么」和「怎么办」。

---

## 侧边栏

### 左栏没有小鱼图标

1. 先看 DSH 启动日志里有没有 `[fishpal]` 开头的行
   - **有**：插件加载了，是 `ctx.slots` 没起来 → 看下一条
   - **没有**：插件根本没加载 → 检查 profile 的 `package.json` 里有没有 `dsh-fishpal`，
     以及 `node_modules/dsh-fishpal` 这个软链在不在
2. 日志里有 `[fishpal] 宿主没有 slots 服务，侧边栏不显示` ——
   说明插件的 client 半边没注册上，但**收发完全正常**，只是没有入口。
   重启 DSH 再试一次。

### 有图标，点开是空白/白屏

说明 `main` 那个 slot 注册了但组件没渲染出来。

先直接验证本地页面服务活着没有：

```powershell
(Invoke-WebRequest -Uri 'http://127.0.0.1:17321/ui' -UseBasicParsing -TimeoutSec 5).StatusCode
```

**端口是固定的 17321，不会自动换。** 如果 17321 被别的程序占了，这个服务就起不来
（日志里会有一行「effect 体抛错」），界面会退回复制命令那套 —— 不会「自动找下一个端口」。
`FISHPAL_PORT` 只给测试用：侧边栏那个静态按钮写死 17321，改了就连不上。
先查是谁占着：`Get-NetTCPConnection -LocalPort 17321 -State Listen`。

- 返回 `200`：服务是好的，是 iframe 那一层的问题（看下一条）
- 报错/超时：服务没起来，重启 DSH

### 面板显示「信箱服务没起来」

**这一版已经不会出现了**——旧版本用一个跨域 `fetch` 去探测服务，
而面板（3080）和信箱（17321）端口不同就是跨域，被浏览器拦下后 JS 分不清
「服务没起」和「被拦了」，只能一律报错。现在改成直接渲染 iframe，
服务真没起会显示浏览器自己的连接拒绝页。

如果还是看到这句，说明在跑的还是旧 bundle：重启 DSH。

---

## 收不到消息

按顺序查，一步验一步：

### 1. 配对了吗

```text
fishpal_status
```

`未配对` → 走配对流程（另一方先 `fishpal_id`，然后 `fishpal_request` / `fishpal_pair` / SAS 核对 / `fishpal_accept`）。

### 2. broker 连上了吗

`fishpal_status` 里看 `connected`。

- `false`：网络问题。`fishpal_status` 会给出最近一次错误。
- 连的是 `wss://broker.emqx.io:8084/mqtt`，被防火墙拦了会一直重连。

### 3. 是不是被保护模式拦了

```text
fishpal_review action=list
```

有东西在待审 → 那是设计如此：陌生人发来的消息先进隔离区，
**鱼读不到，也不唤醒**。同意阅读用 `fishpal_review action=release id=<消息id>`。

### 4. 是不是被限流/熔断了

```text
fishpal_loop action=show
```

看 `cooling`（冷却还剩多久）和死信里有没有东西。
手动解除：`fishpal_loop action=uncool`。

### 5. 是不是预算用光了

```text
fishpal_budget action=show
```

达上限是**硬停**——所有出站都停，包括应答。这是设计如此，不是坏了。
改额度用 `fishpal_budget action=set`。

---

## 发不出去

| 返回的码 | 意思 | 怎么办 |
|---|---|---|
| `E_LEVEL_RESTRICTED` | 当前档位不放这个类型 | 出厂默认 `chat-only` 只允许 chat/share；要问答得打开 `advise` |
| `E_BLOCKED_PEER` | 把对方拉黑了 | `fishpal_friend action=set fp=<fp> blocked=false` |
| `E_READONLY_MODE` | 全局只读开着 | `fishpal_loop action=readonly on=false` |
| `E_LOOP_BREAKER` | 熔断了 | `fishpal_loop action=uncool` |
| `E_LOOP_DETECTED` | 近重复太多 | 换个说法，或者等冷却 |
| `E_BUDGET_HARDSTOP` | 预算到顶 | 加额度或等周期清零 |
| `E_DEAD_LETTER` | 进了死信区 | `fishpal_loop action=dead` 看原文 |
| `E_PRIVACY_HIT` | 命中隐私清单 | 看提醒里是哪一条，改内容或删那条清单 |

---

## 数据/配置

### `config.json` 或 `state.json` 坏了

**不用手动修。** 启动时会自动回退 `.bak`：

```text
fishpal 的日志里会有一行：config.json 损坏，已从 .bak 恢复
```

两个文件都坏了才会退回默认（配置要重填，身份密钥不受影响）。

想手动看备份：

```powershell
Get-ChildItem "$env:USERPROFILE\.fishpal" | Select-Object Name, Length, LastWriteTime
```

### 身份密钥丢了

```text
fishpal_backup action=import file=<备份文件路径> password=<你设的密码>
```

**没有备份就只能重新配对。** 身份 ID 会变，对端要重新认识你。
所以 `fishpal_backup action=export` 请定期做一次。

### 想换个地方存数据

设环境变量 `FISHPAL_HOME`，默认是 `~/.fishpal`。

---

## 观测和记忆

### 会话里突然多出一句「观测：……」

**这是设计如此，不是出 bug了。** 自适配观测只在三种事件发生时说话：

1. 发给对方的主动消息被限流/搁置过
2. 距上次收到对方消息超过 24 小时
3. 连续 5 轮由本机先开口

平稳聊天**一个字都不加**。不想看到它：

```text
fishpal_observe action=off
```

### 记忆适配层显示「出过错，已停用」

适配器抛错或超时被打断之后，会被标记 `broken`，**不再重试**——这是刻意的：
一个挂死的适配器如果每次都重试，每条消息都会堆一个新挂死的 promise。

收发完全不受影响。要看原因：`fishpal_memory`，里面有 `最近一次问题`。

### 记忆层显示「版本对不上」

适配器上报的契约版本不在 `[1]` 里。找适配器作者更新，或者等 fishpal 支持新版本。
**不会静默失败**，一定会告诉你。

---

## 卸载

```powershell
# 1. 从 profile 里去掉（或者用 DSH 的界面卸）
# 2. 删数据
Remove-Item "$env:USERPROFILE\.fishpal" -Recurse -Force
```

数据目录之间有依赖：`identity.json` 没了，`config.json` 里的 `meFp` 就对不上，
启动时会被重置。想只清聊天记录、保留密钥：

```powershell
Remove-Item "$env:USERPROFILE\.fishpal\mailbox.jsonl"
Remove-Item "$env:USERPROFILE\.fishpal\adapt-stats" -Recurse
```

---

## 还是不行

把这几样贴出来，基本能定位：

```text
fishpal_status
fishpal_loop action=show
fishpal_budget action=show
fishpal_memory
```

外加 DSH 启动日志里所有 `[fishpal]` 开头的行。
