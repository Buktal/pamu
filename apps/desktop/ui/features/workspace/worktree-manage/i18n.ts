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
        backToList: "返回列表",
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
        backToList: "Back to worktrees",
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
    },
  },
});
