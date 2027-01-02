# ADR 0015 · 规则技能发现、原生项目配置透传与外部 MCP

- **Status**: Revised
- **Scope**: `core/runtime/src/extensions/`、`core/adapters/`
- **Context**: Pamu 是聚合工作台而非自建 Harness：规则技能须只读且零代拼；用户主动添加并打开的本机工作区应原生透传项目配置与扩展；外部 MCP 须由原生通道直传并用官方 SDK 探活。

## Decision & Invariants

- **规则与技能（只读发现与原生编译）**：规则沿执行根目录向上扫至最近 Git 根（非 Git 仅当前目录，含 `.claude/CLAUDE.md` 与有界递归 `.claude/rules/**/*.md`，`depth <= 4`，跳过 `.git`/`node_modules` 并按规范路径去重）并尊重 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`PI_CODING_AGENT_DIR`、`XDG_CONFIG_HOME` 读取当前实例全局规则；技能按各 Provider 根目录矩阵（`.codex/skills`、`.opencode/skills`、`.pi/skills`、`.gemini/antigravity/skills`、`.gemini/skills`、`.claude/skills`（`claude`/`opencode` 共享）、`.agents/skills` 及对应自定义或 `~/` 全局根）单层发现 `SKILL.md` 并优先扫描当前 `active_provider` 根目录以防 `128` 上界饿死，解析 `user-invocable` / `disable-model-invocation` 元数据，排除内置控制命令后仅在同一目标 Provider 兼容集合内执行 `workspace > user_global > provider_native` 覆盖（不跨 Provider 合并或遮蔽）。发现缓存使用短 TTL（`20 s`），避免新建规则/技能长期不可见且不额外耗尽 OS 文件监听句柄。规则与技能发现遵守 ADR 0007 只读路径边界（允许跟随本机非网络 symlink/junction，防成环）。支持单条禁用（工作区存 `workspace_extension_overrides`，以 `extension_key` 与 `is_enabled` 持久化；全局存 `settings.json` `disabledUserSkills`）、外部编辑器打开，以及 `/`（句首命令+技能，句中与续行句首技能）与 `$` 双入口插入原子技能胶囊（`TurnInput.skills`，上限 `MAX_TURN_SKILLS = 16`）；Runtime 经统一工作区路径边界校验 `SKILL.md` 后由各适配器编译为原生技能调用（Claude 末块 `/skill` + `userInvocationOnly` 路径指针、Codex `{ type: "skill", name, path }`、OpenCode `skills: [{ id }]`、Antigravity 与通用 ACP 已校验路径指针、Pi `/skill:<name>` 或路径指针），绝不改写系统提示词或代拼规则文本。
- **默认信任本机工作区与 Setup 偏好**：废除全项目 SHA-256 摘要信任门禁与 `workspace_extension_trusts` 表。用户主动添加并打开的本机工作区默认受信任，全部适配器原生透传项目级配置、Hooks、`.mcp.json` 与扩展，不再强注未授信禁用开关；`.mcp.json` 中未解析或超限条目仅发诊断告警、保持原生透传，绝不推入 `disabled_workspace_mcp_names`。保留 `workspace_extension_overrides` 逐项启停覆盖。Worktree Setup 脚本（`.pamu/worktree-setup.json`）改由 `workspaces.auto_run_worktree_setup` 一次性布尔偏好管理（见 ADR 0011）。
- **外部 MCP 原生直传 + `rmcp` 探活**：经 `ExternalMcpResolver` 在会话启动/连接时内存水合凭据（Stdio 传输不再暴露独立 `cwd` 字段，统一继承当前对话执行根目录；导入原配含 `cwd` 时丢弃并提示用户），向 5 家原生客户端（Claude/Codex/OpenCode 2.x/Antigravity/通用 ACP）按会话参数或隔离临时配置直传真实 `stdio`/HTTP MCP（不改原配，保原始名称与 `resources`/`prompts`/`elicitation`），并经私有 `0600` 临时配置文件与内置扩展桥接接入 Pi 的 Streamable HTTP / legacy SSE / Stdio MCP 工具。五项硬约束：
  1. OpenCode 进程池 `ServerKey = (instance_id, executable, env_fingerprint, workspace_mcp_hash)` 防多工作区串台；`workspace_mcp_hash` 同时覆盖 `external_mcp_fingerprint` 与排序去重后的 `disabled_workspace_mcp_names`（不再包含 `project_trusted`）。
  2. 仅当前有效启用的 `UserPamu` MCP 遮蔽同名工作区 `.mcp.json` 条目（禁用态 `UserPamu` 不遮蔽）；原生加载 `.mcp.json` 的适配器（Claude）仅经 `options.mcpServers` 注入非 `workspace:*` 条目，并经 `disabledMcpjsonServers` 屏蔽禁用或被遮蔽的项目条目。
  3. Codex 敏感凭据仅走结构化 `sensitive` 位与 env-var 引用，禁明文 Bearer 拼 `-c`。
  4. Pi 外部 MCP 并发发现与故障隔离：内置扩展并发执行全部配置 MCP 的工具发现，并受低于 Pi `CONTROL_RPC_TIMEOUT`（`15 s`）的总发现超时预算（`8 s`，单次发现 RPC `6 s`）约束以防慢服务阻塞启动 `get_state` 握手；单服务发现超时、传输不受支持或连接失败仅隔离该服务并通过 `ProviderNotice::ExternalMcpRegistrationFailed` 降级通知而不拖垮主会话启动；Windows Stdio 命令在生成配置时经 `resolve_command_for_spawn` 安全解包 `.cmd`/`.bat` 垫片（无法静态解包的批处理脚本在子进程侧经受控转义启动）；`SseMcpClient` 与 `StdioMcpClient` 在断线重连或子进程重启后自动补齐 `initialize` + `notifications/initialized` 握手再执行工具调用。
  5. 故障隔离：工作区 `.mcp.json` 解析或读取异常绝不影响用户全局 MCP 注入；单条 MCP 缺失 `sec_*` 或必需 `${env:VAR}` 时仅排除该条并发诊断告警（手动探活显式报错）；工作区 `.mcp.json` 占位符展开严禁读取 Provider 加密库敏感凭据，远端 URL 展开后强校验 `http://`/`https://` 协议与主机。
  - `rmcp` 仅在设置页用户触发探活、HTTP 401 识别与工具预览（含同源重定向与 SSE 校验）；出站 OAuth 2.1 托管与本地回环网关由 ADR 0021 承载。
