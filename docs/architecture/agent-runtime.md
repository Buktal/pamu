# Agent Runtime 架构

适用对象：开发者与 AI Coding Agent（`core/` 包职责、Provider 契约、编排不变量与同级子系统边界）。决策依据见 ADR 0001–0021，精确常量见 `docs/reference/`。

## 包边界

| 包                     | 路径                 | 职责                                                                                                                                                                                                                                                        | 依赖规则                                                                 |
| ---------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `pamu-platform`        | `core/platform/`     | OS 进程树托管（`process-wrap` + JobObject / PGID）、跨平台同用户本地 IPC（`local_ipc`：Windows SID DACL Named Pipe 与 Unix `0700` UDS `peer_cred`）、共享出站 `reqwest::Client` 代理池、原子文件 I/O 与瞬时重试、`dirs`/symlink/`mcp-scratch/` 安全路径原语 | 零内部依赖（与 `pamu-provider-api` 互不依赖）                            |
| `pamu-provider-api`    | `core/provider-api/` | `ProviderAdapter`、`ProviderSession`、`ProviderInstanceResolver`、`ExternalMcpResolver`、能力声明、多实例配置、类型化错误、脱敏与共享交互/用量/配额类型                                                                                                     | 零内部依赖                                                               |
| `pamu-agent-runtime`   | `core/runtime/`      | `RuntimeBuilder` 一次性装配不可变 `AgentRuntime` 与 `RuntimeServices`；承担并发编排、SQLite 单基线存储、`UsageCoordinator`/`ExtensionsCoordinator`、`ExitBlockerSource` 及 9 个同级子系统                                                                   | 仅向下依赖 `pamu-platform`、`pamu-provider-api`；零依赖 `core/adapters/` |
| `pamu-adapters` 及子包 | `core/adapters/`     | 注册 5 家原生 Provider（`claude`、`codex`、`antigravity`、`opencode`、`pi`）与通用 ACP（`acp`）；共享骨架、NDJSON 缓冲、附件/认证/路径/推理强度辅助收口 `support/`                                                                                          | 仅依赖 `pamu-provider-api`、`pamu-platform`（`antigravity` 复用 `acp`）  |
| `pamu-runtime-testing` | `core/testing/`      | 基于真实 Runtime 驱动适配器的协议回放基座                                                                                                                                                                                                                   | 仅作 `dev-dependencies`                                                  |

## Provider 适配矩阵

运行时按 **Provider 实例**（`instanceId`）而非类型路由；UI 与编排层仅消费声明或握手协商后的 `ProviderCapabilities`，禁止硬编码 Provider 名称分支。

| Provider           | 传输与入口                                                                   | 隔离与核心特性                                                                                                                                                    |
| ------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code        | 系统 Node.js（`>= 18.14`）运行 `packages/claude-bridge/` TypeScript SDK 桥接 | 三段独立诊断（Node / 桥 / CLI）；`CLAUDE_CONFIG_DIR` 隔离与宿主变量清洗；四档权限、图片/PDF、原生斜杠命令、带内 `rate_limit_event` 配额与 `.claude.json` 手动刷新 |
| Codex              | stdio JSON-RPC 连接 `codex app-server`                                       | `CODEX_HOME` 与可选 `shadowHomePath` 隔离；四档权限、分页模型目录、图片附件、MCP 环境变量凭据引用、带内 `account/rateLimits/updated` 配额                         |
| Antigravity        | 复用 `pamu-adapter-acp` 实现专属 `AcpFlavor`（`agy acp`）                    | 路径+大小+mtime 指纹缓存版本；`--gemini-dir` 隔离；4 种认证与应用内 OAuth；冷启读 `model-catalog-cache.json`；单选+标准表单问答与按需 `agy usage --json`          |
| OpenCode（仅 2.x） | 本机托管 `opencode serve` 或连接远端 HTTP/SSE                                | 拒收 1.x（`opencode_v1_unsupported`）；按 `(instance_id, executable, env_fingerprint, workspace_mcp_hash)` 隔离进程池；远端 Basic Auth 与登录态探活               |
| Pi                 | stdio 连接 `pi --mode rpc` 并注入内嵌审批扩展                                | 禁覆盖 `--mode`/`--no-extensions`/`--session`（允许用户 `--extension`）；登录态探活；四档权限门禁（含路径与 symlink 越界拦截）；原生会话文件跨重启恢复            |
| 通用 ACP           | 单一 `acp` 适配器（无默认实例），支持 `local` 与官方 `registry`              | `initialize` 握手动态收敛能力；未知 `session/update` 静默容错；CLI 就绪与三类标准认证解耦；前台启动经 `ProbePreemptionCoordinator` 抢占后台探测                   |

