---
name: dsh-session-gateway
description: 通过 MCP 或 HTTP 连接本机 DSH 会话网关，读取或派发 DSH 会话输入，处理委托审批和任务结果。当用户要求让外部 Agent 操作 DSH 会话、给某个 DSH 会话发消息、审批 DSH 工具调用，或提到 dsh-session-gateway / 会话网关 / gateway token 时使用。
whenToUse: 用户提供网关地址、token 文件名或 token，或要求把外部 Agent 接到本机 DSH 的已有会话上时。
---

# DSH 会话网关

本机 DSH 可以把**已有会话**按授权卡片交给外部 Agent。网关不新建会话，也不新建工作区；你只能读已授权的会话、往里面派发输入、处理审批、取回结果。

## 凭据

调用需要两个值：

- `DSH_GATEWAY_URL`：网关基地址，形如 `http://127.0.0.1:<port>/api/session-gateway`。可以读 `~/.dsh/session-gateway/endpoint.json` 的 `origin` 拼出这个地址。
- `DSH_GATEWAY_TOKEN`：来源 token，形如 `dsg_...`。一个 token 只对应一个来源，来源决定你能看到哪些会话。

### 推荐：用本地 token 文件

用户通常只给你一个文件名，例如 `dsh-gateway-codex-desktop-a1b2c3.env`。这个文件在：

```
~/.dsh/session-gateway/tokens/<文件名>
```

内容是唯一一行：

```sh
export DSH_GATEWAY_TOKEN=dsg_...
```

不要打印文件内容，也不要把 token 贴进聊天或日志。在 shell 里读取：

```sh
. ~/.dsh/session-gateway/tokens/<文件名>
export DSH_GATEWAY_URL="$(node -e 'const e=require(process.env.HOME+"/.dsh/session-gateway/endpoint.json");process.stdout.write(e.origin+e.api)')"
```

或者只取值：

```sh
export DSH_GATEWAY_TOKEN="$(sed -n 's/^export DSH_GATEWAY_TOKEN=//p' ~/.dsh/session-gateway/tokens/<文件名>)"
```

如果文件不存在，请用户在 DSH 的「会话网关 → 授权管理」里轮换一次 token；轮换会重建同名文件。

## MCP 配置

页面「服务 → MCP 配置」里有当前安装可直接复制的完整配置；也可以自己拼。

1. **找到桥脚本**。默认在 DSH 会话网关包内，路径通常形如：
   `/path/to/dsh-session-gateway/mcp/gateway-mcp.mjs`
   页面会显示准确路径。别自己猜；问用户或从页面复制。

2. **选一种传 token 的方式**：

   直接把 token 值写进 env（先读文件，不要 `cat` 到聊天里）：

   ```json
   {
     "mcpServers": {
       "dsh-session-gateway": {
         "command": "node",
         "args": ["<gateway-mcp.mjs 的绝对路径>"],
         "env": {
           "DSH_GATEWAY_URL": "http://127.0.0.1:<port>/api/session-gateway",
           "DSH_GATEWAY_TOKEN": "<从 .env 文件读到的值>"
         }
       }
     }
   }
   ```

   或者让 wrapper 每次启动时读取文件，token 只留在 `.env` 里：

   ```json
   {
     "mcpServers": {
       "dsh-session-gateway": {
         "command": "/bin/sh",
         "args": [
           "-c",
           ". \"$HOME/.dsh/session-gateway/tokens/<文件名>\" && exec node \"<gateway-mcp.mjs 的绝对路径>\""
         ],
         "env": {
           "DSH_GATEWAY_URL": "http://127.0.0.1:<port>/api/session-gateway"
         }
       }
     }
   }
   ```

3. **填进客户端**。Claude Desktop 写进 `claude_desktop_config.json` 的 `mcpServers`；Codex CLI 可以用等价的 `codex mcp add dsh-session-gateway --env DSH_GATEWAY_URL=... -- node <脚本路径>`，具体以客户端版本为准。改完重启客户端。

4. **验证**。先调 `gateway_me`，再调 `gateway_sessions`；能返回来源和会话列表才算接通。

