/**
 * Active thread workbench stage backed by the read-only thread projection store.
 * Composes timeline virtualization, Mod+F search, banners, interaction dock, execution plan capsule, and composer.
 */

import type {
  ProviderCapabilities,
  Thread,
  ThreadSnapshot,
  Workspace,
} from "@pamu/contracts";
import { type ReactNode, type RefObject, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Spinner } from "@/components/ui/spinner";
import type { CheckpointRestoreContext } from "@/features/threads/checkpoints";
import {
  type ComposerEditorHandle,
  useProviderCapabilitiesMap,
} from "@/features/threads/composer";
import {
  type PendingProviderSwitchDraft,
  type ThreadProviderSwitchBinding,
  useThreadProviderSwitch,
} from "@/features/threads/provider-switch";
import { getDefaultDriverCapabilities } from "@/lib/providerDrivers";
import { useNavigationStore, useSettingsStore } from "@/state";
import { ArchivedThreadBanner } from "./ArchivedThreadBanner";
import { EmptyThreadOverview } from "./EmptyThreadOverview";
import { useThreadForkContext } from "./fork";
import { ProviderNoticeBanner } from "./ProviderNoticeBanner";
import { useThreadDailyDriver } from "./submission/followupQueue";
import type { ThreadFollowupQueueControls } from "./submission/followupQueueStore";
import type { findPendingThreadRecovery } from "./submission/recoveryModel";
import {
  type ThreadProjectionSummary,
  useThreadComposerSession,
  useThreadProjectionState,
} from "./submission/useThreadComposerSession";
import { ThreadBottomDock } from "./ThreadBottomDock";
import type { ThreadComposerAreaProps } from "./ThreadComposerArea";
import {
  ImportedThreadOriginBanner,
  ThreadRecoveryBanner,
  ThreadTopStatusAlerts,
} from "./ThreadRecoveryBanner";
import { ConversationTimeline } from "./timeline/ConversationTimeline";
import { ThreadSearchBar } from "./timeline/ThreadSearchBar";
import { buildTimelineRows } from "./timeline/timelineModel";
import {
  ActiveSubagentsCapsule,
  collectActiveSubagents,
} from "./turn/ActiveSubagentsCapsule";
import { useThreadActions } from "./useThreadActions";
import { useThreadSearch } from "./useThreadSearch";

export interface MissingWorktreeBannerRenderParams {
  thread: Thread;
  rebuilding: boolean;
  rebuildError: string | null;
  onRebuild: () => void;
}

export interface ComposerExtensionsRenderParams {
  workspaceId: string | null;
  worktreePath: string | null;
  providerInstanceId: string;
  providerDriver: string;
  disabled: boolean;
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
  /** Optional render callback for the extensions popover trigger inside the composer toolbar. */
  renderComposerExtensions?: (
    params: ComposerExtensionsRenderParams,
  ) => ReactNode;
  /** Optional callback executing managed worktree rebuild recovery from its preserved local branch. */
  onRebuildWorktree?: (
    threadId: string,
  ) => Promise<{ ok: true } | { ok: false; errorMessage: string }>;
  /** Optional render callback for the missing-worktree recovery banner above the timeline. */
  renderMissingWorktreeBanner?: (
    params: MissingWorktreeBannerRenderParams,
  ) => ReactNode;
}

// Resolves the provider instance identifier that should receive persisted execution defaults for a thread.
export function resolveThreadExecutionInstanceId(thread: Thread): string {
  return thread.instanceId ?? thread.provider.provider;
}

// Resolves thread composer capabilities, prioritizing the staged switch target over the bound thread.
export function resolveThreadComposerCapabilities(
  thread: Thread,
  snapshot: ThreadSnapshot | null,
  pendingSwitchDraft?: Pick<
    PendingProviderSwitchDraft,
    "targetInstanceId" | "targetProvider"
  > | null,
  instanceCapabilities?: Readonly<Record<string, ProviderCapabilities>>,
  driverCapabilities?: Readonly<Record<string, ProviderCapabilities>>,
): ProviderCapabilities {
  if (pendingSwitchDraft) {
    return (
      instanceCapabilities?.[pendingSwitchDraft.targetInstanceId] ??
      driverCapabilities?.[pendingSwitchDraft.targetProvider] ??
      getDefaultDriverCapabilities(pendingSwitchDraft.targetProvider)
    );
  }
  const boundInstanceId = resolveThreadExecutionInstanceId(thread);
  return (
    snapshot?.capabilities ??
    instanceCapabilities?.[boundInstanceId] ??
    driverCapabilities?.[thread.provider.provider] ??
    getDefaultDriverCapabilities(thread.provider.provider)
  );
}

