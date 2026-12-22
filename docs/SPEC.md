# DSH Session Gateway — 设计定稿

状态：0.4.0 已实现自动 queue/steer 派发、事件驱动任务跟踪、委托审批、准入限制与 SSE 结果流。本文是契约源头；实现与本文冲突时，先改本文再改代码。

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
- 派发前先落盘 `tasks.json`，写成功才 `prompt`。
- 取结果、取消、审批决定只认同 Source；别的 Source 查同一个 taskId 返回 404。
- 换线程就换 Source，也就是换 token。

## 7. 队列

准入在会话级互斥锁里执行，先区分确认未定与已知活动：

1. `deliveryPending` 或 `admissionHold` → 409 `session-delivery-unconfirmed`，带 `taskIds`、`retryable`、`retryAfterMs`；该会话所有新派发都停。
2. 非终态任务，或 `status:"unknown"` 且 `admissionActive:true` 的行都算活动占用；出现别的 Source → 409 `session-source-busy`。
3. 其余同 Source 派发在 `maxPendingPerSource` 内可继续；达到上限 → 429 `source-queue-full`。
4. `admissionActive` 的终态行不会因任务终态自动空闲；只有结束证据或管理接口 `POST /api/session-gateway/admin/tasks/:taskId/release-admission` 按原 taskId 解除。`admissionHold` 同理由人工解除或迟到证据确认。

B 来源被拒绝后不进入服务端等待队列，由调用方自行重试。

## 8. 投递

- 省略 `deliver` 或指定 `"auto"` 时，开启 `allowSteer` 且同来源、同会话有唯一运行中的 queue 父任务，网关自动选择 steer 并核对父回合。没有本来源运行中的父任务或未开启插话时，走正常 queue 准入。其他来源占用和投递未确认仍会阻止派发。
- 显式 `deliver: "queue"` 始终申请独立排队。显式 `deliver: "steer"` 需要开启插话并指定 `parentTaskId`。自动模式提供父任务 ID 时视为指定插话。
- 父任务必须属于同一来源和会话，仍在运行且回合开放。多个候选返回 409 `parent-ambiguous`。选定插话后验证失败不改用 queue。
- 响应 `task.deliver` 返回实际的 `queue` 或 `steer`。自动派发重试同一幂等键时返回原任务，不按新状态重新发送。

## 9. 结算

网关按 `requestId` 匹配 `user/message.data.source.rpcId`，再按领取时所属的回合查找 `turn/end`。

- 只有 `turn/end.reason.kind === 'completed'` 算成功。
- 其余 kind 明确失败，可带 `partialResult`。
- 读不到自己那个 turn 的 `turn/end` → `unknown` + `resend:false`。
- `api-session/status` 只当一次读取宿主会话事件的机会，不当完成证明。
- M0 不实现取消。官方 cancel 会清整个会话队列。

### 9.1 事件驱动

