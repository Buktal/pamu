/** Bilingual copy for external chat import, database snapshots, and confirmed local-history reset. */
import { defineLocaleBundle } from "@/i18n/bundle";

export const storageLocale = defineLocaleBundle({
  "zh-CN": {
    dataStorage: {
      pageTitle: "数据与备份",
      storageSectionTitle: "本地存储",
      backupSectionTitle: "备份与导入",
      cleanupSectionTitle: "清理与重置",
      dataDirectoryLabel: "数据目录",
      openDataDirAction: "打开目录",
      copyPathAction: "复制路径",
      pathCopied: "已复制",
      databaseTitle: "本地数据库",
      databaseDescription:
        "存储本地对话、工作区索引与输入草稿（agent.sqlite3）。",
      exportTitle: "导出数据快照",
      exportDescription:
        "将本地对话数据库导出为独立的 SQLite 快照文件，不包含应用设置与凭据。",
      exportAction: "导出快照",
      restoreTitle: "从快照恢复",
      restoreDescription:
        "使用已有快照文件替换当前对话数据库，保留应用设置与凭据，完成后自动重启。",
      restoreAction: "选择快照",
      importExternalTitle: "导入外部对话",
      importExternalDescription:
        "从本机 Claude Code、Codex、OpenCode、Pi 等工具导入历史对话记录。",
      importExternalAction: "导入对话",
      resetUsageTitle: "清除用量统计",
      resetUsageDescription:
        "永久清除本地 Token 用量明细与按日汇总，不影响对话记录与设置。",
      resetUsageAction: "清除统计",
      confirmResetUsage: "确认清除用量统计？",
      resetUsageWarning:
        "此操作将永久清除本地 Token 用量明细与按日汇总，已有对话记录与应用设置将保留。",
      confirmResetUsageAction: "确认清除",
      usageResetDone: "已清除本地用量统计。",
      resetCredentialsTitle: "清除已保存凭据",
      resetCredentialsDescription:
        "清空本地加密存储的 API 密钥与敏感凭据，不影响对话记录与工作区文件。",
      resetCredentialsAction: "清除凭据",
      confirmResetCredentials: "确认清除已保存凭据？",
      resetCredentialsWarning:
        "本地加密存储的 API 密钥与敏感凭据将被清空，后续需重新填写。对话记录、工作副本与工作区文件将保留。",
      confirmResetCredentialsAction: "确认清除",
      ackResetCredentials: "我已知晓已保存凭据将被清空并需要重新填写",
      resetTitle: "重置本地数据",
      resetDescription:
        "永久删除本地对话、附件与恢复快照并重启，保留应用设置、凭据与工作区文件。",
      resetAction: "重置数据",
      confirmRestore: "确认从快照恢复数据？",
      restoreWarning:
        "Pamu 将停止运行中的任务，使用所选快照替换当前对话数据库并自动重启。应用设置与凭据将保留。",
      confirmRestoreAction: "恢复并重启",
      confirmReset: "确认重置本地数据？",
      resetWarning:
        "Pamu 将停止运行中的任务，永久删除本地对话、附件与恢复快照并自动重启。应用设置、凭据、工作副本与工作区文件将保留。",
      confirmResetAction: "重置并重启",
      ackResetLocalData: "我已知晓此操作将永久删除本地对话记录、附件与恢复快照",
      cancel: "取消",
      exported: "已导出数据快照（{{size}}）。",
      credentialsResetCleared:
        "已清除 {{count}} 条已保存凭据，请重新填写所需凭据。",
      credentialsResetDone: "凭据已清除，可重新保存凭据。",
      restarting: "数据操作已完成，正在重启 Pamu。",
    },
  },
  "en-US": {
    dataStorage: {
      pageTitle: "Data & backup",
      storageSectionTitle: "Local storage",
      backupSectionTitle: "Backup & import",
      cleanupSectionTitle: "Cleanup & reset",
      dataDirectoryLabel: "Data folder",
      openDataDirAction: "Open folder",
      copyPathAction: "Copy path",
      pathCopied: "Copied",
      databaseTitle: "Local database",
      databaseDescription:
        "Stores local chats, workspace indexes, and input drafts (agent.sqlite3).",
      exportTitle: "Export snapshot",
      exportDescription:
        "Export local chats to a SQLite snapshot, excluding settings and credentials.",
      exportAction: "Export snapshot",
      restoreTitle: "Restore from snapshot",
      restoreDescription:
        "Replace local chats with a snapshot and restart, keeping settings and credentials.",
      restoreAction: "Choose snapshot",
      importExternalTitle: "Import external chats",
      importExternalDescription:
        "Import chat history from local tools such as Claude Code, Codex, OpenCode, or Pi.",
      importExternalAction: "Import chats",
      resetUsageTitle: "Clear usage statistics",
      resetUsageDescription:
        "Permanently clear local token usage records and daily summaries without affecting chats or settings.",
      resetUsageAction: "Clear stats",
      confirmResetUsage: "Clear usage statistics?",
      resetUsageWarning:
        "This permanently clears local token usage records and daily summaries. Existing chats and settings are retained.",
      confirmResetUsageAction: "Clear stats",
      usageResetDone: "Local usage statistics cleared.",
      resetCredentialsTitle: "Clear saved credentials",
      resetCredentialsDescription:
        "Clear locally encrypted API keys and sensitive credentials without affecting chats or workspace files.",
      resetCredentialsAction: "Clear credentials",
      confirmResetCredentials: "Clear saved credentials?",
      resetCredentialsWarning:
        "Locally encrypted API keys and sensitive credentials will be cleared and must be re-entered. Chats, worktree copies, and workspace files are retained.",
      confirmResetCredentialsAction: "Clear credentials",
      ackResetCredentials:
        "I understand saved credentials will be cleared and must be re-entered",
      resetTitle: "Reset local data",
      resetDescription:
        "Permanently delete local chats, attachments, and snapshots and restart; settings and credentials stay.",
      resetAction: "Reset data",
      confirmRestore: "Restore from snapshot?",
      restoreWarning:
        "Pamu will stop active tasks, replace the current chat database with the selected snapshot, and restart. App settings and credentials are retained.",
      confirmRestoreAction: "Restore and restart",
      confirmReset: "Reset local data?",
      resetWarning:
        "Pamu will stop active tasks, permanently delete local chats, attachments, and snapshots, and restart. Settings, credentials, worktree copies, and workspace files are retained.",
      confirmResetAction: "Reset and restart",
      ackResetLocalData:
        "I understand this permanently deletes local chats, attachments, and snapshots",
      cancel: "Cancel",
      exported: "Snapshot exported ({{size}}).",
      credentialsResetCleared:
        "Cleared {{count}} saved credential(s). Re-enter the credentials you need.",
      credentialsResetDone:
        "Credentials cleared. You can save new credentials now.",
      restarting: "Data operation completed. Restarting Pamu.",
    },
  },
});
