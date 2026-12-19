# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/)。日期使用本地日期。

## [Unreleased]

## [0.3.1] - 2026-12-20

### Fixed

- 支持 DSH 0.3.0-rc.4：`engines.dsh` 增加 `^0.3.0-rc.4`，保留 0.2.x 支持。
- 适配 DSH 0.3 的 `Agent` 结构（`agent.id` 取代 `agent.session.id`），恢复在线状态和审批拦截。
- 归档集合改从 `workspaceController.follow` 的 baseline/archived 帧读取，兼容 0.3 移除的 `workspaceRegistry.archivedSessionIds`。
- `agents.list()` 和 `approval/request` 同时兼容新旧 Agent 形状。

## [0.3.0] - 2026-12-12

### Added

- **steer 派发**：`deliver: "steer"` 配合 `parentTaskId`，把补充输入插入父任务当前回合，不另起 turn。
  - 校验父任务同来源、同会话、仍在运行，且父回合没有 `turn/end`。
  - 会话授权新增「允许中途插话」开关。
  - steer 任务按回执结算：日志出现自己的 `rpcId` 即 `completed`，`resultScope` 为 `parent-task`，结果仍归父任务；30 秒未观察到回执则失败为 `steer-receipt-unconfirmed`。
- **委托审批**：注册 `approval/request` 前置监听器，按来源接管工具审批。
  - 只接管「恰好一个本来源活跃任务 + `delegated` 授权 + 仍有 `approvals:decide` token」的请求，其余交回人工链。
  - 新增 `GET /v1/approvals`、`GET /v1/approvals/:id`、`POST /v1/approvals/:id/decide`。
  - 决定一次性；120 秒无决定自动回退 DSH 人工审批；取消、任务结束或授权变化会关闭待决项。
- **结果流式推送**：`GET /v1/tasks/:id/stream`，SSE 事件 `status`、`progress`、`approval`、`result`。
- **MCP 工具**：新增 `gateway_approvals`、`gateway_approval_decide`；`gateway_send` 支持 `parentTaskId`。
- **能力探测**：`GET /v1/me` 增加 `features`，报告 steer、委托审批、SSE 是否启用及审批超时时间。

### Changed

- 会话授权里的「允许 steer」文案改为「允许中途插话」，悬浮显示用途说明。
- 安装章节改为 npm 包安装口径，去掉源码 clone 方式。
- README 结构改为「作用 → 安装 → 用法 → 原理」，Agent 技能安装列为用法第一步。
- Agent 技能升级到 0.3.0，补充 steer、委托审批、SSE 和错误处理。

### Fixed

- 审批过期、取消或授权被改回人工后，重复的 `approval/request` 会重新交回人工链，不再返回空结果。
- 委托审批在任务已结束或授权被撤销时拒绝放行。

### Known limitations

- 审批项只含工具名和原因，不含完整参数快照；决定时按工具、原因和来源判断。
- 委托审批默认等待 120 秒；外部 Agent 不在线时，工具调用会先等这段时间。
- SSE 由网关轮询会话日志后推送，不是 DSH 原生事件直连。

## [0.2.1] - 2026-12-12

### Changed

- token 配置文件从 `~/.agents/skills/dsh-session-gateway/` 移到 `~/.dsh/session-gateway/tokens/`，运行数据和凭据统一放在插件工作区。
- 启动时自动迁移技能目录里的遗留 `.env` 文件；旧路径不再保留。
- 技能、README、SPEC 中的 token 路径同步更新。
- 安装文档改为 npm 包口径，不再要求 clone GitHub 仓库。

## [0.2.0] - 2026-12-12

### Added

- 首个版本：DSH 会话网关。
- 按来源的授权卡片：一把 token 对应一个来源，单独配置会话授权、scope、同源在途上限。
- queue 派发与任务结算：`requestId → rpcId → turn → turn/end`，只有 `completed` 算成功。
- HTTP v1 API 与零依赖 MCP stdio 桥：`gateway_me`、`gateway_sessions`、`gateway_send`、`gateway_task`。
- 设置页与侧边栏入口：授权管理、会话选择器、连接记录、服务信息。
- Agent 技能安装与版本更新提示。
- 归档和空白会话过滤；按工作区展示会话选择器。

[0.3.1]: https://github.com/shallinta/dsh-session-gateway/releases/tag/v0.3.1
[0.3.0]: https://github.com/shallinta/dsh-session-gateway/releases/tag/v0.3.0
[0.2.1]: https://github.com/shallinta/dsh-session-gateway/commit/a552eff
[0.2.0]: https://github.com/shallinta/dsh-session-gateway/commit/becf489
