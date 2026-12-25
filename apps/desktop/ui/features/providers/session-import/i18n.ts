/**
 * Bilingual Layer-B copy for the External Chat Import wizard, entry actions, lock warnings,
 * pagination notices, and three-state batch import summary report.
 * Owned alongside `features/providers/session-import` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const sessionImportLocale = defineLocaleBundle({
  "zh-CN": {
    sessionImport: {
      dialogTitle: "导入外部对话",
      dialogDescription:
        "从本机工具导入已有对话，默认设为「变更前确认」，不修改本地文件。",
      providerRailLabel: "智能体",
      noEligibleInstancesTitle: "暂无可导入外部对话的智能体",
      noEligibleInstancesDescription:
        "请先在智能体市场中启用 Claude Code、Codex、OpenCode 或 Pi。",
      scopeAriaLabel: "扫描工作区范围",
      scopeCurrentWorkspace: "当前工作区",
      scopeAllDirectories: "全部目录",
      timeRangeAriaLabel: "更新时间筛选",
      timeRangeAll: "全部时间",
      timeRange24h: "24 小时内",
      timeRange7d: "7 天内",
      timeRange30d: "30 天内",
      searchPlaceholder: "按标题、对话 ID 或目录路径筛选…",
      searchAriaLabel: "筛选发现的外部对话",
      refreshAria: "重新扫描外部对话",
      loadingSessions: "正在扫描外部对话…",
      loadErrorTitle: "扫描外部对话失败",
      loadErrorFallback: "无法读取该智能体的外部对话，请重试。",
      retryLoadAction: "重新扫描",
      emptyListTitle: "未发现可导入的外部对话",
      emptyListDescription:
        "尝试切换到「全部目录」、放宽时间范围或调整搜索关键词。",
      truncatedBannerTitle: "已达到单次扫描上限或扫描超时",
      truncatedBannerDescription:
        "已返回目前发现的 {{count}} 条外部对话（单次最多返回 500 条）。可切换至「当前工作区」或按时间、关键词缩小范围。",
      selectAllVisible: "全选当前可导入项（{{count}}）",
      clearSelection: "清空选择",
      selectedCountSummary: "已选 {{selected}} 项（可导入 {{selectable}} 项）",
      loadMoreAction: "加载更多",
      loadingMoreAction: "正在加载更多…",
      importSelectedAction: "导入已选对话（{{count}}）",
      importingProgress: "正在导入 {{count}} 个外部对话…",
      closeAction: "关闭",
      untitledSession: "未命名对话",
      messageCountBadge: "{{count}} 条消息",
      alreadyImportedBadge: "已导入 · 跳转",
      alreadyImportedArchivedBadge: "已导入（已归档）· 跳转",
      externalLockWarning:
        "正被外部进程（PID {{pid}}）占用，直接导入可能产生写入冲突。",
      externalLockWarningUnknownPid:
        "正被外部进程占用，直接导入可能产生写入冲突。",
      importAsCopyAction: "克隆副本导入",
      importingCopyAction: "正在克隆…",
      checkboxAria: "选择外部对话 {{label}}",
      reportSummaryImported: "已导入",
      reportSummarySkipped: "已跳过",
      reportSummaryFailed: "失败",
      reportStatusImported: "已导入",
      reportStatusAlreadyImported: "已关联到已有对话",
      reportStatusSkipped: "已跳过",
      reportStatusFailed: "导入失败",
      reportRestoredTurns: "已还原 {{count}} 条只读回复",
      reportPermissionClamped: "权限已自动降为询问模式",
      reportHistoryTruncated: "历史已按上限截断（仅保留最近回复）",
      reportAlreadyImportedHint: "该外部对话此前已导入 Pamu，未重复创建。",
      reportOpenThreadAction: "打开对话",
      reportJumpExistingAction: "跳转到已有对话",
      reportBackToListAction: "返回列表继续导入",
      reportImportFailedFallback: "导入该外部对话时发生错误，请重试。",
      threadOriginBanner:
        "已从外部 {{provider}} 对话导入 · 历史记录为只读快照，工作区文件未被修改；发送下一条消息将继续原对话。",
      threadOriginTruncatedHint: "（仅保留最近 200 条回复 / 4 MB 以内的历史）",
      sidebarImportedBadge: "已导入",
    },
  },
  "en-US": {
    sessionImport: {
      dialogTitle: "Import external chats",
      dialogDescription:
        "Import existing chats from your local tools. Workspace files stay untouched and permission defaults to Ask.",
      providerRailLabel: "Agents",
      noEligibleInstancesTitle: "No enabled agents support chat import",
      noEligibleInstancesDescription:
        "Enable Claude Code, Codex, OpenCode, or Pi in Agent Marketplace first.",
      scopeAriaLabel: "Workspace scan scope",
      scopeCurrentWorkspace: "Current workspace",
      scopeAllDirectories: "All directories",
      timeRangeAriaLabel: "Updated time filter",
      timeRangeAll: "Any time",
      timeRange24h: "Last 24h",
      timeRange7d: "Last 7 days",
      timeRange30d: "Last 30 days",
      searchPlaceholder: "Filter by title, chat ID, or folder path…",
      searchAriaLabel: "Filter discovered external chats",
      refreshAria: "Rescan external chats",
      loadingSessions: "Scanning external chats…",
      loadErrorTitle: "Failed to scan external chats",
      loadErrorFallback:
        "Could not read external chats for this agent. Please try again.",
      retryLoadAction: "Rescan",
      emptyListTitle: "No importable external chats found",
      emptyListDescription:
        "Try switching to All directories, widening the time range, or clearing your search keyword.",
      truncatedBannerTitle: "Scan cap or timeout reached",
      truncatedBannerDescription:
        "Showing the {{count}} external chats discovered so far (up to 500 per scan). Narrow down to Current workspace or filter by time/keyword.",
      selectAllVisible: "Select all importable ({{count}})",
      clearSelection: "Clear selection",
      selectedCountSummary: "{{selected}} selected ({{selectable}} importable)",
      loadMoreAction: "Load more",
      loadingMoreAction: "Loading more…",
      importSelectedAction: "Import selected chats ({{count}})",
      importingProgress: "Importing {{count}} external chat(s)…",
      closeAction: "Close",
      untitledSession: "Untitled chat",
      messageCountBadge: "{{count}} messages",
      alreadyImportedBadge: "Imported · Jump",
      alreadyImportedArchivedBadge: "Imported (Archived) · Jump",
      externalLockWarning:
        "Currently held by an external process (PID {{pid}}). Direct import may conflict with active writes.",
      externalLockWarningUnknownPid:
        "Currently held by an external process. Direct import may conflict with active writes.",
      importAsCopyAction: "Import as copy",
      importingCopyAction: "Cloning…",
      checkboxAria: "Select external chat {{label}}",
      reportSummaryImported: "Imported",
      reportSummarySkipped: "Skipped",
      reportSummaryFailed: "Failed",
      reportStatusImported: "Imported",
      reportStatusAlreadyImported: "Linked to existing chat",
      reportStatusSkipped: "Skipped",
      reportStatusFailed: "Failed",
      reportRestoredTurns: "Restored {{count}} read-only replies",
      reportPermissionClamped: "Permission clamped to Ask",
      reportHistoryTruncated: "History truncated to recent replies",
      reportAlreadyImportedHint:
        "This external chat is already in Pamu; no duplicate chat was created.",
      reportOpenThreadAction: "Open chat",
      reportJumpExistingAction: "Jump to existing chat",
      reportBackToListAction: "Back to list",
      reportImportFailedFallback:
        "Could not import this external chat. Please try again.",
      threadOriginBanner:
        "Imported from an external {{provider}} chat · History is read-only, workspace files were untouched, and your next message continues the original chat.",
      threadOriginTruncatedHint:
        "(capped at the most recent 200 replies / 4 MB)",
      sidebarImportedBadge: "Imported",
    },
  },
});
