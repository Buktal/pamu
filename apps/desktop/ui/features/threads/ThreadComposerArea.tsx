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
import { StatusAlert } from "@/components/StatusAlert";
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
  type deriveContextCompactionReminder,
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
import { ThreadExportMenu } from "./export";
import type { ThreadFollowupQueueControls } from "./submission/followupQueueStore";
import type { ThreadActivityState } from "./submission/threadActivityModel";
import { useComposerBannerDismissals } from "./submission/useComposerBannerDismissals";
import {
  findLatestRecoverableTurnFailure,
  TurnFailureRecoveryBanner,
} from "./TurnFailureRecoveryBanner";

export interface ThreadComposerWorkspaceSlice {
  path: string | null;
  id?: string | null;
  worktreePath?: string | null;
  missing?: boolean;
}

export interface ThreadComposerProviderSlice {
  label: string;
  sourceLabel?: string;
  capabilities?: ProviderCapabilities | null;
  switchBinding?: ThreadProviderSwitchBinding;
  onOpenSettings?: () => void;
}

export interface ThreadComposerDraftSlice {
  draft: string;
  richDraft?: ComposerRichDraftPayload | null;
  truncated: boolean;
  error?: ThreadDraftError | null;
  sendError: string | null;
  attachments?: ComposerTrayAttachments;
  editorRef?: RefObject<ComposerEditorHandle | null>;
  promptHistory?: readonly string[];
  onChange: (change: ComposerEditorChange) => void;
  onFlush?: () => void;
  onDismissTruncated: () => void;
  onDismissError?: () => void;
  onDismissSendError: () => void;
}

export interface ThreadComposerExecutionSlice {
  exitSettling: boolean;
  isSubmitting: boolean;
  permissionModeUpdating: boolean;
  executionSettingsUpdating?: boolean;
  hasCompletedTurns?: boolean;
  latestTurn?: Turn | null;
  hasPendingInteraction?: boolean;
  hasPendingRecovery?: boolean;
  isConfirmingRecovery?: boolean;
  onPermissionModeChange: (nextMode: PermissionMode) => void;
  onExecutionSettingsChange?: (next: {
    modelId: string | null;
    reasoningEffort: string | null;
  }) => void;
  onInterrupt: () => void;
  onSend: () => void;
  onRetryTurn?: (turnId: string, prompt: string) => void;
}

export interface ThreadComposerLifecycleSlice {
  canRestoreArchived: boolean;
  isRestoringArchive: boolean;
  onRestoreArchived: () => void;
  canRebuildWorktree?: boolean;
  isRebuildingWorktree?: boolean;
  onRebuildWorktree?: () => void;
}

export interface ThreadComposerCompactionSlice {
  state?: ComposerCompactionState;
  busy?: boolean;
  onCompact?: () => void;
  onCancel?: () => void;
  onOpenFullUsageStats?: () => void;
}

export interface ThreadComposerDockSlice {
  /** Renders QueuedFollowupsStrip inline when mounted standalone outside ThreadBottomDock. */
  showFollowupsInline?: boolean;
  /** Optional lifted failure-banner dismissals surviving interaction-dock unmount transitions. */
  dismissedFailureTurnIds?: readonly string[];
  onDismissFailureTurnId?: (turnId: string) => void;
  /** Optional lifted compaction-reminder dismissal surviving interaction-dock unmount transitions. */
  dismissedReminderThreadId?: string | null;
  onDismissedReminderThreadIdChange?: (threadId: string | null) => void;
}

export interface ThreadComposerAreaProps {
  thread: Thread;
  workspace: ThreadComposerWorkspaceSlice;
  provider: ThreadComposerProviderSlice;
  activity: ThreadActivityState;
  draftState: ThreadComposerDraftSlice;
  execution: ThreadComposerExecutionSlice;
  lifecycle: ThreadComposerLifecycleSlice;
  compaction?: ThreadComposerCompactionSlice;
  followupQueue?: ThreadFollowupQueueControls;
  extensionsControl?: ReactNode;
  dock?: ThreadComposerDockSlice;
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
            variant="outline"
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
      <StatusAlert
        tone="warning"
        data-testid="deleted-instance-composer-readonly"
        icon={<AlertTriangle />}
        description={t("thread.instanceDeletedComposerNotice", {
          instance: providerLabel,
        })}
        action={
          <>
            {onStartRepairSwitch && (
              <Button
                type="button"
                size="xs"
                variant="outline"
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
                className="shrink-0"
              >
                {t("home.manageProviders")}
              </Button>
            )}
          </>
        }
        className="mx-auto w-full max-w-6xl items-center rounded-2xl px-4 py-3"
      />
    );
  }

  return (
    <StatusAlert
      tone="warning"
      data-testid="missing-worktree-composer-readonly"
      icon={<FolderGit2 />}
      description={t("worktreeFlow.missingComposerNotice")}
      action={
        <>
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
              className="shrink-0 gap-1.5"
            >
              {isRebuildingWorktree ? <Spinner /> : <RotateCcw />}
              <span>
                {isRebuildingWorktree
                  ? t("worktreeFlow.rebuildingAction")
                  : t("worktreeFlow.rebuildAction")}
              </span>
            </Button>
          )}
        </>
      }
      className="mx-auto w-full max-w-6xl items-center rounded-2xl px-4 py-3"
    />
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

