# DSH Session Gateway — 设计定稿

状态：0.3.0 已实现 queue 派发、steer、委托审批与 SSE 结果流。本文是契约源头；实现与本文冲突时，先改本文再改代码。

## 1. 目标

把 DSH 桌面版里**已有的会话**按来源授权给外部 Agent 或服务，让它们通过回环 HTTP 或 MCP 读取、派发、取结果。网关只做通道与边界，不替调用方做决定。

非目标：

- 不新建会话、不新建工作区。
- 不接管子代理会话，不接管归档会话。
- 不做 Codex 专属逻辑，来源模型对所有客户端一致。

## 2. 术语

| 词 | 含义 |
|---|---|
| Source（来源） | 一个外部调用方线程。有稳定 id、显示名、可选 origin 说明。队列归属、审批归属、拒绝原因都按 Source 算。 |
| Token | 一把访问凭据。**一个 token 只关联一个 Source**。可轮换、可撤销、可设过期。 |
| Grant（会话授权） | 挂在某个来源下的一条会话许可：sessionId、是否允许中途插话（steer）、审批模式、同源在途上限。授权不跨来源共享。 |
| Task | 网关派发出去的一次输入。有 taskId、sourceId、sessionId、状态、结果。 |
| Admin | 插件页使用的管理接口，只对 DSH 浏览器会话开放。 |

## 3. 传输

网关挂在 DSH 的 `webServer` 上，不另起端口。

- 外部面：`/api/session-gateway/v1/*`，路由 `auth: 'anonymous'`，由网关校验 token。
- MCP 面：`mcp/gateway-mcp.mjs`，stdio 传输，把工具调用转发到同一套 HTTP。它不直连宿主，token 来自环境变量。
- 管理面：`/api/session-gateway/admin/*`，路由 `auth: 'required'`，走 DSH 现有浏览器认证。
- 不做回环判断，不设 Host 白名单，不拒转发头。`remoteAddress` 与 `X-Forwarded-For` 只记录。
- 外部互联网只要能访问 DSH 的 webServer，并能出示有效 token，就可以调用。token 即全部授权；公网部署建议给 webServer 开 TLS。

## 4. 认证与授权

### 4.1 Token

- 格式：`dsg_<32字节 base64url>`。
- 存储：只存 `sha256('dsh-session-gateway-token:' + raw)`，不存原文。
- 头部：`Authorization: Bearer <raw>` 或 `X-Gateway-Token: <raw>`。
- 校验：哈希比对用 `timingSafeEqual`；未撤销、未过期、Source 存在。
- 一个 Source 同时只有一把有效 token。签发新 token 会立即撤销该 Source 的旧 token。
- 原文只在创建/轮换的响应里出现一次。
- 配置文件：每次签发/轮换在 `~/.dsh/session-gateway/tokens/<name>.env` 写一行 `export DSH_GATEWAY_TOKEN=<raw>`。撤销或删除来源时移除文件。文件名由来源名生成一次，之后保持稳定；轮换只覆盖内容。

### 4.2 Scope

| scope | 允许 |
|---|---|
| `sessions:read` | 读 `/v1/me`、`/v1/sessions`、转写 |
| `sessions:send` | 派发任务、steer |
| `tasks:read` | 读任务状态与结果 |
| `approvals:decide` | 委托审批下做单次决定 |

M0 只实现 `sessions:read`；其余 scope 先可签发，接口在 M1–M3 落地。

### 4.3 限流

- 每 token 120 请求/分钟，超出 429 `rate-limited`。
- 同一 IP 连续 401 到 20 次/10 分钟，退避 10 分钟，返回 429 `too-many-failures`。
- 计数在内存，重启归零。

## 5. 会话授权

- 授权属于**来源**，没有全局白名单。来源 A 授权的会话，来源 B 看不到。
- 一条 Grant：

```json
{
  "sessionId": "…",
  "title": "…",
  "allowSteer": false,
  "approvalMode": "delegated",
  "maxPendingPerSource": 3,
  "addedAt": "…"
}
```

- `allowSteer` 默认 false。
- `approvalMode` 默认 `delegated`，可选 `human`。
- `maxPendingPerSource` 默认 3，范围 1–20。
- 未授权一律 404 `session-not-authorized`；不对别的来源透露会话是否存在。
- 子代理会话（`header.origin === 'subagent'`）与归档会话拒绝授权。
- 会话不在线时仍可保留授权，派发时按 DSH 的实际激活结果报错。
- token 轮换不影响授权；授权跟着来源走。

## 6. 任务与来源

