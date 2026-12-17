# 本地数据所有权与版本保护

状态：已修订（补充 SQLite WAL 读写拆分、1.0 基线压平、XChaCha20Poly1305 信封加密与原生启动失败处理）

会话数据库仅支持 schema v1。零版本数据库仅在无应用表、索引、视图或触发器时初始化；非空零版本库与不完整基线在切换 WAL 或执行写事务前拒绝打开，并保留原文件。当前基线与快照共用 15 张必需表的校验原语；初始化和启动对账统一使用 `BEGIN IMMEDIATE`。不提供预发布数据库迁移、升级前备份或 OS 可用空间预检，物理磁盘满错误由 SQLite 和文件系统操作直接报告。

存储句柄记录应用数据根目录和主库真实路径，供快照导出在写入前核对目标归属。开始释放句柄即关闭异步读写准入，不再向外部查询返回停机占位库；已准入读取与释放沿既有读锁、写锁顺序结算。

Pamu 用户数据目录下的本地持久化按职责严格隔离所有权，避免将桌面外壳状态混入与宿主无关的 `core/runtime/`：

- **会话数据库（`agent.sqlite3`）**：由 Rust Agent Runtime 独占写入，承载线程、轮次、原生会话引用以及随线程与工作区增长的业务状态，以 `PRAGMA user_version = 1` 标识当前单一基线。初始化显式按序启用 `PRAGMA busy_timeout = 5000;`、`PRAGMA journal_mode = WAL;`、`PRAGMA synchronous = NORMAL;`、`PRAGMA foreign_keys = ON;` 与 `PRAGMA auto_vacuum = INCREMENTAL;`（退出收口执行 `PRAGMA optimize;`），并将同步 `Store` 从全局异步 Runtime 互斥锁中彻底拆离，改为「单一专用写连接 + `r2d2_sqlite` 只读连接池经 `spawn_blocking` 并发执行」，杜绝快照备份、FTS5 或用量查询阻塞实时轮次流；1.0 正式发布前将预发布迁移压平为单一基线（遵循不背负预发布向后兼容原则），全面启用 `STRICT` 表（纯复合键表叠加 `WITHOUT ROWID`）与 `prepare_cached()`。`core/runtime/` 继续选用 `rusqlite`（启用 `bundled` 与 `backup` 特性）而非 `tauri-plugin-sql` 或 SQLx，避免与 SQLx 所依赖的 `libsqlite3-sys` 产生 Cargo `links = "sqlite3"` 版本冲突并保持与 Tauri 宿主完全解耦。
- **桌面设置文件（`settings.json`）**：由 Tauri 桌面宿主独占写入，承载与首帧渲染、窗口壳和 Provider 实例及外部 MCP 元数据直接相关的非敏感设置（含 `closeToTray`、`preferredExternalEditor`、独立排版字号 `uiFontSize` [12–20px] / `codeFontSize` [12–20px]、快捷键原生整页缩放 `uiZoomPercent` [80–150%]、全局出站代理 `outboundProxy` [`system`/`direct`/`custom` + `NO_PROXY`]、用户全局禁用技能 `disabledUserSkills` 及一等 `baseUrl` / `apiKeySecretRef` 字段），以顶层 `version` 字段做版本化演进，写入采用同目录临时文件同步落盘再原子替换。
- **实例凭据存储（`secrets.enc`）**：采用信封加密存放 Provider 实例与外部 MCP 的敏感凭据（如 API Key、远端服务密码、Bearer Token 与标记为敏感的环境变量）。操作系统凭据库（`keyring`）仅保存唯一 1 把 32 字节主密钥，全部凭据经标准 **`chacha20poly1305`（`XChaCha20Poly1305`，192-bit 随机 Nonce 防重复写入撞码）** 认证加密原子替换写入单一 `<data_dir>/secrets.enc` 文件；彻底废除明文凭据目录及 Windows `whoami`/`icacls` 子进程，从根源避开 Windows 凭据管理器单条 2,560 字节上限与 macOS 重复授权弹窗。`settings.json` 仅保存不透明 `sec_*` 引用标识，严禁落明文或输出到日志与诊断包；无可用系统密钥环环境或密钥环丢失主密钥而 `secrets.enc` 仍存在时，一律 Fail-Closed 诚实报错并提供显式凭据重置指引（macOS 开发期未签名构建亦须明确处理重复 Keychain 提示），绝不静默回退明文；当 Provider 实例声明的 `sec_*` 引用在 `secrets.enc` 中缺失（或密文库丢失）时，拒绝启动该实例并给出明确的凭据缺失提示，严禁无认证或缺敏感环境变量静默运行；当外部 MCP 配置引用的 `sec_*` 条目或环境变量缺失时，仅将该条问题 MCP 排除出注入列表并产出诊断告警，不阻断同一线程及其他健康 MCP（手动探活则显式返回凭据缺失错误）。
- **ACP 目录离线缓存（`cache/acp-registry.json`）**：由桌面宿主经同目录临时文件同步落盘再原子替换写入，仅缓存通过严格结构与上界校验（≤ 1 MiB、≤ 512 条）的官方 ACP Registry 目录元数据供断网回退浏览，绝不在 Pamu 用户数据目录内存放第三方 Agent 可执行文件副本。
- **输入框草稿（零编辑器未保存文件缓冲）**：鉴于 1.0 已取消内置代码文件编辑（ADR 0007），WebView 侧**不再持有任何代码文件未保存编辑缓冲**；对话框 Lexical 草稿（`text` + `rich_doc_json`）统一落盘至 `agent.sqlite3` 有界 `composer_drafts` 表（64 线程 LRU、单条 256 KiB UTF-8 截断与 300 ms 防抖写入，随线程硬删除级联清理，并并入 1.0 单基线 schema），确保应用重启或更新安装不丢失未发送草稿。

`settings.json` 仅接受 `CURRENT_SETTINGS_VERSION` 定义的当前版本，不执行历史版本升级、字段迁移或兼容改写。已停用的较低版本拒绝启动并提示显式重置设置，原文件保持不变。版本化的 `agent.sqlite3` 与 `settings.json` 共享统一的高版本拒绝保护：只要任一文件版本号高于当前应用支持的版本，宿主即停止启动且不覆写原文件，提示用户升级 Pamu。当前版本设置损坏、超出 1 MiB 上限或必需字段校验失败时，将其改名保留为 `settings.json.corrupt-<时间戳>-<随机后缀>` 后回退默认设置继续启动并记录诊断日志；`agent.sqlite3` 启动失败时由桌面宿主经原生对话框拒绝静默改写并按故障类别提供安全恢复动作（见 ADR 0017）。

## 权衡与后果

- 明确的读写所有权隔离使 Rust Runtime 保持纯本地可测、不依赖 Tauri WebView 状态，同时确保敏感凭据与设置配置、会话历史彻底分离；显式启用 `WAL` 与 `busy_timeout` 消除了高频流式写轮次下的同步刷盘与锁冲突。
- 对高版本本地文件采用拒绝启动（Fail-Closed）而非静默降级或覆盖，配合损坏文件原地隔离命名策略，可防止老版本应用破坏较新版本产生的本地数据；在 1.0 前压平历史迁移降低了长期基线维护债。
- 信封加密模型在保护本地凭据的同时兼容单值 16 KiB 以上载荷与低开销持久化；代价是未运行系统密钥环服务（Secret Service）的纯无头 Linux 环境无法保存敏感凭据。
