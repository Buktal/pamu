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
import { AlertCircle, AlertTriangle, Download, RefreshCw } from "lucide-react";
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
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { Spinner } from "@/components/ui/spinner";
import type { CheckpointRestoreContext } from "@/features/threads/checkpoints";
import {
  type ComposerCompactionState,
  type ComposerEditorHandle,
  QueuedTurnBanner,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
  useComposerAttachments,
} from "@/features/threads/composer";
import {
  PendingHandoffPreviewDivider,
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
import { useThreadDailyDriver } from "./submission/followupQueue";
import { findPendingThreadRecovery } from "./submission/recoveryModel";
import { isThreadComposerAttachmentsDisabled } from "./submission/threadActivityModel";
import { ThreadComposerArea } from "./ThreadComposerArea";
import { ThreadRecoveryBanner } from "./ThreadRecoveryBanner";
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
  disabled: boolean;
}

interface ThreadViewProps {
  thread: Thread;
  workspace: Workspace | null;
  onRelocateWorkspace: (workspaceId: string) => Promise<Workspace | null>;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
  onRequestDeleteThread?: (thread: Thread) => void;
  /** Optional extra action slot rendered in the archived read-only banner (such as thread export controls). */
  archivedBannerExtraActions?: ReactNode;
  /** Whether an exclusive workspace write lease (such as a Git mutation) currently blocks checkpoint restore. */
  writeLeaseBusy?: boolean;
  /** Optional composer-adjacent Git changes pill rendered inside the execution-plan dock. */
  composerGitSlot?: ReactNode;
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

// Resolves thread composer capabilities, falling back to driver baselines until live session capabilities arrive.
export function resolveThreadComposerCapabilities(
  thread: Thread,
  snapshot: ThreadSnapshot | null,
): ProviderCapabilities {
  return (
    snapshot?.capabilities ??
    getDefaultDriverCapabilities(thread.provider.provider)
  );
}

// Renders one active conversation thread with streaming projection, virtualized timeline, Mod+F search, and idempotent composer.
export function ThreadView({
  thread,
  workspace,
  onRelocateWorkspace,
  onRestoreThread,
  onRequestDeleteThread,
  archivedBannerExtraActions,
  writeLeaseBusy = false,
  composerGitSlot = null,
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
  const resolvedCapabilities = useMemo(
    () => resolveThreadComposerCapabilities(projectedThread, snapshot),
    [projectedThread, snapshot],
  );
  const providerSwitch = useThreadProviderSwitch({
    thread: projectedThread,
    isArchived,
    isInstanceDeleted,
    switchBlockedByActivity:
      anyActiveTurn !== null ||
      compactionState !== "idle" ||
      pendingRequests.length > 0,
  });
  const effectiveDeletedBlock = isInstanceDeleted && !providerSwitch.draft;
  const attachments = useComposerAttachments({
    scopeKey: thread.id,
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
      activeTurnRunning: activeTurn !== null,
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

  const handleClearAnchoredTurn = useCallback(() => {
    threadProjectionStore.getState().clearAnchoredTurn(thread.id);
  }, [thread.id]);

  const handleLoadOlderHistory = useCallback(() => {
    void threadProjectionStore.getState().loadOlderHistory(thread.id);
  }, [thread.id]);

  const handleLoadNewerHistory = useCallback(() => {
    void threadProjectionStore.getState().loadNewerHistory(thread.id);
  }, [thread.id]);

  const handleJumpToLatestHistory = useCallback(() => {
    void threadProjectionStore.getState().jumpToLatestHistory(thread.id);
  }, [thread.id]);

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
  const {
    promptHistory,
    queuedFollowups,
    handleEnqueueFollowup,
    handleRemoveQueuedFollowup,
    handleEditAndResend,
  } = useThreadDailyDriver({
    threadId: thread.id,
    turns,
    snapshotHydrated: snapshot !== null,
    activeTurnRunning: activity.activeTurnRunning,
    isArchived,
    exitSettling,
    hasPendingRequests: pendingRequests.length > 0,
    hasAttachmentsPendingOrReady: attachments.items.length > 0,
    hasPendingProviderSwitch: providerSwitch.draft !== null,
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
              onLoadOlderHistory={handleLoadOlderHistory}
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
        <div
          data-testid="imported-thread-origin-banner"
          className="shrink-0 border-b border-border-subtle bg-surface px-6 py-2 text-xs text-muted-foreground"
        >
          <div className="mx-auto flex max-w-3xl items-center gap-2">
            <Download className="size-3.5 shrink-0 text-subtle-foreground" />
            <span>
              {t("sessionImport.threadOriginBanner", {
                provider: projectedThread.importSourceProvider
                  ? providerDisplayLabel(projectedThread.importSourceProvider)
                  : providerLabel,
              })}
              {projectedThread.importHistoryTruncated
                ? ` ${t("sessionImport.threadOriginTruncatedHint")}`
                : ""}
            </span>
          </div>
        </div>
      )}

      {isInstanceDeleted && (
        <div className="shrink-0 px-6 pt-4">
          <StatusAlert
            tone="warning"
            icon={<AlertTriangle />}
            title={t("thread.instanceDeletedTitle")}
            description={t("thread.instanceDeletedDescription", {
              instance: providerLabel,
            })}
            action={
              providerSwitch.canStartRepairSwitch ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="deleted-instance-banner-switch-cta"
                  onClick={providerSwitch.startRepairSwitch}
                  className="border-warning bg-card text-foreground"
                >
                  {t("providerSwitch.switchInstanceRepairCta")}
                </Button>
              ) : undefined
            }
            className="rounded-xl px-4 py-3"
          />
        </div>
      )}

      {workspaceMissing && workspace && (
        <div className="shrink-0 px-6 pt-4">
          <StatusAlert
            tone="warning"
            icon={<AlertTriangle />}
            title={t("thread.workspaceMissingTitle")}
            description={t("thread.workspaceMissingDescription", {
              path: workspace.path,
            })}
            className="rounded-xl px-4 py-3"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void onRelocateWorkspace(workspace.id)}
                className="gap-1.5 border-warning bg-card text-foreground"
              >
                <RefreshCw />
                <span>{t("thread.relocateAction")}</span>
              </Button>
            }
          />
        </div>
      )}

      {worktreeMissing &&
        renderMissingWorktreeBanner?.({
          thread: projectedThread,
          rebuilding: isRebuildingWorktree,
          rebuildError: rebuildWorktreeError,
          onRebuild: () => void handleRebuildWorktree(),
        })}

      {streamError !== null && (
        <div className="shrink-0 px-6 pt-3">
          <StatusAlert
            tone="destructive"
            icon={<AlertCircle />}
            title={t("thread.streamErrorTitle")}
            description={streamError.length > 0 ? streamError : undefined}
            className="rounded-xl px-4 py-3"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  void threadProjectionStore
                    .getState()
                    .retryActiveSubscription()
                }
                className="gap-1.5 border-destructive bg-card text-foreground"
              >
                <RefreshCw />
                <span>{t("thread.streamRetryAction")}</span>
              </Button>
            }
          />
        </div>
      )}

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
          onClearAnchoredTurn={handleClearAnchoredTurn}
          onLoadOlderHistory={handleLoadOlderHistory}
          onLoadNewerHistory={handleLoadNewerHistory}
          onJumpToLatestHistory={handleJumpToLatestHistory}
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
        draft={draft}
        richDraft={richDraft}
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
          setThreadDraft(thread.id, change.text, {
            editorStateJson: change.editorStateJson,
            references: change.references,
          });
          actions.submitGuard.onDraftChanged(change.text);
          if (sendError && !change.hasInvalidReferences) {
            setThreadSendError(thread.id, null);
          }
        }}
        onDismissDraftTruncated={() => dismissThreadDraftTruncated(thread.id)}
        onDismissDraftError={() => clearThreadDraftError(thread.id)}
        onFlushDraft={() => {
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
        queuedFollowups={queuedFollowups}
        onEnqueueFollowup={handleEnqueueFollowup}
        onRemoveQueuedFollowup={handleRemoveQueuedFollowup}
        extensionsControl={renderComposerExtensions?.({
          workspaceId: threadWorkspaceId,
          worktreePath: threadWorktreePath,
          providerInstanceId: providerSwitch.draft
            ? providerSwitch.effectiveInstanceId
            : (projectedThread.provider.instanceId ??
              projectedThread.provider.provider),
          disabled: activity.composerPlusDisabled,
        })}
      />
    </div>
  );
}
