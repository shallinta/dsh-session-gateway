# 任务状态与进度

> 目标架构见 [ADR 0001](adr/0001-single-reducer-atomic-commit.md)；本文描述当前实现，0.4.0 已按该 ADR 迁移。

这份说明约束几处并发写入的边界。新增读取路径或计时器前，先确认它属于哪一层，以及要守住哪条不变量。

## 宿主事件与插件记录

DSH 的会话事件是任务输入。`observeSession` 返回从零开始的连续快照，`observeEvent` 只推送注册后收到的事件。DSH 0.3.0-rc.4 在领取前写入 `turn/start`，随后把用户消息直接写入 `user/message`。网关按 `source.rpcId` 匹配请求，并在该处确定所属回合。助手消息自带回合号。

插件自身的 `connections.jsonl` 和 `audit.jsonl` 只供查看。可选的 `records.js` 异步写入这两个文件。请求统计随来源和令牌保存在 `state.json`，任务恢复依赖 `tasks.json` 和宿主事件。启动、授权、审批和结算均不读取插件记录。

## 分层

- `tasks.js` 只负责持久化任务表；`task-writer.js` 是网关实例唯一的写入入口，绑定 `stop()` 生命周期并执行状态迁移表。终态不能被改回活动状态，实例停止后写入直接失效。
- `task-monitor.js` 持有订阅、基线读取、取消计时器、steer 截止计时器和逐任务证据。它把快照交给 `task-progress.js` 判断，把实时事件归并进 tracker。
- `task-progress.js` 持有已采纳快照账本和 `reconcile()`、steer 回执结算。老的完整读取、降级轮询、订阅基线和独立确认都通过同一份账本判断先后。
- `task-evidence.js` 放纯规则：终态集合、文本提取、steer 回执的明确时间窗与 `parentTurn` 匹配。实时、回放、缓冲三条路径共用它。
- `gateway.js` 只处理授权、派发、HTTP 和生命周期。派发写入先过 `task-writer`，异步返回后先查 `dispatchEpoch` / `stopping`。

## 不变量

以下不变量为 0.4.0 的实现约束。

1. 终态不会被后续快照或实时事件改成非终态。实例 `stop()` 后，旧请求、旧 timer、旧确认回调不能持久化任务。
2. 快照按 `snapshotVersion` 和宿主事件末尾 `seq` 排序，`observedAt` 只负责 deadline。`acceptedAt` 用于区分“晚到的短旧快照”和“提交后发起的真实回滚”。同一进度的恢复基线可以提交。
   基线只在缓冲连续性验证通过后提交实际末尾 seq；只有权威完整基线能确认回滚。回滚成功后递增日志代次并更新 `floorVersion`，作废回滚前在途快照，清掉 turn、partialResult 等派生字段。普通短读只触发重新同步。
3. 任务一旦被确认快照推进到 running/completed，未追上确认的末尾 `seq` 前，空基线、取消计时器、滞后 assistant 文本都不能把它改回 queued 或缩短 `partialResult`。
4. 投递证据与任务状态分开保存。已收到的持久入队、已领取、有效 steer 回执在连接丢弃缓冲、重连、基线失败和独立补读失败后仍可核实；只有明确移除、领取或可信的新基线可以取代它。
5. 每个 steer 任务同一时刻最多一个截止确认读取；外层 deadline 到了会 abort 自己的读取。确认读取带自己的 abort；`readTimeoutMs` 到点清理 `inFlight` 并丢弃迟到结果。
6. prompt 调用前的 `deliveryPending` 会落盘。重启后只做一次有界复核：有证据就结算，明确异常收 failed，证据不足收 unknown 且 `resend:false`；不自动重发。
7. `dispatchEpoch` 在读取请求体前取得；每次 `await` 返回后重新校验生命周期和 writer token，失效的请求不得写任务表。`stop()` 同步取消 `unDispatched` 里的任务，然后再关闭 writer。
   writer 的 `open()` 返回不可复用的生命周期 token；任务创建先落盘 `preparing`，prompt 前转 `confirming`。关键写使用 checked 结果，磁盘写失败会回滚内存并阻止派发。
   重启恢复和订阅基线共用有界证据窗口：有有效入队、领取或回执证据就结算，否则按 unknown / resend:false 处理，不自动重发。

## 回归测试

除单条时序用例外，`test/task-progress-invariants.test.mjs` 用固定种子交错追加宿主事件、快照捕获和乱序交付，断言终态稳定、进度不回退、partialResult 不缩短；`test/task-writer.test.mjs` 约束写入入口的生命周期和终态规则。新增竞态修复时，至少补一条随机交错或相邻状态转换断言。

## ADR 0001 迁移状态

已迁移（0.4.0）：per-session `stateFor` 统一持有 `cursor`/`accepted`/`trackers`；监控游标走 `reduceCursor`，任务准入与结算走 `reduceTaskSnapshot`；`syncAll`、基线 `recordSnapshot`、实时 late admission 与审批失效都并入同一次 `commitBatch`；保存失败停写。旧的 `progressSeq`/`progressAt`/`deliveryCursor`、`pendingPatches`、`pendingSteerCompletions` 和后台写重试已删除。`session-reducer` 的全量影子路径只留在测试里作对照，不接生产。
