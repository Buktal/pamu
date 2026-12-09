# 原生会话进阶操作、多绑定存储与跨 Provider 上下文交接

状态：已接受（衔接 ADR 0002、ADR 0004、ADR 0005、ADR 0011、ADR 0012 与 ADR 0017）

Pamu 对五家原生集成 Provider（Claude Code、Codex、OpenCode 2.x、Pi、Google Antigravity）与通用 ACP 原生会话提供完整的会话进阶控制，覆盖上下文压缩、即时原生分叉、原生会话安全导入、原生子 Agent 只读投影与同线程跨 Provider 切换及确定性上下文交接。

因此确立以下五项跨层架构决策：

- **一对多历史原生会话绑定持久化**：
  - `agent.sqlite3` 的 `threads` 表记录分叉血缘（`forked_from_thread_id`、`forked_from_turn_id`、`forked_from_turn_ordinal`）、导入源（`import_source_provider`、`imported_at`）、当前活跃绑定引用（`active_binding_id`）及上下文用量状态（`context_used_tokens`、`context_max_tokens`、`context_usage_pending`），保留 `native_session` 作为当前活跃绑定的冗余快照以维持既有读取路径零额外联表；
  - `thread_session_bindings` 表维护单线程一对多历史原生会话绑定，通过唯一索引强制 `(instance_id, native_session)` 在所有未删除线程间全局唯一归属，施加单线程至多一条 `is_active = 1` 约束（同实例回切原地激活复用不新增行）；
  - `turns` 表记录 `turn_kind`（`standard` / `compaction` / `imported`）与执行归属（`instance_id`、`provider`），`turn_items` 引入 `compaction`、`handoff`、`fork_notice`、`subagent_summary` 四类结构化生命周期项；
  - `thread_context_handoffs`、`thread_subagents` 与 `thread_subagent_items` 表独立承载交接审计全文与只读子 Agent 轨迹。
- **同线程跨 Provider 切换、确定性预算交接与增量回切**：
  - 线程切换 Provider 实例时保留历史绑定并恢复原实例已失效线程的可写执行能力；切换采用两步延迟生效（先在界面形成待定切换预览，发送下一轮消息时原子提交），按五态路由处理：
    - 目标与当前同 Provider 且 `continuation_identity` 一致时，直接免交接 `resume`；
    - 切回曾服务过本线程的历史 Provider 实例时，原地激活既有绑定并仅补充离开期间的 `delta_since_last_seen` 增量对话（允许用户显式改选全新开始）；
    - 首次切入新 Provider 且携带上下文时，采用零额外 LLM 调用的确定性预算构造器，按「首轮用户原始需求 -> 末轮回复 -> 其余轮次由新到旧」裁剪并附防提示词注入边界声明；
    - 投递采用双轨协议：支持原生历史注入的 Provider（如 Codex `thread/inject_items`）走两阶段状态机（`pending -> injected` 防重，返回未实现时静默降级，超时或断连不确定送达时禁止自动重注），其余降级为首轮前导 `<earlier_conversation>` 文本；`/compact` 维护指令设 `deferInline` 互锁绝不误消费待发交接；交接全文落库 `thread_context_handoffs.carried_text` 供时间线核验。
- **诚实能力矩阵、即时原生线程分叉与双重去重安全导入**：
  - 在零业务依赖的 `core/provider-api/` 中扩展 `ProviderCapabilities`（`compact`、`compact_custom_instructions`、`fork_session`、`fork_at_turn`、`list_native_sessions`、`subagents`、`subagent_cancel`、`inject_history`、`context_usage`），为五家原生集成设置诚实静态基线，Antigravity 与通用 ACP 则依据 `initialize` 握手与宣告命令动态开放；
  - **即时原生分叉**：仅允许对最新稳定态或已终结历史轮次分叉（跨 Provider 历史段按该轮记录的 `instance_id` 定位原绑定实例）；支持在当前执行根目录或新建受管 Worktree（ADR 0011）中分叉，任一步失败原子回滚新建 Worktree 与半成品线程；分叉绝不修改磁盘文件（文件回退统一走 ADR 0012 工作区检查点）；
  - **安全原生会话导入**：扫描过滤子 Agent、Worktree 与侧链记录；导入前通过活跃绑定与 `thread_session_bindings` 历史表双重查重，重复导入收敛定位到原线程；检测外部 CLI 进程活锁（如 Claude `~/.claude/sessions/<pid>.json`）拒绝直接抢占并提供克隆副本导入的安全回退路径；权限模式强制钳制为工作区默认/询问模式（绝不继承外部 `full_access`）；导入历史仅写精简只读记录并纳入 ADR 0005 的 1 GiB 配额，绝不改动工作区文件或伪造检查点，导入后继续对话直接原生 `resume`。
