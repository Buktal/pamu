/**
 * Bilingual copy for local Git status, diff viewer, branch switching, and commit workflows.
 * Owned alongside `features/git` and assembled by `i18n/index.ts`.
 */
import { defineLocaleBundle } from "@/i18n/bundle";

export const gitLocale = defineLocaleBundle({
  "zh-CN": {
    git: {
      sourceScopeAriaLabel: "变更范围",
      sourceUnstaged: "未暂存",
      sourceStaged: "已暂存",
      sourceHistory: "历史",
      sectionConflicted: "冲突",
      sectionModified: "已修改",
      sectionUntracked: "未跟踪",
      stageAll: "全部暂存",
      unstageAll: "全部取消暂存",
      stageFile: "暂存",
      unstageFile: "取消暂存",
      discardFile: "放弃更改",
      discardFileTooltip: "放弃此文件的未暂存更改（未跟踪文件将被删除）",
      discardConfirmTitle: "放弃此文件的更改？",
      discardTrackedConfirmDescription:
        "将恢复到上次暂存或提交时的状态，此操作不可撤销。",
      discardUntrackedConfirmTitle: "删除未跟踪文件？",
      discardUntrackedConfirmDescription:
        "将从磁盘永久删除此文件，此操作不可撤销。",
      discardConfirmAction: "放弃更改",
      discardUntrackedConfirmAction: "删除文件",
      discardConfirmCancel: "取消",
      moreActionsLabel: "更多本地 Git 操作",
      fetchRemoteAction: "拉取远端信息",
      pullRemoteAction: "快进拉取更新",
      stashPushAction: "储藏全部本地变更",
      stashPopAction: "恢复最近一条储藏",
      fetchedRemoteNotice: "已完成远端 Fetch",
      pulledRemoteNotice: "已完成快进 Pull",
      pulledRemoteMergeNotice: "已完成远端合并拉取（Merge）",
      pulledRemoteRebaseNotice: "已完成远端变基拉取（Rebase）",
      fetchingRemoteBanner: "正在获取远端更新…",
      pullingRemoteBanner: "正在拉取远端更新…",
      cancelRemoteSyncAction: "取消",
      cancellingRemoteSyncAction: "正在取消…",
      remoteSyncCancelledNotice: "已取消远端同步。",
      remoteSyncDivergedError:
        "本地与远端分支已分叉，无法快进拉取。请选择合并（Merge）或变基（Rebase）继续。",
      pullStrategyMergeAction: "合并（Merge）",
      pullStrategyRebaseAction: "变基（Rebase）",
      remoteSyncConflictError: "拉取产生合并冲突，请先解决冲突后再继续。",
      remoteSyncTimeoutError: "{{action}} 远端超时，请检查网络或代理后重试。",
      remoteSyncFailedError: "{{action}} 远端失败，请检查远端状态后重试。",
      stashedChangesNotice: "已将当前变更储藏到 Git Stash",
      poppedStashNotice: "已从 Git Stash 恢复最近变更",
      discardedFileNotice: "已放弃 {{path}} 的本地更改",
      refresh: "刷新变更状态",
      revealInFileTree: "在文件树中定位",
      binaryShort: "二进制",
      statusModified: "已修改",
      statusAdded: "新增",
      statusDeleted: "已删除",
      statusRenamed: "重命名",
      statusUntracked: "未跟踪",
      statusConflicted: "冲突",
      loadingStatus: "正在读取 Git 变更状态…",
      statusErrorTitle: "无法读取 Git 状态",
      notRepositoryTitle: "当前目录不是 Git 仓库",
      notRepositoryDescription:
        "「{{name}}」为普通本地目录，可在「文件」标签页中浏览项目文件。",
      gitUnavailableTitle: "未检测到本机 git CLI",
      gitUnavailableDescription:
        "当前环境不可执行本机 git 命令，请先安装 Git 并确保其位于系统 PATH 后重试。",
      workspaceUnavailableTitle: "工作区目录不可访问",
      workspaceUnavailableDescription:
        "该工作区目录可能已被移动或删除，请先重新定位目录。",
      cleanTreeTitle: "工作区很干净",
      cleanTreeDescription: "当前没有未暂存或已暂存的本地变更。",
      cleanTreeDescriptionBranch:
        "分支 {{branch}} 当前没有未暂存或已暂存的本地变更。",
      noUnstagedTitle: "暂无未暂存变更",
      noUnstagedDescription: "当前有 {{count}} 项改动位于已暂存列表。",
      noStagedTitle: "暂无已暂存变更",
      noStagedDescription: "当前有 {{count}} 项未暂存改动等待暂存。",
      switchToUnstaged: "查看未暂存",
      switchToStaged: "查看已暂存",
      diffSelectFileTitle: "选择变更文件查看 Diff",
      diffSelectFileDescription:
        "从变更列表中选择任一文件，即可在此对比修改细节并按文件暂存。",
      diffViewerAriaLabel: "文件 {{path}} 的 Git 差异对比",
      changesResizeHorizontalLabel: "调整变更列表与差异视图宽度",
      changesResizeVerticalLabel: "调整变更列表与差异视图高度",
      diffStyleAriaLabel: "差异布局",
      diffStyleUnified: "统一",
      diffStyleSplit: "分栏",
      closeDiff: "关闭差异视图",
      loadingDiff: "正在加载文件差异…",
      diffErrorTitle: "无法加载文件差异",
      binaryDiffDescription:
        "检测到二进制文件变更，不支持文本差异对比，可通过外部应用或文件管理器查看。",
      truncatedDiffTitle: "文件差异超出 {{limit}} 预览上限，已截取开头部分",
      truncatedDiffDescription:
        "完整差异大小 {{size}}（上限 {{limit}}），以下仅展示前 {{prefix}} 纯文本内容。",
      emptyDiffTitle: "无文本差异内容",
      emptyDiffDescription:
        "该文件未产生可展示的文本差异（可能仅变更了文件模式或为空文件）。",
      branchSwitcherHeading: "切换本地分支",
      branchSwitcherBack: "返回变更摘要",
      branchSwitcherAria: "当前 Git 分支：{{branch}}，点击切换或新建分支",
      branchSearchPlaceholder: "搜索本地分支…",
      branchClearSearch: "清除分支搜索",
      detachedHeadLabel: "分离 HEAD · {{shortOid}}",
      detachedHeadHint:
        "当前处于分离 HEAD（{{shortOid}}），切换分支或新建分支即可绑定。",
      branchFallbackLabel: "Git 分支",
      loadingBranches: "正在读取本地分支…",
      branchSearchEmpty: "未找到匹配「{{query}}」的本地分支",
      branchListEmpty: "当前仓库暂无本地分支",
      branchDirtyCount: "{{count}} 项未提交变更",
      createBranchAction: "新建分支…",
      createBranchDialogTitle: "新建本地分支",
      createBranchDialogDescription:
        "基于当前 HEAD 创建新的本地分支并立即切换过去。",
      createBranchNameLabel: "分支名称",
      createBranchNamePlaceholder: "例如 feat/workspace-git",
      createBranchNameHelper:
        "仅允许合法 Git 分支名，不包含空格或连续双点（..）。",
      createBranchConfirm: "创建并切换",
      createBranchSuccess: "已创建并切换到分支 {{branch}}",
      switchBranchSuccess: "已切换到分支 {{branch}}",
      switchAssistBlockedTitle: "切换分支被本地更改阻塞",
      switchAssistBlockedTrackedDescription:
        "切换到 {{branch}} 会覆盖以下已跟踪文件的本地修改。",
      switchAssistBlockedUntrackedDescription:
        "切换到 {{branch}} 会覆盖以下未跟踪的本地文件。",
      switchAssistBlockedHelper:
        "可以先将当前本地更改提交到当前分支，再自动重试切换。",
      switchAssistAffectedFilesLabel: "受影响的本地文件",
      switchAssistProceedCommit: "提交当前更改并切换",
      switchAssistCommitTitle: "提交当前更改并切换分支",
      switchAssistCommitDescription:
        "提交全部当前本地更改后，将自动重试切换到 {{branch}}。",
      switchAssistRouteLabel: "目标切换路径",
      switchAssistCommitHelper:
        "输入提交说明（按 {{shortcut}} 快速提交并切换）；若提交或切换失败，已输入内容会保留。",
      switchAssistBack: "返回文件列表",
      switchAssistCommitAndSwitch: "提交并切换",
      switchAssistRetryTitle: "提交已完成，重试切换分支",
      switchAssistCommitSucceededNotice:
        "当前本地更改已提交。请处理以下问题后直接重试切换到 {{branch}}。",
      switchAssistRetryAction: "重试切换分支",
      commitDialogTitle: "本地提交",
      commitDialogDescription:
        "为本次本地更改填写提交说明；仅创建本地提交，不自动推送到远程。",
      commitScopeSummaryLabel: "本次提交范围",
      commitScopeAllLabel: "已暂存 + 未暂存更改",
      commitScopeStagedOnlyLabel: "仅提交已暂存更改",
      commitScopeCountsBreakdown:
        "已暂存 {{staged}} 项 · 未暂存 {{unstaged}} 项",
      commitMessageLabel: "提交说明",
      commitMessagePlaceholder: "输入提交说明，支持多行正文…",
      commitIncludeUnstaged: "包含未暂存更改",
      commitUnstagedBadge: "{{count}} 项未暂存",
      commitNoChangesInScope:
        "当前提交范围内没有可提交文件。请先暂存文件或勾选「包含未暂存更改」。",
      commitShortcutHint: "{{shortcut}} 提交",
      commitConfirmAction: "提交",
      commitAndPushAction: "提交并推送",
      commitAndPushDisabledNoRemote:
        "当前仓库未配置 Git 远端，暂不可提交并推送",
      commitAndPushDisabledDetached:
        "当前处于分离 HEAD，请先切换或新建分支后再推送",
      commitAndPushDisabledDefaultBranch:
        "请先勾选上方默认分支确认后再执行提交并推送",
      commitConfirmDefaultBranchLabel:
        "我已确认提交后直接推送至默认分支 {{branch}}",
      commitCompletingOperationNotice:
        "正在完成进行中的 {{operation}} 操作，如无额外文件改动也可直接提交完成。",
      commitAndPushSuccess:
        "已提交 {{shortOid}} 并推送至 {{remote}}/{{branch}}",
      commitAndPushPartialTitle: "本地提交 {{shortOid}} 已创建，但推送失败",
      commitAndPushPartialDescription:
        "你的本地提交已安全保存，无需重复提交。排查下方原因后可直接重试推送或打开推送核对弹窗。",
      commitAndPushRetryAction: "重试推送",
      commitAndPushOpenReviewAction: "打开推送核对",
      commitActionShort: "提交",
      commitSuccess: "已创建本地提交 {{shortOid}}",
      commitIdentityMissing:
        "未检测到完整的 Git 提交身份（user.name / user.email），请先在终端配置 git config 后再提交。",
      commitMessageRequired: "请输入提交说明后再提交。",
      fileCountLabel: "{{count}} 个文件",
      composerPillChangedFiles: "{{count}} 个文件变更",
      composerPillCommitsToPush: "{{count}} 个待推送提交",
      composerPillAheadBadge: "↑{{count}}",
      composerPillPrBadge: "PR #{{number}}",
      composerPillDirtyAria:
        "{{count}} 个文件变更，新增 {{additions}} 行，删除 {{deletions}} 行",
      composerPillAheadAria: "当前分支 {{branch}}，有 {{count}} 个待推送提交",
      composerPillPrAria: "当前分支 {{branch}}，关联拉取请求 #{{number}}",
      composerPillCleanAria: "当前分支 {{branch}}，工作区干净",
      composerPillCommitCleanTooltip: "当前没有可提交的本地更改",
      composerPillAheadSummary: "当前分支有 {{count}} 个本地提交待推送",
      detachedHeadRemoteActionTooltip:
        "当前处于分离 HEAD，请先切换或新建本地分支后再执行远端操作",
      noRemoteConfiguredTooltip: "当前仓库尚未配置 Git 远端",
      viewAllChanges: "查看全部变更",
      commitChangesAction: "提交更改",
      pushBranchAction: "推送分支",
      publishBranchAction: "发布分支",
      createPullRequestAction: "创建 PR",
      viewPullRequestAction: "查看 PR #{{number}}",
      pushDialogTitle: "推送到远端",
      pushDialogDescriptionTracked:
        "推送前核对目标远端、分支映射与待推送提交；完全复用你本机的 Git / SSH 凭据。",
      pushDialogDescriptionPublish:
        "该分支尚未绑定上游，首次推送将自动设置上游追踪（--set-upstream）。",
      pushPreviewLoading: "正在核对远端目标与待推送提交…",
      pushPreviewErrorTitle: "无法加载推送核对信息",
      pushPreviewRetry: "重新加载核对信息",
      pushRemoteLabel: "目标远端",
      pushRemoteUrlLabel: "远端地址",
      pushBranchMappingLabel: "分支映射",
      pushSetUpstreamBadge: "首次发布 · --set-upstream",
      pushAheadBehindLabel: "提交状态",
      pushAheadBehindValue: "领先 {{ahead}} · 落后 {{behind}}",
      pushBehindWarning:
        "远端分支领先本地 {{count}} 个提交，直接推送可能被远端拒绝（有新提交未同步）。",
      pushDirtyNotice:
        "当前工作区仍有未提交更改，这些本地修改不会包含在本次推送中。",
      pushOutgoingCommitsHeading: "待推送提交（{{count}}）",
      pushCommitsTruncatedNote:
        "仅展示最近 {{shown}} 条提交，共 {{total}} 条待推送提交。",
      pushUpToDateMessage: "当前分支与远端追踪分支已同步，没有新的待推送提交。",
      pushPublishReadyMessage: "将发布当前分支至远端并建立上游追踪关系。",
      pushDefaultBranchWarningTitle: "即将直接推送到默认分支 {{branch}}",
      pushDefaultBranchWarningDescription:
        "直接向默认分支推送存在协作风险。建议新建特性分支并通过 PR 审查合入，或勾选下方确认后继续。",
      pushDefaultBranchCreateBranchAction: "改建特性分支",
      pushDefaultBranchConfirmLabel: "我已确认直接推送至默认分支 {{branch}}",
      pushInProgressTitle: "正在推送至远端…",
      pushInProgressDescription:
        "正在执行受控非强制推送（最长 5 分钟），若触发慢速 pre-push hook 或本机凭据校验请稍候。",
      pushCancelActiveAction: "取消推送",
      pushCancellingAction: "正在取消…",
      pushRunInBackgroundAction: "后台推送",
      pushBackgroundBanner: "正在后台推送分支…",
      pushBackgroundViewAction: "查看",
      pushBackgroundFailedNotice: "后台推送失败：{{reason}}",
      pushConfirmAction: "确认推送",
      pushPublishConfirmAction: "发布并推送",
      pushRetryAction: "重试推送",
      pushingAction: "推送中…",
      pushSuccessTitle: "推送已完成",
      pushSuccessDescription:
        "已将 {{localBranch}} 推送至 {{remote}}/{{targetBranch}}。",
      pushSuccessUpstreamNote: "已同步设置上游追踪分支 {{upstream}}。",
      pushSuccessNotice: "已将分支 {{branch}} 推送至 {{remote}}",
      pushOpenPrAction: "创建 PR",
      pushViewPrAction: "查看 PR #{{number}}",
      pushCloseAction: "关闭",
      pushFailureDetailsLabel: "脱敏错误详情",
      pushFailureCopyDetails: "复制错误",
      pushFailureCopiedDetails: "已复制",
      pushFailureOutputTruncated: "（输出超过上限，已截断展示）",
      pushFailureNonFastForwardTitle: "远端已有更新的提交",
      pushFailureNonFastForwardGuidance:
        "远端分支包含本地尚未同步的新提交。请先在终端执行 git pull / git rebase 合并远端更新后，再回到此处重试推送。",
      pushFailureAuthFailedTitle: "Git / SSH 身份认证失败",
      pushFailureAuthFailedGuidance:
        "Pamu 复用你本机的 Git 凭据助手与 SSH Agent。请先在终端确认登录态或解锁 SSH 密钥后重试。",
      pushFailurePermissionDeniedTitle: "远端仓库权限不足",
      pushFailurePermissionDeniedGuidance:
        "当前账户或 SSH 密钥没有该远端分支的写入权限。请检查仓库权限设置或切换具有权限的远端后重试。",
      pushFailureHostKeyTitle: "SSH 主机指纹尚未受信任",
      pushFailureHostKeyGuidance:
        "首次连接该 SSH 主机需要在终端完成 known_hosts 校验（例如运行 ssh -T），确认信任后再重试推送。",
      pushFailureUnreachableTitle: "无法连接远端服务器",
      pushFailureUnreachableGuidance:
        "请检查网络连接、代理/VPN 配置及远端地址是否可达，然后重试推送。",
      pushFailureRemoteRejectedTitle: "远端拒绝本次推送",
      pushFailureRemoteRejectedGuidance:
        "远端仓库规则或分支保护策略拒绝了本次更新。请查看下方脱敏错误详情并按提示调整后重试。",
      pushFailureHookFailedTitle: "Git Hook 检查未通过",
      pushFailureHookFailedGuidance:
        "本机或远端 pre-push / receive hook 拦截了推送。请根据下方脱敏输出修复问题后重试。",
      pushFailureNoRemoteTitle: "未配置 Git 远端",
      pushFailureNoRemoteGuidance:
        "当前仓库尚未添加远端地址。请先在终端执行 git remote add origin <url> 后刷新重试。",
      pushFailureDetachedHeadTitle: "当前处于分离 HEAD 状态",
      pushFailureDetachedHeadGuidance:
        "分离 HEAD 无法直接推送分支。请先切换至已有分支或新建本地分支后再推送。",
      pushFailureCancelledTitle: "推送已取消",
      pushFailureCancelledGuidance:
        "本次远端推送已由用户中止，可随时重新发起推送。",
      pushFailureTimeoutTitle: "推送超时",
      pushFailureTimeoutGuidance:
        "推送等待超过 5 分钟上限，请检查网络连接或耗时过长的 Git hook 后重试。",
      pushFailureBranchChangedTitle: "当前分支已发生变化",
      pushFailureBranchChangedGuidance:
        "推送前检测到本地分支已切换，请重新刷新推送核对信息后再确认推送。",
      pushFailureUnknownTitle: "推送未能完成",
      pushFailureUnknownGuidance:
        "远端推送发生异常，请查看下方脱敏错误详情并重试。",
      errorInvalidBranchName: "分支名称无效，请检查命名格式后重试。",
      errorBranchAlreadyExists: "分支「{{branch}}」已存在，请换一个名称。",
      errorTargetBranchNotFound: "未找到目标本地分支「{{branch}}」。",
      errorTrackedOverwrite:
        "切换到「{{branch}}」会覆盖本地已跟踪修改，请先处理冲突文件。",
      errorUntrackedOverwrite:
        "切换到「{{branch}}」会覆盖本地未跟踪文件，请先处理冲突文件。",
      errorConflictsPresent:
        "当前仓库存在未解决的合并冲突，请先解决冲突后再执行该操作。",
      errorOperationInProgress:
        "检测到正在进行的合并、变基或拣选操作，请先完成或中止后再执行。",
      errorBranchInOtherWorktree:
        "分支「{{branch}}」已在其他 Git worktree 中检出，无法在此切换。",
      errorBranchMutationGeneric:
        "Git 分支操作未能完成，请检查仓库状态后重试。",
      errorCannotDeleteCurrentBranch: "无法删除当前检出的分支。",
      errorBranchNotMerged:
        "分支「{{branch}}」包含尚未合并的提交，普通删除已被阻止。",
      historyLoading: "正在加载提交历史…",
      historyErrorTitle: "无法加载提交历史",
      historyEmptyTitle: "暂无提交记录",
      historyEmptyDescription: "当前仓库还没有任何历史提交。",
      historySelectFileTitle: "选择历史提交中的文件查看 Diff",
      historySelectFileDescription:
        "展开左侧任意提交并点击变更文件，即可在此以只读模式查看历史差异。",
      historyFilesLoading: "正在加载变更文件…",
      historyFilesEmpty: "该提交没有文件变更。",
      historyLoadMore: "加载更多提交",
      historyLoadingMore: "正在加载更多…",
      historyCommitFilesAria: "提交 {{shortOid}} 的变更文件",
      commitAmendLabel: "修正上次提交（Amend）",
      commitAmendDisabledUnborn: "仓库尚无提交记录，无法执行修正提交。",
      commitAmendDisabledOperation:
        "正在完成合并、拣选或回滚操作，暂不支持修正提交。",
      commitAmendPushedWarning:
        "最新提交可能已推送至上游，修正后会改写本地历史；因此已禁用「提交并推送」，且不会自动强制推送。",
      commitAmendAction: "修正提交",
      commitAmendSuccess: "已修正提交 {{shortOid}}",
      commitScopeAmendLabel: "修正最近一次提交（HEAD）",
      commitScopeAmendMessageOnlyLabel: "仅修正提交说明（无新增文件改动）",
      deleteBranchAria: "删除本地分支 {{branch}}",
      deleteBranchDialogTitle: "删除本地分支？",
      deleteBranchDialogDescription:
        "将使用安全模式（git branch -d）删除本地分支「{{branch}}」。仅当该分支已合并时才会删除。",
      deleteBranchForceDescription:
        "分支「{{branch}}」尚未完全合并。强制删除（git branch -D）将丢失该分支上未合并的本地提交引用，此操作不可撤销。",
      deleteBranchConfirmAction: "删除分支",
      deleteBranchForceConfirmAction: "强制删除分支",
      deleteBranchSuccess: "已删除本地分支 {{branch}}",
      conflictBannerTitle: "{{count}} 个文件存在合并冲突",
      conflictSendToAgentAction: "发给智能体解决",
      conflictSendingToAgentAction: "正在发送…",
      conflictSendToAgentSuccess: "已将合并冲突发送至当前对话。",
      conflictSendToAgentFailed: "无法将合并冲突发送至当前对话。",
      conflictAgentDisabledNoThread:
        "请先打开或创建一个对话，再发送冲突给智能体。",
      conflictAgentDisabledWrongWorkspace: "请先切换到当前工作区的对话。",
      conflictAgentDisabledWorktreeThread:
        "当前对话运行在工作副本（Worktree）中，请先切换到主工作区的对话。",
      conflictAgentDisabledBusy:
        "当前对话正在执行或等待确认，请待其空闲后再发送。",
      conflictAgentDisabledReadOnly: "当前对话为只读状态，无法接收新消息。",
      commitGenerateMessageAction: "AI 生成",
      commitRegenerateMessageAction: "重新生成",
      commitGeneratingMessageAction: "正在生成提交说明…",
      commitCancelGenerationAction: "取消",
      commitCancelGenerationAria: "取消生成",
      commitGenerateDisabledNoChanges: "当前提交范围内没有可分析的变更。",
      commitGenerateMessageFailed: "生成提交说明失败，已保留当前草稿。",
    },
  },
  "en-US": {
    git: {
      sourceScopeAriaLabel: "Change scope",
      sourceUnstaged: "Unstaged",
      sourceStaged: "Staged",
      sourceHistory: "History",
      sectionConflicted: "Conflicted",
      sectionModified: "Modified",
      sectionUntracked: "Untracked",
      stageAll: "Stage all",
      unstageAll: "Unstage all",
      stageFile: "Stage",
      unstageFile: "Unstage",
      discardFile: "Discard changes",
      discardFileTooltip:
        "Discard unstaged changes for this file (deletes untracked files)",
      discardConfirmTitle: "Discard changes to this file?",
      discardTrackedConfirmDescription:
        "Reverts this file to its last staged or committed state. This cannot be undone.",
      discardUntrackedConfirmTitle: "Delete untracked file?",
      discardUntrackedConfirmDescription:
        "Permanently deletes this file from disk. This cannot be undone.",
      discardConfirmAction: "Discard changes",
      discardUntrackedConfirmAction: "Delete file",
      discardConfirmCancel: "Cancel",
      moreActionsLabel: "More local Git actions",
      fetchRemoteAction: "Fetch remote (prune)",
      pullRemoteAction: "Pull fast-forward (--ff-only)",
      stashPushAction: "Stash all changes",
      stashPopAction: "Pop latest stash",
      fetchedRemoteNotice: "Fetched remote updates",
      pulledRemoteNotice: "Pulled fast-forward updates",
      pulledRemoteMergeNotice: "Pulled remote updates with merge",
      pulledRemoteRebaseNotice: "Pulled remote updates with rebase",
      fetchingRemoteBanner: "Fetching remote updates…",
      pullingRemoteBanner: "Pulling remote updates…",
      cancelRemoteSyncAction: "Cancel",
      cancellingRemoteSyncAction: "Cancelling…",
      remoteSyncCancelledNotice: "Remote sync cancelled.",
      remoteSyncDivergedError:
        "Local and remote branches have diverged and cannot fast-forward. Choose Merge or Rebase to continue.",
      pullStrategyMergeAction: "Merge",
      pullStrategyRebaseAction: "Rebase",
      remoteSyncConflictError:
        "Pull produced merge conflicts. Resolve conflicts before continuing.",
      remoteSyncTimeoutError:
        "Remote {{action}} timed out. Check network or proxy settings and retry.",
      remoteSyncFailedError:
        "Remote {{action}} failed. Check remote state and retry.",
      stashedChangesNotice: "Saved local changes to Git stash",
      poppedStashNotice: "Restored latest Git stash",
      discardedFileNotice: "Discarded local changes in {{path}}",
      refresh: "Refresh changes",
      revealInFileTree: "Reveal in File Tree",
      binaryShort: "BIN",
      statusModified: "Modified",
      statusAdded: "Added",
      statusDeleted: "Deleted",
      statusRenamed: "Renamed",
      statusUntracked: "Untracked",
      statusConflicted: "Conflicted",
      loadingStatus: "Loading Git status…",
      statusErrorTitle: "Unable to load Git status",
      notRepositoryTitle: "Not a Git repository",
      notRepositoryDescription:
        '"{{name}}" is a plain local folder. Switch to the Files tab to browse its contents.',
      gitUnavailableTitle: "Local git CLI unavailable",
      gitUnavailableDescription:
        "Could not find an executable local git CLI. Install Git and ensure it is available on PATH.",
      workspaceUnavailableTitle: "Workspace folder unavailable",
      workspaceUnavailableDescription:
        "This workspace directory may have been moved or removed. Relocate it to inspect changes.",
      cleanTreeTitle: "Working tree is clean",
      cleanTreeDescription: "There are no unstaged or staged local changes.",
      cleanTreeDescriptionBranch:
        "Branch {{branch}} has no unstaged or staged local changes.",
      noUnstagedTitle: "No unstaged changes",
      noUnstagedDescription: "{{count}} change(s) are currently staged.",
      noStagedTitle: "No staged changes",
      noStagedDescription: "{{count}} unstaged change(s) are ready to stage.",
      switchToUnstaged: "View unstaged",
      switchToStaged: "View staged",
      diffSelectFileTitle: "Select a changed file to inspect diff",
      diffSelectFileDescription:
        "Choose any file from the change list to review its diff and stage or unstage it.",
      diffViewerAriaLabel: "Git diff for {{path}}",
      changesResizeHorizontalLabel: "Resize change list and diff viewer width",
      changesResizeVerticalLabel: "Resize change list and diff viewer height",
      diffStyleAriaLabel: "Diff layout",
      diffStyleUnified: "Unified",
      diffStyleSplit: "Split",
      closeDiff: "Close diff viewer",
      loadingDiff: "Loading diff…",
      diffErrorTitle: "Unable to load diff",
      binaryDiffDescription:
        "Binary file change detected. Built-in text diff is unavailable; open it externally or in your file manager.",
      truncatedDiffTitle:
        "Diff exceeds {{limit}} limit; showing opening prefix",
      truncatedDiffDescription:
        "Total diff size is {{size}} (limit {{limit}}). Showing the first {{prefix}} as plain text.",
      emptyDiffTitle: "No textual diff",
      emptyDiffDescription:
        "This entry has no displayable text diff (for example, an empty file or mode-only change).",
      branchSwitcherHeading: "Switch local branch",
      branchSwitcherBack: "Back to changes summary",
      branchSwitcherAria:
        "Current Git branch: {{branch}}. Click to switch or create branch.",
      branchSearchPlaceholder: "Search local branches…",
      branchClearSearch: "Clear branch filter",
      detachedHeadLabel: "Detached · {{shortOid}}",
      detachedHeadHint:
        "Detached HEAD at {{shortOid}}. Switch to or create a branch to reattach.",
      branchFallbackLabel: "Git branch",
      loadingBranches: "Loading local branches…",
      branchSearchEmpty: 'No local branches matching "{{query}}"',
      branchListEmpty: "No local branches found",
      branchDirtyCount: "{{count}} uncommitted change(s)",
      createBranchAction: "New branch…",
      createBranchDialogTitle: "Create local branch",
      createBranchDialogDescription:
        "Create a new local branch from the current HEAD and switch to it.",
      createBranchNameLabel: "Branch name",
      createBranchNamePlaceholder: "e.g. feat/workspace-git",
      createBranchNameHelper:
        "Must be a valid Git branch name without spaces or '..'.",
      createBranchConfirm: "Create & switch",
      createBranchSuccess: "Created and switched to branch {{branch}}",
      switchBranchSuccess: "Switched to branch {{branch}}",
      switchAssistBlockedTitle: "Branch switch blocked by local changes",
      switchAssistBlockedTrackedDescription:
        "Switching to {{branch}} would overwrite local edits in these tracked files.",
      switchAssistBlockedUntrackedDescription:
        "Switching to {{branch}} would overwrite these untracked local files.",
      switchAssistBlockedHelper:
        "You can commit your current local changes to this branch and automatically retry switching.",
      switchAssistAffectedFilesLabel: "Affected local files",
      switchAssistProceedCommit: "Commit changes & switch",
      switchAssistCommitTitle: "Commit current changes & switch branch",
      switchAssistCommitDescription:
        "All current local changes will be committed before retrying the switch to {{branch}}.",
      switchAssistRouteLabel: "Target switch",
      switchAssistCommitHelper:
        "Enter a commit message ({{shortcut}} to commit and switch). Your draft is kept if an error occurs.",
      switchAssistBack: "Back to files",
      switchAssistCommitAndSwitch: "Commit & switch",
      switchAssistRetryTitle: "Commit succeeded — retry branch switch",
      switchAssistCommitSucceededNotice:
        "Your local changes have been committed. Resolve the issue below and retry switching to {{branch}}.",
      switchAssistRetryAction: "Retry branch switch",
      commitDialogTitle: "Local commit",
      commitDialogDescription:
        "Write a commit message for your local changes. This creates a local commit without pushing.",
      commitScopeSummaryLabel: "Commit scope",
      commitScopeAllLabel: "Staged + unstaged changes",
      commitScopeStagedOnlyLabel: "Staged changes only",
      commitScopeCountsBreakdown: "{{staged}} staged · {{unstaged}} unstaged",
      commitMessageLabel: "Commit message",
      commitMessagePlaceholder: "Write a commit message (multiline supported)…",
      commitIncludeUnstaged: "Include unstaged changes",
      commitUnstagedBadge: "{{count}} unstaged",
      commitNoChangesInScope:
        "No files are selected in the current commit scope. Stage files first or enable 'Include unstaged changes'.",
      commitShortcutHint: "{{shortcut}} to commit",
      commitConfirmAction: "Commit",
      commitAndPushAction: "Commit & Push",
      commitAndPushDisabledNoRemote:
        "No Git remote is configured for this repository",
      commitAndPushDisabledDetached:
        "Detached HEAD cannot be pushed; switch to or create a branch first",
      commitAndPushDisabledDefaultBranch:
        "Confirm direct push to the default branch above before committing & pushing",
      commitConfirmDefaultBranchLabel:
        "I confirm pushing directly to default branch {{branch}}",
      commitCompletingOperationNotice:
        "Completing an in-progress {{operation}} operation. You may commit even with no extra diff.",
      commitAndPushSuccess:
        "Committed {{shortOid}} and pushed to {{remote}}/{{branch}}",
      commitAndPushPartialTitle:
        "Committed locally ({{shortOid}}), but push failed",
      commitAndPushPartialDescription:
        "Your local commit is safely recorded — no need to commit again. Review the failure below, then retry push or open push review.",
      commitAndPushRetryAction: "Retry push",
      commitAndPushOpenReviewAction: "Open push review",
      commitActionShort: "Commit",
      commitSuccess: "Created local commit {{shortOid}}",
      commitIdentityMissing:
        "Git user.name or user.email is not configured. Configure git config in your terminal before committing.",
      commitMessageRequired: "Enter a commit message before committing.",
      fileCountLabel: "{{count}} file(s)",
      composerPillChangedFiles: "{{count}} file(s) changed",
      composerPillCommitsToPush: "{{count}} commit(s) to push",
      composerPillAheadBadge: "↑{{count}}",
      composerPillPrBadge: "PR #{{number}}",
      composerPillDirtyAria:
        "{{count}} file(s) changed, +{{additions}} additions, -{{deletions}} deletions",
      composerPillAheadAria:
        "Branch {{branch}}, {{count}} outgoing commit(s) to push",
      composerPillPrAria: "Branch {{branch}}, linked pull request #{{number}}",
      composerPillCleanAria: "Branch {{branch}}, working tree clean",
      composerPillCommitCleanTooltip: "No local changes to commit",
      composerPillAheadSummary: "{{count}} local commit(s) ready to push",
      detachedHeadRemoteActionTooltip:
        "Detached HEAD cannot run remote actions; switch to or create a local branch first",
      noRemoteConfiguredTooltip:
        "No Git remote is configured for this repository",
      viewAllChanges: "View all changes",
      commitChangesAction: "Commit changes",
      pushBranchAction: "Push branch",
      publishBranchAction: "Publish branch",
      createPullRequestAction: "Create PR",
      viewPullRequestAction: "View PR #{{number}}",
      pushDialogTitle: "Push to remote",
      pushDialogDescriptionTracked:
        "Review the target remote, branch mapping, and outgoing commits before pushing using your local Git / SSH credentials.",
      pushDialogDescriptionPublish:
        "This branch has no upstream yet. Pushing will publish it and configure upstream tracking (--set-upstream).",
      pushPreviewLoading: "Checking remote target and outgoing commits…",
      pushPreviewErrorTitle: "Unable to load push preview",
      pushPreviewRetry: "Retry preview",
      pushRemoteLabel: "Target remote",
      pushRemoteUrlLabel: "Remote URL",
      pushBranchMappingLabel: "Branch mapping",
      pushSetUpstreamBadge: "First publish · --set-upstream",
      pushAheadBehindLabel: "Ahead / Behind",
      pushAheadBehindValue: "{{ahead}} ahead · {{behind}} behind",
      pushBehindWarning:
        "Remote is {{count}} commit(s) ahead of your local branch. Pushing may fail with non-fast-forward.",
      pushDirtyNotice:
        "You have uncommitted working-tree changes that will not be included in this push.",
      pushOutgoingCommitsHeading: "Outgoing commits ({{count}})",
      pushCommitsTruncatedNote:
        "Showing the latest {{shown}} commits out of {{total}} outgoing commits.",
      pushUpToDateMessage:
        "Current branch is already up to date with its remote tracking branch.",
      pushPublishReadyMessage:
        "This branch will be published to the remote and linked as its upstream.",
      pushDefaultBranchWarningTitle:
        "You are about to push directly to default branch {{branch}}",
      pushDefaultBranchWarningDescription:
        "Pushing straight to the default branch can bypass review. Consider creating a feature branch first, or confirm below to continue.",
      pushDefaultBranchCreateBranchAction: "Create branch instead",
      pushDefaultBranchConfirmLabel:
        "I confirm pushing directly to default branch {{branch}}",
      pushInProgressTitle: "Pushing to remote…",
      pushInProgressDescription:
        "Running controlled non-force push (up to 5 minutes). Slow pre-push hooks or local credential prompts may take a moment.",
      pushCancelActiveAction: "Cancel push",
      pushCancellingAction: "Cancelling…",
      pushRunInBackgroundAction: "Run in background",
      pushBackgroundBanner: "Pushing branch in background…",
      pushBackgroundViewAction: "View",
      pushBackgroundFailedNotice: "Background push failed: {{reason}}",
      pushConfirmAction: "Push",
      pushPublishConfirmAction: "Publish & push",
      pushRetryAction: "Retry push",
      pushingAction: "Pushing…",
      pushSuccessTitle: "Push succeeded",
      pushSuccessDescription:
        "Pushed {{localBranch}} to {{remote}}/{{targetBranch}}.",
      pushSuccessUpstreamNote:
        "Configured upstream tracking branch {{upstream}}.",
      pushSuccessNotice: "Pushed branch {{branch}} to {{remote}}",
      pushOpenPrAction: "Create PR",
      pushViewPrAction: "View PR #{{number}}",
      pushCloseAction: "Close",
      pushFailureDetailsLabel: "Sanitized error details",
      pushFailureCopyDetails: "Copy error",
      pushFailureCopiedDetails: "Copied",
      pushFailureOutputTruncated: "(Output exceeded cap and was truncated)",
      pushFailureNonFastForwardTitle: "Remote has newer commits",
      pushFailureNonFastForwardGuidance:
        "The remote branch contains commits you do not have locally. Pull or rebase in your terminal, then retry pushing.",
      pushFailureAuthFailedTitle: "Git / SSH authentication failed",
      pushFailureAuthFailedGuidance:
        "Pamu reuses your local Git credential helper and SSH agent. Verify your credentials or unlock your SSH key in terminal, then retry.",
      pushFailurePermissionDeniedTitle:
        "Permission denied by remote repository",
      pushFailurePermissionDeniedGuidance:
        "Your account or SSH key does not have write access to this remote branch. Check repository permissions or switch remotes and retry.",
      pushFailureHostKeyTitle: "SSH host key is not verified",
      pushFailureHostKeyGuidance:
        "First-time SSH connections require trusting the host key in your terminal (for example via ssh -T), then retry pushing.",
      pushFailureUnreachableTitle: "Unable to reach remote server",
      pushFailureUnreachableGuidance:
        "Check your network, proxy/VPN configuration, and remote URL reachability, then retry.",
      pushFailureRemoteRejectedTitle: "Push rejected by remote",
      pushFailureRemoteRejectedGuidance:
        "Remote repository rules or branch protection rejected this update. Inspect the sanitized error details below and retry.",
      pushFailureHookFailedTitle: "Git hook rejected the push",
      pushFailureHookFailedGuidance:
        "A local pre-push hook or remote receive hook failed. Fix the reported issue below and retry.",
      pushFailureNoRemoteTitle: "No Git remote configured",
      pushFailureNoRemoteGuidance:
        "This repository has no configured remote. Add a remote in your terminal (git remote add origin <url>) and refresh.",
      pushFailureDetachedHeadTitle: "HEAD is detached",
      pushFailureDetachedHeadGuidance:
        "Cannot push from a detached HEAD. Switch to or create a local branch before pushing.",
      pushFailureCancelledTitle: "Push cancelled",
      pushFailureCancelledGuidance:
        "The remote push was cancelled. You can retry whenever ready.",
      pushFailureTimeoutTitle: "Push timed out",
      pushFailureTimeoutGuidance:
        "Push exceeded the 5-minute timeout. Check network connectivity or slow Git hooks and retry.",
      pushFailureBranchChangedTitle: "Active branch changed",
      pushFailureBranchChangedGuidance:
        "The checked-out branch changed before pushing. Refresh the push preview and confirm again.",
      pushFailureUnknownTitle: "Push failed",
      pushFailureUnknownGuidance:
        "The remote push could not be completed. Review the sanitized error details below and retry.",
      errorInvalidBranchName:
        "Branch name is invalid. Check the name format and try again.",
      errorBranchAlreadyExists:
        'Branch "{{branch}}" already exists. Choose a different name.',
      errorTargetBranchNotFound:
        'Target local branch "{{branch}}" was not found.',
      errorTrackedOverwrite:
        'Switching to "{{branch}}" would overwrite local tracked changes.',
      errorUntrackedOverwrite:
        'Switching to "{{branch}}" would overwrite local untracked files.',
      errorConflictsPresent:
        "Unresolved merge conflicts exist. Resolve conflicts before running this Git action.",
      errorOperationInProgress:
        "A Git merge, rebase, or cherry-pick is in progress. Complete or abort it first.",
      errorBranchInOtherWorktree:
        'Branch "{{branch}}" is already checked out in another Git worktree.',
      errorBranchMutationGeneric:
        "Git branch action failed. Check repository status and try again.",
      errorCannotDeleteCurrentBranch:
        "Cannot delete the currently checked-out branch.",
      errorBranchNotMerged:
        'Branch "{{branch}}" is not fully merged. Safe delete was blocked.',
      historyLoading: "Loading commit history…",
      historyErrorTitle: "Unable to load commit history",
      historyEmptyTitle: "No commits yet",
      historyEmptyDescription:
        "This repository does not have any commit history yet.",
      historySelectFileTitle: "Select a committed file to inspect its diff",
      historySelectFileDescription:
        "Expand any commit on the left and pick a changed file to view its read-only diff here.",
      historyFilesLoading: "Loading changed files…",
      historyFilesEmpty: "No file changes in this commit.",
      historyLoadMore: "Load more commits",
      historyLoadingMore: "Loading more…",
      historyCommitFilesAria: "Changed files in commit {{shortOid}}",
      commitAmendLabel: "Amend last commit",
      commitAmendDisabledUnborn:
        "Cannot amend because this repository has no commits yet.",
      commitAmendDisabledOperation:
        "Cannot amend while completing a merge, cherry-pick, or revert.",
      commitAmendPushedWarning:
        "HEAD may already be pushed to upstream. Amending rewrites local history, so Commit & Push is disabled and Pamu will never force-push automatically.",
      commitAmendAction: "Amend commit",
      commitAmendSuccess: "Amended commit {{shortOid}}",
      commitScopeAmendLabel: "Amend latest commit (HEAD)",
      commitScopeAmendMessageOnlyLabel:
        "Message-only amend (no new file changes)",
      deleteBranchAria: "Delete local branch {{branch}}",
      deleteBranchDialogTitle: "Delete local branch?",
      deleteBranchDialogDescription:
        'Delete local branch "{{branch}}" safely (git branch -d). It will only be deleted if fully merged.',
      deleteBranchForceDescription:
        'Branch "{{branch}}" is not fully merged. Force deleting (git branch -D) will remove unmerged local commits on this branch and cannot be undone.',
      deleteBranchConfirmAction: "Delete branch",
      deleteBranchForceConfirmAction: "Force delete branch",
      deleteBranchSuccess: "Deleted local branch {{branch}}",
      conflictBannerTitle: "{{count}} conflicted file(s)",
      conflictSendToAgentAction: "Send to agent",
      conflictSendingToAgentAction: "Sending…",
      conflictSendToAgentSuccess: "Sent conflicts to the active chat.",
      conflictSendToAgentFailed: "Failed to send conflicts to the active chat.",
      conflictAgentDisabledNoThread:
        "Open or select an active chat before sending conflicts to the agent.",
      conflictAgentDisabledWrongWorkspace:
        "Switch to a chat in this workspace first.",
      conflictAgentDisabledWorktreeThread:
        "Switch to a chat in the main workspace folder (not a worktree copy) first.",
      conflictAgentDisabledBusy:
        "The active chat is busy or awaiting approval. Wait until it is idle.",
      conflictAgentDisabledReadOnly:
        "The active chat is read-only and cannot receive new messages.",
      commitGenerateMessageAction: "Generate",
      commitRegenerateMessageAction: "Regenerate",
      commitGeneratingMessageAction: "Generating commit message…",
      commitCancelGenerationAction: "Cancel",
      commitCancelGenerationAria: "Cancel generation",
      commitGenerateDisabledNoChanges:
        "No changes are in the current commit scope to summarize.",
      commitGenerateMessageFailed:
        "Failed to generate commit message. Your existing draft was preserved.",
    },
  },
});
