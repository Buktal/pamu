# ADR 0017 · 完整退出屏障、SQLite 快照与最小权限卸载边界

- **Status**: Revised
- **Scope**: `apps/desktop/src-tauri/src/lifecycle/`、`core/runtime/src/storage/`、`apps/desktop/src-tauri/windows/hooks.nsi`
- **Context**: 退出、灾备恢复与卸载须收敛为统一屏障、在线一致性快照与冷替换，严守本地数据所有权红线。

## Decision & Invariants

### 统一退出屏障

- `ExitCoordinator` + `RuntimeExitSummary` 总预算 `15 s`（优雅窗口 `9 s`）。`RuntimeExitSummary::has_pending_work()` 仅汇总 6 类运行时在途活跃任务（活跃轮次、待处理交互、在途 Worktree 创建、检查点恢复、远端 Git 推送、上下文压缩），宿主 `ExitCoordinator` 额外维护单飞数据动作守卫（`try_begin_data_action`）：导出、恢复准备、凭据重置或更新安装复核进行中时，外部退出请求（关窗、托盘/菜单退出、`ExitRequested`、`shell_request_exit`）会被直接拦截并唤起主窗口（不弹窗也不强制撕毁在途数据操作），而持有数据动作锁的内部冷重启/更新交接路径（`begin_shutdown`）不受自身守卫阻断；若由系统信号（`Ctrl+C`、`WM_ENDSESSION`）或强制停机触发退出，则在停机预算内最多等待 `4 s`（Windows 会话结束 `2 s`）排空在途数据动作。**排除空闲终端 PTY、短时本地 Git 写与定时任务预检等待**；退出结算期仍通过 `tokio-util` `CancellationToken`/`TaskTracker` 与 `process-wrap`（Win `KILL_ON_JOB_CLOSE` / POSIX `KillOnDrop` + `killpg`）在 `15 s` 预算内优雅回收全部 PTY 与子进程树，并在 `runtime.shutdown()` 前留出有界 `500 ms` 前端草稿刷新握手。UI 健康态可逆（`Booting -> Ready <-> Fallback`）；发出 `ExitPromptEvent` 后等待短超时 ACK（`800 ms`），若前端处于 `Fallback` 或未响应则回退原生退出确认对话框，确认弹窗期间每 `1 s` 刷新阻塞摘要。锁收敛为 `single-instance` + `running`；`finalize_on_host_exit` 主线程同步保存几何，独立 OS 线程超时看门狗 `pamu-exit-watchdog`（防 Tokio worker 饥饿/死锁）在退出前清理 `RunMarker` 并卸载托盘图标。Windows 主窗口 `SetWindowSubclass` 会话结束钩子注册失败时降级为非阻塞诊断告警，不阻断主窗口启动。

### SQLite 一致性快照与冷替换

- 统一 `rusqlite::backup::Backup`（仅含 `agent.sqlite3`，不混 `settings.json`/`secrets.enc`），写 `.pamu-backup-*.tmp` 经 `PRAGMA integrity_check` 后原子发布。导出目标须在数据目录之外（按 `realpath` 拦应用目录、运行中主库、symlink 与大小写别名）；句柄释放后拒导；导出/恢复/重置单飞互斥（`DataActionInProgress`，导出保存框返回选定路径后才占位锁）。`backups/` 上限 `5` 份且 `<= 2 GiB`（与 `MAX_RESTORE_SNAPSHOT_BYTES` 一致；永不淘汰最新与当前恢复源，超预算报 `SnapshotRetentionExceeded` 并撤回新建安全点）；启动清 `> 24 h` `.tmp`。恢复前校验候选快照体积（文件及逻辑页体积 `<= 2 GiB`）、魔数、`integrity_check`、18 张必需基线表与 `user_version = CURRENT`；对现役库执行安全点 `2 GiB` 保留预算预检时，只要只读页元数据（`page_size * page_count`）可读即直接使用逻辑字节数（不重复叠加 `-wal` 物理体积），仅在页元数据不可读时回退为 `主库 + -wal` 估算。异步后置检查点任务受退出屏障追踪，停机时主动取消并在预算内排空。
- 设置页「数据与备份」提供「导出数据快照 / 从快照恢复 / 导入外部对话 / 清除用量统计 / 清除已保存凭据 / 重置本地数据」（破坏性操作按影响范围递增排序并均需二次确认，仅不可逆清空本地数据的「重置本地数据」额外要求勾选确认；恢复与重置本地数据保留设置与凭据；清除已保存凭据删 `secrets.enc`、清悬空 `sec_*` 并同步停用本地 MCP HTTP 接入，且在中英文设置描述与确认弹窗中明确披露会关闭本地 MCP HTTP），并附带 O(1) 只读 `agent.sqlite3`（含 `-wal`/`-shm`）体积与 `<data_dir>` 路径摘要及「复制路径」「打开目录」入口。运行中恢复/重置严格走 `退出屏障 → 句柄释放 → 冷替换 → app.restart() / app.exit(0)`。

