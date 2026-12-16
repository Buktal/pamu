# Pamu 系统架构

## 进程与传输

```mermaid
flowchart LR
    UI["React WebView"] <-->|"Tauri IPC"| Host["Tauri 桌面宿主"]
    Host <--> Runtime["Rust Agent Runtime"]
    Host <--> Secrets[("加密凭据 secrets.enc + OS Keyring")]
    Host <--> Settings[("桌面设置 settings.json")]
    Host <--> Tray["系统托盘、未聚焦通知与 KeepAwake"]
    Host <--> Marketplace["ACP Registry 离线缓存与发现"]
    Host --> DiagBundle["流式脱敏诊断包 (<= 10 MiB .zip)"]
    Host <--> Updater["Tauri v2 自动更新 (Ed25519)"]
    Runtime <--> Adapter["Provider 适配器（5 原生 + 通用 ACP）"]
    Adapter <--> Agent["外部 Agent CLI / 服务"]
    Runtime --> DB[("SQLite (agent.sqlite3)")]
    Runtime <--> BackupRecovery["存储快照灾备与恢复"]
    Runtime <--> Extensions["扩展控制面与外部 MCP 按会话直传 (rmcp)"]
    Runtime <--> Usage["Pamu 单源用量与 models.dev 定价"]
    Extensions <-->|"rmcp 按需探活"| ExtMcp["外部 MCP 服务"]
    Adapter -.->|"每会话原生直传配置"| ExtMcp
    Host <--> WorkspaceFS["WorkspaceFilesService (只读预览 + ripgrep)"]
    Host <--> GitCLI["GitService"]
    Host <--> PullRequests["PullRequestService"]
    Host <--> Worktrees["ManagedWorktreeService"]
    Host <--> Checkpoints["CheckpointService"]
    Host <--> Terminal["TerminalManager (portable-pty + vte)"]
    Host <--> Attachments["AttachmentService"]
```

- Tauri 宿主进程经 `RuntimeServices::open_with_resolver` 一次装配线程编排核心 `AgentRuntime` 与同级深模块子系统句柄（`TerminalManager`、`GitService`、`PullRequestService`、`ManagedWorktreeService`、`CheckpointService`、`WorkspaceFilesService`、`AttachmentService`），共享统一的 `WorkspaceRoots`、`ExecutionRoot` 归属校验、弱引用生命周期钩子、全局出站代理配置（唯一共享 `reqwest::Client`）与退出屏障，以及宿主侧桌面设置、OS Keyring 加密凭据存储、系统托盘与 `KeepAwake`、流式脱敏诊断包导出与自动更新管理器，各窗口共享线程状态。
- Tauri 宿主采用原生 `tauri::generate_handler![]` 统一路由（全部业务命令受 `MainWindow` 提取器守卫），直连 `AgentRuntime` 与同级子系统句柄；规划中的本地 MCP 服务端复用同一 `RuntimeServices` 句柄边界。

## 目录结构

工作区顶层按四域平级组织（`apps/`、`packages/`、`core/`、`scripts/`），生产源码与测试目录物理隔离，并由 `scripts/check-structure.mjs` 纳入 `bun run check:ci` 静态守护。

