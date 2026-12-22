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
import { AlertTriangle, Archive, FolderGit2, RotateCcw } from "lucide-react";
import { type ReactNode, type RefObject, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import {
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
  ComposerDraftNotices,
  ComposerSubmitControls,
} from "@/features/threads/composer/ThreadComposerSlots";
import {
  SwitchStrip,
  type ThreadProviderSwitchBinding,
} from "@/features/threads/provider-switch";
import type { ThreadDraftError } from "@/state";
import type { ThreadFollowupQueueControls } from "./submission/followupQueueStore";
import type { ThreadActivityState } from "./submission/threadActivityModel";
import { useComposerBannerDismissals } from "./submission/useThreadComposerSession";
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

// Renders read-only composer replacement banners for archived, deleted-instance, or missing-worktree threads.
function ReadOnlyComposerBanner({
  composerMode,
  thread,
  providerLabel,
  canRestoreArchived,
  isRestoringArchive,
  canRebuildWorktree,
  isRebuildingWorktree,
  onRestoreArchived,
  onRebuildWorktree,
  onStartRepairSwitch,
  onOpenProviderSettings,
}: {
  composerMode: "archived" | "instance_deleted" | "worktree_missing";
  thread: Thread;
  providerLabel: string;
  canRestoreArchived: boolean;
  isRestoringArchive: boolean;
  canRebuildWorktree: boolean;
  isRebuildingWorktree: boolean;
  onRestoreArchived: () => void;
  onRebuildWorktree?: () => void;
  onStartRepairSwitch?: () => void;
  onOpenProviderSettings?: () => void;
}) {
  const { t } = useTranslation();

  if (composerMode === "archived") {
    return (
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
    );
  }

  if (composerMode === "instance_deleted") {
    return (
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
    );
  }

  return (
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
  );
}

// Renders contextual banners stacked directly above `ComposerTray` (failure recovery, provider switch, compaction reminder, follow-up strip).
function ThreadComposerBanners({
  thread,
  providerLabel,
  sourceProviderLabel,
  providerSwitch,
  activity,
  latestTurn,
  dismissedFailureTurnIds,
  onDismissFailureTurnId,
  onRetryTurn,
  onOpenProviderSettings,
  compactionReminder,
  compactionBusy,
  onCompact,
  onDismissCompactionReminder,
  showFollowupsInline,
  followupQueue,
  exitSettling,
}: {
  thread: Thread;
  providerLabel: string;
  sourceProviderLabel?: string;
  providerSwitch?: ThreadProviderSwitchBinding;
  activity: ThreadActivityState;
  latestTurn: Turn | null;
  dismissedFailureTurnIds: readonly string[];
  onDismissFailureTurnId: (turnId: string) => void;
  onRetryTurn?: (turnId: string, prompt: string) => void;
  onOpenProviderSettings?: () => void;
  compactionReminder: ReturnType<typeof deriveContextCompactionReminder>;
  compactionBusy: boolean;
  onCompact?: () => void;
  onDismissCompactionReminder: () => void;
  showFollowupsInline: boolean;
  followupQueue?: ThreadFollowupQueueControls;
  exitSettling: boolean;
}) {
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

  return (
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
          onDismiss={() => onDismissFailureTurnId(recoverableFailure.turn.id)}
        />
      )}
      {pendingSwitchDraft &&
        providerSwitch?.handleToggleCarryContext &&
        providerSwitch?.handleUndoSwitch && (
          <SwitchStrip
            sourceLabel={sourceProviderLabel ?? providerLabel}
            draft={pendingSwitchDraft}
            onToggleCarryContext={providerSwitch.handleToggleCarryContext}
            onUndo={providerSwitch.handleUndoSwitch}
          />
        )}
      {compactionReminder && onCompact && (
        <ContextCompactionReminderBanner
          reminder={compactionReminder}
          busy={compactionBusy}
          onCompact={onCompact}
          onDismiss={onDismissCompactionReminder}
        />
      )}
      {showFollowupsInline && followupQueue && (
        <QueuedFollowupsStrip
          controls={followupQueue}
          disabled={exitSettling}
        />
      )}
    </>
  );
}

