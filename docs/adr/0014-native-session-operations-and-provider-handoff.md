# ADR 0014 · 原生会话进阶操作、单活跃绑定与单向交接

- **Status**: Revised
- **Scope**: `core/runtime/src/runtime/compaction/`、`core/runtime/src/runtime/session_ops/`、`core/runtime/src/storage/session_ops/`
- **Context**: 需提供克制的压缩、分叉、安全导入、只读子 Agent 轨迹与跨 Provider 切换，避免演变为重型工作流编排引擎。

## Decision & Invariants

- **单活跃绑定**：`threads` 仅持当前唯一活跃绑定（部分唯一索引 `uq_threads_native_session` 强制未删除线程间 `(instance_id, native_session_id)` 唯一），含分叉血缘、导入来源（`import_source_provider_id`/`imported_at`）及 `context_used_tokens`/`context_max_tokens`。`turns` 记 `kind`（`standard | compaction | imported`）与非空 `provider_id`/`instance_id`；`turn_items` 记 `compaction`/`handoff`/`fork_notice`；`thread_context_handoffs` 存交接审计全文。
- **单向确定性交接**：同 Provider 且 `continuation_identity` 一致直接原生 `resume`。切换不同实例一律走零 LLM 调用单向交接：按「首轮用户需求 → 末轮回复 → 其余由新到旧」在 **16,000 tokens** 或 **64 KiB UTF-8**（先到为准，受 `window - max(16k, 25% * window)` 保护，默认窗口 `128,000`；单消息 `6 KiB`、单工具摘要 `512 B`）构造 `<earlier_conversation>` 前导（附防注入边界与省略轮次计数），投递后落 `carried_text`；`/compact` 与待发交接互锁。
- **压缩、分叉与安全导入**：
  - 压缩：超时 `180 s`、中断看护 `15 s`、排队上限 `1`、纳入退出屏障；用量约 `85%` 非阻断轻提示。
  - 分叉：整线程分叉须处于无活跃轮次与压缩的稳定态；基于已终结历史轮次的分叉（`up_to_turn_id`）允许在后续普通轮次进行中执行，按 `up_to_turn_ordinal` 严格截断至该历史轮次边界（压缩进行中/排队或存在待处理交互请求期间仍阻断；原生超时 `30 s`；新建 Worktree 遵守 ADR 0011 `120 s` 总预算与原子回滚）；零修改工作区磁盘文件。
  - 安全导入：过滤子 Agent/Worktree/侧链（分页 `100`、总上限 `500`、预读 `16` 行 / `64 KiB`、单文件 `5 s` / 总 `30 s`；导最近 `200` 轮 / `4 MiB`）；按活跃绑定去重，检出活锁拒抢占并提供克隆导入，权限钳制为默认/询问。
- **子 Agent 内嵌有界轨迹**：归入父轮次 `TurnItem::SubagentSummary`（`128` 项 / 单项 `64 KiB` / 总 `256 KiB`）；父时间线仅渲单行摘要，活跃与已结束项汇聚至输入区状态胶囊（上限 `32` 项，运行态与完结态均显示对应计数、结果摘要与耗时），支持在右侧打开可关闭的只读子 Agent 目录页签与单项详情页签（详情页签上限 `8` 个）。子 Agent 进入终态时同步结算其未完成的 `trace_items`。仅底层协议原生支持单个取消（如 Claude/Codex/OpenCode 2.x 且具可寻址原生 ID）时提供停止按钮；审批/问答冒泡父线程；存在活跃子 Agent 时空闲回收器禁释底层 CLI，父轮次终结/取消/重启对账统一收敛。
- **只读侧聊线程隔离**：划词「在侧聊中提问」创建的侧聊线程通过 `threads.side_chat_parent_thread_id` 归属父线程，仅在右侧面板可关闭页签中承载（上限 `8` 个），继承父线程执行根目录与 Provider 实例，默认强制 `PermissionMode::ReadOnly`（不抢占父线程写租约、不捕获 Git 工作区检查点），排除于主列表、归档、自动归档与全局检索之外；禁止嵌套侧聊与新建 Worktree，随父线程硬删除级联终止并清理。

## Rejected & Trade-offs

- **Rejected**: `thread_session_bindings` 64 条历史绑定乒乓回切；Codex `thread/inject_items`；4 平面 8 态独立 `thread_subagents`/`thread_subagent_items` 表与旁路 `subagentUpdated`。
- **Trade-off**: 切离后切回走全新单向交接而非增量补齐；极长子 Agent 轨迹受单项与总字节上限约束。
