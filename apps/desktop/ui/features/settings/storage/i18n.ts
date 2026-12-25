/** Bilingual copy for external chat import, database snapshots, and confirmed local-history reset. */
import { defineLocaleBundle } from "@/i18n/bundle";

export const storageLocale = defineLocaleBundle({
  "zh-CN": {
    dataStorage: {
      pageTitle: "备份与重置",
      pageDescription: "备份、恢复或清除本地数据。",
      storageSummaryTitle: "本地对话数据库",
      storageSummaryDescription: "本地对话、工作区索引与草稿存储位置。",
      databaseSizeLabel: "数据库体积",
      dataDirectoryLabel: "数据目录",
      openDataDirAction: "打开目录",
      copyPathAction: "复制路径",
      pathCopied: "已复制",
      exportTitle: "导出快照",
      exportDescription: "备份本地对话记录（不含设置和 API 密钥）。",
      exportAction: "导出快照",
      importExternalTitle: "导入外部对话",
      importExternalDescription:
        "从 Claude Code、Codex、OpenCode、Pi 等本机工具导入历史对话。",
      importExternalAction: "导入对话",
      restoreTitle: "从快照恢复",
      restoreDescription: "选择备份文件替换当前对话记录并重启 Pamu。",
      restoreAction: "选择快照",
      resetCredentialsTitle: "清除已保存的密钥",
      dangerZoneTitle: "危险操作",
      resetCredentialsDescription: "密钥无法读取时使用，对话和文件不受影响。",
      resetCredentialsAction: "清除密钥",
      resetTitle: "重置本地数据",
      resetDescription:
        "删除本地对话、附件和快照，保留设置、密钥及工作区文件。",
      resetAction: "重置本地数据",
      confirmRestore: "恢复对话数据？",
      restoreWarning:
        "Pamu 将停止运行中的任务、替换对话记录并重启。应用设置和密钥会保留。",
      confirmRestoreAction: "恢复并重启",
      confirmReset: "重置本地数据？",
      resetWarning:
        "Pamu 将停止运行中的任务，永久删除本地对话、附件和快照并重启。设置、密钥、工作副本和项目文件会保留。",
      confirmResetAction: "重置并重启",
      ackResetLocalData: "我了解这会永久删除本地对话记录、附件与快照",
      confirmResetCredentials: "清除已保存的密钥？",
      resetCredentialsWarning:
        "将清空已保存的 API 密钥和敏感信息，之后需要重新填写。对话记录、工作副本和项目文件会保留。",
      confirmResetCredentialsAction: "确认清除",
      ackResetCredentials: "我了解已保存的密钥将被清空并需要重新填写",
      cancel: "取消",
      exported: "已导出快照（{{size}}）。",
      credentialsResetCleared:
        "已清除 {{count}} 条密钥，请重新填写需要的密钥。",
      credentialsResetDone: "已清除，可以重新保存密钥。",
      restarting: "数据操作已完成，正在重启 Pamu。",
    },
  },
  "en-US": {
    dataStorage: {
      pageTitle: "Backup & reset",
      pageDescription: "Back up, restore, or clear local data.",
      storageSummaryTitle: "Local chat database",
      storageSummaryDescription:
        "Location of local chats, workspace index, and drafts.",
      databaseSizeLabel: "Database size",
      dataDirectoryLabel: "Data folder",
      openDataDirAction: "Open folder",
      copyPathAction: "Copy path",
      pathCopied: "Copied",
      exportTitle: "Export snapshot",
      exportDescription:
        "Back up local chat history (app settings and API keys are excluded).",
      exportAction: "Export snapshot",
      importExternalTitle: "Import external chats",
      importExternalDescription:
        "Import chat history from local tools such as Claude Code, Codex, OpenCode, or Pi.",
      importExternalAction: "Import chats",
      restoreTitle: "Restore from snapshot",
      restoreDescription:
        "Choose a backup to replace local chats and restart Pamu.",
      restoreAction: "Choose snapshot",
      resetCredentialsTitle: "Clear saved keys",
      dangerZoneTitle: "Danger zone",
      resetCredentialsDescription:
        "Use when saved keys cannot be read; chats and files stay safe.",
      resetCredentialsAction: "Clear keys",
      resetTitle: "Reset local data",
      resetDescription:
        "Delete local chats, attachments, and snapshots. Keep settings, keys, and workspace files.",
      resetAction: "Reset local data",
      confirmRestore: "Restore conversation data?",
      restoreWarning:
        "Pamu will stop active tasks, replace chat history, and restart. App settings and keys are retained.",
      confirmRestoreAction: "Restore and restart",
      confirmReset: "Reset local data?",
      resetWarning:
        "Pamu will stop active tasks, permanently delete local chats, attachments, and snapshots, and restart. Settings, keys, worktree copies, and workspace files are retained.",
      confirmResetAction: "Reset and restart",
      ackResetLocalData:
        "I understand this permanently deletes local chats, attachments, and snapshots",
      confirmResetCredentials: "Clear saved keys?",
      resetCredentialsWarning:
        "Saved API keys and sensitive secrets will be cleared and must be re-entered. Chats, worktree copies, and workspace files are retained.",
      confirmResetCredentialsAction: "Clear keys",
      ackResetCredentials:
        "I understand saved keys will be cleared and must be entered again",
      cancel: "Cancel",
      exported: "Snapshot exported ({{size}}).",
      credentialsResetCleared:
        "Cleared {{count}} saved key(s). Enter the keys you need again.",
      credentialsResetDone: "Keys cleared. You can save new keys now.",
      restarting: "Data operation completed. Restarting Pamu.",
    },
  },
});
