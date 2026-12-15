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
      resetCredentialsTitle: "重置凭据库",
      resetCredentialsDescription:
        "当系统凭据主密钥丢失或 secrets.enc 损坏时，安全清除已加密凭据与悬空引用；保留会话历史、普通设置和工作区文件。",
      resetCredentialsAction: "重置凭据库",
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
      confirmResetCredentials: "重置本地凭据库？",
      resetCredentialsWarning:
        "Pamu 将删除 secrets.enc 并清除设置中所有悬空凭据引用，之后需要重新填写已保存的 API 密钥、敏感环境变量与外部 MCP 密钥。本地会话历史、受管 Worktree 与工作区文件保留。",
      confirmResetCredentialsAction: "确认重置凭据库",
      cancel: "取消",
      exported: "已导出快照（{{size}}）。",
      credentialsResetCleared:
        "已重置本地凭据库并清除 {{count}} 条凭据引用。请重新配置所需的密钥或密码。",
      credentialsResetDone: "已重置本地凭据库，现可重新保存新的凭据。",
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
      resetCredentialsTitle: "Reset credential vault",
      resetCredentialsDescription:
        "Safely clear secrets.enc and dangling secret references if the OS keyring master key is lost or corrupted. Conversations, non-secret settings, and workspaces are retained.",
      resetCredentialsAction: "Reset credential vault",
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
      confirmResetCredentials: "Reset local credential vault?",
      resetCredentialsWarning:
        "Pamu will delete secrets.enc and clear dangling secret references from settings. You will need to re-enter saved API keys, sensitive environment variables, and external MCP secrets. Conversations, managed worktrees, and workspace files are retained.",
      confirmResetCredentialsAction: "Confirm vault reset",
      cancel: "Cancel",
      exported: "Snapshot exported ({{size}}).",
      credentialsResetCleared:
        "Credential vault reset and {{count}} secret reference(s) cleared. Re-enter credentials where needed.",
      credentialsResetDone:
        "Credential vault reset. You can now save new credentials.",
      restarting: "Data operation completed. Restarting Pamu.",
    },
  },
});
