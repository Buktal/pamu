# 工作区规则技能只读发现、两层信任隔离与外部 MCP 统一控制面

状态：已接受（衔接并扩展 ADR 0002、ADR 0003、ADR 0006、ADR 0007、ADR 0009、ADR 0010、ADR 0011 与 ADR 0014）

Pamu 定位为多 Agent SDK 聚合工作台而非自建 Agent Harness：面向项目规则与技能提供只读发现、来源与生效归因及跳转原文件编辑；面向陌生工作区落地两层独立防线与跨 6 家 Provider 的防自动激活机制；面向外部 MCP 建立宿主侧统一控制面、凭据隔离、冲突治理、毫秒级撤销与可定位诊断闭环。

确立以下五项跨层架构决策：

- **项目规则与技能只读发现与绝不代拼提示词边界**：
  - 项目规则仅沿当前执行根目录向上扫描至最近 Git 根（非 Git 目录仅限当前执行根目录）并读取当前选中 Provider 实例的用户全局规则路径，严格遵守 ADR 0007 工作区路径边界（拦截符号链接与 NTFS junction 逃逸），遇到目录或文件权限错误显式产出可读诊断项而非静默跳过；
  - 技能扫描标准用户级与工作区级单层 `SKILL.md` 目录，并与支持原生技能枚举的 Provider 能力结果合并去重，按「工作区优先于用户全局」标注同名覆盖关系；单条 Frontmatter 损坏或不可读时独立隔离并上报诊断；
  - Pamu **绝不向任何 Provider 的轮次输入代为拼接项目规则文本**，不自建技能或 MCP 托管市场，首期亦不提供单条技能禁用开关；点击条目直接调用 Pamu 既有工作区编辑器打开原文件编辑，对话输入框提供 `$` 快捷搜索与插入（排除 `$5` 等金额文本误触发）。
- **两层工作区信任解耦与跨 6 家陌生工作区防自动激活矩阵**：
  - **第一层（添加工作区显式确认）**：所有添加本地工作区的 UI 入口统一经「信任此文件夹吗？」确认弹窗，展示等宽可滚动完整物理路径与读写权限边界，默认焦点固定在「取消」并禁用全局 Enter 误确认；确认仅作用于当次登记目录，**绝不持久化目录信任记录，也绝不放行仓库内 `.mcp.json` 或任何工作区扩展**。
  - **第二层（跨 6 家陌生工作区默认拦截 + 摘要锚定授权）**：工作区声明的外部 MCP 默认处于 `untrusted` 拦截态，授权按主工作区身份归属（受管 Worktree 归一化共享同一套授权与撤销态），以规范化 SHA-256 声明摘要锚定；仓库文件发生任意修改自动比对为 `stale_digest` 立即退回未授权态；授权存储读取或完整性异常一律 Fail-Closed 拒绝放行；向前端返回的审查投影仅含环境变量与请求头键名并剥离 URL 凭据与查询参数。
  - 跨 6 家未授权陌生工作区拦截策略：
    - **Claude Code**：移除无条件加载 `["user", "project", "local"]` 的写死配置，通过 `0600` 受限临时配置禁用全部发现的工作区 `.mcp.json` 服务、`disableAllHooks: true` 并屏蔽 5 类项目 shell helper 与项目环境变量覆写；
    - **Codex**：会话配置显式传入目录不可信标记（`trust_level = "untrusted"`）并显式禁用工作区声明的 MCP 服务（`mcp_servers.<name>.enabled = false`）；
    - **OpenCode 2.x**：本机共享服务进程池键纳入 `project_trusted: bool`，未授权工作区路由至带 `OPENCODE_DISABLE_PROJECT_CONFIG=1` 的隔离进程；远端实例诚实标注受远端服务控制；
    - **Pi**：未授权工作区追加 `--no-extensions` 参数同时保留 Pamu 自身审批扩展；
    - **Antigravity 与通用 ACP（含 ACP Registry 实例）**：未授权工作区绝不由 Pamu 注入任何工作区 MCP；若发现原生工作区配置文件且协议无阻断开关，诚实输出只读风险提示条目。
