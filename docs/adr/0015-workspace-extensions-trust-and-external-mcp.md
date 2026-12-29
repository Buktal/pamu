# ADR 0015 · 规则技能发现、原生项目配置透传与外部 MCP

- **Status**: Revised
- **Scope**: `core/runtime/src/extensions/`、`core/adapters/`
- **Context**: Pamu 是聚合工作台而非自建 Harness：规则技能须只读且零代拼；用户主动添加并打开的本机工作区应原生透传项目配置与扩展；外部 MCP 须由原生通道直传并用官方 SDK 探活。

## Decision & Invariants

- **规则与技能（只读发现与原生编译）**：规则沿执行根目录向上扫至最近 Git 根（非 Git 仅当前目录）并读当前实例全局规则；技能按各 Provider 根目录矩阵（`.codex/skills`、`.opencode/skills`、`.pi/skills`、`.gemini/antigravity/skills`、`.gemini/skills`、`.claude/skills`（`claude`/`opencode` 共享）、`.agents/skills` 及对应 `~/` 全局根）单层发现 `SKILL.md` 并解析 `user-invocable` / `disable-model-invocation` 元数据，排除内置控制命令后仅在同一目标 Provider 兼容集合内执行 `workspace > user_global > provider_native` 覆盖（不跨 Provider 合并或遮蔽）。规则与技能发现遵守 ADR 0007 只读路径边界（允许跟随本机非网络 symlink/junction，防成环）。支持单条禁用（工作区存 `workspace_extension_overrides`，以 `extension_key` 与 `is_enabled` 持久化；全局存 `settings.json` `disabledUserSkills`）、外部编辑器打开，以及 `/`（句首命令+技能，句中与续行句首技能）与 `$` 双入口插入原子技能胶囊（`TurnInput.skills`，上限 `MAX_TURN_SKILLS = 16`）；Runtime 经统一工作区路径边界校验 `SKILL.md` 后由各适配器编译为原生技能调用（Claude 末块 `/skill` + `userInvocationOnly` 路径指针、Codex `{ type: "skill", name, path }`、OpenCode `skills: [{ id }]`、Antigravity 与通用 ACP 已校验路径指针、Pi `/skill:<name>` 或路径指针），绝不改写系统提示词或代拼规则文本。
- **默认信任本机工作区与 Setup 偏好**：废除全项目 SHA-256 摘要信任门禁与 `workspace_extension_trusts` 表。用户主动添加并打开的本机工作区默认受信任，全部适配器原生透传项目级配置、Hooks、`.mcp.json` 与扩展，不再强注未授信禁用开关。保留 `workspace_extension_overrides` 逐项启停覆盖。Worktree Setup 脚本（`.pamu/worktree-setup.json`）改由 `workspaces.auto_run_worktree_setup` 一次性布尔偏好管理（见 ADR 0011）。
- **外部 MCP 原生直传 + `rmcp` 探活**：经 `ExternalMcpResolver` 在会话启动/连接时内存水合凭据，向 5 家原生客户端（Claude/Codex/OpenCode 2.x/Antigravity/通用 ACP）按会话参数或隔离临时配置直传真实 `stdio`/HTTP MCP（不改原配，保原始名称与 `resources`/`prompts`/`elicitation`）。四项硬约束：
  1. OpenCode 进程池 `ServerKey = (instance_id, executable, env_fingerprint, workspace_mcp_hash)` 防多工作区串台（不再包含 `project_trusted`）。
  2. Codex 敏感凭据仅走 env-var 引用，禁明文 Bearer 拼 `-c`。
  3. Pi 扩展桥零无效外部 MCP 注册代码。
  4. 故障隔离：工作区 `.mcp.json` 解析或读取异常绝不影响用户全局 MCP 注入；单条 MCP 缺失 `sec_*` 或必需 `${env:VAR}` 时仅排除该条并发诊断告警（手动探活显式报错）。
  - `rmcp` 仅在设置页用户触发探活、HTTP 401 识别与工具预览（含同源 SSE 校验）；1.0 宿主机零额外 HTTP 监听面（Pi 外部 MCP 与 OAuth 2.1 托管顺延 1.1）。
- **只读原配发现与上界**：支持只读发现与一键导入原配 MCP（保留 `${env:VAR}` 并脱敏字面量）。上界：用户级 MCP `64` / 工作区 `.mcp.json` `64` / 规则 `32`（预览 `100 KiB`）/ 技能 `128`（描述 `250` 字符）/ 探活超时 `30 s` / 并发信号量 `4`。

## Rejected & Trade-offs

- **Rejected**: 自研 raw TCP HTTP/1.1 回环代理、`"pamu"` 扁平命名空间（`__` 隐患）与 `/tmp` Node 转发桥；宿主代拼项目规则；全项目 SHA-256 摘要门禁与默认按未授信阉割原生项目配置。
- **Trade-off**: 禁用工作区 MCP 对新建或重连会话生效（已活跃长会话须停止或重启后断开）；本地打开恶意仓库时交由底层 CLI 与权限模式管理。
