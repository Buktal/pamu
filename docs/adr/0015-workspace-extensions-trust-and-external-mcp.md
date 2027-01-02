# ADR 0015 · 规则技能发现、规范技能总库同步、原生项目配置透传与外部 MCP

- **Status**: Revised
- **Scope**: `core/runtime/src/extensions/`、`core/adapters/`
- **Context**: Pamu 是聚合工作台而非自建 Harness：项目规则只读且绝不代拼系统提示词；技能需在保持原生编译边界的前提下，建立以 `.agents/skills` 为规范单一事实源（SSOT）的安全本地导入、跨 CLI 防重复同步与回收站卸载闭环；用户主动添加并打开的本机工作区原生透传项目配置与扩展；外部 MCP 须由原生通道直传并用官方 SDK 探活。

## Decision & Invariants

- **规则与技能（发现、规范总库同步与原生编译）**：
  - **项目规则（只读）**：沿执行根目录向上扫至最近 Git 根（非 Git 仅当前目录，含 `.claude/CLAUDE.md` 与有界递归 `.claude/rules/**/*.md`，`depth <= 4`，跳过 `.git`/`node_modules` 并按规范路径去重）并尊重 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`PI_CODING_AGENT_DIR`、`XDG_CONFIG_HOME` 读取当前实例全局规则；严禁代拼至提示词。
  - **技能发现与防自重复**：按各 Provider 根目录矩阵（`.codex/skills`、`.opencode/skills`、`.pi/skills`、`.gemini/antigravity/skills`、`.gemini/skills`、`.claude/skills`（`claude`/`opencode` 共享）、`.agents/skills` 及对应自定义或 `~/` 全局根）单层发现 `SKILL.md` 并优先扫描当前 `active_provider` 根目录以防 `128` 上界饿死，解析 `user-invocable` / `disable-model-invocation` 元数据，排除内置控制命令后仅在同一目标 Provider 兼容集合内执行 `workspace > user_global > provider_native` 覆盖（不跨 Provider 合并或遮蔽）。发现链路识别指向同作用域 `.agents/skills/<slug>` 的受管符号链接/NTFS 联接以及 Windows 下 `.gemini/antigravity/skills/<slug>` 与同作用域 `.agents/skills/<slug>` 内容哈希一致的受管真实副本，跳过非规范根的重复条目归因，确保同一受管技能仅以规范 `.agents/skills` 单条目呈现、保留完整兼容智能体列表且不产生重复项或误报遮蔽。发现缓存使用短 TTL（`20 s`），避免新建规则/技能长期不可见且不额外耗尽 OS 文件监听句柄。规则与技能发现遵守 ADR 0007 只读路径边界（允许跟随本机非网络 symlink/junction，防成环）。支持单条禁用（工作区存 `workspace_extension_overrides`，以 `extension_key` 与 `is_enabled` 持久化；全局存 `settings.json` `disabledUserSkills`）、外部编辑器打开，以及 `/`（句首命令+技能，句中与续行句首技能）与 `$` 双入口插入原子技能胶囊（`TurnInput.skills`，上限 `MAX_TURN_SKILLS = 16`）；Runtime 经统一工作区路径边界校验 `SKILL.md` 后由各适配器编译为原生技能调用（Claude 末块 `/skill` + `userInvocationOnly` 路径指针、Codex `{ type: "skill", name, path }`、OpenCode `skills: [{ id }]`、Antigravity 与通用 ACP 已校验路径指针、Pi `/skill:<name>` 或路径指针），绝不改写系统提示词或代拼规则文本。
  - **规范 `.agents/skills` 单一事实源、本地导入与远端安装源**：确立用户全局 `~/.agents/skills` 与工作区 `<execution_root>/.agents/skills` 为 Pamu 受管技能的唯一规范总库。支持从本地目录或 `.zip` 压缩包按作用域导入，并支持检索公开技能目录（`skills.sh`，可用 `PAMU_SKILLS_REGISTRY_URL` 覆盖，单次超时 `15 s`、响应体 `<= 2 MiB`、结果 `<= 50` 条）以及安全下载公开 GitHub/GitLab 仓库归档（`owner/repo`、完整仓库 URL 与可选分支/子路径，严检防 `..` 与控制字符逃逸；采用白名单有界重定向策略——允许 `github.com` 跳转至 `codeload.github.com` / `objects.githubusercontent.com` 及 GitLab 同源跳转，最多 `3` 跳、每跳剥离鉴权头并复核 HTTPS 与 SSRF IP 黑名单/固定 DNS 解析）。所有本地与远端归档均于隔离临时目录严格执行全部安全与容量门禁：`.zip` 体积 `<= 32 MiB`、解压或复制总字节 `<= 64 MiB`、文件数 `<= 500`、相对技能根最大目录深度 `<= 8`、必须包含通过 YAML Frontmatter 校验的 `SKILL.md`，严格拦截 `..` 路径穿越、绝对路径、`.zip` 内符号链接以及本地目录中指向技能根外、成环或网络/UNC 的符号链接与 NTFS 联接。
  - **显式跨 CLI 同步矩阵**：声明显式的每 Provider 原生 `.agents/skills` 支持与目标同步矩阵——对原生扫描 `.agents/skills` 的 CLI（`codex`、`opencode`、`pi`、`acp`）跳过同步、零重复部署；对需要独立技能根目录的 CLI 按平台同步：`claude`（`.claude/skills` / `effective_claude_dir/skills`）在 Unix 创建目录符号链接、在 Windows 优先创建目录符号链接并在权限受限时降级为 NTFS 联接；`antigravity`（`.gemini/antigravity/skills`）在 Unix 创建目录符号链接，**在 Windows 强制执行真实目录复制**以规避重解析点加载限制。
  - **内容哈希归属守卫与系统回收站卸载**：在 `<data_dir>/managed-skills.json`（上限 `512` 条，不改动 `agent.sqlite3` v1 基线）记录受管技能的规范路径、确定性目录 SHA-256 内容哈希与各同步目标元数据。同步、覆盖或卸载前逐项核验链接指向与目录内容哈希：对非 Pamu 归属的既有目录/异指向链接，或被用户手动修改导致内容哈希偏离的规范目录与真实副本，严禁静默覆盖或删除，必须返回结构化冲突并由用户显式确认；卸载受管技能时同步清理受管符号链接/联接与受管真实副本（未受管的外部路径保持原样不动），并将规范总库目录经系统 `trash` 能力移入操作系统回收站（不自建独立备份仓库）。
