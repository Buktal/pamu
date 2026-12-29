# ADR 0003 · 本地数据所有权与版本保护

- **Status**: Revised
- **Scope**: `core/runtime/src/storage/`、`apps/desktop/src-tauri/src/host_store/`
- **Context**: 须物理隔离桌面壳状态与宿主无关 Runtime，保障并发流式写无锁冲突、凭据零明文落盘、低版本不破坏高版本数据。

## Decision & Invariants

### `agent.sqlite3`（Rust Runtime 独占）

- **单一基线**：仅支持 `PRAGMA user_version = 1`（17 张表，移除 `workspace_extension_trusts`，于 `workspaces` 增 `auto_run_worktree_setup` 布尔列，含 `thread_session_cursors`，完整基线与快照均由同一 DDL 源定义，零旧版本迁移或加列兼容层）。非空 `v0` 库、缺少任一 17 张基线表或外键校验失败的数据库/快照在切换 WAL 或写事务前 Fail-Closed 拒开并保留原文件；建表与启动对账用 `BEGIN IMMEDIATE`。全表 `STRICT`（纯复合键表叠加 `WITHOUT ROWID`），辅以精确 `CHECK` 不变量与稳态零行活跃态部分索引。
- **PRAGMA 顺序**：`busy_timeout = 5000` → `trusted_schema = OFF` →（仅新建库 `auto_vacuum = INCREMENTAL`）→ `journal_mode = WAL` → `synchronous = NORMAL` → `checkpoint_fullfsync = ON` → `foreign_keys = ON` → `temp_store = MEMORY` → `cache_size = -16384` → `mmap_size = 0` → `journal_size_limit = 67108864` → `analysis_limit = 400` → `optimize = 0x10002`（只读连接池叠加 `trusted_schema = OFF` + `query_only = ON`；空闲 `PRAGMA shrink_memory;`；退出 `PRAGMA analysis_limit = 400; PRAGMA optimize;`）。Unix 平台对数据库主文件、`-wal`/`-shm` 旁路文件及临时快照尽最大努力收紧为 `0o600` 权限。候选恢复快照只读打开后第一时间执行 `PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;`，再执行 `PRAGMA integrity_check;`、`PRAGMA foreign_key_check;` 与 17 表完整性校验。全表查询使用 `prepare_cached()`，跨层遵循 `unsafe_code = "forbid"`。
- **读写分离**：单专用写线程 + `r2d2_sqlite` 只读连接池（经 `spawn_blocking`），隔离快照备份/FTS5/用量查询与实时流写。选用 `rusqlite`（`bundled`、`backup`）。
- **句柄边界**：记录应用数据根目录与主库真实路径供快照目标校验；释放句柄即关闭异步读写准入（禁返停机占位库），已准入读操作按读写锁顺序结算。

### `settings.json`（Tauri 宿主独占）

- **schema v1**：`CURRENT_SETTINGS_VERSION = 1`，存首帧渲染、窗口几何、Provider 实例、外部 MCP 非敏感元数据（含 `autoCheckUpdates`、`autoDownloadAndInstallUpdates`、`autoArchiveEnabled`、`autoArchiveAfterDays`（`3`/`7`/`14`/`30`）、`closeToTray`、`preferredExternalEditor`、`uiFontSize`/`codeFontSize` `12–20px`、`uiZoomPercent` `80–150%`、`outboundProxy`、`disabledUserSkills`、`workspaceReasoningEfforts`、一等 `baseUrl`/`apiKeySecretRef`）。
- **写入校验**：同目录 temp 文件同步落盘后原子替换；落盘前完成全量校验（含出站代理客户端构建；禁 `customUrl` 内嵌 `user:pass@`，错误禁回显原始代理 URL）。仅接受当前版本，低版本拒启并提示显式重置（保留原文件）。

### `secrets.enc`（`InstanceSecretStore`）

- **信封加密**：OS `keyring` 仅存 1 把 32B 主密钥（内存 `Zeroizing` 缓存）；经 `SecretBatchPatch` 单次原子批事务多槽位读写（失败回滚新分配引用）；`chacha20poly1305`（`XChaCha20Poly1305`，192-bit 随机 Nonce）原子替换写 `<data_dir>/secrets.enc`。`settings.json` 仅存不透明 `sec_*` 引用。
- **Fail-Closed 策略**：无系统密钥环、或主密钥丢失但 `secrets.enc` 存在时一律 Fail-Closed 报错并提示显式重置。Provider 引用 `sec_*` 缺失拒启该实例；外部 MCP 引用 `sec_*` 或环境变量缺失仅跳过该条并发诊断告警（手动探活显式报错）。

### 辅助存储与高版本/损坏保护

- **ACP 离线缓存**：`cache/acp-registry.json` 同目录 temp 原子替换（`<= 1 MiB`、`<= 512` 条）。
- **草稿持久化**：Lexical 草稿存 `agent.sqlite3` `thread_drafts`（64 线程 LRU、`256 KiB` UTF-8 截断、300ms 防抖、随线程硬删级联）。
- **版本与损坏**：数据库或设置版本高于当前值时拒启且零覆写。当前版本 `settings.json` 损坏、超 `1 MiB` 或校验失败时改名 `settings.json.corrupt-<ts>-<rand>` 并回退默认继续启动；`agent.sqlite3` 启动失败交宿主原生弹窗（ADR 0017）。

## Rejected & Trade-offs

- **Rejected**: `tauri-plugin-sql` / SQLx（耦合 Tauri 且冲突 `libsqlite3-sys` `links = "sqlite3"`）；跨 `user_version` 旧版本（`v0`）迁移、OS 可用空间预检；明文目录或 Windows `whoami`/`icacls`；无密钥环静默回退明文。
- **Trade-off**: 无 Secret Service 的纯无头 Linux 环境无法保存敏感凭据；未签名 macOS 开发构建需处理 Keychain 重复提示。
