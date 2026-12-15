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
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  getActiveCompactionTurn,
  getActiveStandardTurn,
  getActiveTurn,
  threadProjectionStore,
  useThreadProjection,
} from "@/agent/projection";
import { Spinner } from "@/components/ui/spinner";
import type { CheckpointRestoreContext } from "@/features/threads/checkpoints";
import {
  type ComposerCompactionState,
  type ComposerEditorHandle,
  QueuedTurnBanner,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
  useComposerAttachments,
  useProviderCapabilitiesMap,
} from "@/features/threads/composer";
import {
  PendingHandoffPreviewDivider,
  type PendingProviderSwitchDraft,
  useThreadProviderSwitch,
} from "@/features/threads/provider-switch";
import {
  canRebuildMissingWorktree,
  isThreadWorktreeMissing,
  normalizeWorktreePath,
  resolveThreadExecutionPath,
} from "@/lib/executionRoot";
import { getDefaultDriverCapabilities } from "@/lib/providerDrivers";
import { providerDisplayLabel } from "@/lib/providerLabel";
import {
  useDraftStore,
  useLifecycleStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { ArchivedThreadBanner } from "./ArchivedThreadBanner";
import { EmptyThreadOverview } from "./EmptyThreadOverview";
import { useThreadForkContext } from "./fork";
import { InteractionDock } from "./interactions/InteractionDock";
import { ProviderNoticeBanner } from "./ProviderNoticeBanner";
import { useThreadDailyDriver } from "./submission/followupQueue";
import {
  followupEditAttachmentScope,
  useFollowupQueueStore,
} from "./submission/followupQueueStore";
import { findPendingThreadRecovery } from "./submission/recoveryModel";
import { isThreadComposerAttachmentsDisabled } from "./submission/threadActivityModel";
import { ThreadComposerArea } from "./ThreadComposerArea";
import {
  ImportedThreadOriginBanner,
  ThreadRecoveryBanner,
  ThreadTopStatusAlerts,
} from "./ThreadRecoveryBanner";
import { ConversationTimeline } from "./timeline/ConversationTimeline";
import { ThreadSearchBar } from "./timeline/ThreadSearchBar";
import { buildTimelineRows } from "./timeline/timelineModel";
import { ExecutionPlanCapsule } from "./turn/ExecutionPlanCapsule";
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

// Renders one active conversation thread with streaming projection, virtualized timeline, Mod+F search, and idempotent composer.
export function ThreadView({
  thread,
  workspace,
  providerCapabilitiesByInstance,
  onRelocateWorkspace,
  onRestoreThread,
  onRequestDeleteThread,
  archivedBannerExtraActions,
  writeLeaseBusy = false,
  composerGitSlot = null,
  threadPullRequestsSlot = null,
  renderComposerExtensions,
  onRebuildWorktree,
  renderMissingWorktreeBanner,
}: ThreadViewProps) {
  const { t, i18n } = useTranslation();
  const draft = useDraftStore((state) => state.threadDrafts[thread.id] ?? "");
  const richDraft = useDraftStore(
    (state) => state.threadRichDrafts[thread.id] ?? null,
  );
  const draftTruncated = useDraftStore((state) =>
    Boolean(state.threadDraftTruncated[thread.id]),
  );
  const draftError = useDraftStore(
    (state) => state.threadDraftErrors[thread.id] ?? null,
  );
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);
  const setThreadDraft = useDraftStore((state) => state.setThreadDraft);
  const clearThreadDraftError = useDraftStore(
    (state) => state.clearThreadDraftError,
  );
  const dismissThreadDraftTruncated = useDraftStore(
    (state) => state.dismissThreadDraftTruncated,
  );
  const sendError = useDraftStore(
    (state) => state.threadSendErrors[thread.id] ?? null,
  );
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);

  useEffect(() => {
    void useDraftStore.getState().hydrateThreadDraft(thread.id);
    return () => {
      void useDraftStore.getState().flushThreadDraft(thread.id);
    };
  }, [thread.id]);

  const openProviderSettings = useSettingsStore(
    (state) => state.openProviderSettings,
  );
  const exitSettling = useLifecycleStore((state) => state.exitSettling);
  const reconciledTurns = useLifecycleStore((state) => state.reconciledTurns);
  const dismissedRecoveryTurnIds = useLifecycleStore(
    (state) => state.dismissedRecoveryTurnIds,
  );
  const dismissRecoveryTurn = useLifecycleStore(
    (state) => state.dismissRecoveryTurn,
  );

  const projection = useThreadProjection(thread.id);
  const snapshot = projection?.snapshot ?? null;
  const projectedThread = snapshot?.thread ?? thread;
  const isArchived = projectedThread.archivedAt !== null;
  const isInstanceDeleted = projectedThread.instanceDeleted;
  const turns = snapshot?.turns ?? [];
  const totalTurnCount = snapshot?.totalTurnCount ?? turns.length;
  const hasMoreHistory = snapshot?.hasMoreHistory ?? false;
  const hasNewerHistory = projection?.hasNewerHistory ?? false;
  const loadingOlder = projection?.loadingOlder ?? false;
  const loadingNewer = projection?.loadingNewer ?? false;
  const historyError = projection?.historyError ?? null;
  const anchoredTurnId = projection?.anchoredTurnId ?? null;
  const anchorNonce = projection?.anchorNonce ?? 0;
  const pendingRequests = snapshot?.requests ?? [];
  const executionPlan = snapshot?.plan ?? null;
  const activeTurn = getActiveStandardTurn(snapshot);
  const activeCompactionTurn = getActiveCompactionTurn(snapshot);
  const anyActiveTurn = getActiveTurn(snapshot);
  const hasInlineRunningCompaction =
    activeTurn?.items.some(
      (item) =>
        item.kind === "compaction" &&
        (item.status === "running" || item.status === "queued"),
    ) ?? false;
  const compactionState: ComposerCompactionState =
    activeCompactionTurn?.status === "queued"
      ? "queued"
      : activeCompactionTurn !== null || hasInlineRunningCompaction
        ? "running"
        : "idle";
  const hasCompletedTurns =
    turns.some(
      (item) => item.kind !== "compaction" && item.status === "completed",
    ) ||
    (hasMoreHistory && totalTurnCount > 0);
  const latestTurnId = turns[turns.length - 1]?.id ?? null;

  const providerLabel =
    projectedThread.instanceDisplayName?.trim() ||
    providerDisplayLabel(projectedThread.provider.provider);
  const workspaceMissing = workspace !== null && !workspace.available;
  const worktreeMissing =
    !workspaceMissing && isThreadWorktreeMissing(projectedThread);
  const canRebuildWorktree =
    worktreeMissing && canRebuildMissingWorktree(projectedThread);
  const [isRebuildingWorktree, setIsRebuildingWorktree] = useState(false);
  const [rebuildWorktreeError, setRebuildWorktreeError] = useState<
    string | null
  >(null);

  useEffect(() => {
    if (!worktreeMissing) {
      setRebuildWorktreeError(null);
    }
  }, [worktreeMissing]);

  // Explicitly rebuilds the thread's missing managed Worktree from its preserved local branch.
  const handleRebuildWorktree = useCallback(async () => {
    if (isRebuildingWorktree || !canRebuildWorktree || !onRebuildWorktree) {
      return;
    }
    setIsRebuildingWorktree(true);
    setRebuildWorktreeError(null);
    try {
      const outcome = await onRebuildWorktree(projectedThread.id);
      if (!outcome.ok) {
        setRebuildWorktreeError(outcome.errorMessage);
      }
    } finally {
      setIsRebuildingWorktree(false);
    }
  }, [
    canRebuildWorktree,
    isRebuildingWorktree,
    onRebuildWorktree,
    projectedThread.id,
  ]);
  const pendingInteractionTurnId = pendingRequests[0]?.turnId ?? null;
  const rows = useMemo(
    () => buildTimelineRows(turns, pendingInteractionTurnId),
    [pendingInteractionTurnId, turns],
  );
  const pendingRecovery = useMemo(
    () =>
      findPendingThreadRecovery({
        snapshot,
        reconciledTurns,
        dismissedTurnIds: dismissedRecoveryTurnIds,
      }),
    [dismissedRecoveryTurnIds, reconciledTurns, snapshot],
  );

  const threadWorktreePath = normalizeWorktreePath(
    projectedThread.worktreePath,
  );
  const threadWorkspaceId =
    workspace?.id ?? projectedThread.workspaceId ?? null;
  const resolvedExecutionPath = resolveThreadExecutionPath(
    projectedThread,
    workspace,
  );
  const effectiveInstanceId = resolveThreadExecutionInstanceId(projectedThread);
  const driverCapabilitiesMap = useProviderCapabilitiesMap();
  const providerSwitch = useThreadProviderSwitch({
    thread: projectedThread,
    isArchived,
    isInstanceDeleted,
    switchBlockedByActivity:
      anyActiveTurn !== null ||
      compactionState !== "idle" ||
      pendingRequests.length > 0,
  });
  const resolvedCapabilities = useMemo(
    () =>
      resolveThreadComposerCapabilities(
        projectedThread,
        snapshot,
        providerSwitch.draft,
        providerCapabilitiesByInstance,
        driverCapabilitiesMap,
      ),
    [
      driverCapabilitiesMap,
      projectedThread,
      providerCapabilitiesByInstance,
      providerSwitch.draft,
      snapshot,
    ],
  );
  const editingQueuedSession = useFollowupQueueStore(
    (state) => state.editingByThread[thread.id] ?? null,
  );
  const realUnsentAttachmentCount = useComposerAttachmentStore(
    (state) => state.scopes[thread.id]?.length ?? 0,
  );
  const effectiveDeletedBlock = isInstanceDeleted && !providerSwitch.draft;
  const activeAttachmentScope = editingQueuedSession
    ? followupEditAttachmentScope(thread.id)
    : thread.id;
  const attachments = useComposerAttachments({
    scopeKey: activeAttachmentScope,
    providerId: providerSwitch.effectiveProviderSettings.provider,
    capabilities: resolvedCapabilities,
    workspacePath: resolvedExecutionPath,
    workspaceId: threadWorkspaceId,
    worktreePath: threadWorktreePath,
    editorRef: composerEditorRef,
    disabled: isThreadComposerAttachmentsDisabled({
      isArchived,
      isInstanceDeleted: effectiveDeletedBlock,
      worktreeMissing,
      exitSettling,
    }),
    // Keep in-workspace `@` reference drops enabled while streaming (consistent with typing and File Explorer insertion).
    allowWorkspaceDrops:
      !isArchived &&
      !effectiveDeletedBlock &&
      !worktreeMissing &&
      !exitSettling &&
      pendingRequests.length === 0,
  });

  const readReadyAttachments = useCallback(() => {
    const items = useComposerAttachmentStore.getState().scopes[thread.id] ?? [];
    return toTurnAttachmentMetas(items);
  }, [thread.id]);

  const hasSubmitContent =
    draft.trim().length > 0 ||
    (richDraft?.references.length ?? 0) > 0 ||
    attachments.readyMetas.length > 0;

  const actions = useThreadActions({
    threadId: thread.id,
    projectedThreadId: projectedThread.id,
    workspacePath: resolvedExecutionPath,
    workspaceId: threadWorkspaceId,
    worktreePath: threadWorktreePath,
    instanceId: providerSwitch.draft
      ? providerSwitch.effectiveInstanceId
      : effectiveInstanceId,
    permissionMode: projectedThread.permissionMode,
    modelId: providerSwitch.effectiveModelId,
    reasoningEffort: providerSwitch.effectiveReasoningEffort,
    activeTurn,
    latestTurnId,
    isArchived,
    isInstanceDeleted: effectiveDeletedBlock,
    hasPendingInteraction: pendingRequests.length > 0,
    workspaceMissing,
    worktreeMissing,
    exitSettling,
    hasSubmitContent,
    attachmentsCanSubmit: attachments.guard.canSubmit,
    hasAttachmentsPendingOrReady: attachments.items.length > 0,
    compactSupported: resolvedCapabilities.compact,
    subagentCancelSupported: resolvedCapabilities.subagentCancel,
    hasCompletedTurns,
    readReadyAttachments,
    onClearSubmittedAttachments: attachments.clearSubmittedAttachments,
    pendingRecovery,
    composerEditorRef,
    dismissRecoveryTurn,
    onRestoreThread,
  });

  const { activity } = actions;

  const forkContext = useThreadForkContext({
    thread: projectedThread,
    turns,
    workspace,
    liveCapabilities: snapshot?.capabilities ?? null,
    hasActiveWork:
      anyActiveTurn !== null ||
      compactionState !== "idle" ||
      pendingRequests.length > 0,
  });

  const search = useThreadSearch({
    rows,
    anchorNonce,
    hasPendingInteraction: pendingRequests.length > 0,
    activeTurnInterruptible: activity.activeTurnInterruptible,
    onInterrupt: actions.handleInterrupt,
  });

  const projectionActions = useMemo(
    () => ({
      clearAnchoredTurn: () =>
        threadProjectionStore.getState().clearAnchoredTurn(thread.id),
      loadOlderHistory: () =>
        void threadProjectionStore.getState().loadOlderHistory(thread.id),
      loadNewerHistory: () =>
        void threadProjectionStore.getState().loadNewerHistory(thread.id),
      jumpToLatestHistory: () =>
        void threadProjectionStore.getState().jumpToLatestHistory(thread.id),
    }),
    [thread.id],
  );

  const streamConnecting =
    projection === null ||
    (projection.status === "connecting" && snapshot === null);
  const streamError =
    projection?.status === "error"
      ? (projection.error ?? t("thread.streamErrorFallback"))
      : null;

  const checkpointRestoreContext = useMemo<CheckpointRestoreContext>(
    () => ({
      isArchived,
      workspaceMissing,
      worktreeMissing,
      hasPendingInteraction: pendingRequests.length > 0,
      activeTurnStatus: anyActiveTurn?.status ?? null,
      writeLeaseBusy,
    }),
    [
      anyActiveTurn?.status,
      isArchived,
      pendingRequests.length,
      workspaceMissing,
      worktreeMissing,
      writeLeaseBusy,
    ],
  );
  const showComposerGitPill =
    !isArchived &&
    !workspaceMissing &&
    !worktreeMissing &&
    workspace !== null &&
    composerGitSlot !== null;
  const showExecutionPlanCapsule =
    executionPlan !== null && executionPlan.steps.length > 0;
  const hasUnsentDraft =
    draft.trim().length > 0 ||
    (richDraft?.references.length ?? 0) > 0 ||
    realUnsentAttachmentCount > 0;
  const { promptHistory, followupQueue, handleEditAndResend } =
    useThreadDailyDriver({
      threadId: thread.id,
      turns,
      snapshotHydrated: snapshot !== null,
      activeTurnRunning: activity.activeTurnRunning,
      isArchived,
      exitSettling,
      hasPendingRequests: pendingRequests.length > 0,
      hasPendingProviderSwitch: providerSwitch.draft !== null,
      hasUnsentDraft,
      composerEditorRef,
      onCompact: actions.handleCompact,
      onSendDirectPrompt: actions.handleSendDirectPrompt,
    });

  return (
    <div
      data-thread-phase={activity.phase}
      className="relative flex min-h-0 flex-1 flex-col"
    >
      {search.searchOpen && (
        <div className="pointer-events-none absolute top-2 right-6 z-20 flex justify-end">
          <div className="pointer-events-auto">
            <ThreadSearchBar
              query={search.searchQuery}
              matchCount={search.matches.length}
              activeMatchIndex={search.effectiveActiveMatchIndex}
              focusNonce={search.searchFocusNonce}
              loadedTurnCount={turns.length}
              totalTurnCount={totalTurnCount}
              hasMoreHistory={hasMoreHistory}
              hasNewerHistory={hasNewerHistory}
              loadingOlder={loadingOlder}
              onLoadOlderHistory={projectionActions.loadOlderHistory}
              onQueryChange={search.handleSearchQueryChange}
              onNext={() => search.stepSearch(1)}
              onPrev={() => search.stepSearch(-1)}
              onClose={search.closeSearch}
            />
          </div>
        </div>
      )}

      {isArchived && (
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
          providerLabel={providerLabel}
        />
      )}

      <ThreadTopStatusAlerts
        isInstanceDeleted={isInstanceDeleted}
        providerLabel={providerLabel}
        canStartRepairSwitch={providerSwitch.canStartRepairSwitch}
        onStartRepairSwitch={providerSwitch.startRepairSwitch}
        workspaceMissing={workspaceMissing}
        workspace={workspace}
        onRelocateWorkspace={(id) => void onRelocateWorkspace(id)}
        missingWorktreeBanner={
          worktreeMissing
            ? renderMissingWorktreeBanner?.({
                thread: projectedThread,
                rebuilding: isRebuildingWorktree,
                rebuildError: rebuildWorktreeError,
                onRebuild: () => void handleRebuildWorktree(),
              })
            : null
        }
        streamError={streamError}
        onRetryStream={() =>
          void threadProjectionStore.getState().retryActiveSubscription()
        }
      />

      <ProviderNoticeBanner threadId={thread.id} notices={snapshot?.notices} />

      {threadPullRequestsSlot}

      {streamConnecting ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 py-8 text-muted-foreground">
          <Spinner className="size-4" />
          <span className="text-sm">{t("thread.connectingStream")}</span>
        </div>
      ) : rows.length > 0 ? (
        <ConversationTimeline
          threadId={thread.id}
          rows={rows}
          isStreaming={activity.activeTurnRunning}
          retryDisabled={activity.retryDisabled}
          onRetryTurn={(turnId, prompt) =>
            void actions.handleRetryTurn(turnId, prompt)
          }
          searchQuery={search.searchOpen ? search.searchQuery : ""}
          matches={search.matches}
          activeMatchIndex={search.effectiveActiveMatchIndex}
          jumpNonce={search.searchJumpNonce}
          loadedTurnCount={turns.length}
          totalTurnCount={totalTurnCount}
          hasMoreHistory={hasMoreHistory}
          hasNewerHistory={hasNewerHistory}
          loadingOlder={loadingOlder}
          loadingNewer={loadingNewer}
          historyError={historyError}
          anchoredTurnId={anchoredTurnId}
          anchorNonce={anchorNonce}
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
            activity.composerEditable ? handleEditAndResend : undefined
          }
        />
      ) : (
        <EmptyThreadOverview
          thread={projectedThread}
          providerLabel={providerLabel}
        />
      )}

      {activity.showRecoveryBanner && pendingRecovery && (
        <ThreadRecoveryBanner
          recovery={pendingRecovery}
          workspaceMissing={workspaceMissing}
          isConfirming={actions.isConfirmingRecovery}
          onConfirmContinue={() => void actions.handleConfirmRecovery()}
          onDismiss={() => dismissRecoveryTurn(pendingRecovery.turnId)}
        />
      )}

      {activity.showInteractionDock && (
        <InteractionDock
          threadId={thread.id}
          requests={pendingRequests}
          snapshotHydrated={snapshot !== null}
        />
      )}

      {(showExecutionPlanCapsule || showComposerGitPill) && (
        <div
          data-testid="execution-plan-dock"
          className="@container/plan-dock shrink-0 px-6 pb-2"
        >
          <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-center gap-2">
            {showExecutionPlanCapsule && (
              <ExecutionPlanCapsule plan={executionPlan} inline />
            )}
            {showComposerGitPill && composerGitSlot}
          </div>
        </div>
      )}

      {activity.showQueuedBanner && activeTurn && (
        <QueuedTurnBanner
          turn={activeTurn}
          cancelling={activity.isStopping}
          disabled={exitSettling}
          onCancel={() => void actions.handleInterrupt()}
        />
      )}

      {providerSwitch.draft && (
        <PendingHandoffPreviewDivider
          sourceLabel={providerLabel}
          draft={providerSwitch.draft}
        />
      )}

      <ThreadComposerArea
        thread={projectedThread}
        workspacePath={resolvedExecutionPath}
        workspaceId={threadWorkspaceId}
        worktreePath={threadWorktreePath}
        providerLabel={providerSwitch.effectiveProviderLabel}
        providerCapabilities={resolvedCapabilities}
        providerSwitch={providerSwitch}
        sourceProviderLabel={providerLabel}
        activity={activity}
        isRestoringArchive={actions.isRestoringArchive}
        isRebuildingWorktree={isRebuildingWorktree}
        canRebuildWorktree={canRebuildWorktree}
        exitSettling={exitSettling}
        isSubmitting={
          actions.isSubmitting || Boolean(providerSwitch.draft?.committing)
        }
        permissionModeUpdating={actions.isUpdatingPermissionMode}
        executionSettingsUpdating={actions.isUpdatingExecutionSettings}
        draft={editingQueuedSession ? editingQueuedSession.draftText : draft}
        richDraft={
          editingQueuedSession ? editingQueuedSession.draftRichDraft : richDraft
        }
        draftTruncated={draftTruncated}
        draftError={draftError}
        sendError={sendError}
        attachments={attachments}
        canRestoreArchived={Boolean(onRestoreThread)}
        composerEditorRef={composerEditorRef}
        onRestoreArchived={() => void actions.handleRestoreArchived()}
        onRebuildWorktree={() => void handleRebuildWorktree()}
        onOpenProviderSettings={() => {
          openProviderSettings(providerSwitch.effectiveInstanceId);
        }}
        onPermissionModeChange={(mode) =>
          void actions.handleChangePermissionMode(mode)
        }
        onExecutionSettingsChange={(next) => {
          if (!providerSwitch.handleExecutionSettingsOverride(next)) {
            void actions.handleChangeExecutionSettings(next);
          }
        }}
        onDraftChange={(change) => {
          const nextRichDraft = {
            editorStateJson: change.editorStateJson,
            references: change.references,
          };
          if (useFollowupQueueStore.getState().editingByThread[thread.id]) {
            useFollowupQueueStore
              .getState()
              .updateEditingDraft(thread.id, change.text, nextRichDraft);
          } else {
            setThreadDraft(thread.id, change.text, nextRichDraft);
            actions.submitGuard.onDraftChanged(change.text);
          }
          if (sendError && !change.hasInvalidReferences) {
            setThreadSendError(thread.id, null);
          }
        }}
        onDismissDraftTruncated={() => dismissThreadDraftTruncated(thread.id)}
        onDismissDraftError={() => clearThreadDraftError(thread.id)}
        onFlushDraft={() => {
          if (useFollowupQueueStore.getState().editingByThread[thread.id]) {
            return;
          }
          void useDraftStore.getState().flushThreadDraft(thread.id);
        }}
        onDismissSendError={() => setThreadSendError(thread.id, null)}
        onInterrupt={() => void actions.handleInterrupt()}
        onSend={() =>
          void providerSwitch.runWithCommittedSwitch(actions.handleSend)
        }
        hasCompletedTurns={hasCompletedTurns}
        compactionState={compactionState}
        compactionBusy={actions.isCompacting || actions.isCancellingCompaction}
        onCompact={() => void actions.handleCompact()}
        onCancelCompaction={() => void actions.handleCancelCompaction()}
        latestTurn={turns[turns.length - 1] ?? null}
        onRetryTurn={(turnId, prompt) =>
          void actions.handleRetryTurn(turnId, prompt)
        }
        onOpenFullUsageStats={() =>
          useNavigationStore.getState().openUsageSettings("app-usage")
        }
        promptHistory={promptHistory}
        followupQueue={followupQueue}
        hasPendingInteraction={pendingRequests.length > 0}
        workspaceMissing={workspaceMissing}
        hasPendingRecovery={pendingRecovery !== null}
        isConfirmingRecovery={actions.isConfirmingRecovery}
        extensionsControl={renderComposerExtensions?.({
          workspaceId: threadWorkspaceId,
          worktreePath: threadWorktreePath,
          providerInstanceId: providerSwitch.draft
            ? providerSwitch.effectiveInstanceId
            : (projectedThread.provider.instanceId ??
              projectedThread.provider.provider),
          providerDriver: providerSwitch.effectiveProviderSettings.provider,
          disabled: activity.composerPlusDisabled,
        })}
      />
    </div>
  );
}
