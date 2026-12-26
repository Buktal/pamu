/**
 * Active thread workbench stage backed by the read-only thread projection store.
 * Composes timeline virtualization, Mod+F search, banners, interaction dock, execution plan capsule, and composer.
 */

import type { ProviderCapabilities, Thread, Workspace } from "@pamu/contracts";
import { type ReactNode, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  MarkdownWorkspaceContext,
  type MarkdownWorkspaceContextValue,
} from "@/components/markdown";
import { AppSpinner } from "@/components/Spinner";
import type { CheckpointRestoreContext } from "@/features/threads/checkpoints";
import {
  type ComposerEditorHandle,
  useProviderCapabilitiesMap,
} from "@/features/threads/composer";
import { useThreadProviderSwitch } from "@/features/threads/provider-switch";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useNavigationStore } from "@/state";
import { ArchivedThreadBanner } from "./ArchivedThreadBanner";
import { EmptyThreadOverview } from "./EmptyThreadOverview";
import { useThreadForkContext } from "./fork";
import { ProviderNoticeBanner } from "./ProviderNoticeBanner";
import type { EditAndResendSource } from "./submission/editAndResend";
import type { findPendingThreadRecovery } from "./submission/recoveryModel";
import { useThreadComposerSession } from "./submission/useThreadComposerSession";
import { useThreadDailyDriver } from "./submission/useThreadDailyDriver";
import {
  type ThreadProjectionSummary,
  useThreadProjectionState,
} from "./submission/useThreadProjectionState";
import { ThreadBottomDock } from "./ThreadBottomDock";
import {
  ImportedThreadOriginBanner,
  ThreadRecoveryBanner,
  ThreadTopStatusAlerts,
} from "./ThreadRecoveryBanner";
import {
  buildThreadActionsParams,
  buildThreadComposerProps,
  resolveThreadComposerCapabilities,
} from "./threadViewProps";
import { ConversationTimeline } from "./timeline/ConversationTimeline";
import { ThreadSearchBar } from "./timeline/ThreadSearchBar";
import { buildTimelineRows } from "./timeline/timelineModel";
import {
  collectThreadSubagents,
  SubagentsStatusCapsule,
} from "./turn/SubagentsStatusCapsule";
import type { TurnFailureRecoveryActions } from "./turn/TurnFailureCard";
import { useThreadActions } from "./useThreadActions";
import { useThreadSearch } from "./useThreadSearch";

export interface MissingWorktreeBannerRenderParams {
  thread: Thread;
  rebuilding: boolean;
  rebuildError: string | null;
  onRebuild: () => void;
}

interface ThreadViewProps {
  thread: Thread;
  workspace: Workspace | null;
  /** Optional live capabilities keyed by provider instance ID for staged provider-switch refreshes. */
  providerCapabilitiesByInstance?: Readonly<
    Record<string, ProviderCapabilities>
  >;
  onRelocateWorkspace: (workspaceId: string) => Promise<Workspace | null>;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
  onRequestDeleteThread?: (thread: Thread) => void;
  /** Optional extra action slot rendered in the archived read-only banner (such as thread export controls). */
  archivedBannerExtraActions?: ReactNode;
  /** Whether an exclusive workspace write lease (such as a Git mutation) currently blocks checkpoint restore. */
  writeLeaseBusy?: boolean;
  /** Optional composer-adjacent Git changes pill rendered inside the execution-plan dock. */
  composerGitSlot?: ReactNode;
  /** Optional forward-linked pull requests panel rendered in the thread detail view. */
  threadPullRequestsSlot?: ReactNode;
  /** Optional callback executing managed worktree rebuild recovery from its preserved local branch. */
  onRebuildWorktree?: (
    threadId: string,
  ) => Promise<{ ok: true } | { ok: false; errorMessage: string }>;
  /** Optional render callback for the missing-worktree recovery banner above the timeline. */
  renderMissingWorktreeBanner?: (
    params: MissingWorktreeBannerRenderParams,
  ) => ReactNode;
  /** Opens a clicked inline code review comment inside the workspace file preview pane. */
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
}

