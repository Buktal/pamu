/**
 * Bilingual copy for the Native Session Import wizard, entry actions, lock warnings,
 * pagination notices, and three-state batch import summary report.
 * Owned alongside `features/session-import` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const sessionImportLocale = defineLocaleBundle({
  "zh-CN": {
    sessionImport: {
      entryAction: "导入原生会话…",
      entryActionShort: "导入原生会话",
      dialogTitle: "导入已有原生会话",
      dialogDescription:
        "扫描外部终端中已有的原生会话并纳管到 Pamu。导入后仅还原最近只读历史，不修改工作区磁盘文件，且权限模式自动降为询问模式。",
      providerRailLabel: "可扫描的 Provider 实例",
      noEligibleInstancesTitle: "暂无支持原生会话扫描的已启用实例",
      noEligibleInstancesDescription:
        "请先在设置 → Provider 中启用 Claude Code、Codex、OpenCode、Pi，或已声明 session/list 能力的 ACP 实例。",
      scopeAriaLabel: "扫描工作区范围",
      scopeCurrentWorkspace: "当前工作区",
      scopeAllDirectories: "全部目录",
      timeRangeAriaLabel: "更新时间筛选",
      timeRangeAll: "全部时间",
      timeRange24h: "24 小时内",
      timeRange7d: "7 天内",
      timeRange30d: "30 天内",
      searchPlaceholder: "按标题、会话 ID 或目录路径筛选…",
      searchAriaLabel: "筛选发现的原生会话",
      refreshAria: "重新扫描原生会话",
      quotaBlockedTitle: "本地历史存储已达上限（只读模式）",
      quotaBlockedDescription:
        "当前无法导入新的原生会话，但仍可浏览并跳转到已导入会话。请先导出备份或清理旧会话后再导入。",
      loadingSessions: "正在扫描外部原生会话…",
      loadErrorTitle: "扫描原生会话失败",
      loadErrorFallback: "无法读取该 Provider 实例的外部原生会话，请重试。",
      retryLoadAction: "重新扫描",
      emptyListTitle: "未发现可导入的原生会话",
      emptyListDescription:
        "尝试切换到「全部目录」、放宽时间范围或调整搜索关键词。",
      truncatedBannerTitle: "已达到单次扫描上限或扫描超时",
      truncatedBannerDescription:
        "已返回目前发现的 {{count}} 条会话（单次最多返回 500 条）。可切换至「当前工作区」或按时间/关键词进一步缩小范围。",
      selectAllVisible: "全选当前可导入项 ({{count}})",
      clearSelection: "清空选择",
      selectedCountSummary: "已选 {{selected}} 项（可导入 {{selectable}} 项）",
      loadMoreAction: "加载更多",
      loadingMoreAction: "正在加载更多…",
      importSelectedAction: "导入已选会话 ({{count}})",
      importingProgress: "正在串行导入 {{count}} 个原生会话…",
      closeAction: "关闭",
      untitledSession: "未命名原生会话",
      messageCountBadge: "{{count}} 条消息",
      alreadyImportedBadge: "已导入 · 跳转",
      alreadyImportedArchivedBadge: "已导入（已归档）· 跳转",
      externalLockWarning:
        "正被外部 CLI 进程 (PID {{pid}}) 占用，直接导入可能产生写入冲突。",
      externalLockWarningUnknownPid:
        "正被外部 CLI 进程占用，直接导入可能产生写入冲突。",
      importAsCopyAction: "克隆副本导入",
      importingCopyAction: "正在克隆…",
      checkboxAria: "选择原生会话 {{label}}",
      reportSummaryImported: "已导入",
      reportSummarySkipped: "已跳过",
      reportSummaryFailed: "失败",
      reportStatusImported: "已导入",
      reportStatusAlreadyImported: "已收敛到既有会话",
      reportStatusSkipped: "已跳过",
      reportStatusFailed: "导入失败",
      reportRestoredTurns: "已还原 {{count}} 轮只读历史",
      reportPermissionClamped: "权限已自动降为询问模式",
      reportHistoryTruncated: "历史已按上限截断（仅保留最近轮次）",
      reportAlreadyImportedHint: "该原生会话此前已被 Pamu 纳管，未重复创建。",
      reportOpenThreadAction: "打开会话",
      reportJumpExistingAction: "跳转到既有会话",
      reportBackToListAction: "返回列表继续导入",
      reportImportFailedFallback: "导入该原生会话时发生错误，请重试。",
      threadOriginBanner:
        "已从外部 {{provider}} 原生会话导入 · 历史记录为只读快照，工作区磁盘文件未被修改；发送下一条消息将直接续聊原会话。",
      threadOriginTruncatedHint: "（仅保留最近 200 轮 / 4 MiB 以内的历史）",
      sidebarImportedBadge: "已导入",
    },
  },
  "en-US": {
    sessionImport: {
      entryAction: "Import native sessions…",
      entryActionShort: "Import native sessions",
      dialogTitle: "Import existing native sessions",
      dialogDescription:
        "Discover external native CLI sessions and adopt them into Pamu. Only bounded read-only history is restored, workspace files are never modified, and permission mode is clamped to Ask.",
      providerRailLabel: "Scannable Provider instances",
      noEligibleInstancesTitle:
        "No enabled Provider instances support session discovery",
      noEligibleInstancesDescription:
        "Enable Claude Code, Codex, OpenCode, Pi, or an ACP instance advertising session/list in Settings → Providers.",
      scopeAriaLabel: "Workspace scan scope",
      scopeCurrentWorkspace: "Current workspace",
      scopeAllDirectories: "All directories",
      timeRangeAriaLabel: "Updated time filter",
      timeRangeAll: "Any time",
      timeRange24h: "Last 24h",
      timeRange7d: "Last 7 days",
      timeRange30d: "Last 30 days",
      searchPlaceholder: "Filter by title, session ID, or directory path…",
      searchAriaLabel: "Filter discovered native sessions",
      refreshAria: "Rescan native sessions",
      quotaBlockedTitle: "Local history storage limit reached (read-only mode)",
      quotaBlockedDescription:
        "New native session imports are blocked while quota is full, though you can still jump to already-imported threads. Export backups or clear old threads first.",
      loadingSessions: "Scanning external native sessions…",
      loadErrorTitle: "Failed to scan native sessions",
      loadErrorFallback:
        "Could not read external native sessions for this Provider instance. Please try again.",
      retryLoadAction: "Rescan",
      emptyListTitle: "No importable native sessions found",
      emptyListDescription:
        "Try switching to All directories, widening the time range, or clearing your search keyword.",
      truncatedBannerTitle: "Scan cap or timeout reached",
      truncatedBannerDescription:
        "Showing the {{count}} sessions discovered so far (up to 500 per scan). Narrow down to Current workspace or filter by time/keyword.",
      selectAllVisible: "Select all importable ({{count}})",
      clearSelection: "Clear selection",
      selectedCountSummary: "{{selected}} selected ({{selectable}} importable)",
      loadMoreAction: "Load more",
      loadingMoreAction: "Loading more…",
      importSelectedAction: "Import selected ({{count}})",
      importingProgress: "Importing {{count}} native session(s) serially…",
      closeAction: "Close",
      untitledSession: "Untitled native session",
      messageCountBadge: "{{count}} messages",
      alreadyImportedBadge: "Imported · Jump",
      alreadyImportedArchivedBadge: "Imported (Archived) · Jump",
      externalLockWarning:
        "Currently held by an external CLI process (PID {{pid}}). Direct import may conflict with active writes.",
      externalLockWarningUnknownPid:
        "Currently held by an external CLI process. Direct import may conflict with active writes.",
      importAsCopyAction: "Import as copy",
      importingCopyAction: "Cloning…",
      checkboxAria: "Select native session {{label}}",
      reportSummaryImported: "Imported",
      reportSummarySkipped: "Skipped",
      reportSummaryFailed: "Failed",
      reportStatusImported: "Imported",
      reportStatusAlreadyImported: "Converged to existing thread",
      reportStatusSkipped: "Skipped",
      reportStatusFailed: "Failed",
      reportRestoredTurns: "Restored {{count}} read-only turns",
      reportPermissionClamped: "Permission clamped to Ask",
      reportHistoryTruncated: "History truncated to recent turns",
      reportAlreadyImportedHint:
        "This native session is already managed by Pamu; no duplicate thread was created.",
      reportOpenThreadAction: "Open thread",
      reportJumpExistingAction: "Jump to existing thread",
      reportBackToListAction: "Back to list",
      reportImportFailedFallback:
        "Could not import this native session. Please try again.",
      threadOriginBanner:
        "Imported from an external {{provider}} native session · History is read-only, workspace files were untouched, and your next message resumes natively.",
      threadOriginTruncatedHint:
        "(capped at the most recent 200 turns / 4 MiB)",
      sidebarImportedBadge: "Imported",
    },
  },
});