// Renders the active thread's bottom footer in archived, deleted-instance, or interactive mode.
export function ThreadComposerArea({
  thread,
  workspace,
  provider,
  activity,
  draftState,
  execution,
  lifecycle,
  compaction,
  followupQueue,
  extensionsControl,
  dock,
}: ThreadComposerAreaProps) {
  const { t } = useTranslation();
  const providerSwitch = provider.switchBinding;
  const pendingSwitchDraft = providerSwitch?.draft ?? null;
  const editingQueuedFollowup = followupQueue?.editingSession ?? null;
  const isHiddenByInteraction =
    activity.composerMode === "hidden_by_interaction";
  const richDraft = draftState.richDraft ?? null;
  const hasQueueableContent =
    draftState.draft.trim().length > 0 ||
    (richDraft?.references.length ?? 0) > 0 ||
    (draftState.attachments?.readyMetas?.length ?? 0) > 0;
  const compactionState = compaction?.state ?? "idle";
  const {
    dismissedFailureTurnIds,
    dismissFailureTurnId,
    compactionReminder,
    dismissCompactionReminder,
  } = useComposerBannerDismissals({
    thread,
    compactSupported: Boolean(provider.capabilities?.compact),
    hasCompletedTurns: execution.hasCompletedTurns ?? false,
    activeTurnRunning: activity.activeTurnRunning,
    compactionState,
    composerEditable: activity.composerEditable,
    workspaceMissing: workspace.missing ?? false,
    hasPendingRecovery: execution.hasPendingRecovery ?? false,
    isConfirmingRecovery: execution.isConfirmingRecovery ?? false,
    hasPendingProviderSwitch: pendingSwitchDraft !== null,
    hasPendingInteraction: execution.hasPendingInteraction ?? false,
    exitSettling: execution.exitSettling,
    isSubmitting: execution.isSubmitting,
    controlledDismissedFailureTurnIds: dock?.dismissedFailureTurnIds,
    onDismissFailureTurnId: dock?.onDismissFailureTurnId,
    controlledDismissedReminderThreadId: dock?.dismissedReminderThreadId,
    onDismissedReminderThreadIdChange: dock?.onDismissedReminderThreadIdChange,
  });
  return (
    <div
      data-testid="thread-composer-area"
      aria-hidden={isHiddenByInteraction || undefined}
      onBlur={(event) => {
        if (
          draftState.onFlush &&
          (!event.relatedTarget ||
            !event.currentTarget.contains(event.relatedTarget as Node))
        ) {
          draftState.onFlush();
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
          providerLabel={provider.label}
          canRestoreArchived={lifecycle.canRestoreArchived}
          isRestoringArchive={lifecycle.isRestoringArchive}
          canRebuildWorktree={lifecycle.canRebuildWorktree ?? false}
          isRebuildingWorktree={lifecycle.isRebuildingWorktree ?? false}
          onRestoreArchived={lifecycle.onRestoreArchived}
          onRebuildWorktree={lifecycle.onRebuildWorktree}
          onStartRepairSwitch={
            providerSwitch?.canStartRepairSwitch
              ? providerSwitch.startRepairSwitch
              : undefined
          }
          onOpenProviderSettings={provider.onOpenSettings}
        />
      ) : (
        <>
          <ThreadComposerBanners
            thread={thread}
            providerLabel={provider.label}
            sourceProviderLabel={provider.sourceLabel}
            providerSwitch={providerSwitch}
            activity={activity}
            latestTurn={execution.latestTurn ?? null}
            dismissedFailureTurnIds={dismissedFailureTurnIds}
            onDismissFailureTurnId={dismissFailureTurnId}
            onRetryTurn={execution.onRetryTurn}
            onOpenProviderSettings={provider.onOpenSettings}
            compactionReminder={compactionReminder}
            compactionBusy={compaction?.busy ?? false}
            onCompact={compaction?.onCompact}
            onDismissCompactionReminder={dismissCompactionReminder}
            showFollowupsInline={dock?.showFollowupsInline ?? true}
            followupQueue={followupQueue}
            exitSettling={execution.exitSettling}
          />
          <ComposerTray
            editorKey={thread.id}
            editorRef={draftState.editorRef}
            workspacePath={workspace.path}
            workspaceId={workspace.id ?? null}
            worktreePath={workspace.worktreePath ?? null}
            workspaceAvailable={Boolean(workspace.path?.trim())}
            providerSettings={
              (pendingSwitchDraft
                ? providerSwitch?.effectiveProviderSettings
                : undefined) ?? thread.provider
            }
            providerCapabilities={provider.capabilities ?? null}
            allowCompactCommand={
              Boolean(provider.capabilities?.compact) && !pendingSwitchDraft
            }
            providerLabel={provider.label}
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
            draft={draftState.draft}
            richDraft={richDraft}
            placeholder={t("thread.composerPlaceholder", {
              provider: provider.label,
            })}
            ariaLabel={t("home.composerLabel")}
            minRows={2}
            editorDisabled={execution.exitSettling}
            referenceInserterEnabled={activity.composerEditable}
            plusDisabled={activity.composerPlusDisabled}
            permissionDisabled={
              activity.activeTurnRunning ||
              execution.exitSettling ||
              execution.permissionModeUpdating
            }
            modelDisabled={
              execution.exitSettling ||
              (execution.executionSettingsUpdating ?? false)
            }
            shortcutsEnabled={!isHiddenByInteraction && !activity.isArchived}
            attachments={draftState.attachments}
            providerSwitcher={providerSwitch?.providerSwitcher}
            className="relative mx-auto flex w-full max-w-6xl flex-col gap-3 rounded-2xl border-[0.5px] border-input-border bg-input p-3 shadow-composer-soft transition-colors hover:border-input-border-hover focus-within:border-input-border-focused"
            topNotices={
              <ComposerDraftNotices
                draftTruncated={draftState.truncated}
                draftError={draftState.error ?? null}
                onDismissDraftTruncated={draftState.onDismissTruncated}
                onDismissDraftError={draftState.onDismissError}
              />
            }
            errorMessage={draftState.sendError}
            onDismissError={draftState.onDismissSendError}
            onDraftChange={draftState.onChange}
            onSubmit={
              editingQueuedFollowup && followupQueue
                ? followupQueue.onSaveEdit
                : activity.activeTurnRunning && followupQueue
                  ? followupQueue.onEnqueue
                  : execution.onSend
            }
            promptHistory={draftState.promptHistory}
            onPermissionModeChange={execution.onPermissionModeChange}
            onExecutionSettingsChange={(next) =>
              execution.onExecutionSettingsChange?.(next)
            }
            onOpenProviderSettings={provider.onOpenSettings}
            extensionsControl={extensionsControl}
            contextControl={
              compaction?.onCompact && !pendingSwitchDraft ? (
                <ContextUsageButton
                  threadId={thread.id}
                  usage={thread.contextUsage}
                  pending={thread.contextUsagePending}
                  compactSupported={Boolean(provider.capabilities?.compact)}
                  hasCompletedTurns={execution.hasCompletedTurns ?? false}
                  activeTurnRunning={activity.activeTurnRunning}
                  compactionState={compactionState}
                  disabled={
                    !activity.composerEditable ||
                    execution.exitSettling ||
                    execution.isSubmitting
                  }
                  busy={compaction.busy ?? false}
                  onCompact={compaction.onCompact}
                  onCancelCompaction={compaction.onCancel}
                  onOpenFullStats={compaction.onOpenFullUsageStats}
                />
              ) : undefined
            }
            submitControl={
              <ComposerSubmitControls
                activity={activity}
                isSubmitting={execution.isSubmitting}
                exitSettling={execution.exitSettling}
                followupQueue={followupQueue}
                hasQueueableContent={hasQueueableContent}
                onInterrupt={execution.onInterrupt}
                onSend={execution.onSend}
              />
            }
          />
        </>
      )}
    </div>
  );
}