// Renders the active thread's search overlay, archived/origin banners, status alerts, and timeline stage.
function ThreadStageContent({
  threadId,
  summary,
  workspace,
  rows,
  isRebuildingWorktree,
  rebuildWorktreeError,
  streamError,
  canStartRepairSwitch,
  onStartRepairSwitch,
  latestTurnId,
  latestTurnFailureRecovery,
  onRelocateWorkspace,
  onRequestDeleteThread,
  archivedBannerExtraActions,
  threadPullRequestsSlot,
  renderMissingWorktreeBanner,
  onRebuildWorktree,
  search,
  actions,
  projectionActions,
  checkpointRestoreContext,
  forkContext,
  handleEditAndResend,
  pendingRecovery,
  dismissRecoveryTurn,
  onOpenCodeComment,
}: {
  threadId: string;
  summary: ThreadProjectionSummary;
  workspace: Workspace | null;
  rows: ReturnType<typeof buildTimelineRows>;
  isRebuildingWorktree: boolean;
  rebuildWorktreeError: string | null;
  streamError: string | null;
  canStartRepairSwitch: boolean;
  onStartRepairSwitch: () => void;
  latestTurnId: string | null;
  latestTurnFailureRecovery?: TurnFailureRecoveryActions;
  onRelocateWorkspace: (workspaceId: string) => Promise<Workspace | null>;
  onRequestDeleteThread?: (thread: Thread) => void;
  archivedBannerExtraActions?: ReactNode;
  threadPullRequestsSlot?: ReactNode;
  renderMissingWorktreeBanner?: (
    params: MissingWorktreeBannerRenderParams,
  ) => ReactNode;
  onRebuildWorktree: () => Promise<void>;
  search: ReturnType<typeof useThreadSearch>;
  actions: ReturnType<typeof useThreadActions>;
  projectionActions: {
    clearAnchoredTurn: () => void;
    loadOlderHistory: () => void;
    loadNewerHistory: () => void;
    jumpToLatestHistory: () => void;
    retryActiveSubscription: () => void;
  };
  checkpointRestoreContext: CheckpointRestoreContext;
  forkContext: ReturnType<typeof useThreadForkContext>;
  handleEditAndResend: (source: EditAndResendSource) => void;
  pendingRecovery: ReturnType<typeof findPendingThreadRecovery>;
  dismissRecoveryTurn: (turnId: string) => void;
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
}) {
  const { t, i18n } = useTranslation();
  const { projectedThread, turns } = summary;
  const markdownWorkspaceCtx = useMemo(
    () =>
      buildThreadMarkdownWorkspaceContext(
        summary,
        workspace?.isGitRepo ?? false,
      ),
    [summary, workspace?.isGitRepo],
  );

  return (
    <MarkdownWorkspaceContext.Provider value={markdownWorkspaceCtx}>
      {summary.isArchived && (
        <ArchivedThreadBanner
          thread={projectedThread}
          locale={i18n.language}
          restoring={actions.isRestoringArchive}
          onRestore={() => void actions.handleRestoreArchived()}
          onRequestDelete={() => onRequestDeleteThread?.(projectedThread)}
          extraActions={archivedBannerExtraActions}
        />
      )}

      {projectedThread.importedAt !== null && (
        <ImportedThreadOriginBanner
          thread={projectedThread}
          providerLabel={summary.providerLabel}
        />
      )}

      <ThreadTopStatusAlerts
        isInstanceDeleted={summary.isInstanceDeleted}
        providerLabel={summary.providerLabel}
        canStartRepairSwitch={canStartRepairSwitch}
        onStartRepairSwitch={onStartRepairSwitch}
        workspaceMissing={summary.workspaceMissing}
        workspace={workspace}
        onRelocateWorkspace={(id) => void onRelocateWorkspace(id)}
        missingWorktreeBanner={
          summary.worktreeMissing
            ? renderMissingWorktreeBanner?.({
                thread: projectedThread,
                rebuilding: isRebuildingWorktree,
                rebuildError: rebuildWorktreeError,
                onRebuild: () => void onRebuildWorktree(),
              })
            : null
        }
        streamError={streamError}
        onRetryStream={projectionActions.retryActiveSubscription}
      />

      <ProviderNoticeBanner
        threadId={threadId}
        notices={summary.snapshot?.notices}
      />
      {threadPullRequestsSlot}

      <div
        data-testid="thread-timeline-stage"
        className="relative flex min-h-0 flex-1 flex-col"
      >
        {search.searchOpen && (
          <div
            data-testid="thread-search-overlay"
            className="pointer-events-none absolute inset-x-0 top-3 z-30 px-6"
          >
            <div className="mx-auto flex w-full max-w-4xl justify-end">
              <div className="pointer-events-auto">
                <ThreadSearchBar
                  query={search.searchQuery}
                  matchCount={search.matches.length}
                  activeMatchIndex={search.effectiveActiveMatchIndex}
                  focusNonce={search.searchFocusNonce}
                  loadedTurnCount={turns.length}
                  totalTurnCount={summary.totalTurnCount}
                  hasMoreHistory={summary.hasMoreHistory}
                  hasNewerHistory={summary.hasNewerHistory}
                  loadingOlder={summary.loadingOlder}
                  onLoadOlderHistory={projectionActions.loadOlderHistory}
                  onQueryChange={search.handleSearchQueryChange}
                  onNext={() => search.stepSearch(1)}
                  onPrev={() => search.stepSearch(-1)}
                  onClose={search.closeSearch}
                />
              </div>
            </div>
          </div>
        )}

        {summary.streamConnecting ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 py-8 text-muted-foreground">
            <AppSpinner className="size-4" />
            <span className="text-sm">{t("thread.connectingStream")}</span>
          </div>
        ) : rows.length > 0 ? (
          <ConversationTimeline
            threadId={threadId}
            rows={rows}
            isStreaming={actions.activity.activeTurnRunning}
            retryDisabled={actions.activity.retryDisabled}
            onRetryTurn={(turnId, prompt) =>
              void actions.handleRetryTurn(turnId, prompt)
            }
            latestTurnId={latestTurnId}
            latestTurnFailureRecovery={latestTurnFailureRecovery}
            searchQuery={search.searchOpen ? search.searchQuery : ""}
            matches={search.matches}
            activeMatchIndex={search.effectiveActiveMatchIndex}
            jumpNonce={search.searchJumpNonce}
            loadedTurnCount={turns.length}
            totalTurnCount={summary.totalTurnCount}
            hasMoreHistory={summary.hasMoreHistory}
            hasNewerHistory={summary.hasNewerHistory}
            loadingOlder={summary.loadingOlder}
            loadingNewer={summary.loadingNewer}
            historyError={summary.historyError}
            anchoredTurnId={summary.anchoredTurnId}
            anchorNonce={summary.anchorNonce}
            onClearAnchoredTurn={projectionActions.clearAnchoredTurn}
            onLoadOlderHistory={projectionActions.loadOlderHistory}
            onLoadNewerHistory={projectionActions.loadNewerHistory}
            onJumpToLatestHistory={projectionActions.jumpToLatestHistory}
            checkpointRestoreContext={checkpointRestoreContext}
            cancellingCompaction={actions.isCancellingCompaction}
            onCancelCompaction={() => void actions.handleCancelCompaction()}
            subagentControls={actions.subagentControls}
            forkContext={forkContext}
            executionPath={summary.resolvedExecutionPath}
            onOpenCodeComment={onOpenCodeComment}
            onEditAndResend={
              actions.activity.composerEditable
                ? handleEditAndResend
                : undefined
            }
          />
        ) : (
          <EmptyThreadOverview
            thread={projectedThread}
            providerLabel={summary.providerLabel}
          />
        )}
      </div>

      {actions.activity.showRecoveryBanner && pendingRecovery && (
        <ThreadRecoveryBanner
          recovery={pendingRecovery}
          workspaceMissing={summary.workspaceMissing}
          isConfirming={actions.isConfirmingRecovery}
          onConfirmContinue={() => void actions.handleConfirmRecovery()}
          onDismiss={() => dismissRecoveryTurn(pendingRecovery.turnId)}
        />
      )}
    </MarkdownWorkspaceContext.Provider>
  );
}

