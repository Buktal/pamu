# ADR 0017 · 完整退出屏障、SQLite 快照与最小权限卸载边界

- **Status**: Revised
- **Scope**: `apps/desktop/src-tauri/src/lifecycle/`、`core/runtime/src/storage/`、`apps/desktop/src-tauri/windows/hooks.nsi`
- **Context**: 退出、灾备恢复与卸载须收敛为统一屏障、在线一致性快照与冷替换，严守本地数据所有权红线。

## Decision & Invariants

### 统一退出屏障

- `ExitCoordinator` + `RuntimeExitSummary` 总预算 `15 s`（优雅窗口 `9 s`），覆盖活跃线程、待审批、终端 PTY、本地 Git 写、CLI 安装与外部动作；用 `tokio-util` `CancellationToken`/`TaskTracker` 与 `process-wrap`（Win `KILL_ON_JOB_CLOSE` / POSIX `KillOnDrop` + `killpg`）。锁收敛为 `single-instance` + `running`；`finalize_on_host_exit` 主线程同步保存几何，独立 OS 线程超时看门狗 `pamu-exit-watchdog`（防 Tokio worker 饥饿/死锁）在退出前清理 `RunMarker` 并卸载托盘图标。

### SQLite 一致性快照与冷替换

- 统一 `rusqlite::backup::Backup`（仅含 `agent.sqlite3`，不混 `settings.json`/`secrets.enc`），写 `.pamu-backup-*.tmp` 经 `PRAGMA integrity_check` 后原子发布。导出目标须在数据目录之外（按 `realpath` 拦应用目录、运行中主库、symlink 与大小写别名）；句柄释放后拒导；导出/恢复/重置单飞互斥（`DataActionInProgress`）。`backups/` 上限 `5` 份且 `<= 1 GiB`（永不淘汰最新与当前恢复源，超预算报 `SnapshotRetentionExceeded` 并撤回新建安全点）；启动清 `> 24 h` `.tmp`。恢复前校验体积（含 WAL `<= 2 GiB`）、魔数、`integrity_check`、15 必需表与 `user_version = CURRENT`。
- 设置页仅保留「导出快照 / 从快照恢复 / 重置凭据库 / 重置本地数据」（均二次确认；恢复与重置本地数据保留设置与凭据；重置凭据库仅删 `secrets.enc` 并清悬空 `sec_*`），并附带 O(1) 只读 `agent.sqlite3`（含 `-wal`/`-shm`）体积与 `<data_dir>` 路径摘要及「打开目录」快捷入口。运行中恢复/重置严格走 `退出屏障 → 句柄释放 → 冷替换 → app.restart() / app.exit(0)`。

### 启动故障处置与卸载边界

- 高版本库：拒开提示升级，原件零改动。
- `DatabaseLocked`：仅给「打开数据目录」「退出」（严禁改名隔离被占用健康库）。
- `CorruptDatabase`：提供「打开目录」「主库 + `-wal`/`-shm` 改名为损坏隔离件并空库重启（失败反序回退，零删原件）」「退出」。
- 正常启动若 `RunMarker` 指示非正常退出，随 `shell_startup_recovery` 返 `uncleanExit` 供前端展双语恢复提示与诊断包入口。
- Windows `hooks.nsi` 挂 `$DeleteAppDataCheckboxState`（默认不勾选）+ `$UpdateMode <> 1`，仅清 `%APPDATA%`/`%LOCALAPPDATA%` 下 `win.buktal.pamu` 自有文件（跳过 `worktrees\`），安装前检安装目录与数据目录不重叠。删目录禁跟随 symlink/junction；永不触碰用户仓库或外部 CLI 目录。

## Rejected & Trade-offs

- **Rejected**: 独立 React 排障 WebView、6 桶磁盘分析、应用内卸载向导、在线热替换、跨重启 PID 文件、对 `DatabaseLocked` 提供改名隔离。
- **Trade-off**: 开库故障走原生对话框；运行中恢复需约 1–2s 重启停顿。
