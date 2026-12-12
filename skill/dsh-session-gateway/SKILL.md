---
name: dsh-session-gateway
description: 通过 MCP 或 HTTP 连接本机 DSH 会话网关，读取或派发 DSH 会话的输入。当用户要求让外部 Agent 操作 DSH 会话、给某个 DSH 会话发消息、或提到 dsh-session-gateway / 会话网关 / gateway token 时使用。
whenToUse: 用户提供网关地址、token 文件名或 token，或要求把外部 Agent 接到本机 DSH 的已有会话上时。
---

# DSH 会话网关

本机 DSH 可以把**已有会话**按授权卡片交给外部 Agent。网关不新建会话，也不新建工作区；你只能读已授权的会话、往里面派发输入、取回结果。

## 凭据

调用需要两个值：

- `DSH_GATEWAY_URL`：网关基地址，形如 `http://127.0.0.1:<port>/api/session-gateway`。可以读 `~/.dsh/session-gateway/endpoint.json` 的 `origin` 拼出这个地址。
- `DSH_GATEWAY_TOKEN`：来源 token，形如 `dsg_...`。一个 token 只对应一个来源，来源决定你能看到哪些会话。

### 推荐：用本地 token 文件

用户通常只给你一个文件名，例如 `dsh-gateway-codex-desktop-a1b2c3.env`。这个文件在：

```
~/.agents/skills/dsh-session-gateway/<文件名>
```

内容是唯一一行：

```sh
export DSH_GATEWAY_TOKEN=dsg_...
```

不要打印文件内容，也不要把 token 贴进聊天或日志。在 shell 里读取：

```sh
. ~/.agents/skills/dsh-session-gateway/<文件名>
export DSH_GATEWAY_URL="$(node -e 'const e=require(process.env.HOME+"/.dsh/session-gateway/endpoint.json");process.stdout.write(e.origin+e.api)')"
```

或者只取值：

```sh
export DSH_GATEWAY_TOKEN="$(sed -n 's/^export DSH_GATEWAY_TOKEN=//p' ~/.agents/skills/dsh-session-gateway/<文件名>)"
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
           ". \"$HOME/.agents/skills/dsh-session-gateway/<文件名>\" && exec node \"<gateway-mcp.mjs 的绝对路径>\""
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

## HTTP

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/me"
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/sessions"
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" -H "Content-Type: application/json" \
  -d '{"text":"继续推进第 3 步","deliver":"queue"}' \
  "$DSH_GATEWAY_URL/v1/sessions/<sessionId>/messages"
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/tasks/<taskId>"
```

MCP 工具与 HTTP 对应：`gateway_me`、`gateway_sessions`、`gateway_send`、`gateway_task`。派发返回 `taskId`；可以用 `wait=true` 在同一轮里等结果，也可以之后按 taskId 查。

## 错误怎么处理

| 返回 | 含义 | 你该做什么 |
|---|---|---|
| 401 `token-required` / `invalid-token` | 没给 token，或 token 无效、被撤销、过期 | 请用户在授权卡片里轮换 token，重新读 `.env` 文件 |
| 403 `scope-required` | token 缺这项权限 | 请用户在这张卡片的 scope 里加上对应权限 |
| 404 `session-not-authorized` | 这个来源没被授权访问该会话 | 请用户在这张卡片里「添加会话」 |
| 404 `task-not-found` | 没有这个任务，或不属于这个来源 | 核对 taskId；不要拿别的来源的结果 |
| 409 `session-source-busy` | 另一个来源正占着这个会话的队列 | 响应里有占用方名称；等对方任务全部结束再重试，不要循环猛试 |
| 409 `session-not-activatable` | 会话还没在 DSH 里激活 | 请用户先在 DSH 打开一次该会话，再重试 |
| 409 `session-archived` | 会话已归档 | 请用户取消归档，或换一个会话 |
| 429 `rate-limited` / `too-many-failures` | 触发限流或认证失败退避 | 按响应里的时间退避，不要立刻重试 |
| 501 `steer-not-implemented` / `not-implemented` | 当前网关版本还没开放这个能力（例如 steer） | 如实告诉用户；不要假装成功 |
| `status: "unknown"` + `resend: false` | 证据不足，无法确认 | **绝不重发**，等用户或下次显式查询 |

## 规则

- 不要重发 `unknown` 的任务；重复投递会在用户会话里出现两遍。
- 不要用「发一条消息试试」来探测会话或授权，那会污染用户会话。
- 不要把 token 写进日志、提交、截图或聊天记录；只从 `.env` 文件读。
- 不要创建会话、工作区，也不要操作未授权的会话。
- 派发前先用 `gateway_sessions` 确认目标会话在授权列表里。
- 任务状态只有 `completed` 算成功；`failed` 带 `error`，`unknown` 带 `resend: false`，不要重发。

## 最小工作流

1. 读 `.env` 文件，得到 `DSH_GATEWAY_TOKEN`；从 `endpoint.json` 得到 `DSH_GATEWAY_URL`。
2. `gateway_me` → 确认来源和 scope。
3. `gateway_sessions` → 找到目标 session。
4. `gateway_send` → 排队派发，记下 `taskId`；需要当场等就带 `wait: true`。
5. `gateway_task` → 查结果；只有 `completed` 算完成，`failed` 看 `error`，`unknown` 不要重发。