// Confirmation dialog protecting unsent composer drafts before loading a historical turn for edit-and-resend.
function EditAndResendConfirmDialog({
  open,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
      tone="warning"
      title={t("thread.editAndResendConfirmTitle")}
      description={t("thread.editAndResendConfirmDescription")}
      contentTestId="edit-resend-confirm-dialog"
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="edit-resend-confirm-cancel"
            onClick={onCancel}
          >
            {t("thread.editAndResendCancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="edit-resend-confirm-accept"
            onClick={onConfirm}
          >
            {t("thread.editAndResendConfirmAction")}
          </Button>
        </>
      }
    />
  );
}

// Derives recovery actions for the latest failed turn card from the active provider switcher state.
function buildLatestTurnFailureRecovery(params: {
  providerSwitcher: ReturnType<
    typeof useThreadProviderSwitch
  >["providerSwitcher"];
  effectiveInstanceId: string | null;
  projectedInstanceId: string | null;
  providerId: string;
  onOpenMarketplace: () => void;
}): TurnFailureRecoveryActions {
  const { providerSwitcher } = params;
  const alternateProviderOption =
    providerSwitcher && !providerSwitcher.disabled
      ? (providerSwitcher.options.find(
          (opt) => opt.instanceId !== providerSwitcher.currentInstanceId,
        ) ?? null)
      : null;
  return {
    instanceId:
      params.effectiveInstanceId ??
      params.projectedInstanceId ??
      params.providerId,
    canSwitchProvider: alternateProviderOption !== null,
    onSwitchProvider:
      alternateProviderOption && providerSwitcher
        ? () => providerSwitcher.onSelectInstance(alternateProviderOption)
        : undefined,
    onOpenMarketplace: params.onOpenMarketplace,
  };
}

// Picks the concise screen-reader announcement key for thread activity and pending interaction transitions.
function resolveThreadLiveStatusKey(params: {
  pendingKind: string | null;
  activeTurnRunning: boolean;
  latestTurnStatus: string | null;
}) {
  const { pendingKind, activeTurnRunning, latestTurnStatus } = params;
  if (pendingKind === "approval") return "thread.approvalCardTitle" as const;
  if (pendingKind !== null) return "thread.questionCardTitle" as const;
  if (activeTurnRunning) return "thread.statusRunningHint" as const;
  if (latestTurnStatus === "failed")
    return "thread.turnFailedFallback" as const;
  if (latestTurnStatus === "completed")
    return "thread.statusCompletedHint" as const;
  return null;
}

// Wraps ThreadBottomDock with active subagent capsule and composer wiring for ThreadView.
function ThreadViewBottomDock(params: {
  props: ThreadViewProps;
  summary: ReturnType<typeof useThreadProjectionState>["summary"];
  resolvedCapabilities: ReturnType<typeof resolveThreadComposerCapabilities>;
  providerSwitch: ReturnType<typeof useThreadProviderSwitch>;
  actions: ReturnType<typeof useThreadActions>;
  session: ReturnType<typeof useThreadComposerSession>;
  composerEditorRef: React.RefObject<ComposerEditorHandle | null>;
  isRebuildingWorktree: boolean;
  exitSettling: boolean;
  threadSubagents: ReturnType<typeof collectThreadSubagents>;
  dailyDriver: ReturnType<typeof useThreadDailyDriver>;
  hasPendingRecovery: boolean;
  onRebuildWorktree: () => Promise<void>;
  onOpenProviderSettings: () => void;
}) {
  const { props, summary, actions, threadSubagents } = params;
  return (
    <ThreadBottomDock
      threadId={props.thread.id}
      pendingRequests={summary.pendingRequests}
      snapshotHydrated={summary.snapshot !== null}
      executionPlan={summary.executionPlan}
      showExecutionPlanCapsule={Boolean(summary.executionPlan?.steps.length)}
      showComposerGitPill={
        !summary.isArchived &&
        !summary.workspaceMissing &&
        !summary.worktreeMissing &&
        props.workspace !== null &&
        (props.composerGitSlot ?? null) !== null
      }
      composerGitSlot={props.composerGitSlot ?? null}
      subagentsSlot={
        threadSubagents.length > 0 ? (
          <SubagentsStatusCapsule
            threadId={props.thread.id}
            entries={threadSubagents}
            controls={actions.subagentControls}
          />
        ) : null
      }
      activeTurn={summary.activeTurn}
      composerProps={buildThreadComposerProps({
        summary,
        resolvedCapabilities: params.resolvedCapabilities,
        providerSwitch: params.providerSwitch,
        actions,
        session: params.session,
        composerEditorRef: params.composerEditorRef,
        isRebuildingWorktree: params.isRebuildingWorktree,
        exitSettling: params.exitSettling,
        canRestoreArchived: Boolean(props.onRestoreThread),
        promptHistory: params.dailyDriver.promptHistory,
        followupQueue: params.dailyDriver.followupQueue,
        hasPendingRecovery: params.hasPendingRecovery,
        onRebuildWorktree: params.onRebuildWorktree,
        onOpenProviderSettings: params.onOpenProviderSettings,
      })}
    />
  );
}

// Builds the checkpoint restore eligibility descriptor for timeline rows.
function buildCheckpointRestoreContext(
  summary: ReturnType<typeof useThreadProjectionState>["summary"],
  hasPendingInteraction: boolean,
  writeLeaseBusy: boolean,
): CheckpointRestoreContext {
  return {
    isArchived: summary.isArchived,
    workspaceMissing: summary.workspaceMissing,
    worktreeMissing: summary.worktreeMissing,
    hasPendingInteraction,
    activeTurnStatus: summary.anyActiveTurn?.status ?? null,
    writeLeaseBusy,
  };
}

// Builds the optional workspace link context passed into thread timelines and Markdown renderers.
function buildThreadMarkdownWorkspaceContext(
  summary: ThreadProjectionSummary,
  isGitRepo: boolean,
): MarkdownWorkspaceContextValue | null {
  if (!summary.threadWorkspaceId || !summary.resolvedExecutionPath) {
    return null;
  }
  return {
    workspaceId: summary.threadWorkspaceId,
    worktreePath: summary.threadWorktreePath,
    rootKey: buildExecutionRootKey(
      summary.threadWorkspaceId,
      summary.threadWorktreePath,
    ),
    executionPath: summary.resolvedExecutionPath,
    isGitRepo,
  };
}

// Renders the screen-reader-only live status announcement for active turn and pending interaction states.
function ThreadLiveStatusRegion({
  pendingKind,
  activeTurnRunning,
  latestTurnStatus,
}: {
  pendingKind: string | null;
  activeTurnRunning: boolean;
  latestTurnStatus: string | null;
}) {
  const { t } = useTranslation();
  const key = resolveThreadLiveStatusKey({
    pendingKind,
    activeTurnRunning,
    latestTurnStatus,
  });
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="thread-live-status"
      className="sr-only"
    >
      {key ? t(key) : ""}
    </div>
  );
}