// Renders the interactive ComposerTray with provider-switch overrides, notices, context button, and submit controls.
function ThreadComposerInteractiveTray({
  props,
  isHiddenByInteraction,
  hasQueueableContent,
  compactionState,
}: {
  props: ThreadComposerAreaProps;
  isHiddenByInteraction: boolean;
  hasQueueableContent: boolean;
  compactionState: ComposerCompactionState;
}) {
  const {
    thread,
    workspacePath,
    providerLabel,
    activity,
    exitSettling,
    isSubmitting,
    draft,
    richDraft = null,
    attachments,
    providerSwitch,
    followupQueue,
    onCompact,
  } = props;
  const { t } = useTranslation();
  const pendingSwitchDraft = providerSwitch?.draft ?? null;
  const editingQueuedFollowup = followupQueue?.editingSession ?? null;

  return (
    <ComposerTray
      editorKey={thread.id}
      editorRef={props.composerEditorRef}
      workspacePath={workspacePath}
      workspaceId={props.workspaceId ?? null}
      worktreePath={props.worktreePath ?? null}
      workspaceAvailable={Boolean(workspacePath?.trim())}
      providerSettings={
        (pendingSwitchDraft
          ? providerSwitch?.effectiveProviderSettings
          : undefined) ?? thread.provider
      }
      providerCapabilities={props.providerCapabilities ?? null}
      allowCompactCommand={
        Boolean(props.providerCapabilities?.compact) && !pendingSwitchDraft
      }
      providerLabel={providerLabel}
      permissionMode={thread.permissionMode}
      modelId={
        pendingSwitchDraft
          ? (providerSwitch?.effectiveModelId ?? null)
          : thread.modelId
      }
      reasoningEffort={
        pendingSwitchDraft
          ? (providerSwitch?.effectiveReasoningEffort ?? null)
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
        props.permissionModeUpdating
      }
      modelDisabled={exitSettling || (props.executionSettingsUpdating ?? false)}
      shortcutsEnabled={!isHiddenByInteraction && !activity.isArchived}
      attachments={attachments}
      providerSwitcher={providerSwitch?.providerSwitcher}
      className="relative mx-auto flex w-full max-w-6xl flex-col gap-3 rounded-2xl border-[0.5px] border-input-border bg-input p-3 shadow-composer-soft transition-colors hover:border-input-border-hover focus-within:border-input-border-focused"
      topNotices={
        <ComposerDraftNotices
          draftTruncated={props.draftTruncated}
          draftError={props.draftError ?? null}
          onDismissDraftTruncated={props.onDismissDraftTruncated}
          onDismissDraftError={props.onDismissDraftError}
        />
      }
      errorMessage={props.sendError}
      onDismissError={props.onDismissSendError}
      onDraftChange={props.onDraftChange}
      onSubmit={
        editingQueuedFollowup && followupQueue
          ? followupQueue.onSaveEdit
          : activity.activeTurnRunning && followupQueue
            ? followupQueue.onEnqueue
            : props.onSend
      }
      promptHistory={props.promptHistory}
      onPermissionModeChange={props.onPermissionModeChange}
      onExecutionSettingsChange={(next) =>
        props.onExecutionSettingsChange?.(next)
      }
      onOpenProviderSettings={props.onOpenProviderSettings}
      extensionsControl={props.extensionsControl}
      contextControl={
        onCompact && !pendingSwitchDraft ? (
          <ContextUsageButton
            threadId={thread.id}
            usage={thread.contextUsage}
            pending={thread.contextUsagePending}
            compactSupported={Boolean(props.providerCapabilities?.compact)}
            hasCompletedTurns={props.hasCompletedTurns ?? false}
            activeTurnRunning={activity.activeTurnRunning}
            compactionState={compactionState}
            disabled={
              !activity.composerEditable || exitSettling || isSubmitting
            }
            busy={props.compactionBusy ?? false}
            onCompact={onCompact}
            onCancelCompaction={props.onCancelCompaction}
            onOpenFullStats={props.onOpenFullUsageStats}
          />
        ) : undefined
      }
      submitControl={
        <ComposerSubmitControls
          activity={activity}
          isSubmitting={isSubmitting}
          exitSettling={exitSettling}
          followupQueue={followupQueue}
          hasQueueableContent={hasQueueableContent}
          onInterrupt={props.onInterrupt}
          onSend={props.onSend}
        />
      }
    />
  );
}

