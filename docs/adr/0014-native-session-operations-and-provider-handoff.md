# ADR 0014 · 原生会话进阶操作、有界游标池与结构化交接

- **Status**: Revised
- **Scope**: `core/runtime/src/runtime/compaction/`、`core/runtime/src/runtime/session_ops/`、`core/runtime/src/storage/session_ops/`
- **Context**: 需提供克制的压缩、分叉、安全导入、只读子 Agent 轨迹与跨 Provider 切换，支持往返 `A → B → A` 增量恢复而不演变为重型工作流编排引擎。

## Decision & Invariants

- **活跃绑定与有界游标池**：`threads` 持有当前活跃绑定（部分唯一索引 `uq_threads_native_session` 强制未删除线程间 `(instance_id, native_session_id)` 唯一），`thread_session_cursors` 按有界上限（`MAX_THREAD_SESSION_CURSORS = 16`，超限淘汰最旧非活跃 `updated_at` 游标；`uq_thread_session_cursors_native_session` 强制驻留 `(instance_id, native_session_id)` 唯一）驻留各实例原生会话游标与已见轮次水位 `last_seen_turn_ordinal`；`continuation_identity` 严格精确匹配（`NULL` 仅匹配 `NULL`）。仅显式 `FreshStart` 重置、定时任务全新重置、超限淘汰或随线程 `ON DELETE CASCADE` 删除游标（工作区/Worktree 重绑绝不清理游标）。含分叉血缘、导入来源（`import_source_provider_id`/`imported_at`）及 `context_used_tokens`/`context_max_tokens`。`turns` 记 `kind`（`standard | compaction | imported`）、非空 `provider_id`/`instance_id` 与 `skills_json`；`turn_items` 记 `compaction`/`handoff`/`fork_notice`；`thread_context_handoffs` 存交接审计全文。
- **四态策略与结构化交接**：
  - `same_identity_resume`：同实例且 `continuation_identity` 未变，或同 Provider 且非空 `continuation_identity` 一致时，直接原生 `resume`（零交接）。
  - `delta_resume`：切回 `thread_session_cursors` 中持同 `instance_id`（或同 Provider + 同 `continuation_identity`）且身份未变的驻留 `native_session_id` 时，恢复原原生会话并仅补发水位之后的增量轮次。
  - `full_summary`：无匹配驻留游标或身份变更时，零 LLM 调用生成全量确定性摘要。
  - `fresh_start`：显式不带历史时删除目标实例游标并开启新原生会话。
  - **水位与纯命令延迟消费**：未投递的切换链（如 `A → B → A(未发送) → C → A`）保留 `A` 原有水位不提前推进；纯句首 `/command` 控制轮次延迟消费待发交接至下一实质轮次。
  - **预算、零转义落库与电文出口隔离**：按「首轮用户需求 → 末轮回复 → 其余由新到旧」在 **16,000 tokens** 或 **64 KiB UTF-8**（先到为准，受 `window - max(16k, 25% * window)` 保护，默认窗口 `128,000`；单消息 `6 KiB`、单工具摘要 `512 B`）构造 `<earlier_conversation>` 文本（附防注入边界与省略轮次计数），纳入非空 `completed`/`interrupted`/`failed` 轮次及 `[Referenced skills: name (path)]` 注脚；落库正文零 `\u{2060}`。正文经可选 `TurnInput.handoff_context` 独立传递，绝不改写 `TurnInput.prompt` 或系统提示词；仅在电文出口局部转义（Antigravity `/\u{2060}`，保留路径与 `</tag>`；Codex `$\u{2060}`，保留 `$100`）；`/compact` 与待发交接互锁。
- **压缩、分叉与安全导入**：
  - 压缩：超时 `180 s`、中断看护 `15 s`、排队上限 `1`、纳入退出屏障；用量约 `85%` 非阻断轻提示；`starting`、`promoting`、`queued` 与 `active` 全生命周期支持原子取消（`starting`/`promoting` 持 `CancellationToken`，经 `ThreadSnapshot.compactionStarting` 与 `CompactionStateUpdated` 同步投影避免启动空窗误发）。
  - 分叉：整线程分叉须处于无活跃轮次与压缩的稳定态；基于已终结历史轮次的分叉（`up_to_turn_id`）允许在后续普通轮次进行中执行，按 `up_to_turn_ordinal` 严格截断至该历史轮次边界（压缩进行中/排队或存在待处理交互请求期间仍阻断；原生超时 `30 s`；新建 Worktree 遵守 ADR 0011 `120 s` 总预算与原子回滚）；零修改工作区磁盘文件。
  - 安全导入：过滤子 Agent/Worktree/侧链（分页 `100`、总上限 `500`、预读 `16` 行 / `64 KiB`、单文件 `5 s` / 总 `30 s`；导最近 `200` 轮 / `4 MiB`）；按活跃绑定与驻留游标双重去重，检出活锁拒抢占并提供克隆导入；保留来源 `read_only` 与 `auto_edit`，仅将 `full_access` 钳制为 `ask` 并标记 `permission_clamped`。
- **子 Agent 内嵌有界轨迹**：归入父轮次 `TurnItem::SubagentSummary`（`128` 项 / 单项 `64 KiB` / 总 `256 KiB`）；父时间线仅渲单行摘要，活跃与已结束项汇聚至输入区状态胶囊（上限 `32` 项，运行态与完结态均显示对应计数、结果摘要与耗时），支持在右侧打开可关闭的只读子 Agent 目录页签与单项详情页签（详情页签上限 `8` 个）。子 Agent 进入终态时同步结算其未完成的 `trace_items`。仅底层协议原生支持单个取消（如 Claude/Codex/OpenCode 2.x 且具可寻址原生 ID）时提供停止按钮；审批/问答冒泡父线程；存在活跃子 Agent 时空闲回收器禁释底层 CLI，父轮次终结/取消/重启对账统一收敛。
- **轻量侧聊线程隔离**：划词「在侧聊中提问」创建的侧聊线程通过 `threads.side_chat_parent_thread_id` 归属父线程，仅在右侧面板可关闭页签中承载（上限 `8` 个），继承父线程执行根目录、Provider 实例与初始权限模式，允许用户自由切换权限模式（包括运行期 `apply_on_next_turn`），复用主线程交互槽（按 `threadId` 刷新快照）、失败重试、已落库子线程草稿持久化及附件/`@` 引用能力，待审批状态经右侧页签徽标与系统通知提醒且不污染主列表未读态；仍排除于主列表、归档、自动归档与全局检索之外，禁止嵌套侧聊与新建 Worktree，随父线程硬删除级联终止并清理。

## Rejected & Trade-offs

- **Rejected**: 无界历史绑定表；Codex `thread/inject_items`；4 平面 8 态独立 `thread_subagents`/`thread_subagent_items` 表与旁路 `subagentUpdated`；向数据库或 `TurnInput.prompt` 写入转义符。
- **Trade-off**: 超出 `MAX_THREAD_SESSION_CURSORS`（`16`）最旧非活跃游标会被淘汰，再次切回时自动退回 `full_summary`；极长子 Agent 轨迹受单项与总字节上限约束。