```text
Pamu/
├─ apps/
│  └─ desktop/                          # Tauri 桌面应用壳
│     ├─ ui/                            # 前端生产源码（零测试与测试桩文件）
│     │  ├─ agent/                      # 唯一后端入口（单一类型化 bridge.ts、transport.ts、projection/ 与领域门面）
│     │  ├─ components/                 # components/ui/（shadcn 原语）与跨 feature 组合组件及窄门面深模块（code-view/、file-icon/、markdown/、task-confirmation/、thread-dialogs/）
│     │  ├─ features/                   # 8 个垂直业务域（extensions、providers、settings、shell、terminal、threads、usage、workspace），shell/ 为组合根
│     │  ├─ i18n/                       # 顶层国际化聚合模块（汇聚各域词条与错误格式化）
│     │  ├─ state/                      # 跨 feature 壳层领域 store（零反向导入 features/、components/、i18n/）
│     │  ├─ lib/                        # 纯通用基础工具与无头注册表（零反向导入 features/、components/、i18n/）
│     │  └─ App.css / App.tsx / main.tsx
│     ├─ test/                          # 独立前端测试树（support/ 测试桩及各域单测/验收测试）
│     ├─ src-tauri/                     # Rust 桌面宿主壳
│     │  ├─ src/                        # main.rs、lib.rs（原生 generate_handler![]）、commands/、lifecycle/（startup、native_failure、window、exit、session_end、local_logs、crash、run_marker、tray、keep_awake）、host_store/（settings、external_mcp*、secrets、data_reset）、providers/（instances、instance_patches、antigravity_auth、codex_auth_watcher、marketplace/）、diagnostics_bundle.rs、updater/
│     │  ├─ capabilities/               # Tauri v2 最小权限声明
│     │  ├─ windows/hooks.nsi           # 官方 NSIS 模板钩子（安装目录防重叠与卸载数据边界）
│     │  └─ tauri*.conf.json / Cargo.toml
│     └─ package.json / index.html / vite.config.ts
├─ packages/
│  └─ contracts/                        # @pamu/contracts：Rust 单源生成的 provider.ts / runtime.ts / host.ts / constants.ts 与 index.ts
├─ core/                                # 与宿主无关的平级 Rust 核心包容器
│  ├─ provider-api/                     # pamu-provider-api：适配器契约、多实例配置、外部 MCP 与交互/用量共享类型（零上游依赖）
│  ├─ runtime/                          # pamu-agent-runtime：编排核心、SQLite 存储与同级子系统
│  │  ├─ src/                           # runtime/、session_ops/、workspace/、storage/（15 表单一基线 schema v1，StoreHandle 读写分离 + drafts/）、usage/、extensions/（含 mcp_router/）、turn/、attachments/、checkpoints/、workspace_files/、git/、pull_requests/、worktrees/、terminal/、diagnostics_bundle/、marketplace/、host_contracts/、redaction/、support/、model/、error/、contracts_export/、export.rs、diagnostics.rs、lib.rs
│  │  └─ tests/                         # 经公共门面测试跨层边界与容量上界的集成验收套件（多文件套件统一收口为单一入口 `tests/integration/main.rs`）
│  ├─ adapters/                         # registry/（5 原生集成 + 通用 ACP）、claude/（含 bridge/）、codex/、antigravity/、opencode/、pi/、acp/、support/
│  └─ testing/                          # 集成回放 harness
├─ scripts/                             # build-claude-bridge.mjs、check-changed.mjs、check-ci.mjs、check-fast.mjs、typecheck.mjs、check-design-tokens.mjs、check-licenses.mjs、check-structure.mjs、structure-code-rules.mjs、check-contracts-symmetry.mjs、contracts-symmetry/、release/、test/
├─ docker/                              # ci.Dockerfile（GHCR 云端预构建 Linux CI 镜像）
├─ docs/                                # 唯一父索引树形文档目录
└─ Cargo.toml / package.json / tsconfig.json / biome.json / lefthook.yml
```

## 模块边界