- 派发时来源由 token 推导，不接受客户端自报。
- Task 记录：`{taskId, sourceId, sessionId, status, deliver, createdAt, updatedAt, delivered, turn, result, error}`。
- 派发前先落盘 `tasks.jsonl`，写成功才 `prompt`。
- 取结果、取消、审批决定只认同 Source；别的 Source 查同一个 taskId 返回 404。
- 换线程就换 Source，也就是换 token。

## 7. 队列

准入在会话级互斥锁里执行：

1. 取该会话所有非终态网关任务（`queued`、`running`；审批等待挂在任务的 `approval.state` 上）。
2. 为空 → 接收。
3. 全部同 Source → 接收；若该 Source 在途数已达 `maxPendingPerSource` → 429 `source-queue-full`。
4. 出现别的 Source → 409 `session-source-busy`，带 `owner: {name, origin}`、`activeTasks`、`retryAfterMs`。
5. 任务终态（`completed`、`failed`、`cancelled`、`unknown`）后移出非终态集合；最后一个移出时队列自然空闲。

B 来源被拒绝后不进入服务端等待队列，由调用方自行重试。

## 8. 投递

- 默认 `queue`：`sessionController.prompt({ requestId: taskId, sessionId, mode: 'queue' })`。
- `steer` 需同时满足：会话 `allowSteer=true`、显式父 taskId、父任务同 Source 同会话、父回合仍开放。任一不满足：`steer-disabled`、`parent-required`、`parent-invalid`、`parent-turn-closed`。
- 不开 steer 的会话，`deliver: "steer"` 直接拒，不降级成 queue。

## 9. 结算

沿用 `requestId → user/message.source.rpcId → 自己的 turn → turn/end`：

- 只有 `turn/end.reason.kind === 'completed'` 算成功。
- 其余 kind 明确失败，可带 `partialResult`。
- 读不到自己那个 turn 的 `turn/end` → `unknown` + `resend:false`。
- `api-session/status` 只当一次读日志的机会，不当完成证明。
- M0 不实现取消。官方 cancel 会清整个会话队列。

## 10. 审批

- 默认 `delegated`：派发时签发 grant，绑 `sourceId + taskId + sessionId + 版本`，带 TTL 与租约。答复者 `prepend` 接管属于该任务的 ask，只认 `allowed-once`，审计先写。
- `human`：答复者 `next()`，审批照常弹在会话 UI；外部客户端只看到运行中的任务和审批状态。
- 委托授权必须能证明 ask 属于这个任务、执行身份完整、官方 ask 身份唯一认领；任一不满足 `next()`，内部异常也 `next()`。
- grant 过期/撤销/身份变化/失联 → 有界收口，退回人审，不凭超时放行。
- M0 只登记模式，不实现审批链。

## 11. 连接记录

每个通过认证的请求写一行 `connections.jsonl`：

```json
{ "ts": "…", "sourceId": "…", "sourceName": "…", "tokenId": "…",
  "transport": "http|mcp", "method": "POST", "path": "/v1/…",
  "status": 200, "remote": "…", "forwarded": "…", "latencyMs": 84 }
```

- 失败也记：401、429、409。
- 计数按 token 与 Source 汇总：总请求、今日请求、401 次数、最后使用、最后 IP。
- 管理面的写操作也记连接，但 3 秒一次的只读轮询不记。

## 12. 存储

`~/.dsh/session-gateway/`（可用 `DSH_SESSION_GATEWAY_DIR` 覆盖）：

| 文件 | 内容 |
|---|---|
| `state.json` | sources（每项带自己的 grants 和 tokenFile 元数据）、tokens |
| `connections.jsonl` | 认证请求记录 |
| `audit.jsonl` | 配置变更与决定 |
| `endpoint.json` | `{origin, api, version, updatedAt}` |
| `tasks.jsonl` | M1 起使用 |

目录 0700，文件 0600。写入用临时文件 + rename。

## 13. API

### Admin（DSH 认证）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/admin/status` | 版本、origin、计数 |
| GET | `/admin/sources` | 来源与 token 摘要、计数 |
| POST | `/admin/sources` | 建来源并签第一把 token，返回原文一次 |
| PATCH | `/admin/sources/:id` | 改名、改 origin |
| DELETE | `/admin/sources/:id` | 删来源并撤销 token |
| POST | `/admin/sources/:id/rotate` | 轮换 token |
| POST | `/admin/sources/:id/revoke` | 撤销当前 token，保留来源 |
| GET | `/admin/sources/:id/sessions` | 该来源的授权会话 |
| POST | `/admin/sources/:id/sessions` | 给该来源授权一个会话 |
| PATCH | `/admin/sources/:id/sessions/:sessionId` | 改 steer/审批/上限 |
| DELETE | `/admin/sources/:id/sessions/:sessionId` | 移除该来源的授权 |
| GET | `/admin/sessions?q=` | 按工作区分组的 DSH 会话（选择器用；排除归档与子代理） |
| GET | `/admin/skill` | 技能安装状态与版本 |
| POST | `/admin/skill/install` | 安装或更新 Agent 技能 |
| GET | `/admin/connections?limit=` | 最近连接 |
| GET | `/admin/audit?limit=` | 最近审计 |

