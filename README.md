# DSH 会话网关

[English](README_EN.md) | 中文

把 DeepSeek Harness（DSH）里**已有的会话**，按授权卡片开放给外部 Agent。

外部 Agent 通过 HTTP 或 MCP 读取授权的会话、派发输入、按 taskId 等结果。你在插件页决定谁能连、能连哪些会话、能做什么，也可以随时撤销。

> 当前版本 0.3.1：支持 queue、steer、委托审批与结果流式推送。

## 作用

DSH 里的会话通常只给人在界面里用。这个插件补的是另一条路：让 Codex、Claude Code、脚本或其他 Agent，与你在 DSH 里已有的会话沟通、协作。

- **接上现有会话。** 不新建会话、不复制上下文。外部 Agent 直接看到你授权的那条会话，读到它已有的对话，往里派发输入。
- **按来源授权。** 一个来源一张授权卡片，一张卡片一把 token。每个来源单独选择能连哪些会话、能读还是能发、同源最多几个任务在途。
- **两种接入方式。** HTTP 适合脚本和自动化；MCP 适合支持 MCP 的 Agent 客户端。两者共用同一套授权和任务。
- **结果可追踪。** 每次派发返回 taskId。任务状态、增量文本和最终结果可以轮询，也可以用 SSE 订阅。
- **插入当前回合。** 父任务运行时可以 steer 一条补充输入，不另起回合；父任务保留最终结果。
- **委托审批。** 工具审批可以交给持有 token 的外部 Agent 决定；超时自动回退到 DSH 人工审批。
- **本地优先。** token 只存哈希；token 文件权限 0600；连接记录只记元数据，不记消息正文。默认只在本机使用。
- **附带 Agent 技能。** 一键把接入说明装到 `~/.agents/skills/dsh-session-gateway`，外部 Agent 打开技能就知道怎么拿 token、怎么调、出错怎么办。

适合的场景：

- 让外部编码 Agent 接着你在 DSH 里做到一半的会话继续推进。
- 给自动化脚本一个受控入口，只碰你明确授权的会话。
- 把 DSH 会话接进别的 Agent 工作流，同时保留任务和结果记录。

不适合的场景：

- 公网多租户：当前没有远程身份体系，token 就是全部授权。
- 创建会话、管理插件、替人点界面：网关只做会话输入和结果读取。
- 绕过 DSH 自己的权限模型：它只会用你给的 token 去访问你授权的会话。

### 当前限制

- 不创建会话，不接管子代理会话。
- 委托审批默认等待 120 秒；超时回退到 DSH 人工审批。外部 Agent 不在线时，工具调用会先等这段时间。
- 待决审批包含工具名和原因，不含完整参数快照；决定前只能按工具、原因和来源判断。
- 依据 DSH 0.2.x / 0.3.x 的内部接口实现，DSH 升级后可能需要适配。

## 安装

### 前置

- DSH 0.2.x 或 0.3.x（desktop / web profile；0.3.0-rc.4 已验证）。
- Node.js 20+（MCP 桥使用 fetch）。

### 在 DSH 会话里安装

在 DSH 会话里发送：

```text
安装 npm 包：
请安装这个会话网关插件：dsh-session-gateway
```

### 通过命令行

```bash
dsh plugin add dsh-session-gateway
```

指定 profile：

```bash
dsh plugin --profile desktop add dsh-session-gateway
```

### 通过插件市场

```bash
dsh plugin add dshmarket
```

然后在 DSH 的插件页打开市场，搜索「DSH 会话网关」并安装。收录后即可找到。

装好后左侧栏会出现「DSH 会话网关」入口；如果没有出现，重启 DSH，或者让模型检查插件状态。

### 验证

```sh
curl -s http://127.0.0.1:<port>/api/session-gateway/admin/status
```

