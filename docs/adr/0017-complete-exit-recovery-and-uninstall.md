# 完整退出屏障、SQLite 一致性灾备恢复与最小权限卸载边界

状态：已接受（衔接并扩展 ADR 0003、ADR 0005、ADR 0007、ADR 0008、ADR 0009、ADR 0010、ADR 0011 与 ADR 0015）

桌面端退出收口、存储灾备恢复与卸载边界须将全部在途本地宿主任务纳入统一退出屏障，利用既有 `rusqlite` 在线备份能力与 Tauri 2 官方生命周期/NSIS 钩子实现零新增依赖的数据灾备、启动只读排障恢复与跨平台安全清理，同时严格坚守本地数据所有权红线。

确立以下五项跨层架构决策：

- **全任务统一退出屏障与零新增崩溃补杀文件**：
  - 在现有 15 秒总预算（含 9 秒优雅关闭窗口）的 `ExitCoordinator` 与 `RuntimeExitSummary` 基础上，将以下四类宿主活动状态完整纳入退出确认弹窗与停机收口：
    1. **活跃终端会话（Terminal Session）**：任意处于运行态的内置 PTY 均纳入退出确认摘要（列出终端标题与所属工作区），确认后经 `TerminalManager::shutdown_all` 回收；
    2. **本地 Git 写操作**：`stage` / `unstage` / `commit` / `switch_branch` / `create_branch` 等在途写入纳入确认摘要并受写租约与退出屏障协调；
    3. **CLI 安装与升级队列**：`InstallerManager` 在途任务纳入确认摘要，确认后走 `cancel_all_and_wait` 回收整棵安装子进程树；
    4. **外部 MCP 在途工具调用**：仅当存在正在执行的 MCP 工具调用时触发退出确认阻塞；空闲 MCP 连接不单独弹窗打扰用户，退出时随屏障静默关闭并回收子进程树。
  - **进程树回收复用既有 OS 原语**：继续依赖已落地的 Windows `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 与 POSIX `killpg` 进程组回收，不额外落盘跨重启 PID 文件做补杀，避免 PID 复用误杀风险与状态维护成本。
- **基于 `rusqlite::backup::Backup` 的二进制一致性快照与显形双上界**：
  - 整库灾备与导出统一采用 `rusqlite::backup::Backup`（SQLite 原生在线备份 C API），不引入 `tauri-plugin-sql`，也不做面向云同步的 SQL 文本导入导出与 SQLite `authorizer` 沙箱（单线程可读导出继续复用既有 Markdown/JSON 导出能力）。
  - 每次创建快照均写入同目录隐藏临时文件 `.pamu-backup-*.tmp`，通过 `PRAGMA integrity_check` 后原子发布为 `<data_dir>/backups/<reason>-<ts>.sqlite3`；快照**仅包含 `agent.sqlite3`**，绝不混入 `settings.json` 与 `secrets/`，防止导出或迁移快照时泄露 API Key。
  - 严格限定 **3 个确定触发点**（不做后台定时快照与快照重命名）：① 旧版库（`1 <= user_version < CURRENT`）执行顺序迁移前自动快照；② 执行备份恢复前对当前可读库自动打安全点；③ 用户在设置页手动创建快照或导出到自选路径。
  - **同盘空间预检**：执行迁移前备份与升级前，检查 `<data_dir>` 所在卷可用空间不少于 `2 × 当前库体积 + 32 MiB`（不做跨盘寻卷）；空间不足时拒绝开写迁移并转入启动排障模式，确保原库零改动。
  - **显形容量上界与超限淘汰**：`<data_dir>/backups/` 最多保留 **5 份**且总体积不超过 **1 GiB**；超限时按最旧优先淘汰，但**永不淘汰最新 1 份快照与当前恢复源**（单份快照大于上限时仍保底保留最新 1 份）；启动时自动清理超过 24 小时的崩溃遗留 `.tmp`。
- **结构化存储故障分类、启动排障模式与运行期磁盘满降级**：
  - 启动打开或迁移 `agent.sqlite3` 失败时，将底层错误归类为五类稳定故障：`HigherSchemaVersion`（高版本拒开）、`CorruptDatabase`（`SQLITE_CORRUPT`/`SQLITE_NOTADB`）、`DiskFull`（`SQLITE_FULL`/`ENOSPC` 或空间预检不足）、`MigrationFailed`（迁移中断，携带已生成的迁移前快照路径）、`DatabaseLocked`（单实例/外部占用或权限拒绝）。
  - **复用主窗口的启动排障模式（Startup Recovery Mode）**：上述失败不再仅靠原生弹窗直接退出，而是复用主窗口以受控只读恢复态启动（不初始化业务 `AgentRuntime`，绝不覆写原库；仅当 WebView 本身无法创建时回退既有原生弹窗）。页面固定提供故障说明、`Pamu 错误编号`、打开用户数据目录、**离线导出脱敏诊断包**、重试与退出，并按故障分类开放安全恢复动作：
    - `CorruptDatabase` / `MigrationFailed`：从可用快照或用户自选 `.sqlite3` 恢复，或「隔离原件并以全新空库启动」（原库连同 `-wal`/`-shm` 统一改名为 `agent.sqlite3.corrupt-<ts>` 损坏隔离件保留，**绝不直接删除原件**，且保留 `settings.json` 与 `secrets/` 免重配 Provider）；
    - `DiskFull`：展示所需与可用空间，提供一键清理 Pamu 缓存与旧日志后重试；
    - `HigherSchemaVersion`：仅提示升级 Pamu，禁止任何降级或改写。
  - **恢复快照校验边界**：恢复任何本地或历史 `.sqlite3` 前，必须依次通过体积上限（≤ **2 GiB**）、SQLite 魔数头、`PRAGMA integrity_check`、核心表（`workspaces`、`threads`、`turns`）存在性校验以及 `1 <= user_version <= CURRENT` 版本校验（`0` 与高版本一律拒收；允许 `1..CURRENT` 以便迁移中断后恢复迁移前备份并由顺序迁移链重试升级，不引入任何旧格式兼容或降级代码）。
  - **运行期磁盘满降级**：运行期写入捕获 `SQLITE_FULL` / `ENOSPC` 时映射为稳定 `CommandFailureCode::DiskFull`，在主界面顶部呈现持久只读降级横幅（区分于 1 GiB 历史存储配额），提供「前往数据与备份 / 导出快照 / 重试」入口，保证不崩溃且不损坏既有数据库。
- **设置页「数据与备份」收敛入口与冷替换重启契约**：
  - 在设置页「数据与存储」分组下新增单一收敛页（与「使用统计」「归档管理」并列），统筹三段功能：
    1. **数据库快照与导出**：手动创建快照、经 `tauri-plugin-dialog` 导出整库 `.sqlite3` 快照、查看/恢复/删除历史快照；
    2. **本地存储占用与快捷清理**：按需统计 Pamu 固定目录（`agent.sqlite3`、快照、日志、缓存、设置与凭据、受管 Worktree）占用（不引入独立异步扫描 Worker 状态机），提供白名单保护的一键清理（缓存、旧日志、历史快照）；
    3. **重置 / 卸载前清理 Pamu 数据**：提供「先导出快照」快捷入口与分项勾选清理（默认勾选「会话历史与快照」「缓存与日志」，**默认不勾选「应用设置与实例凭据」**），需二次确认。
  - **冷替换重启不变量**：运行中触发快照恢复或本地数据清理时，严禁在线热替换打开中的主库；必须先走完退出屏障关闭 Runtime 并释放 SQLite 文件锁与单实例锁，再在宿主侧执行原件隔离/替换或白名单清理，最后经 Tauri 2 官方 `app.restart()`（恢复后）或 `app.exit(0)`（卸载前清理后）安全收尾。
- **跨平台卸载清理边界与 Tauri 2 官方 NSIS 钩子**：
  - **Windows**：在 `tauri.conf.json` 配置 Tauri 2 官方 `bundle.windows.nsis.installerHooks`（`hooks.nsi`），直接挂接内置卸载复选框 `$DeleteAppDataCheckboxState`（默认不勾选）并强制校验 `$UpdateMode <> 1`（防止覆盖更新时误删用户数据），勾选时仅定向删除 `$APPDATA\win.buktal.pamu` 与 `$LOCALAPPDATA\win.buktal.pamu`（跳过受管 Worktree）；同时在 `NSIS_HOOK_PREINSTALL` 拦截安装目录与 Pamu 用户数据目录重叠。
  - **macOS / Linux**：因系统无图形卸载向导，统一由设置页「卸载前清理 Pamu 数据」向导覆盖，退出后用户常规移入废纸篓或通过包管理器卸载即可。
  - **受管 Worktree 与所有权红线（ADR 0003）**：无论 Windows NSIS 卸载还是应用内重置，**默认均不静默删除受管 Worktree**（防丢失用户未提交代码，仅在清理前清单展示路径由用户自行处理）；全链路绝不触碰用户工作区仓库、外部 CLI 本体及其配置/凭据目录（`~/.claude`、`~/.codex`、`~/.config/opencode`、`~/.pi` 等）与非 Pamu 归属外部进程。

## 权衡与后果

- 放弃 `tauri-plugin-sql`、SQL 文本导入导出与后台定时快照，直接基于已有 `rusqlite::backup::Backup` 与 Tauri 2 官方 `installerHooks` / `app.restart()` 构建，实现零新增依赖并避免了不可信 SQL 注入与后台快照耗尽磁盘空间的风险；代价是快照仅作同机/跨机整库灾备，不支持表级局部合并同步（符合 Pamu 本地优先定位）。
- 运行中恢复快照坚持走「退出屏障 → 冷替换 → `app.restart()`」而非热库在线替换，牺牲约 1–2 秒重启停顿，换取零 WAL 句柄残留、零内存投影与搜索索引失步的确定性一致性。
- 卸载与重置默认保护受管 Worktree 与外部工具目录，可能让彻底卸载的用户多做一步手动核对，但彻底杜绝了误删未提交业务代码或破坏外部 Agent 登录态的高危事故。
