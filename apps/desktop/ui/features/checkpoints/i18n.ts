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
      notCapturedLabel: "本轮未捕获工作区检查点",
      expandCard: "展开本轮更改文件列表",
      collapseCard: "收起本轮更改文件列表",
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
        "仅展示前 {{shown}} 个文件（本轮共更改 {{total}} 个文件）；恢复操作仍覆盖完整检查点。",
      skippedTimeoutDetail:
        "本轮执行前基线捕获超过 5 秒上限，已自动跳过检查点以保持启动流畅。",
      skippedTimeoutBackoffDetail:
        "同一执行根目录连续基线捕获超时，已短暂跳过本次检查点基线。",
      captureInterruptedDetail:
        "Pamu 重启前本轮检查点捕获未完成，无法执行文件恢复。",
      captureErrorDetail: "捕获本轮工作区检查点时发生错误，无法执行文件恢复。",
      noFilesDetail: "该检查点没有可展示的文件明细。",
      reviewPrunedTooltip: "该检查点已超过保留上限并被清理，无法查看差异。",
      disabledAlreadyRestored: "该轮检查点的更改已全部恢复。",
      disabledPruned: "该检查点已超过单会话 64 个上限并被清理，无法恢复。",
      disabledSkippedTimeout: "该轮基线捕获超时未生成检查点，无法恢复。",
      disabledCaptureError: "该轮检查点捕获失败，无法恢复。",
      disabledCheckpointUnavailable: "该检查点当前不可恢复。",
      disabledThreadArchived: "已归档会话为只读状态，请先恢复会话后再操作。",
      disabledWorkspaceMissing: "工作区目录不可访问，请先重新定位目录。",
      disabledWorktreeUnavailable:
        "该会话关联的受管 Worktree 缺失，请先重建或定位后再恢复。",
      disabledRestoreInProgress: "正在执行检查点恢复，请等待当前恢复完成。",
      disabledInterruptedRestorePending:
        "检测到未收口的中断恢复事务，请先处理顶部中断恢复横幅。",
      disabledPendingInteraction: "当前会话有待审批或待回复的交互，请先处理。",
      disabledTurnQueued: "当前会话有排队等待执行的轮次，暂不可恢复。",
      disabledTurnActive:
        "当前会话有正在执行的轮次，请等待完成或停止后再恢复。",
      disabledWriteLeaseBusy:
        "当前执行根目录正被其他写入轮次占用，请等待完成后再恢复。",
      diffDialogTitle: "本轮变更审查",
      diffDialogDescription:
        "对比本轮执行前（before）与执行后（after）的快照差异。",
      diffDialogAriaLabel: "文件 {{path}} 的本轮检查点差异",
      diffStyleUnified: "统一",
      diffStyleSplit: "分栏",
      diffWrapLines: "自动换行",
      diffHighLineBadge: "纯文本模式",
      diffLoading: "正在加载本轮文件差异…",
      diffErrorTitle: "无法加载检查点差异",
      diffRetry: "重试",
      diffClose: "关闭",
      diffBinaryTitle: "二进制文件变更",
      diffBinaryDescription:
        "检测到二进制文件「{{name}}」变更，不支持文本差异对比。",
      diffTruncatedTitle: "差异内容超出 8 MiB 预览上限，已截断显示",
      diffTruncatedDescription:
        "完整差异大小 {{size}}（上限 {{limit}}），以下展示安全截断后的纯文本内容。",
      diffEmptyTitle: "无文本差异内容",
      diffEmptyDescription:
        "该文件在本轮检查点中未产生可展示的文本差异（可能为空文件或仅模式变更）。",
      restoreDialogTitle: "预览并恢复工作区文件",
      restoreDialogDescription:
        "仅恢复所选路径的工作区文件至检查点前状态，不修改对话历史与 Git 暂存区。",
      restoreDialogAriaLabel: "工作区检查点恢复预览",
      restoreScopeLabel: "恢复范围",
      restoreScopeTurn: "仅本轮改动",
      restoreScopeCumulative: "本轮及后续累计改动",
      restoreScopeCumulativeHint:
        "当前范围涵盖 {{count}} 个检查点轮次，将所选路径恢复到本轮执行前状态。",
      restoreLoadingPreview: "正在检测磁盘状态与外部修改冲突…",
      restorePreviewErrorTitle: "无法加载恢复预览",
      restorePreviewRetry: "重试预览",
      restoreEmptyPreview: "当前范围内没有可恢复的文件更改。",
      restoreGroupSafeTitle: "可安全恢复（{{count}}）",
      restoreGroupSafeHint: "磁盘内容与该轮结束状态一致，默认勾选恢复。",
      restoreGroupConflictsTitle: "存在外部或编辑器修改（{{count}}）",
      restoreGroupConflictsHint:
        "默认不勾选以保留当前版本；展开对比差异后可按需勾选覆盖。",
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
      restoreClassificationUnsaved: "编辑器未保存",
      restoreClassificationUnavailable: "不可恢复",
      restoreReasonModifiedOnDisk: "该轮结束后磁盘文件已被再次修改",
      restoreReasonDeletedOnDisk: "该轮结束后磁盘文件已被删除",
      restoreReasonRecreatedOnDisk: "该轮结束后同路径文件被重新创建",
      restoreReasonUnsavedInEditor:
        "Pamu 编辑器中存在未保存修改（覆盖将丢弃草稿）",
      restoreReasonInvalidPath: "路径越界或包含不允许访问的目录",
      restoreReasonRefMissing: "检查点快照引用缺失或已被清理",
      restoreReasonSubmoduleUnsupported: "不支持自动恢复 Git 子模块",
      restoreReasonUnreadableDiskEntry: "无法读取磁盘目标路径状态",
      restoreReasonTypeIncompatible:
        "磁盘文件类型与检查点不兼容（例如被替换为目录或符号链接）",
      restoreReasonUnavailableFallback: "当前文件状态不支持自动恢复",
      restoreInlineDiffExpand: "展开对比差异",
      restoreInlineDiffCollapse: "收起对比差异",
      restoreDiffModeImpact: "恢复影响（当前 → 检查点前）",
      restoreDiffModeTurn: "本轮改动（检查点前 → 后）",
      restoreOverwriteConfirmLabel:
        "我已核对冲突差异，确认覆盖所选 {{count}} 个存在外部修改或未保存草稿的文件。",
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
      interruptedBannerTitle: "上次工作区文件恢复在完成前中断",
      interruptedBannerDescription:
        "检测到未完成的文件恢复事务，涉及 {{count}} 个文件。建议先回退到恢复前状态，或确认保留当前工作区文件。",
      interruptedBannerDescriptionOne:
        "检测到未完成的文件恢复事务，涉及 1 个文件。建议先回退到恢复前状态，或确认保留当前工作区文件。",
      interruptedBannerMoreFiles: "等共 {{count}} 个文件",
      interruptedBannerPreRestoreUnavailable:
        "恢复前快照引用已不可用，无法自动回退；你可以检查当前工作区并手动清除此提示。",
      interruptedRollbackAction: "回退到恢复前状态",
      interruptedRollingBackAction: "正在回退…",
      interruptedDismissAction: "保持当前工作区并清除提示",
      interruptedDismissConfirmTitle: "确认保留当前工作区并清除提示？",
      interruptedDismissConfirmDescription:
        "清除后将保留当前磁盘文件现状，并清理该次中断事务的恢复前快照，后续无法再一键回退。",
      interruptedDismissConfirmAction: "确认保留并清除",
      interruptedDismissingAction: "正在清除…",
      interruptedActionErrorTitle: "处理中断恢复事务失败",
    },
  },
  "en-US": {
    checkpoints: {
      filesChanged: "{{count}} files changed",
      filesChangedOne: "1 file changed",
      notCapturedLabel: "Workspace checkpoint not captured",
      expandCard: "Expand changed files for this turn",
      collapseCard: "Collapse changed files for this turn",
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
      skippedTimeoutDetail:
        "Baseline capture exceeded the 5-second budget before this turn started, so checkpoint capture was skipped to avoid blocking execution.",
      skippedTimeoutBackoffDetail:
        "Consecutive baseline captures timed out for this execution root, so checkpoint capture was temporarily skipped.",
      captureInterruptedDetail:
        "Checkpoint capture did not complete before Pamu restarted, so file restore is unavailable.",
      captureErrorDetail:
        "An error occurred while capturing this turn's workspace checkpoint, so file restore is unavailable.",
      noFilesDetail:
        "No changed file entries are available for this checkpoint.",
      reviewPrunedTooltip:
        "This checkpoint exceeded the retention limit and was pruned, so its diff is no longer available.",
      disabledAlreadyRestored:
        "All changes in this turn checkpoint have already been restored.",
      disabledPruned:
        "This checkpoint exceeded the 64-checkpoint per-thread retention limit and was pruned.",
      disabledSkippedTimeout:
        "Baseline capture timed out for this turn, so no restorable checkpoint was recorded.",
      disabledCaptureError:
        "Checkpoint capture failed for this turn and cannot be restored.",
      disabledCheckpointUnavailable:
        "This checkpoint is not available for restore.",
      disabledThreadArchived:
        "Archived threads are read-only. Restore the thread first.",
      disabledWorkspaceMissing:
        "The workspace folder is unavailable. Relocate it before restoring.",
      disabledWorktreeUnavailable:
        "The managed worktree for this thread is missing. Rebuild it before restoring.",
      disabledRestoreInProgress:
        "A checkpoint restore is already in progress. Wait for it to finish.",
      disabledInterruptedRestorePending:
        "Resolve the interrupted restore banner at the top of this thread before starting another restore.",
      disabledPendingInteraction:
        "Resolve the pending approval or question in this thread before restoring.",
      disabledTurnQueued:
        "A turn is queued in this thread. Wait for it to finish or cancel it before restoring.",
      disabledTurnActive:
        "A turn is currently running in this thread. Wait for it to finish or stop it before restoring.",
      disabledWriteLeaseBusy:
        "Another active write turn holds the write lease for this execution root.",
      diffDialogTitle: "Turn checkpoint diff",
      diffDialogDescription:
        "Comparing this turn's before and after workspace checkpoint snapshots.",
      diffDialogAriaLabel: "Turn checkpoint diff for {{path}}",
      diffStyleUnified: "Unified",
      diffStyleSplit: "Split",
      diffWrapLines: "Wrap lines",
      diffHighLineBadge: "Plain text",
      diffLoading: "Loading turn checkpoint diff…",
      diffErrorTitle: "Unable to load checkpoint diff",
      diffRetry: "Retry",
      diffClose: "Close",
      diffBinaryTitle: "Binary file change",
      diffBinaryDescription:
        '"{{name}}" is a binary file; textual diff review is unavailable.',
      diffTruncatedTitle:
        "Diff exceeds the 8 MiB preview limit and was truncated",
      diffTruncatedDescription:
        "Full diff size is {{size}} (limit {{limit}}). Showing the truncated plain-text output below.",
      diffEmptyTitle: "No textual diff",
      diffEmptyDescription:
        "No displayable text diff was produced for this file in this turn checkpoint.",
      restoreDialogTitle: "Preview & restore workspace files",
      restoreDialogDescription:
        "Restores only the selected workspace files to their pre-turn checkpoint state without altering conversation history or the Git staging area.",
      restoreDialogAriaLabel: "Workspace checkpoint restore preview",
      restoreScopeLabel: "Restore scope",
      restoreScopeTurn: "This turn only",
      restoreScopeCumulative: "Cumulative through latest",
      restoreScopeCumulativeHint:
        "Covers {{count}} checkpoint turns and restores selected paths back to the state before this turn.",
      restoreLoadingPreview:
        "Checking disk state and external modification conflicts…",
      restorePreviewErrorTitle: "Unable to load restore preview",
      restorePreviewRetry: "Retry preview",
      restoreEmptyPreview:
        "No restorable file changes were found in this scope.",
      restoreGroupSafeTitle: "Safe to restore ({{count}})",
      restoreGroupSafeHint:
        "Disk content matches the turn end snapshot and is selected by default.",
      restoreGroupConflictsTitle:
        "External or editor changes detected ({{count}})",
      restoreGroupConflictsHint:
        "Unchecked by default to preserve your current version. Inspect the diff and check individual files to overwrite.",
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
      restoreClassificationUnsaved: "Unsaved in editor",
      restoreClassificationUnavailable: "Unavailable",
      restoreReasonModifiedOnDisk:
        "Modified on disk after this checkpoint completed",
      restoreReasonDeletedOnDisk:
        "Deleted on disk after this checkpoint completed",
      restoreReasonRecreatedOnDisk:
        "Recreated on disk after this checkpoint completed",
      restoreReasonUnsavedInEditor:
        "Unsaved edits exist in Pamu editor (overwriting discards the draft)",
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
      restoreDiffModeImpact: "Restore impact (disk → before)",
      restoreDiffModeTurn: "Turn changes (before → after)",
      restoreOverwriteConfirmLabel:
        "I reviewed the conflict diffs and confirm overwriting {{count}} externally modified or unsaved file(s).",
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
      interruptedBannerTitle:
        "A previous workspace restore was interrupted before completion",
      interruptedBannerDescription:
        "An incomplete checkpoint restore affecting {{count}} files was detected. Roll back to the pre-restore state or confirm keeping the current workspace.",
      interruptedBannerDescriptionOne:
        "An incomplete checkpoint restore affecting 1 file was detected. Roll back to the pre-restore state or confirm keeping the current workspace.",
      interruptedBannerMoreFiles: "+{{count}} more",
      interruptedBannerPreRestoreUnavailable:
        "The pre-restore snapshot is no longer available for automatic rollback. Inspect your workspace and dismiss this notice when ready.",
      interruptedRollbackAction: "Roll back to pre-restore state",
      interruptedRollingBackAction: "Rolling back…",
      interruptedDismissAction: "Keep current workspace & dismiss",
      interruptedDismissConfirmTitle:
        "Keep current workspace and dismiss notice?",
      interruptedDismissConfirmDescription:
        "Your current disk files will remain untouched and the interrupted transaction's pre-restore snapshot will be cleaned up so one-click rollback will no longer be available.",
      interruptedDismissConfirmAction: "Keep workspace & dismiss",
      interruptedDismissingAction: "Dismissing…",
      interruptedActionErrorTitle: "Could not resolve interrupted restore",
    },
  },
});