- **只读原配发现与上界**：按实例有效配置目录（不含 `shadow_home_path`）只读发现并一键导入原配 MCP（保留 `${env:VAR}`、脱敏字面量、追踪 `native_enabled` 且导入时剥离 `cwd` 并透出提示）。上界：用户级 MCP `64` / 工作区 `.mcp.json` `64` / 规则 `32`（预览 `100 KiB`）/ 技能 `128`（描述 `250` 字符）/ 发现缓存 TTL `20 s` / 探活超时 `30 s` / 并发信号量 `4`。

## Rejected & Trade-offs

- **Rejected**: 自研 raw TCP HTTP/1.1 回环代理、`"pamu"` 扁平命名空间（`__` 隐患）与 `/tmp` Node 转发桥；宿主代拼项目规则；全项目 SHA-256 摘要门禁与默认按未授信阉割原生项目配置；外部 MCP 独立 `cwd` 字段（易在原生协议间形成静默丢弃割裂）。
- **Trade-off**: 禁用工作区 MCP 对新建或重连会话生效（已活跃长会话须停止或重启后断开）；本地打开恶意仓库时交由底层 CLI 与权限模式管理；嵌套 `SKILL.md` 递归与 `.claude/commands/` 离线重扫保持延期，仅当用户需求超出 SDK `supportedCommands()` 且有可测漏扫样本时再行评估。
