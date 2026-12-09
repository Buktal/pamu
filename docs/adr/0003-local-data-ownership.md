# 本地数据所有权与版本保护

状态：已接受

Pamu 用户数据目录下的本地持久化按职责严格隔离所有权，避免将桌面外壳状态混入与宿主无关的 `core/runtime/`：

- **会话数据库（`agent.sqlite3`）**：由 Rust Agent Runtime 独占写入，承载线程、轮次、原生会话引用以及随线程与工作区增长的业务状态，以 SQLite `PRAGMA user_version` 驱动有序迁移。`core/runtime/` 继续选用 `rusqlite`（启用 `bundled` 与 `backup` 特性）而非 `tauri-plugin-sql` 或 SQLx，因为直接静态编译捆绑 SQLite 可避免与 SQLx 所依赖的 `libsqlite3-sys` 产生 Cargo `links = "sqlite3"` 版本冲突，并保持 `Store` 与 Tauri 宿主完全解耦。
- **桌面设置文件（`settings.json`）**：由 Tauri 桌面宿主独占写入，承载与首帧渲染、窗口壳和 Provider 实例及外部 MCP 元数据直接相关的非敏感设置，以顶层 `version` 字段做版本化演进，写入采用同目录临时文件同步落盘再原子替换。
- **实例凭据存储（`secrets/`）**：由桌面宿主与 Runtime 按职责读写，存放 Provider 实例及外部 MCP 的敏感凭据（如 API Key、远端服务密码、Bearer Token 与标记为敏感的环境变量），目录与文件按当前用户最小权限受限保护并原子写入；`settings.json` 仅保存不透明 `sec_*` 引用标识，严禁落明文或输出到日志与诊断包。
- **ACP 目录离线缓存（`cache/acp-registry.json`）**：由桌面宿主经同目录临时文件同步落盘再原子替换写入，仅缓存通过严格结构与上界校验（≤ 1 MiB、≤ 512 条）的官方 ACP Registry 目录元数据供断网回退浏览，绝不在 Pamu 用户数据目录内存放第三方 Agent 可执行文件副本。
- **输入框草稿**：仅由 WebView 内存持有，不落盘、不要求跨重启恢复，避免为易失草稿引入额外的持久化与清理路径。

版本化的 `agent.sqlite3` 与 `settings.json` 共享统一的高版本拒绝保护：只要任一文件版本号高于当前应用支持的版本，宿主即停止启动且不覆写原文件，提示用户升级 Pamu。`settings.json` 损坏、超出 1 MiB 上限或字段校验失败时，将其改名保留为 `settings.json.corrupt-<时间戳>-<随机后缀>` 后回退默认设置继续启动并记录诊断日志；`agent.sqlite3` 的一致性快照备份与启动排障恢复规则见 ADR 0017。

## 权衡与后果

- 明确的读写所有权隔离使 Rust Runtime 保持纯本地可测、不依赖 Tauri WebView 状态，同时确保敏感凭据与设置配置、会话历史彻底分离。
- 对高版本本地文件采用拒绝启动（Fail-Closed）而非静默降级或覆盖，配合损坏文件原地隔离命名策略，可防止老版本应用破坏较新版本产生的本地数据。
