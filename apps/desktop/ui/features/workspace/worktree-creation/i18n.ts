/**
 * Bilingual copy for Home Worktree create/reuse controls, creation progress & 3-way failure recovery,
 * Sidebar/TitleBar Worktree indicators and popovers, and missing-Worktree read-only/rebuild recovery.
 * Owned alongside `features/worktrees/creation` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const worktreeFlowLocale = defineLocaleBundle({
  "zh-CN": {
    worktreeFlow: {
      toggleLabel: "Worktree",
      toggleTooltip: "在独立的工作副本（Worktree）中运行此对话",
      pickerAria: "选择工作副本模式与起点分支",
      modeNew: "新建工作副本",
      modePr: "PR / MR",
      modeExisting: "复用已有工作副本",
      modeExistingCount: "复用已有（{{count}}）",
      prReferenceLabel: "PR / MR 编号或链接",
      prReferencePlaceholder: "#123、!45 或 GitHub / GitLab 链接",
      prReferenceRequiredError: "请输入 PR / MR 编号或完整链接。",
      prCheckoutNote:
        "受控拉取目标 PR / MR 至全新独立工作副本并自动关联对话，若本地分支名冲突将自动分配无冲突分支名。",
      prCheckoutNowAction: "立即检出并打开对话",
      prTriggerPlaceholder: "检出 PR / MR",
      prBranchRenamedNotice:
        "本地已存在同名分支，已自动检出至无冲突分支「{{branch}}」。",
      creationPrTitle: "正在拉取并检出 PR / MR 工作副本…",
      creationPrRefMeta: "PR / MR：{{ref}}",
      startRefHeading: "从分支或 HEAD 创建",
      currentHeadOption: "当前 HEAD（{{ref}}）",
      detachedHeadRef: "分离 HEAD · {{oid}}",
      localBranchesHeading: "本地分支",
      remoteBranchesHeading: "远端分支",
      branchFilterPlaceholder: "筛选分支…",
      branchFilterClear: "清除筛选",
      branchFilterEmpty: "未找到匹配「{{query}}」的分支。",
      loadingOptions: "正在读取分支与工作副本…",
      loadOptionsFailed: "无法读取分支或工作副本列表。",
      retryLoadOptions: "重试",
      customBranchLabel: "自定义分支名（可选）",
      customBranchPlaceholder: "留空自动生成 pamu/<8位标识>",
      customBranchInvalidChars:
        "分支名包含不支持的字符或格式（如空格、..、//、.lock）",
      customBranchReserved: "不能使用 HEAD 或 @ 作为分支名",
      customBranchTooLong: "分支名不能超过 120 个字符",
      newWorktreeNote:
        "将从所选起点创建新工作副本与独立分支，不切换主目录分支，不包含未提交改动。",
      existingWorktreesHeading: "可用工作副本（Worktree）",
      existingEmptyTitle: "当前工作区暂无可复用的工作副本",
      existingEmptyAction: "改为新建工作副本",
      existingSelectPlaceholder: "选择工作副本",
      existingWorktreeNote:
        "复用同一工作副本的多个对话共享该目录，文件修改将自动排队保护。",
      existingDirtyBadge: "{{count}} 处改动",
      existingRequiredError: "请先选择要复用的工作副本，或切换为新建工作副本。",
      creationCreatingTitle: "正在创建工作副本（Worktree）…",
      creationRunningSetupTitle: "正在运行 Worktree Setup 脚本…",
      creationRunningSetupHint:
        "实时输出已在底部终端抽屉打开；你可以等待完成、跳过等待继续对话，或取消 Setup。",
      setupSkipWaitAction: "跳过等待并继续",
      setupCancelAction: "取消 Setup",
      setupSkippedWaitNotice: "Setup 仍在终端后台运行，已继续启动对话。",
      setupCancelledNotice: "已取消 Setup 脚本，你的首条提示词已保留在草稿中。",
      setupFailedNotice:
        "Setup 脚本退出失败（{{code}}），你的首条提示词已保留在草稿中。",
      setupStartFailedNotice:
        "无法启动 Worktree Setup 脚本，你的首条提示词已保留在草稿中。",
      setupDiagnosticSymlink:
        "已忽略 .pamu/worktree-setup.json（拒绝符号链接配置）。",
      setupDiagnosticTooLarge:
        "已忽略 .pamu/worktree-setup.json（配置文件过大）。",
      setupDiagnosticReadFailed: "读取 .pamu/worktree-setup.json 失败。",
      setupDiagnosticInvalidJson:
        "已忽略 .pamu/worktree-setup.json（JSON 格式无效）。",
      setupDiagnosticEmptyCommand:
        "已忽略 .pamu/worktree-setup.json（setupCommand 字段为空）。",
      setupDiagnosticCommandTooLong:
        "已忽略 .pamu/worktree-setup.json（命令长度超出上限）。",
      setupDiagnosticControlChars:
        "已忽略 .pamu/worktree-setup.json（命令包含非法控制字符）。",
      creationStartingSessionTitle: "工作副本已就绪，正在启动对话…",
      creationReadyInBackgroundNotice:
        "新工作副本对话已在后台创建就绪，可在左侧列表查看。",
      creationReadyInBackgroundBranchNotice:
        "分支 {{branch}} 的新工作副本对话已在后台就绪，可在左侧列表查看。",
      creationFailedTitle: "创建工作副本失败",
      creationCancelledTitle: "已取消创建工作副本",
      creationStartRefMeta: "起点：{{ref}}",
      creationBranchMeta: "分支：{{branch}}",
      creationCancelAction: "取消创建",
      creationCancellingAction: "正在取消…",
      creationShowOutput: "查看 Git 输出",
      creationHideOutput: "收起 Git 输出",
      creationErrorIdLabel: "Pamu 错误编号：{{errorId}}",
      creationRetryAction: "重试",
      creationContinueMainAction: "不使用 Worktree，在主目录继续",
      creationDiscardDraftAction: "放弃并恢复草稿",
      sidebarIndicatorAria: "此对话运行在工作副本（Worktree）中",
      sidebarMissingIndicatorAria: "此对话关联的工作副本目录已丢失",
      popoverWorktreeBadge: "工作副本（Worktree）",
      popoverMainBadge: "工作区主目录",
      popoverMissingBadge: "目录已丢失",
      popoverPathLabel: "当前目录",
      popoverBranchLabel: "当前分支",
      popoverBranchUnknown: "未记录分支",
      popoverCopyPath: "复制路径",
      popoverPathCopied: "已复制路径",
      popoverRevealInManager: "在文件管理器中显示",
      popoverManageWorktrees: "管理工作副本…",
      titlebarWorkspaceAria: "查看当前目录与工作副本详情",
      missingBannerTitle: "关联的工作副本（Worktree）已移除或不可用",
      missingBannerDescriptionWithBranch:
        "原目录 {{path}} 当前不存在，此对话已切换为只读模式（仍可浏览和导出历史）。本地分支 {{branch}} 仍记录在案，可从该分支重建工作副本恢复工作。",
      missingBannerDescriptionNoBranch:
        "原目录 {{path}} 当前不存在，且未记录可重建的本地分支。此对话保持只读，历史记录与导出功能均正常保留。",
      missingComposerNotice:
        "关联的工作副本目录已移除，当前对话为只读模式，完整历史可正常浏览与导出。",
      rebuildAction: "从分支重建工作副本",
      rebuildingAction: "正在重建工作副本…",
      rebuildFailedTitle: "重建工作副本失败",
    },
  },
  "en-US": {
    worktreeFlow: {
      toggleLabel: "Worktree",
      toggleTooltip: "Run this chat in an isolated worktree copy",
      pickerAria: "Select Worktree mode and start ref",
      modeNew: "New Worktree",
      modePr: "PR / MR",
      modeExisting: "Reuse existing",
      modeExistingCount: "Reuse ({{count}})",
      prReferenceLabel: "PR / MR number or URL",
      prReferencePlaceholder: "#123, !45, or GitHub / GitLab URL",
      prReferenceRequiredError: "Enter a PR / MR number or full URL.",
      prCheckoutNote:
        "Fetches the PR / MR into an isolated worktree and links the chat automatically, renaming locally on branch collision.",
      prCheckoutNowAction: "Checkout & open chat",
      prTriggerPlaceholder: "Checkout PR / MR",
      prBranchRenamedNotice:
        'Local branch already existed; checked out onto collision-free branch "{{branch}}".',
      creationPrTitle: "Fetching & checking out PR / MR worktree…",
      creationPrRefMeta: "PR / MR: {{ref}}",
      startRefHeading: "Create from branch or HEAD",
      currentHeadOption: "Current HEAD ({{ref}})",
      detachedHeadRef: "Detached HEAD · {{oid}}",
      localBranchesHeading: "Local branches",
      remoteBranchesHeading: "Remote branches",
      branchFilterPlaceholder: "Filter branches…",
      branchFilterClear: "Clear filter",
      branchFilterEmpty: "No branches match “{{query}}”.",
      loadingOptions: "Loading branches and worktree copies…",
      loadOptionsFailed: "Could not load branches or worktree copies.",
      retryLoadOptions: "Retry",
      customBranchLabel: "Custom branch name (optional)",
      customBranchPlaceholder: "Leave blank for auto pamu/<8-hex>",
      customBranchInvalidChars:
        "Branch name contains disallowed Git characters or format (spaces, .., //, .lock)",
      customBranchReserved:
        "HEAD and @ are reserved and cannot be used as a branch name",
      customBranchTooLong: "Branch name cannot exceed 120 characters",
      newWorktreeNote:
        "Creates a new worktree copy and dedicated branch from the selected start point without switching the main branch or copying uncommitted changes.",
      existingWorktreesHeading: "Available worktree copies",
      existingEmptyTitle: "No reusable worktree copies in this workspace",
      existingEmptyAction: "Switch to New Worktree",
      existingSelectPlaceholder: "Select Worktree",
      existingWorktreeNote:
        "Chats reusing the same worktree copy share that folder; file edits queue automatically.",
      existingDirtyBadge: "{{count}} changed",
      existingRequiredError:
        "Select an existing worktree copy or switch to New Worktree before continuing.",
      creationCreatingTitle: "Creating worktree copy…",
      creationRunningSetupTitle: "Running worktree setup script…",
      creationRunningSetupHint:
        "Live output is open in the terminal drawer below. Wait for completion, skip waiting to continue, or cancel setup.",
      setupSkipWaitAction: "Skip wait & continue",
      setupCancelAction: "Cancel setup",
      setupSkippedWaitNotice:
        "Setup is still running in the terminal. Continuing to start your chat.",
      setupCancelledNotice:
        "Setup was cancelled. Your initial prompt has been saved in the draft.",
      setupFailedNotice:
        "Setup failed ({{code}}). Your initial prompt has been saved in the draft.",
      setupStartFailedNotice:
        "Failed to start worktree setup. Your initial prompt has been saved in the draft.",
      setupDiagnosticSymlink:
        "Ignored .pamu/worktree-setup.json (symlink configs are rejected).",
      setupDiagnosticTooLarge:
        "Ignored .pamu/worktree-setup.json (config file exceeds size limit).",
      setupDiagnosticReadFailed: "Failed to read .pamu/worktree-setup.json.",
      setupDiagnosticInvalidJson:
        "Ignored .pamu/worktree-setup.json (invalid JSON syntax).",
      setupDiagnosticEmptyCommand:
        "Ignored .pamu/worktree-setup.json (setupCommand field is empty).",
      setupDiagnosticCommandTooLong:
        "Ignored .pamu/worktree-setup.json (command exceeds length limit).",
      setupDiagnosticControlChars:
        "Ignored .pamu/worktree-setup.json (command contains invalid control characters).",
      creationStartingSessionTitle: "Worktree ready — starting chat…",
      creationReadyInBackgroundNotice:
        "New worktree chat is ready in the sidebar.",
      creationReadyInBackgroundBranchNotice:
        "New worktree chat for {{branch}} is ready in the sidebar.",
      creationFailedTitle: "Failed to create worktree copy",
      creationCancelledTitle: "Worktree copy creation cancelled",
      creationStartRefMeta: "Start ref: {{ref}}",
      creationBranchMeta: "Branch: {{branch}}",
      creationCancelAction: "Cancel",
      creationCancellingAction: "Cancelling…",
      creationShowOutput: "Show Git output",
      creationHideOutput: "Hide Git output",
      creationErrorIdLabel: "Pamu Error ID: {{errorId}}",
      creationRetryAction: "Retry",
      creationContinueMainAction: "Continue in main workspace",
      creationDiscardDraftAction: "Discard & restore draft",
      sidebarIndicatorAria: "This chat runs in a worktree copy",
      sidebarMissingIndicatorAria:
        "The worktree copy bound to this chat is missing",
      popoverWorktreeBadge: "Worktree copy",
      popoverMainBadge: "Main workspace",
      popoverMissingBadge: "Missing",
      popoverPathLabel: "Current folder",
      popoverBranchLabel: "Current branch",
      popoverBranchUnknown: "No recorded branch",
      popoverCopyPath: "Copy path",
      popoverPathCopied: "Copied",
      popoverRevealInManager: "Reveal in file manager",
      popoverManageWorktrees: "Manage Worktrees…",
      titlebarWorkspaceAria: "Inspect current folder and Worktree details",
      missingBannerTitle: "Bound worktree copy was removed or is unavailable",
      missingBannerDescriptionWithBranch:
        "The original folder {{path}} is no longer on disk, so this chat is now read-only (history and export remain available). Local branch {{branch}} is still recorded and can be used to rebuild a worktree copy.",
      missingBannerDescriptionNoBranch:
        "The original folder {{path}} is no longer on disk and no local branch was recorded for rebuilding. History remains read-only and exportable.",
      missingComposerNotice:
        "The bound worktree copy was removed. This chat is read-only while full history and export remain available.",
      rebuildAction: "Rebuild worktree from branch",
      rebuildingAction: "Rebuilding worktree…",
      rebuildFailedTitle: "Could not rebuild worktree copy",
    },
  },
});