// Renders the active thread's bottom footer in archived, deleted-instance, or interactive mode.
export function ThreadComposerArea(props: ThreadComposerAreaProps) {
  const {
    thread,
    providerLabel,
    activity,
    exitSettling,
    isSubmitting,
    draft,
    richDraft = null,
    attachments,
    providerSwitch,
    followupQueue,
    onCompact,
    onFlushDraft,
  } = props;
  const {
    dismissedFailureTurnIds,
    dismissFailureTurnId,
    dismissedReminderThreadId,
    setDismissedReminderThreadId,
  } = useComposerBannerDismissals({
    thread,
    controlledDismissedFailureTurnIds: props.dismissedFailureTurnIds,
    onDismissFailureTurnId: props.onDismissFailureTurnId,
    controlledDismissedReminderThreadId: props.dismissedReminderThreadId,
    onDismissedReminderThreadIdChange: props.onDismissedReminderThreadIdChange,
  });

  const pendingSwitchDraft = providerSwitch?.draft ?? null;
  const isHiddenByInteraction =
    activity.composerMode === "hidden_by_interaction";
  const hasQueueableContent =
    draft.trim().length > 0 ||
    (richDraft?.references.length ?? 0) > 0 ||
    (attachments?.readyMetas?.length ?? 0) > 0;
  const compactionState = props.compactionState ?? "idle";
  const compactionReminder = useMemo(
    () =>
      deriveContextCompactionReminder({
        usage: thread.contextUsage,
        pending: thread.contextUsagePending,
        compactSupported: Boolean(props.providerCapabilities?.compact),
        hasCompletedTurns: props.hasCompletedTurns ?? false,
        activeTurnRunning: activity.activeTurnRunning,
        compactionState,
        composerEditable: activity.composerEditable,
        workspaceMissing: props.workspaceMissing ?? false,
        hasPendingRecovery: props.hasPendingRecovery ?? false,
        isConfirmingRecovery: props.isConfirmingRecovery ?? false,
        hasPendingProviderSwitch: pendingSwitchDraft !== null,
        hasPendingInteraction: props.hasPendingInteraction ?? false,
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
      isSubmitting,
      pendingSwitchDraft,
      props.hasCompletedTurns,
      props.hasPendingInteraction,
      props.hasPendingRecovery,
      props.isConfirmingRecovery,
      props.providerCapabilities?.compact,
      props.workspaceMissing,
      thread.contextUsage,
      thread.contextUsagePending,
      thread.id,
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
      className={cn("shrink-0 px-6 pb-4", isHiddenByInteraction && "hidden")}
    >
      {activity.composerMode === "archived" ||
      activity.composerMode === "instance_deleted" ||
      activity.composerMode === "worktree_missing" ? (
        <ReadOnlyComposerBanner
          composerMode={activity.composerMode}
          thread={thread}
          providerLabel={providerLabel}
          canRestoreArchived={props.canRestoreArchived}
          isRestoringArchive={props.isRestoringArchive}
          canRebuildWorktree={props.canRebuildWorktree ?? false}
          isRebuildingWorktree={props.isRebuildingWorktree ?? false}
          onRestoreArchived={props.onRestoreArchived}
          onRebuildWorktree={props.onRebuildWorktree}
          onStartRepairSwitch={
            providerSwitch?.canStartRepairSwitch
              ? providerSwitch.startRepairSwitch
              : undefined
          }
          onOpenProviderSettings={props.onOpenProviderSettings}
        />
      ) : (
        <>
          <ThreadComposerBanners
            thread={thread}
            providerLabel={providerLabel}
            sourceProviderLabel={props.sourceProviderLabel}
            providerSwitch={providerSwitch}
            activity={activity}
            latestTurn={props.latestTurn ?? null}
            dismissedFailureTurnIds={dismissedFailureTurnIds}
            onDismissFailureTurnId={dismissFailureTurnId}
            onRetryTurn={props.onRetryTurn}
            onOpenProviderSettings={props.onOpenProviderSettings}
            compactionReminder={compactionReminder}
            compactionBusy={props.compactionBusy ?? false}
            onCompact={onCompact}
            onDismissCompactionReminder={() =>
              setDismissedReminderThreadId(thread.id)
            }
            showFollowupsInline={props.showFollowupsInline ?? true}
            followupQueue={followupQueue}
            exitSettling={exitSettling}
          />
          <ThreadComposerInteractiveTray
            props={props}
            isHiddenByInteraction={isHiddenByInteraction}
            hasQueueableContent={hasQueueableContent}
            compactionState={compactionState}
          />
        </>
      )}
    </div>
  );
}
