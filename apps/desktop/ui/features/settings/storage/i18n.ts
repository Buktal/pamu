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
      databaseDescription: "存储本地对话、工作区索引与输入草稿。",
      exportTitle: "导出数据快照",
      exportDescription:
        "将本地对话数据库导出为独立的备份快照文件，不包含应用设置与凭据。",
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
        "清除本地 Token 用量与费用统计记录，不影响对话记录与设置。",
      resetUsageAction: "清除统计",
      confirmResetUsage: "清除用量统计？",
      resetUsageWarning: "清除后，用量页面中的历史统计将归零且无法恢复。",
      resetUsageImpactRemoved: "本地 Token 用量明细、费用统计与按日汇总",
      resetUsageImpactRetained: "对话记录、应用设置与已保存凭据",
      confirmResetUsageAction: "清除统计",
      usageResetDone: "已清除本地用量统计。",
      resetCredentialsTitle: "清除已保存凭据",
      resetCredentialsDescription:
        "清除已保存的 API 密钥、外部 MCP 与代理凭据，不影响对话与工作区文件。",
      resetCredentialsAction: "清除凭据",
      confirmResetCredentials: "清除已保存凭据？",
      resetCredentialsWarning:
        "清除后无法恢复，相关智能体、外部 MCP 与代理需重新填写密钥或密码才能继续使用。",
      resetCredentialsImpactRemoved:
        "智能体 API 密钥、外部 MCP 凭据、代理密码及本地凭据库",
      resetCredentialsImpactRetained:
        "对话记录、应用设置、工作副本与工作区文件",
      confirmResetCredentialsAction: "清除凭据",
      ackResetCredentials: "我已知晓已保存凭据将被清除，后续需重新填写",
      resetTitle: "重置本地数据",
      resetDescription:
        "永久删除本地对话、定时任务、用量统计与附件并重启，保留设置、凭据与工作区文件。",
      resetAction: "重置数据",
      confirmRestore: "从快照恢复数据？",
      restoreWarning:
        "Pamu 将停止运行中的任务，使用所选快照替换当前对话数据库并自动重启。应用设置与凭据将保留。",
      confirmRestoreAction: "恢复并重启",
      confirmReset: "重置本地数据？",
      resetWarning:
        "此操作无法撤销。Pamu 将永久删除本地工作数据并自动重启，运行中的任务会先停止。",
      resetImpactRemoved: "本地对话、草稿、附件、定时任务、用量统计与内部备份",
      resetImpactRetained: "应用设置、已保存凭据、工作副本与工作区文件",
      impactClearedLabel: "将清除",
      impactDeletedLabel: "将删除",
      impactRetainedLabel: "保留",
      confirmResetAction: "重置并重启",
      ackResetLocalData: "我已知晓本地对话与数据将被永久删除且无法恢复",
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
        "Stores local chats, workspace indexes, and input drafts.",
      exportTitle: "Export snapshot",
      exportDescription:
        "Export local chats to a standalone backup snapshot, excluding settings and credentials.",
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
        "Clear local token usage and cost statistics without affecting chats or settings.",
      resetUsageAction: "Clear stats",
      confirmResetUsage: "Clear usage statistics?",
      resetUsageWarning:
        "Usage charts and cost history will reset to zero and cannot be recovered.",
      resetUsageImpactRemoved:
        "Local token usage records, cost stats, and daily summaries",
      resetUsageImpactRetained: "Chats, app settings, and saved credentials",
      confirmResetUsageAction: "Clear stats",
      usageResetDone: "Local usage statistics cleared.",
      resetCredentialsTitle: "Clear saved credentials",
      resetCredentialsDescription:
        "Clear saved API keys, external MCP secrets, and proxy passwords without affecting chats or workspace files.",
      resetCredentialsAction: "Clear credentials",
      confirmResetCredentials: "Clear saved credentials?",
      resetCredentialsWarning:
        "This cannot be undone. Affected agents, external MCP servers, and proxies will need their keys or passwords re-entered.",
      resetCredentialsImpactRemoved:
        "Agent API keys, external MCP secrets, proxy passwords, and local credential vault",
      resetCredentialsImpactRetained:
        "Chats, app settings, worktree copies, and workspace files",
      confirmResetCredentialsAction: "Clear credentials",
      ackResetCredentials:
        "I understand saved credentials will be cleared and must be re-entered",
      resetTitle: "Reset local data",
      resetDescription:
        "Permanently delete local chats, scheduled tasks, usage stats, and attachments and restart; settings and credentials stay.",
      resetAction: "Reset data",
      confirmRestore: "Restore from snapshot?",
      restoreWarning:
        "Pamu will stop active tasks, replace the current chat database with the selected snapshot, and restart. App settings and credentials are retained.",
      confirmRestoreAction: "Restore and restart",
      confirmReset: "Reset local data?",
      resetWarning:
        "This cannot be undone. Pamu will permanently delete local data and restart automatically, stopping any running tasks first.",
      resetImpactRemoved:
        "Local chats, drafts, attachments, scheduled tasks, usage stats, and internal backups",
      resetImpactRetained:
        "App settings, saved credentials, worktree copies, and workspace files",
      impactClearedLabel: "Clears",
      impactDeletedLabel: "Deletes",
      impactRetainedLabel: "Keeps",
      confirmResetAction: "Reset and restart",
      ackResetLocalData:
        "I understand local chats and data will be permanently deleted",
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
