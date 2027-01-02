/**
 * Bilingual copy for pull-request creation pre-flight checks, draft creation,
 * review verdicts, grouped CI checks, and linked-thread navigation.
 * Owned alongside `features/pull-requests` and assembled by `i18n/runtime.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const pullRequestsLocale = defineLocaleBundle({
  "zh-CN": {
    pullRequests: {
      dialogTitle: "拉取请求（Pull Request）",
      dialogDescription:
        "复用本机 GitHub CLI（gh）或 GitLab CLI（glab）登录态检查分支就绪度、复用已有拉取/合并请求或创建新请求。",
      preparingMessage: "正在检查本机托管 CLI 登录态、远端分支与已有请求…",
      prepareErrorTitle: "无法完成 PR 预检",
      recheckAction: "重新检测",
      closeAction: "关闭",
      cancelAction: "取消",
      openInBrowserAction: "在浏览器打开",
      openCompareLinkAction: "在浏览器打开对比页",
      viewStatusAndChecksAction: "查看审查与检查",
      pushBranchFirstAction: "先推送分支",
      existingPrTitle: "当前分支已有开放中的拉取请求",
      existingPrDescription:
        "已检测到该分支存在开放 PR，为避免重复创建，可直接查看审查与 CI 状态或在浏览器打开。",
      branchNotPushedTitle: "当前分支尚未推送到远端",
      branchNotPushedDescription:
        "请先将本地分支推送至远端仓库，再继续创建拉取请求。",
      branchAheadTitle: "本地有 {{count}} 个尚未推送的提交",
      branchAheadDescription:
        "建议先推送这些提交再创建 PR，以确保远端包含最新改动。",
      branchBehindTitle: "当前分支落后远端 {{count}} 个提交",
      branchBehindDescription:
        "远端存在本地尚未同步的提交。建议先在终端执行 git pull / git rebase 同步并推送更新，避免创建过时的 PR 或合并冲突。",
      headEqualsBaseTitle: "源分支不能与目标基础分支相同",
      headEqualsBaseDescription:
        "当前源分支与目标分支均为「{{branch}}」。请修改目标基础分支，或切换至独立特性分支后再创建 PR。",
      headBranchLabel: "源分支",
      targetRemoteLabel: "目标仓库远端",
      baseBranchLabel: "目标基础分支",
      baseBranchPlaceholder: "例如 main",
      baseBranchHelper: "默认使用当前分支的基准分支，否则回退仓库默认分支。",
      titleLabel: "PR 标题",
      titlePlaceholder: "简要概括本次变更目标…",
      bodyLabel: "说明正文",
      bodyPlaceholder: "补充变更背景、测试验证或审查要点（可选）…",
      generateDraftAction: "AI 生成草稿",
      regenerateDraftAction: "重新生成",
      generatingDraftStatus: "正在生成 PR 标题与说明…",
      cancelGenerateDraftAction: "取消",
      cancelGenerateDraftAria: "取消生成",
      generateDraftDisabledNoBase:
        "请先填写目标基础分支，再生成 PR 标题与说明。",
      generateDraftFailed: "生成 PR 标题与说明失败，已保留现有草稿。",
      draftLabel: "创建为草稿（Draft PR）",
      draftDescription: "草稿 PR 在你准备就绪前不会自动触发正式合入。",
      createAction: "创建 PR",
      createDraftAction: "创建 Draft PR",
      pushAndCreateAction: "推送并创建 PR",
      pushAndCreateDraftAction: "推送并创建 Draft PR",
      pushingBeforeCreateAction: "正在推送分支…",
      pushBeforeCreateFailed: "推送当前分支失败，已保留你填写的 PR 草稿。",
      pushBeforeCreateErrorTitle: "推送分支失败",
      defaultBranchPushConfirmRequired:
        "当前分支为仓库默认分支，请勾选下方确认后再推送并创建 PR。",
      confirmDefaultBranchPushLabel:
        "我已确认直接推送至默认分支 {{branch}} 并创建 PR",
      creatingAction: "正在创建 PR…",
      createErrorTitle: "创建 PR 失败",
      createRetryAction: "重试创建",
      createSuccessCreatedTitle: "已创建 PR #{{number}}",
      createSuccessExistingTitle: "已关联并复用已有 PR #{{number}}",
      createSuccessCreatedMrTitle: "已创建 MR !{{number}}",
      createSuccessExistingMrTitle: "已关联并复用已有 MR !{{number}}",
      createSuccessDescription:
        "已同步更新当前分支状态并关联至当前对话，可立即查看审查与 CI 检查或在浏览器打开。",
      createSuccessNotice: "已创建拉取请求 #{{number}}",
      openExistingNotice: "已关联已有拉取请求 #{{number}}",
      createSuccessMrNotice: "已创建合并请求 !{{number}}",
      openExistingMrNotice: "已关联已有合并请求 !{{number}}",
      openExternalUrlFailed: "无法在系统浏览器中打开外部链接。",
      stateOpen: "开放中",
      stateDraft: "草稿",
      stateMerged: "已合并",
      stateClosed: "已关闭",
      reviewApproved: "已批准",
      reviewChangesRequested: "需要修改",
      reviewRequired: "待审查",
      reviewNone: "无强制审查",
      reviewerApproved: "已批准",
      reviewerChangesRequested: "请求修改",
      reviewerCommented: "已评论",
      reviewerDismissed: "已撤销",
      reviewerPending: "待审查",
      checksPassing: "检查全部通过",
      checksFailing: "检查存在失败",
      checksPending: "检查运行中",
      checksNone: "暂无检查",
      checkStatusSuccess: "通过",
      checkStatusFailure: "失败",
      checkStatusCancelled: "已取消",
      checkStatusTimedOut: "超时",
      checkStatusActionRequired: "需操作",
      checkStatusPending: "等待中",
      checkStatusInProgress: "运行中",
      checkStatusQueued: "排队中",
      checkStatusNeutral: "中性",
      checkStatusSkipped: "已跳过",
      checksGroupAttention: "需关注（{{count}}）",
      checksGroupRunning: "进行中（{{count}}）",
      checksGroupCompleted: "已完成（{{count}}）",
      checksShowAll: "展开全部（{{count}}）",
      checksShowLess: "收起已完成",
      checksDetailsAction: "详情",
      checksEmpty: "当前 PR 尚未上报 CI 检查项。",
      checksRequiredBadge: "必需",
      sectionReviewTitle: "审查状态",
      sectionReviewersEmpty: "暂无审阅人记录。",
      sectionReviewThreadsTitle: "未解决审查评论（{{count}}）",
      reviewThreadsLoading: "正在加载未解决审查评论…",
      reviewThreadsErrorTitle: "无法加载审查评论",
      reviewThreadsEmpty: "当前 PR 没有未解决的行内审查评论。",
      reviewThreadOutdatedBadge: "已过期",
      reviewThreadsTruncatedNotice: "仅展示前 {{count}} 条未解决评论线程。",
      sectionChecksTitle: "CI 检查",
      checkLogLoading: "正在加载失败日志节选…",
      checkLogErrorTitle: "无法加载检查日志",
      checkLogUnavailableExternal:
        "外部状态检查暂不支持在应用内查看日志，请点击「详情」在浏览器打开或直接发送给智能体排查。",
      checkLogUnavailableExpired:
        "该次运行的 CI 日志已过期或已被清理，请点击「详情」查看或直接发送给智能体排查。",
      checkLogUnavailableGeneric:
        "当前无法获取该检查的失败日志，请点击「详情」在浏览器查看。",
      checkLogTruncatedNotice: "仅展示日志末尾节选（共 {{totalLines}} 行）。",
      checkLogStreamTruncatedNotice: "仅展示超大日志末尾节选。",
      checkLogExpandAria: "展开 {{name}} 失败日志",
      checkLogCollapseAria: "收起 {{name}} 失败日志",
      sendToAgentAction: "发给智能体",
      autoFixAllAction: "一键自动修复",
      autoFixAllSending: "正在发送…",
      sendToAgentDisabledNoThread:
        "请先打开或创建一个对话，再将 PR 反馈发送给智能体。",
      sendToAgentDisabledBusy:
        "当前对话正在执行或等待确认，请待其空闲后再发送。",
      sendToAgentDisabledReadOnly:
        "当前对话为只读状态（已归档、工作区缺失或智能体不可用），无法发送 PR 反馈。",
      sendToAgentSuccess: "已将 PR 反馈发送至当前对话。",
      sendToAgentFailed: "无法将 PR 反馈发送至当前对话。",
      sectionLinkedThreadsTitle: "关联对话",
      linkedThreadsLoading: "正在加载关联对话…",
      linkedThreadsErrorTitle: "无法加载关联对话",
      linkedThreadsRetry: "重试",
      linkedThreadsEmpty: "暂无其他本地对话关联此 PR。",
      linkedThreadCurrentBadge: "当前对话",
      linkedThreadArchivedBadge: "已归档",
      linkedThreadUntitled: "未命名对话",
      threadLinksHeading: "关联拉取请求（{{count}}）",
      threadLinksErrorTitle: "无法加载当前对话的关联拉取请求",
      threadLinksRefreshAria: "刷新当前对话关联的拉取请求",
      threadLinksExpandAria: "展开关联拉取请求列表",
      threadLinksCollapseAria: "收起关联拉取请求列表",
      threadLinkSourceCreated: "本对话创建",
      threadLinkSourceDiscovered: "分支发现",
      threadLinkSourceLinked: "已关联",
      mergeConflictTitle: "存在合并冲突",
      mergeConflictDescription:
        "该 PR 与目标分支存在合并冲突，需要先在本地解决冲突并推送更新。",
      refreshStatusAria: "刷新 PR 状态与检查",
      statusTriggerAria: "拉取请求 #{{number}}，点击查看审查、检查与关联对话",
      statusTriggerMrAria: "合并请求 !{{number}}，点击查看审查、检查与关联对话",
      createTriggerShort: "创建 PR",
      pushTriggerShort: "推送",
      pushTriggerTooltip: "打开推送核对弹窗",
      unavailableGhNotInstalledTitle: "未检测到 GitHub CLI（gh）",
      unavailableGhNotInstalledDescription:
        "Pamu 复用本机 GitHub CLI（gh）执行 PR 创建与审查查询，不自管访问令牌。请安装 gh 并完成后点击重新检测。",
      unavailableGhUnauthenticatedTitle: "GitHub CLI（gh）尚未登录",
      unavailableGhUnauthenticatedDescription:
        "请先在终端运行下方登录命令完成身份认证，随后点击重新检测继续。",
      unavailableGhPermissionDeniedTitle: "GitHub 账号权限不足",
      unavailableGhPermissionDeniedDescription:
        "当前登录的 gh 账号缺少操作该仓库 PR 的权限。请检查登录态或刷新 repo 作用域后重试。",
      unavailableGlabNotInstalledTitle: "未检测到 GitLab CLI（glab）",
      unavailableGlabNotInstalledDescription:
        "Pamu 复用本机 GitLab CLI（glab）执行 MR 创建、讨论与流水线查询，不自管访问令牌。请安装 glab 并登录后点击重新检测。",
      unavailableGlabUnauthenticatedTitle: "GitLab CLI（glab）尚未登录",
      unavailableGlabUnauthenticatedDescription:
        "请先在终端运行下方登录命令完成该 GitLab 实例的身份认证，随后点击重新检测继续。",
      unavailableGlabPermissionDeniedTitle: "GitLab 账号权限不足",
      unavailableGlabPermissionDeniedDescription:
        "当前登录的 glab 账号缺少操作该项目 MR 或流水线的权限。请检查账号权限或令牌作用域后重试。",
      unavailableGlabTimeoutTitle: "GitLab CLI（glab）请求超时",
      unavailableGlabTimeoutDescription:
        "连接 GitLab 实例超时，请检查网络、代理或自建实例地址后重新检测。",
      unavailableGlabFailedTitle: "GitLab CLI（glab）调用失败",
      unavailableGlabFailedDescription:
        "未能完成远端 GitLab MR 查询，请查看下方诊断信息并重试。",
      unavailableUnsupportedHostTitle: "当前远端平台暂不支持内置 PR/MR 集成",
      unavailableUnsupportedHostDescription:
        "当前远端仍完整支持本地提交与推送代码；如需发起拉取/合并请求，可通过下方链接在浏览器中手动创建。",
      unavailableUnsupportedHostNoLinkDescription:
        "当前远端仍完整支持本地提交与推送代码；当前远端地址无法生成浏览器对比链接，请前往对应的代码托管平台手动创建拉取/合并请求。",
      unavailableNoRemoteTitle: "未配置 Git 远端",
      unavailableNoRemoteDescription:
        "当前仓库尚未添加任何远端地址，无法创建或查询 PR。",
      unavailableDetachedHeadTitle: "当前处于分离 HEAD 状态",
      unavailableDetachedHeadDescription:
        "请先切换或新建本地分支，再发起拉取请求。",
      unavailableNotRepositoryTitle: "当前目录不是 Git 仓库",
      unavailableNotRepositoryDescription:
        "仅 Git 仓库支持拉取请求创建与审查状态查询。",
      unavailableGhTimeoutTitle: "GitHub CLI（gh）请求超时",
      unavailableGhTimeoutDescription:
        "连接远端超时，请检查网络或代理设置后重新检测。",
      unavailableGhFailedTitle: "GitHub CLI（gh）调用失败",
      unavailableGhFailedDescription:
        "未能完成远端 PR 查询，请查看下方诊断信息并重试。",
      commandHintLabel: "本机终端排查命令",
    },
  },
  "en-US": {
    pullRequests: {
      dialogTitle: "Pull Request",
      dialogDescription:
        "Uses your local GitHub CLI (gh) or GitLab CLI (glab) authentication to check readiness, reuse an existing request, or create a new pull/merge request.",
      preparingMessage:
        "Checking hosting CLI authentication, remote branch, and existing pull/merge requests…",
      prepareErrorTitle: "Unable to prepare pull request",
      recheckAction: "Re-check",
      closeAction: "Close",
      cancelAction: "Cancel",
      openInBrowserAction: "Open in browser",
      openCompareLinkAction: "Open compare page in browser",
      viewStatusAndChecksAction: "View status & checks",
      pushBranchFirstAction: "Push branch first",
      existingPrTitle: "An open pull request already exists for this branch",
      existingPrDescription:
        "To prevent duplicate PRs, inspect its review & CI status here or open it directly in your browser.",
      branchNotPushedTitle: "Current branch is not pushed yet",
      branchNotPushedDescription:
        "Push your local branch to the remote repository before creating a pull request.",
      branchAheadTitle: "{{count}} local commit(s) are not pushed yet",
      branchAheadDescription:
        "Push your local commits first so the pull request reflects your latest changes.",
      branchBehindTitle: "Branch is {{count}} commit(s) behind remote",
      branchBehindDescription:
        "The remote branch has newer commits not in your local history. Pull or rebase locally and push updates before creating a pull request to avoid stale diffs or conflicts.",
      headEqualsBaseTitle: "Head branch cannot match base branch",
      headEqualsBaseDescription:
        'Both head and base branches are "{{branch}}". Choose a different target base branch or switch to a feature branch.',
      headBranchLabel: "Head branch",
      targetRemoteLabel: "Target remote repository",
      baseBranchLabel: "Base branch",
      baseBranchPlaceholder: "e.g. main",
      baseBranchHelper:
        "Uses this branch's base branch by default, or falls back to the repository default branch.",
      titleLabel: "Title",
      titlePlaceholder: "Summarize the purpose of this pull request…",
      bodyLabel: "Description",
      bodyPlaceholder:
        "Add context, verification notes, or review guidance (optional)…",
      generateDraftAction: "Generate draft",
      regenerateDraftAction: "Regenerate draft",
      generatingDraftStatus: "Generating title & description…",
      cancelGenerateDraftAction: "Cancel",
      cancelGenerateDraftAria: "Cancel generation",
      generateDraftDisabledNoBase:
        "Enter a target base branch before generating a PR title and description.",
      generateDraftFailed:
        "Failed to generate PR draft. Your existing draft was preserved.",
      draftLabel: "Create as Draft PR",
      draftDescription:
        "Draft pull requests stay in work-in-progress state until marked ready for review.",
      createAction: "Create PR",
      createDraftAction: "Create Draft PR",
      pushAndCreateAction: "Push & Create PR",
      pushAndCreateDraftAction: "Push & Create Draft PR",
      pushingBeforeCreateAction: "Pushing branch…",
      pushBeforeCreateFailed:
        "Failed to push the current branch. Your PR draft has been preserved.",
      pushBeforeCreateErrorTitle: "Failed to push branch",
      defaultBranchPushConfirmRequired:
        "This is the repository default branch. Confirm below before pushing and creating a PR.",
      confirmDefaultBranchPushLabel:
        "I confirm pushing directly to default branch {{branch}} and creating a PR",
      creatingAction: "Creating PR…",
      createErrorTitle: "Failed to create pull request",
      createRetryAction: "Retry create",
      createSuccessCreatedTitle: "Created PR #{{number}}",
      createSuccessExistingTitle: "Linked existing PR #{{number}}",
      createSuccessCreatedMrTitle: "Created MR !{{number}}",
      createSuccessExistingMrTitle: "Linked existing MR !{{number}}",
      createSuccessDescription:
        "Branch PR/MR status has been updated and linked to the current chat. View checks here or open it in your browser.",
      createSuccessNotice: "Created pull request #{{number}}",
      openExistingNotice: "Linked existing pull request #{{number}}",
      createSuccessMrNotice: "Created merge request !{{number}}",
      openExistingMrNotice: "Linked existing merge request !{{number}}",
      openExternalUrlFailed:
        "Unable to open the external link in your browser.",
      stateOpen: "Open",
      stateDraft: "Draft",
      stateMerged: "Merged",
      stateClosed: "Closed",
      reviewApproved: "Approved",
      reviewChangesRequested: "Changes requested",
      reviewRequired: "Review required",
      reviewNone: "No review required",
      reviewerApproved: "Approved",
      reviewerChangesRequested: "Changes requested",
      reviewerCommented: "Commented",
      reviewerDismissed: "Dismissed",
      reviewerPending: "Pending",
      checksPassing: "All checks passing",
      checksFailing: "Checks failing",
      checksPending: "Checks in progress",
      checksNone: "No checks",
      checkStatusSuccess: "Passed",
      checkStatusFailure: "Failed",
      checkStatusCancelled: "Cancelled",
      checkStatusTimedOut: "Timed out",
      checkStatusActionRequired: "Action required",
      checkStatusPending: "Pending",
      checkStatusInProgress: "In progress",
      checkStatusQueued: "Queued",
      checkStatusNeutral: "Neutral",
      checkStatusSkipped: "Skipped",
      checksGroupAttention: "Attention ({{count}})",
      checksGroupRunning: "In progress ({{count}})",
      checksGroupCompleted: "Completed ({{count}})",
      checksShowAll: "Show all ({{count}})",
      checksShowLess: "Show less",
      checksDetailsAction: "Details",
      checksEmpty: "No CI checks reported for this pull request.",
      checksRequiredBadge: "Required",
      sectionReviewTitle: "Reviews",
      sectionReviewersEmpty: "No reviewers yet.",
      sectionReviewThreadsTitle: "Unresolved comments ({{count}})",
      reviewThreadsLoading: "Loading unresolved review comments…",
      reviewThreadsErrorTitle: "Unable to load review comments",
      reviewThreadsEmpty: "No unresolved inline review comments on this PR.",
      reviewThreadOutdatedBadge: "Outdated",
      reviewThreadsTruncatedNotice:
        "Showing the first {{count}} unresolved review threads.",
      sectionChecksTitle: "CI Checks",
      checkLogLoading: "Loading failure log excerpt…",
      checkLogErrorTitle: "Unable to load check log",
      checkLogUnavailableExternal:
        "In-app failure logs are unavailable for external checks. Use Details to view externally or send check metadata to the agent.",
      checkLogUnavailableExpired:
        "CI logs for this run have expired or been erased. Use Details or send check metadata to the agent.",
      checkLogUnavailableGeneric:
        "Failure logs could not be loaded for this check. Use Details to inspect externally.",
      checkLogTruncatedNotice:
        "Showing bounded tail excerpt ({{totalLines}} total lines).",
      checkLogStreamTruncatedNotice:
        "Showing bounded tail excerpt from a large log.",
      checkLogExpandAria: "Expand failure log for {{name}}",
      checkLogCollapseAria: "Collapse failure log for {{name}}",
      sendToAgentAction: "Send to agent",
      autoFixAllAction: "Auto-fix all",
      autoFixAllSending: "Sending…",
      sendToAgentDisabledNoThread:
        "Open or select an active chat before sending PR feedback to the agent.",
      sendToAgentDisabledBusy:
        "The active chat is busy or awaiting approval. Wait until it finishes before sending.",
      sendToAgentDisabledReadOnly:
        "The active chat is read-only (archived, missing worktree, or unavailable agent) and cannot receive PR feedback.",
      sendToAgentSuccess: "Sent PR feedback to the active chat.",
      sendToAgentFailed: "Failed to send PR feedback to the active chat.",
      sectionLinkedThreadsTitle: "Linked chats",
      linkedThreadsLoading: "Loading linked chats…",
      linkedThreadsErrorTitle: "Unable to load linked chats",
      linkedThreadsRetry: "Retry",
      linkedThreadsEmpty: "No local chats are linked to this pull request.",
      linkedThreadCurrentBadge: "Current",
      linkedThreadArchivedBadge: "Archived",
      linkedThreadUntitled: "Untitled chat",
      threadLinksHeading: "Linked Pull Requests ({{count}})",
      threadLinksErrorTitle: "Unable to load linked pull requests",
      threadLinksRefreshAria: "Refresh pull requests linked to this chat",
      threadLinksExpandAria: "Expand linked pull requests",
      threadLinksCollapseAria: "Collapse linked pull requests",
      threadLinkSourceCreated: "Created here",
      threadLinkSourceDiscovered: "Discovered",
      threadLinkSourceLinked: "Linked",
      mergeConflictTitle: "Merge conflicts detected",
      mergeConflictDescription:
        "This pull request has conflicts with the base branch. Resolve them locally and push an update.",
      refreshStatusAria: "Refresh PR status and checks",
      statusTriggerAria:
        "Pull request #{{number}}, click to inspect reviews, checks, and linked chats",
      statusTriggerMrAria:
        "Merge request !{{number}}, click to inspect reviews, checks, and linked chats",
      createTriggerShort: "Create PR",
      pushTriggerShort: "Push",
      pushTriggerTooltip: "Open push review dialog",
      unavailableGhNotInstalledTitle: "GitHub CLI (gh) not detected",
      unavailableGhNotInstalledDescription:
        "Pamu reuses your local GitHub CLI (gh) authentication and stores no tokens. Install gh, authenticate, and click Re-check.",
      unavailableGhUnauthenticatedTitle: "GitHub CLI (gh) is not logged in",
      unavailableGhUnauthenticatedDescription:
        "Run the command below in your terminal to sign in with gh, then click Re-check.",
      unavailableGhPermissionDeniedTitle: "Insufficient GitHub permissions",
      unavailableGhPermissionDeniedDescription:
        "Your authenticated gh account lacks permission for this repository. Verify account status or refresh repo scope and retry.",
      unavailableGlabNotInstalledTitle: "GitLab CLI (glab) not detected",
      unavailableGlabNotInstalledDescription:
        "Pamu reuses your local GitLab CLI (glab) authentication and stores no tokens. Install glab, sign in, and click Re-check.",
      unavailableGlabUnauthenticatedTitle: "GitLab CLI (glab) is not logged in",
      unavailableGlabUnauthenticatedDescription:
        "Run the command below in your terminal to sign in to this GitLab host with glab, then click Re-check.",
      unavailableGlabPermissionDeniedTitle: "Insufficient GitLab permissions",
      unavailableGlabPermissionDeniedDescription:
        "Your authenticated glab account lacks permission for this project's merge requests or pipelines. Verify your account status and retry.",
      unavailableGlabTimeoutTitle: "GitLab CLI (glab) timed out",
      unavailableGlabTimeoutDescription:
        "The request to GitLab timed out. Check network, proxy, or self-hosted host reachability and re-check.",
      unavailableGlabFailedTitle: "GitLab CLI (glab) request failed",
      unavailableGlabFailedDescription:
        "Could not complete the GitLab merge request query. Review the details below and retry.",
      unavailableUnsupportedHostTitle:
        "Built-in PR/MR integration is not supported on this host",
      unavailableUnsupportedHostDescription:
        "Local commits and controlled pushes still work normally on this remote. Use the compare link below to open a pull or merge request in your browser.",
      unavailableUnsupportedHostNoLinkDescription:
        "Local commits and controlled pushes still work normally on this remote. A browser compare link cannot be generated for this remote URL; open a pull or merge request manually on your hosting platform.",
      unavailableNoRemoteTitle: "No Git remote configured",
      unavailableNoRemoteDescription:
        "Add a Git remote to this repository before creating or checking pull requests.",
      unavailableDetachedHeadTitle: "Detached HEAD",
      unavailableDetachedHeadDescription:
        "Switch to or create a local branch before creating a pull request.",
      unavailableNotRepositoryTitle: "Not a Git repository",
      unavailableNotRepositoryDescription:
        "Pull request creation and status checks are only available inside Git repositories.",
      unavailableGhTimeoutTitle: "GitHub CLI (gh) timed out",
      unavailableGhTimeoutDescription:
        "The request to GitHub timed out. Check network or proxy connectivity and re-check.",
      unavailableGhFailedTitle: "GitHub CLI (gh) request failed",
      unavailableGhFailedDescription:
        "Could not complete the pull request query. Review the details below and retry.",
      commandHintLabel: "Local terminal command",
    },
  },
});
