/**
 * Bilingual copy for shell confirmation dialogs (thread delete, batch delete, workspace removal).
 * Split out of `features/shell/i18n.ts` to stay within the 800-line file limit.
 */

export const shellDialogsLocale = {
  "zh-CN": {
    deleteThreadDialog: {
      title: "永久删除此对话？",
      description:
        "将从 Pamu 永久删除此对话，不影响外部对话历史。此操作不可撤销。",
      loading: "正在核查关联资源…",
      localTurnsCount_one: "{{count}} 条回复",
      localTurnsCount_other: "{{count}} 条回复",
      localTurnsZero: "暂无回复",
      activeTurnDescription: "当前有运行中的任务，删除前将先停止该任务。",
      pendingInteractionsDescription_one:
        "同时关闭 {{count}} 项待处理的审批或问答请求。",
      pendingInteractionsDescription_other:
        "同时关闭 {{count}} 项待处理的审批或问答请求。",
      cancel: "取消",
      confirm: "永久删除",
      confirmRecordOnly: "仅删除对话记录",
      previewFallbackNotice: "仍可仅删除对话记录，不会自动删除未知的磁盘目录。",
      deleting: "正在删除…",
      worktreeRemoveLabel: "同时移除关联的工作副本",
      worktreePreservesBranch: "不会删除 Git 本地分支，可随时重新检出。",
      worktreeAutoCloseTerminals_one: "移除时将自动关闭 {{count}} 个绑定终端。",
      worktreeAutoCloseTerminals_other:
        "移除时将自动关闭 {{count}} 个绑定终端。",
      worktreeCleanBadge: "无未提交改动",
      worktreeDirtyBadge: "未提交改动（{{count}}）",
      worktreeLockedBadge: "已锁定",
      worktreeSubmodulesBadge: "含子模块",
      worktreeDirtyCounts:
        "已暂存 {{staged}}、未暂存 {{unstaged}}、未跟踪 {{untracked}}。",
      worktreeDirtyStaged: "暂存 {{count}}",
      worktreeDirtyUnstaged: "未暂存 {{count}}",
      worktreeDirtyUntracked: "未跟踪 {{count}}",
      riskDirty: "未提交改动",
      riskLocked: "已锁定",
      riskSubmodules: "含子模块",
      worktreeDirtyWarning:
        "该工作副本存在未提交改动、锁定或子模块，默认不勾选；如需一并清理请手动勾选。",
      worktreeDirtyWarningDynamic:
        "包含{{reasons}}，默认不勾选；如需一并清理请手动勾选。",
      worktreeForceDiscardWarning:
        "已勾选强制移除：删除对话后将同时丢弃上述未提交改动并永久删除该工作副本目录。",
      worktreeBlockedHeading: "当前被以下占用项阻塞，暂不可联动移除：",
      worktreeMissingNote:
        "该工作副本目录在磁盘上已不存在，可在「管理工作副本」中清理失效记录。",
      worktreeKeptBlocked:
        "对话已删除，但关联工作副本因仍有运行中的任务或创建操作而保留在磁盘上；请在「管理工作副本」中查看或稍后移除。",
      worktreeKeptRequiresForce:
        "对话已删除，但关联工作副本包含未提交改动、锁定状态或子模块，已保留在磁盘上；如需彻底清理请前往「管理工作副本」强制移除。",
      worktreeKeptFailed:
        "对话已删除，但未能移除关联工作副本（{{reason}}）；该目录仍保留在磁盘上，请在「管理工作副本」中重试。",
    },
    batchDeleteDialog: {
      title: "永久删除所选归档对话？",
      description:
        "将从 Pamu 永久删除所选归档对话，不影响外部对话历史。此操作不可撤销。",
      activeTitle: "永久删除所选对话？",
      activeDescription:
        "将从 Pamu 永久删除所选对话，不影响外部对话历史。此操作不可撤销。",
      archivedChatsCount_one: "共 {{count}} 个归档对话",
      archivedChatsCount_other: "共 {{count}} 个归档对话",
      activeChatsCount_one: "共 {{count}} 个对话",
      activeChatsCount_other: "共 {{count}} 个对话",
      activeTurnsWarning_one:
        "其中 {{count}} 个对话正在运行，删除前将自动停止。",
      activeTurnsWarning_other:
        "其中 {{count}} 个对话正在运行，删除前将自动停止。",
      summaryTurnsCount_one: "{{count}} 条回复",
      summaryTurnsCount_other: "{{count}} 条回复",
      confirm: "永久删除（{{count}}）",
      confirmRecordOnly: "仅删除记录（{{count}}）",
      previewFallbackNotice:
        "仍可仅删除所选对话记录，不会自动删除未知的磁盘目录。",
    },
    workspaceRemove: {
      title: "移除工作区「{{name}}」？",
      description: "仅从 Pamu 移除此工作区及以下内容，不会删除本地文件。",
      activeChats: "活跃对话",
      archivedChats: "已归档对话",
      scheduledTasks: "定时任务",
      cancel: "取消",
      confirm: "移除工作区",
    },
  },
  "en-US": {
    deleteThreadDialog: {
      title: "Permanently delete this chat?",
      description:
        "Permanently deletes this chat from Pamu without affecting external chat history. This cannot be undone.",
      loading: "Checking linked resources…",
      localTurnsCount_one: "{{count}} reply",
      localTurnsCount_other: "{{count}} replies",
      localTurnsZero: "No replies",
      activeTurnDescription:
        "An active task is running and will be stopped before deletion.",
      pendingInteractionsDescription_one:
        "{{count}} pending approval or question request will also be closed.",
      pendingInteractionsDescription_other:
        "{{count}} pending approval or question requests will also be closed.",
      cancel: "Cancel",
      confirm: "Delete permanently",
      confirmRecordOnly: "Delete record only",
      previewFallbackNotice:
        "You can still delete the chat record only; unknown folders on disk will not be removed automatically.",
      deleting: "Deleting…",
      worktreeRemoveLabel: "Also remove the dedicated worktree copy",
      worktreePreservesBranch:
        "The local Git branch is preserved and can be checked out again anytime.",
      worktreeAutoCloseTerminals_one:
        "Automatically closes {{count}} bound terminal on removal.",
      worktreeAutoCloseTerminals_other:
        "Automatically closes {{count}} bound terminals on removal.",
      worktreeCleanBadge: "Clean",
      worktreeDirtyBadge: "Uncommitted ({{count}})",
      worktreeLockedBadge: "Locked",
      worktreeSubmodulesBadge: "Submodules",
      worktreeDirtyCounts:
        "{{staged}} staged, {{unstaged}} unstaged, {{untracked}} untracked.",
      worktreeDirtyStaged: "{{count}} staged",
      worktreeDirtyUnstaged: "{{count}} unstaged",
      worktreeDirtyUntracked: "{{count}} untracked",
      riskDirty: "uncommitted changes",
      riskLocked: "a lock",
      riskSubmodules: "submodules",
      worktreeDirtyWarning:
        "This worktree copy has uncommitted changes, a lock, or submodules and is unchecked by default. Check it only if you want to remove it together.",
      worktreeDirtyWarningDynamic:
        "Contains {{reasons}}, so it is unchecked by default. Check it only to remove it too.",
      worktreeForceDiscardWarning:
        "Force removal enabled: deleting this chat will also discard those uncommitted changes and permanently delete the worktree directory.",
      worktreeBlockedHeading:
        "Coupled removal is disabled while the following resources are active:",
      worktreeMissingNote:
        "This worktree folder is already missing on disk. You can prune stale records in Manage worktrees.",
      worktreeKeptBlocked:
        "Chat deleted, but its worktree copy was kept on disk because active resources are still using it. Open Manage worktrees to inspect blockers or remove it later.",
      worktreeKeptRequiresForce:
        "Chat deleted, but its worktree copy was kept on disk because it has uncommitted changes, a lock, or submodules. Open Manage worktrees to force-remove it.",
      worktreeKeptFailed:
        "Chat deleted, but removing its worktree copy failed ({{reason}}). The directory remains on disk; retry in Manage worktrees.",
    },
    batchDeleteDialog: {
      title: "Permanently delete archived chats?",
      description:
        "Permanently deletes the selected archived chats from Pamu without affecting external chat history. This cannot be undone.",
      activeTitle: "Permanently delete selected chats?",
      activeDescription:
        "Permanently deletes the selected chats from Pamu without affecting external chat history. This cannot be undone.",
      archivedChatsCount_one: "{{count}} archived chat",
      archivedChatsCount_other: "{{count}} archived chats",
      activeChatsCount_one: "{{count}} chat",
      activeChatsCount_other: "{{count}} chats",
      activeTurnsWarning_one:
        "{{count}} chat has an active task that will be stopped before deletion.",
      activeTurnsWarning_other:
        "{{count}} chats have active tasks that will be stopped before deletion.",
      summaryTurnsCount_one: "{{count}} reply",
      summaryTurnsCount_other: "{{count}} replies",
      confirm: "Delete permanently ({{count}})",
      confirmRecordOnly: "Delete records only ({{count}})",
      previewFallbackNotice:
        "You can still delete the selected chat records only; unknown folders on disk will not be removed automatically.",
    },
    workspaceRemove: {
      title: 'Remove workspace "{{name}}"?',
      description:
        "Removes this workspace and the items below from Pamu. Local files will not be deleted.",
      activeChats: "Active chats",
      archivedChats: "Archived chats",
      scheduledTasks: "Scheduled tasks",
      cancel: "Cancel",
      confirm: "Remove workspace",
    },
  },
} as const;