- **默认信任本机工作区与 Setup 偏好**：废除全项目 SHA-256 摘要信任门禁与 `workspace_extension_trusts` 表。用户主动添加并打开的本机工作区默认受信任，全部适配器原生透传项目级配置、Hooks、`.mcp.json` 与扩展，不再强注未授信禁用开关；`.mcp.json` 中未解析或超限条目仅发诊断告警、保持原生透传，绝不推入 `disabled_workspace_mcp_names`。保留 `workspace_extension_overrides` 逐项启停覆盖。Worktree Setup 脚本（`.pamu/worktree-setup.json`）改由 `workspaces.auto_run_worktree_setup` 一次性布尔偏好管理（见 ADR 0011）。
- **外部 MCP 原生直传 + `rmcp` 探活**：经 `ExternalMcpResolver` 在会话启动/连接时内存水合凭据（Stdio 传输不再暴露独立 `cwd` 字段，统一继承当前对话执行根目录；导入原配含 `cwd` 时丢弃并提示用户），向 5 家原生客户端（Claude/Codex/OpenCode 2.x/Antigravity/通用 ACP）按会话参数或隔离临时配置直传真实 `stdio`/HTTP MCP（不改原配，保原始名称与 `resources`/`prompts`/`elicitation`）。五项硬约束：
  1. OpenCode 进程池 `ServerKey = (instance_id, executable, env_fingerprint, workspace_mcp_hash)` 防多工作区串台；`workspace_mcp_hash` 同时覆盖 `external_mcp_fingerprint` 与排序去重后的 `disabled_workspace_mcp_names`（不再包含 `project_trusted`）。
  2. 仅当前有效启用的 `UserPamu` MCP 遮蔽同名工作区 `.mcp.json` 条目（禁用态 `UserPamu` 不遮蔽）；原生加载 `.mcp.json` 的适配器（Claude）仅经 `options.mcpServers` 注入非 `workspace:*` 条目，并经 `disabledMcpjsonServers` 屏蔽禁用或被遮蔽的项目条目。
  3. Codex 敏感凭据仅走结构化 `sensitive` 位与 env-var 引用，禁明文 Bearer 拼 `-c`。
  4. Pi 扩展桥零无效外部 MCP 注册代码。
  5. 故障隔离：工作区 `.mcp.json` 解析或读取异常绝不影响用户全局 MCP 注入；单条 MCP 缺失 `sec_*` 或必需 `${env:VAR}` 时仅排除该条并发诊断告警（手动探活显式报错）；工作区 `.mcp.json` 占位符展开严禁读取 Provider 加密库敏感凭据，远端 URL 展开后强校验 `http://`/`https://` 协议与主机。
  - `rmcp` 仅在设置页用户触发探活、HTTP 401 识别与工具预览（含同源重定向与 SSE 校验）；1.0 宿主机零额外 HTTP 监听面（Pi 外部 MCP 与 OAuth 2.1 托管顺延 1.1）。
- **只读原配发现与上界**：按实例有效配置目录（不含 `shadow_home_path`）只读发现并一键导入原配 MCP（保留 `${env:VAR}`、脱敏字面量、追踪 `native_enabled` 且导入时剥离 `cwd` 并透出提示）。上界：用户级 MCP `64` / 工作区 `.mcp.json` `64` / 规则 `32`（预览 `100 KiB`）/ 技能 `128`（描述 `250` 字符）/ 技能本地与远端导入（目录检索 `15 s`、`2 MiB`、`<= 50` 条；归档下载 `60 s`、白名单重定向 `<= 3` 跳、`.zip` `32 MiB`、解压 `64 MiB`、`500` 文件、深度 `<= 8`、受管清单 `512` 条）/ 发现缓存 TTL `20 s` / 探活超时 `30 s` / 并发信号量 `4`。

## Rejected & Trade-offs

- **Rejected**: 自研 raw TCP HTTP/1.1 回环代理、`"pamu"` 扁平命名空间（`__` 隐患）与 `/tmp` Node 转发桥；宿主代拼项目规则或技能正文至系统提示词；自建独立技能卸载备份仓库；在工作区 `.agents/skills` 内写入污染 Git 工作树的私有清单文件；全项目 SHA-256 摘要门禁与默认按未授信阉割原生项目配置；外部 MCP 独立 `cwd` 字段（易在原生协议间形成静默丢弃割裂）。
- **Trade-off**: 禁用工作区 MCP 对新建或重连会话生效（已活跃长会话须停止或重启后断开）；Windows 上面向 Antigravity 维护受管真实副本在手动编辑总库后需显式触发重新同步；本地打开恶意仓库时交由底层 CLI 与权限模式管理；嵌套 `SKILL.md` 递归与 `.claude/commands/` 离线重扫保持延期，仅当用户需求超出 SDK `supportedCommands()` 且有可测漏扫样本时再行评估。