// Renders one active conversation thread with streaming projection, virtualized timeline, Mod+F search, and idempotent composer.
export function ThreadView(props: ThreadViewProps) {
  const { thread, workspace, writeLeaseBusy = false } = props;
  const { t } = useTranslation();
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);
  const openProviderSettings = useNavigationStore(
    (state) => state.openProviderSettings,
  );
  const projectionState = useThreadProjectionState(
    thread,
    workspace,
    props.onRebuildWorktree,
  );
  const { summary, pendingRecovery, dismissRecoveryTurn, exitSettling } =
    projectionState;
  const { projectedThread, snapshot, turns, pendingRequests, compactionState } =
    summary;
  const hasPendingInteraction = pendingRequests.length > 0;
  const pendingInteractionTurnId = pendingRequests[0]?.turnId ?? null;
  const rows = useMemo(
    () => buildTimelineRows(turns, pendingInteractionTurnId),
    [pendingInteractionTurnId, turns],
  );
  const driverCapabilitiesMap = useProviderCapabilitiesMap();
  const hasActiveWork =
    summary.anyActiveTurn !== null ||
    compactionState !== "idle" ||
    hasPendingInteraction;
  const providerSwitch = useThreadProviderSwitch({
    thread: projectedThread,
    isArchived: summary.isArchived,
    isInstanceDeleted: summary.isInstanceDeleted,
    switchBlockedByActivity: hasActiveWork,
  });
  const resolvedCapabilities = useMemo(
    () =>
      resolveThreadComposerCapabilities(
        projectedThread,
        snapshot,
        providerSwitch.draft,
        props.providerCapabilitiesByInstance,
        driverCapabilitiesMap,
      ),
    [
      driverCapabilitiesMap,
      projectedThread,
      props.providerCapabilitiesByInstance,
      providerSwitch.draft,
      snapshot,
    ],
  );
  const effectiveDeletedBlock =
    summary.isInstanceDeleted && !providerSwitch.draft;
  const session = useThreadComposerSession({
    threadId: thread.id,
    providerId: providerSwitch.effectiveProviderSettings.provider,
    capabilities: resolvedCapabilities,
    workspacePath: summary.resolvedExecutionPath,
    workspaceId: summary.threadWorkspaceId,
    worktreePath: summary.threadWorktreePath,
    composerEditorRef,
    isArchived: summary.isArchived,
    effectiveDeletedBlock,
    worktreeMissing: summary.worktreeMissing,
    exitSettling,
    hasPendingRequests: hasPendingInteraction,
  });
  const actions = useThreadActions(
    buildThreadActionsParams({
      threadId: thread.id,
      summary,
      providerSwitch,
      resolvedCapabilities,
      effectiveDeletedBlock,
      exitSettling,
      session,
      pendingRecovery,
      composerEditorRef,
      dismissRecoveryTurn,
      onRestoreThread: props.onRestoreThread,
    }),
  );
  const forkContext = useThreadForkContext({
    thread: projectedThread,
    turns,
    workspace,
    liveCapabilities: snapshot?.capabilities ?? null,
    hasActiveWork,
    hasActiveCompaction: compactionState !== "idle",
    hasPendingInteraction,
  });
  const search = useThreadSearch({
    rows,
    anchorNonce: summary.anchorNonce,
    hasPendingInteraction,
    activeTurnInterruptible: actions.activity.activeTurnInterruptible,
    onInterrupt: async () => {
      await actions.handleInterrupt();
    },
  });
  const checkpointRestoreContext = useMemo<CheckpointRestoreContext>(
    () =>
      buildCheckpointRestoreContext(
        summary,
        hasPendingInteraction,
        writeLeaseBusy,
      ),
    [hasPendingInteraction, summary, writeLeaseBusy],
  );
  const threadSubagents = useMemo(() => collectThreadSubagents(turns), [turns]);
  const dailyDriver = useThreadDailyDriver({
    threadId: thread.id,
    workspaceId: workspace?.id ?? thread.workspaceId ?? null,
    worktreePath: thread.worktreePath ?? null,
    turns,
    snapshotHydrated: snapshot !== null,
    activeTurnRunning: actions.activity.activeTurnRunning,
    canInterrupt: actions.activity.canInterrupt,
    isArchived: summary.isArchived,
    exitSettling,
    hasPendingRequests: hasPendingInteraction,
    hasPendingProviderSwitch: providerSwitch.draft !== null,
    hasUnsentDraft: session.hasUnsentDraft,
    composerEditorRef,
    onCompact: actions.handleCompact,
    onInterrupt: actions.handleInterrupt,
    onSendDirectPrompt: actions.handleSendDirectPrompt,
  });
  const streamError =
    projectionState.projection?.status === "error"
      ? (projectionState.projection.error ?? t("thread.streamErrorFallback"))
      : null;
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const latestTurnFailureRecovery = useMemo(
    () =>
      buildLatestTurnFailureRecovery({
        providerSwitcher: providerSwitch.providerSwitcher,
        effectiveInstanceId: providerSwitch.effectiveInstanceId ?? null,
        projectedInstanceId: projectedThread.instanceId ?? null,
        providerId: projectedThread.provider.provider,
        onOpenMarketplace: openProviderSettings,
      }),
    [
      openProviderSettings,
      projectedThread.instanceId,
      projectedThread.provider.provider,
      providerSwitch.effectiveInstanceId,
      providerSwitch.providerSwitcher,
    ],
  );
  return (
    <div
      data-thread-phase={actions.activity.phase}
      className="relative flex min-h-0 flex-1 flex-col"
    >
      <ThreadLiveStatusRegion
        pendingKind={pendingRequests[0]?.kind ?? null}
        activeTurnRunning={actions.activity.activeTurnRunning}
        latestTurnStatus={latestTurn?.status ?? null}
      />
      <ThreadStageContent
        threadId={thread.id}
        summary={summary}
        workspace={workspace}
        rows={rows}
        isRebuildingWorktree={projectionState.isRebuildingWorktree}
        rebuildWorktreeError={projectionState.rebuildWorktreeError}
        streamError={streamError}
        canStartRepairSwitch={providerSwitch.canStartRepairSwitch}
        onStartRepairSwitch={providerSwitch.startRepairSwitch}
        latestTurnId={latestTurn?.id ?? null}
        latestTurnFailureRecovery={latestTurnFailureRecovery}
        onRelocateWorkspace={props.onRelocateWorkspace}
        onRequestDeleteThread={props.onRequestDeleteThread}
        archivedBannerExtraActions={props.archivedBannerExtraActions}
        threadPullRequestsSlot={props.threadPullRequestsSlot ?? null}
        renderMissingWorktreeBanner={props.renderMissingWorktreeBanner}
        onRebuildWorktree={projectionState.handleRebuildWorktree}
        search={search}
        actions={actions}
        projectionActions={projectionState.projectionActions}
        checkpointRestoreContext={checkpointRestoreContext}
        forkContext={forkContext}
        handleEditAndResend={dailyDriver.handleEditAndResend}
        pendingRecovery={pendingRecovery}
        dismissRecoveryTurn={dismissRecoveryTurn}
        onOpenCodeComment={props.onOpenCodeComment}
      />
      <ThreadViewBottomDock
        props={props}
        summary={summary}
        resolvedCapabilities={resolvedCapabilities}
        providerSwitch={providerSwitch}
        actions={actions}
        session={session}
        composerEditorRef={composerEditorRef}
        isRebuildingWorktree={projectionState.isRebuildingWorktree}
        exitSettling={exitSettling}
        threadSubagents={threadSubagents}
        dailyDriver={dailyDriver}
        hasPendingRecovery={pendingRecovery !== null}
        onRebuildWorktree={projectionState.handleRebuildWorktree}
        onOpenProviderSettings={openProviderSettings}
      />
      <EditAndResendConfirmDialog
        open={dailyDriver.pendingEditAndResend !== null}
        onCancel={dailyDriver.cancelEditAndResend}
        onConfirm={dailyDriver.confirmEditAndResend}
      />
    </div>
  );
}
