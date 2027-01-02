/**
 * Complete Changes workbench view mounted in `WorkspaceSidePane`'s `changesSlot`.
 * Combines unstaged/staged source switching, batch & per-file staging, virtualized change list,
 * unified `<CodeView>` diff viewer, and graceful empty states.
 */

import type { GitChangeEntry } from "@pamu/contracts";
import { AlertCircle, Send, Trash2, Undo2 } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { GuardedActionButton } from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import {
  openCommitDialog,
  openPullRequestAction,
  openPushDialog,
} from "@/features/workspace/delivery/executionRootDelivery";
import { workspaceGitStore } from "@/features/workspace/git";
import { isCompletableGitOperation } from "@/features/workspace/git-workflow/gitWorkflowModel";
import {
  buildBranchDiffCommentScopeKey,
  type DiffLineComment,
} from "@/lib/diff-comments";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import type { SelectionQuoteItem } from "@/lib/selection-quotes";
import {
  BranchDiffListSection,
  HiddenTestFilesBar,
} from "./BranchDiffListSection";
import { GitChangeList } from "./GitChangeList";
import { GitCommitHistoryList } from "./GitCommitHistoryList";
import { GitDiffViewerPane } from "./GitDiffViewerPane";
import { useWorkspaceChangesPane } from "./useWorkspaceChangesPane";
import {
  ChangesAllTestsHiddenState,
  ChangesCleanTreeState,
  ChangesEmptyScopeState,
  ChangesErrorState,
  ChangesLoadingState,
  ChangesNoWorkspaceState,
  ChangesUnavailableState,
} from "./WorkspaceChangesEmptyStates";
import { WorkspaceChangesToolbar } from "./WorkspaceChangesToolbar";

export interface WorkspaceChangesPaneProps {
  executionRoot: ExecutionRootContext | null;
  submittingDiffReview?: boolean;
  canSendDiffReviewNow?: boolean;
  onSubmitDiffReview?: (commentScopeKey?: string) => void;
  onAddDiffReviewToDraft?: (commentScopeKey?: string) => void;
  onQuoteLineSelection?: (quote: SelectionQuoteItem) => boolean;
  onAddSingleCommentToDraft?: (comment: DiffLineComment) => Promise<boolean>;
  onSendSingleCommentNow?: (comment: DiffLineComment) => Promise<boolean>;
}

// Renders horizontal split, vertical stack, or list-only layout based on pane width and selection.
function ChangesSplitLayout({
  isWideLayout,
  totalChangeCount,
  hasSelectedEntry,
  listSection,
  diffSection,
}: {
  isWideLayout: boolean;
  totalChangeCount: number;
  hasSelectedEntry: boolean;
  listSection: ReactNode;
  diffSection: ReactNode;
}) {
  const { t } = useTranslation();

  if (isWideLayout && totalChangeCount > 0) {
    return (
      <ResizablePanelGroup
        key="changes-horizontal"
        orientation="horizontal"
        className="min-h-0 min-w-0 flex-1"
      >
        <ResizablePanel
          id="changes-list"
          defaultSize="38%"
          minSize={200}
          maxSize="60%"
          className="flex min-h-0 min-w-0"
        >
          {listSection}
        </ResizablePanel>
        <ResizableHandle
          aria-label={t("git.changesResizeHorizontalLabel")}
          className="w-px bg-border-subtle hover:bg-border-hover focus-visible:ring-1 focus-visible:ring-ring"
        />
        <ResizablePanel
          id="changes-diff"
          defaultSize="62%"
          minSize={260}
          className="flex min-h-0 min-w-0"
        >
          {diffSection}
        </ResizablePanel>
      </ResizablePanelGroup>
    );
  }
  if (!isWideLayout && hasSelectedEntry) {
    return (
      <ResizablePanelGroup
        key="changes-vertical"
        orientation="vertical"
        className="min-h-0 min-w-0 flex-1"
      >
        <ResizablePanel
          id="changes-list-stack"
          defaultSize="40%"
          minSize={130}
          className="flex min-h-0 min-w-0"
        >
          {listSection}
        </ResizablePanel>
        <ResizableHandle
          aria-label={t("git.changesResizeVerticalLabel")}
          className="h-px bg-border-subtle hover:bg-border-hover focus-visible:ring-1 focus-visible:ring-ring"
        />
        <ResizablePanel
          id="changes-diff-stack"
          defaultSize="60%"
          minSize={170}
          className="flex min-h-0 min-w-0"
        >
          {diffSection}
        </ResizablePanel>
      </ResizablePanelGroup>
    );
  }
  return listSection;
}