- 0.3.0-rc.4 用 `sessionController.observeEvent({ address: { kind: 'session', sessionId } }, signal)` 持续订阅；它不激活会话，也没有开场游标。`sessionQuery.observeSession()` 是一次性观察，只用它取基线和游标。
- 写任务表以后、`prompt` 以前先等到订阅 `ready`。首次订阅检查 `sessionController.state({ sessionId })`：已有本地回合或排队输入时取一次 `observeSession({ projectionMode: 'none' })` + `data.readEvents()` 基线；确认空闲才跳过基线。已有任务、重连或旧宿主取基线。
- 完整读取覆盖 `seq=0` 到 `cursor`，空会话的 `cursor=-1`。实时订阅从注册后收到的第一条事件开始，首条序号可以大于零。
- 订阅期间按 `event.seq` 严格递增处理：重复事件跳过，缺口、流结束或 `session/disposed` 中止当前订阅并重新订阅补基线；卸载也会中止正在进行的基线读取。空基线用 `cursor = -1` 表示，未知游标与它分开。最后一个任务进入终态时中止该会话的订阅。
- 基线返回后先合并订阅缓冲区，再去重、检查缺口和做终态判断；回执不能因为基线慢而被判超时。
- `agent/inbox/spliced` 只把明确的 `outcome: "canceled"` 当取消；正常领取、编辑、重新插入、next-turn 到 next-step 的移动不能判成取消。每个 tracker 增量维护队列位置，不重复遍历历史。
- 健康事件流不读会话历史。`ready` 最多等 5 秒，整个连接初始化另有总超时；不响应 abort 的旧迭代器不能阻塞重试。连续订阅失败后进入退避轮询并继续恢复订阅，恢复基线合并成功后立即停掉轮询，旧轮询结果按连接代次丢弃。旧宿主没有 `observeEvent` 时每 2 秒轮询，`wait=true` 和 SSE 在等待超时点补读一次并绕过慢查询退避；超过 60 秒仍排队的任务按 30 秒下限重新补一次基线。steer 按任务独立截止时间检查，回执按事件时间判断是否落在窗口内。断线或缺口会清掉旧连接的取消计时器；`stop()` 后 `ensure`/`settle` 不再建立新订阅。
- 降级期间的 GET / wait / SSE 读取也按连接代次校验，旧快照不能覆盖恢复后的基线。实时循环用 abort 唤醒，即使迭代器不响应 abort 也能重连并清理取消计时器。失败计数只在连接稳定一段时间后清零；重复 ready 后断线仍要退避。
- 共享在途读取绑定创建代次，不能跨代复用；读取本身有超时，超时后清掉 `inFlight` 并屏蔽迟到结果。旧宿主也为每条 steer 注册独立截止计时器。
- 共享读取还必须绑定 `entry` 实例；释放监听时删除并中止所属在途读取。快照结果统一带真实 `observedAt`，共享调用者不各自用调用时间。
- 已采纳快照记录 `observedAt` 版本，较早快照不能再覆盖较新的确认结果；读取完成时核对自身 abort、创建实例和代次，释放后的迟到结果直接丢弃。
- 快照先后用严格递增的 `snapshotVersion` 判断，`observedAt` 仍用于超时窗口；订阅基线、普通读取和独立确认共用这份版本表，旧基线不能回退已确认的 `running` 任务及审批。版本表在任务终态和网关停止时清理。
- 快照是否更旧同时看读取序号和日志末尾 `seq`；同进度的恢复基线可以提交，不会被降级轮询反复抬高版本后饿死。确认采纳的末尾事件序号记在任务上，实时帧追平之前不能把 running 改回 queued。
- 更短日志快照不能直接算回滚：普通短读只触发重新同步；只有权威完整基线（订阅基线）且时间晚于已接受快照时才确认回滚并递增日志代次。游标未知或尚未追平时，滞后帧也不能改回 queued、触发旧取消或缩短 partialResult。
- 旧宿主只在最终等待截止点强制补读，普通等待仍受慢查询退避保护。等待 ready 期间停止插件会在 `prompt()` 前取消未派发任务。`prompt()` 抛错后先做有界投递确认和补读，已确认启动/完成的任务保留终态并补 `delivered`。
- 最终补读必须在截止点之后开始一次新的读取；普通 wait/SSE 中间周期和 steer 普通查询不复用强制 fresh。实时循环只绑定一次 abort 唤醒。
- 到达截止点后若等待恰好返回，跳过普通结算，只执行一次最终补读。
- steer 截止确认直接启动独立读取，不复用或等待旧的普通读取。
- 同一 steer 任务在截止确认结束前保持单飞状态，实时事件和 sync 不能再次启动确认读取或全量读取。
- `wait=true` 等任务表变更通知，不再每秒调用结算，只在截止点做一次 fresh 补读；SSE 在旧宿主下保留无变更时的周期结算与每 15 秒心跳，已完成任务的 SSE 直接从任务表返回。

## 10. 审批

