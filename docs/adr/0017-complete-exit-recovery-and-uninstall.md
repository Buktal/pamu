# 完整退出屏障、SQLite 一致性快照与最小权限卸载边界

状态：已修订

## 背景

桌面端退出、存储灾备恢复与卸载清理须将全部在途宿主任务纳入统一退出屏障，基于 `rusqlite` 在线备份与 Tauri 2 官方生命周期/NSIS 钩子实现低维护数据灾备，并严守本地数据所有权红线。

## 决策

- **全任务统一退出屏障**：`ExitCoordinator` 与 `RuntimeExitSummary` 沿用 **15 秒**总预算（含 **9 秒**优雅关闭窗口），将活跃线程、待审批请求、活跃终端会话、在途本地 Git 写操作、CLI 安装任务及在途外部动作纳入单一摘要退出确认弹窗与停机收口（无 `unsaved_buffers` 同步与第三套未保存弹窗；后台协程用 `tokio-util` `CancellationToken` / `TaskTracker`，无裸线程 `process::exit` 看门狗）。进程树回收用 `process-wrap` + OS 原语（Windows `CREATE_SUSPENDED` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`；POSIX `KillOnDrop` + `killpg`），不落盘跨重启 PID 文件。锁与标记收敛为 `single-instance` + 单一 `running`（无 `agent.lock`、`pamu-log.lock`、`run.marker`）。
- **二进制一致性快照与保留策略**：
  - 统一采用 `rusqlite::backup::Backup`（不用 `tauri-plugin-sql`，不做 SQL 文本导入导出沙箱）。快照仅含 `agent.sqlite3`，不混入 `settings.json` 与 `secrets.enc`；写入同目录 `.pamu-backup-*.tmp` 经 `PRAGMA integrity_check` 后原子发布。恢复安全点路径为 `<data_dir>/backups/pre-restore-<时间戳>-<随机后缀>.sqlite3`，用户导出至自选路径；仅由恢复前自动创建或设置页手动导出触发（无备份库存管理或后台定时快照）。
  - 用户导出目标须位于应用数据目录之外，按真实路径拒绝应用目录、运行中主库及旁路文件（含目录链接、大小写别名与缺失路径父级跳转）。运行时关闭或存储句柄释放后拒绝导出，不得将停机占位库当有效快照。导出、恢复与重置共用宿主单飞准入，冲突返回 `DataActionInProgress`。
  - 恢复安全点仅返回已发布路径（无迁移原因、历史版本或库存协议）。保留策略目录/元数据读取或删除失败直接返回，撤回本次新建安全点并阻止冷替换。淘汰前先核验最新快照与当前恢复源等保护件是否满足预算；保护件自身超 **5 份**或 **1 GiB** 时返回 `SnapshotRetentionExceeded`，保留所有现有文件并撤回本次新建安全点。
  - 上界与校验：`<data_dir>/backups/` 最多 **5 份**且总计 **≤ 1 GiB**（最旧优先淘汰，永不淘汰最新 1 份）；启动清理 > **24 小时**遗留 `.tmp`。恢复任意 `.sqlite3` 前校验：体积（主文件及含 WAL 逻辑数据）≤ **2 GiB**、SQLite 魔数头、`PRAGMA integrity_check`、15 张必需表与 `user_version = CURRENT`。
- **原生启动失败、极简数据入口与冷替换**：
  - 不设独立 React 排障应用态、6 桶磁盘分析仪表盘、应用内卸载向导、运行期配额磁盘满横幅或手写 OS 磁盘空间预检 FFI。开库失败由宿主原生对话框按类处置：① 高版本库拒开并提示升级（不降级不覆写）；② `DatabaseLocked` 锁冲突仅提供「打开用户数据目录」「退出」（严禁提供改名隔离重建，避免 POSIX 上对被占用健康库改名制造裂脑）；③ 仅 `CorruptDatabase` 损坏库提供「打开用户数据目录」「将损坏库连同 `-wal`/`-shm` 改名为损坏隔离件并以空库重启（保留设置与凭据）」「退出」，移动失败时反序回退本次已移动文件，不删除任何原件。正常启动时若 `RunMarker` 检测到上次非正常退出，即使无中断轮次亦随 `shell_startup_recovery` 返回 `uncleanExit` 供前端展示可关闭的双语恢复提示与一键导出诊断包入口。`finalize_on_host_exit` 须在主线程同步落盘窗口几何，超时看门狗退出前须清理 `RunMarker` 并卸载系统托盘图标。运行期 `SQLITE_FULL` 经结构化 `命令失败码` 诚实暴露。
  - 设置页「数据与存储」仅提供「导出快照」「从快照恢复」「重置凭据库」「重置本地数据」（均二次确认；恢复与重置本地数据默认保留设置与凭据；重置凭据库仅在主密钥丢失或 `secrets.enc` 损坏时删除加密库并清悬空 `sec_*` 引用、保留历史与工作区）。
  - 恢复前在一致只读事务校验候选快照（含 WAL 逻辑数据 ≤ **2 GiB**）并冻结为应用独占临时库；运行中恢复或重置本地数据严格走「**退出屏障 → 句柄释放 → 冷替换（发布已准备副本；取消或失败清理临时件）→ `app.restart()` / `app.exit(0)`**」，严禁在线热替换。恢复前当前库为高版本则拒替；可读当前库安全点写入失败须诚实返回。
  - 重置仅删主库、SQLite 旁路文件、损坏隔离件、`attachments/`、`backups/` 与 `running`，保留设置、凭据、缓存、日志、受管 Worktree、用户工作区与外部 CLI 数据；删目录不跟随符号链接或 Windows junction。文件系统错误立即返回，禁报部分清理成功；停机后操作失败以原错误编号原生提示并退出。
- **跨平台卸载边界**：Windows 在 `tauri.conf.json` 配置官方 `bundle.windows.nsis.installerHooks`（`hooks.nsi`），挂接 `$DeleteAppDataCheckboxState`（默认不勾选）并校验 `$UpdateMode <> 1`，勾选仅定向清理 `$APPDATA\win.buktal.pamu` 与 `$LOCALAPPDATA\win.buktal.pamu`（含 `running` 与 `-wal`/`-shm`，跳过 `worktrees\`），安装前检查安装目录与用户数据目录不重叠。macOS / Linux 按用户指南命令手工按需清理。无论卸载或重置，默认不静默删受管 Worktree，绝不触碰用户工作区仓库或任何外部 CLI 本体及配置/凭据目录。

## 权衡

- **收益**：削减约 75% 低频恢复 UI 与空间扫描维护成本；冷替换换取零 WAL 句柄残留与零内存投影失步的确定性一致性。
- **代价**：极端开库故障走原生对话框而非主题化排障页；运行中恢复需约 1–2 秒重启停顿。
