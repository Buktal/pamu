# 完整退出屏障、SQLite 一致性快照与最小权限卸载边界

状态：已修订（精简重型排障视图、磁盘分析仪表盘与卸载向导，保留退出屏障、在线备份与卸载红线）

桌面端退出收口、存储灾备恢复与卸载边界须将全部在途本地宿主任务纳入统一退出屏障，基于既有 `rusqlite` 在线备份能力与 Tauri 2 官方生命周期/NSIS 钩子实现零冗余外设的数据灾备与跨平台安全清理，同时严格坚守本地数据所有权红线。

确立以下四项跨层架构决策：

- **全任务统一退出屏障与零跨重启 PID 补杀**：
  - 在现有 15 秒总预算（含 9 秒优雅关闭窗口）的 `ExitCoordinator` 与 `RuntimeExitSummary` 基础上，将活跃线程、待审批请求、活跃 `终端会话`、在途本地 Git 写操作、CLI 安装任务及在途外部动作完整纳入单一摘要退出确认弹窗与停机收口（已取消内置代码文件编辑，彻底拆除 `unsaved_buffers` 跨层同步与第三套未保存弹窗，并统一使用 `tokio-util` `CancellationToken`/`TaskTracker` 取代裸线程 `process::exit` 看门狗）；
  - 进程树回收统一使用 `process-wrap` + OS 原语（Windows `CREATE_SUSPENDED` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 与 POSIX `KillOnDrop` + `killpg`），不额外落盘跨重启 PID 文件做补杀；合并重叠锁/标记文件（移除冗余 `agent.lock`/`pamu-log.lock`），统一仅留 `single-instance` 与单一运行标记 `running`（修复清理与卸载路径中的 `run.marker` 漂移）。
- **基于 `rusqlite::backup::Backup` 的二进制一致性快照与显形双上界**：
  - 整库灾备与导出统一采用 `rusqlite::backup::Backup`（SQLite 原生在线备份 C API），不引入 `tauri-plugin-sql`，也不做 SQL 文本导入导出沙箱；
  - 每次创建快照写入同目录隐藏临时文件 `.pamu-backup-*.tmp`，经 `PRAGMA integrity_check` 后原子发布为 `<data_dir>/backups/<reason>-<ts>.sqlite3`；快照**仅包含 `agent.sqlite3`**，绝不混入 `settings.json` 与 `secrets.enc`；
  - 限定 **3 个确定触发点**（不做后台定时快照）：① 旧版库（`1 <= user_version < CURRENT`）升级迁移前自动快照；② 执行快照恢复前对当前可读库自动打安全点；③ 用户在设置页手动创建快照或导出至自选路径；
  - **显形容量上界**：`<data_dir>/backups/` 最多保留 **5 份**且总体积不超过 **1 GiB**，超限按最旧优先淘汰且**永不淘汰最新 1 份快照**；启动时自动清理超过 24 小时的崩溃遗留 `.tmp`；恢复任何 `.sqlite3` 前依次校验体积上限（≤ **2 GiB**）、SQLite 魔数头、`PRAGMA integrity_check`、核心表存在性以及 `1 <= user_version <= CURRENT`（绝不接纳更高版本库）。
- **原生对话框启动失败处理、极简数据入口与冷替换重启契约**：
  - 废除复用主窗口的 5 类独立启动排障 React 应用态、6 桶本地存储分析仪表盘、应用内卸载前向导、与存储配额重叠的运行期磁盘满横幅及手写 OS 磁盘空间预检 FFI；
  - 启动打开或迁移 `agent.sqlite3` 失败时，由桌面宿主直接通过原生对话框按分类清晰提示与处置：① 高版本库严格拒开并提示升级 Pamu（绝不降级或覆写）；② 损坏或锁冲突提供「打开用户数据目录」「将损坏库连同 `-wal`/`-shm` 隔离改名为 `损坏隔离件` 并以空库重启（保留设置与凭据）」及「退出」动作；隔离文件移动失败时反序回退本次已移动的主库与旁路文件，不删除任何原件；运行期 `SQLITE_FULL` 经结构化 `命令失败码` 诚实暴露；
  - 设置页「数据与存储」收敛为单一极简入口，提供「导出快照」「从快照恢复」与「重置本地数据」动作（二次确认，默认保留应用设置与实例凭据）；运行中触发恢复或重置必须严格遵守**「退出屏障 → 冷替换 → `app.restart()` / `app.exit(0)`」**，严禁在线热替换打开中的主库。
  - 恢复前在一致只读事务中校验候选快照，主文件及包含 WAL 的逻辑数据均不得超过 **2 GiB**，并冻结为应用独占的临时数据库。准备动作单飞，超限立即返回命令冲突；退出屏障和句柄释放后仅发布已准备副本，取消或失败清理临时件。恢复前当前数据库若为高版本则拒绝替换；可读当前库的安全快照写入失败须诚实返回。
  - 重置与恢复共用单飞准入。重置仅删除主库、SQLite 旁路文件、数据库损坏隔离件、`attachments/`、`backups/` 与运行标记，保留设置、凭据、缓存、日志、受管 Worktree、用户工作区与外部 CLI 数据；目录删除不跟随符号链接或 Windows junction。文件系统错误立即返回，禁止将部分清理报告为成功；停机后的数据操作失败使用原有错误编号显示原生提示并退出，避免继续使用已关闭的 Runtime。
- **跨平台卸载边界与 Tauri 2 官方 NSIS 钩子**：
  - **Windows**：在 `tauri.conf.json` 配置 Tauri 2 官方 `bundle.windows.nsis.installerHooks`（`hooks.nsi`），挂接 `$DeleteAppDataCheckboxState`（默认不勾选）并校验 `$UpdateMode <> 1`，勾选时仅定向清理 `$APPDATA\win.buktal.pamu` 与 `$LOCALAPPDATA\win.buktal.pamu`（同步清理 `running` 与 `-wal`/`-shm`，明确跳过 `worktrees\`）；同时在安装前检查安装目录与用户数据目录不可重叠；
  - **macOS / Linux**：系统无图形卸载向导，由用户在移入废纸篓或系统卸载后按用户指南提供的标准命令按需清理用户数据目录；
  - **所有权红线（ADR 0003）**：无论 Windows NSIS 卸载还是应用内重置，默认均不静默删除 `受管 Worktree`，全链路绝不触碰用户工作区仓库或任何外部 CLI 本体及其配置/凭据目录。

## 权衡与后果

- 放弃独立启动排障 React 视图、6 桶磁盘分析仪表盘与应用内卸载向导后，显著削减约 75% 的低频恢复 UI 与宿主空间扫描维护成本，同时遵守 `agent.sqlite3` 仅作为本地投影索引的定位；代价是极端开库故障采用原生系统对话框而非全套主题化排障页。
- 运行中恢复快照坚持走「退出屏障 → 冷替换 → `app.restart()`」而非热库在线替换，牺牲约 1–2 秒重启停顿，换取零 WAL 句柄残留与零内存投影失步的确定性一致性。
