/**
 * Bilingual copy for workspace checkpoint turn cards, status badges, restore availability tooltips,
 * and unified `<CodeView>` turn diff inspection. Owned by `features/checkpoints` and assembled by
 * `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const checkpointsLocale = defineLocaleBundle({
  "zh-CN": {
    checkpoints: {
      filesChanged: "{{count}} 个文件已更改",
      filesChangedOne: "1 个文件已更改",
      notCapturedLabel: "本次未捕获工作区检查点",
      expandCard: "展开本次更改文件列表",
      collapseCard: "收起本次更改文件列表",
      restoreAction: "恢复",
      reviewAction: "审查",
      binaryShort: "二进制",
      statusRestored: "已恢复",
      statusPartiallyRestored: "部分恢复",
      statusPruned: "已清理",
      statusSkippedTimeout: "捕获超时",
      statusError: "捕获失败",
      fileKindAdded: "新增",
      fileKindModified: "已修改",
      fileKindDeleted: "已删除",
      fileKindRenamed: "重命名",
      renamedFrom: "原路径 {{oldPath}}",
      filesTruncatedNotice:
        "仅展示前 {{shown}} 个文件（共更改 {{total}} 个文件）；恢复操作仍覆盖完整检查点。",
      headChangedNotice:
        "期间 Git HEAD 发生变更；以下展示检查点前后工作区快照的真实差异。",
      concurrentSiblingBadge: "并行改动",
      concurrentSiblingNotice:
        "此回合执行期间同一目录存在其他并行任务，差异可能包含同期改动；恢复前请核对文件列表。",
      skippedTimeoutDetail:
        "开始前基线捕获超过 5 秒上限，已自动跳过检查点以保持启动流畅。",
      skippedTimeoutBackoffDetail:
        "当前目录连续基线捕获超时，已短暂跳过本次检查点基线。",
      captureInterruptedDetail:
        "Pamu 重启前检查点捕获未完成，无法执行文件恢复。",
      captureErrorDetail: "捕获工作区检查点时发生错误，无法执行文件恢复。",
      noFilesDetail: "该检查点没有可展示的文件明细。",
      reviewPrunedTooltip: "该检查点已超过保留上限并被清理，无法查看差异。",
      disabledAlreadyRestored: "该检查点的更改已全部恢复。",
      disabledPruned: "该检查点已超过单对话 64 个上限并被清理，无法恢复。",
      disabledSkippedTimeout: "基线捕获超时未生成检查点，无法恢复。",
      disabledCaptureError: "检查点捕获失败，无法恢复。",
      disabledCheckpointUnavailable: "该检查点当前不可恢复。",
      disabledThreadArchived: "已归档对话为只读状态，请先恢复对话后再操作。",
      disabledWorkspaceMissing: "工作区目录不可访问，请先重新定位目录。",
      disabledWorktreeUnavailable:
        "该对话关联的工作副本（Worktree）缺失，请先重建或定位后再恢复。",
      disabledRestoreInProgress: "正在执行检查点恢复，请等待当前恢复完成。",
      disabledPendingInteraction: "当前对话有待审批或待回复的确认，请先处理。",
      disabledTurnActive:
        "当前对话有正在执行的任务，请等待完成或停止后再恢复。",
      restoreOtherActiveTitle: "当前目录另有 {{count}} 个进行中的任务",
      restoreOtherActiveDescription:
        "恢复不会中断其他任务；若对方正在编辑相同文件，磁盘改动可能会相互覆盖。",
      diffDialogTitle: "变更审查",
      diffDialogDescription:
        "对比本次修改前（before）与修改后（after）的快照差异。",
      diffDialogAriaLabel: "文件 {{path}} 的检查点差异",
      diffStyleUnified: "统一",
      diffStyleSplit: "分栏",
      diffWrapLines: "自动换行",
      diffHighLineBadge: "纯文本模式",
      diffLoading: "正在加载文件差异…",
      diffErrorTitle: "无法加载检查点差异",
      diffRetry: "重试",
      diffClose: "关闭",
      diffBinaryTitle: "二进制文件变更",
      diffBinaryDescription:
        "检测到二进制文件「{{name}}」变更，不支持文本差异对比。",
      diffTruncatedTitle: "差异内容超出 8 MB 预览上限，已截断显示",
      diffTruncatedDescription:
        "完整差异大小 {{size}}（上限 {{limit}}），以下展示安全截断后的纯文本内容。",
      diffEmptyTitle: "无文本差异内容",
      diffEmptyDescription:
        "该文件在此次检查点中未产生可展示的文本差异（可能为空文件或仅模式变更）。",
      restoreDialogTitle: "预览并恢复工作区文件",
      restoreDialogDescription:
        "仅恢复所选路径的工作区文件至检查点前状态，不修改对话历史与 Git 暂存区。",
      restoreDialogAriaLabel: "工作区检查点恢复预览",
      restoreScopeLabel: "恢复范围",
      restoreScopeTurn: "仅本次改动",
      restoreScopeCumulative: "本次及后续累计改动",
      restoreScopeCumulativeHint:
        "当前范围涵盖 {{count}} 个检查点，将所选路径恢复到本次修改前的状态。",
      restoreLoadingPreview: "正在检测磁盘状态与外部修改冲突…",
      restorePreviewErrorTitle: "无法加载恢复预览",
      restorePreviewRetry: "重试预览",
      restoreEmptyPreview: "当前范围内没有可恢复的文件更改。",
      restoreGroupSafeTitle: "可安全恢复（{{count}}）",
      restoreGroupSafeHint: "磁盘内容与该检查点结束状态一致，默认勾选恢复。",
      restoreGroupConflictsTitle: "存在外部修改（{{count}}）",
      restoreGroupConflictsHint:
        "默认不勾选以保留当前版本；展开对比差异后可按需勾选覆盖。",
      restoreGroupUnchangedTitle: "已与检查点前一致（{{count}}）",
      restoreGroupUnchangedHint:
        "以下文件在磁盘上已与检查点前状态一致，无需恢复。",
      restoreGroupUnavailableTitle: "不可自动恢复（{{count}}）",
      restoreGroupUnavailableHint: "以下路径当前无法自动恢复，已禁用勾选。",
      restoreSelectAllSafe: "全选安全项",
      restoreClearSafe: "取消安全项",
      restoreActionDeleteCreated: "删除新建文件",
      restoreActionRestoreContent: "还原内容",
      restoreActionRestoreDeleted: "恢复已删文件",
      restoreActionRevertRename: "还原重命名",
      restoreClassificationSafe: "可安全恢复",
      restoreClassificationExternal: "外部已修改",
      restoreClassificationUnavailable: "不可恢复",
      restoreReasonAlreadyAtBaseline: "当前磁盘内容已与检查点前状态一致",
      restoreReasonModifiedOnDisk: "该检查点结束后磁盘文件已被再次修改",
      restoreReasonDeletedOnDisk: "该检查点结束后磁盘文件已被删除",
      restoreReasonRecreatedOnDisk: "该检查点结束后同路径文件被重新创建",
      restoreReasonInvalidPath: "路径越界或包含不允许访问的目录",
      restoreReasonRefMissing: "检查点快照引用缺失或已被清理",
      restoreReasonSubmoduleUnsupported: "不支持自动恢复 Git 子模块",
      restoreReasonUnreadableDiskEntry: "无法读取磁盘目标路径状态",
      restoreReasonTypeIncompatible:
        "磁盘文件类型与检查点不兼容（例如被替换为目录或符号链接）",
      restoreReasonUnavailableFallback: "当前文件状态不支持自动恢复",
      restoreInlineDiffExpand: "展开对比差异",
      restoreInlineDiffCollapse: "收起对比差异",
      restoreDiffModeAriaLabel: "对比范围",
      restoreDiffModeImpact: "恢复影响（当前 → 检查点前）",
      restoreDiffModeTurn: "本次改动（检查点前 → 后）",
      restoreOverwriteConfirmLabel:
        "我已核对冲突差异，确认覆盖所选 {{count}} 个存在外部修改的文件。",
      restoreToctouNoticeTitle: "检测到磁盘文件刚发生外部修改，预览已刷新",
      restoreToctouNoticeDescription:
        "为防止覆盖最新改动，系统已取消提交并重新核对文件状态。请复核后再次确认恢复。",
      restoreErrorTitle: "恢复工作区文件失败",
      restoreErrorIdLabel: "Pamu 错误编号：{{errorId}}",
      restoreSelectionSummary: "已选择 {{selected}} / {{total}} 个文件",
      restoreCancel: "取消",
      restoreConfirmAction: "确认恢复（{{count}}）",
      restoreConfirmActionEmpty: "确认恢复",
      restoreSubmittingAction: "正在恢复…",
    },
  },
  "en-US": {
    checkpoints: {
      filesChanged: "{{count}} files changed",
      filesChangedOne: "1 file changed",
      notCapturedLabel: "Workspace checkpoint not captured",
      expandCard: "Expand changed files for this reply",
      collapseCard: "Collapse changed files for this reply",
      restoreAction: "Restore",
      reviewAction: "Review",
      binaryShort: "BIN",
      statusRestored: "Restored",
      statusPartiallyRestored: "Partially restored",
      statusPruned: "Pruned",
      statusSkippedTimeout: "Timed out",
      statusError: "Capture failed",
      fileKindAdded: "Added",
      fileKindModified: "Modified",
      fileKindDeleted: "Deleted",
      fileKindRenamed: "Renamed",
      renamedFrom: "from {{oldPath}}",
      filesTruncatedNotice:
        "Showing the first {{shown}} of {{total}} changed files; restore still covers the full checkpoint.",
      headChangedNotice:
        "Git HEAD changed during this reply; showing the exact tree diff between before and after snapshots.",
      concurrentSiblingBadge: "Concurrent",
      concurrentSiblingNotice:
        "Another task ran concurrently in this folder during this reply, so the diff may include overlapping changes. Review files before restoring.",
      skippedTimeoutDetail:
        "Baseline capture exceeded the 5-second budget before this reply started, so checkpoint capture was skipped to avoid blocking execution.",
      skippedTimeoutBackoffDetail:
        "Consecutive baseline captures timed out for this folder, so checkpoint capture was temporarily skipped.",
      captureInterruptedDetail:
        "Checkpoint capture did not complete before Pamu restarted, so file restore is unavailable.",
      captureErrorDetail:
        "An error occurred while capturing this workspace checkpoint, so file restore is unavailable.",
      noFilesDetail:
        "No changed file entries are available for this checkpoint.",
      reviewPrunedTooltip:
        "This checkpoint exceeded the retention limit and was pruned, so its diff is no longer available.",
      disabledAlreadyRestored:
        "All changes in this checkpoint have already been restored.",
      disabledPruned:
        "This checkpoint exceeded the 64-checkpoint per-chat retention limit and was pruned.",
      disabledSkippedTimeout:
        "Baseline capture timed out for this reply, so no restorable checkpoint was recorded.",
      disabledCaptureError:
        "Checkpoint capture failed for this reply and cannot be restored.",
      disabledCheckpointUnavailable:
        "This checkpoint is not available for restore.",
      disabledThreadArchived:
        "Archived chats are read-only. Restore the chat first.",
      disabledWorkspaceMissing:
        "The workspace folder is unavailable. Relocate it before restoring.",
      disabledWorktreeUnavailable:
        "The worktree copy for this chat is missing. Rebuild it before restoring.",
      disabledRestoreInProgress:
        "A checkpoint restore is already in progress. Wait for it to finish.",
      disabledPendingInteraction:
        "Resolve the pending approval or question in this chat before restoring.",
      disabledTurnActive:
        "A task is currently running in this chat. Wait for it to finish or stop it before restoring.",
      restoreOtherActiveTitle:
        "{{count}} other task(s) are active in this folder",
      restoreOtherActiveDescription:
        "Restoring will not stop them; if they are editing the same files, changes on disk may overlap.",
      diffDialogTitle: "Checkpoint diff",
      diffDialogDescription:
        "Comparing this reply's before and after workspace checkpoint snapshots.",
      diffDialogAriaLabel: "Checkpoint diff for {{path}}",
      diffStyleUnified: "Unified",
      diffStyleSplit: "Split",
      diffWrapLines: "Wrap lines",
      diffHighLineBadge: "Plain text",
      diffLoading: "Loading checkpoint diff…",
      diffErrorTitle: "Unable to load checkpoint diff",
      diffRetry: "Retry",
      diffClose: "Close",
      diffBinaryTitle: "Binary file change",
      diffBinaryDescription:
        '"{{name}}" is a binary file; textual diff review is unavailable.',
      diffTruncatedTitle:
        "Diff exceeds the 8 MB preview limit and was truncated",
      diffTruncatedDescription:
        "Full diff size is {{size}} (limit {{limit}}). Showing the truncated plain-text output below.",
      diffEmptyTitle: "No textual diff",
      diffEmptyDescription:
        "No displayable text diff was produced for this file in this checkpoint.",
      restoreDialogTitle: "Preview & restore workspace files",
      restoreDialogDescription:
        "Restores only the selected workspace files to their pre-checkpoint state without altering chat history or staged Git changes.",
      restoreDialogAriaLabel: "Workspace checkpoint restore preview",
      restoreScopeLabel: "Restore scope",
      restoreScopeTurn: "This reply only",
      restoreScopeCumulative: "Cumulative through latest",
      restoreScopeCumulativeHint:
        "Covers {{count}} checkpoint(s) and restores selected paths back to the state before this reply.",
      restoreLoadingPreview:
        "Checking disk state and external modification conflicts…",
      restorePreviewErrorTitle: "Unable to load restore preview",
      restorePreviewRetry: "Retry preview",
      restoreEmptyPreview:
        "No restorable file changes were found in this scope.",
      restoreGroupSafeTitle: "Safe to restore ({{count}})",
      restoreGroupSafeHint:
        "Disk content matches the checkpoint snapshot and is selected by default.",
      restoreGroupConflictsTitle: "External changes detected ({{count}})",
      restoreGroupConflictsHint:
        "Unchecked by default to preserve your current version. Inspect the diff and check individual files to overwrite.",
      restoreGroupUnchangedTitle: "Already at baseline ({{count}})",
      restoreGroupUnchangedHint:
        "These files already match their pre-checkpoint state on disk and need no restore.",
      restoreGroupUnavailableTitle: "Cannot restore automatically ({{count}})",
      restoreGroupUnavailableHint:
        "These paths cannot be restored automatically and remain disabled.",
      restoreSelectAllSafe: "Select all safe",
      restoreClearSafe: "Clear safe",
      restoreActionDeleteCreated: "Delete created file",
      restoreActionRestoreContent: "Restore content",
      restoreActionRestoreDeleted: "Restore deleted file",
      restoreActionRevertRename: "Revert rename",
      restoreClassificationSafe: "Safe",
      restoreClassificationExternal: "Modified externally",
      restoreClassificationUnavailable: "Unavailable",
      restoreReasonAlreadyAtBaseline:
        "Disk content already matches the pre-checkpoint state",
      restoreReasonModifiedOnDisk:
        "Modified on disk after this checkpoint completed",
      restoreReasonDeletedOnDisk:
        "Deleted on disk after this checkpoint completed",
      restoreReasonRecreatedOnDisk:
        "Recreated on disk after this checkpoint completed",
      restoreReasonInvalidPath:
        "Path escapes the workspace or targets a restricted directory",
      restoreReasonRefMissing:
        "Checkpoint snapshot reference is missing or was pruned",
      restoreReasonSubmoduleUnsupported:
        "Git submodules cannot be restored automatically",
      restoreReasonUnreadableDiskEntry:
        "Unable to inspect the target path on disk",
      restoreReasonTypeIncompatible:
        "Disk entry type is incompatible with the checkpoint (such as a directory or symlink)",
      restoreReasonUnavailableFallback:
        "This file cannot be restored automatically",
      restoreInlineDiffExpand: "Inspect diff",
      restoreInlineDiffCollapse: "Hide diff",
      restoreDiffModeAriaLabel: "Comparison scope",
      restoreDiffModeImpact: "Restore impact (disk → before)",
      restoreDiffModeTurn: "Reply changes (before → after)",
      restoreOverwriteConfirmLabel:
        "I reviewed the conflict diffs and confirm overwriting {{count}} externally modified file(s).",
      restoreToctouNoticeTitle:
        "External file changes detected; preview refreshed",
      restoreToctouNoticeDescription:
        "To protect your latest edits, restore was paused and disk state was re-verified. Review the updated list before confirming again.",
      restoreErrorTitle: "Failed to restore workspace files",
      restoreErrorIdLabel: "Pamu Error ID: {{errorId}}",
      restoreSelectionSummary: "{{selected}} of {{total}} file(s) selected",
      restoreCancel: "Cancel",
      restoreConfirmAction: "Restore ({{count}})",
      restoreConfirmActionEmpty: "Restore",
      restoreSubmittingAction: "Restoring…",
    },
  },
});
