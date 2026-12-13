/**
 * Bilingual copy for the Managed Worktrees management dialog and safe removal confirmation flow.
 * Owned alongside `features/worktrees/manage` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const worktreeManageLocale = defineLocaleBundle({
  "zh-CN": {
    worktreeManage: {
      dialogTitle: "管理 Worktrees",
      dialogDescription: "工作区「{{workspace}}」下的受管 Worktree。",
      dialogDescriptionWithUsage:
        "工作区「{{workspace}}」下的受管 Worktree（本工作区 {{workspaceCount}}/{{workspaceLimit}} · 全局 {{globalCount}}/{{globalLimit}}）。",
      refreshAria: "刷新 Worktree 列表",
      loading: "正在读取受管 Worktree 列表…",
      loadFailed: "无法读取受管 Worktree 列表",
      retry: "重试",
      emptyTitle: "暂无受管 Worktree",
      emptyDescription:
        "在首页新建任务时开启 Worktree 开关，即可在此工作区创建隔离的受管 Worktree。",
      badgeCreating: "创建中",
      badgeCrashLeftover: "创建中断遗留",
      badgeOrphan: "孤儿（无关联会话）",
      badgeMissing: "目录缺失",
      badgeLocked: "已锁定",
      badgeSubmodules: "含子模块",
      badgeDirty: "未提交改动（{{count}}）",
      dirtyBreakdown:
        "已暂存 {{staged}} · 未暂存 {{unstaged}} · 未跟踪 {{untracked}}",
      detachedHead: "游离 HEAD（{{sha}}）",
      noThreads: "无关联会话",
      untitledThread: "未命名会话",
      archivedTag: "已归档",
      openThread: "打开会话",
      openThreadsCount: "打开会话（{{count}}）",
      newThreadInWorktree: "在此新建会话",
      newThreadInWorktreeTooltip: "在此 Worktree 中新建隔离会话",
      copyPath: "复制路径",
      copiedPath: "已复制路径",
      revealInFileManager: "在文件管理器中显示",
      pruneAction: "清理失效记录",
      pruningAction: "正在清理…",
      removeAction: "移除 Worktree",
      pruneFailed: "清理失效记录失败，请稍后重试。",
      removeFailed: "移除受管 Worktree 失败，请检查目录占用后重试。",
      blockedSummary: "存在活动占用，暂不可移除该 Worktree：",
      confirm: {
        title: "移除受管 Worktree「{{name}}」？",
        description: "请核对以下影响说明后再确认移除。",
        impactDirectory:
          "将从磁盘永久删除该 Worktree 目录及其中的未跟踪或被忽略依赖与构建产物（如 node_modules、target）。",
        impactBranchPreservedNamed:
          "保留 Git 本地分支「{{branch}}」，绝不删除本地提交历史。",
        impactBranchPreservedGeneric:
          "保留对应 Git 本地分支，绝不删除本地提交历史。",
        impactBranchDeleteIfMergedNamed:
          "移除后将验证并删除已合并回基准分支的本地分支「{{branch}}」（未合并分支仍保留）。",
        deleteMergedBranchLabel:
          "同时安全删除已合并回基准分支的本地分支「{{branch}}」",
        copiedIncludeFilesNotice:
          "已按 .worktreeinclude 复制 {{count}} 个本地文件到新 Worktree。",
        setupHookReadyNotice: "检测到已信任的仓库 Setup 脚本：{{command}}",
        setupHookUntrustedNotice:
          "检测到未信任的仓库 Setup 脚本（需确认信任后才可运行）：{{command}}",
        setupHookStaleNotice:
          "仓库 Setup 脚本内容已变更（摘要失效，需重新确认信任）：{{command}}",
        setupHookRunAction: "在内置终端运行",
        setupHookTrustAndRunAction: "信任并运行",
        setupHookTrustError: "保存 Setup 脚本信任状态失败，未执行命令。",
        setupHookTerminalTitle: "Worktree Setup",
        impactThreadsReadOnly:
          "原关联会话将保留为只读历史记录，后续可随时从原分支重建 Worktree 恢复。",
        dirtyWarningTitle: "检测到未提交改动或特殊保护状态",
        dirtyWarningCounts:
          "共 {{total}} 处未提交改动（已暂存 {{staged}}、未暂存 {{unstaged}}、未跟踪 {{untracked}}）。",
        lockedNotice: "该 Worktree 当前处于锁定状态（原因：{{reason}}）。",
        lockedNoticeGeneric: "该 Worktree 当前处于锁定状态。",
        submodulesNotice: "该 Worktree 包含已初始化的 Git 子模块。",
        crashLeftoverNotice:
          "该目录为上次异常中断遗留的半成品 Worktree，勾选强制确认后可解锁并安全清理。",
        forceCheckboxDirty: "我已确认丢弃未提交改动并强制移除",
        forceCheckboxProtected: "我已确认强制解锁并移除该受管 Worktree",
        blockersTitle: "当前被以下活动资源占用，无法移除",
        cancel: "取消",
        action: "确认移除",
        forceAction: "强制移除",
        removing: "正在移除…",
      },
      blockers: {
        creating: "正在创建中",
        active_turn: "{{count}} 个运行中的轮次",
        queued_turn: "{{count}} 个排队中的轮次",
        pending_interaction: "{{count}} 条待处理交互请求",
        active_terminal: "{{count}} 个活跃终端会话",
        removing: "该 Worktree 正在移除中",
      },
    },
  },
  "en-US": {
    worktreeManage: {
      dialogTitle: "Manage Worktrees",
      dialogDescription: 'Managed worktrees for workspace "{{workspace}}".',
      dialogDescriptionWithUsage:
        'Managed worktrees for "{{workspace}}" ({{workspaceCount}}/{{workspaceLimit}} in workspace · {{globalCount}}/{{globalLimit}} global).',
      refreshAria: "Refresh managed worktrees",
      loading: "Loading managed worktrees…",
      loadFailed: "Could not load managed worktrees",
      retry: "Retry",
      emptyTitle: "No managed worktrees yet",
      emptyDescription:
        "Enable the Worktree toggle when starting a new task to create an isolated managed worktree for this workspace.",
      badgeCreating: "Creating",
      badgeCrashLeftover: "Interrupted creation",
      badgeOrphan: "Orphan (no threads)",
      badgeMissing: "Missing on disk",
      badgeLocked: "Locked",
      badgeSubmodules: "Submodules",
      badgeDirty: "Uncommitted ({{count}})",
      dirtyBreakdown:
        "{{staged}} staged · {{unstaged}} unstaged · {{untracked}} untracked",
      detachedHead: "Detached HEAD ({{sha}})",
      noThreads: "No linked threads",
      untitledThread: "Untitled thread",
      archivedTag: "Archived",
      openThread: "Open thread",
      openThreadsCount: "Open thread ({{count}})",
      newThreadInWorktree: "New thread here",
      newThreadInWorktreeTooltip: "Start a new thread in this worktree",
      copyPath: "Copy path",
      copiedPath: "Path copied",
      revealInFileManager: "Reveal in file manager",
      pruneAction: "Prune record",
      pruningAction: "Pruning…",
      removeAction: "Remove worktree",
      pruneFailed: "Could not prune stale worktree record. Please retry.",
      removeFailed:
        "Could not remove the managed worktree. Close any applications using the directory and retry.",
      blockedSummary:
        "This worktree is currently in use and cannot be removed:",
      confirm: {
        title: 'Remove managed worktree "{{name}}"?',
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
        setupHookReadyNotice:
          "Trusted worktree setup command ready: {{command}}",
        setupHookUntrustedNotice:
          "Untrusted worktree setup command detected (explicit trust required): {{command}}",
        setupHookStaleNotice:
          "Worktree setup command changed since last trust (digest mismatch, re-trust required): {{command}}",
        setupHookRunAction: "Run in Terminal",
        setupHookTrustAndRunAction: "Trust & Run",
        setupHookTrustError:
          "Failed to persist setup hook trust; command was not executed.",
        setupHookTerminalTitle: "Worktree Setup",
        impactThreadsReadOnly:
          "Linked threads remain readable as read-only history and can be rebuilt from the preserved branch anytime.",
        dirtyWarningTitle: "Uncommitted changes or protection detected",
        dirtyWarningCounts:
          "{{total}} uncommitted change(s): {{staged}} staged, {{unstaged}} unstaged, {{untracked}} untracked.",
        lockedNotice: "This worktree is locked (reason: {{reason}}).",
        lockedNoticeGeneric: "This worktree is locked.",
        submodulesNotice: "This worktree contains initialized Git submodules.",
        crashLeftoverNotice:
          "This directory is a leftover from an interrupted creation. Confirm force removal to unlock and clean it up.",
        forceCheckboxDirty:
          "I confirm discarding uncommitted changes and force-removing this worktree",
        forceCheckboxProtected:
          "I confirm unlocking and force-removing this managed worktree",
        blockersTitle: "Cannot remove while active resources remain",
        cancel: "Cancel",
        action: "Remove",
        forceAction: "Force remove",
        removing: "Removing…",
      },
      blockers: {
        creating: "Worktree creation in progress",
        active_turn: "{{count}} active turn(s)",
        queued_turn: "{{count}} queued turn(s)",
        pending_interaction: "{{count}} pending interaction(s)",
        active_terminal: "{{count}} active terminal session(s)",
        removing: "Removal already in progress",
      },
    },
  },
});
