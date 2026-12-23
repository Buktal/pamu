# Agent Runtime 架构

宿主无关核心容器 `core/` 的包职责、Provider 适配契约、编排机制与同级子系统边界。决策依据见 ADR 0001–0019，精确常数见 `docs/reference/`。

## 包边界

| 包                                           | 职责                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/platform/`（`pamu-platform`）          | 承载全仓共享的 OS 进程树托管（`process-wrap` + Win32 JobObject / Unix PGID）、共享出站 `reqwest::Client` 代理池、原子文件 I/O 与瞬时重试、以及 `dirs`/符号链接安全路径原语。零内部依赖（与 `pamu-provider-api` 互不依赖）。                                                                                                                              |
| `core/provider-api/`（`pamu-provider-api`）  | 定义 `ProviderAdapter`、`ProviderSession`、`ProviderInstanceResolver`、`ExternalMcpResolver`、能力声明、多实例配置、工具分类、凭据校验、脱敏原语与交互/用量/配额共享类型。零内部依赖（静态门禁守护）。                                                                                                                                                   |
| `core/runtime/`（`pamu-agent-runtime`）      | 以 `RuntimeBuilder` 一次性装配不可变的 `AgentRuntime` 与 `RuntimeServices` 容器，承担工作区/线程/轮次编排、写租约、SQLite 单一基线持久化、原生会话运维、`UsageCoordinator` / `ExtensionsCoordinator` 双协调器、统一 `ExitBlockerSource` 退出门禁及 7 个同级深模块服务；仅向下依赖 `pamu-platform` 与 `pamu-provider-api`，零反向依赖 `core/adapters/*`。 |
| `core/adapters/`（`pamu-adapters` 及各子包） | 注册 **5 家原生集成 Provider**（`claude`、`codex`、`antigravity`、`opencode`、`pi`）与 **1 个通用 ACP 入口**（`acp`）。公共轮次骨架、NDJSON 缓冲、附件/认证/路径/推理强度与工具展示辅助沉淀在 `support/`。                                                                                                                                               |
| `core/testing/`                              | 基于真实 Runtime 驱动适配器的协议回放 harness。                                                                                                                                                                                                                                                                                                          |

## Provider 适配矩阵

运行时按 **Provider 实例**（`instanceId`）而非类型路由，支持多账号/多连接并存；界面与编排层仅消费声明或握手协商后的 `ProviderCapabilities`，不硬编码 Provider 名称分支。

| Provider           | 接入机制                                                                     | 关键隔离与特色能力                                                                                                                                                     |
| ------------------ | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code        | 系统 Node.js（`>= 18.14`）运行 `packages/claude-bridge/` TypeScript SDK 桥接 | 三段独立诊断（Node / 桥 / CLI）；`CLAUDE_CONFIG_DIR` 隔离与宿主变量清洗；四档权限、图片/PDF 附件、原生斜杠命令、带内 `rate_limit_event` 配额与 `.claude.json` 手动刷新 |
| Codex              | stdio JSON-RPC 连接 `codex app-server`                                       | `CODEX_HOME` 与可选 `shadowHomePath` 隔离；四档权限、分页模型目录、图片附件、外部 MCP 环境变量凭据引用、带内 `account/rateLimits/updated` 配额                         |
| Antigravity        | 复用 `pamu-adapter-acp` 实现专属 `AcpFlavor`（`agy acp`）                    | 路径+大小+mtime 指纹缓存版本；`--gemini-dir` 隔离；4 种认证与应用内 OAuth；冷启读 `model-catalog-cache.json`；单选+标准表单问答与按需 `agy usage --json`               |
| OpenCode（仅 2.x） | 本机按需托管 `opencode serve` 或连接远端 HTTP/SSE                            | 拒收 1.x（`opencode_v1_unsupported`）；按 `(instance_id, executable, env_fingerprint, workspace_mcp_hash, project_trusted)` 隔离进程池；远端 Basic Auth 与登录态探活   |
| Pi                 | stdio 连接 `pi --mode rpc` 并注入内嵌审批扩展                                | 禁覆盖 `--mode`/`--extension`/`--session`；登录态探活；四档权限门禁（含路径与链接越界拦截）；原生会话文件跨重启恢复                                                    |
| 通用 ACP           | 单一 `acp` 适配器（无默认实例），支持 `local` 字面参数与官方 `registry`      | `initialize` 握手动态收敛能力；未知 `session/update` 静默容错；CLI 就绪与三类标准认证解耦；前台启动经 `ProbePreemptionCoordinator` 抢占后台探测                        |

### 统一适配器操作契约

- **探测**：解析可执行文件/远端地址与版本，上报可用性、认证状态与结构化 `diagnostics`；可用时按需触发 `refresh_quota_windows`（零后台轮询）；后台探测仅限只读。
- **目录读取**：按 `instanceId`、工作区与配置指纹缓存模型、推理强度与原生斜杠命令，合并 `customModels`，配置变更即时失效。
- **打开/恢复**：传入内存水合凭据后的 `ResolvedProviderLaunch`、工作区与可选原生会话引用，输出有序事件流。
- **轮次命令**：统一提交 `TurnInput`、取消与交互回复，按轮次、连接代次与原生请求 ID 校验。
- **退出**：停止接新任务并经 `process-wrap` 回收派生子进程树。

## 核心编排与同级子系统

- **工作区与存储**：规范化路径防重复登记（`MAX_WORKSPACES = 200`，超限淘汰最旧零线程工作区）；`agent.sqlite3`（15 表 `STRICT` / schema v1）经 `StoreHandle` 拆分单写线程与 `r2d2_sqlite` 读连接池；单线程事件缓冲 512 条（断档重拉快照），独立广播轻量全局线程活动流；重启时未终结轮次统一对账为 `interrupted`。
- **脱敏与凭据**：落库、广播与导出前均按实例活跃凭据全量脱敏（`[REDACTED]`）；桌面宿主通过 `DesktopInstanceResolver` / `DesktopExternalMcpResolver` 在调用前内存水合 `secrets.enc` 凭据。
- **同级子系统落点（`core/runtime/src/`）**：

| 子系统                       | 目录                                                                                                               | 核心职责                                                                                                                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工作区与受管 Worktree        | `workspace/`、`worktrees/`                                                                                         | 以 `git worktree list --porcelain -z` 与两级受管布局为单一事实源；支持 `.worktreeinclude` 复制、`.pamu/worktree-setup.json` 发现、共享 `Arc<GitCli>`、同步拆除闸门与经 `ExecutionRootWatcherControl` 的拆除前监听清理（ADR 0011） |
| 工作区检查点                 | `checkpoints/`                                                                                                     | 隐藏 Git ref `refs/pamu/checkpoints/...` 零污染快照、共享 `Arc<GitCli>`、冲突分级预览、TOCTOU 复核与 `pre-restore` 单调用回滚（ADR 0012）                                                                                         |
| 本地 Git、推送与 PR          | `git_delivery/`、`git/`、`pull_requests/`                                                                          | 经纯叶模块 `git_delivery/` 彻底断开 `git/` 与 `pull_requests/` 双向耦合；统一异步 `ManagedChild` `GitCli`、经 `GitWriteLeaseGate` + `WorktreeRemovalGate` 互斥写操作；高频本地 Git、受控非强推与 `gh` CLI 集成（ADR 0007 / 0013） |
| 会话进阶操作                 | `runtime/compaction/`、`runtime/session_ops/`、`storage/session_ops/`                                              | 单活跃绑定、压缩、分叉、安全导入、单向确定性交接与内嵌有界子 Agent 轨迹（ADR 0014）                                                                                                                                               |
| 规则技能与外部 MCP           | `extensions/`（`ExtensionsCoordinator`）                                                                           | 只读发现规则与技能（绝不代拼提示词）、独立有界发现缓存、SHA-256 摘要信任门禁、6 家陌生工作区拦截、按会话原生直传与 `rmcp` 按需探活（ADR 0015）                                                                                    |
| 用量、定价与配额             | `usage/`（`UsageCoordinator`）、`storage/usage/`                                                                   | Pamu 单源明细与自然日滚存、`models.dev` 纳美元动态定价与三态可信度、被动带内配额窗口（ADR 0016）                                                                                                                                  |
| 灾备、终端、文件、附件与诊断 | `storage/backup.rs`、`storage/recovery.rs`、`terminal/`、`workspace_files/`、`attachments/`、`diagnostics_bundle/` | 在线快照与冷替换、托管 PTY 与 `vte` 裁剪、只读预览、`nucleo-matcher` 无锁扫描索引、ripgrep 搜索、`BatchingDebouncer` 共享防抖监听、两阶段附件、离线脱敏诊断包（ADR 0006–0009 / 0017）                                             |

## 验证落点

- **适配器回放**（`core/adapters/*/tests/`）：探测、多实例隔离、流式事件、审批/表单问答、恢复、信任拦截、外部 MCP 直传与配额提取。
- **跨层集成验收**（`core/runtime/tests/`）：围绕 `AgentRuntime` / `RuntimeServices` 公共门面验证「正常 / 中断 / 达界 / 超界」样本。
- **桌面宿主单测**（`apps/desktop/src-tauri/src/**/tests.rs`）：覆盖 `host_store/`、`providers/`、`commands/`（全量 `MainWindow` 守卫校验）、`lifecycle/` 与 `updater/`。
