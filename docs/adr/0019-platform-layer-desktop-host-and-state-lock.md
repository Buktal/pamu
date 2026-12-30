# ADR 0019 · `core/platform`、`DesktopHost` 与 Runtime 零阻塞锁不变量

- **Status**: Accepted
- **Scope**: `core/platform/`、`core/provider-api/`、`core/runtime/`、`core/adapters/`、`apps/desktop/src-tauri/`
- **Context**: 消除后端包依赖倒置、宿主 22 个碎片化 `app.manage` 槽位、Runtime 巨型互斥锁阻塞 I/O、循环依赖及取消不安全帧解析。

## Decision & Invariants

### `core/platform` 与严格单向 DAG

- **`pamu-platform`（`core/platform/`）**：与 `pamu-provider-api` 保持**互相零依赖**平级叶 crate；唯一允许受控 FFI（`unsafe_code = "deny"`），统一承载：`process-wrap` 进程树托管（含 `process_tree.rs`）、`resolve_command_for_spawn`（`PATH`/`PATHEXT`、`WindowsApps` 过滤、`SET "VAR=%~dp0\..."` `.cmd` 解包直启 `node` 与 stdlib BatBadBut 防护）、将 `MISE_OFFLINE=1` 严格隔离于后台探活的 `probe_command()`、跨平台保留 Windows 反斜杠的 `tokenize_cli_args`、唯一共享 `reqwest::Client` 与同源 3 跳重定向客户端/回环 `is_loopback_url`、出站代理池（支持独立认证凭据与默认回环 `NO_PROXY` 旁路）、`fs_atomic`（Win 瞬态锁重试 + symlink 安全删）、`dirs` 路径解析（兼容显式 env 覆盖）、Windows 零水合 `is_symlink_or_name_surrogate`（`desired_access = 0` + `FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS` + `IsReparseTagNameSurrogate` 位判定，放行 OneDrive/WOF/ProjFS 等非重定向重解析点）以及 `canonicalize_future_path`。
- **单向依赖 DAG**：`apps/desktop/src-tauri/` → `core/runtime/` & `core/adapters/` → `core/provider-api/` & `core/platform/`（`core/runtime/` 零依赖 `core/adapters/support/`）。
- **纯契约 `core/provider-api/`**：仅含契约、类型化错误（`ProviderError`、`InstanceResolveError`，禁 `Result<_, String>`）、启动配置与运行凭据分离（`ProviderLaunchSpec` vs `ResolvedProviderLaunch`）、`ToolKind` 与脱敏原语。

### `DesktopHost` 两阶段单容器

- 全部托管状态收口单一 `DesktopHost`：同步阶段建 `Startup`/`ExitCoordinator`/`TrayState`/`AntigravityAuthManager`/`MarketplaceManager`/`LocalLogs`/`UpdateManager`；开库阶段一次装入 `OnceLock<OpenedHostServices>`（`SettingsStore`、`Zeroizing` 缓存主密钥的 `InstanceSecretStore`、`RuntimeServices`、流订阅注册表），消除全部循环 `OnceLock<Arc<SettingsStore>>` 延迟适配器。
- 线程与终端流合并为泛型 `StreamSubscriptionRegistry<T>`，转发协程统一纳入 `ExitCoordinator` `TaskTracker` + `CancellationToken`。

### Runtime 组合与零阻塞锁硬不变量

- 单一 `ExitBlockerSource` + 不可变 `RuntimeBuilder`；用量与扩展分别收口为 `pub(crate)` 内部深模块 `UsageCoordinator` 与 `ExtensionsCoordinator`（仅经 `AgentRuntime` 受控公开方法访问，不暴露裸协调器访问器）；只读为主的目录/扩展缓存移出 `Mutex<State>`。
- **硬不变量**：持有 `tokio::sync::Mutex<State>` 期间**严禁执行任何磁盘、SQLite、Git 或网络阻塞 I/O**。附件认领/拷贝/删除与 SQLite 读写全部在锁外经 `spawn_blocking` 完成；预派发合并单一原语，不引入执行期写租约互斥。
- `GitService`、`CheckpointService`、`ManagedWorktreeService` 共享唯一异步 `Arc<GitCli>`（`ManagedChild`）；纯叶模块 `git_delivery/` 断开 `git/` ↔ `pull_requests/` 双向耦合；Worktree 拆除仅接入 `WorktreeRemovalGate`（同仓库短 CLI 写由 `WeakKeyedLocks` 串行），拆除前主动停对应目录与 `.git` 监听。

### 适配器公共深模块与取消安全解析

- 用 `tokio-util` `FramedRead` + `LinesCodec`（配 `max_bytes + 1` 并二次校验去 `\r` 长度）替代取消不安全的 `read_bounded_line`。
- `core/adapters/acp/` 与 `core/adapters/codex/` 分别抽取 `AcpEphemeralClient`、`CodexRpcClient`（默认注入 `secret_values` 脱敏）；`core/adapters/support/` 抽取 `merge_custom_models`、`PermissionGate` 与有界 `SubagentRegistry`；Claude 工具与失败分类收敛回 Rust；修复 Pi `extension.js` 词法折叠 symlink 逃逸。
- 术语对齐 `GLOSSARY.md`：`Driver` → `Provider`（`ProviderKind`/`ProviderConfig`/`BuiltinProvider`）、`storage::TurnCheckpoint` → `TurnFlushBatch`、`ExternalMcpRouter` → `ExternalMcpProber`。

## Rejected & Trade-offs

- **Rejected**: `core/runtime` 反向依赖 `core/adapters/support`；分散 `app.manage` 槽位与 15 个构造后 setter；每条 Git 命令起 OS 线程 + 15 ms 轮询。
- **Trade-off**: 一次性完成包拓扑与跨端术语重命名（1.0 前零向后兼容负担）。
