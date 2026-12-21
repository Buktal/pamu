# 本地数据所有权与版本保护

状态：已修订

## 背景

本地持久化需隔离桌面外壳状态与宿主无关的 `core/runtime/`，确保高并发流式写入不锁冲突、敏感凭据零明文落盘，并防止低版本应用破坏高版本本地数据。

## 决策

- **会话数据库（`agent.sqlite3`，Rust Agent Runtime 独占写入）**：
  - 仅支持 `PRAGMA user_version = 1` 单一基线（15 张必需表，与快照共用校验原语）；零版本库仅在无应用表、索引、视图或触发器时初始化，非空零版本库与不完整基线在切换 WAL 或执行写事务前拒开并保留原文件；初始化与启动对账统一使用 `BEGIN IMMEDIATE`。不提供预发布迁移、升级前备份或 OS 可用空间预检，物理磁盘满由 SQLite 与文件系统直接报告。
  - 初始化按序启用 `busy_timeout = 5000`、`journal_mode = WAL`、`synchronous = NORMAL`、`foreign_keys = ON`、`auto_vacuum = INCREMENTAL`、`cache_size = -16384`、`mmap_size = 0` 与 `SQLITE_FCNTL_PERSIST_WAL`（空闲执行 `PRAGMA shrink_memory;`，退出执行 `PRAGMA optimize;`）。全表启用 `STRICT`（纯复合键表叠加 `WITHOUT ROWID`）与 `prepare_cached()`。
  - `Store` 拆离全局异步 Runtime 互斥锁，采用「单专用写连接 + `r2d2_sqlite` 只读连接池（`spawn_blocking`）」，避免快照备份、FTS5 或用量查询阻塞实时轮次流。继续选用 `rusqlite`（`bundled`、`backup`）而非 `tauri-plugin-sql` 或 SQLx，以保持与 Tauri 解耦并规避 `libsqlite3-sys` `links = "sqlite3"` 冲突。
  - 存储句柄记录应用数据根目录与主库真实路径供快照导出校验目标归属；开始释放句柄即关闭异步读写准入，不返回停机占位库，已准入读取与释放按既有读写锁顺序结算。
- **桌面设置（`settings.json`，Tauri 桌面宿主独占写入）**：承载首帧渲染、窗口壳、Provider 实例与外部 MCP 非敏感元数据（含 `closeToTray`、`preferredExternalEditor`、`uiFontSize` [12–20px]、`codeFontSize` [12–20px]、`uiZoomPercent` [80–150%]、`outboundProxy` [`system`/`direct`/`custom` + `NO_PROXY`]、`disabledUserSkills` 与一等 `baseUrl` / `apiKeySecretRef`）。1.0 基线重置为 `CURRENT_SETTINGS_VERSION = 1`；写入采用同目录临时文件同步落盘后原子替换，且须在落盘前完成包含出站代理客户端构建在内的全量校验（`customUrl` 严禁内嵌 `user:pass@` 凭据，错误消息严禁回显原始代理 URL）。仅接受 `CURRENT_SETTINGS_VERSION`，不做历史版本升级、字段迁移或兼容改写；低版本拒启并提示显式重置，原文件不变。
- **实例凭据存储（`secrets.enc`）**：操作系统 `keyring` 仅存唯一 1 把 32 字节主密钥，运行时在内存以 `Zeroizing` 缓存主密钥并通过单次原子批事务接口（`SecretBatchPatch`，失败自动回滚新分配引用）执行多槽位读写，避免单次保存触发多次系统密钥环读取与 N 次 `fsync`。API Key、远端密码、Bearer Token 与敏感环境变量经 `chacha20poly1305`（`XChaCha20Poly1305`，192-bit 随机 Nonce）认证加密后原子替换写入 `<data_dir>/secrets.enc`（不使用明文目录或 Windows `whoami`/`icacls`）。`settings.json` 仅存不透明 `sec_*` 引用，严禁明文落盘或进入日志与诊断包。
  - 无系统密钥环环境，或密钥环丢失主密钥但 `secrets.enc` 仍存在时，一律 Fail-Closed 报错并提示显式重置（macOS 未签名开发构建须处理重复 Keychain 提示），不静默回退明文。
  - Provider 实例引用的 `sec_*` 缺失（或密文库丢失）时拒绝启动该实例并明确提示；外部 MCP 引用的 `sec_*` 或环境变量缺失时仅排除该条并产出诊断告警，不阻断同线程其他健康 MCP（手动探活则显式报凭据缺失）。
- **ACP 离线缓存（`cache/acp-registry.json`，桌面宿主写入）**：同目录临时文件同步落盘后原子替换，仅缓存经校验的官方 ACP Registry 元数据（≤ 1 MiB、≤ 512 条），不存放第三方 Agent 可执行文件副本。
- **输入框草稿**：无内置代码文件未保存缓冲（ADR 0007）；Lexical 草稿（`text` + `rich_doc_json`）统一落盘 `agent.sqlite3` 的 `composer_drafts` 表（64 线程 LRU、单条 256 KiB UTF-8 截断、300 ms 防抖、随线程硬删除级联清理）。
- **高版本与损坏保护**：`agent.sqlite3` 或 `settings.json` 版本高于当前支持值时，拒启且不覆写原文件，提示升级。当前版本 `settings.json` 损坏、超 1 MiB 或必需字段校验失败时，改名为 `settings.json.corrupt-<时间戳>-<随机后缀>` 后回退默认设置继续启动并记录诊断日志；`agent.sqlite3` 启动失败由宿主原生对话框处置（ADR 0017）。

## 权衡

- **收益**：Runtime 纯本地可测、敏感与非敏感数据隔离、流式写入零锁冲突、老版本不破坏新数据，且信封加密支持 16 KiB+ 单值载荷并规避 Windows 凭据管理器 2,560 字节上限与 macOS 重复授权弹窗。
- **代价**：未运行系统密钥环服务（Secret Service）的纯无头 Linux 环境无法保存敏感凭据。