// Assembles `ThreadComposerAreaProps` from resolved thread projection, session, switch, and action bindings.
function buildThreadComposerProps(params: {
  summary: ThreadProjectionSummary;
  resolvedCapabilities: ProviderCapabilities;
  providerSwitch: ThreadProviderSwitchBinding;
  actions: ReturnType<typeof useThreadActions>;
  session: ReturnType<typeof useThreadComposerSession>;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  isRebuildingWorktree: boolean;
  exitSettling: boolean;
  canRestoreArchived: boolean;
  promptHistory: readonly string[];
  followupQueue: ThreadFollowupQueueControls;
  hasPendingRecovery: boolean;
  onRebuildWorktree: () => Promise<void>;
  onOpenProviderSettings: (instanceId: string) => void;
  renderComposerExtensions?: (
    params: ComposerExtensionsRenderParams,
  ) => ReactNode;
}): ThreadComposerAreaProps {
  const {
    summary,
    resolvedCapabilities,
    providerSwitch,
    actions,
    session,
    composerEditorRef,
    isRebuildingWorktree,
    exitSettling,
    canRestoreArchived,
    promptHistory,
    followupQueue,
    hasPendingRecovery,
    onRebuildWorktree,
    onOpenProviderSettings,
    renderComposerExtensions,
  } = params;
  const { projectedThread, turns, pendingRequests } = summary;

  return {
    thread: projectedThread,
    workspacePath: summary.resolvedExecutionPath,
    workspaceId: summary.threadWorkspaceId,
    worktreePath: summary.threadWorktreePath,
    providerLabel: providerSwitch.effectiveProviderLabel,
    providerCapabilities: resolvedCapabilities,
    providerSwitch,
    sourceProviderLabel: summary.providerLabel,
    activity: actions.activity,
    isRestoringArchive: actions.isRestoringArchive,
    isRebuildingWorktree,
    canRebuildWorktree: summary.canRebuildWorktree,
    exitSettling,
    isSubmitting:
      actions.isSubmitting || Boolean(providerSwitch.draft?.committing),
    permissionModeUpdating: actions.isUpdatingPermissionMode,
    executionSettingsUpdating: actions.isUpdatingExecutionSettings,
    draft: session.editingQueuedSession
      ? session.editingQueuedSession.draftText
      : session.draft,
    richDraft: session.editingQueuedSession
      ? session.editingQueuedSession.draftRichDraft
      : session.richDraft,
    draftTruncated: session.draftTruncated,
    draftError: session.draftError,
    sendError: session.sendError,
    attachments: session.attachments,
    canRestoreArchived,
    composerEditorRef,
    onRestoreArchived: () => void actions.handleRestoreArchived(),
    onRebuildWorktree: () => void onRebuildWorktree(),
    onOpenProviderSettings: () =>
      onOpenProviderSettings(providerSwitch.effectiveInstanceId),
    onPermissionModeChange: (mode) =>
      void actions.handleChangePermissionMode(mode),
    onExecutionSettingsChange: (next) => {
      if (!providerSwitch.handleExecutionSettingsOverride(next)) {
        void actions.handleChangeExecutionSettings(next);
      }
    },
    onDraftChange: (change) =>
      session.applyDraftChange(change, actions.submitGuard.onDraftChanged),
    onDismissDraftTruncated: session.dismissDraftTruncated,
    onDismissDraftError: session.dismissDraftError,
    onFlushDraft: session.flushDraft,
    onDismissSendError: session.dismissSendError,
    onInterrupt: () => void actions.handleInterrupt(),
    onSend: () =>
      void providerSwitch.runWithCommittedSwitch(actions.handleSend),
    hasCompletedTurns: summary.hasCompletedTurns,
    compactionState: summary.compactionState,
    compactionBusy: actions.isCompacting || actions.isCancellingCompaction,
    onCompact: () => void actions.handleCompact(),
    onCancelCompaction: () => void actions.handleCancelCompaction(),
    latestTurn: turns[turns.length - 1] ?? null,
    onRetryTurn: (turnId, prompt) =>
      void actions.handleRetryTurn(turnId, prompt),
    onOpenFullUsageStats: () =>
      useNavigationStore.getState().openUsageSettings("app-usage"),
    promptHistory,
    followupQueue,
    hasPendingInteraction: pendingRequests.length > 0,
    workspaceMissing: summary.workspaceMissing,
    hasPendingRecovery,
    isConfirmingRecovery: actions.isConfirmingRecovery,
    extensionsControl: renderComposerExtensions?.({
      workspaceId: summary.threadWorkspaceId,
      worktreePath: summary.threadWorktreePath,
      providerInstanceId: providerSwitch.draft
        ? providerSwitch.effectiveInstanceId
        : (projectedThread.provider.instanceId ??
          projectedThread.provider.provider),
      providerDriver: providerSwitch.effectiveProviderSettings.provider,
      disabled: actions.activity.composerPlusDisabled,
    }),
  };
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
  handleEditAndResend: (prompt: string) => void;
  pendingRecovery: ReturnType<typeof findPendingThreadRecovery>;
  dismissRecoveryTurn: (turnId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { projectedThread, turns } = summary;

  return (
    <>
      {search.searchOpen && (
        <div className="pointer-events-none absolute top-2 right-6 z-20 flex justify-end">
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
      )}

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

      {projectedThread.importedFromNative && (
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

      {summary.streamConnecting ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 py-8 text-muted-foreground">
          <Spinner className="size-4" />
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
          onEditAndResend={
            actions.activity.composerEditable ? handleEditAndResend : undefined
          }
        />
      ) : (
        <EmptyThreadOverview
          thread={projectedThread}
          providerLabel={summary.providerLabel}
        />
      )}

      {actions.activity.showRecoveryBanner && pendingRecovery && (
        <ThreadRecoveryBanner
          recovery={pendingRecovery}
          workspaceMissing={summary.workspaceMissing}
          isConfirming={actions.isConfirmingRecovery}
          onConfirmContinue={() => void actions.handleConfirmRecovery()}
          onDismiss={() => dismissRecoveryTurn(pendingRecovery.turnId)}
        />
      )}
    </>
  );
}

// Assembles the `useThreadActions` argument object from derived thread projection, switch, and session state.
function buildThreadActionsParams(params: {
  threadId: string;
  summary: ThreadProjectionSummary;
  providerSwitch: ThreadProviderSwitchBinding;
  resolvedCapabilities: ProviderCapabilities;
  effectiveDeletedBlock: boolean;
  exitSettling: boolean;
  session: ReturnType<typeof useThreadComposerSession>;
  pendingRecovery: ReturnType<typeof findPendingThreadRecovery>;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  dismissRecoveryTurn: (turnId: string) => void;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
}) {
  const {
    threadId,
    summary,
    providerSwitch,
    resolvedCapabilities,
    effectiveDeletedBlock,
    exitSettling,
    session,
    pendingRecovery,
    composerEditorRef,
    dismissRecoveryTurn,
    onRestoreThread,
  } = params;
  const { projectedThread, pendingRequests } = summary;
  return {
    threadId,
    projectedThreadId: projectedThread.id,
    workspacePath: summary.resolvedExecutionPath,
    workspaceId: summary.threadWorkspaceId,
    worktreePath: summary.threadWorktreePath,
    instanceId: providerSwitch.draft
      ? providerSwitch.effectiveInstanceId
      : resolveThreadExecutionInstanceId(projectedThread),
    permissionMode: projectedThread.permissionMode,
    modelId: providerSwitch.effectiveModelId,
    reasoningEffort: providerSwitch.effectiveReasoningEffort,
    activeTurn: summary.activeTurn,
    latestTurnId: summary.latestTurnId,
    isArchived: summary.isArchived,
    isInstanceDeleted: effectiveDeletedBlock,
    hasPendingInteraction: pendingRequests.length > 0,
    workspaceMissing: summary.workspaceMissing,
    worktreeMissing: summary.worktreeMissing,
    exitSettling,
    hasSubmitContent: session.hasSubmitContent,
    attachmentsCanSubmit: session.attachments.guard.canSubmit,
    hasAttachmentsPendingOrReady: session.attachments.items.length > 0,
    compactSupported: resolvedCapabilities.compact,
    subagentCancelSupported: resolvedCapabilities.subagentCancel,
    hasCompletedTurns: summary.hasCompletedTurns,
    readReadyAttachments: session.readReadyAttachments,
    onClearSubmittedAttachments: session.attachments.clearSubmittedAttachments,
    pendingRecovery,
    composerEditorRef,
    dismissRecoveryTurn,
    onRestoreThread,
  };
}

// Renders one active conversation thread with streaming projection, virtualized timeline, Mod+F search, and idempotent composer.
export function ThreadView(props: ThreadViewProps) {
  const { thread, workspace, writeLeaseBusy = false } = props;
  const { t } = useTranslation();
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);
  const openProviderSettings = useSettingsStore(
    (state) => state.openProviderSettings,
  );
  const {
    exitSettling,
    dismissRecoveryTurn,
    projection,
    summary,
    pendingRecovery,
    projectionActions,
    isRebuildingWorktree,
    rebuildWorktreeError,
    handleRebuildWorktree,
  } = useThreadProjectionState(thread, workspace, props.onRebuildWorktree);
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
  });
  const search = useThreadSearch({
    rows,
    anchorNonce: summary.anchorNonce,
    hasPendingInteraction,
    activeTurnInterruptible: actions.activity.activeTurnInterruptible,
    onInterrupt: actions.handleInterrupt,
  });
  const checkpointRestoreContext = useMemo<CheckpointRestoreContext>(
    () => ({
      isArchived: summary.isArchived,
      workspaceMissing: summary.workspaceMissing,
      worktreeMissing: summary.worktreeMissing,
      hasPendingInteraction,
      activeTurnStatus: summary.anyActiveTurn?.status ?? null,
      writeLeaseBusy,
    }),
    [
      hasPendingInteraction,
      summary.anyActiveTurn?.status,
      summary.isArchived,
      summary.workspaceMissing,
      summary.worktreeMissing,
      writeLeaseBusy,
    ],
  );
  const activeSubagents = useMemo(() => collectActiveSubagents(turns), [turns]);
  const { promptHistory, followupQueue, handleEditAndResend } =
    useThreadDailyDriver({
      threadId: thread.id,
      turns,
      snapshotHydrated: snapshot !== null,
      activeTurnRunning: actions.activity.activeTurnRunning,
      isArchived: summary.isArchived,
      exitSettling,
      hasPendingRequests: hasPendingInteraction,
      hasPendingProviderSwitch: providerSwitch.draft !== null,
      hasUnsentDraft: session.hasUnsentDraft,
      composerEditorRef,
      onCompact: actions.handleCompact,
      onSendDirectPrompt: actions.handleSendDirectPrompt,
    });
  const streamError =
    projection?.status === "error"
      ? (projection.error ?? t("thread.streamErrorFallback"))
      : null;

  return (
    <div
      data-thread-phase={actions.activity.phase}
      className="relative flex min-h-0 flex-1 flex-col"
    >
      <ThreadStageContent
        threadId={thread.id}
        summary={summary}
        workspace={workspace}
        rows={rows}
        isRebuildingWorktree={isRebuildingWorktree}
        rebuildWorktreeError={rebuildWorktreeError}
        streamError={streamError}
        canStartRepairSwitch={providerSwitch.canStartRepairSwitch}
        onStartRepairSwitch={providerSwitch.startRepairSwitch}
        onRelocateWorkspace={props.onRelocateWorkspace}
        onRequestDeleteThread={props.onRequestDeleteThread}
        archivedBannerExtraActions={props.archivedBannerExtraActions}
        threadPullRequestsSlot={props.threadPullRequestsSlot ?? null}
        renderMissingWorktreeBanner={props.renderMissingWorktreeBanner}
        onRebuildWorktree={handleRebuildWorktree}
        search={search}
        actions={actions}
        projectionActions={projectionActions}
        checkpointRestoreContext={checkpointRestoreContext}
        forkContext={forkContext}
        handleEditAndResend={handleEditAndResend}
        pendingRecovery={pendingRecovery}
        dismissRecoveryTurn={dismissRecoveryTurn}
      />

      <ThreadBottomDock
        threadId={thread.id}
        pendingRequests={pendingRequests}
        snapshotHydrated={snapshot !== null}
        executionPlan={summary.executionPlan}
        showExecutionPlanCapsule={Boolean(summary.executionPlan?.steps.length)}
        showComposerGitPill={
          !summary.isArchived &&
          !summary.workspaceMissing &&
          !summary.worktreeMissing &&
          workspace !== null &&
          (props.composerGitSlot ?? null) !== null
        }
        composerGitSlot={props.composerGitSlot ?? null}
        activeSubagentsSlot={
          activeSubagents.length > 0 ? (
            <ActiveSubagentsCapsule
              threadId={thread.id}
              entries={activeSubagents}
              controls={actions.subagentControls}
            />
          ) : null
        }
        activeTurn={summary.activeTurn}
        pendingSwitchDraft={providerSwitch.draft}
        sourceProviderLabel={summary.providerLabel}
        composerProps={buildThreadComposerProps({
          summary,
          resolvedCapabilities,
          providerSwitch,
          actions,
          session,
          composerEditorRef,
          isRebuildingWorktree,
          exitSettling,
          canRestoreArchived: Boolean(props.onRestoreThread),
          promptHistory,
          followupQueue,
          hasPendingRecovery: pendingRecovery !== null,
          onRebuildWorktree: handleRebuildWorktree,
          onOpenProviderSettings: openProviderSettings,
          renderComposerExtensions: props.renderComposerExtensions,
        })}
      />
    </div>
  );
}
