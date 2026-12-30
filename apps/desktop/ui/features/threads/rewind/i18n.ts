/**
 * Bilingual localization strings for the unified non-destructive rewind dialog,
 * spread into the `thread` namespace by `features/threads/i18n.ts`.
 */

export const REWIND_ZH_CN_MESSAGES = {
  rewindDialogTitle: "回溯到此处",
  rewindDialogDescription:
    "在不破坏原对话历史的前提下创建子对话，或按需恢复工作区文件变更。",
  rewindModeLabel: "恢复模式",
  rewindModeConversationAndFiles: "对话和文件",
  rewindModeConversationAndFilesDesc:
    "创建回溯后的新子对话，并按下方预览恢复文件变更。",
  rewindModeConversationOnly: "仅对话",
  rewindModeConversationOnlyDesc:
    "创建回溯后的新子对话，保持当前工作区文件不变。",
  rewindModeFilesOnly: "仅文件",
  rewindModeFilesOnlyDesc: "仅恢复检查点文件变更，保留当前对话与历史不变。",
  rewindDestinationLabel: "目标工作目录",
  rewindDestinationCurrentRoot: "当前目录",
  rewindDestinationNewWorktree: "新建 Worktree",
  rewindNonDestructiveHint:
    "原对话及其历史与检查点将保持不变；切换后将自动加载该轮提示词、引用和附件到新子对话输入框。",
  rewindFirstTurnHint:
    "回溯到第 1 轮将创建一个全新空白子对话并关联来源谱系，同时加载原提示词、引用和附件。",
  rewindLoadPromptOnly: "仅加载提示词",
  rewindSubmitConversationAndFiles: "回溯对话并恢复文件",
  rewindSubmitConversationOnly: "创建回溯子对话",
  rewindSubmitFilesOnly: "仅恢复所选文件",
  rewindSubmitting: "正在回溯…",
  rewindConversationUnsupported:
    "当前 Provider 不支持按轮次回溯对话历史；仍可使用“仅文件”或“仅加载提示词”。",
  rewindBlockedActiveTurn:
    "当前对话仍有进行中的轮次，请等待完成或停止后再回溯。",
  rewindBlockedActiveCompaction: "当前对话正在执行上下文压缩，请稍后再试。",
  rewindBlockedPendingInteraction: "请先处理待确认的审批或提问后再执行回溯。",
  rewindBlockedMissingSession: "当前对话尚未绑定原生会话，无法按历史轮次分叉。",
  rewindBlockedMissingProvider:
    "当前对话绑定的 Provider 实例已不存在，无法创建回溯子对话。",
  rewindBlockedIncompleteTurn: "前一轮次尚未进入终态，暂不支持从此处回溯对话。",
  rewindBlockedRestoreInProgress: "当前工作区正在执行检查点恢复，请等待完成。",
  rewindFilesNotGitRepo: "当前工作区不是 Git 仓库，无法恢复文件变更。",
  rewindFilesNoCheckpoint: "从该轮次起没有可恢复的文件检查点变更。",
} as const;

export const REWIND_EN_US_MESSAGES = {
  rewindDialogTitle: "Rewind to here",
  rewindDialogDescription:
    "Create a non-destructive child thread from before this turn, and optionally restore workspace file changes.",
  rewindModeLabel: "Recovery mode",
  rewindModeConversationAndFiles: "Conversation and files",
  rewindModeConversationAndFilesDesc:
    "Branch into a rewound child thread and restore the selected file changes.",
  rewindModeConversationOnly: "Conversation only",
  rewindModeConversationOnlyDesc:
    "Branch into a rewound child thread and leave workspace files untouched.",
  rewindModeFilesOnly: "Files only",
  rewindModeFilesOnlyDesc:
    "Restore selected checkpoint files without changing the conversation.",
  rewindDestinationLabel: "Target directory",
  rewindDestinationCurrentRoot: "Current root",
  rewindDestinationNewWorktree: "New worktree",
  rewindNonDestructiveHint:
    "The original thread, turns, and checkpoints stay untouched. The child composer will be pre-filled with this turn's prompt, references, and attachments.",
  rewindFirstTurnHint:
    "Rewinding to turn 1 creates a clean child thread with lineage to the source thread and pre-fills its composer with this turn's prompt, references, and attachments.",
  rewindLoadPromptOnly: "Load prompt only",
  rewindSubmitConversationAndFiles: "Rewind conversation & files",
  rewindSubmitConversationOnly: "Rewind conversation",
  rewindSubmitFilesOnly: "Restore selected files",
  rewindSubmitting: "Rewinding…",
  rewindConversationUnsupported:
    'This provider does not support turn-level conversation rewind. You can still use "Files only" or "Load prompt only".',
  rewindBlockedActiveTurn:
    "Wait for the active turn to finish or stop before rewinding.",
  rewindBlockedActiveCompaction:
    "Wait for context compaction to finish before rewinding.",
  rewindBlockedPendingInteraction:
    "Resolve the pending approval or question before rewinding.",
  rewindBlockedMissingSession:
    "This thread has no bound native session to fork from.",
  rewindBlockedMissingProvider:
    "The thread's provider instance is no longer configured.",
  rewindBlockedIncompleteTurn:
    "The preceding turn is not settled yet and cannot be forked.",
  rewindBlockedRestoreInProgress:
    "A checkpoint restore is already running in this execution root.",
  rewindFilesNotGitRepo: "File restore is only available in Git repositories.",
  rewindFilesNoCheckpoint:
    "No restorable file checkpoint changes exist from this turn onward.",
} as const;
