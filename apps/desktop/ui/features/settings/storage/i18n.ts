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
      settingsFileTitle: "设置文件",
      settingsFileDescription:
        "在默认编辑器中打开 settings.json，直接查看或编辑偏好设置。",
      openSettingsFileAction: "打开 settings.json",
      databaseTitle: "本地数据库",
      databaseDescription: "存储本地对话、工作区索引与输入草稿。",
      exportSettingsTitle: "导出设置",
      exportSettingsDescription:
        "将偏好设置、智能体、MCP 服务器与快捷键导出为 JSON，不包含已保存凭据。",
      exportSettingsAction: "导出设置",
      importSettingsTitle: "导入设置",
      importSettingsDescription:
        "校验 settings.json 文件，预览合并或替换变更，并在写入前自动备份当前设置。",
      importSettingsAction: "导入设置",
      confirmImportSettings: "导入设置？",
      importSettingsDescriptionModal:
        "选择如何应用此设置文件。写入前将自动备份当前的 settings.json。",
      importSettingsModeLabel: "导入模式",
      importSettingsModeMerge: "合并",
      importSettingsModeReplace: "替换",
      importSettingsModeMergeHint:
        "保留现有偏好设置及未冲突的智能体与 MCP 配置，同时保留匹配项的本机凭据。",
      importSettingsModeReplaceHint:
        "将当前设置替换为导入的文件内容；未包含在文件中的配置将被移除。",
      importSettingsLoadingPreview: "正在计算变更预览…",
      importSettingsSummaryChangesLabel: "将更新",
      importSettingsSummaryNoChanges: "与当前设置相比无可见变更。",
      importSettingsSummaryPreferences: "{{count}} 项偏好设置",
      importSettingsSummaryProviders: "{{count}} 个智能体",
      importSettingsSummaryExternalMcps: "{{count}} 个外部 MCP",
      importSettingsSummaryShortcuts: "{{count}} 组快捷键",
      importSettingsSummaryCommandRules: "{{count}} 组命令规则",
      importSettingsSummarySkippedLabel: "已跳过",
      importSettingsSummarySkippedItems: "{{items}}",
      importSettingsSummarySecretsLabel: "凭据",
      importSettingsSummarySecretsPreserved:
        "将保留 {{count}} 条本机凭据引用。",
      importSettingsSummarySecretsStripped:
        "导入文件中包含 {{count}} 条外部凭据引用，已自动剥离。",
      importSettingsSummarySecretsExcluded:
        "设置文件不包含密钥内容，导入后如有需要请重新填写对应凭据。",
      importSettingsSummaryBackupLabel: "自动备份",
      importSettingsSummaryBackupHint:
        "应用前会在数据目录中保存 settings.json.backup-*。",
      confirmImportSettingsAction: "导入设置",
      settingsExported: "已导出设置（{{size}}），已排除已保存凭据。",
      settingsImported: "已导入设置，原配置已备份为 {{backup}}。",
      settingsImportedNoBackup: "已导入设置。",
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
      resetUsageWarning: "清除后用量与费用统计将归零，无法恢复。",
      resetUsageImpactRemoved: "Token 用量明细与费用统计",
      resetUsageImpactRetained: "对话记录、应用设置与已保存凭据",
      confirmResetUsageAction: "清除统计",
      usageResetDone: "已清除本地用量统计。",
      resetCredentialsTitle: "清除已保存凭据",
      resetCredentialsDescription:
        "清除已保存的 API 密钥、外部 MCP 与代理凭据并关闭本地 MCP HTTP 接入，不影响对话与工作区文件。",
      resetCredentialsAction: "清除凭据",
      confirmResetCredentials: "清除已保存凭据？",
      resetCredentialsWarning:
        "清除后无法恢复，相关智能体、外部 MCP 与代理需重新填写密钥或密码，且会同步关闭本地 MCP HTTP 接入。",
      resetCredentialsImpactRemoved:
        "API 密钥、外部 MCP 凭据、代理密码与本地 MCP HTTP 令牌（并关闭本地 MCP HTTP）",
      resetCredentialsImpactRetained: "对话记录、应用设置与工作区文件",
      confirmResetCredentialsAction: "清除凭据",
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
        "此操作不可撤销。运行中的任务会先停止，清空本地数据后自动重启。",
      resetImpactRemoved: "对话记录、草稿、附件、定时任务与用量统计",
      resetImpactRetained: "应用设置、已保存凭据与工作区文件",
      impactClearedLabel: "清除",
      impactDeletedLabel: "删除",
      impactRetainedLabel: "保留",
      confirmResetAction: "重置并重启",
      ackResetLocalData: "确认永久删除本地数据",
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
      settingsFileTitle: "Settings file",
      settingsFileDescription:
        "Open settings.json in your default editor to inspect or edit preferences directly.",
      openSettingsFileAction: "Open settings.json",
      databaseTitle: "Local database",
      databaseDescription:
        "Stores local chats, workspace indexes, and input drafts.",
      exportSettingsTitle: "Export settings",
      exportSettingsDescription:
        "Export preferences, agents, MCP servers, and shortcuts to JSON. Saved credentials are excluded.",
      exportSettingsAction: "Export settings",
      importSettingsTitle: "Import settings",
      importSettingsDescription:
        "Validate a settings.json file, preview merge or replace changes, and save an automatic backup first.",
      importSettingsAction: "Import settings",
      confirmImportSettings: "Import settings?",
      importSettingsDescriptionModal:
        "Choose how to apply this settings file. Your current settings.json will be backed up automatically first.",
      importSettingsModeLabel: "Import mode",
      importSettingsModeMerge: "Merge",
      importSettingsModeReplace: "Replace",
      importSettingsModeMergeHint:
        "Updates imported fields while keeping existing agents, MCP servers, and local credentials for matching entries.",
      importSettingsModeReplaceHint:
        "Replaces current settings with the imported file. Entries omitted from the file will be removed.",
      importSettingsLoadingPreview: "Calculating import preview...",
      importSettingsSummaryChangesLabel: "Changes",
      importSettingsSummaryNoChanges:
        "No visible changes from current settings.",
      importSettingsSummaryPreferences: "{{count}} preference(s)",
      importSettingsSummaryProviders: "{{count}} agent(s)",
      importSettingsSummaryExternalMcps: "{{count}} external MCP(s)",
      importSettingsSummaryShortcuts: "{{count}} shortcut(s)",
      importSettingsSummaryCommandRules: "{{count}} command rule scope(s)",
      importSettingsSummarySkippedLabel: "Skipped",
      importSettingsSummarySkippedItems: "{{items}}",
      importSettingsSummarySecretsLabel: "Credentials",
      importSettingsSummarySecretsPreserved:
        "Preserves {{count}} local credential reference(s) for matching entries.",
      importSettingsSummarySecretsStripped:
        "Stripped {{count}} external credential reference(s) from the imported file.",
      importSettingsSummarySecretsExcluded:
        "Secret values are never stored in settings.json; re-enter credentials where needed.",
      importSettingsSummaryBackupLabel: "Backup",
      importSettingsSummaryBackupHint:
        "Saves an automatic settings.json.backup-* copy in your data folder before applying.",
      confirmImportSettingsAction: "Import settings",
      settingsExported:
        "Settings exported ({{size}}). Saved credentials excluded.",
      settingsImported: "Settings imported. Backup saved as {{backup}}.",
      settingsImportedNoBackup: "Settings imported.",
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
        "Usage charts and cost history will reset to zero and cannot be undone.",
      resetUsageImpactRemoved: "Token usage records and cost stats",
      resetUsageImpactRetained: "Chats, app settings, and saved credentials",
      confirmResetUsageAction: "Clear stats",
      usageResetDone: "Local usage statistics cleared.",
      resetCredentialsTitle: "Clear saved credentials",
      resetCredentialsDescription:
        "Clear saved API keys, external MCP secrets, and proxy passwords and disable Local MCP HTTP access without affecting chats or workspace files.",
      resetCredentialsAction: "Clear credentials",
      confirmResetCredentials: "Clear saved credentials?",
      resetCredentialsWarning:
        "Cannot be undone. Re-enter keys or passwords for affected agents, external MCP servers, and proxies; Local MCP HTTP access will also be disabled.",
      resetCredentialsImpactRemoved:
        "API keys, external MCP secrets, proxy passwords, and Local MCP HTTP tokens (disables Local MCP HTTP)",
      resetCredentialsImpactRetained: "Chats, settings, and workspace files",
      confirmResetCredentialsAction: "Clear credentials",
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
        "Cannot be undone. Running tasks will stop, local data will be deleted, and Pamu will restart.",
      resetImpactRemoved:
        "Chats, drafts, attachments, scheduled tasks, and usage stats",
      resetImpactRetained: "Settings, saved credentials, and workspace files",
      impactClearedLabel: "Clears",
      impactDeletedLabel: "Deletes",
      impactRetainedLabel: "Keeps",
      confirmResetAction: "Reset and restart",
      ackResetLocalData: "Permanently delete local data",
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
