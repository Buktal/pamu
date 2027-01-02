# ADR 0006 · 轮次附件受管存储、权限模式与并发执行边界

- **Status**: Revised
- **Scope**: `core/runtime/src/attachments/`、`core/runtime/src/runtime/`、`apps/desktop/ui/features/threads/`
- **Context**: 须兑现附件取消/重试/回收、`read_only` 硬不可写、同执行根目录多线程自由并发、零阻断高频交互与全仓单输入编辑器内核。

## Decision & Invariants

- **两阶段受管附件**：选择/拖放/粘贴/超长剪贴板文本（`>= 32 KiB`，支持 `Shift+Mod+V` 纯文本绕过与超长附件「展开为正文」，内联粘贴/展开上限 `MAX_INLINE_EXPAND_TEXT_BYTES = 128 KiB`）异步写入 `attachments/staged/pending-*`（支持取消与重试；启动及周期清 `1 h` 残片与 `24 h` 未认领）。单次 `<= 32` 个且合计 `<= 50 MiB`（低上限 Provider 提前提示并降级路径传递）。提交或追问入队时即认领至 `attachments/<thread_id>/`（追问期免受 `24 h` 未认领清理，更新移除、移出队列或删线程时清理磁盘文件），SQLite 仅存元数据，随线程硬删清理。
- **四档互斥权限（1+3）**：`PermissionMode` 为 `read_only | ask | auto_edit | full_access`。新/未配置工作区默认 `ask`；已配置工作区的 `defaultPermissionMode` 完整记忆全部四档（含 `full_access`）；在 Home 或 Thread 输入区切换智能体、模型、思考强度或权限模式时自动按工作区（思考强度按 `<workspaceId>:<instanceId>`）记忆并延续，不设独立预设配置弹窗；切入 `full_access` 时将实例全局种子 `lastPermissionMode` 更新为 `ask`（避免新工作区静默继承 `full_access`，同时防止旧 `read_only` 种子卡滞）。`read_only` 底层硬拒写（Codex `readOnly` + `untrusted`；Claude 启用原生 `plan` 模式保留工具可见性并由 `canUseTool` 硬拒一切非只读工具；OpenCode 会话规则保持 `ask` 工具可见性并由客户端 `PermissionGate` 硬拒非只读请求；Pi `tool_call` 钩子硬拦截；ACP 硬拒 `edit/delete/move/execute`）。切入 `full_access` 即时生效（含快捷键循环切换），输入区以高辨识度徽标持续提示当前处于完全访问态。
- **同执行根目录自由并发与 Runtime 持久化追问队列**：同一执行根目录（含父子目录）下多个线程可自由并发运行，不设跨线程执行期目录写租约与排队横幅；单线程仍至多 `1` 个活跃轮次。流式期追问由 Rust Runtime 独占持久化至有界 `thread_queued_followups` 表（每线程上限 `MAX_QUEUED_FOLLOWUPS_PER_THREAD = 64`，`ON DELETE CASCADE`），在 `TurnFinished` 结算后单源自动出队并与同线程后置检查点屏障协同（原子事务插轮次并移出队首，免重复复制附件）；失败或中断置 `failed`/`stopped` 暂停态，冷启动发现残留排队项默认置 `restarted` 暂停态防开机误写，须由用户显式恢复或「立即发送」。
- **工作区命令规则引擎**：`core/runtime/src/runtime/command_rules/` 按严格优先级（`deny` 规则优先 → `ReadOnly` 与外部 MCP `ask` 永不自动放行 → 不安全或跨 Shell 歧义语法失败闭合回退 `ask` → 全部子命令匹配 `allow` 且存在单次放行选项）评估命令审批。`deny` 校验始终运行严格 POSIX 视图，并按运行平台与实际外壳收窄 Windows 字面量与 `cmd.exe` 词法视图（仅在 Windows 平台且非已解包 POSIX 壳，或外层显式为 `cmd`/`powershell`/`pwsh` 包装时启用，消除非 Windows 平台对含单引号命令与正则检索的误杀，同时保留显式 Windows 壳包装与 Windows 平台的 `\"`/`^`/`` ` `` 混淆防护）。`allow` 侧支持顶层干净的 POSIX 登录壳（如 `-lc`，拒绝前置环境变量、多余参数与不安全旗标），以及严格白名单旗标下的 `cmd /c` 与 `powershell`/`pwsh -Command` 解包（采用元字符拒绝器与安全连接符切分，遇环境变量展开、命令替换、单连接符、管道、文件重定向、换行、未闭合引号或危险内建命令即失败闭合回退 `ask`），并安全放行纯标准描述符合流（`2>&1`/`1>&2`）、非首词位置的受限 Git 引用修饰（`^` 与不含 `,`/`..` 的 `@{...}`，排除 `cmd.exe` 上下文）、Windows 反斜杠路径规则及 JSON 字符串数组参数；Pi 审批扩展序列化输入时完整保留命令载荷键与有效 JSON，避免大字段截断绕过规则引擎。
- **唯一对话输入 Lexical 编辑器**：锁定 Lexical 为全仓唯一对话输入编辑器内核（右侧面板轻量文本编辑按 ADR 0007 独立采用 CodeMirror 6）。中文 IME 组合态禁 `SlashCommandPlugin` 将 `、` 误改为 `/`；支持流式期有界排队、原生轮中引导（`steer_turn` 按 `ProviderCapabilities.steer` 门控并持久化为 `TurnItem::UserSteer`，单轮上限 `MAX_STEERS_PER_TURN = 16`，拒绝 `/` 命令与技能并在轮次结束时自动结算未确认项；不支持的 Provider 自动回退打断并立即发送）、末条已结算标准轮次一键重生成（`regenerate_turn`，保留原提示词/引用/技能与重新克隆附件并套用当前输入框执行配置）、空输入 `↑/↓` 历史回溯、历史用户消息编辑重发与单轮复制全文/Markdown。
- **工作区引用与双入口技能触发**：`@` 补全严格检索工作区文件与目录（不混入技能）；`$`（支持中文输入法 `¥`/`￥` 触发别名，排除 `$5`/`$100` 金额与闭合行内数学 `$x+y$`）与 `/`（句首同时展示斜杠命令与兼容技能，句中在空白或中文后、非路径/URL 语境下展示兼容技能）双入口均筛选当前实例启用且 `user-invocable !== false` 的技能。经 `/`、`$` 或 `+` 选中技能统一插入原子 Lexical `SkillMentionNode` 胶囊（`$name`），结构化序列化为 `TurnInput.skills: Vec<SkillReference>`（上限 `MAX_TURN_SKILLS = 16`）并随 `turns.skills_json` 落库（不保存宿主机绝对 `resolved_path`）。草稿内切换智能体实例时原地对账已有 `SkillMentionNode` 胶囊，将新目标 Provider 不兼容的技能标为语义 `warning` 态提示而非静默删除。`@` 或拖入的结构化文件引用前端可对当前不存在或跨根路径提供轻量非阻断提醒，但始终允许直接提交；后端不再以无效引用硬拒发，直接将原始路径透传给底层 Agent；纯文本 `@`/邮箱不受影响。

## Rejected & Trade-offs

- **Rejected**: 对话输入区引入 TipTap v3 / 双内核并行；跨线程执行期 FIFO 写租约与排队横幅；`full_access` 每次勾选二次确认弹窗；`@` 引用提交前硬拒发。
- **Trade-off**: 受管附件额外占用本地磁盘；同目录并发写入多个线程时由底层工作树与 Git 状态自然呈现冲突，不再由宿主预先排队阻塞。