### 统一适配器操作契约

- **探测**：解析可执行文件/远端地址与版本，上报可用性、认证状态与结构化 `diagnostics`；可用时按需触发 `refresh_quota_windows`（零后台轮询）；后台探测仅限只读。
- **目录读取**：按 `instanceId`、工作区与配置指纹缓存模型、推理强度与原生斜杠命令，合并 `customModels`，配置变更即时失效。
- **打开/恢复**：传入内存水合凭据后的 `ResolvedProviderLaunch`、工作区与可选原生会话引用，输出有序事件流。
- **轮次命令**：统一提交 `TurnInput`、轮中原生引导（`ProviderCommand::Steer`）、末轮重生成（`regenerate_turn`）、取消与交互回复，按轮次、连接代次与原生请求 ID 校验。
- **无状态辅助文本生成**：经 `ProviderAdapter::generate_text` 在空临时目录执行零工具、零会话落盘的一次性文本生成（供提交说明与 PR 草稿生成使用），支持取消并经 `ManagedChild` 回收子进程树。
- **退出**：停止接新任务并经 `process-wrap` 回收派生子进程树。

## 核心编排不变量

- **锁内零阻塞 I/O**：持有 `tokio::sync::Mutex<State>` 期间严禁执行任何磁盘、SQLite、Git 或网络阻塞 I/O；附件拷贝/删除与 SQLite 读写全部在锁外经 `spawn_blocking` 完成。
- **存储并发隔离**：`agent.sqlite3`（18 张 `STRICT` 表 / schema v1）经 `StoreHandle` 拆分单专用写线程与 `r2d2_sqlite` 读连接池；规范化路径防重复登记（`MAX_WORKSPACES = 200`）。
- **单流与活动广播**：单线程事件缓冲 512 条（`seq` 断档重拉快照），独立广播轻量全局线程活动流；重启时未终结轮次统一对账为 `interrupted`。
- **凭据脱敏与内存水合**：落库、广播与导出前按实例活跃凭据全量脱敏（`[REDACTED]`）；宿主经 `DesktopInstanceResolver` / `DesktopExternalMcpResolver` 在调用前内存水合 `secrets.enc` 凭据。
- **流订阅追踪**：桌面宿主以泛型 `StreamSubscriptionRegistry<T>` 托管线程与终端流转发协程，统一纳入 `ExitCoordinator` 的 `TaskTracker` 与 `CancellationToken`。

## 同级子系统（`core/runtime/src/`）

