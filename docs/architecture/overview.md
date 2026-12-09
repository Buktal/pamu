# Pamu 系统架构

## 进程与传输

```mermaid
flowchart LR
    UI["React WebView"] <-->|"Tauri IPC"| Host["Tauri 桌面宿主"]
    Host <--> Runtime["Rust Agent Runtime"]
    Host <--> Secrets[("实例凭据存储 secrets/")]
    Host <--> Settings[("桌面设置 settings.json")]
    Host --> Installer["串行安装、升级与安全卸载引擎"]
    Host <--> Marketplace["智能体市场与 ACP Registry 离线缓存"]
    Host --> DiagBundle["离线脱敏诊断包 (<= 10 MiB .zip)"]
    Host <--> Updater["Tauri v2 自动更新 (Ed25519)"]
    Runtime <--> Adapter["Provider 适配器（5 内置 + 通用 ACP）"]
    Adapter <--> Agent["外部 Agent CLI / 服务"]
    Runtime --> DB[("SQLite (agent.sqlite3)")]
    Runtime <--> BackupRecovery["存储快照灾备与恢复"]
    Runtime <--> Extensions["扩展控制面与 ExternalMcpRouter"]
    Runtime <--> Usage["用量统计与动态定价"]
    Extensions <-->|"上游 Stdio / HTTP / SSE"| ExtMcp["外部 MCP 服务"]
    Adapter -.->|"127.0.0.1 回环 HTTP / Stdio 桥"| Extensions
    Host <--> WorkspaceFS["WorkspaceFilesService"]
    Host <--> GitCLI["GitService"]
    Host <--> PullRequests["PullRequestService"]
    Host <--> Worktrees["ManagedWorktreeService"]
    Host <--> Checkpoints["CheckpointService"]
    Host <--> Terminal["TerminalManager (portable-pty)"]
    Host <--> Attachments["AttachmentService"]
```

- Tauri 宿主进程经 `RuntimeServices::open_with_resolver` 一次装配线程编排核心 `AgentRuntime` 与同级深模块子系统句柄（`TerminalManager`、`GitService`、`PullRequestService`、`ManagedWorktreeService`、`CheckpointService`、`WorkspaceFilesService`、`AttachmentService`），共享统一的 `WorkspaceRoots`、`ExecutionRoot` 归属校验、弱引用生命周期钩子与退出屏障，以及宿主侧桌面设置、受限凭据存储、串行安装引擎、离线脱敏诊断包导出与自动更新管理器，各窗口共享线程状态。
- Tauri IPC 按领域分片直连 `AgentRuntime` 与同级子系统句柄；规划中的本地 MCP 服务端复用同一 `RuntimeServices` 句柄边界。

## 目录结构

工作区顶层按四域平级组织（`apps/`、`packages/`、`core/`、`scripts/`），生产源码与测试目录物理隔离，并由 `scripts/check-structure.mjs` 纳入 `bun run check:ci` 静态守护。