管理面由 DSH 浏览器认证保护；未认证返回 401 是正常的。用页面创建 token 后，再验证 v1：

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/me"
```

### 数据放哪

项目代码和运行数据分开：

| 内容 | 位置 |
|---|---|
| 插件代码 | 你放置代码的目录，例如 `~/src/dsh-session-gateway` |
| 运行状态、任务、日志 | `~/.dsh/session-gateway/` |
| token 配置文件 | `~/.dsh/session-gateway/tokens/` |
| Agent 技能 | `~/.agents/skills/dsh-session-gateway/` |

`~/.dsh/session-gateway/` 可以用 `DSH_SESSION_GATEWAY_DIR` 覆盖。仓库里不含任何用户数据；`.gitignore` 也排除了 `.env`、日志和 `node_modules`。

## 用法

### 1. 安装 Agent 技能

服务模块的「安装技能」会把内置技能写到：

```
~/.agents/skills/dsh-session-gateway/SKILL.md
```

这是通用 Agent 技能目录，其他 Agent 应用也能发现。插件版本变化时，按钮会变成「更新技能」。

### 2. 建授权卡片

打开「设置 → DSH 会话网关」，或点侧边栏的「DSH 会话网关」。

点「新建授权」，填：

- **来源名称**：这个来源叫什么，例如 `Codex 桌面`。
- **描述**：可选，用来区分来源。
- **有效期**：token 多少小时后过期，留空永久。
- **权限范围**：读会话、派发输入、读任务、审批决定。

创建后会显示一次 token 原文。同时生成一个配置文件：

```
~/.dsh/session-gateway/tokens/dsh-gateway-<来源名>-<后缀>.env
```

内容是一行：

```sh
export DSH_GATEWAY_TOKEN=dsg_...
```

卡片上的「复制配置文件名」按钮只复制文件名，悬浮可看全名。真正需要 token 时读这个文件即可，不用在聊天里传。

### 3. 授权会话

在卡片里点「添加会话」。选择器按工作区分 tab，已归档和空白会话不会出现。

选中会话后可以配置：

- **允许中途插话（steer）**：允许外部 Agent 在父任务运行中插入补充输入。
- **审批**：`委托` 表示工具审批交给持有 `approvals:decide` 的来源决定，120 秒无决定回退 DSH 人工；`人工` 表示始终走 DSH 界面。
- **同源在途上限**：同一个来源在这条会话里最多同时有几个未结束任务，默认 3。

### 4. HTTP

先从页面「服务信息」拿到地址，或读 `~/.dsh/session-gateway/endpoint.json`：

```sh
. ~/.dsh/session-gateway/tokens/<文件名>.env
export DSH_GATEWAY_URL="$(node -e 'const e=require(process.env.HOME+"/.dsh/session-gateway/endpoint.json");process.stdout.write(e.origin+e.api)')"
```

读来源和授权会话：

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/me"
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/sessions"
```

`/v1/me` 的 `features` 会报告 steer、委托审批和 SSE 是否已启用。

派发一条输入：

```sh
curl -X POST \
  -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"继续推进第 3 步","deliver":"queue"}' \
  "$DSH_GATEWAY_URL/v1/sessions/<sessionId>/messages"
```

返回 `202` 和 `taskId`。等结果：

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  "$DSH_GATEWAY_URL/v1/tasks/<taskId>?wait=true&timeoutMs=60000"
```

任务状态只有 `completed` 算成功。`failed` 带 `error`；`unknown` 带 `resend: false`，不要重发。

#### steer

父任务正在运行时，可以插入一条补充输入：

```sh
curl -X POST \
  -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"补充一句","deliver":"steer","parentTaskId":"<父任务 taskId>"}' \
  "$DSH_GATEWAY_URL/v1/sessions/<sessionId>/messages"
```

要求会话授权打开「允许中途插话」、父任务仍在运行、父回合还没结束。steer 任务返回自己的 taskId；它的 `completed` 只表示回执已经落进父回合，结果仍在父任务上，`result` 为 `null`。

#### 委托审批

审批模式为 `委托` 时，工具调用会挂起，等来源决定：

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  "$DSH_GATEWAY_URL/v1/approvals?state=pending"

curl -X POST \
  -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"decision":"approve"}' \
  "$DSH_GATEWAY_URL/v1/approvals/<approvalId>/decide"
```

`approve` 返回 `allowed-once`，`reject` 返回 `rejected`。决定是一次性的；超过 120 秒没有决定，自动交回 DSH 人工审批。审批列表和决定都需要 `approvals:decide`。

#### 结果流

```sh
curl -N -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  "$DSH_GATEWAY_URL/v1/tasks/<taskId>/stream"
```

事件依次是 `status`、`progress`（增量文本）、`approval`（审批状态变化）和 `result`。收到 `result` 后连接结束。SSE 需要带 Authorization header，浏览器 `EventSource` 不能直接设 header，请用 `fetch` 或 curl。

