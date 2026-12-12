# DSH 会话网关

把 DSH 里已有的会话按来源授权给外部 Agent 或服务。网关不新建会话，只管理「哪些会话可以接、谁能接、接了以后记什么」。

## 用法

1. 设置 → 会话网关，或点侧边栏的「会话网关」。
2. 点「新建授权」，填来源名，选择 token 有效期和权限范围。创建后卡片会显示一把 token 和一个配置文件（形如 `dsh-gateway-<来源名>-<后缀>.env`），文件内容是一行 `export DSH_GATEWAY_TOKEN=...`，位于 `~/.dsh/session-gateway/tokens/`。文件名点击可复制。
3. 在这张卡片里点「添加会话」，列表按工作区分组，已归档的会话不出现；搜索后逐条授权。授权只属于这张卡片，别的卡片看不到。
4. 外部客户端两种接法：
   - HTTP：`Authorization: Bearer <token>` 调 `http://<DSH 地址>/api/session-gateway/v1/*`。
   - MCP：在客户端加一个 stdio server，`node <包目录>/mcp/gateway-mcp.mjs`，env 里给 `DSH_GATEWAY_URL` 和 `DSH_GATEWAY_TOKEN`。页面「服务」块里有可复制的完整配置。
   - 派发返回 `taskId`；用 `gateway_task`（或 HTTP `GET /v1/tasks/<id>?wait=true`）等回合结束，`GET /v1/tasks/<id>/stream` 走 SSE。
   - 父任务运行时可用 `deliver: "steer"` + `parentTaskId` 插入补充输入；steer 是回执，父任务保留结果。
   - 委托审批用 `GET /v1/approvals` 查、`POST /v1/approvals/<id>/decide` 决定；120 秒无决定回退人工。
5. 服务块里的「安装技能」会把 Agent 接入指引装到 `~/.agents/skills/dsh-session-gateway/SKILL.md` 通用目录，供其他 Agent 应用发现和使用。插件升级后按钮会提示更新。

## 边界

- 一个 token 只关联一个来源。换线程就换 token。
- 会话授权按卡片（来源）配置；轮换 token 不会丢授权。
- 同源任务可在会话里排队，默认最多 3 个在途；别的来源会被拒绝，响应里带占用的来源名称。
- 委托审批只接管「恰好一个本来源活跃任务 + delegated 授权 + 有 approvals:decide token」的请求；其余 `next()` 交回人工。
- steer 要求允许 steer、父任务运行中、父回合未结束；30 秒内没观察到回执会失败。
- 审批默认委托，可按会话切成人审。
- 连接记录只记元数据，不记正文。

## 限制

- 只能挂在 web / desktop profile（依赖 webServer）。
- 子代理会话、归档会话不能授权。
- 公网部署请给 webServer 开 TLS；token 明文过网就等于泄漏。
