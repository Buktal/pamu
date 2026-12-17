# 原生会话进阶操作、单活跃绑定与单向确定性交接

状态：已修订（废除 64 条历史绑定乒乓增量回切、Codex 历史注入与独立 4 平面子 Agent 持久化表，收敛为单活跃绑定、单向确定性文本交接与父时间线单行摘要 + 右侧只读子轨迹页签，对支持原生取消的 Provider 保留停止控制）

Pamu 对五家原生集成 Provider（Claude Code、Codex、OpenCode 2.x、Pi、Google Antigravity）与通用 ACP 原生会话提供精炼克制的会话控制，聚焦上下文压缩（含高占用提醒）、基础原生分叉、原生会话安全导入、父时间线单行摘要联动右侧只读详情页签的子 Agent 轨迹视图（对原生支持取消的 Provider 提供停止控制）与清晰透明的单向跨 Provider 文本交接。

因此确立以下四项跨层架构决策：

- **单活跃原生会话绑定持久化（废除多绑定乒乓表与独立子 Agent 表）**：
  - `agent.sqlite3` 的 `threads` 表仅维护当前唯一活跃原生会话绑定（通过部分唯一索引强制 `(instance_id, native_session)` 在所有未删除线程间全局唯一归属），并记录分叉血缘（`forked_from_thread_id`、`forked_from_turn_id`、`forked_from_turn_ordinal`）、导入来源（`import_source_provider`、`imported_at`，1.0 单基线同步移除冗余布尔列 `imported_from_native`）及上下文用量状态（原生 `INTEGER` 列 `context_used_tokens`、`context_max_tokens`）；
  - `turns` 表记录 `turn_kind`（`standard` / `compaction` / `imported`）与执行归属（`instance_id`、`provider`），`turn_items` 记录 `compaction`、`handoff`、`fork_notice` 等生命周期项，`thread_context_handoffs` 表保留每次单向交接审计全文（1.0 单基线将 `delivery_mode` + `delivery_status` 收敛为单一 `status`）；
  - **彻底删除** `thread_session_bindings` 64 条历史绑定表、`delta_since_last_seen` 乒乓回切状态机、Codex 私有 `thread/inject_items` 历史注入，以及 `thread_subagents` / `thread_subagent_items` 两张独立子 Agent 持久化表。
- **同线程跨 Provider 切换与单向确定性文本交接**：
  - 目标与当前同 Provider 且 `continuation_identity` 一致时，直接原生 `resume`；
  - 切换至不同 Provider 实例（包括从另一家再切回曾用 Provider）时，一律走零额外 LLM 调用、无隐藏私有协议注入的**单向确定性文本交接**：在下一轮发送时按「首轮用户原始需求 -> 末轮回复 -> 其余轮次由新到旧」在 **16,000 tokens** 或 **64 KiB UTF-8**（先到为准，受 `window - max(16k, 25% * window)` 保护，未知默认窗口 `128,000`，单消息 **6 KiB**、单工具摘要 **512 B**）预算内裁剪构造 `<earlier_conversation>` 前导文本（附防提示词注入边界声明与省略轮次计数），投递后落库 `thread_context_handoffs.carried_text` 供时间线展开核验；`/compact` 维护指令设互锁绝不误消费待发交接。
- **诚实能力矩阵、上下文压缩（含约 85% 提醒）、基础分叉与安全导入**：
  - 在零业务依赖的 `core/provider-api/` 维护 `ProviderCapabilities` 诚实能力声明并单源导出至 `@pamu/contracts` 供前端消费（同步单源提供默认强调色，消除前端手写镜像漂移；Antigravity 与通用 ACP 按 `initialize` 握手动态开放，支持单选权限映射问答并禁用自由文本框，同时支持标准表单的多题、多选与文本问答），不向不支持能力的通道伪造分叉或导入体验；
  - **上下文压缩**：保留 `/compact`（执行超时 **180 秒**、**15 秒**中断看护、活跃轮次期间最多排队 **1 条**、纳入 ADR 0017 退出屏障），并补充上下文用量达到约 **85%** 时的非阻断轻提示入口；
  - **基础分叉**：仅允许对最新稳定态或已终结历史轮次分叉（原生分叉超时 **30 秒**，可选新建受管 Worktree 遵守 ADR 0011 **120 秒**总预算，失败原子回滚）；分叉**绝不修改工作区磁盘文件**（文件回退统一走 ADR 0012 工作区检查点）；
  - **安全原生会话导入**：扫描过滤子 Agent、Worktree 与侧链记录（单页 **100 条**、总上限 **500 条**、元数据预读 **16 行 / 64 KiB**、单文件 **5 秒** / 总扫描 **30 秒**超时；单次导入最近 **200 轮** / **4 MiB**）；导入前按未删除线程当前活跃绑定去重收敛，检测外部 CLI 进程活锁拒绝直接抢占并提供克隆副本导入路径，权限模式强制钳制为工作区默认/询问模式；**彻底解除与已废除的 1 GiB 硬配额的绑定**（ADR 0005）。
- **子 Agent 收敛为单行摘要与右侧只读详情页签（无独立子表与 4 平面状态机）**：
  - 维持废除 4 平面 8 态独立子 Agent 状态机、独立持久化表（`thread_subagents` / `thread_subagent_items`）及旁路 `subagentUpdated` 监听；底层 Provider 原生派生的子 Agent 直接归并至父轮次 `TurnItem::SubagentSummary`，对支持明细流的 Provider（`has_detailed_stream = true`）将既有 `SubagentItemDelta` 折叠保存为内嵌于该轮次项的有界只读轨迹列表（声明单子 Agent 条目数与单条/总字节硬上界，随 `turn_items` 持久化并经跨重启可查），对仅上报摘要的 Provider 诚实标记并展示摘要态而不伪造轨迹；
  - 前端在父时间线内仅渲染单行子 Agent 摘要（不再行内展开卡片），并将活跃子 Agent 汇聚至输入区上方状态胶囊；点击摘要或状态胶囊可在右侧工作区面板中打开可关闭的只读子 Agent 详情页签（复用主时间线 Markdown、代码、思考与工具渲染能力，与 Files / Changes 共存切换）；仅当底层协议原生支持单个子 Agent 取消（如 Claude Code、Codex、OpenCode 2.x 且具备可寻址原生子任务标识）时提供单独停止控制，其余保持只读；
  - 子 Agent 执行中发起的审批或问答照常经既有交互通道冒泡至父线程响应；只要存在未终结子 Agent 活跃项，运行时空闲回收器不得提前释放该线程底层 CLI 进程，并在父轮次终结、取消或崩溃重启对账时统一收敛。

## 权衡与后果

- 放弃多绑定乒乓增量回切、Codex 历史注入与独立 4 平面子 Agent 持久化表后，一次性消除了数千行高耦合状态机代码与 3 张高复杂 SQLite 表，避免将聚合外部 CLI 的多工作台误做成工作流编排引擎；将有界只读子轨迹直接内嵌于 `TurnItem::SubagentSummary` 既保留单表简洁性，又满足主时间线清爽单行与右侧独立分栏审阅子 Agent 过程的体验需求；代价是跨 Provider 来回切换后再次切回时以全新单向交接启动而非增量补齐离开期间对话，且极长子 Agent 轨迹受单轮次项字节与条目上界约束。
- 单向确定性文本交接与严格不改磁盘文件的分叉策略保持与底层 CLI 完全解耦、零额外摘要模型费用，并将文件级回退职责彻底收敛于 ADR 0012 工作区检查点。
