# 底层平台模块、桌面宿主单容器与 Runtime 零阻塞锁不变量

状态：已采纳

## 背景

随多 Provider 适配器与同级子系统演进，Rust 后端出现四类结构性耦合：

1. **包依赖倒置**：`core/runtime` 在 11 个生产文件中向下依赖 `core/adapters/support` 获取进程树托管、共享 HTTP 代理与工具分类，同时 `core/provider-api/src/util.rs` 混入大量 OS 文件/路径/进程辅助函数。
2. **宿主托管状态碎片化**：`apps/desktop/src-tauri` 分散注册 22 个独立 `app.manage(...)` 槽位与 3 个 `OnceLock<Arc<SettingsStore>>` 循环延迟适配器，且线程与终端流订阅注册表重复实现、未纳入 `ExitCoordinator` 任务追踪。
3. **Runtime 巨型锁阻塞与同级循环耦合**：`RuntimeInner` 聚合 42 个字段、6 个单方法退出摘要 trait 与 15 个构造后 setter；`tokio::sync::Mutex<State>` 内直接执行同步 SQLite 读写、最高 40 MiB 信任摘要哈希与 50 MiB 附件拷贝，阻塞全线程流式响应与审批；3 个独立 `GitCli` 各自缓存并用 OS 线程 + 15 ms 轮询执行 Git，`git` 与 `pull_requests` 形成 crate 内双向循环依赖。
4. **跨适配器协议脆弱与重复**：`read_bounded_line` 在 `tokio::select!` 中取消不安全导致大帧截断断连；6 家适配器重复实现短命令 RPC、自定义模型合并、权限门禁、子 Agent 状态机与凭据脱敏。

## 决策

- **底层 `core/platform`（`pamu-platform`）与纯契约 `core/provider-api`**：
  - 新增工作区底层 crate `core/platform`（`pamu-platform`），与 `core/provider-api` 保持**互相零依赖**的平级底层定位，统一承载无业务依赖的平台与 OS 原语：`process-wrap` 进程树托管（含 `process_tree.rs` FFI 隔离）、唯一共享 `reqwest::Client` 与出站代理池、`fs_atomic`（含 Windows 瞬态锁重试与符号链接安全删除）、`dirs` 跨平台目录解析（兼容显式环境变量覆盖）、以及修复 Unix 缺失父级符号链接绕过的 `canonicalize_future_path`。
  - `core/runtime` 彻底移除对 `core/adapters/support` 的依赖，形成严格自上而下单向 DAG：`src-tauri` → `core/runtime` / `core/adapters/*` → `core/provider-api` & `core/platform`。`core/provider-api` 收敛为纯跨层契约、类型化错误（`ProviderError`、`InstanceResolveError`，禁止无类型 `Result<_, String>`）、持久化启动配置与运行时凭据上下文分离（`ProviderLaunchSpec` vs `ResolvedProviderLaunch`）、`ToolKind` 分类与脱敏原语。
- **桌面宿主单一托管容器（`DesktopHost`）**：
  - 兑现 ADR 0018 预留项：将 `apps/desktop/src-tauri` 全部 22 个 `app.manage(...)` 槽位收敛为单一两阶段托管容器 `DesktopHost`（同步阶段构造 `Startup`/`ExitCoordinator`/`TrayState`/`AntigravityAuthManager`/`MarketplaceManager`/`LocalLogs`/`UpdateManager`，存储打开阶段一次装配 `OnceLock<OpenedHostServices>` 容纳 `SettingsStore`、内存缓存主密钥的 `InstanceSecretStore`、`RuntimeServices` 与流订阅注册表），彻底消除全部 3 个循环 `OnceLock<Arc<SettingsStore>>` 延迟适配器。
  - 将线程与终端流订阅注册表合并为泛型 `StreamSubscriptionRegistry<T>`，所有订阅转发协程统一纳入 `ExitCoordinator` 的 `TaskTracker` 与 `CancellationToken`，停机时拒绝新订阅并有序排空。
- **Runtime 组合收敛与 `Mutex<State>` 零阻塞 I/O 不变量**：
  - 将 6 个退出摘要 trait 合并为单一 `ExitBlockerSource`（同步删除已恒为 0 的 `ExternalMcpExitSummaryProvider`），以不可变 `RuntimeBuilder` 替代 15 个构造后 setter；将用量统计与扩展发现分别拆为独立同级深模块 `UsageCoordinator` 与 `ExtensionsCoordinator`，并将只读为主的目录/扩展缓存迁出 `Mutex<State>`。
  - 确立硬不变量：**持有 `tokio::sync::Mutex<State>` 期间严禁执行任何磁盘、SQLite、Git 或网络阻塞 I/O**；信任摘要计算、附件认领/拷贝/删除与 SQLite 读写全部在锁外经 `spawn_blocking` 完成；三处重复的轮次预派发流程合并为单一原语，并修正 `capture_before` 期间中断破坏写租约互斥的缺陷。
  - `GitService`、`CheckpointService` 与 `ManagedWorktreeService` 共享唯一异步 `Arc<GitCli>`（基于 `ManagedChild`，消除每命令多 OS 线程与 15 ms 轮询）；提取共享 `git_delivery` 模块使 `pull_requests` 单向依赖 `git`；Worktree 拆除纳入 `GitService` 外部写租约检查与 `WorktreeRemovalGate`，拆除前主动停止对应目录与 `.git` 监听器。
- **适配器公共深模块与取消安全帧解析**：
  - 用 `tokio-util` `FramedRead` + `LinesCodec`（按 `max_bytes + 1` 配置并二次校验去 `\r` 长度）彻底替代取消不安全的 `read_bounded_line`。
  - 在 `core/adapters/acp` 与 `core/adapters/codex` 分别抽取短命令 `AcpEphemeralClient` 与 `CodexRpcClient`（强制默认注入 `secret_values` 脱敏，避免污染 `core/adapters/support` 依赖）；在 `core/adapters/support` 抽取共享 `merge_custom_models`、Rust 侧统一 `PermissionGate` 与有界 `SubagentRegistry`；将 `packages/claude-bridge` 工具与失败分类收敛回 Rust 侧；修复 Pi `extension.js` 路径词法折叠导致的符号链接逃逸；全仓统一按 `GLOSSARY.md` 将 `Driver` 重命名为 `Provider`（`ProviderKind`/`ProviderConfig`/`BuiltinProvider`），`storage::TurnCheckpoint` 重命名为 `TurnFlushBatch`，`ExternalMcpRouter` 重命名为 `ExternalMcpProber`。

## 权衡

- **收益**：彻底消除后端循环依赖、全局锁卡顿、取消不安全断流与跨适配器凭据泄露，宿主状态与错误契约显著收敛，为 `tauri-specta` v2 全量切换与 1.0 稳定版提供干净深模块底座。
- **代价**：一次性重构工作区包拓扑与跨端术语命名（因尚未发布 1.0，零向后兼容负担）。