## HTTP 与 MCP

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/me"
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/sessions"
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" -H "Content-Type: application/json" \
  -d '{"text":"继续推进第 3 步"}' \
  "$DSH_GATEWAY_URL/v1/sessions/<sessionId>/messages"
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/tasks/<taskId>"
```

MCP 工具与 HTTP 对应：

| 工具 | 作用 |
|---|---|
| `gateway_me` | 当前来源和权限 |
| `gateway_sessions` | 已授权会话（每项授权带 `allowSteer`） |
| `gateway_send` | 派发输入，返回 taskId；`deliver: "steer"` 时传 `parentTaskId` |
| `gateway_approvals` | 列出待决/已决的委托审批 |
| `gateway_approval_decide` | 批准或拒绝一条委托审批 |
| `gateway_task` | 按 taskId 查任务，可 `wait` |

派发返回 `taskId`；可以用 `wait=true` 在同一轮里等结果，也可以之后按 taskId 查。

## 发送方式

正常发送时省略 `deliver` 和 `parentTaskId`，或传 `deliver: "auto"`。网关根据当前任务自动选择，调用方无需先查父任务。

- 授权开启「允许中途插话」且同来源、同会话恰有一个运行中的 queue 父任务时，网关确认父回合仍开放后使用 `steer`。
- 会话空闲、只有排队任务、只有本地用户在运行，或授权关闭插话时，按 `queue` 规则申请独立任务。其他来源占用和投递未确认仍会阻止派发。
- 需要独立执行时传 `deliver: "queue"`，即使开启插话也可排队。
- 指定父任务时传 `deliver: "steer"` 和 `parentTaskId`。自动模式提供父任务 ID 也按指定插话处理。父任务必须属于同一来源和会话。多个候选、父回合关闭或插话被拒时先报告，不要自动改成新任务重发。

查看响应的 `task.deliver` 判断实际方式。重复请求沿用同一 `idempotencyKey`，自动模式返回原任务。

## 指定插话

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" -H "Content-Type: application/json" \
  -d '{"text":"补充一句","deliver":"steer","parentTaskId":"<父 taskId>"}' \
  "$DSH_GATEWAY_URL/v1/sessions/<sessionId>/messages"
```

steer 任务是一个回执：`completed` 只表示它自己的 rpcId 已经落进父回合，不是父任务完成。结果仍在父任务上，steer 任务的 `result` 是 `null`。30 秒内没看到回执时：只有宿主提供可确认覆盖该窗口的完整读取并证明没有回执才收 `failed`（`steer-receipt-unconfirmed`）；读取失败、有缺口或证据不足收 `unknown`、`resend:false` 并保留 `admissionHold:true`。

## 委托审批

审批模式为 `委托` 时，工具调用会挂起，等这个来源决定：

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/approvals?state=pending"

curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" -H "Content-Type: application/json" \
  -d '{"decision":"approve"}' \
  "$DSH_GATEWAY_URL/v1/approvals/<approvalId>/decide"
