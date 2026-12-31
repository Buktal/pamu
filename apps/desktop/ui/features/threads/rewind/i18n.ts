/**
 * Bilingual localization strings for the unified non-destructive rewind dialog,
 * spread into the `thread` namespace by `features/threads/i18n.ts`.
 */

export const REWIND_ZH_CN_MESSAGES = {
  rewindDialogTitle: "回溯到此处",
  rewindDialogDescription:
    "原对话保持不变，可在新对话分支中重新编辑此条消息或恢复文件。",
  rewindModeLabel: "恢复模式",
  rewindModeConversationAndFiles: "对话和文件",
  rewindModeConversationAndFilesDesc: "新建对话分支并按下方预览恢复文件。",
  rewindModeConversationOnly: "仅对话",
  rewindModeConversationOnlyDesc: "新建对话分支，保留当前文件不变。",
  rewindModeFilesOnly: "仅文件",
  rewindModeFilesOnlyDesc: "仅恢复所选文件，不改动当前对话。",
  rewindDestinationLabel: "目标工作目录",
  rewindDestinationCurrentRoot: "当前目录",
  rewindDestinationNewWorktree: "新建工作副本（Worktree）",
  rewindNonDestructiveHint:
    "原对话及其记录保持不变，此条消息、引用和附件会预填到新输入框。",
  rewindFirstTurnHint: "回溯到第 1 条消息会创建空白分支并保留来源关联。",
  rewindLoadPromptOnly: "仅加载提示词",
  rewindSubmitConversationAndFiles: "回溯对话并恢复文件",
  rewindSubmitConversationOnly: "创建回溯分支",
  rewindSubmitFilesOnly: "仅恢复所选文件",
  rewindSubmitting: "正在回溯…",
  rewindConversationUnsupported:
    "当前智能体不支持按历史回复回溯对话；仍可使用“仅文件”或“仅加载提示词”。",
  rewindBlockedActiveTurn: "当前对话仍在回复中，请等待完成或停止后再回溯。",
  rewindBlockedActiveCompaction: "当前对话正在精简上下文，请稍后再试。",
  rewindBlockedPendingInteraction: "请先处理待确认的审批或提问后再执行回溯。",
  rewindBlockedMissingSession:
    "当前对话尚未关联外部对话，无法从历史回复创建分支。",
  rewindBlockedMissingProvider:
    "当前对话绑定的智能体配置已不存在，无法创建回溯分支。",
  rewindBlockedIncompleteTurn: "上一条回复尚未完成，暂不支持从此处回溯对话。",
  rewindBlockedRestoreInProgress: "当前工作区正在恢复检查点文件，请等待完成。",
  rewindBlockedRestoreInProgressGit:
    "当前目录正在恢复检查点文件；可切换至“新建工作副本（Worktree）”继续回溯。",
  rewindFilesNotGitRepo: "当前工作区不是 Git 仓库，无法恢复文件变更。",
  rewindFilesNoCheckpoint: "从这条回复起没有可恢复的文件检查点变更。",
} as const;

export const REWIND_EN_US_MESSAGES = {
  rewindDialogTitle: "Rewind to here",
  rewindDialogDescription:
    "Keep the original chat untouched while branching from this message or restoring files.",
  rewindModeLabel: "Recovery mode",
  rewindModeConversationAndFiles: "Chat and files",
  rewindModeConversationAndFilesDesc:
    "Branch the chat and restore the selected file changes.",
  rewindModeConversationOnly: "Chat only",
  rewindModeConversationOnlyDesc:
    "Branch the chat and leave workspace files untouched.",
  rewindModeFilesOnly: "Files only",
  rewindModeFilesOnlyDesc: "Restore selected files without changing the chat.",
  rewindDestinationLabel: "Target directory",
  rewindDestinationCurrentRoot: "Current folder",
  rewindDestinationNewWorktree: "New worktree copy",
  rewindNonDestructiveHint:
    "The original chat stays untouched; the prompt, references, and attachments are pre-filled in the new composer.",
  rewindFirstTurnHint:
    "Rewinding to the first message starts a fresh branched chat linked to this chat.",
  rewindLoadPromptOnly: "Load prompt only",
  rewindSubmitConversationAndFiles: "Rewind chat & files",
  rewindSubmitConversationOnly: "Rewind chat",
  rewindSubmitFilesOnly: "Restore selected files",
  rewindSubmitting: "Rewinding…",
  rewindConversationUnsupported:
    'This agent does not support rewinding from a past reply. You can still use "Files only" or "Load prompt only".',
  rewindBlockedActiveTurn:
    "Wait for the active reply to finish or stop before rewinding.",
  rewindBlockedActiveCompaction:
    "Wait for context compaction to finish before rewinding.",
  rewindBlockedPendingInteraction:
    "Resolve the pending approval or question before rewinding.",
  rewindBlockedMissingSession:
    "This chat has no linked external chat to branch from.",
  rewindBlockedMissingProvider:
    "The agent configuration for this chat is no longer available.",
  rewindBlockedIncompleteTurn:
    "The previous reply has not finished yet and cannot be branched from.",
  rewindBlockedRestoreInProgress:
    "A file restore is already running in this folder.",
  rewindBlockedRestoreInProgressGit:
    "A file restore is already running in this folder. Switch to New worktree copy to continue rewinding.",
  rewindFilesNotGitRepo: "File restore is only available in Git repositories.",
  rewindFilesNoCheckpoint:
    "No restorable file changes exist from this reply onward.",
} as const;