- **跨层传输与契约边界**：React 组件仅通过 `apps/desktop/ui/agent/` 单一入口调用后端，`ui/agent/bridge.ts`（`invokeCommand` / `listenEvent`）是 `@tauri-apps/api/*` 在前端的唯一引用点；跨语言 DTO、显形容量常量与事件名以 Rust 为唯一事实来源，经 `ts-rs` 单源生成至 `@pamu/contracts`（`packages/contracts/`）。宿主全部 IPC 命令统一受 `MainWindow` 提取器守卫保护，命令拒绝在传输边界单点解码为带稳定 `命令失败码` 与 `Pamu 错误编号` 的结构化失败（参见 ADR 0010）。`core/` 与 Tauri 类型完全解耦，通过 `ProviderInstanceResolver`、`ExternalMcpResolver` 与 `ManagedWorktreeRootsProvider` 端口消费宿主上下文。
- **宿主启动序列、后台驻留与本地日志**：桌面宿主按 `单实例接管 -> Unix RLIMIT_NOFILE -> 本地日志与独立崩溃输出 -> 只读校验 settings.json -> 应用全局出站代理 -> 打开校验 agent.sqlite3 -> 提交设置与运行标记 -> 装配原生系统托盘 -> 创建主窗口并应用 uiZoomPercent / work_area 几何钳位` 启动（`apps/desktop/src-tauri/src/lifecycle/`）。设置采用 v5（含 `outboundProxy`、`uiZoomPercent`、`preferredExternalEditor`、`closeToTray`、`disabledUserSkills`），数据库采用 15 表单一基线 schema v1；设置损坏或超限隔离后回退默认，高版本文件拒开且保持原件不变。存储失败在创建 WebView 前由原生弹窗呈现摘要、错误编号及数据与日志目录；损坏或锁冲突支持显式隔离重启，高版本仅提示升级并提供目录入口与退出。首屏就绪预算为 **20 秒**。本地 JSONL 日志直接使用 `tauri-plugin-log` 写入与轮转，单文件上限 **5 MiB**，保留活跃文件与 **9 份**归档；启动时清理超过 **7 天**的受管日志并按最旧优先将既有日志收敛至 **50 MiB**。开启 `closeToTray` 后支持原生系统托盘驻留（无托盘环境自动降级为正常退出，macOS 全屏先退全屏并在退出过渡完成后隐藏）、Rust 侧封装的 `tauri-plugin-notification` 未聚焦原生 OS 通知，以及跨平台 `keepawake` 活跃轮次防休眠（结束后保留 **60 秒**宽限）。
- **本地数据所有权、加密凭据与快照灾备**：`AgentRuntime` 是 `agent.sqlite3`（15 表 schema v1，含 `composer_drafts` 与工作区默认预设字段）的唯一业务写入方，经 `StoreHandle` 拆分为单写线程（`write_tx()` `BEGIN IMMEDIATE`）与 `r2d2_sqlite` 读连接池；桌面宿主独占 `settings.json`（v5，含最多 **64** 个 Provider 实例、**64** 个用户级外部 MCP 与 **16** 项历史受管 Worktree 根目录）、OS `keyring` 主密钥（32 字节）+ `XChaCha20Poly1305` 加密的 `secrets.enc`（缺失密钥环或密钥时 Fail-Closed，明文凭据绝不落入设置、数据库、日志或前端状态）及 `cache/`（`acp-registry.json`、`model-pricing.json`、`quota-windows.json`）；WebView 内存独占只读文件预览缓存（参见 ADR 0003）。`core/runtime/src/storage/{backup,recovery}.rs` 负责一致性快照、`<data_dir>/backups/` 双上界淘汰（**5 份 / 1 GiB**，恒保护最新 1 份与当前恢复源）、**24 小时**孤儿 `.tmp` 清理，以及 **2 GiB** 外部快照校验与 `release_storage_handles` 句柄释放后的冷替换恢复。应用内重置与 Windows 官方 NSIS 模板钩子（`apps/desktop/src-tauri/windows/hooks.nsi`）严守数据归属边界，默认保护受管 Worktree 并绝不触碰用户工作区与外部 CLI 凭据（参见 ADR 0017）。
- **统一 `ExecutionRoot` 跨子系统契约**：`WorkspaceRoots` 与全部同级子系统（`WorkspaceFilesService`、`GitService`、`PullRequestService`、`ManagedWorktreeService`、`CheckpointService`、`TerminalManager`、`ExternalMcpRouter`、`ExitCoordinator`）及前端分桶统一按经后端归属校验的 `ExecutionRoot = (workspaceId, worktreePath?)` 寻址，前端绝不以裸路径绕过 `工作区路径边界`（统一由 `core/runtime/src/workspace_files/` 与 `workspace/` 执行 `realpath` 归属校验，拦截 `..`、越界/悬空/成环符号链接、`.git` 元数据与 Windows NTFS 别名）。内置代码编辑器已彻底退役，文件区聚焦只读预览、ripgrep（`ignore` + `grep-searcher`）跨文件全文搜索与外部编辑器一键打开（`preferredExternalEditor`）。不同 `ExecutionRoot` 拥有独立 FIFO `写租约` 与并行本地 Git 写能力（跨 Worktree 共享仓库元数据按 `git_common_dir` 串行加锁），同一 `ExecutionRoot` 内 Agent 写入轮次与 `GitService` 写操作互斥（参见 ADR 0006、ADR 0007、ADR 0011、ADR 0013）。
- **跨层安全退出与自动更新屏障**：宿主 `ExitCoordinator`（`apps/desktop/src-tauri/src/lifecycle/exit.rs`）汇聚 `RuntimeExitSummary` 中的活跃轮次、待处理交互请求、在途受管 Worktree 创建、在途检查点恢复、在途 Git 远端交付、在途上下文压缩、运行中 PTY 终端、在途本地 Git 写操作与在途外部 MCP 工具调用，共同构成统一退出与更新重启屏障（显式退出总预算 **15 秒**，参见 ADR 0017）。桌面自动更新（`apps/desktop/src-tauri/src/updater/{mod,policy,service}.rs`）强制单飞状态机、**512 MiB** 下载上界、严格 `https://` 端点白名单及内置 **Ed25519** 公钥验签，经退出屏障结算并由 `process-wrap` 与 `CancellationToken` / `TaskTracker` 回收派生子进程树后再交接安装（参见 ADR 0009）。
- **扩展控制面、单源用量与流式脱敏诊断包**：`ExternalMcpRouter`（`core/runtime/src/extensions/mcp_router/`）以按会话原生直传方式向受信任工作区注入授权外部 MCP 配置（OpenCode 按 `workspace_mcp_hash` 与信任态隔离进程池键，Codex 使用环境变量凭据引用），配合官方 `rmcp` 按需探活与诚实原生配置发现，并与两层工作区信任隔离协同防止陌生工作区自动激活扩展（参见 ADR 0015）。`Usage` 子系统（`core/runtime/src/usage/`、`storage/usage/`）仅以 Pamu 实时记录为唯一事实源（滚存表按 `workspace_id` 归属），结合 `models.dev` 缓存（每 1M tokens `i64` 纳美元高精度定价）输出三态成本可信度，并零轮询捕获带内 `quota_windows`、原子持久化至 `cache/quota-windows.json`、节流推送 `pamu://runtime-quota-updated` 及支持运行状态页按需手动刷新（参见 ADR 0016）。`DiagnosticBundleBuilder`（`core/runtime/src/diagnostics_bundle/`）纯离线流式按白名单装配 `manifest.json`、`environment.json`、`settings.redacted.json`、`providers.redacted.json`、`external_mcp.redacted.json` 与 `logs/*.jsonl`，硬排除 `secrets.enc`、`agent.sqlite3*`、工作区源码与终端滚动缓冲，经三层脱敏后严格限制在 **10 MiB** 以内（参见 ADR 0009）。
- **确定性静态架构、双向契约与许可门禁**：`scripts/check-design-tokens.mjs` 强制语义令牌、字号阶梯、单源 CSS 变量与手写 UI 零裸 `<button>`（动作按钮与交互行/卡片统一经 `Button`/`Pressable` 原语收口）；`scripts/check-structure.mjs` 与 `scripts/structure-code-rules.mjs` 纳入 `bun run check:structure` 与 `bun run check:ci`，自动拦截生产目录测试混入（TS/JS 测试/测试桩与 Rust `src/` 内联测试块、非 `mod <name>;` 的 `#[cfg(...test...)]` 辅助代码、嵌套 `tests/` 及拆散 `*_tests.rs`）、跨层反向依赖（`ui/lib/`、`ui/state/` 与 `core/provider-api/Cargo.toml`）、`ui/features/` 跨业务域平级互导、手写生产单文件超 **800 行**、单函数超 **100 行**及单目录平铺手写生产文件超 **15 个**等结构违规；`scripts/check-contracts-symmetry.mjs` 与 `scripts/contracts-symmetry/` 纳入 `bun run check:contracts`、`bun run check:fast` 与 `bun run check:ci`，自动校验宿主注册 IPC 命令 ↔ 前端 `ui/agent/` 导出 ↔ 生产界面/测试双向消费对称性，以及全仓能力基线与默认强调色相对 Rust 单源零手写漂移；Rust 端通过 `clippy::disallowed_methods` 禁用裸 `Command::new` 与 `PoisonError::{into_inner,get_ref,get_mut}` 强制子进程托管与 Fail-fast；第三方许可由 Fail-Closed 的 `cargo-deny` 与 `spdx-satisfies` 双轨守护；本地提交/推送经 `lefthook.yml` 挂接秒级快检与 `bun run check:changed` 增量验证。
- **独立崩溃输出**：宿主 panic hook（`lifecycle/crash.rs`）将受控摘要、共用错误编号、代码位置与有界堆栈写入 `crash.log`，不收录任意 panic 消息。堆栈文本最多 **64 KiB**，超限显式标记；文件最多 **5 MiB**，达界后覆盖单份 `crash.previous.log` 归档，总共保留两份。崩溃输出独立于普通日志写入器，失败时降级到 stderr。
- **Unix 文件描述符上限**：宿主在打开存储与创建 WebView 前将 `RLIMIT_NOFILE` 软上限提高至操作系统硬上限与 **10,240** 中的较小值；已高于该目标的软上限保持不变，不调整硬上限。读取或调整失败记录受控宿主故障并继续启动。
- **Windows 系统会话结束**：主窗口通过原生子类处理器（`lifecycle/session_end.rs`）接收 `WM_QUERYENDSESSION` 与 `WM_ENDSESSION`。查询阶段立即允许系统继续决策；取消会话结束不改变运行状态。确认会话结束后不发起 WebView 提示，直接复用退出屏障，使用 **4 秒**结算预算，超时回收受管进程并清除运行标记。所有退出入口共享单次宿主资源清理准入；显式退出及恢复或重置仍使用 **15 秒**总预算，最终宿主退出的兜底路径同样限时结算。窗口销毁时移除原生处理器并释放其上下文。

## 模块文档

- [Agent Runtime 架构](agent-runtime.md)
- [桌面 UI 层架构](ui-layer.md)：前端分层与共享任务确认。