```

- `approve` → `allowed-once`；`reject` → `rejected`。
- 决定是一次性的，提交后不要重复放行。
- 超过 120 秒没有决定，会自动交回 DSH 人工审批。
- 需要 token 带 `approvals:decide`。
- MCP 用 `gateway_approvals` 和 `gateway_approval_decide`。

## 结果流

```sh
curl -N -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  "$DSH_GATEWAY_URL/v1/tasks/<taskId>/stream"
```

事件依次是 `status`、`progress`（增量文本）、`approval`（审批状态变化）和 `result`。`result` 到达后连接结束。SSE 要带 Authorization header；浏览器 `EventSource` 不能设 header，用 `fetch` 或 curl。

## 错误怎么处理

| 返回 | 含义 | 你该做什么 |
|---|---|---|
| 401 `token-required` / `invalid-token` | 没给 token，或 token 无效、被撤销、过期 | 请用户在授权卡片里轮换 token，重新读 `.env` 文件 |
| 403 `scope-required` | token 缺这项权限 | 请用户在这张卡片的 scope 里加上对应权限 |
| 403 `steer-disabled` | 会话授权没开中途插话 | 指定插话需要开启权限 |
| 409 `session-delivery-unconfirmed` | 会话里还有投递未确认的占用（`admissionHold` / 确认中） | 不要派新消息或循环重试；看响应的 `taskIds`，等真实证据或用户人工解除 |
| 503 `task-write-stopped` | 任务表保存失败，网关已全局停写 | 停止派发和审批决定；告诉用户修复或重启网关，不要重试写 |
| 503 `task-persist-failed` | 关键任务状态保存失败 | 不要重发原消息；先告知用户并查已有 taskId |
| 400 `parent-required` | steer 没给父任务 | 传 `parentTaskId` |
| 404 `session-not-authorized` | 这个来源没被授权访问该会话 | 请用户在这张卡片里「添加会话」 |
| 404 `task-not-found` / `approval-not-found` | 没有这个任务/审批，或不属于这个来源 | 核对 id；不要拿别的来源的结果 |
| 409 `session-source-busy` | 另一个来源正占着这个会话的队列 | 响应里有占用方名称；等对方任务全部结束再重试，不要循环猛试 |
| 409 `session-not-activatable` | 会话还没在 DSH 里激活 | 请用户先在 DSH 打开一次该会话，再重试 |
| 409 `session-archived` | 会话已归档 | 请用户取消归档，或换一个会话 |
| 409 `parent-invalid` / `parent-not-running` / `parent-turn-closed` / `parent-turn-unknown` / `parent-ambiguous` | 无法确定唯一有效父回合 | 报告原因，确认目标后再操作 |
| 409 `approval-not-pending` | 审批已被处理或过期 | 重新拉审批列表 |
| 429 `rate-limited` / `too-many-failures` | 触发限流或认证失败退避 | 按响应里的时间退避，不要立刻重试 |
| `status: "unknown"` + `resend: false` | 证据不足，无法确认；`admissionHold` 或 `admissionActive` 还表示它占着会话准入 | **绝不重发**；不要把这个会话当空闲，等用户或下次显式查询 |

## 停写与准入限制

- `GET $DSH_GATEWAY_URL/v1/health`（完整路径 `GET /api/session-gateway/v1/health`）：正常返回 200；任务表保存失败后返回 503，正文的 `taskWrites.stopped` 为 `true`。此时新派发和审批决定会返回 `503 task-write-stopped`；SSE 收到 `error` 事件后结束，`wait` 提前返回。不要重试写，等用户修复或重启。
- 任务可能出现 `admissionHold: true`（投递未确认，尚不知道宿主是否接了）或 `admissionActive: true`（有证据证明宿主仍在排队/执行）。`admissionHold` 阻止该会话所有新派发；`admissionActive` 按来源互斥（其他来源 busy，同来源可在限额内继续）。任务保持 `unknown` 也不代表会话空闲。不要重发或自作主张解除。
- 只有用户针对原 taskId 用管理接口 `POST /api/session-gateway/admin/tasks/<taskId>/release-admission` 人工解除，或出现明确证据后，准入才会放开。

## 规则

- 不要重发 `unknown` 的任务；重复投递会在用户会话里出现两遍。
- 不要用「发一条消息试试」来探测会话或授权，那会污染用户会话。
- 不要把 token 写进日志、提交、截图或聊天记录；只从 `.env` 文件读。
- 不要创建会话、工作区，也不要操作未授权的会话。
- 派发前用 `gateway_sessions` 确认目标会话在授权列表里。默认让网关自动选择发送方式。
- 任务状态只有 `completed` 算成功；`failed` 带 `error`，`unknown` 带 `resend: false`，不要重发。
- steer 的 `completed` 只代表回执，不要把它当成父任务完成；父任务的结果要看父任务 taskId。
- 审批只能处理当前来源的待决项；不要猜测或重复放行。

## 最小工作流

1. 读 `.env` 文件，得到 `DSH_GATEWAY_TOKEN`；从 `endpoint.json` 得到 `DSH_GATEWAY_URL`。
2. `gateway_me` → 确认来源和 scope。
3. `gateway_sessions` → 找到目标 session。
4. 使用 `gateway_send` 发送消息。默认省略 `deliver` 和 `parentTaskId`。记录实际的 `task.deliver` 和 `taskId`，需要等待时传 `wait: true`。
5. 如果返回/出现待审批，用 `gateway_approvals` 查，确认后 `gateway_approval_decide` 一次性决定。
6. `gateway_task` 或 `/tasks/:id/stream` → 查结果；只有 `completed` 算完成，`failed` 看 `error`，`unknown` 不要重发。