| 子系统                       | 目录 / 文件                                                                                                                        | 核心职责                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工作区与受管 Worktree        | `workspace/`、`worktrees/`                                                                                                         | 以 `git worktree list --porcelain -z` 与两级受管布局为唯一事实源；`.worktreeinclude` 复制、`.pamu/worktree-setup.json` 发现、共享 `Arc<GitCli>`、同步拆除闸门、拆除前监听清理与公共干净临时 Worktree 回收原语（ADR 0011 / 0021）                                                                                                                          |
| 工作区检查点                 | `checkpoints/`                                                                                                                     | 隐藏 Git ref `refs/pamu/checkpoints/...` 零污染快照、共享 `Arc<GitCli>`、冲突分级预览、TOCTOU 复核与 `pre-restore` 单调用回滚（ADR 0012）                                                                                                                                                                                                                 |
| 本地 Git、推送与 PR          | `git_delivery/`、`git/`、`pull_requests/`                                                                                          | 纯叶模块 `git_delivery/` 断开 `git/` 与 `pull_requests/` 双向耦合；共享异步 `ManagedChild` `GitCli`，本地 Git 写按仓库短锁串行并受 `WorktreeRemovalGate` 保护；非强推与 `gh` CLI 集成（ADR 0007 / 0013）                                                                                                                                                  |
| 会话进阶操作                 | `runtime/compaction/`、`runtime/session_ops/`、`storage/session_ops/`                                                              | 有界驻留会话游标（`A → B → A` `delta_resume`）、压缩、分叉、安全导入、结构化交接与内嵌有界子 Agent 轨迹（ADR 0014）                                                                                                                                                                                                                                       |
| 规则技能与外部 MCP           | `extensions/`、`mcp/`                                                                                                              | `ExtensionsCoordinator` 只读发现规则与技能（绝不代拼提示词；跟随本机非网络 symlink/junction、拦截 UNC/网络路径与成环）、独立有界缓存、逐项启停覆盖、默认透传原生项目配置与工作区 MCP（隔离 `.mcp.json` 异常）、按会话原生直传与 `rmcp` 按需探活（ADR 0015）；`mcp/` 承载宿主无关双向 MCP 协议核、无宏动态路由、5 个核心编排工具与安全治理边界（ADR 0021） |
| 用量、定价与配额             | `usage/`、`storage/usage/`                                                                                                         | `UsageCoordinator` 维护 Pamu 单源明细与自然日滚存、`models.dev` 纳美元动态定价与三态可信度、被动带内配额窗口（ADR 0016）                                                                                                                                                                                                                                  |
| 灾备、终端、文件、附件与诊断 | `storage/backup/snapshot.rs`、`storage/backup/recovery.rs`、`terminal/`、`workspace_files/`、`attachments/`、`diagnostics_bundle/` | 在线快照与冷替换、托管 PTY 与 `vte` 裁剪、只读预览（放行本机非网络 symlink/junction 及显式 `.git/*` 文件，拦截 UNC/网络路径与成环）、`nucleo-matcher` 无锁索引、ripgrep 搜索、`BatchingDebouncer` 共享防抖监听、两阶段附件、离线脱敏诊断包（ADR 0006–0009 / 0017）                                                                                        |
| 本地定时任务                 | `scheduled_tasks/`                                                                                                                 | `ScheduledTaskService` 基于 `jiff` 计算单次/锚点间隔/固定时刻计划，支持唤醒稳定门禁、`gate_command` 预检、三模式会话归属与干净临时 Worktree 回收（ADR 0020）                                                                                                                                                                                              |
| 无状态文本生成               | `text_generation/`                                                                                                                 | `TextGenerationService` 以有界并发槽与 `CancellationToken` 编排提交说明与 PR 标题/正文生成；排除锁文件噪音、严控输入/输出字节上界并在取消或退出时回收全部底层进程（ADR 0013）                                                                                                                                                                             |

## 验证落点

- **适配器回放**（`core/adapters/`）：覆盖探测、多实例隔离、流式事件、审批/表单问答、恢复、信任拦截、外部 MCP 直传与配额提取。
- **跨层集成验收**（`core/runtime/tests/`）：围绕 `AgentRuntime` / `RuntimeServices` 公共门面验证正常、中断、达界与超界样本。
- **桌面宿主单测**（`apps/desktop/src-tauri/`）：覆盖 `host_store/`、`providers/`、`commands/`（全量 `MainWindow` 守卫校验）、`lifecycle/` 与 `updater/`。
