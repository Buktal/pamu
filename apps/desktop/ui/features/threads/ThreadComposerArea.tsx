/**
 * Bottom composer footer for ThreadView: renders archived read-only notice, deleted-instance
 * notice, storage-quota read-only gate, or the shared `ComposerTray` driven by `ThreadActivityState`.
 */

import type {
  PermissionMode,
  ProviderCapabilities,
  Thread,
  Turn,
} from "@pamu/contracts";
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  ArrowUp,
  FolderGit2,
  HardDrive,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import { type RefObject, useMemo, useState } from "react";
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
  ContextUsageButton,
} from "@/features/composer";
import {
  SwitchStrip,
  type ThreadProviderSwitchBinding,
} from "@/features/provider-switch";
import { ThreadExportMenu } from "@/features/threads/ThreadExportMenu";
import {
  findLatestRecoverableTurnFailure,
  TurnFailureRecoveryBanner,
} from "@/features/usage";
import { cn } from "@/lib/utils";
import type { ThreadActivityState } from "./submission/threadActivityModel";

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
  sendError: string | null;
  attachments?: ComposerTrayAttachments;
  canRestoreArchived: boolean;
  composerEditorRef?: RefObject<ComposerEditorHandle | null>;
  onRestoreArchived: () => void;
  onRebuildWorktree?: () => void;
  onOpenArchiveSettings: () => void;
  onOpenProviderSettings?: () => void;
  onPermissionModeChange: (nextMode: PermissionMode) => void;
  onExecutionSettingsChange?: (next: {
    modelId: string | null;
    reasoningEffort: string | null;
  }) => void;
  onDraftChange: (change: ComposerEditorChange) => void;
  onDismissDraftTruncated: () => void;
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
}

// Renders the active thread's bottom footer in archived, deleted-instance, quota read-only, or interactive mode.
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
  sendError,
  attachments,
  canRestoreArchived,
  composerEditorRef,
  onRestoreArchived,
  onRebuildWorktree,
  onOpenArchiveSettings,
  onOpenProviderSettings,
  onPermissionModeChange,
  onExecutionSettingsChange,
  onDraftChange,
  onDismissDraftTruncated,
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
}: ThreadComposerAreaProps) {
  const { t } = useTranslation();
  const [dismissedFailureTurnIds, setDismissedFailureTurnIds] = useState<
    string[]
  >([]);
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

  return (
    <div
      data-testid="thread-composer-area"
      aria-hidden={isHiddenByInteraction || undefined}
      className={cn("shrink-0 px-6 pb-5", isHiddenByInteraction && "hidden")}
    >
      {activity.composerMode === "archived" ? (
        <div
          data-testid="archived-composer-readonly"
          className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-border-subtle bg-panel px-4 py-3"
        >
          <div className="flex min-w-0 items-center gap-2 text-ui-control text-muted-foreground">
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
          className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning bg-warning-surface px-4 py-3 text-warning-surface-foreground"
        >
          <div className="flex min-w-0 items-center gap-2 text-ui-control">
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
      ) : activity.composerMode === "quota_readonly" ? (
        <div
          data-testid="quota-composer-readonly"
          className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-destructive bg-destructive-surface px-4 py-3 text-destructive-surface-foreground"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <HardDrive className="mt-0.5 size-4 shrink-0 text-destructive" />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-ui-control font-semibold">
                {t("storage.composerReadOnlyTitle")}
              </span>
              <span className="text-ui-sm">
                {t("storage.composerReadOnlyDescription")}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <ThreadExportMenu
              thread={thread}
              label={t("export.exportCurrentSession")}
              buttonVariant="outline"
              testId="quota-composer-export"
            />
            <Button
              type="button"
              data-testid="quota-composer-cleanup"
              size="sm"
              variant="secondary"
              onClick={onOpenArchiveSettings}
              className="shrink-0 gap-1.5"
            >
              <span>{t("storage.goToCleanupAction")}</span>
              <ArrowRight />
            </Button>
          </div>
        </div>
      ) : activity.composerMode === "worktree_missing" ? (
        <div
          data-testid="missing-worktree-composer-readonly"
          className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning bg-warning-surface px-4 py-3 text-warning-surface-foreground"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 text-ui-control">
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
              onDismiss={() =>
                setDismissedFailureTurnIds((prev) =>
                  prev.includes(recoverableFailure.turn.id)
                    ? prev
                    : [...prev, recoverableFailure.turn.id],
                )
              }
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
            className="relative mx-auto flex w-full max-w-3xl flex-col rounded-2xl border border-border bg-panel shadow-composer-soft transition-colors focus-within:border-border-hover"
            topNotices={
              draftTruncated ? (
                <div
                  data-testid="draft-truncated-notice"
                  className="flex items-start justify-between gap-2 border-b border-border-subtle bg-warning-surface px-4 py-2 text-ui-xs text-warning-surface-foreground"
                >
                  <span className="min-w-0 whitespace-pre-wrap break-words">
                    {t("thread.draftTruncatedNotice")}
                  </span>
                  <button
                    type="button"
                    aria-label={t("errors.dismiss")}
                    onClick={onDismissDraftTruncated}
                    className="shrink-0 rounded-sm p-0.5 text-warning-surface-foreground hover:bg-surface-hover"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              ) : null
            }
            errorMessage={sendError}
            onDismissError={onDismissSendError}
            onDraftChange={onDraftChange}
            onSubmit={onSend}
            onPermissionModeChange={onPermissionModeChange}
            onExecutionSettingsChange={(next) =>
              onExecutionSettingsChange?.(next)
            }
            onOpenProviderSettings={onOpenProviderSettings}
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
              activity.activeTurnRunning ? (
                <Button
                  type="button"
                  size="icon-sm"
                  aria-label={stopActionLabel}
                  title={stopActionLabel}
                  disabled={!activity.canInterrupt}
                  onClick={onInterrupt}
                  className="size-7 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                >
                  {activity.isStopping ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <Square className="size-2.5 fill-current" />
                  )}
                </Button>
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