```text
Pamu/
├─ apps/
│  └─ desktop/                          # Tauri 桌面应用壳
│     ├─ ui/                            # 前端生产源码（零测试与测试桩文件）
│     │  ├─ agent/                      # 唯一后端入口（tauri/{bridge.ts,desktopAdapter.ts,runtime/,host/}、projection/ 与领域门面）
│     │  ├─ components/                 # components/ui/（shadcn 生成原语）与跨 feature 组合组件及窄门面深模块（code-view/、file-icon/、markdown/）
│     │  ├─ features/                   # 20 个垂直切分的业务界面域（checkpoints、composer、extensions、git、marketplace、provider-switch、providers、pull-requests、session-import、settings、shell、storage、subagents、terminal、threads、updater、usage、workspace-pane、workspaces、worktrees）
│     │  ├─ i18n/                       # 顶层国际化聚合模块（汇聚各域词条与错误格式化）
│     │  ├─ state/                      # 跨 feature 壳层领域 store（零反向导入 features/、components/、i18n/）
│     │  ├─ lib/                        # 纯通用基础工具与无头注册表（零反向导入 features/、components/、i18n/）
│     │  └─ App.css / App.tsx / main.tsx
│     ├─ test/                          # 独立前端测试树（support/ 测试桩及各域单测/验收测试）
│     ├─ src-tauri/                     # Rust 桌面宿主壳
│     │  ├─ src/                        # main.rs、lib.rs、commands/（含 runtime/subscriptions.rs）、lifecycle/（startup、recovery、window、exit、local_logs、run_marker）、host_store/（settings、external_mcp*、secrets、data_recovery）、providers/（instances、antigravity_auth、codex_auth_watcher、installer/、marketplace/）、diagnostics_bundle.rs、updater/
│     │  ├─ capabilities/               # Tauri v2 最小权限声明
│     │  ├─ installer/windows/          # NSIS 安装向导模板与目录校验入口（setup.nsh）
│     │  ├─ windows/hooks.nsi           # 安装目录防重叠与卸载数据边界钩子
│     │  └─ tauri*.conf.json / Cargo.toml
│     └─ package.json / index.html / vite.config.ts
├─ packages/
│  └─ contracts/                        # @pamu/contracts：Rust 单源生成的 provider.ts / runtime.ts / host.ts / constants.ts 与 index.ts
├─ core/                                # 与宿主无关的平级 Rust 核心包容器
│  ├─ provider-api/                     # pamu-provider-api：适配器契约、多实例配置、外部 MCP 与交互/用量共享类型（零上游依赖）
│  ├─ runtime/                          # pamu-agent-runtime：编排核心、SQLite 存储与同级子系统
│  │  ├─ src/                           # runtime/、session_ops/、workspace/、storage/（v9 含 backup.rs 与 recovery.rs）、usage/、extensions/（含 mcp_router/）、turn/、attachments/、checkpoints/、workspace_files/、git/、pull_requests/、worktrees/、terminal/、diagnostics_bundle/、marketplace/、host_contracts/、redaction/、support/、model/、error/、contracts_export/、export.rs、diagnostics.rs、lib.rs
│  │  └─ tests/                         # 经公共门面测试跨层边界与容量上界的集成验收套件
│  ├─ adapters/                         # registry/（5 原生集成 + 通用 ACP）、claude/（含 bridge/）、codex/、antigravity/、opencode/、pi/、acp/、support/
│  └─ testing/                          # 集成回放 harness
├─ scripts/                             # check-ci.mjs、check-fast.mjs、check-design-tokens.mjs、check-licenses.mjs、check-structure.mjs、structure-code-rules.mjs、release/、test/
├─ docs/                                # 唯一父索引树形文档目录
└─ Cargo.toml / package.json / tsconfig.json / biome.json
```

## 模块边界

