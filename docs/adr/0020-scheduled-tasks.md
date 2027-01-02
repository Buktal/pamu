# ADR 0020 · 本地定时任务与零轮询调度

- **Status**: Accepted
- **Scope**: `core/runtime/src/scheduled_tasks/`、`core/runtime/src/storage/`、`apps/desktop/src-tauri/src/lifecycle/`、`apps/desktop/ui/features/schedules/`
- **Context**: 本地周期巡检、日报汇总与变更预检需无人值守定时触发，同时保持主输入框斜杠命令、技能与工作区引用的完整表达力，避免独立后台进程、第二数据库、休眠假唤醒或写租约死锁。

## Decision & Invariants

### 同进程子系统与单基线存储

- `ScheduledTaskService` 作为 `RuntimeServices` 第 8 个同级子系统与 `agent.sqlite3` 共存，零独立调度子进程、零第二 SQLite 库。
- `agent.sqlite3` 维护 `scheduled_tasks`（将 `schedule_kind` 与 `worktree_mode` 提升为显式受约束列，与 `schedule_json`/`worktree_config_json` 并存）与 `scheduled_task_runs` 两张 `STRICT` 表（单一基线共 18 表，见 ADR 0003）；保存 Lexical 结构化 `rich_prompt_json` 与 `references_json`，完整保留 `/` 命令、`$` 技能与 `@` 工作区引用。
- 启动对账将残留 `running` 的 `scheduled_task_runs` 结算为 `interrupted`，同步回填所属任务 `last_run_status`。
- 绑定工作区迁移/合并时重归属 `scheduled_tasks`；空工作区驱逐保护持有定时任务的工作区，但用户显式确认移除非空工作区时支持原子级联清理（先中断在途任务，再级联删除数据库记录与线程附件，绝不触碰本地磁盘源码与受管 Worktree 目录，且 `usage_records` 自动 `SET NULL` 保留用量统计）。

### 结构化调度与 `jiff` 时区语义

- `TaskSchedule` 判别联合复用既有 `jiff` 依赖，支持三类触发：
  - `Once { run_at_ms }`：校验未来单次触发，计划执行完成后转为 `completed` 并停用（保留记录与对话链接）；手动试跑不消耗待触发计划。
  - `Interval { every_ms, anchor_ms }`：`every_ms >= 60 s`，基于 `anchor_ms` 整数步进消除累计漂移。
  - `FixedTime { hour, minute, weekdays, timezone }`：按 ISO 星期（`1..=7`）与时刻经 `jiff::Zoned` 精确解析夏令时空档与折叠，支持 `None` 跟随系统本地时区或锁定指定 IANA 时区。

### 零轮询唤醒、宽限与前置检查

- 宿主驱动主循环基于 `tokio::select!` 监听 `shutdown.cancelled()`、`Notify`（增改删/启停/手动触发即时唤醒）与 `sleep_until(next_due_instant)`，辅以 `30 s` 轻量墙钟跳变与时区变更检测，空闲态零 SQLite 查询。
- 系统休眠唤醒（墙钟跳变超过单调时钟 `30 s`）触发 `15 s` 稳定门禁（`SCHEDULED_TASK_WAKE_SETTLE_MS`），避免瞬态唤醒冻结半启动子进程。
- 迟到 `<= 15 min`（`SCHEDULED_TASK_MISFIRE_GRACE_MS`）单次补跑；`> 15 min` 记 `Skipped(MissedWindow)` 并推进下一未来时槽。
- 可选 `gate_command` 经 `pamu-platform` `ManagedChild`（关 `stdin`、`60 s` 超时、`8 KiB` 输出上界、脱敏）在目标执行根目录运行；退出码 `0` 才启动智能体轮次，非 `0` 记 `Skipped(GateExitNonZero)` 且零 Token 消耗。

### 三种会话归属与受管 Worktree 协同

- `fresh_session`（默认）：固定复用同一条线程展示历史，但每次触发清空 `native_session_id` 与上下文计数并断开空闲连接，保持恒定上下文成本且不刷屏侧栏。
- `new_thread`：每次运行新建独立线程并锁定任务标题。
- `continue_thread`：在同一线程内连续追问；若目标线程繁忙则记 `Skipped(ThreadBusy)`；绑定线程归档或硬删时在同一 SQLite 事务内暂停并解绑任务。
- `NewWorktree` 模式遵循工作区 `auto_run_worktree_setup` 偏好（不再经 SHA-256 摘要门禁）；临时受管 Worktree 初始化钩子使用独立超时 `SCHEDULED_TASK_WORKTREE_SETUP_TIMEOUT_MS`（`120 s`，不与 `60 s` 前置检查超时共享）并在失败时保留退出码与脱敏输出；轮次结束后自动回收零脏改动且零新提交的临时 Worktree。

### 显式资源上界

- `MAX_SCHEDULED_TASKS = 100`（`BEGIN IMMEDIATE` 事务内校验）。
- `MAX_RUNS_PER_SCHEDULED_TASK = 100`、`SCHEDULED_TASK_RUN_RETENTION_DAYS = 90`（插入时同事务按数量与保留期裁剪）。
- 移除全局并发派发硬上限信号量（原 `MAX_CONCURRENT_SCHEDULED_DISPATCHES = 3`），避免单工作区等待阻塞其他工作区任务；保留 `MIN_SCHEDULE_INTERVAL_MS = 60_000`。
- `SCHEDULED_TASK_GATE_TIMEOUT_MS = 60_000`、`SCHEDULED_TASK_WORKTREE_SETUP_TIMEOUT_MS = 120_000`、`SCHEDULED_TASK_GATE_OUTPUT_MAX_BYTES = 8_192`。
- `MAX_SCHEDULED_TASK_TITLE_CHARS = 120`、`MAX_SCHEDULED_TASK_PROMPT_BYTES = 262_144`、`MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS = 2_048`。
- `KeepAwake` 仅覆盖真正活跃执行期；`active_scheduled_pre_turns` 不再触发退出或更新确认弹窗。

## Rejected & Trade-offs

- **Rejected**: 独立调度子进程与第二 SQLite 数据库；纯文本 `<textarea>` 降级表单（无法使用 `/`、`$`、`@`）；开放本地 HTTP/TCP 监听端口。
- **Trade-off**: 仅在 Pamu 进程存活期间（含最小化至系统托盘）触发调度；未启用关闭到托盘时，Windows/Linux 列表页条件提示关闭窗口后任务将停止运行。
