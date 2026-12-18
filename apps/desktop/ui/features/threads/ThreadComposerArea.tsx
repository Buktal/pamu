/**
 * Bottom composer footer for ThreadView: renders archived read-only notice, deleted-instance
 * notice, or the shared `ComposerTray` driven by `ThreadActivityState`.
 */

import type {
  PermissionMode,
  ProviderCapabilities,
  Thread,
  Turn,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertTriangle,
  Archive,
  ArrowUp,
  Check,
  FolderGit2,
  ListPlus,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { Spinner } from "@/components/ui/spinner";
import {
  CONTEXT_COMPACTION_REMINDER_THRESHOLD,
  type ComposerCompactionState,
  type ComposerEditorChange,
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  ComposerTray,
  type ComposerTrayAttachments,
  ContextCompactionReminderBanner,
  ContextUsageButton,
  deriveContextCompactionReminder,
  QueuedFollowupsStrip,
} from "@/features/threads/composer";
import {
  SwitchStrip,
  type ThreadProviderSwitchBinding,
} from "@/features/threads/provider-switch";
import type { ThreadDraftError } from "@/state";
import {
  MAX_QUEUED_FOLLOWUPS,
  type ThreadFollowupQueueControls,
} from "./submission/followupQueueStore";
import type { ThreadActivityState } from "./submission/threadActivityModel";
import { ThreadExportMenu } from "./ThreadExportMenu";
import {
  findLatestRecoverableTurnFailure,
  TurnFailureRecoveryBanner,
} from "./TurnFailureRecoveryBanner";

export interface ThreadComposerAreaProps {
  thread: Thread;
  workspacePath: string | null;
  workspaceId?: string | null;
  worktreePath?: string | null;
  providerLabel: string;
  providerCapabilities?: ProviderCapabilities | null;
  activity: ThreadActivityState;
  isRestoringArchive: boolean;
  isRebuildingWorktree?: boolean;
  canRebuildWorktree?: boolean;
  exitSettling: boolean;
  isSubmitting: boolean;
  permissionModeUpdating: boolean;
  executionSettingsUpdating?: boolean;
  draft: string;
  richDraft?: ComposerRichDraftPayload | null;
  draftTruncated: boolean;
  draftError?: ThreadDraftError | null;
  sendError: string | null;
  attachments?: ComposerTrayAttachments;
  canRestoreArchived: boolean;
  composerEditorRef?: RefObject<ComposerEditorHandle | null>;
  onRestoreArchived: () => void;
  onRebuildWorktree?: () => void;
  onOpenProviderSettings?: () => void;
  onPermissionModeChange: (nextMode: PermissionMode) => void;
  onExecutionSettingsChange?: (next: {
    modelId: string | null;
    reasoningEffort: string | null;
  }) => void;
  onDraftChange: (change: ComposerEditorChange) => void;
  onFlushDraft?: () => void;
  onDismissDraftTruncated: () => void;
  onDismissDraftError?: () => void;
  onDismissSendError: () => void;
  onInterrupt: () => void;
  onSend: () => void;
  hasCompletedTurns?: boolean;
  compactionState?: ComposerCompactionState;
  compactionBusy?: boolean;
  onCompact?: () => void;
  onCancelCompaction?: () => void;
  providerSwitch?: ThreadProviderSwitchBinding;
  sourceProviderLabel?: string;
  latestTurn?: Turn | null;
  onRetryTurn?: (turnId: string, prompt: string) => void;
  onOpenFullUsageStats?: () => void;
  extensionsControl?: ReactNode;
  promptHistory?: readonly string[];
  followupQueue?: ThreadFollowupQueueControls;
  hasPendingInteraction?: boolean;
  workspaceMissing?: boolean;
  hasPendingRecovery?: boolean;
  isConfirmingRecovery?: boolean;
  /** Renders QueuedFollowupsStrip inline when mounted standalone outside ThreadBottomDock. */
  showFollowupsInline?: boolean;
  /** Optional lifted failure-banner dismissals surviving interaction-dock unmount transitions. */
  dismissedFailureTurnIds?: readonly string[];
  onDismissFailureTurnId?: (turnId: string) => void;
  /** Optional lifted compaction-reminder dismissal surviving interaction-dock unmount transitions. */
  dismissedReminderThreadId?: string | null;
  onDismissedReminderThreadIdChange?: (threadId: string | null) => void;
}

// Renders the active thread's bottom footer in archived, deleted-instance, interactive mode.
export function ThreadComposerArea({
  thread,
  workspacePath,
  workspaceId = null,
  worktreePath = null,
  providerLabel,
  providerCapabilities = null,
  activity,
  isRestoringArchive,
  isRebuildingWorktree = false,
  canRebuildWorktree = false,
  exitSettling,
  isSubmitting,
  permissionModeUpdating,
  executionSettingsUpdating = false,
  draft,
  richDraft = null,
  draftTruncated,
  draftError = null,
  sendError,
  attachments,
  canRestoreArchived,
  composerEditorRef,
  onRestoreArchived,
  onRebuildWorktree,
  onOpenProviderSettings,
  onPermissionModeChange,
  onExecutionSettingsChange,
  onDraftChange,
  onFlushDraft,
  onDismissDraftTruncated,
  onDismissDraftError,
  onDismissSendError,
  onInterrupt,
  onSend,
  hasCompletedTurns = false,
  compactionState = "idle",
  compactionBusy = false,
  onCompact,
  onCancelCompaction,
  providerSwitch,
  sourceProviderLabel,
  latestTurn = null,
  onRetryTurn,
  onOpenFullUsageStats,
  extensionsControl,
  promptHistory,
  followupQueue,
  hasPendingInteraction = false,
  workspaceMissing = false,
  hasPendingRecovery = false,
  isConfirmingRecovery = false,
  showFollowupsInline = true,
  dismissedFailureTurnIds: controlledDismissedFailureTurnIds,
  onDismissFailureTurnId,
  dismissedReminderThreadId: controlledDismissedReminderThreadId,
  onDismissedReminderThreadIdChange,
}: ThreadComposerAreaProps) {
  const { t } = useTranslation();
  const [internalDismissedFailureTurnIds, setInternalDismissedFailureTurnIds] =
    useState<string[]>([]);
  const [
    internalDismissedReminderThreadId,
    setInternalDismissedReminderThreadId,
  ] = useState<string | null>(null);
  const dismissedFailureTurnIds =
    controlledDismissedFailureTurnIds ?? internalDismissedFailureTurnIds;
  const dismissedReminderThreadId =
    controlledDismissedReminderThreadId !== undefined
      ? controlledDismissedReminderThreadId
      : internalDismissedReminderThreadId;
  const setDismissedReminderThreadId =
    onDismissedReminderThreadIdChange ?? setInternalDismissedReminderThreadId;
  const dismissFailureTurnId = (turnId: string) => {
    if (onDismissFailureTurnId) {
      onDismissFailureTurnId(turnId);
    } else {
      setInternalDismissedFailureTurnIds((prev) =>
        prev.includes(turnId) ? prev : [...prev, turnId],
      );
    }
  };
  const contextUsageRatio =
    thread.contextUsage &&
    thread.contextUsage.maxTokens !== null &&
    thread.contextUsage.maxTokens > 0
      ? thread.contextUsage.usedTokens / thread.contextUsage.maxTokens
      : null;

  // Re-arms the ~85% reminder automatically after compaction refreshes context below the threshold.
  useEffect(() => {
    if (
      dismissedReminderThreadId === thread.id &&
      (thread.contextUsagePending ||
        contextUsageRatio === null ||
        contextUsageRatio < CONTEXT_COMPACTION_REMINDER_THRESHOLD)
    ) {
      setDismissedReminderThreadId(null);
    }
  }, [
    contextUsageRatio,
    dismissedReminderThreadId,
    setDismissedReminderThreadId,
    thread.contextUsagePending,
    thread.id,
  ]);
  const dismissedFailureSet = useMemo(
    () => new Set(dismissedFailureTurnIds),
    [dismissedFailureTurnIds],
  );
  const recoverableFailure = useMemo(
    () => findLatestRecoverableTurnFailure(latestTurn, dismissedFailureSet),
    [dismissedFailureSet, latestTurn],
  );
  const alternateProviderOption = useMemo(() => {
    const switcher = providerSwitch?.providerSwitcher;
    if (!switcher || switcher.disabled) return null;
    return (
      switcher.options.find(
        (opt) => opt.instanceId !== switcher.currentInstanceId,
      ) ?? null
    );
  }, [providerSwitch?.providerSwitcher]);
  const pendingSwitchDraft = providerSwitch?.draft ?? null;
  const onStartRepairSwitch = providerSwitch?.canStartRepairSwitch
    ? providerSwitch.startRepairSwitch
    : undefined;
  const providerSettingsOverride = pendingSwitchDraft
    ? providerSwitch?.effectiveProviderSettings
    : undefined;
  const modelIdOverride = providerSwitch?.effectiveModelId;
  const reasoningEffortOverride = providerSwitch?.effectiveReasoningEffort;
  const providerSwitcher = providerSwitch?.providerSwitcher;
  const onToggleSwitchCarryContext = providerSwitch?.handleToggleCarryContext;
  const onUndoSwitch = providerSwitch?.handleUndoSwitch;
  const stopActionLabel = activity.isStopping
    ? t("thread.stoppingLabel")
    : t("thread.stopLabel");
  const isHiddenByInteraction =
    activity.composerMode === "hidden_by_interaction";
  const editingQueuedFollowup = followupQueue?.editingSession ?? null;
  const queuedFollowups = followupQueue?.items ?? [];
  const hasQueueableContent =
    draft.trim().length > 0 ||
    (richDraft?.references.length ?? 0) > 0 ||
    (attachments?.readyMetas?.length ?? 0) > 0;
  const renderStopButton = (isPrimary: boolean) => (
    <Button
      type="button"
      variant={isPrimary ? undefined : "outline"}
      size="icon-sm"
      aria-label={stopActionLabel}
      title={stopActionLabel}
      disabled={!activity.canInterrupt}
      onClick={onInterrupt}
      className={cn(
        "size-7 shrink-0 rounded-full",
        isPrimary &&
          "bg-primary text-primary-foreground hover:bg-primary-hover",
      )}
    >
      {activity.isStopping ? (
        <Spinner className="size-3.5" />
      ) : (
        <Square className="size-2.5 fill-current" />
      )}
    </Button>
  );
  const compactionReminder = useMemo(
    () =>
      deriveContextCompactionReminder({
        usage: thread.contextUsage,
        pending: thread.contextUsagePending,
        compactSupported: Boolean(providerCapabilities?.compact),
        hasCompletedTurns,
        activeTurnRunning: activity.activeTurnRunning,
        compactionState,
        composerEditable: activity.composerEditable,
        workspaceMissing,
        hasPendingRecovery,
        isConfirmingRecovery,
        hasPendingProviderSwitch: pendingSwitchDraft !== null,
        hasPendingInteraction,
        exitSettling,
        isSubmitting,
        dismissed: dismissedReminderThreadId === thread.id,
      }),
    [
      activity.activeTurnRunning,
      activity.composerEditable,
      compactionState,
      dismissedReminderThreadId,
      exitSettling,
      hasCompletedTurns,
      hasPendingInteraction,
      hasPendingRecovery,
      isConfirmingRecovery,
      isSubmitting,
      pendingSwitchDraft,
      providerCapabilities?.compact,
      thread.contextUsage,
      thread.contextUsagePending,
      thread.id,
      workspaceMissing,
    ],
  );

  return (
    <div
      data-testid="thread-composer-area"
      aria-hidden={isHiddenByInteraction || undefined}
      onBlur={(event) => {
        if (
          onFlushDraft &&
          (!event.relatedTarget ||
            !event.currentTarget.contains(event.relatedTarget as Node))
        ) {
          onFlushDraft();
        }
      }}
      className={cn("shrink-0 px-6 pb-5", isHiddenByInteraction && "hidden")}
    >
      {activity.composerMode === "archived" ? (
        <div
          data-testid="archived-composer-readonly"
          className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-border-subtle bg-panel px-4 py-3"
        >
          <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
            <Archive className="size-4 shrink-0 text-subtle-foreground" />
            <span>{t("archive.composerReadOnlyNotice")}</span>
          </div>
          {canRestoreArchived && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={isRestoringArchive}
              onClick={onRestoreArchived}
              className="shrink-0 gap-1.5"
            >
              {isRestoringArchive ? <Spinner /> : <RotateCcw />}
              <span>{t("archive.restoreToContinue")}</span>
            </Button>
          )}
        </div>
      ) : activity.composerMode === "instance_deleted" ? (
        <div
          data-testid="deleted-instance-composer-readonly"
          className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning bg-warning-surface px-4 py-3 text-warning-surface-foreground"
        >
          <div className="flex min-w-0 items-center gap-2 text-sm">
            <AlertTriangle className="size-4 shrink-0 text-warning" />
            <span>
              {t("thread.instanceDeletedComposerNotice", {
                instance: providerLabel,
              })}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {onStartRepairSwitch && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                data-testid="deleted-instance-switch-cta"
                onClick={onStartRepairSwitch}
                className="shrink-0"
              >
                {t("providerSwitch.switchInstanceRepairCta")}
              </Button>
            )}
            {onOpenProviderSettings && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={onOpenProviderSettings}
                className="shrink-0 border-warning bg-card text-foreground"
              >
                {t("home.manageProviders")}
              </Button>
            )}
          </div>
        </div>
      ) : activity.composerMode === "worktree_missing" ? (
        <div
          data-testid="missing-worktree-composer-readonly"
          className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning bg-warning-surface px-4 py-3 text-warning-surface-foreground"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">
            <FolderGit2 className="size-4 shrink-0 text-warning" />
            <span>{t("worktreeFlow.missingComposerNotice")}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <ThreadExportMenu
              thread={thread}
              label={t("export.exportCurrentSession")}
              buttonVariant="outline"
              testId="missing-worktree-composer-export"
            />
            {canRebuildWorktree && onRebuildWorktree && (
              <Button
                type="button"
                data-testid="missing-worktree-composer-rebuild"
                size="sm"
                variant="outline"
                disabled={isRebuildingWorktree}
                onClick={onRebuildWorktree}
                className="shrink-0 gap-1.5 border-warning bg-card text-foreground"
              >
                {isRebuildingWorktree ? <Spinner /> : <RotateCcw />}
                <span>
                  {isRebuildingWorktree
                    ? t("worktreeFlow.rebuildingAction")
                    : t("worktreeFlow.rebuildAction")}
                </span>
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          {recoverableFailure && !pendingSwitchDraft && (
            <TurnFailureRecoveryBanner
              turn={recoverableFailure.turn}
              failure={recoverableFailure.failure}
              instanceId={
                providerSwitch?.effectiveInstanceId ??
                thread.instanceId ??
                thread.provider.provider
              }
              canSwitchProvider={alternateProviderOption !== null}
              retryDisabled={activity.retryDisabled}
              onRetry={() =>
                onRetryTurn?.(
                  recoverableFailure.turn.id,
                  recoverableFailure.turn.prompt,
                )
              }
              onSwitchProvider={
                alternateProviderOption && providerSwitch?.providerSwitcher
                  ? () =>
                      providerSwitch.providerSwitcher?.onSelectInstance(
                        alternateProviderOption,
                      )
                  : undefined
              }
              onOpenMarketplace={() => onOpenProviderSettings?.()}
              onDismiss={() => dismissFailureTurnId(recoverableFailure.turn.id)}
            />
          )}
          {pendingSwitchDraft && onToggleSwitchCarryContext && onUndoSwitch && (
            <SwitchStrip
              sourceLabel={sourceProviderLabel ?? providerLabel}
              draft={pendingSwitchDraft}
              onToggleCarryContext={onToggleSwitchCarryContext}
              onUndo={onUndoSwitch}
            />
          )}
          {compactionReminder && onCompact && (
            <ContextCompactionReminderBanner
              reminder={compactionReminder}
              busy={compactionBusy}
              onCompact={onCompact}
              onDismiss={() => setDismissedReminderThreadId(thread.id)}
            />
          )}
          {showFollowupsInline && followupQueue && (
            <QueuedFollowupsStrip
              controls={followupQueue}
              disabled={exitSettling}
            />
          )}
          <ComposerTray
            editorKey={thread.id}
            editorRef={composerEditorRef}
            workspacePath={workspacePath}
            workspaceId={workspaceId}
            worktreePath={worktreePath}
            workspaceAvailable={Boolean(workspacePath?.trim())}
            providerSettings={providerSettingsOverride ?? thread.provider}
            providerCapabilities={providerCapabilities}
            allowCompactCommand={
              Boolean(providerCapabilities?.compact) && !pendingSwitchDraft
            }
            providerLabel={providerLabel}
            permissionMode={thread.permissionMode}
            modelId={
              pendingSwitchDraft ? (modelIdOverride ?? null) : thread.modelId
            }
            reasoningEffort={
              pendingSwitchDraft
                ? (reasoningEffortOverride ?? null)
                : thread.reasoningEffort
            }
            draft={draft}
            richDraft={richDraft}
            placeholder={t("thread.composerPlaceholder", {
              provider: providerLabel,
            })}
            ariaLabel={t("home.composerLabel")}
            minRows={2}
            editorDisabled={exitSettling}
            referenceInserterEnabled={activity.composerEditable}
            plusDisabled={activity.composerPlusDisabled}
            permissionDisabled={
              activity.activeTurnRunning ||
              exitSettling ||
              permissionModeUpdating
            }
            modelDisabled={exitSettling || executionSettingsUpdating}
            shortcutsEnabled={!isHiddenByInteraction && !activity.isArchived}
            attachments={attachments}
            providerSwitcher={providerSwitcher}
            className="relative mx-auto flex w-full max-w-6xl flex-col rounded-2xl border border-border bg-panel shadow-composer-soft transition-colors focus-within:border-border-hover"
            topNotices={
              draftTruncated || draftError ? (
                <>
                  {draftTruncated && (
                    <StatusAlert
                      tone="warning"
                      density="compact"
                      data-testid="draft-truncated-notice"
                      description={t("thread.draftTruncatedNotice")}
                      className="rounded-none border-0 border-b border-border-subtle px-4 py-2"
                      action={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t("errors.dismiss")}
                          onClick={onDismissDraftTruncated}
                          className="text-warning-surface-foreground hover:bg-surface-hover"
                        >
                          <X className="size-3" />
                        </Button>
                      }
                    />
                  )}
                  {draftError && (
                    <StatusAlert
                      tone="destructive"
                      density="compact"
                      data-testid="draft-storage-error-notice"
                      description={
                        draftError.detail
                          ? `${t(draftError.key)}: ${draftError.detail}`
                          : t(draftError.key)
                      }
                      className="rounded-none border-0 border-b border-border-subtle px-4 py-2"
                      action={
                        onDismissDraftError ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("errors.dismiss")}
                            onClick={onDismissDraftError}
                            className="text-destructive-surface-foreground hover:bg-surface-hover"
                          >
                            <X className="size-3" />
                          </Button>
                        ) : undefined
                      }
                    />
                  )}
                </>
              ) : null
            }
            errorMessage={sendError}
            onDismissError={onDismissSendError}
            onDraftChange={onDraftChange}
            onSubmit={
              editingQueuedFollowup && followupQueue
                ? followupQueue.onSaveEdit
                : activity.activeTurnRunning && followupQueue
                  ? followupQueue.onEnqueue
                  : onSend
            }
            promptHistory={promptHistory}
            onPermissionModeChange={onPermissionModeChange}
            onExecutionSettingsChange={(next) =>
              onExecutionSettingsChange?.(next)
            }
            onOpenProviderSettings={onOpenProviderSettings}
            extensionsControl={extensionsControl}
            contextControl={
              onCompact && !pendingSwitchDraft ? (
                <ContextUsageButton
                  threadId={thread.id}
                  usage={thread.contextUsage}
                  pending={thread.contextUsagePending}
                  compactSupported={Boolean(providerCapabilities?.compact)}
                  hasCompletedTurns={hasCompletedTurns}
                  activeTurnRunning={activity.activeTurnRunning}
                  compactionState={compactionState}
                  disabled={
                    !activity.composerEditable || exitSettling || isSubmitting
                  }
                  busy={compactionBusy}
                  onCompact={onCompact}
                  onCancelCompaction={onCancelCompaction}
                  onOpenFullStats={onOpenFullUsageStats}
                />
              ) : undefined
            }
            submitControl={
              editingQueuedFollowup && followupQueue ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="icon-sm"
                    data-testid="composer-save-queued-edit-button"
                    aria-label={t("thread.saveQueuedFollowupAction")}
                    title={t("thread.saveQueuedFollowupAction")}
                    disabled={exitSettling}
                    onClick={followupQueue.onSaveEdit}
                    className="size-7 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                  >
                    <Check className="size-3.5" />
                  </Button>
                  {activity.activeTurnRunning && renderStopButton(false)}
                </div>
              ) : activity.activeTurnRunning ? (
                <div className="flex items-center gap-1.5">
                  {followupQueue &&
                    hasQueueableContent &&
                    queuedFollowups.length < MAX_QUEUED_FOLLOWUPS && (
                      <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        data-testid="queue-followup-button"
                        aria-label={t("thread.queueFollowupLabel")}
                        title={t("thread.queueFollowupLabel")}
                        disabled={exitSettling}
                        onClick={followupQueue.onEnqueue}
                        className="size-7 shrink-0 rounded-full"
                      >
                        <ListPlus className="size-3.5" />
                      </Button>
                    )}
                  {renderStopButton(true)}
                </div>
              ) : (
                <Button
                  type="button"
                  size="icon-sm"
                  aria-label={t("thread.sendLabel")}
                  disabled={activity.sendDisabled}
                  onClick={onSend}
                  className="size-7 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                >
                  {isSubmitting ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <ArrowUp />
                  )}
                </Button>
              )
            }
          />
        </>
      )}
    </div>
  );
}
