# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/)。日期使用本地日期。

## 0.4.1 - 2026-12-27

### Fixed

- 修复 DSH 升级到 `0.4.0-rc.1` 后因 `engines.dsh` 上限不匹配而无法加载的问题。`engines.dsh` 现在只限制最低版本 `>=0.2.3-alpha.2`，可接受后续 DSH 正式版与预发布版；若新版本的实际宿主接口发生变化，再按该版本接口适配。

## [0.4.0] - 2026-12-22

### 升级注意

- `deliver` 默认由 `queue` 改为 `auto`。会话开启「允许中途插话」，且本来源在目标会话有唯一 `running` 的 queue 父任务时，网关自动补 `parentTaskId` 并走 steer；空闲、仅有排队任务、仅本地用户在运行或未开启插话时，走正常 queue 准入。开启「允许中途插话」不代表所有消息都强制 steer。
- 显式 `deliver: "queue"` 仍独立排队；显式 `deliver: "steer"` 仍必须指定合法父任务；`auto` 带 `parentTaskId` 时也按指定的父任务插话。出现多个候选返回 409 `parent-ambiguous`；已选中 steer 后校验失败不会自动重发或改投 queue。
- 以响应中的 `task.deliver` 为准判断实际发送方式。steer 任务的 `completed` 只代表回执已落入父回合，最终结果仍归父任务。
- 新增投递未定与会话准入状态：`unknown` 任务带 `resend: false`，`admissionHold` / `admissionActive` 会阻止不应该进行的派发。不要重发 `unknown` 任务；管理端可按 taskId 解除占用。旧任务表中没有 `admissionHold` 的 `unknown` 行按保守占用加载。
- 事件模式基于 DSH 0.3.0-rc.4 的 `observeEvent`；没有该接口的旧宿主自动回退轮询。`engines.dsh` 的宿主兼容范围未变。

### Added

- `auto` 发送策略和自动父任务选择；HTTP 和 MCP 的 `gateway_send` 默认都可以省略 `deliver`。
- 每个有活动任务的会话共享一条 `observeEvent` 订阅：先等 `ready`，必要时读取基线，合并初始化缓冲后再按 `seq` 增量处理。断线、序号缺口和 `session/disposed` 会重连并补基线，连续失败进入退避轮询，恢复后停止轮询。
- `/v1/me` 的 `features` 增加 `eventFeed` 和 `taskMonitor`。
- 准入限制与人工解除：`deliveryPending` / `admissionHold` 表示投递未确认；迟到的领取或入队证据可把 unknown 任务转为 `admissionActive`，后者按来源互斥。管理接口 `POST /api/session-gateway/admin/tasks/:taskId/release-admission` 可按任务解除占用。
- `lib/records.js`：连接和审计记录改为异步、可选的旁路；配置 `records: false`、模块缺失或写入失败都不影响登录、授权、派发、审批或任务逻辑。来源和令牌的请求统计单独随 `state.json` 持久化，不再从历史记录回填。

### Changed

- 任务状态统一到每会话一份共享状态和 reducer 规则；任务、游标、快照准入、审批归属与准入占用一起判定。任务表写入统一经过 `task-writer`，一批变动由 `commitBatch` 一次保存；保存失败后全局停写。
- 任务归属按 `user/message.source.rpcId` 匹配，并使用领取当时已开放的回合；不再要求源消息自带 `data.turn`，也不会借用未来回合。steer 仍需显式、仍有效的父回合，并保留来源、时间窗和每条 30 秒的独立回执截止确认。
- 重写任务监控：合并读取与超时取消、队列位置计算、任务结算和回执确认，去掉重复缓存、实时事件的第二套等待队列及整份会话状态深拷贝。`lib/task-monitor.js` 从 1521 行减至 802 行，`lib` 合计从 4885 行减至 4204 行；无新增第三方依赖。
- `wait=true` 和 SSE 由任务表变更通知唤醒；正常事件流不再每 2 秒重读完整会话。SSE 保留 15 秒心跳；旧宿主保留长期排队任务的低频补查，旧宿主共享读取和队列移动/取消识别保持可用。
- 界面提示、HTTP 与 MCP 的 `deliver` 说明、仓库及已安装的 Agent 技能、中英文 README 和 `docs/SPEC.md` 均已同步为 `auto` 语义。

### Fixed

- 任务创建先落盘 `preparing`，`prompt` 前转为 `confirming`；`prompt` 返回或抛错都不会覆盖已经由事件确认的运行、完成或失败状态。投递不确定时改用有界确认，过期后保留 `unknown` / `resend: false` 及准入占用，不自动重发；重启只恢复能够核实的结果。
- 审批只接管唯一正在运行且回合明确的本来源任务；决定前重新核对任务、父回合和日志代次。任务退出运行、归属变化、归属变成未知或审批历史失效时，旧 pending 审批会被关闭并交回人工，旧的一次性批准不会在新回合复用；审批决定保存失败时不会提前向宿主释放 `allowed-once`。
- 同一幂等键的并发请求只会派发一次并返回同一个 taskId；跨会话、发送方式或父任务不一致时返回 409。任务表批量写入使用候选状态验证状态迁移，异常保存会回滚内存并触发停写。
- 事件流处理补齐初始化缓冲、序号缺口、重连和取消：被明确取消的队列任务能正确结束，移动、重新入队和正常领取不会被误判为取消；重复 rpcId 采用首条有效候选；缺口未补齐前不把候选当作不可逆的完成回执。
- wait/SSE 在停写时立即结束等待，不再追加误导性的超时错误；停写期间不重试写入或继续派发。SSE、`wait=true` 的终态和正文与任务表保持一致。

验证：`node --test test/*.test.mjs`，179 项全部通过。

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

[0.4.0]: https://github.com/shallinta/dsh-session-gateway/releases/tag/v0.4.0
