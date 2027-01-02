/**
 * Bilingual copy for the Managed Worktrees management dialog and safe removal confirmation flow.
 * Owned alongside `features/worktrees/manage` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const worktreeManageLocale = defineLocaleBundle({
  "zh-CN": {
    worktreeManage: {
      dialogTitle: "管理 Worktrees",
      dialogDescription: "工作区「{{workspace}}」下的工作副本（Worktree）。",
      refreshAria: "刷新工作副本列表",
      loading: "正在读取工作副本列表…",
      loadFailed: "无法读取工作副本列表",
      retry: "重试",
      emptyTitle: "暂无工作副本（Worktree）",
      emptyDescription:
        "在首页新建对话时开启 Worktree 开关，即可在此工作区创建独立的工作副本。",
      badgeCreating: "创建中",
      badgeCrashLeftover: "创建中断遗留",
      badgeOrphan: "未关联对话",
      badgeMissing: "目录缺失",
      badgeLocked: "已锁定",
      badgeSubmodules: "含子模块",
      badgeMerged: "已合并",
      badgeCheckingStatus: "检查状态中…",
      badgeDirty: "未提交改动（{{count}}）",
      dirtyBreakdown:
        "已暂存 {{staged}} · 未暂存 {{unstaged}} · 未跟踪 {{untracked}}",
      detachedHead: "分离 HEAD（{{sha}}）",
      noThreads: "无关联对话",
      untitledThread: "未命名对话",
      archivedTag: "已归档",
      openThread: "打开对话",
      openThreadsCount: "打开对话（{{count}}）",
      newThreadInWorktree: "在此新建对话",
      newThreadInWorktreeTooltip: "在此工作副本中新建对话",
      copyPath: "复制路径",
      copiedPath: "已复制路径",
      revealInFileManager: "在文件管理器中显示",
      pruneAction: "清理失效记录",
      pruningAction: "正在清理…",
      removeAction: "移除工作副本",
      pruneFailed: "清理失效记录失败，请稍后重试。",
      removeFailed: "移除工作副本失败，请检查目录占用后重试。",
      blockedSummary: "存在活动占用，暂不可移除该工作副本：",
      autoRunSetupLabel: "自动运行 Worktree Setup 脚本",
      autoRunSetupDescription:
        "在此工作区新建、分叉或重建工作副本时，自动执行 .pamu/worktree-setup.json。",
      autoRunToggleError: "更新自动运行 Setup 设置失败，请重试。",
      prCheckoutLabel: "从 PR / MR 检出至新工作副本",
      prCheckoutDescription:
        "输入 #123、!45 或完整 GitHub PR / GitLab MR 链接，拉取检出并自动创建关联对话。",
      prCheckoutPlaceholder: "#123、!45 或 PR / MR 链接",
      prCheckoutAction: "检出",
      prCheckoutCancel: "取消",
      prCheckoutCancelling: "正在取消…",
      prCheckoutFailed:
        "检出 PR / MR 失败，请检查编号、网络或 CLI 登录状态后重试。",
      removedWithBranchDeletedNotice:
        "已移除工作副本并删除已合并分支「{{branch}}」。",
      branchRetainedCheckedOut:
        "已保留分支「{{branch}}」：该分支正在其他工作副本中检出。",
      branchRetainedTargetRefUnavailable:
        "已保留分支「{{branch}}」：基准目标引用不可用，无法安全验证合并状态。",
      branchRetainedUnmerged:
        "已保留分支「{{branch}}」：仍包含未合并到基准分支的提交。",
      branchRetainedDeleteFailed:
        "已保留分支「{{branch}}」：Git 删除分支失败。",
      confirm: {
        title: "移除工作副本「{{name}}」？",
        description: "请核对以下影响说明后再确认移除。",
        impactDirectory:
          "将从磁盘永久删除该工作副本目录及其中的未跟踪或被忽略依赖与构建产物（如 node_modules、target）。",
        impactBranchPreservedNamed:
          "保留 Git 本地分支「{{branch}}」，绝不删除本地提交历史。",
        impactBranchPreservedGeneric:
          "保留对应 Git 本地分支，绝不删除本地提交历史。",
        impactBranchDeleteIfMergedNamed:
          "移除后将验证并删除已合并回基准分支的本地分支「{{branch}}」（未合并分支仍保留）。",
        deleteMergedBranchLabel:
          "同时安全删除已合并回基准分支的本地分支「{{branch}}」",
        copiedIncludeFilesNotice:
          "已按 .worktreeinclude 复制 {{count}} 个本地文件到新工作副本。",
        copiedIncludeFilesTruncatedNotice:
          "已按 .worktreeinclude 复制 {{count}} 个文件，另有 {{skipped}} 个文件超出数量或体积上限未复制。",
        setupHookConfirmTitle: "运行 Worktree Setup 脚本？",
        setupHookConfirmDescription:
          "新建工作副本检测到 .pamu/worktree-setup.json，是否要在内置终端运行以下命令？",
        setupHookAutoRunCheckbox: "为「{{workspace}}」自动运行 Setup",
        setupHookSkipAction: "跳过",
        setupHookRunAction: "运行",
        setupHookAutoRunError: "保存自动运行 Setup 偏好失败，未执行命令。",
        setupHookTerminalTitle: "Worktree Setup",
        impactThreadsReadOnly:
          "原关联对话将保留为只读历史记录，后续可随时从原分支重建工作副本恢复。",
        impactCloseTerminals:
          "将自动关闭 {{count}} 个绑定到此工作副本的终端会话。",
        dirtyWarningTitle: "检测到未提交改动或特殊保护状态",
        dirtyWarningCounts:
          "共 {{total}} 处未提交改动（已暂存 {{staged}}、未暂存 {{unstaged}}、未跟踪 {{untracked}}）。",
        lockedNotice: "该工作副本当前处于锁定状态（原因：{{reason}}）。",
        lockedNoticeGeneric: "该工作副本当前处于锁定状态。",
        submodulesNotice: "该工作副本包含已初始化的 Git 子模块。",
        probePendingNotice:
          "仍在检查未提交改动与子模块状态，请等待检查完成或勾选强制确认后移除。",
        crashLeftoverNotice:
          "该目录为上次异常中断遗留的半成品工作副本，勾选强制确认后可解锁并安全清理。",
        forceCheckboxDirty: "我已确认丢弃未提交改动并强制移除",
        forceCheckboxProtected: "我已确认强制解锁并移除该工作副本",
        blockersTitle: "当前被以下活动资源占用，无法移除",
        cancel: "取消",
        action: "确认移除",
        forceAction: "强制移除",
        removing: "正在移除…",
      },
      blockers: {
        creating: "正在创建中",
        active_turn: "{{count}} 个运行中的任务",
        pending_interaction: "{{count}} 条待处理确认请求",
        removing: "该工作副本正在移除中",
      },
      mergeBack: {
        action: "合并回分支",
        targetBranchLabel: "目标分支",
        targetBranchPlaceholder: "选择目标分支",
        loadingTargets: "正在加载分支…",
        strategyLabel: "合并策略",
        strategyFastForward: "快进",
        strategyMergeCommit: "合并提交",
        strategySquash: "压缩提交",
        removeAfterMerge: "合并后移除工作副本并删除已合并分支",
        cancel: "取消",
        submit: "合并到 {{branch}}",
        submitDefault: "合并回主分支",
        merging: "正在合并…",
        mergedNotice: "已将「{{source}}」合并到「{{target}}」。",
        mergedAndCleanedNotice:
          "已将「{{source}}」合并到「{{target}}」，并清理了工作副本。",
        alreadyMergedNotice: "「{{source}}」已合并到「{{target}}」。",
        cleanupSkippedNotice: "该工作副本因受保护而保留未删除。",
        errorTitle: "无法合并回分支",
        errorMainCheckoutDirty:
          "主工作区存在未提交改动，请先提交或暂存后再合并。",
        errorWorktreeDirty:
          "当前工作副本存在未提交改动，请先提交或清理后再合并。",
        errorFastForwardNotPossible:
          "目标分支已有新提交，无法执行快进合并，请改用「合并提交」或「压缩提交」。",
        errorConflicts: "检测到合并冲突（未改动主工作区）：",
        resolveWithAgentAction: "发给智能体解决",
        resolvingWithAgentAction: "正在发送…",
        resolveWithAgentSuccess: "已将合并冲突发送至当前对话。",
        resolveWithAgentFailed: "无法将合并冲突发送至当前对话。",
        errorBlocked: "当前工作副本存在活动占用，暂不可合并。",
        errorInvalidTarget: "所选目标分支不可用或已在其他工作副本中检出。",
        errorFailed: "合并回分支失败，请重试。",
      },
      bulkCleanup: {
        headerAction: "清理已合并与失效（{{count}}）",
        title: "清理已合并与失效工作副本？",
        description:
          "以下安全且无未提交改动的工作副本将被移除或清理，含未提交改动、锁定或子模块的工作副本将自动跳过。",
        eligibleHeading: "将被清理（{{count}}）",
        skippedHeading: "将自动跳过（{{count}}）",
        reasonMerged: "已合并",
        reasonUnlinked: "未关联对话",
        reasonMissing: "目录缺失",
        skipDirty: "含未提交改动",
        skipLocked: "已锁定",
        skipSubmodules: "含子模块",
        skipProbePending: "状态检查中",
        deleteMergedBranchesLabel: "同时安全删除已验证合并回基准分支的本地分支",
        cancel: "取消",
        confirmAction: "清理（{{count}}）",
        cleaning: "正在清理…",
        summaryNotice:
          "已清理 {{cleaned}} 个工作副本（删除 {{branches}} 个已合并分支）。",
        summaryWithSkippedNotice:
          "已清理 {{cleaned}} 个工作副本，跳过 {{skipped}} 个受保护工作副本。",
        nothingCleanedNotice: "没有可安全清理的工作副本。",
        failed: "批量清理工作副本失败，请重试。",
      },
    },
  },
  "en-US": {
    worktreeManage: {
      dialogTitle: "Manage Worktrees",
      dialogDescription: 'Worktree copies for workspace "{{workspace}}".',
      refreshAria: "Refresh worktree copies",
      loading: "Loading worktree copies…",
      loadFailed: "Could not load worktree copies",
      retry: "Retry",
      emptyTitle: "No worktree copies yet",
      emptyDescription:
        "Enable the Worktree toggle when starting a new chat to create an isolated worktree copy for this workspace.",
      badgeCreating: "Creating",
      badgeCrashLeftover: "Interrupted creation",
      badgeOrphan: "Unlinked",
      badgeMissing: "Missing on disk",
      badgeLocked: "Locked",
      badgeSubmodules: "Submodules",
      badgeMerged: "Merged",
      badgeCheckingStatus: "Checking status…",
      badgeDirty: "Uncommitted ({{count}})",
      dirtyBreakdown:
        "{{staged}} staged · {{unstaged}} unstaged · {{untracked}} untracked",
      detachedHead: "Detached HEAD ({{sha}})",
      noThreads: "No linked chats",
      untitledThread: "Untitled chat",
      archivedTag: "Archived",
      openThread: "Open chat",
      openThreadsCount: "Open chat ({{count}})",
      newThreadInWorktree: "New chat here",
      newThreadInWorktreeTooltip: "Start a new chat in this worktree copy",
      copyPath: "Copy path",
      copiedPath: "Path copied",
      revealInFileManager: "Reveal in file manager",
      pruneAction: "Prune record",
      pruningAction: "Pruning…",
      removeAction: "Remove worktree",
      pruneFailed: "Could not prune stale worktree record. Please retry.",
      removeFailed:
        "Could not remove the worktree copy. Close any applications using the directory and retry.",
      blockedSummary:
        "This worktree copy is currently in use and cannot be removed:",
      autoRunSetupLabel: "Auto-run worktree setup script",
      autoRunSetupDescription:
        "Automatically run .pamu/worktree-setup.json when creating, forking, or rebuilding worktrees in this workspace.",
      autoRunToggleError:
        "Failed to update the auto-run setup setting. Please retry.",
      prCheckoutLabel: "Checkout PR / MR into new worktree",
      prCheckoutDescription:
        "Paste #123, !45, or a GitHub PR / GitLab MR URL to fetch, isolate, and open a linked chat.",
      prCheckoutPlaceholder: "#123, !45, or PR / MR URL",
      prCheckoutAction: "Checkout",
      prCheckoutCancel: "Cancel",
      prCheckoutCancelling: "Cancelling…",
      prCheckoutFailed:
        "Failed to check out PR / MR. Check the reference, remote access, or CLI login and retry.",
      removedWithBranchDeletedNotice:
        'Removed worktree and deleted merged branch "{{branch}}".',
      branchRetainedCheckedOut:
        'Kept branch "{{branch}}": it is checked out in another worktree.',
      branchRetainedTargetRefUnavailable:
        'Kept branch "{{branch}}": target base ref is unavailable to verify merge status.',
      branchRetainedUnmerged:
        'Kept branch "{{branch}}": it still has unmerged commits.',
      branchRetainedDeleteFailed:
        'Kept branch "{{branch}}": Git failed to delete the branch.',
      confirm: {
        title: 'Remove worktree copy "{{name}}"?',
        description: "Review the impact below before removing this worktree.",
        impactDirectory:
          "Permanently deletes this worktree directory from disk, including untracked or ignored dependencies and build artifacts (such as node_modules or target).",
        impactBranchPreservedNamed:
          'Preserves the local Git branch "{{branch}}" and never deletes local commits.',
        impactBranchPreservedGeneric:
          "Preserves the local Git branch and never deletes local commits.",
        impactBranchDeleteIfMergedNamed:
          'Verifies merge status and deletes local branch "{{branch}}" if merged into its base branch (unmerged branches are kept).',
        deleteMergedBranchLabel:
          'Also safely delete local branch "{{branch}}" if merged into its base branch',
        copiedIncludeFilesNotice:
          "Copied {{count}} local file(s) from .worktreeinclude into the new worktree.",
        copiedIncludeFilesTruncatedNotice:
          "Copied {{count}} file(s) from .worktreeinclude; skipped {{skipped}} due to file or size limits.",
        setupHookConfirmTitle: "Run worktree setup script?",
        setupHookConfirmDescription:
          "This new worktree copy defines .pamu/worktree-setup.json. Run this command in the integrated terminal?",
        setupHookAutoRunCheckbox: 'Auto-run Setup for "{{workspace}}"',
        setupHookSkipAction: "Skip",
        setupHookRunAction: "Run",
        setupHookAutoRunError:
          "Failed to save the auto-run Setup preference; command was not executed.",
        setupHookTerminalTitle: "Worktree Setup",
        impactThreadsReadOnly:
          "Linked chats remain readable as read-only history and can be rebuilt from the preserved branch anytime.",
        impactCloseTerminals:
          "Automatically closes {{count}} terminal session(s) bound to this worktree copy.",
        dirtyWarningTitle: "Uncommitted changes or protection detected",
        dirtyWarningCounts:
          "{{total}} uncommitted change(s): {{staged}} staged, {{unstaged}} unstaged, {{untracked}} untracked.",
        lockedNotice: "This worktree is locked (reason: {{reason}}).",
        lockedNoticeGeneric: "This worktree is locked.",
        submodulesNotice: "This worktree contains initialized Git submodules.",
        probePendingNotice:
          "Still checking uncommitted changes and submodules. Wait for the check to finish or confirm force removal.",
        crashLeftoverNotice:
          "This directory is a leftover from an interrupted creation. Confirm force removal to unlock and clean it up.",
        forceCheckboxDirty:
          "I confirm discarding uncommitted changes and force-removing this worktree",
        forceCheckboxProtected:
          "I confirm unlocking and force-removing this worktree copy",
        blockersTitle: "Cannot remove while active resources remain",
        cancel: "Cancel",
        action: "Remove",
        forceAction: "Force remove",
        removing: "Removing…",
      },
      blockers: {
        creating: "Worktree creation in progress",
        active_turn: "{{count}} active task(s)",
        pending_interaction: "{{count}} pending prompt(s)",
        removing: "Removal already in progress",
      },
      mergeBack: {
        action: "Merge back",
        targetBranchLabel: "Target branch",
        targetBranchPlaceholder: "Select target branch",
        loadingTargets: "Loading branches…",
        strategyLabel: "Merge strategy",
        strategyFastForward: "Fast-forward",
        strategyMergeCommit: "Merge commit",
        strategySquash: "Squash",
        removeAfterMerge:
          "Remove worktree and delete merged branch after merge",
        cancel: "Cancel",
        submit: "Merge into {{branch}}",
        submitDefault: "Merge back",
        merging: "Merging…",
        mergedNotice: 'Merged "{{source}}" into "{{target}}".',
        mergedAndCleanedNotice:
          'Merged "{{source}}" into "{{target}}" and cleaned up the worktree.',
        alreadyMergedNotice:
          '"{{source}}" is already merged into "{{target}}".',
        cleanupSkippedNotice:
          "The worktree was kept because it is locked or contains submodules.",
        errorTitle: "Cannot merge back",
        errorMainCheckoutDirty:
          "Main workspace checkout has uncommitted changes. Commit or stash them before merging.",
        errorWorktreeDirty:
          "This worktree has uncommitted changes. Commit or clean them before merging.",
        errorFastForwardNotPossible:
          "Target branch has diverged; fast-forward is not possible. Choose Merge commit or Squash.",
        errorConflicts: "Merge conflicts detected (main checkout untouched):",
        resolveWithAgentAction: "Send to agent",
        resolvingWithAgentAction: "Sending…",
        resolveWithAgentSuccess: "Sent merge conflicts to the active chat.",
        resolveWithAgentFailed:
          "Failed to send merge conflicts to the active chat.",
        errorBlocked:
          "This worktree has active tasks and cannot be merged right now.",
        errorInvalidTarget:
          "Selected target branch is unavailable or checked out in another worktree.",
        errorFailed: "Failed to merge worktree back. Please retry.",
      },
      bulkCleanup: {
        headerAction: "Clean up merged & stale ({{count}})",
        title: "Clean up merged & stale worktrees?",
        description:
          "The clean merged, unlinked, and missing worktrees below will be removed or pruned. Dirty, locked, or submodule worktrees are automatically skipped.",
        eligibleHeading: "Will be cleaned up ({{count}})",
        skippedHeading: "Will be skipped ({{count}})",
        reasonMerged: "Merged",
        reasonUnlinked: "Unlinked",
        reasonMissing: "Missing",
        skipDirty: "Uncommitted changes",
        skipLocked: "Locked",
        skipSubmodules: "Submodules",
        skipProbePending: "Checking status",
        deleteMergedBranchesLabel:
          "Also safely delete local branches proven merged into their base branch",
        cancel: "Cancel",
        confirmAction: "Clean up ({{count}})",
        cleaning: "Cleaning up…",
        summaryNotice:
          "Cleaned up {{cleaned}} worktree(s) and deleted {{branches}} merged branch(es).",
        summaryWithSkippedNotice:
          "Cleaned up {{cleaned}} worktree(s); skipped {{skipped}} protected worktree(s).",
        nothingCleanedNotice: "No eligible worktrees were cleaned up.",
        failed: "Bulk cleanup failed. Please retry.",
      },
    },
  },
});