- **宿主侧外部 MCP 统一控制面、凭据零外泄与毫秒级即时撤销**：
  - 通过零业务层依赖的 `ExternalMcpResolver` 端口反转凭据依赖，所有 Bearer Token、敏感请求头与敏感环境变量仅在宿主建立上游连接前于内存中水合，同步纳入全局脱敏引擎（`[REDACTED]`），明文凭据绝不传递至任何外部 Agent CLI 参数、环境变量、临时文件、IPC DTO、本地日志或诊断包；
  - 控制面支持上游 `stdio`（经统一 `ManagedProcessGuard` 进程树管控，支持 `${env:VAR}` 展开与必选变量预检）、`Streamable HTTP` 与兼容 `SSE`（数据模型预留 OAuth 2.1 判别分支），在本机 `127.0.0.1` 随机端口以按会话短时 Bearer Token 暴露 Streamable HTTP 路由端点（对仅支持 stdio 的通用 ACP 提供极薄本地 stdio 转发桥）统一注入全部 6 家 Provider；
  - 撤销授权或禁用开关时立即吊销对应会话路由令牌、毫秒级拒绝在途与后续 `tools/call`、向活跃连接广播 `notifications/tools/list_changed` 并回收不再被授权会话引用的上游 `stdio` 子进程树，无需重启活跃线程；
  - 严格区分被动状态快照（绝不拉起未授权或禁用服务）与显式 `probe` 探活（仅允许已授权且启用项，汇报结构化 `McpFailureKind`、`failedStage`、`Pamu 错误编号` 与脱敏 stderr 尾缓冲），将脱敏摘要接入诊断包白名单，并在 `RuntimeExitSummary` 中纳入 `activeMcpServers` 计数接缝衔接 ADR 0017 安全退出屏障。
- **只读原配发现与三级外部 MCP 冲突治理**：
  - 只读读取各家 Provider 既有外部 MCP 配置用于展示与冲突检测，绝不改写用户原有配置文件；
  - 生效列表合并严格遵守三级规则：① **用户个人配置高于工作区仓库配置**；② **Pamu 配置与 Provider 原配配置指纹完全相同**时自动去重，仅保留 Pamu 一份并屏蔽原配防止重复启动；③ **同名但配置内容不同**时**以 Pamu 为主**屏蔽/覆盖原配（不自动追加后缀）并在状态快照中标注「已覆盖原配」。
- **三分持久化归属与全量显形容量上界（遵循 ADR 0003，禁止向后兼容）**：
  - **用户级外部 MCP 配置**归属桌面 `settings.json`（线性升级至 `CURRENT_SETTINGS_VERSION = 5`，复用 1 MiB 校验、原子写入与损坏隔离），仅保存元数据与 1:1 不透明 `sec_*` 凭据引用；所有敏感凭据统一复用 `<data_dir>/secrets/`（`InstanceSecretStore`），克隆与删除同步维护自有 `sec_*` 文件，超限或保存失败事务回滚新写凭据；
  - **工作区扩展授权与禁用覆盖**归属 Runtime `agent.sqlite3`（线性升级至 `CURRENT_SCHEMA_VERSION = 8`），新增 `workspace_extension_trust` 与 `workspace_extension_overrides` 表，外键 `REFERENCES workspaces(id) ON DELETE CASCADE` 保证移除工作区零残留；
  - 显形容量上界与超限策略：
    - 用户级外部 MCP 配置：**64 个**（第 65 个返 `external_mcp_limit_reached` 并事务回滚新写凭据）；
    - 单工作区发现 `.mcp.json` 声明：**64 个**（超限截断、置 `truncated: true` 并产出诊断提示）；
    - 单工作区扩展授权记录（`workspace_extension_trust`）：**256 条**（第 257 条返 `workspace_extension_trust_limit_reached` 拒收，绝不静默淘汰）；
    - 单工作区项目规则文件：**32 个**；单规则文件预览读取：**100 KiB**（合法 UTF-8 截断并置 `truncated: true`）；
    - 单工作区技能条目：**128 个**；单条技能描述：**250 字符**截断；
    - 外部 MCP 诊断 stderr 环形尾缓冲：**4 KiB**（丢弃截断首段防凭据劈裂、剥离 ANSI、全量脱敏）；
    - 外部 MCP 探活/握手/`tools/list` 超时：**30 秒**；Ping 验活超时：**5 秒**；全局并发探活信号量：**4**。

## 权衡与后果

- 坚持只读发现项目规则与技能而不代拼提示词，避免破坏各家 Provider 原生上下文缓存、规则优先级与系统指令语义；代价是各家 Provider 仅识别各自原生规则文件名（Pamu 通过显式生效归因徽章向用户透明展示差异）。
- 将所有外部 MCP 敏感凭据集中于宿主侧 `ExternalMcpResolver` 与本地回环控制面路由，彻底消除了凭据经 CLI 参数/临时文件泄露给外部进程的风险，并实现毫秒级撤销停用；代价是 Runtime 需要维护本机回环 HTTP 路由与极薄 stdio 转发桥的生命周期及优雅回收。
- 工作区授权记录采用主工作区归一化与严格 256 条拒收策略（不静默淘汰），确保受管 Worktree 不必重复审批且已授权条目不会因静默驱逐而产生不可预期的权限漂移。