### 5. MCP

在 MCP 客户端里加一个 stdio server：

```json
{
  "mcpServers": {
    "dsh-session-gateway": {
      "command": "node",
      "args": ["/absolute/path/to/dsh-session-gateway/mcp/gateway-mcp.mjs"],
      "env": {
        "DSH_GATEWAY_URL": "http://127.0.0.1:<port>/api/session-gateway",
        "DSH_GATEWAY_TOKEN": "<从 .env 文件读到的值>"
      }
    }
  }
}
```

也可以让 wrapper 每次启动时读取文件，避免把 token 再抄一份：

```json
{
  "mcpServers": {
    "dsh-session-gateway": {
      "command": "/bin/sh",
      "args": [
        "-c",
        ". \"$HOME/.dsh/session-gateway/tokens/<文件名>\" && exec node \"/absolute/path/to/dsh-session-gateway/mcp/gateway-mcp.mjs\""
      ],
      "env": {
        "DSH_GATEWAY_URL": "http://127.0.0.1:<port>/api/session-gateway"
      }
    }
  }
}
```

工具：

| 工具 | 作用 |
|---|---|
| `gateway_me` | 当前来源和权限 |
| `gateway_sessions` | 已授权会话 |
| `gateway_send` | 派发输入，返回 taskId；`deliver: "steer"` 时传 `parentTaskId`；`wait: true` 等回合结束（steer 等回执） |
| `gateway_approvals` | 列出待决/已决的委托审批 |
| `gateway_approval_decide` | 批准或拒绝一条委托审批 |
| `gateway_task` | 按 taskId 查任务，可 `wait` |

### 6. 错误处理

| 返回 | 含义 | 处理 |
|---|---|---|
| 401 `token-required` / `invalid-token` | 没给 token，或 token 无效、被撤销、过期 | 在卡片里轮换 token，重新读 `.env` |
| 403 `scope-required` | token 缺权限 | 给这张卡片补 scope |
| 404 `session-not-authorized` | 这个来源没被授权访问该会话 | 在卡片里添加会话 |
| 404 `task-not-found` / `approval-not-found` | 没有这个任务/审批，或不属于这个来源 | 核对 id |
| 409 `session-source-busy` | 另一个来源占着队列 | 等对方任务结束再试 |
| 409 `session-not-activatable` | 会话还没在 DSH 激活 | 先在 DSH 打开一次该会话 |
| 409 `session-archived` | 会话已归档 | 取消归档或换会话 |
| 403 `steer-disabled` | 这条会话授权没开中途插话 | 在卡片里打开「允许中途插话」 |
| 400 `parent-required` | steer 没给父任务 | 传 `parentTaskId` |
| 409 `parent-invalid` / `parent-not-running` / `parent-turn-closed` | 父任务不属于这个来源/会话、还没运行，或回合已结束 | 等父任务运行，或改用 queue |
| 409 `approval-not-pending` | 审批已被处理或过期 | 重新拉审批列表 |
| 429 `source-queue-full` | 同源在途任务到上限 | 等已有任务结束 |
| 429 `rate-limited` / `too-many-failures` | 限流或认证失败退避 | 退避后重试 |

## 原理

### 组件

- **Host 插件**（`index.js` + `lib/`）：挂在 DSH 的 `webServer` 上，提供管理面和 v1 API；在进程内调用 DSH 的 `sessionController` 服务（`@deepseek-ai/dsh-api-session-controller`）、`sessionQuery.readSession()` 等宿主服务。
- **Client 插件**（`client.js`）：设置页和侧边栏面板，管理授权卡片、会话授权、连接记录。
- **MCP 桥**（`mcp/gateway-mcp.mjs`）：零依赖 stdio 进程，把 MCP 工具调用转发到同一套 HTTP。
- **Agent 技能**（`skill/`）：安装到 `~/.agents/skills`，给外部 Agent 看。

### 授权模型

- 一个**来源**（Source）对应一张授权卡片。
- 一个来源同时只有一把有效 token。token 原文只在生成/轮换时返回一次，服务端只存 `sha256` 摘要。
- 每次签发/轮换会写一个 token 文件：`export DSH_GATEWAY_TOKEN=...`，权限 0600。
- 会话授权（Grant）挂在来源下，粒度是 `sessionId`。

