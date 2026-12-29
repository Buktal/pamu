# ADR 0006 · 轮次附件受管存储、权限模式与并发执行边界

- **Status**: Revised
- **Scope**: `core/runtime/src/attachments/`、`core/runtime/src/runtime/`、`apps/desktop/ui/features/threads/`
- **Context**: 须兑现附件取消/重试/回收、`read_only` 硬不可写、同执行根目录多线程自由并发、零阻断高频交互与全仓单输入编辑器内核。

## Decision & Invariants

- **两阶段受管附件**：选择/拖放/粘贴/超长剪贴板文本（`>= 15 KiB`）异步写入 `attachments/staged/pending-*`（支持取消与重试；启动及周期清 `1 h` 残片与 `24 h` 未认领）。单次 `<= 8` 个且合计 `<= 50 MiB`（低上限 Provider 提前提示并降级路径传递）。提交认领至 `attachments/<thread_id>/`，SQLite 仅存元数据，随线程硬删清理。
- **四档互斥权限（1+3）**：`PermissionMode` 为 `read_only | ask | auto_edit | full_access`。新工作区与新线程默认 `ask`；在 Home 或 Thread 输入区切换智能体、模型、思考强度或权限模式时自动按工作区（思考强度按 `<workspaceId>:<instanceId>`）记忆并延续，不设独立预设配置弹窗；`read_only` 底层硬拒写（Codex `readOnly` + `untrusted`；Claude 启用原生 `plan` 模式保留工具可见性并由 `canUseTool` 硬拒一切非只读工具；OpenCode 会话规则保持 `ask` 工具可见性并由客户端 `PermissionGate` 硬拒非只读请求；Pi `tool_call` 钩子硬拦截；ACP 硬拒 `edit/delete/move/execute`）。切入 `full_access` 即时生效（含快捷键循环切换），输入区以高辨识度徽标持续提示当前处于完全访问态。
- **同执行根目录自由并发**：同一执行根目录（含父子目录）下多个线程可自由并发运行，不设跨线程执行期目录写租约与排队横幅；单线程仍至多 `1` 个活跃轮次，流式期继续支持有界追问排队。
- **唯一 Lexical 编辑器**：锁定 Lexical 为全仓唯一编辑器内核。中文 IME 组合态禁 `SlashCommandPlugin` 将 `、` 误改为 `/`；支持流式期有界排队、空输入 `↑/↓` 历史回溯、历史用户消息编辑重发与单轮复制全文/Markdown。
- **工作区引用与双入口技能触发**：`@` 补全严格检索工作区文件与目录（不混入技能）；`$`（支持中文输入法 `¥`/`￥` 触发别名，排除 `$5`/`$100` 金额与闭合行内数学 `$x+y$`）与 `/`（句首同时展示斜杠命令与兼容技能，句中在空白或中文后、非路径/URL 语境下展示兼容技能）双入口均筛选当前实例启用且 `user-invocable !== false` 的技能。经 `/`、`$` 或 `+` 选中技能统一插入原子 Lexical `SkillMentionNode` 胶囊（`$name`），结构化序列化为 `TurnInput.skills: Vec<SkillReference>`（上限 `MAX_TURN_SKILLS = 16`）并随 `turns.skills_json` 落库（不保存宿主机绝对 `resolved_path`）。草稿内切换智能体实例时原地对账已有 `SkillMentionNode` 胶囊，将新目标 Provider 不兼容的技能标为语义 `warning` 态提示而非静默删除。`@` 或拖入的结构化文件引用前端可对当前不存在或跨根路径提供轻量非阻断提醒，但始终允许直接提交；后端不再以无效引用硬拒发，直接将原始路径透传给底层 Agent；纯文本 `@`/邮箱不受影响。

## Rejected & Trade-offs

- **Rejected**: TipTap v3 / CodeMirror 6 双内核并行；跨线程执行期 FIFO 写租约与排队横幅；`full_access` 每次勾选二次确认弹窗；`@` 引用提交前硬拒发。
- **Trade-off**: 受管附件额外占用本地磁盘；同目录并发写入多个线程时由底层工作树与 Git 状态自然呈现冲突，不再由宿主预先排队阻塞。