- **原生子 Agent 只读投影、父轮次级联收尾与进程保活**：
  - 仅投影底层 Provider 原生派生的子 Agent（不做自建 MCP 委派，亦不读取私有磁盘数据库绕过协议能力声明）；
  - 统一 8 态生命周期（`pending` / `running` / `waiting` / `idle` / `completed` / `failed` / `cancelled` / `interrupted`），其中 `idle` 允许被父 Agent 再次唤醒，并在父轮次终结、取消或崩溃重启对账时原子级联收敛；
  - 只要线程存在 `pending` / `running` / `waiting` 状态子 Agent，运行时空闲回收器不得提前释放该线程底层 CLI 进程；子 Agent 发起的工具审批或问答复用既有交互通道冒泡至父线程并附 `subagent_origin` 来源元数据，前端在父时间线以单行摘要呈现并在右侧面板提供聚合式只读视图。
- **显形容量与执行上界**：
  - 上下文交接预算：**16,000 tokens** 或 **64 KiB UTF-8**（先到为准，受 `window - max(16k, 25% * window)` 保护，未知默认窗口 `128,000`）；单消息 **6 KiB**；单工具摘要 **512 B**：超限按锚定首末轮由新到旧截断并记录 `omitted_turn_count`；
  - 原生会话扫描与分页：单页 **100 条**、总上限 **500 条**；元数据预读 **16 行 / 64 KiB**；单文件 **5 秒** / 总扫描 **30 秒**超时：达上限或超时即返回已扫结果并置 `truncated: true`；
  - 单导入会话历史还原：最近 **200 轮** / 总文本 **4 MiB**（计入 ADR 0005 1 GiB 配额）：超限截断更早轮次并标注截断标记，超配额拒绝写入；
  - 上下文压缩：执行超时 **180 秒**（**15 秒**中断看护）、活跃轮次期间排队上限 **1 条**、纳入 `RuntimeExitSummary.active_compactions` 退出屏障（ADR 0017）：超时终止并标失败，重复排队拒收，退出或更新重启前拦截确认；
  - 线程分叉与历史绑定：原生分叉超时 **30 秒**（含新建 Worktree 遵守 ADR 0011 **120 秒**总预算）；单线程 `thread_session_bindings` 上限 **64 条**：失败原子回滚，绑定超 64 条按最旧非活跃绑定 FIFO 淘汰且同实例回切原地复用不递增；
  - 子 Agent 状态与详情：单线程持久化上限 **128 个**详情、单子 Agent 轨迹上限 **500 项**（单条输出沿用 ADR 0004 **64 KiB**）、前端详情 LRU 缓存 **16 个**已结束子 Agent：超 128 个按最早已终结子 Agent FIFO 裁剪明细并保留计数，超 500 项淘汰最旧过程项，超 16 个前端 LRU 淘汰按需重载。

## 权衡与后果

- 严守能力诚实声明与单向依赖边界（`core/provider-api/` 零业务导入、跨语言契约由 Rust 单源生成至 `@pamu/contracts`），使五家原生集成与通用 ACP 可在不互相耦合的前提下各自按真实协议演进；代价是不支持原生分叉或列举的通用 ACP Agent 无法模拟生成伪造的分叉或导入体验，界面须向用户说明原因。
- 跨 Provider 切换选用零额外 LLM 成本的确定性预算交接而非隐藏摘要模型调用，消除了额外计费、延迟不确定性与摘要幻觉风险，并允许用户核验完整交接原文；代价是超长对话会按预算裁剪中段历史，但在回切曾服务过本线程的旧实例时仍能直接原生续接并仅补充增量。
- 严格禁止分叉与导入隐式修改工作区磁盘文件，将对话历史控制与代码文件恢复职责彻底解耦，避免意外覆盖未提交改动；需要回退文件时统一经 ADR 0012 可预览、可回滚的工作区检查点事务完成。
