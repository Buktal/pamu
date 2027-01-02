/**
 * English copy for local Git status, diff viewer, branch switching, and commit workflows.
 * Assembled with `zh.ts` into `gitLocale` by `./index.ts`.
 */
export const gitEn = {
  sourceScopeAriaLabel: "Change scope",
  sourceUnstaged: "Unstaged",
  sourceStaged: "Staged",
  sourceBranchVsBase: "Branch vs Base",
  sourceHistory: "History",
  hideTestFilesTooltip: "Hide test files",
  showTestFilesTooltip: "Show test files",
  hiddenTestFilesSummary: "{{count}} test file(s) hidden",
  showTestFilesAction: "Show",
  allTestsHiddenTitle: "All changed files are hidden",
  allTestsHiddenDescription:
    "{{count}} test file(s) in this view are hidden by your filter.",
  showHiddenTestFilesAction: "Show test files",
  branchDiffLoading: "Comparing branch with base…",
  branchDiffErrorTitle: "Unable to load branch diff",
  branchDiffCommitsCount: "{{count}} commit(s)",
  branchDiffSelectFileTitle: "Select a changed file to inspect diff",
  branchDiffSelectFileDescription:
    "Choose any file changed on this branch to review its cumulative diff and leave inline comments.",
  branchDiffNoCommitsTitle: "No commits yet",
  branchDiffNoCommitsDescription:
    "This repository has no commits yet. Create an initial commit to compare branch changes.",
  branchDiffDetachedTitle: "HEAD is detached",
  branchDiffDetachedDescription:
    "Switch to or create a local branch to compare cumulative changes against a base.",
  branchDiffNoBaseTitle: "No base branch found",
  branchDiffNoBaseDescription:
    "No managed base reference or default branch was found to compare this branch against.",
  branchDiffNoMergeBaseTitle: "No common merge-base found",
  branchDiffNoMergeBaseDescription:
    "This branch shares no common commit history with its base reference.",
  branchDiffEmptyTitle: "No changes against base",
  branchDiffEmptyDescription:
    "Branch {{branch}} has no committed changes compared to {{base}}.",
  branchDiffEmptyDescriptionFallback:
    "The current branch has no committed changes compared to its base.",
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
  truncatedDiffTitle: "Diff exceeds {{limit}} limit; showing opening prefix",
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
  composerPillMrBadge: "MR !{{number}}",
  composerPillDirtyAria:
    "{{count}} file(s) changed, +{{additions}} additions, -{{deletions}} deletions",
  composerPillAheadAria:
    "Branch {{branch}}, {{count}} outgoing commit(s) to push",
  composerPillPrAria: "Branch {{branch}}, linked pull request #{{number}}",
  composerPillMrAria: "Branch {{branch}}, linked merge request !{{number}}",
  composerPillCleanAria: "Branch {{branch}}, working tree clean",
  composerPillCommitCleanTooltip: "No local changes to commit",
  composerPillAheadSummary: "{{count}} local commit(s) ready to push",
  detachedHeadRemoteActionTooltip:
    "Detached HEAD cannot run remote actions; switch to or create a local branch first",
  noRemoteConfiguredTooltip: "No Git remote is configured for this repository",
  viewAllChanges: "View all changes",
  commitChangesAction: "Commit changes",
  pushBranchAction: "Push branch",
  publishBranchAction: "Publish branch",
  createPullRequestAction: "Create PR",
  viewPullRequestAction: "View PR #{{number}}",
  viewMergeRequestAction: "View MR !{{number}}",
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
  pushSuccessUpstreamNote: "Configured upstream tracking branch {{upstream}}.",
  pushSuccessNotice: "Pushed branch {{branch}} to {{remote}}",
  pushOpenPrAction: "Create PR",
  pushViewPrAction: "View PR #{{number}}",
  pushViewMrAction: "View MR !{{number}}",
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
  pushFailurePermissionDeniedTitle: "Permission denied by remote repository",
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
  errorTargetBranchNotFound: 'Target local branch "{{branch}}" was not found.',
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
  commitScopeAmendMessageOnlyLabel: "Message-only amend (no new file changes)",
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
} as const;