// Renders the destructive confirmation modal before discarding unstaged modifications or deleting untracked files.
function DiscardChangeConfirmDialog({
  entry,
  busy,
  onClose,
  onConfirm,
}: {
  entry: GitChangeEntry | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const isUntracked = entry?.kind === "untracked";
  const path = entry ? (entry.workspaceRelativePath ?? entry.path) : "";
  return (
    <ConfirmDialog
      open={entry !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      tone="destructive"
      busy={busy}
      locked={busy}
      icon={isUntracked ? <Trash2 /> : <Undo2 />}
      contentTestId="git-discard-confirm-dialog"
      title={
        isUntracked
          ? t("git.discardUntrackedConfirmTitle")
          : t("git.discardConfirmTitle")
      }
      description={
        isUntracked
          ? t("git.discardUntrackedConfirmDescription")
          : t("git.discardTrackedConfirmDescription")
      }
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onClose}
          >
            {t("git.discardConfirmCancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            data-testid="git-discard-confirm-button"
            disabled={busy}
            onClick={onConfirm}
          >
            {isUntracked
              ? t("git.discardUntrackedConfirmAction")
              : t("git.discardConfirmAction")}
          </Button>
        </>
      }
    >
      {entry && (
        <div className="rounded-lg bg-surface-recessed px-3 py-2 font-mono text-xs break-all text-foreground">
          {path}
        </div>
      )}
    </ConfirmDialog>
  );
}

// Renders a compact conflict banner in the Changes pane offering one-click handoff to the active agent.
function ChangesConflictBanner({
  conflictedCount,
  disabled,
  disabledReason,
  dispatching,
  onResolveWithAgent,
}: {
  conflictedCount: number;
  disabled: boolean;
  disabledReason: string | null;
  dispatching: boolean;
  onResolveWithAgent: () => void;
}) {
  const { t } = useTranslation();

  return (
    <StatusAlert
      tone="destructive"
      density="compact"
      flush
      data-testid="git-changes-conflict-banner"
      icon={<AlertCircle />}
      description={t("git.conflictBannerTitle", { count: conflictedCount })}
      className="shrink-0 items-center"
      action={
        <GuardedActionButton
          type="button"
          variant="outline"
          size="xs"
          data-testid="git-changes-resolve-conflicts-agent"
          disabled={disabled}
          disabledReason={disabledReason}
          tooltipSide="bottom"
          onClick={onResolveWithAgent}
        >
          {dispatching ? (
            <AppSpinner className="size-3" />
          ) : (
            <Send data-icon="inline-start" />
          )}
          <span>
            {dispatching
              ? t("git.conflictSendingToAgentAction")
              : t("git.conflictSendToAgentAction")}
          </span>
        </GuardedActionButton>
      }
    />
  );
}

// Renders the working-tree (unstaged/staged) change list with test-file filtering and empty states.
function WorkingTreeListSection({
  vm,
  totalChangeCount,
  commentCountByPath,
}: {
  vm: ReturnType<typeof useWorkspaceChangesPane>;
  totalChangeCount: number;
  commentCountByPath: Readonly<Record<string, number>>;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {totalChangeCount === 0 ? (
        <ChangesCleanTreeState
          currentBranch={vm.status?.summary.currentBranch ?? null}
        />
      ) : vm.rawWorkingEntries.length === 0 ? (
        <ChangesEmptyScopeState
          activeSource={vm.activeSource}
          unstagedCount={vm.unstagedEntries.length}
          stagedCount={vm.stagedEntries.length}
          onSwitchSource={(next) =>
            void workspaceGitStore.getState().setActiveSource(next)
          }
        />
      ) : vm.visibleEntries.length === 0 && vm.hiddenTestCount > 0 ? (
        <ChangesAllTestsHiddenState
          hiddenCount={vm.hiddenTestCount}
          onShowTestFiles={vm.handleShowTestFiles}
        />
      ) : (
        <>
          <HiddenTestFilesBar
            hiddenCount={vm.hiddenTestCount}
            onShowTestFiles={vm.handleShowTestFiles}
          />
          <GitChangeList
            scope={vm.activeSource}
            entries={vm.visibleEntries}
            selectedPath={vm.selectedPath}
            mutating={vm.mutating}
            commentCountByPath={commentCountByPath}
            onSelectEntry={vm.handleSelectEntry}
            onToggleStageEntry={vm.handleToggleStageEntry}
            onDiscardEntry={vm.handleDiscardEntry}
            onRevealInTree={vm.handleRevealInTree}
            onRevealInFileManager={vm.handleRevealInFileManager}
            onCopyRelativePath={vm.handleCopyRelativePath}
            onCopyAbsolutePath={vm.handleCopyAbsolutePath}
          />
        </>
      )}
    </div>
  );
}

// Routes the active diff viewer pane across History (pure read-only), Branch vs Base (read-only + inline comments), and Working Tree modes.
function ChangesDiffSection({
  executionRoot,
  vm,
  submittingDiffReview,
  canSendDiffReviewNow,
  onSubmitDiffReview,
  onAddDiffReviewToDraft,
  onQuoteLineSelection,
  onAddSingleCommentToDraft,
  onSendSingleCommentNow,
}: {
  executionRoot: ExecutionRootContext;
  vm: ReturnType<typeof useWorkspaceChangesPane>;
  submittingDiffReview: boolean;
  canSendDiffReviewNow: boolean;
  onSubmitDiffReview?: (commentScopeKey?: string) => void;
  onAddDiffReviewToDraft?: (commentScopeKey?: string) => void;
  onQuoteLineSelection?: (quote: SelectionQuoteItem) => boolean;
  onAddSingleCommentToDraft?: (comment: DiffLineComment) => Promise<boolean>;
  onSendSingleCommentNow?: (comment: DiffLineComment) => Promise<boolean>;
}) {
  if (vm.historyMode) {
    return (
      <GitDiffViewerPane
        rootKey={executionRoot.rootKey}
        entry={vm.history.selectedEntry}
        scope="staged"
        diff={vm.history.activeDiff}
        loading={vm.history.diffLoading}
        error={vm.history.diffError}
        diffStyle={vm.diffStyle}
        wrapLines={vm.wrapLines}
        mutating={false}
        readOnly
        commitShortOid={vm.history.selectedFile?.shortOid ?? null}
        onDiffStyleChange={(next) =>
          workspaceGitStore.getState().setDiffStyle(next)
        }
        onToggleWrapLines={() => workspaceGitStore.getState().toggleWrapLines()}
        onToggleStageEntry={vm.handleToggleStageEntry}
        onOpenExternal={vm.handleOpenExternal}
        onRevealInFileManager={vm.handleRevealInFileManager}
        onRetryDiff={vm.history.retryDiff}
        onCloseDiff={
          !vm.isWideLayout && vm.history.selectedEntry
            ? vm.history.clearSelection
            : undefined
        }
      />
    );
  }
  if (vm.branchVsBaseMode) {
    const branchDiffScopeKey = buildBranchDiffCommentScopeKey(
      executionRoot.rootKey,
    );
    return (
      <GitDiffViewerPane
        rootKey={branchDiffScopeKey}
        entry={vm.branchDiff.selectedEntry}
        scope="branch_vs_base"
        diff={vm.branchDiff.activeDiff}
        loading={vm.branchDiff.diffLoading}
        error={vm.branchDiff.diffError}
        diffStyle={vm.diffStyle}
        wrapLines={vm.wrapLines}
        mutating={false}
        readOnly
        allowLineComments
        baseRef={vm.branchDiff.result?.baseRef ?? null}
        submittingDiffReview={submittingDiffReview}
        canSendDiffReviewNow={canSendDiffReviewNow}
        onSubmitDiffReview={
          onSubmitDiffReview
            ? () => onSubmitDiffReview(branchDiffScopeKey)
            : undefined
        }
        onAddDiffReviewToDraft={
          onAddDiffReviewToDraft
            ? () => onAddDiffReviewToDraft(branchDiffScopeKey)
            : undefined
        }
        onQuoteLineSelection={onQuoteLineSelection}
        onAddSingleCommentToDraft={onAddSingleCommentToDraft}
        onSendSingleCommentNow={onSendSingleCommentNow}
        onDiffStyleChange={(next) =>
          workspaceGitStore.getState().setDiffStyle(next)
        }
        onToggleWrapLines={() => workspaceGitStore.getState().toggleWrapLines()}
        onToggleStageEntry={vm.handleToggleStageEntry}
        onOpenExternal={vm.handleOpenExternal}
        onRevealInFileManager={vm.handleRevealInFileManager}
        onRetryDiff={vm.branchDiff.retryDiff}
        onCloseDiff={
          !vm.isWideLayout && vm.branchDiff.selectedEntry
            ? vm.branchDiff.clearSelection
            : undefined
        }
      />
    );
  }
  return (
    <GitDiffViewerPane
      rootKey={executionRoot.rootKey}
      entry={vm.selectedEntry}
      scope={vm.activeSource}
      diff={vm.activeDiff}
      loading={vm.diffLoading}
      error={vm.diffError}
      diffStyle={vm.diffStyle}
      wrapLines={vm.wrapLines}
      mutating={vm.mutating}
      submittingDiffReview={submittingDiffReview}
      canSendDiffReviewNow={canSendDiffReviewNow}
      onSubmitDiffReview={
        onSubmitDiffReview
          ? () => onSubmitDiffReview(executionRoot.rootKey)
          : undefined
      }
      onAddDiffReviewToDraft={
        onAddDiffReviewToDraft
          ? () => onAddDiffReviewToDraft(executionRoot.rootKey)
          : undefined
      }
      onQuoteLineSelection={onQuoteLineSelection}
      onAddSingleCommentToDraft={onAddSingleCommentToDraft}
      onSendSingleCommentNow={onSendSingleCommentNow}
      onDiffStyleChange={(next) =>
        workspaceGitStore.getState().setDiffStyle(next)
      }
      onToggleWrapLines={() => workspaceGitStore.getState().toggleWrapLines()}
      onToggleStageEntry={vm.handleToggleStageEntry}
      onOpenExternal={vm.handleOpenExternal}
      onRevealInFileManager={vm.handleRevealInFileManager}
      onRetryDiff={vm.handleRetryDiff}
      onCloseDiff={
        !vm.isWideLayout && vm.selectedEntry
          ? () => void workspaceGitStore.getState().selectChange(null)
          : undefined
      }
    />
  );
}
// Mounts the local Git changes list and unified `<CodeView>` diff workbench inside the right sibling sheet.
export function WorkspaceChangesPane({
  executionRoot,
  submittingDiffReview = false,
  canSendDiffReviewNow = true,
  onSubmitDiffReview,
  onAddDiffReviewToDraft,
  onQuoteLineSelection,
  onAddSingleCommentToDraft,
  onSendSingleCommentNow,
}: WorkspaceChangesPaneProps) {
  const { t } = useTranslation();
  const vm = useWorkspaceChangesPane(executionRoot);

  if (!executionRoot) return <ChangesNoWorkspaceState />;
  if (vm.loading && !vm.status) return <ChangesLoadingState />;
  if (vm.error && !vm.status) {
    return (
      <ChangesErrorState error={vm.error} onRetry={vm.handleManualRefresh} />
    );
  }
  if (vm.status && !vm.status.summary.available) {
    return (
      <ChangesUnavailableState
        reason={vm.status.summary.reason}
        workspaceName={executionRoot.workspaceName}
        onRefresh={vm.handleManualRefresh}
      />
    );
  }

  const totalChangeCount = vm.unstagedEntries.length + vm.stagedEntries.length;
  const hasHeadCommit = Boolean(vm.status?.summary.headOid);
  const canCompleteOperation =
    isCompletableGitOperation(vm.status?.summary.operationInProgress ?? null) &&
    (vm.status?.summary.conflictedCount ?? 0) === 0;
  const displayedMutationError = vm.mutationError;

  const listSection = vm.historyMode ? (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <GitCommitHistoryList
        commits={vm.history.commits}
        hasMore={vm.history.hasMore}
        loading={vm.history.loading}
        loadingMore={vm.history.loadingMore}
        error={vm.history.error}
        loadMoreError={vm.history.loadMoreError}
        expandedOid={vm.history.expandedOid}
        filesByOid={vm.history.filesByOid}
        filesLoadingOid={vm.history.filesLoadingOid}
        filesErrorByOid={vm.history.filesErrorByOid}
        selectedFile={vm.history.selectedFile}
        onToggleCommit={vm.history.toggleCommit}
        onSelectFile={vm.history.selectCommitFile}
        onLoadMore={vm.history.loadMore}
        onRetry={vm.history.refresh}
      />
    </div>
  ) : vm.branchVsBaseMode ? (
    <BranchDiffListSection
      branchDiff={vm.branchDiff}
      fallbackCurrentBranch={vm.status?.summary.currentBranch ?? null}
      commentCountByPath={vm.branchCommentCountByPath}
      onShowTestFiles={vm.handleShowTestFiles}
      onToggleStageEntry={vm.handleToggleStageEntry}
      onRevealInTree={vm.handleRevealInTree}
      onRevealInFileManager={vm.handleRevealInFileManager}
      onCopyRelativePath={vm.handleCopyRelativePath}
      onCopyAbsolutePath={vm.handleCopyAbsolutePath}
    />
  ) : (
    <WorkingTreeListSection
      vm={vm}
      totalChangeCount={totalChangeCount}
      commentCountByPath={vm.workingCommentCountByPath}
    />
  );

  const diffSection = (
    <ChangesDiffSection
      executionRoot={executionRoot}
      vm={vm}
      submittingDiffReview={submittingDiffReview}
      canSendDiffReviewNow={canSendDiffReviewNow}
      onSubmitDiffReview={onSubmitDiffReview}
      onAddDiffReviewToDraft={onAddDiffReviewToDraft}
      onQuoteLineSelection={onQuoteLineSelection}
      onAddSingleCommentToDraft={onAddSingleCommentToDraft}
      onSendSingleCommentNow={onSendSingleCommentNow}
    />
  );

  const splitItemCount = vm.historyMode
    ? vm.history.commits.length
    : vm.branchVsBaseMode
      ? vm.branchDiff.visibleFiles.length
      : vm.visibleEntries.length;
  const hasSelectedEntry = vm.historyMode
    ? vm.history.selectedEntry !== null
    : vm.branchVsBaseMode
      ? vm.branchDiff.selectedEntry !== null
      : vm.selectedEntry !== null;

  return (
    <div
      ref={vm.containerRef}
      data-testid="workspace-changes-pane"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <WorkspaceChangesToolbar
        activeSource={vm.paneSource}
        unstagedCount={vm.unstagedEntries.length}
        stagedCount={vm.stagedEntries.length}
        branchDiffCount={
          vm.branchDiff.result?.available &&
          vm.branchDiff.root?.rootKey === executionRoot.rootKey
            ? vm.branchDiff.files.length
            : null
        }
        visibleCount={vm.visibleEntries.length}
        totalChangeCount={totalChangeCount}
        hideTestFiles={vm.hideTestFiles}
        hasHeadCommit={hasHeadCommit}
        aheadCount={vm.status?.summary.aheadCount ?? 0}
        currentBranch={vm.status?.summary.currentBranch ?? null}
        upstreamBranch={vm.status?.summary.upstreamBranch ?? null}
        defaultBranch={vm.status?.summary.defaultBranch ?? null}
        remotes={vm.status?.summary.remotes ?? []}
        hasRemotes={(vm.status?.summary.remotes.length ?? 0) > 0}
        detachedHead={Boolean(vm.status?.summary.detachedHead)}
        branchPullRequest={vm.branchPullRequest}
        mutating={vm.mutating}
        remoteSyncing={vm.remoteSyncing}
        cancellingRemoteSync={vm.cancellingRemoteSync}
        remoteSyncDiverged={vm.remoteSyncDiverged}
        backgroundPushing={vm.backgroundPushing}
        cancellingPush={vm.cancellingPush}
        canCompleteOperation={canCompleteOperation}
        refreshing={vm.refreshing}
        displayedMutationError={displayedMutationError}
        onSourceChange={vm.handleSourceChange}
        onToggleHideTestFiles={vm.handleToggleHideTestFiles}
        onBatchStageAction={vm.handleBatchStageAction}
        onOpenCommitDialog={openCommitDialog}
        onOpenPushDialog={() => void openPushDialog()}
        onOpenCreatePullRequest={() =>
          void openPullRequestAction({ preferStatusPopover: false })
        }
        onFetchRemote={vm.handleFetchRemote}
        onPullRemote={vm.handlePullRemote}
        onDismissRemoteSyncDiverged={vm.handleDismissRemoteSyncDiverged}
        onCancelRemoteSync={vm.handleCancelRemoteSync}
        onCancelActivePush={vm.handleCancelActivePush}
        onStashPush={vm.handleStashPush}
        onStashPop={vm.handleStashPop}
        onManualRefresh={vm.handleManualRefresh}
        onDismissMutationError={() =>
          workspaceGitStore.getState().dismissMutationError()
        }
      />
      {!vm.historyMode &&
        !vm.branchVsBaseMode &&
        (vm.status?.summary.conflictedCount ?? 0) > 0 && (
          <ChangesConflictBanner
            conflictedCount={vm.status?.summary.conflictedCount ?? 0}
            disabled={vm.conflictAgentAvailability.disabled}
            disabledReason={
              vm.conflictAgentAvailability.reasonKey
                ? t(vm.conflictAgentAvailability.reasonKey)
                : null
            }
            dispatching={vm.dispatchingConflict}
            onResolveWithAgent={() => void vm.handleResolveConflictsWithAgent()}
          />
        )}
      <ChangesSplitLayout
        isWideLayout={vm.isWideLayout}
        totalChangeCount={splitItemCount}
        hasSelectedEntry={hasSelectedEntry}
        listSection={listSection}
        diffSection={diffSection}
      />
      <DiscardChangeConfirmDialog
        entry={vm.discardPendingEntry}
        busy={vm.discardBusy}
        onClose={() => vm.setDiscardPendingEntry(null)}
        onConfirm={() => void vm.handleConfirmDiscard()}
      />
    </div>
  );
}