- 默认 `delegated`：派发时签发 grant，绑 `sourceId + taskId + sessionId + 版本`，带 TTL 与租约。答复者 `prepend` 接管属于该任务的 ask，只认 `allowed-once`，审计先写。
- `human`：答复者 `next()`，审批照常弹在会话 UI；外部客户端只看到运行中的任务和审批状态。
- 委托授权必须能证明 ask 属于这个任务、执行身份完整、官方 ask 身份唯一认领；任一不满足 `next()`，内部异常也 `next()`。
- 只接管唯一的 `running` 非 steer 任务；`queued` 任务尚未被 DSH 领取，不能用来推断审批归属。任务终态关闭它的待决审批并交回人工链。
- 提交决定时重新确认任务仍是唯一的 `running` 本来源任务；任务退回 `queued` 时审批作废并交回人工。
- `queued` 转换由任务表变更直接关闭待决审批（state 为 `superseded`），不等待下一次决定时的校验；任务之后恢复 `running` 也不能复活原 approvalId。
- 历史审批只允许在相同 `taskId`、`sourceId` 和 `toolName` 下复用；不同任务复用同一 `callId` 不能沿用旧结果。
- steer 的超时判断只能由截止之后取得的新快照证明；回执事件时间必须有限且满足 `createdAt <= time <= createdAt + 30000`，缺失或在窗口上下界外都不算成功，到期确认读取有超时和最终失败边界。
- steer 匹配回执还必须满足 `observedTurn === parentTurn`；实际派发前和 `prompt()` 前再次确认父任务、来源和回合。`prompt()` 异常后最多生成 `delivered` 证据的独立有界确认读取。
- 最后一次父回合读取返回后同步重验父任务运行状态、明确的开放回合编号、来源 `allowSteer` 和网关生命周期。回合编号缺失或不等于 `parentTurn` 时拒绝派发和确认。
- 投递确认同时检查当前 tracker 中未被撤销的入队证据；确认读取失败也不能把已持久入队的任务判失败。已领取后执行失败保留 `delivered:true`，确认产生终态后统一释放空闲监听。
- 确认还要检查订阅初始化缓冲中已经收到但尚未合并的入队证据；确认读取和写回绑定监控器 abort 与网关生命周期，旧实例停止后不能再写任务表。queue 也在 `prompt()` 前重验会话授权。
- 已观察到的队列入队证据保存在任务上，跨重连保留，直到明确移除、领取或可信新基线取代；steer 初始化缓冲里的回执按同一时间窗、领取时所属回合和 rpcId 校验后可以在补读失败时完成。截止确认超时会中止所属读取再开放重试。
- 连接丢弃缓冲前，会从 tracker 已消费前缀和剩余缓冲收拢逐任务投递证据；截止确认在无回执快照写失败前先核实缓冲回执。缓冲 steer 回执还要求整数 seq。
- prompt 调用前持久化待确认阶段；重启后做有界复核，能确认则结算，明确拒绝收为 failed，证据不足收为 unknown（resend:false），不自动重发。
- DSH 0.3.0-rc.4 的 `user/message` 不带 `turn`。网关以消息到达时已经开始且尚未结束的回合为准。兼容事件若显式带回合号，则检查该值。缺少归属时不得借用后续回合或直接填入 `parentTurn`。

网关在读取请求体前记录实例代次；停止时同步取消尚未 `prompt()` 的任务，之后的过期请求只读回 503，不再写任务表。所有异步派发和确认写回都校验实例代次。
- grant 过期/撤销/身份变化/失联 → 有界收口，退回人审，不凭超时放行。
- M0 只登记模式，不实现审批链。

## 11. 连接记录

`lib/records.js` 异步记录连接和审计信息。仅管理页查看记录时读取这两个文件。设置 `records: false` 或移除该模块后，两处记录查询返回空列表。写入失败不改变请求、授权、审批或任务结果。

每条连接记录在 `connections.jsonl` 中占一行。

```json
{ "ts": "…", "sourceId": "…", "sourceName": "…", "tokenId": "…",
  "transport": "http|mcp", "method": "POST", "path": "/v1/…",
  "status": 200, "remote": "…", "forwarded": "…", "latencyMs": 84 }
```

- 失败也记：401、429、409。
- 每次请求结束后，网关独立更新来源与令牌的请求数、失败数、最近请求时间和地址，随 `state.json` 保存。升级后从已有状态中的统计或零开始，不读取历史记录回填。
- 管理面的写操作也记连接，但 3 秒一次的只读轮询不记。

## 12. 存储

`~/.dsh/session-gateway/`（可用 `DSH_SESSION_GATEWAY_DIR` 覆盖）：

| 文件 | 内容 |
|---|---|
| `state.json` | sources（含 grants、tokenFile 元数据）、tokens 及各自的请求统计 |
| `connections.jsonl` | 认证请求记录 |
| `audit.jsonl` | 配置变更与决定 |
| `endpoint.json` | `{origin, api, version, updatedAt}` |
| `tasks.json` | M1 起使用 |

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
| POST | `/v1/sessions/:id/messages` | sessions:send | 自动选择或显式指定 queue / steer 派发；未授权 404 |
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
| `gateway_send` | 自动选择或显式指定 queue / steer 派发，返回 taskId |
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

### 9.x ADR 0001 准入限制

- 任务进入 `confirming` 后若投递状态未明，`deliveryPending:true` 会使新 queue/steer 派发被拒（`session-delivery-unconfirmed`），与其它来源的活动任务互斥分开。
- 确认失败且预算耗尽收 `unknown/resend:false` 并保留 `admissionHold:true`；后续迟到证据可把占用转成 `admissionActive:true`，任务仍是 `unknown`。
- 管理接口 `POST /api/session-gateway/admin/tasks/:taskId/release-admission` 可按任务人工解除 `admissionHold` 和 `admissionActive`。
- 旧任务表里 `unknown` 且没有 `admissionHold` 字段的行，加载时按保守限制 `admissionHold:true` 处理。
