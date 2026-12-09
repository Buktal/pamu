/**
 * Bilingual copy for local history storage quota banners, runtime disk-full notices,
 * Startup Recovery Mode, and Settings -> Data & Backup workbench.
 * Owned alongside `features/storage` and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const storageLocale = defineLocaleBundle({
  "zh-CN": {
    storage: {
      cardTitle: "本地历史存储",
      statusNormal: "正常",
      statusWarning: "接近上限",
      statusExceeded: "已达上限 · 只读",
      cardNormalHint:
        "本地会话历史受 1 GiB 容量预算约束，删除旧会话后会自动回收空闲空间。",
      cardWarningHint:
        "本地历史存储已超过 85% 预警阈值，建议导出重要会话并清理不需要的归档或旧会话。",
      cardExceededHint:
        "本地历史存储已达到 1 GiB 上限，当前仅允许只读浏览、搜索、导出与删除；清理至上限以下后将自动恢复写入，无需重启。",
      usageSummary: "已用 {{used}} / {{limit}}",
      warningThresholdMeta: "85% 预警线：{{threshold}}",
      reclaimableMeta: "可回收空闲页：{{amount}}",
      refreshAction: "刷新存储占用",
      loading: "正在读取存储占用…",
      loadFailed: "无法读取本地历史存储状态。",
      bannerWarningTitle: "本地历史存储已用 {{percent}}%",
      bannerWarningDescription:
        "当前已占用 {{used}} / {{limit}}，建议提前导出备份或清理不再需要的会话。",
      bannerExceededTitle: "本地历史存储已达上限 · 当前处于只读模式",
      bannerExceededDescription:
        "当前已占用 {{used}} / {{limit}}，暂不可新建会话或发送新消息；仍可浏览历史、搜索、导出与删除清理。",
      composerReadOnlyTitle: "历史存储已达 1 GiB 上限（只读）",
      composerReadOnlyDescription:
        "暂不可发送新消息。可先导出当前会话留存备份，或前往归档管理删除旧会话释放空间，清理后自动恢复。",
      homeReadOnlyNotice:
        "本地历史存储已达 1 GiB 上限，暂不可新建会话。请先清理旧会话或归档释放空间，释放后无需重启即可恢复。",
      goToCleanupAction: "前往清理",
    },
    diskFull: {
      bannerTitle: "物理磁盘空间不足 · 已暂停数据库写入",
      bannerDescription:
        "检测到物理磁盘已满，新写入已被阻止以保护数据库一致性。请释放磁盘空间，或先导出数据库快照后再重试。",
      bannerAvailableMeta: "当前可用空间：{{available}}",
      goToDataBackup: "数据与备份",
      exportSnapshot: "导出快照",
      retryCheck: "重新检测",
      retrying: "检测中…",
      stillFullNotice: "磁盘可用空间仍不足，请继续释放空间后再试。",
    },
    startupRecovery: {
      badge: "启动排障模式",
      title: "Pamu 无法打开本地会话数据库",
      subtitle:
        "运行时未启动且未修改任何外部工作区。请查看下方故障详情并选择安全恢复路径。",
      errorIdLabel: "错误编号",
      dataDirLabel: "数据目录",
      spaceMeta: "可用空间 {{available}} · 至少需要 {{required}}",
      availableOnlyMeta: "当前磁盘可用空间：{{available}}",
      higherVersionTitle: "检测到更高版本的本地数据，禁止降级覆盖",
      higherVersionDescription:
        "当前数据目录由更高版本的 Pamu 创建（发现版本 v{{found}}，本版本最高支持 v{{supported}}）。为保护数据不被破坏，已禁用恢复与隔离操作，请安装最新版 Pamu 后重新打开。",
      higherVersionUnknownDescription:
        "当前数据目录由更高版本的 Pamu 创建。为保护数据不被破坏，已禁用恢复与隔离操作，请安装最新版 Pamu 后重新打开。",
      diskFullTitle: "磁盘可用空间不足，无法完成启动或迁移",
      diskFullDescription:
        "可先清理 Pamu 缓存、旧日志或历史备份（始终保留最新 1 份）释放同卷空间，释放后点击「重试启动」。",
      databaseLockedTitle: "会话数据库被占用或暂时无法访问",
      databaseLockedDescription:
        "请确认没有其他 Pamu 进程或安全软件正在锁定 agent.sqlite3，然后重试启动。",
      corruptOrMigrationTitle: "会话数据库损坏或迁移未完成",
      corruptOrMigrationDescription:
        "可一键恢复最近的健康快照，或先将当前损坏文件隔离保留后再全新启动。",
      preMigrationHint: "检测到迁移前自动备份：{{filename}}，建议优先恢复。",
      backupsTitle: "可用的受管数据库快照",
      noBackupsHint:
        "受管备份目录中暂无可用快照，也可手动选择外部 .sqlite3 快照文件恢复。",
      restoreAction: "恢复此快照",
      pickExternalAction: "选择外部 .sqlite3 快照…",
      quarantineAction: "隔离损坏库并全新启动",
      openDataDirAction: "打开数据目录",
      exportDiagnosticsAction: "导出离线诊断包",
      retryLaunchAction: "重试启动",
      exitAppAction: "退出 Pamu",
      quickCleanupTitle: "快速释放 Pamu 本地空间",
      cleanupCacheAction: "清理缓存",
      cleanupLogsAction: "清理旧日志",
      cleanupOldBackupsAction: "清理旧备份（保留最新 1 份）",
      cleanupDoneNotice: "已清理 {{count}} 项，释放 {{bytes}}。",
      confirmRestoreTitle: "确认使用快照替换当前数据库？",
      confirmRestoreDescription:
        "恢复前会自动验证快照完整性并隔离当前数据库文件，完成后 Pamu 将自动重启。",
      confirmRestoreAction: "确认恢复并重启",
      confirmQuarantineTitle: "确认隔离当前数据库并全新启动？",
      confirmQuarantineDescription:
        "当前 agent.sqlite3 及其 sidecar 文件将被重命名隔离保留在数据目录中（不会永久删除），随后 Pamu 将创建全新空库并重启。",
      confirmQuarantineAction: "确认隔离并重启",
      cancelAction: "取消",
      restartingNotice: "操作已完成，Pamu 正在重启…",
    },
    dataBackup: {
      pageTitle: "数据与备份",
      pageDescription:
        "创建、导出与恢复本地会话数据库快照，查看 Pamu 本地目录占用，或安全执行卸载前数据清理。",
      snapshotsTitle: "会话数据库快照",
      snapshotsDescription:
        "快照仅包含 agent.sqlite3 一致性二进制副本（不含 settings.json 与本地凭据）。受管备份上限为 5 份 / 1 GiB，超限时自动淘汰最早备份。",
      createBackupAction: "立即创建备份",
      creatingBackup: "正在备份…",
      exportSnapshotAction: "导出 .sqlite3 快照…",
      exportingSnapshot: "正在导出…",
      restoreFromFileAction: "从外部 .sqlite3 恢复…",
      openDataDirAction: "打开数据目录",
      backupCreatedNotice: "已创建验证通过的快照：{{filename}}（{{size}}）。",
      snapshotExportedNotice: "已导出数据库快照（{{size}}）。",
      backupDeletedNotice: "已删除快照并释放 {{size}}。",
      noBackups:
        "暂无受管数据库快照。升级迁移前会自动创建保护备份，也可随时手动创建。",
      reasonPreMigration: "迁移前自动",
      reasonPreRestore: "恢复前自动",
      reasonManual: "手动备份",
      schemaVersionBadge: "Schema v{{version}}",
      restoreButton: "恢复",
      deleteButton: "删除",
      confirmRestoreTitle: "确认从快照恢复并重启 Pamu？",
      confirmRestoreDescription:
        "恢复流程会先执行完整退出屏障（停止在途任务并释放文件锁），自动为当前数据库留存一份恢复前备份，完成冷替换后自动重启。",
      confirmRestoreTarget: "目标快照：{{target}}",
      confirmRestoreAction: "恢复并重启",
      confirmDeleteTitle: "确认删除此受管备份？",
      confirmDeleteDescription: "删除后将无法通过此备份回滚：{{filename}}",
      confirmDeleteAction: "删除备份",
      storageTitle: "本地存储分布与安全清理",
      storageDescription:
        "展示 Pamu 自有目录占用与同卷可用空间。快捷清理仅作用于白名单目录，绝不触碰用户工作区、受管 Worktree 或外部 CLI 凭据。",
      availableDiskLabel: "所在磁盘可用空间",
      availableDiskUnknown: "未知",
      refreshOverviewAction: "刷新",
      bucketDatabase: "会话数据库与附件",
      bucketBackups: "受管数据库快照",
      bucketLogs: "本地诊断日志",
      bucketCache: "临时缓存",
      bucketSettings: "设置与本地凭据",
      bucketWorktrees: "受管 Worktree（受保护 · 只读展示）",
      bucketFilesCount: "{{count}} 个文件",
      cleanAction: "清理",
      cleanOldBackupsAction: "清理旧备份",
      protectedBadge: "受保护",
      cleanupDoneNotice: "清理完成，移除 {{count}} 项，释放 {{bytes}}。",
      uninstallTitle: "重置或卸载前清理 Pamu 数据",
      uninstallDescription:
        "跨平台统一清理入口（适用于 macOS / Linux / Windows）。先建议导出快照留存，再勾选需要清除的 Pamu 自有数据项。",
      openCleanupWizardAction: "打开清理向导…",
      wizardTitle: "重置或卸载前清理 Pamu 本地数据",
      wizardDescription:
        "执行前会通过退出屏障安全停止所有后台任务并关闭数据库。完成后可选择立即退出以便卸载应用，或重新启动进入初始状态。",
      wizardExportFirstHint:
        "建议在清理前先导出数据库快照，便于日后恢复会话历史。",
      wizardOptionDb: "删除会话数据库、附件与受管备份",
      wizardOptionDbHint: "清除 agent.sqlite3、attachments/ 与 backups/。",
      wizardOptionCacheLogs: "删除缓存与本地诊断日志",
      wizardOptionCacheLogsHint: "清除 cache/ 与历史日志文件。",
      wizardOptionSettings:
        "同时删除 settings.json 与本地 secrets/ 凭据（默认关闭）",
      wizardOptionSettingsHint:
        "将清除主题、语言、Provider 实例配置与已保存的 API Key。",
      wizardExitAfter: "清理完成后直接退出 Pamu（适合准备卸载应用）",
      wizardRedLineTitle: "数据归属红线声明",
      wizardRedLineBody:
        "此操作绝不会删除任何用户工作区目录、受管 Worktree、外部 CLI 程序或外部登录凭据（如 ~/.claude、~/.codex 等）。",
      wizardWorktreesPathLabel:
        "受保护的受管 Worktree 目录（将保留由您自行处理）：{{path}}",
      pendingWorkWarningTitle:
        "当前存在 {{count}} 项正在进行的任务或未保存内容",
      pendingWorkWarningBody:
        "继续执行将触发完整退出屏障，停止运行中的轮次、终端、Git 写入、MCP 调用或安装任务，未保存的编辑缓冲不会被自动保存。请先保存重要文件，或点击取消返回工作区。",
      wizardProceedAction: "下一步：确认清理",
      wizardFinalConfirmTitle: "最终确认：立即执行本地数据清理？",
      wizardFinalConfirmDescription:
        "所选 Pamu 自有数据将被永久删除，操作不可撤销。确认继续？",
      wizardFinalConfirmAction: "确认清理",
      wizardNoSelectionHint: "请至少勾选一项要清理的数据。",
      cancelAction: "取消",
    },
    export: {
      action: "导出会话",
      exportCurrentSession: "导出当前会话",
      exporting: "导出中…",
      markdownOption: "导出为 Markdown (.md)",
      jsonOption: "导出为 JSON (.json)",
      savedSuccess: "已导出为 {{format}}（共 {{turns}} 轮）。",
    },
  },
  "en-US": {
    storage: {
      cardTitle: "Local history storage",
      statusNormal: "Healthy",
      statusWarning: "Near limit",
      statusExceeded: "Limit reached · Read-only",
      cardNormalHint:
        "Local session history is budgeted at 1 GiB. Deleting sessions automatically reclaims freed SQLite pages.",
      cardWarningHint:
        "Local history storage passed the 85% warning threshold. Export important sessions or delete older ones to stay below the limit.",
      cardExceededHint:
        "Local history storage reached the 1 GiB limit. Browsing, search, export, and deletion stay available; writing resumes automatically once usage drops below the cap.",
      usageSummary: "{{used}} / {{limit}} used",
      warningThresholdMeta: "85% warning: {{threshold}}",
      reclaimableMeta: "Reclaimable free pages: {{amount}}",
      refreshAction: "Refresh storage usage",
      loading: "Checking storage usage…",
      loadFailed: "Could not read local history storage status.",
      bannerWarningTitle: "Local history storage at {{percent}}%",
      bannerWarningDescription:
        "Currently using {{used}} of {{limit}}. Export backups or remove unneeded sessions ahead of the 1 GiB cap.",
      bannerExceededTitle: "Local history storage full · Read-only mode",
      bannerExceededDescription:
        "Using {{used}} of {{limit}}. Creating sessions and sending turns are paused while browsing, search, export, and cleanup remain available.",
      composerReadOnlyTitle: "History storage reached 1 GiB limit (read-only)",
      composerReadOnlyDescription:
        "Sending new messages is paused. Export this session or delete older sessions to reclaim space; sending resumes automatically.",
      homeReadOnlyNotice:
        "Local history storage reached the 1 GiB limit. Delete older or archived sessions to reclaim space and resume creating sessions.",
      goToCleanupAction: "Clean up storage",
    },
    diskFull: {
      bannerTitle: "Disk space exhausted · Database writes paused",
      bannerDescription:
        "The physical volume is full. New writes are paused to protect database integrity. Free up disk space or export a snapshot, then retry.",
      bannerAvailableMeta: "Available space: {{available}}",
      goToDataBackup: "Data & Backup",
      exportSnapshot: "Export snapshot",
      retryCheck: "Retry check",
      retrying: "Checking…",
      stillFullNotice:
        "Free disk space is still too low. Free up more space and retry.",
    },
    startupRecovery: {
      badge: "Startup Recovery Mode",
      title: "Pamu could not open the local session database",
      subtitle:
        "The runtime was not started and external workspaces were not touched. Review the details below and choose a safe recovery path.",
      errorIdLabel: "Error ID",
      dataDirLabel: "Data directory",
      spaceMeta: "Available {{available}} · Required {{required}}",
      availableOnlyMeta: "Available disk space: {{available}}",
      higherVersionTitle: "Newer local data detected · Downgrade blocked",
      higherVersionDescription:
        "This data directory was created by a newer Pamu release (found v{{found}}, this build supports up to v{{supported}}). Restore and quarantine actions are disabled to protect your data. Install the latest Pamu release to continue.",
      higherVersionUnknownDescription:
        "This data directory was created by a newer Pamu release. Restore and quarantine actions are disabled to protect your data. Install the latest Pamu release to continue.",
      diskFullTitle: "Insufficient free disk space to start or migrate",
      diskFullDescription:
        "Clear Pamu cache, old logs, or older backups (always keeping the newest 1 snapshot) to free space on the same volume, then retry launch.",
      databaseLockedTitle: "Session database is locked or inaccessible",
      databaseLockedDescription:
        "Ensure no other Pamu instance or antivirus tool is holding a lock on agent.sqlite3, then retry launch.",
      corruptOrMigrationTitle:
        "Session database is damaged or migration did not finish",
      corruptOrMigrationDescription:
        "Restore a verified snapshot in one click, or quarantine the damaged database file and start fresh.",
      preMigrationHint:
        "Pre-migration backup found: {{filename}} (recommended).",
      backupsTitle: "Available managed database snapshots",
      noBackupsHint:
        "No managed snapshots found. You can also select an external .sqlite3 snapshot file.",
      restoreAction: "Restore snapshot",
      pickExternalAction: "Choose external .sqlite3 snapshot…",
      quarantineAction: "Quarantine database & start fresh",
      openDataDirAction: "Open data directory",
      exportDiagnosticsAction: "Export offline diagnostics",
      retryLaunchAction: "Retry launch",
      exitAppAction: "Exit Pamu",
      quickCleanupTitle: "Quickly reclaim Pamu local space",
      cleanupCacheAction: "Clear cache",
      cleanupLogsAction: "Clear old logs",
      cleanupOldBackupsAction: "Clear old backups (keep newest 1)",
      cleanupDoneNotice: "Removed {{count}} item(s) and freed {{bytes}}.",
      confirmRestoreTitle: "Replace database with selected snapshot?",
      confirmRestoreDescription:
        "Pamu will verify snapshot integrity, quarantine the current database files, cold-replace the database, and restart automatically.",
      confirmRestoreAction: "Restore & restart",
      confirmQuarantineTitle: "Quarantine damaged database and start fresh?",
      confirmQuarantineDescription:
        "The current agent.sqlite3 and sidecar files will be renamed and preserved in the data directory (never permanently deleted), and Pamu will restart with a clean database.",
      confirmQuarantineAction: "Quarantine & restart",
      cancelAction: "Cancel",
      restartingNotice: "Done. Pamu is restarting…",
    },
    dataBackup: {
      pageTitle: "Data & Backup",
      pageDescription:
        "Create, export, and restore verified SQLite snapshots, inspect Pamu local storage usage, or run safe pre-uninstall cleanup.",
      snapshotsTitle: "Session database snapshots",
      snapshotsDescription:
        "Snapshots include only a consistent binary copy of agent.sqlite3 (never settings.json or local secrets). Managed backups are bounded to 5 snapshots / 1 GiB.",
      createBackupAction: "Create backup now",
      creatingBackup: "Backing up…",
      exportSnapshotAction: "Export .sqlite3 snapshot…",
      exportingSnapshot: "Exporting…",
      restoreFromFileAction: "Restore from .sqlite3 file…",
      openDataDirAction: "Open data directory",
      backupCreatedNotice: "Created verified snapshot {{filename}} ({{size}}).",
      snapshotExportedNotice: "Exported database snapshot ({{size}}).",
      backupDeletedNotice: "Deleted snapshot and reclaimed {{size}}.",
      noBackups:
        "No managed snapshots yet. Pamu automatically creates a backup before schema upgrades, or you can create one manually.",
      reasonPreMigration: "Pre-migration",
      reasonPreRestore: "Pre-restore",
      reasonManual: "Manual",
      schemaVersionBadge: "Schema v{{version}}",
      restoreButton: "Restore",
      deleteButton: "Delete",
      confirmRestoreTitle: "Restore snapshot and restart Pamu?",
      confirmRestoreDescription:
        "Pamu will run the full exit barrier, save a pre-restore backup of the current database, cold-replace agent.sqlite3, and restart automatically.",
      confirmRestoreTarget: "Target snapshot: {{target}}",
      confirmRestoreAction: "Restore & restart",
      confirmDeleteTitle: "Delete managed backup?",
      confirmDeleteDescription:
        "You will no longer be able to roll back to {{filename}}.",
      confirmDeleteAction: "Delete backup",
      storageTitle: "Local storage breakdown & safe cleanup",
      storageDescription:
        "Shows Pamu-owned local directories and available volume space. Quick cleanup only touches whitelisted directories and never modifies workspaces, Managed Worktrees, or external CLI credentials.",
      availableDiskLabel: "Available disk space",
      availableDiskUnknown: "Unknown",
      refreshOverviewAction: "Refresh",
      bucketDatabase: "Session database & attachments",
      bucketBackups: "Managed database snapshots",
      bucketLogs: "Local diagnostic logs",
      bucketCache: "Temporary cache",
      bucketSettings: "Settings & local secrets",
      bucketWorktrees: "Managed Worktrees (Protected · Read-only)",
      bucketFilesCount: "{{count}} file(s)",
      cleanAction: "Clean",
      cleanOldBackupsAction: "Clean old backups",
      protectedBadge: "Protected",
      cleanupDoneNotice: "Cleaned {{count}} item(s) and freed {{bytes}}.",
      uninstallTitle: "Reset or pre-uninstall Pamu data cleanup",
      uninstallDescription:
        "Cross-platform cleanup wizard (macOS / Linux / Windows). Export a snapshot first if needed, then choose which Pamu-owned local buckets to remove.",
      openCleanupWizardAction: "Open cleanup wizard…",
      wizardTitle: "Reset or pre-uninstall local data cleanup",
      wizardDescription:
        "Pamu will run the exit barrier to settle active tasks and close SQLite before deleting selected buckets, then exit (for uninstall) or restart cleanly.",
      wizardExportFirstHint:
        "Export a database snapshot first so you can restore your session history later.",
      wizardOptionDb:
        "Delete session database, attachments, and managed backups",
      wizardOptionDbHint: "Removes agent.sqlite3, attachments/, and backups/.",
      wizardOptionCacheLogs: "Delete cache and local diagnostic logs",
      wizardOptionCacheLogsHint: "Removes cache/ and rotated log files.",
      wizardOptionSettings:
        "Also delete settings.json and local secrets/ (off by default)",
      wizardOptionSettingsHint:
        "Clears theme, language, provider instance settings, and stored API keys.",
      wizardExitAfter:
        "Exit Pamu after cleanup (recommended before uninstalling the app)",
      wizardRedLineTitle: "Ownership boundary guarantee",
      wizardRedLineBody:
        "This never deletes user workspaces, Managed Worktrees, external CLI binaries, or external CLI credentials (~/.claude, ~/.codex, etc.).",
      wizardWorktreesPathLabel:
        "Protected Managed Worktrees path (preserved for you to manage): {{path}}",
      pendingWorkWarningTitle:
        "{{count}} active task(s) or unsaved item(s) in progress",
      pendingWorkWarningBody:
        "Continuing runs the full exit barrier, stopping active turns, terminals, Git writes, MCP calls, or installer tasks. Unsaved editor buffers will not be auto-saved. Cancel to finish saving first, or confirm to stop and proceed.",
      wizardProceedAction: "Next: Confirm cleanup",
      wizardFinalConfirmTitle: "Final confirmation: clean selected local data?",
      wizardFinalConfirmDescription:
        "Selected Pamu-owned local data will be permanently deleted. Continue?",
      wizardFinalConfirmAction: "Confirm cleanup",
      wizardNoSelectionHint: "Select at least one data bucket to clean.",
      cancelAction: "Cancel",
    },
    export: {
      action: "Export",
      exportCurrentSession: "Export current session",
      exporting: "Exporting…",
      markdownOption: "Export as Markdown (.md)",
      jsonOption: "Export as JSON (.json)",
      savedSuccess: "Exported as {{format}} ({{turns}} turn(s)).",
    },
  },
});
