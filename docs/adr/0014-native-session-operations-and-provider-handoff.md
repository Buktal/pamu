# 原生会话进阶操作、单活跃绑定与单向确定性交接

状态：已修订

## 背景

针对五家原生集成 Provider 与通用 ACP，需提供克制的会话进阶控制——上下文压缩、基础分叉、安全导入、只读子 Agent 轨迹查看与跨 Provider 单向交接，避免过度设计为工作流编排引擎。

## 决策

- **单活跃原生会话绑定**：`threads` 表仅维护当前唯一活跃绑定（部分唯一索引强制 `(instance_id, native_session)` 在未删除线程间全局唯一），记录分叉血缘（`forked_from_thread_id`、`forked_from_turn_id`、`forked_from_turn_ordinal`）、导入来源（`import_source_provider`、`imported_at`，无冗余 `imported_from_native`）及上下文用量（原生 `INTEGER` 列 `context_used_tokens`、`context_max_tokens`）。`turns` 记录 `turn_kind`（`standard` / `compaction` / `imported`）与 `instance_id` / `provider`；`turn_items` 记录 `compaction`、`handoff`、`fork_notice`；`thread_context_handoffs` 存单向交接审计全文（单一 `status`）。不设 `thread_session_bindings` 64 条历史绑定表、`delta_since_last_seen` 乒乓回切、Codex `thread/inject_items` 注入或独立 `thread_subagents` / `thread_subagent_items` 表。
- **单向确定性文本交接**：同 Provider 且 `continuation_identity` 一致时直接原生 `resume`。切换至不同 Provider 实例（含切回曾用 Provider）一律走零额外 LLM 调用的单向文本交接：下轮发送按「首轮用户原始需求 → 末轮回复 → 其余轮次由新到旧」在 **16,000 tokens** 或 **64 KiB UTF-8**（先到为准，受 `window - max(16k, 25% * window)` 保护，未知默认窗口 `128,000`，单消息 **6 KiB**、单工具摘要 **512 B**）内裁剪构造 `<earlier_conversation>` 前导文本（附防提示词注入边界声明与省略轮次计数），投递后落库 `thread_context_handoffs.carried_text`；`/compact` 与待发交接互锁防误消费。
- **能力矩阵、压缩、分叉与安全导入**：
  - `core/provider-api/` 维护诚实 `ProviderCapabilities` 并单源导出至 `@pamu/contracts`（同步单源默认强调色）；Antigravity 与通用 ACP 按 `initialize` 握手动态开放（支持单选权限映射问答并禁用自由文本框，同时支持标准表单多题/多选/文本问答），不伪造不支持能力。
  - **上下文压缩**：`/compact` 超时 **180 秒**、中断看护 **15 秒**、活跃期最多排队 **1 条**、纳入 ADR 0017 退出屏障；用量约 **85%** 时给出非阻断轻提示。
  - **基础分叉**：仅允许对最新稳定态或已终结历史轮次分叉（原生超时 **30 秒**；可选新建受管 Worktree 遵守 ADR 0011 **120 秒**总预算，失败原子回滚）；绝不修改工作区磁盘文件（文件回退统一走 ADR 0012）。
  - **安全导入**：扫描过滤子 Agent、Worktree 与侧链（单页 **100 条**、总上限 **500 条**、预读 **16 行 / 64 KiB**、单文件 **5 秒** / 总扫描 **30 秒**；单次导入最近 **200 轮 / 4 MiB**）；按未删除线程活跃绑定去重，检测外部 CLI 活锁拒抢占并提供克隆副本导入路径，权限模式钳制为工作区默认/询问模式；不与已废除 1 GiB 硬配额绑定（ADR 0005）。
- **子 Agent 单行摘要与右侧只读页签**：不设 4 平面 8 态独立状态机、独立子表或旁路 `subagentUpdated` 监听。底层子 Agent 归并至父轮次 `TurnItem::SubagentSummary`；`has_detailed_stream = true` 时将 `SubagentItemDelta` 折叠存为内嵌有界只读轨迹（声明条目数与单条/总字节硬上界，随 `turn_items` 持久化跨重启可查），仅上报摘要者诚实展示摘要态。父时间线仅渲染单行摘要，活跃项汇聚至输入区上方状态胶囊；点击在右侧工作区面板打开可关闭只读详情页签（复用主时间线渲染能力）。仅在底层协议原生支持单个子 Agent 取消（如 Claude Code、Codex、OpenCode 2.x 且具可寻址原生子任务标识）时提供停止控制，其余保持只读。子 Agent 审批/问答照常冒泡至父线程；存在未终结子 Agent 时空闲回收器不得释放底层 CLI 进程，并在父轮次终结、取消或崩溃重启对账时统一收敛。

## 权衡

- **收益**：消除数千行高耦合状态机与 3 张复杂表；保留主时间线清爽与右侧独立审阅轨迹；零额外摘要模型费用，保持与底层 CLI 解耦。
- **代价**：跨 Provider 来回切换后切回走全新单向交接而非增量补齐离开期间对话；极长子 Agent 轨迹受单轮次项字节与条目上界约束。
