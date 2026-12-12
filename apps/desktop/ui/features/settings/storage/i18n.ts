/** Bilingual copy for database snapshots and confirmed local-history reset. */
import { defineLocaleBundle } from "@/i18n/bundle";

export const storageLocale = defineLocaleBundle({
  "zh-CN": {
    dataStorage: {
      pageTitle: "数据与存储",
      pageDescription: "导出、恢复或重置本机会话数据。",
      exportTitle: "导出快照",
      exportDescription:
        "保存会话数据库的一致性副本，不包含应用设置和实例凭据。",
      exportAction: "导出快照",
      restoreTitle: "从快照恢复",
      restoreDescription: "选择快照替换当前会话数据，并重新启动 Pamu。",
      restoreAction: "选择快照",
      resetTitle: "重置本地数据",
      resetDescription:
        "删除本机会话、附件和快照，保留设置、凭据及工作区文件。",
      resetAction: "重置本地数据",
      confirmRestore: "恢复会话数据？",
      restoreWarning:
        "Pamu 将结束活动任务、替换会话数据库并重启。应用设置和实例凭据保留。",
      confirmRestoreAction: "恢复并重启",
      confirmReset: "重置本地数据？",
      resetWarning:
        "Pamu 将结束活动任务，永久删除本机会话、附件和快照并重启。应用设置、实例凭据、受管 Worktree 和工作区文件保留。",
      confirmResetAction: "重置并重启",
      cancel: "取消",
      exported: "已导出快照（{{size}}）。",
      restarting: "数据操作已完成，正在重启 Pamu。",
    },
  },
  "en-US": {
    dataStorage: {
      pageTitle: "Data & Storage",
      pageDescription: "Export, restore, or reset local conversation data.",
      exportTitle: "Export snapshot",
      exportDescription:
        "Save a consistent copy of the conversation database. App settings and credentials are excluded.",
      exportAction: "Export snapshot",
      restoreTitle: "Restore from snapshot",
      restoreDescription:
        "Choose a snapshot to replace conversation data and restart Pamu.",
      restoreAction: "Choose snapshot",
      resetTitle: "Reset local data",
      resetDescription:
        "Delete local conversations, attachments, and snapshots. Keep settings, credentials, and workspace files.",
      resetAction: "Reset local data",
      confirmRestore: "Restore conversation data?",
      restoreWarning:
        "Pamu will stop active tasks, replace the conversation database, and restart. App settings and credentials are retained.",
      confirmRestoreAction: "Restore and restart",
      confirmReset: "Reset local data?",
      resetWarning:
        "Pamu will stop active tasks, permanently delete local conversations, attachments, and snapshots, and restart. Settings, credentials, managed worktrees, and workspace files are retained.",
      confirmResetAction: "Reset and restart",
      cancel: "Cancel",
      exported: "Snapshot exported ({{size}}).",
      restarting: "Data operation completed. Restarting Pamu.",
    },
  },
});