### 启动故障处置与卸载边界

- 高版本库：拒开提示升级，原件零改动。
- `DatabaseLocked`：仅给「打开数据目录」「退出」（严禁改名隔离被占用健康库）。
- `CorruptDatabase`：提供「打开目录」「主库 + `-wal`/`-shm` 改名为损坏隔离件并空库重启（失败反序回退，零删原件）」「退出」。
- 正常启动若 `RunMarker` 指示非正常退出，随 `shell_startup_recovery` 返 `uncleanExit` 供前端展双语恢复提示与诊断包入口；用户关闭提示时经 `shell_dismiss_unclean_exit` 清除宿主内存态 `unclean_exit`（重载不重复弹出）。宿主同时监听操作系统 `Ctrl+C` 信号并触发统一优雅退出以清理 `running` 标记。
- Tauri `app.appDirectoriesOverride` 将正式版业务数据、配置与日志统一收口至 `~/.pamu/data`（开发版经 `tauri.dev.conf.json` 隔离至 `~/.pamu/dev`），WebView 缓存与运行态独立存放于 `$LOCALDATA/pamu-webview`（Windows 正式版）/ `$LOCALDATA/pamu-webview-dev`（Windows 开发版），均与默认 NSIS 安装目录 `%LOCALAPPDATA%\Pamu` 隔离；反向域名 `win.buktal.pamu` / `win.buktal.pamu.dev` 作为运行期 Bundle、单实例锁与 OS 凭据库标识。Windows `hooks.nsi` 在非覆盖升级（`$UpdateMode <> 1`）卸载时无条件清理 Pamu 归属的两类系统注册项（覆盖升级时均保留）：① `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 与 `HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run` 自启注册表值（值为 `${PRODUCTNAME}`，与 `tauri-plugin-autostart` 注册名一致，零触碰其他应用项）；② 若 `HKCU\Software\${PRODUCTNAME}` 下的归属标记 `CliPathDir` 存在且与当前 `$INSTDIR` 匹配，则从 `HKCU\Environment\Path` 仅移除该归属目录（严禁创建或依赖 `.cmd` 包装器，保留原有 `REG_SZ`/`REG_EXPAND_SZ` 类型与其余全部用户条目，广播 `WM_SETTINGCHANGE` 并清理空注册表键）。此外挂 `$DeleteAppDataCheckboxState`（默认不勾选）+ `$UpdateMode <> 1`，仅清 `%USERPROFILE%\.pamu\data` 自有文件与 `%LOCALAPPDATA%\pamu-webview`（严格保留 `.pamu\worktrees\` 与 `.pamu\dev\`），安装前检安装目录不重叠。删目录禁跟随 symlink/junction；永不触碰用户仓库或外部 CLI 目录。

## Rejected & Trade-offs

- **Rejected**: 独立 React 排障 WebView、6 桶磁盘分析、应用内卸载向导、在线热替换、跨重启 PID 文件、对 `DatabaseLocked` 提供改名隔离。
- **Trade-off**: 开库故障走原生对话框；运行中恢复需约 1–2s 重启停顿。