### V1（token）

| 方法 | 路径 | scope | 作用 |
|---|---|---|---|
| GET | `/v1/me` | sessions:read | 当前来源与 scope |
| GET | `/v1/sessions` | sessions:read | 该来源已授权的会话 |
| POST | `/v1/sessions/:id/messages` | sessions:send | queue / steer 派发；未授权 404 |
| GET | `/v1/tasks/:id` | tasks:read | 已实现；`wait=true` 等到回合结束 |
| GET | `/v1/tasks/:id/stream` | tasks:read | SSE：status / progress / approval / result |
| GET | `/v1/approvals` | approvals:decide | 待决/已决审批列表 |
| GET | `/v1/approvals/:id` | approvals:decide | 单条审批 |
| POST | `/v1/approvals/:id/decide` | approvals:decide | approve / reject，一次性 |

### MCP（stdio）

`mcp/gateway-mcp.mjs` 转发到上面的 V1。工具：

| 工具 | 作用 |
|---|---|
| `gateway_me` | 当前来源与 scope |
| `gateway_sessions` | 该来源已授权的会话 |
| `gateway_send` | queue / steer 派发，返回 taskId |
| `gateway_approvals` | 待决/已决审批列表 |
| `gateway_approval_decide` | 批准或拒绝一条审批 |
| `gateway_task` | 按 taskId 查任务，可 wait |

环境变量：`DSH_GATEWAY_URL`（默认读 `endpoint.json`）、`DSH_GATEWAY_TOKEN`。

## 14. 页面

- 侧边栏一个入口「会话网关」，打开 `main` 面板；设置里保留同一页。
- 三块：服务、授权管理、连接记录。轮询 5 秒。
- 服务块默认紧凑：HTTP/MCP 接入指引折叠，点按钮展开。另有一张 Agent 技能卡：显示技能名 `dsh-session-gateway`，安装/更新到 `~/.agents/skills/dsh-session-gateway/SKILL.md`（`AGENTS_HOME` 可覆盖），显示已安装版本，包版本变化时提示有新版本。
- 服务块内给外部 Agent 两段可直接复制的接入指引：HTTP 调用、MCP stdio 配置。配置里的地址取当前 origin，MCP 脚本路径取包内 `mcp/gateway-mcp.mjs`，token 留占位符。
- 添加会话的选择器按工作区分组；已归档和子代理会话不出现。
- 授权管理是一组卡片。每张卡片：
  - 建卡片时先填来源名、可选的 origin 说明、token 有效期和 scope，创建后生成 token（只显示一次）。
  - 卡片内显示 token 状态、id、过期时间、scope，以及与该来源同名的 token 配置文件（文件名可点击复制，内容为 `export DSH_GATEWAY_TOKEN=...`）。新建和轮换会自动写文件，撤销/删除来源会移除文件。
  - 卡片内管理授权会话：点「添加会话」打开选择器，搜索后逐条授权；每条可单独改 steer、审批模式、同源在途上限。
  - 轮换、撤销、删除都在卡片头部。
- 新建或轮换后，token 原文和复制按钮显示在对应卡片内；点「隐藏」或刷新页面后不再显示。

## 15. 安全边界

- token 泄漏等于暴露会话被接管；模型是「一把 token 一个来源」，不是「一次一授权」。
- 本机任何进程都能读写 `~/.dsh/session-gateway/`；这层挡的是网络越权和误用，挡不住能跑 shell 的 agent。
- 公网部署必须 TLS；否则 token 明文过网。
- 管理面依赖 DSH 浏览器认证（`dsh-auth-*` cookie）；webServer 若监听 `0.0.0.0`，管理面也会对局域网可见，页面要提示。
- 宿主代码改动后 ESM 缓存不会热更。已验证的重载路径是移除 bundle 再装回（或重启 DSH）；只切 enabled 开关不保证重新执行 `apply`。

## 16. 分期

- M0：bundle、双路由、store、token/source、来源级会话授权、连接日志、页面壳、MCP 桥（只读工具）、Agent 技能安装与更新。
- M1：queue 派发、任务结算、来源队列、转写读取（queue 派发与结算已实现；转写读取待补）。MCP 的 `gateway_send` / `gateway_task` 已接上。
- M2：steer、SSE（0.3.0 已实现）。
- M3：委托审批 broker、一次性决定、超时回退（0.3.0 已实现；更强 grant 指纹待补）。
