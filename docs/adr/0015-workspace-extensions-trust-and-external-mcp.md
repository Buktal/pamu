# 工作区规则技能发现、摘要信任门禁与原生直传外部 MCP

状态：已修订

## 背景

Pamu 是多 Agent CLI 聚合工作台而非自建 Harness：规则与技能须保持只读发现且绝不代拼提示词；可执行扩展须以声明摘要锚定实质信任门禁；外部 MCP 须摆脱自研回环代理与扁平命名空间缺陷，改由原生通道直传并用官方 SDK 探活。

## 决策

- **项目规则与技能**：规则沿当前执行根目录向上扫描至最近 Git 根（非 Git 仅限当前目录）并读取当前 Provider 实例的用户全局规则（如 `~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md`）；严守 ADR 0007 边界（仅在额外白名单授权下允许用户全局规则与技能目录外联跳转），权限错误产出可读诊断项。技能扫描用户级（如 `~/.agents/skills/`）与工作区级单层 `SKILL.md` 并与原生技能枚举去重，按「工作区优先于用户全局」标注覆盖；支持单条禁用（工作区级存 `workspace_extension_overrides`，用户全局存 `settings.json` `disabledUserSkills`；无 Frontmatter 损坏项独立诊断）。工作区及用户全局规则/技能均支持外部编辑器打开；Pamu 绝不向轮次输入代拼规则文本；输入框提供 `$` 快捷搜索插入（排除 `$5` 等金额误触发）。跨 CLI 技能包安装与软链/复制同步顺延 1.1。
- **摘要信任门禁与陌生工作区隔离**：添加工作区引导仅明确「登记目录浏览并按当前权限模式执行」，不承诺全仓库信任。唯一实质安全门禁收敛于可执行扩展——工作区 `.mcp.json` 与 ADR 0011 Worktree Setup 脚本：默认 `untrusted`，按主工作区身份归属（受管 Worktree 共享授权与撤销态），以规范化 SHA-256 声明摘要锚定；任一字段修改即判 `stale_digest` 退回未授权态；存储异常一律 Fail-Closed；审查投影仅含环境变量与请求头键名并剥离 URL 凭据与查询参数。全 6 家适配器（Claude Code、Codex、OpenCode 2.x、Pi、Antigravity、通用 ACP）在启动与配置构建阶段阻断未授信仓库自动拉起 `.mcp.json`、项目 Hooks 或 Setup 脚本。
- **外部 MCP 按会话原生直传与 `rmcp` 探活**：不设自研 raw TCP HTTP/1.1 服务端、手写 JSON-RPC 分发、`"pamu"` 扁平聚合命名空间（及 `__` 分割隐患）或 `/tmp` 临时 Node 转发桥。对 5 家原生客户端（Claude Code、Codex、OpenCode 2.x、Antigravity、通用 ACP），由 `ExternalMcpResolver` 在会话启动/连接时内存水合凭据（日志与诊断包脱敏），经按会话参数或隔离临时配置直传真实 `stdio` 与普通 HTTP MCP（不改写用户原配），保留原始名称与 `resources` / `prompts` / `elicitation` 能力。四项隔离约束：
  1. OpenCode 进程池 `ServerKey` 纳入 `workspace_mcp_hash`，按 `(instance_id, executable, env_fingerprint, workspace_mcp_hash, project_trusted)` 隔离 `opencode serve`，防多工作区串改；
  2. Codex 敏感凭据仅经环境变量引用传入，禁明文 Bearer 拼入 CLI `-c` 参数；
  3. Pi 扩展桥不留无效外部 MCP 注册代码；
  4. 某外部 MCP 声明的 `sec_*` 或必需 `${env:VAR}` 缺失时，仅排除该条并发诊断告警（不阻断同线程其他健康 MCP；手动 `rmcp` 探活显式报错）。
  - 官方 Rust SDK `rmcp` 仅用于设置页用户触发的连通性探活、HTTP 401 识别与工具清单预览（含同源 SSE 校验），绝不静默拉起未授权或禁用服务。撤销授权或禁用立即阻断新建/重连会话（已活跃线程须停止或重启后断开）。1.0 宿主机零额外 HTTP 监听面；Pi 外部 MCP 与远端 OAuth 2.1 短期令牌托管顺延 1.1（按 `/mcp/<server-id>` 与严格 `Host`/`Origin` DNS Rebinding 校验）。
- **只读原配发现与导入**：只读发现各家原配 MCP 并支持一键导入（保留 `${env:VAR}` 引用并脱敏字面量），不静默改写原配；仅在协议明确支持按名称禁用的通道精准标注覆写状态，其余诚实提示同名服务可能并存。
- **持久化归属与显形上界**：用户级外部 MCP 归 `settings.json`（仅存元数据与 1:1 `sec_*` 引用，凭据归 `InstanceSecretStore`）；工作区扩展授权与禁用覆盖归 `agent.sqlite3`（外键 `ON DELETE CASCADE`）。上界：用户级外部 MCP **64 个**；单工作区 `.mcp.json` **64 个**；单工作区扩展授权记录 **256 条**（超限拒收不静默淘汰）；规则文件 **32 个**（单文件预览 **100 KiB**）；技能 **128 个**（描述截断 **250 字符**）；探活/握手超时 **30 秒**；全局并发探活信号量 **4**。

## 权衡

- **收益**：根治协议能力阉割、命名空间破坏、DNS Rebinding 隐患与临时 Node 桥依赖；1.0 宿主机零本地 HTTP 监听面风险。
- **代价**：禁用外部 MCP 不毫秒级切断已运行长会话（需重开会话生效）；本地 `stdio` MCP 上游环境变量由目标 Agent 进程读取（与终端直跑权限模型一致）。