- **跨层传输与契约边界**：React 组件仅通过 `apps/desktop/ui/agent/` 单一入口调用后端，`tauri/bridge.ts` 是 `@tauri-apps/api` 在前端的唯一引用点；跨语言 DTO、显形容量常量与事件名以 Rust 为唯一事实来源，经 `ts-rs` 单源生成至 `@pamu/contracts`（`packages/contracts/`）。宿主 IPC 命令统一受 `MainWindow` 守卫保护，命令拒绝在传输边界单点解码为带稳定 `命令失败码` 与 `Pamu 错误编号` 的结构化失败（参见 ADR 0010）。`core/` 与 Tauri 类型完全解耦，通过 `ProviderInstanceResolver`、`ExternalMcpResolver`、`ManagedWorktreeRootsProvider` 与 `WorktreeUnsavedBuffersProvider` 端口消费宿主上下文。
- **宿主启动序列与本地日志**：桌面宿主严格按 `单实例接管 -> 本地日志 -> 只读校验 settings.json -> 打开校验 agent.sqlite3 -> 提交设置与运行标记 -> 创建主窗口并等待首屏就绪` 顺序启动（`apps/desktop/src-tauri/src/lifecycle/{startup,local_logs,run_marker,recovery}.rs`）。启动阶段先以 `PendingSettings::inspect` 只读核验 `settings.json`（v5，单文件上限 **1 MiB**，损坏或超限隔离为 `settings.json.corrupt-*` 并回退默认）与 `agent.sqlite3`（schema v9），待双版本门禁均通过后再提交写入与 `running` 运行标记；任一文件来自更高版本时严禁修改磁盘并转入只读「启动排障模式」。首屏就绪超时预算为 **20 秒**，致命初始化失败由宿主原生弹窗呈现阶段、摘要、`Pamu 错误编号`与日志目录入口；强退后下次启动自动关联上次运行记录。本地轮转日志单文件上限 **5 MiB**、总保留上限 **50 MiB** 或 **7 天**（先到即清理）。
- **本地数据所有权与快照灾备**：`AgentRuntime` 是 `agent.sqlite3`（schema v9）的唯一业务写入方；桌面宿主独占 `settings.json`（v5，含最多 **64** 个 Provider 实例、**64** 个用户级外部 MCP 与 **16** 项历史受管 Worktree 根目录）、受限 `secrets/`（仅保存 `sec_*` 引用，明文凭据绝不落入设置、数据库、日志或前端状态）及 `cache/`（`acp-registry.json`、`model-pricing.json`）；WebView 内存独占未提交草稿与编辑缓冲（参见 ADR 0003）。`core/runtime/src/storage/{backup,recovery}.rs` 负责迁移前同卷空间预检（`2 × DB + 32 MiB`）与自动保护快照、`<data_dir>/backups/` 双上界淘汰（**5 份 / 1 GiB**，恒保护最新 1 份与当前恢复源）、**24 小时**孤儿 `.tmp` 清理，以及 **2 GiB** 外部快照校验与 `release_storage_handles` 句柄释放后的冷替换恢复。应用内清理向导与 Windows NSIS 安装/卸载钩子（`apps/desktop/src-tauri/installer/windows/setup.nsh` → `apps/desktop/src-tauri/windows/hooks.nsi`）严守数据归属边界，默认保护受管 Worktree 并绝不触碰用户工作区与外部 CLI 凭据（参见 ADR 0017）。
- **统一 `ExecutionRoot` 跨子系统契约**：`WorkspaceRoots` 与全部同级子系统（`WorkspaceFilesService`、`GitService`、`PullRequestService`、`ManagedWorktreeService`、`CheckpointService`、`TerminalManager`、`ExternalMcpRouter`、`ExitCoordinator`）及前端分桶统一按经后端归属校验的 `ExecutionRoot = (workspaceId, worktreePath?)` 寻址，前端绝不以裸路径绕过 `工作区路径边界`（统一由 `core/runtime/src/workspace_files/` 与 `workspace/` 执行 `realpath` 归属校验，拦截 `..`、越界/悬空/成环符号链接、`.git` 元数据与 Windows NTFS 别名）。不同 `ExecutionRoot` 拥有独立 FIFO `写租约` 与并行本地 Git 写能力（跨 Worktree 共享仓库元数据按 `git_common_dir` 串行加锁），同一 `ExecutionRoot` 内 Agent 写入轮次与 `GitService` 写操作互斥（参见 ADR 0006、ADR 0007、ADR 0011、ADR 0013）。
- **跨层安全退出与自动更新屏障**：前端经 `shell_sync_unsaved_buffers` 将全部 `ExecutionRoot` 的未保存编辑缓冲摘要（上限 `MAX_UNSAVED_EXIT_BUFFERS = 128`）同步至宿主 `ExitCoordinator`（`apps/desktop/src-tauri/src/lifecycle/exit.rs`），与 `RuntimeExitSummary` 汇聚的活跃轮次、待处理交互请求、在途受管 Worktree 创建、在途检查点恢复、在途 Git 远端交付、在途上下文压缩、运行中 PTY 终端、在途本地 Git 写操作、在途外部 MCP 工具调用（空闲 MCP 进程不拦截）及宿主活跃安装器任务共同构成统一退出与更新重启屏障（显式退出总预算 **15 秒**，参见 ADR 0017）。桌面自动更新（`apps/desktop/src-tauri/src/updater/`）强制单飞状态机、**512 MiB** 下载上界、`https://` 或回环端点白名单及内置 **Ed25519** 公钥验签，经退出屏障结算并回收派生子进程树后再交接安装（参见 ADR 0009）。
- **扩展控制面、用量统计与离线脱敏诊断包**：`ExternalMcpRouter`（`core/runtime/src/extensions/mcp_router/`）经 `127.0.0.1` 回环 Streamable HTTP（每连接随机临时 Bearer Token，ACP stdio 桥回退）向全 6 家 Provider 零上游凭据注入，并与两层工作区信任隔离协同防止陌生工作区自动激活扩展（参见 ADR 0015）。`Usage` 子系统（`core/runtime/src/usage/`、`storage/usage/`）以单数据集（`origin = pamu | external_cli`）统一实时捕获与外部日志增量扫描，结合 **16 MiB** 动态定价目录输出严格三态成本可信度（参见 ADR 0016）。`DiagnosticBundleBuilder`（`core/runtime/src/diagnostics_bundle/`）纯离线按白名单装配 `manifest.json`、`environment.json`、`settings.redacted.json`、`providers.redacted.json`、`external_mcp.redacted.json` 与 `logs/*.jsonl`，硬排除 `secrets/`、`agent.sqlite3*`、工作区源码与终端滚动缓冲，经三层脱敏后严格限制在 **10 MiB** 以内并支持启动排障模式离线导出（参见 ADR 0009）。
- **确定性静态架构门禁**：`scripts/check-structure.mjs` 与 `scripts/structure-code-rules.mjs` 纳入 `bun run check:structure` 与 `bun run check:ci`，自动拦截生产目录测试混入（TS/JS 测试/测试桩与 Rust `src/` 内联测试块/嵌套 `tests/`/拆散 `*_tests.rs`）、跨层反向依赖（`ui/lib/`、`ui/state/` 与 `core/provider-api/Cargo.toml`）、手写生产单文件超 **800 行**及单目录平铺手写生产文件超 **15 个**等结构违规。

## 模块文档

- [Agent Runtime 架构](agent-runtime.md)
- [桌面 UI 层架构](ui-layer.md)