### 派发、steer 与结算

1. `POST /v1/sessions/:id/messages` 先校验 scope、会话授权和同源在途上限。
2. 生成 taskId，写入任务表，然后调用：

```js
sessionController.prompt({
  requestId: taskId,
  sessionId,
  mode: 'queue',
  content: [{ type: 'text', text }],
})
```

3. DSH 把这条输入排进会话自己的 durable queue。
4. 后台每 2 秒（以及每次查询时）读会话日志，按 `requestId → user/message.source.rpcId → 自己的 turn → turn/end` 结算：
   - 只有 `turn/end.reason.kind === 'completed'` 算成功。
   - 其他 kind 算失败，带原因。
   - 读不到证据时保持未确认，不猜。
5. `GET /v1/tasks/:id?wait=true` 在同一请求里轮询到终态或超时；`GET /v1/tasks/:id/stream` 用 SSE 推送状态、增量和结果。

队列是**来源独占**的：同一会话里，A 来源有未结束任务时，B 来源会被 409 拒绝，直到 A 的队列清空。同来源可以排多个，受每张卡片的在途上限限制。

**steer** 不另起回合。它要求父任务属于同一来源、同一会话，仍在运行，且父回合没有 `turn/end`；然后调用 `prompt({ mode: 'steer' })`。steer 任务只负责回执：日志里出现它自己的 `user/message.source.rpcId` 就算 `completed`，`resultScope` 是 `parent-task`，最终结果仍由父任务结算。30 秒内没看到回执，steer 任务标记为 `failed` 和 `steer-receipt-unconfirmed`。

### 委托审批

DSH 的工具权限请求是 `approval/request` 瀑布事件。网关注册一个前置监听器：

```js
ctx.on('approval/request', (req, next) => approvals.handle(req, next), { prepend: true })
```

只有同时满足这些条件才接管：

- 会话里恰好有一个本来源的活跃任务；
- 这条会话的授权是 `delegated`；
- 来源仍有带 `approvals:decide` 的有效 token；
- 能定位到 `callId`。

接管后，监听器返回一个挂起的 Promise，并向审批列表写入 `approvalId`。`POST /v1/approvals/:id/decide` 用 `approve` 或 `reject` 解决它，DSH 收到 `allowed-once` 或 `rejected` 继续执行。决定是一次性的；超时、取消或任务已经结束都会关闭待决状态，超时则调用 `next()` 交回人工链。无法证明归属时始终 `next()`，不吞掉人工审批。

### 结果流

`GET /v1/tasks/:id/stream` 是一个 SSE 视图。服务端每秒调用同一套 `settleTask`，把状态变化、`partialResult` 增量、审批状态和最终 `result` 写成事件。它不改变任务表，也不额外保存文本；连接断开就停止推送。

### 技能安装

安装器把 `skill/dsh-session-gateway/SKILL.md` 复制到 `~/.agents/skills/dsh-session-gateway/SKILL.md`，并把版本记在 `~/.dsh/session-gateway/skill-state.json`。插件版本变化时，页面比较两个版本并提示更新。

### 安全边界

- **token 就是边界。** 谁能出示 token，谁就能操作这个来源授权的会话。公网暴露时请给 DSH 的 webServer 开 TLS，否则 token 明文过网。
- 默认不限制来源 IP；管理面依赖 DSH 浏览器认证，v1 只认 token。
- token 文件只在本机，权限 0600；连接记录只记元数据，不记消息正文。
- `approvals:decide` 等于可以放行工具执行；只给可信来源。决定一次性，超时或无法证明归属时交回人工。
- 本机任何能读文件的进程都能读 token 文件。这层挡的是越权和误用，挡不住能跑 shell 的 agent。

## 目录结构

```
index.js                 Host 插件入口
client.js                设置页/侧边栏面板
lib/store.js             来源、token、授权、连接记录
lib/tasks.js             任务表
lib/approvals.js         委托审批 broker
lib/gateway.js           HTTP 路由与派发/结算
lib/tokenfile.js         token 配置文件
lib/skill.js             技能安装器
mcp/gateway-mcp.mjs      MCP stdio 桥
skill/                   Agent 技能
docs/SPEC.md             设计定稿
test/                    node:test 测试
```

## 变更记录

见 [CHANGELOG.md](CHANGELOG.md)。

## License

MIT
