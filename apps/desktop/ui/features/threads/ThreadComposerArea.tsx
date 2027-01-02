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
  FolderGit2,
  RotateCcw,
  Trash2,
} from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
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
import { isLeadingSlashCommandPrompt } from "@/features/threads/composer-editor/slashCommandHelpers";
import {
  SwitchStrip,
  type ThreadProviderSwitchBinding,
} from "@/features/threads/provider-switch";
import { formatArchiveTimestamp } from "@/lib/format";
import type { SelectionQuoteItem } from "@/lib/selection-quotes";
import type { ThreadDraftError } from "@/state";
import { useSelectionQuoteStore } from "@/state";
import { ThreadExportMenu } from "./export";
import { SelectionQuotesStrip } from "./selection-quotes";

const EMPTY_SELECTION_QUOTES: readonly SelectionQuoteItem[] = [];

import type { ThreadFollowupQueueControls } from "./submission/followupQueueStore";
import { followupEditQuoteScope } from "./submission/followupQueueStore";
import type { ThreadActivityState } from "./submission/threadActivityModel";
import { useComposerBannerDismissals } from "./submission/useComposerBannerDismissals";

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
  onRequestDeleteThread?: () => void;
  archivedExtraActions?: React.ReactNode;
  canRebuildWorktree?: boolean;
  isRebuildingWorktree?: boolean;
  rebuildWorktreeError?: string | null;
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
  dock?: ThreadComposerDockSlice;
}

// Renders unified read-only composer replacement banners for archived, deleted-instance, or missing-worktree threads.
function ReadOnlyComposerBanner({
  composerMode,
  thread,
  providerLabel,
  canRestoreArchived,
  isRestoringArchive,
  archivedExtraActions,
  canRebuildWorktree,
  isRebuildingWorktree,
  rebuildWorktreeError,
  onRestoreArchived,
  onRequestDeleteThread,
  onRebuildWorktree,
  onStartRepairSwitch,
  onOpenProviderSettings,
}: {
  composerMode: "archived" | "instance_deleted" | "worktree_missing";
  thread: Thread;
  providerLabel: string;
  canRestoreArchived: boolean;
  isRestoringArchive: boolean;
  archivedExtraActions?: ReactNode;
  canRebuildWorktree: boolean;
  isRebuildingWorktree: boolean;
  rebuildWorktreeError?: string | null;
  onRestoreArchived: () => void;
  onRequestDeleteThread?: () => void;
  onRebuildWorktree?: () => void;
  onStartRepairSwitch?: () => void;
  onOpenProviderSettings?: () => void;
}) {
  const { t, i18n } = useTranslation();

  if (composerMode === "archived") {
    const subtitle =
      thread.archivedAt !== null
        ? t("archive.readOnlyBannerArchivedAt", {
            time: formatArchiveTimestamp(thread.archivedAt, i18n.language),
          })
        : t("archive.composerReadOnlyNotice");
    return (
      <div
        data-testid="archived-composer-readonly"
        className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle bg-panel px-4 py-2.5"
      >
        <div className="flex min-w-0 items-center gap-2.5 text-sm text-muted-foreground">
          <Archive className="size-4 shrink-0 text-subtle-foreground" />
          <div className="flex min-w-0 flex-col">
            <span className="font-medium text-foreground">
              {t("archive.readOnlyBannerTitle")}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              {subtitle}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canRestoreArchived && (
            <Button
              type="button"
              data-testid="archived-banner-restore"
              size="sm"
              variant="outline"
              disabled={isRestoringArchive}
              onClick={onRestoreArchived}
              className="gap-1.5"
            >
              {isRestoringArchive ? <AppSpinner /> : <RotateCcw />}
              <span>{t("archive.restoreToContinue")}</span>
            </Button>
          )}
          {archivedExtraActions}
          {onRequestDeleteThread && (
            <Button
              type="button"
              data-testid="archived-banner-delete"
              size="sm"
              variant="ghost"
              disabled={isRestoringArchive}
              onClick={onRequestDeleteThread}
              className="gap-1.5 text-destructive-surface-foreground hover:bg-destructive-surface hover:text-destructive-surface-foreground"
            >
              <Trash2 />
              <span>{t("sidebar.deleteThread")}</span>
            </Button>
          )}
        </div>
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
                size="sm"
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
                size="sm"
                variant="ghost"
                onClick={onOpenProviderSettings}
                className="shrink-0"
              >
                {t("home.manageProviders")}
              </Button>
            )}
          </>
        }
        className="mx-auto w-full max-w-4xl items-center rounded-xl px-4 py-2.5"
      />
    );
  }

  return (
    <div
      data-testid="missing-worktree-composer-readonly"
      className="mx-auto flex w-full max-w-4xl flex-col gap-2 rounded-xl border border-warning/25 bg-warning-surface px-4 py-2.5 text-warning-surface-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">
          <FolderGit2 className="size-4 shrink-0" />
          <span className="min-w-0">
            {t("worktreeFlow.missingComposerNotice")}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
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
              {isRebuildingWorktree ? <AppSpinner /> : <RotateCcw />}
              <span>
                {isRebuildingWorktree
                  ? t("worktreeFlow.rebuildingAction")
                  : t("worktreeFlow.rebuildAction")}
              </span>
            </Button>
          )}
          <ThreadExportMenu
            thread={thread}
            label={t("export.exportCurrentSession")}
            buttonVariant="ghost"
            testId="missing-worktree-composer-export"
          />
        </div>
      </div>
      {rebuildWorktreeError && (
        <p
          data-testid="rebuild-worktree-error"
          className="m-0 border-t border-warning/20 pt-2 text-xs text-destructive-surface-foreground"
        >
          {rebuildWorktreeError}
        </p>
      )}
    </div>
  );
}

// Renders contextual banners stacked directly above `ComposerTray` (provider switch, compaction reminder, follow-up strip).
function ThreadComposerBanners({
  providerLabel,
  sourceProviderLabel,
  providerSwitch,
  compactionReminder,
  compactionBusy,
  onCompact,
  onDismissCompactionReminder,
  showFollowupsInline,
  followupQueue,
  exitSettling,
}: {
  providerLabel: string;
  sourceProviderLabel?: string;
  providerSwitch?: ThreadProviderSwitchBinding;
  compactionReminder: ReturnType<typeof deriveContextCompactionReminder>;
  compactionBusy: boolean;
  onCompact?: () => void;
  onDismissCompactionReminder: () => void;
  showFollowupsInline: boolean;
  followupQueue?: ThreadFollowupQueueControls;
  exitSettling: boolean;
}) {
  const pendingSwitchDraft = providerSwitch?.draft ?? null;

  return (
    <>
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

// Resolves the `Mod+Enter` handler during an active turn: native steer when eligible,
// follow-up queue on steer-capable runtimes during startup or non-steerable input, and
// interrupt-and-send-now fallback only on runtimes without native steer.
export function resolveActiveTurnModEnterHandler(params: {
  editingQueuedFollowup: boolean;
  activeTurnRunning: boolean;
  canInterrupt: boolean;
  providerSupportsSteer: boolean;
  canSteerActiveTurn: boolean;
  followupQueue?: ThreadFollowupQueueControls;
}): (() => void) | undefined {
  if (params.editingQueuedFollowup || !params.activeTurnRunning) {
    return undefined;
  }
  if (params.canSteerActiveTurn) {
    return params.followupQueue?.onSteerFromComposer;
  }
  if (params.providerSupportsSteer) {
    return params.followupQueue?.onEnqueue;
  }
  return params.canInterrupt
    ? params.followupQueue?.onSendNowFromComposer
    : undefined;
}

// Renders the context-usage & compaction button slot inside `ComposerTray` when no switch is pending.
function ThreadComposerContextControl({
  thread,
  provider,
  activity,
  execution,
  compaction,
  compactionState,
  pendingSwitchDraft,
}: {
  thread: Thread;
  provider: ThreadComposerProviderSlice;
  activity: ThreadActivityState;
  execution: ThreadComposerExecutionSlice;
  compaction?: ThreadComposerCompactionSlice;
  compactionState: ComposerCompactionState;
  pendingSwitchDraft: boolean;
}) {
  if (!compaction?.onCompact || pendingSwitchDraft) return null;
  return (
    <ContextUsageButton
      threadId={thread.id}
      instanceId={thread.instanceId}
      usage={thread.contextUsage}
      pending={thread.isContextUsagePending}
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
  dock,
}: ThreadComposerAreaProps) {
  const { t } = useTranslation();
  const providerSwitch = provider.switchBinding;
  const pendingSwitchDraft = providerSwitch?.draft ?? null;
  const editingQueuedFollowup = followupQueue?.editingSession ?? null;
  const isHiddenByInteraction =
    activity.composerMode === "hidden_by_interaction";
  const richDraft = draftState.richDraft ?? null;
  const activeQuoteScope = editingQueuedFollowup
    ? followupEditQuoteScope(thread.id)
    : thread.id;
  const pendingQuotes = useSelectionQuoteStore(
    (state) => state.quotesByScope[activeQuoteScope] ?? EMPTY_SELECTION_QUOTES,
  );
  const hasQueueableContent =
    draftState.draft.trim().length > 0 ||
    (richDraft?.references.length ?? 0) > 0 ||
    (richDraft?.skills?.length ?? 0) > 0 ||
    (draftState.attachments?.readyMetas?.length ?? 0) > 0 ||
    pendingQuotes.length > 0;
  const draftAllowsSteer =
    !isLeadingSlashCommandPrompt(draftState.draft) &&
    (richDraft?.skills?.length ?? 0) === 0;
  const providerSupportsSteer = Boolean(provider.capabilities?.steer);
  const canSteerActiveTurn = Boolean(
    followupQueue?.canSteerActiveTurn &&
      followupQueue.onSteerFromComposer &&
      draftAllowsSteer,
  );
  const compactionState = compaction?.state ?? "idle";
  const compactionRunning = compactionState === "running";
  const { compactionReminder, dismissCompactionReminder } =
    useComposerBannerDismissals({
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
      controlledDismissedReminderThreadId: dock?.dismissedReminderThreadId,
      onDismissedReminderThreadIdChange:
        dock?.onDismissedReminderThreadIdChange,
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
          archivedExtraActions={lifecycle.archivedExtraActions}
          canRebuildWorktree={lifecycle.canRebuildWorktree ?? false}
          isRebuildingWorktree={lifecycle.isRebuildingWorktree ?? false}
          rebuildWorktreeError={lifecycle.rebuildWorktreeError ?? null}
          onRestoreArchived={lifecycle.onRestoreArchived}
          onRequestDeleteThread={lifecycle.onRequestDeleteThread}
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
            providerLabel={provider.label}
            sourceProviderLabel={provider.sourceLabel}
            providerSwitch={providerSwitch}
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
              execution.exitSettling || execution.permissionModeUpdating
            }
            modelDisabled={
              execution.exitSettling ||
              (execution.executionSettingsUpdating ?? false)
            }
            shortcutsEnabled={!isHiddenByInteraction && !activity.isArchived}
            attachments={draftState.attachments}
            hasQuotes={pendingQuotes.length > 0}
            providerSwitcher={providerSwitch?.providerSwitcher}
            className="relative z-10 mx-auto flex w-full max-w-4xl flex-col gap-3 rounded-2xl border-[0.5px] border-input-border bg-input p-3 shadow-composer-soft transition-colors hover:border-input-border-hover focus-within:border-input-border-focused"
            topNotices={
              <>
                <ComposerDraftNotices
                  draftTruncated={draftState.truncated}
                  draftError={draftState.error ?? null}
                  onDismissDraftTruncated={draftState.onDismissTruncated}
                  onDismissDraftError={draftState.onDismissError}
                />
                <SelectionQuotesStrip
                  quotes={pendingQuotes}
                  onRemove={(quoteId) =>
                    useSelectionQuoteStore
                      .getState()
                      .removeQuote(activeQuoteScope, quoteId)
                  }
                />
              </>
            }
            errorMessage={draftState.sendError}
            onDismissError={draftState.onDismissSendError}
            onDraftChange={draftState.onChange}
            onSubmit={
              editingQueuedFollowup && followupQueue
                ? followupQueue.onSaveEdit
                : (activity.activeTurnRunning || compactionRunning) &&
                    followupQueue
                  ? followupQueue.onEnqueue
                  : execution.onSend
            }
            onModEnterSubmit={resolveActiveTurnModEnterHandler({
              editingQueuedFollowup: Boolean(editingQueuedFollowup),
              activeTurnRunning: activity.activeTurnRunning,
              canInterrupt: activity.canInterrupt,
              providerSupportsSteer,
              canSteerActiveTurn,
              followupQueue,
            })}
            promptHistory={draftState.promptHistory}
            onPermissionModeChange={execution.onPermissionModeChange}
            onExecutionSettingsChange={(next) =>
              execution.onExecutionSettingsChange?.(next)
            }
            onOpenProviderSettings={provider.onOpenSettings}
            contextControl={
              <ThreadComposerContextControl
                thread={thread}
                provider={provider}
                activity={activity}
                execution={execution}
                compaction={compaction}
                compactionState={compactionState}
                pendingSwitchDraft={pendingSwitchDraft !== null}
              />
            }
            submitControl={
              <ComposerSubmitControls
                activity={activity}
                isSubmitting={execution.isSubmitting}
                exitSettling={execution.exitSettling}
                followupQueue={followupQueue}
                providerSupportsSteer={providerSupportsSteer}
                canSteerActiveTurn={canSteerActiveTurn}
                compactionRunning={compactionRunning}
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
