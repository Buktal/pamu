/**
 * Confirmation modal presenting deletion impact before permanently removing a local thread.
 * Shows local turn counts, active-turn/pending-interaction stop warnings, optional coupled removal
 * for exclusive managed worktrees (clean default-checked, dirty default-unchecked with warning,
 * blocked disabled with reasons), and the Pamu local vs Provider native boundary.
 */

import type {
  DeleteThreadOptions,
  ExclusiveWorktreeDeletePreview,
  Thread,
  ThreadDeletePreview,
  WorktreeRemovalBlocker,
} from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle, GitBranch, Info, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { AppCheckbox } from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { extractErrorMessage, type TranslationKey } from "@/i18n";
import { truncatePathMiddle } from "@/lib/executionRoot";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { appToast } from "@/state";

const BLOCKER_TRANSLATION_KEYS: Record<
  WorktreeRemovalBlocker["kind"],
  TranslationKey
> = {
  creating: "worktreeManage.blockers.creating",
  active_turn: "worktreeManage.blockers.active_turn",
  queued_turn: "worktreeManage.blockers.queued_turn",
  pending_interaction: "worktreeManage.blockers.pending_interaction",
  active_terminal: "worktreeManage.blockers.active_terminal",
  removing: "worktreeManage.blockers.removing",
};

export interface ExclusiveWorktreeDeleteState {
  present: boolean;
  disabled: boolean;
  defaultChecked: boolean;
  requiresForce: boolean;
  isDirty: boolean;
  hasBlockers: boolean;
}

export interface ThreadDeleteDialogBodyProps {
  thread: Thread;
  preview: ThreadDeletePreview | null;
  loadingPreview: boolean;
  previewError: string | null;
  deleting: boolean;
  removeWorktreeChecked: boolean;
  onRemoveWorktreeChange: (checked: boolean) => void;
}

interface ThreadDeleteDialogProps {
  thread: Thread | null;
  onInspectImpact: (threadId: string) => Promise<ThreadDeletePreview>;
  onConfirmDelete: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onClose: () => void;
}

// Derives coupled worktree checkbox defaults, disabled state, and force-removal requirement from preview metadata.
export function deriveExclusiveWorktreeDeleteState(
  exclusiveWorktree: ExclusiveWorktreeDeletePreview | null | undefined,
): ExclusiveWorktreeDeleteState {
  if (!exclusiveWorktree) {
    return {
      present: false,
      disabled: true,
      defaultChecked: false,
      requiresForce: false,
      isDirty: false,
      hasBlockers: false,
    };
  }
  const hasBlockers = exclusiveWorktree.blockers.length > 0;
  const isDirty = exclusiveWorktree.dirty?.isDirty === true;
  const requiresForce =
    isDirty || exclusiveWorktree.locked || exclusiveWorktree.hasSubmodules;
  const disabled = !exclusiveWorktree.existsOnDisk || hasBlockers;
  return {
    present: true,
    disabled,
    defaultChecked: !disabled && exclusiveWorktree.defaultRemoveChecked,
    requiresForce,
    isDirty,
    hasBlockers,
  };
}

// Builds the IPC `DeleteThreadOptions` payload from the exclusive worktree preview and checkbox selection.
export function buildDeleteThreadOptions(
  exclusiveWorktree: ExclusiveWorktreeDeletePreview | null | undefined,
  removeWorktreeChecked: boolean,
): DeleteThreadOptions | undefined {
  if (!exclusiveWorktree) return undefined;
  const state = deriveExclusiveWorktreeDeleteState(exclusiveWorktree);
  if (!removeWorktreeChecked || state.disabled) {
    return { removeWorktree: false, forceRemoveWorktree: false };
  }
  return {
    removeWorktree: true,
    forceRemoveWorktree: state.requiresForce,
  };
}

// Renders branch and status badges inside the exclusive worktree coupled-removal summary.
function ExclusiveWorktreeBadges({
  exclusiveWorktree,
  state,
}: {
  exclusiveWorktree: ExclusiveWorktreeDeletePreview;
  state: ExclusiveWorktreeDeleteState;
}) {
  const { t } = useTranslation();
  const dirty = exclusiveWorktree.dirty;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {exclusiveWorktree.branch && (
        <span className="inline-flex min-w-0 items-center gap-1 font-mono text-xs text-muted-foreground">
          <GitBranch className="size-3 shrink-0" />
          <span className="truncate">{exclusiveWorktree.branch}</span>
        </span>
      )}
      {state.isDirty && dirty ? (
        <StatusBadge tone="warning">
          {t("deleteThreadDialog.worktreeDirtyBadge", {
            count: dirty.totalCount,
          })}
        </StatusBadge>
      ) : exclusiveWorktree.existsOnDisk && !state.requiresForce ? (
        <StatusBadge tone="success">
          {t("deleteThreadDialog.worktreeCleanBadge")}
        </StatusBadge>
      ) : null}
      {exclusiveWorktree.locked && (
        <StatusBadge tone="warning">
          {t("deleteThreadDialog.worktreeLockedBadge")}
        </StatusBadge>
      )}
      {exclusiveWorktree.hasSubmodules && (
        <StatusBadge tone="neutral">
          {t("deleteThreadDialog.worktreeSubmodulesBadge")}
        </StatusBadge>
      )}
    </div>
  );
}

// Renders dirty/force warnings, occupancy blockers, and missing-directory notes under the checkbox.
function ExclusiveWorktreeNotices({
  exclusiveWorktree,
  state,
  warnTone,
  checked,
}: {
  exclusiveWorktree: ExclusiveWorktreeDeletePreview;
  state: ExclusiveWorktreeDeleteState;
  warnTone: boolean;
  checked: boolean;
}) {
  const { t } = useTranslation();
  const dirty = exclusiveWorktree.dirty;
  return (
    <>
      {warnTone && (
        <div
          data-testid={
            checked
              ? "delete-thread-worktree-force-warning"
              : "delete-thread-worktree-dirty-warning"
          }
          className="flex flex-col gap-1 rounded-lg border border-warning/30 bg-background px-2.5 py-2 text-xs text-foreground"
        >
          {dirty?.isDirty && (
            <p>
              {t("deleteThreadDialog.worktreeDirtyCounts", {
                staged: dirty.stagedCount,
                unstaged: dirty.unstagedCount,
                untracked: dirty.untrackedCount,
              })}
            </p>
          )}
          <p
            className={
              checked
                ? "font-medium text-destructive-surface-foreground"
                : "text-muted-foreground"
            }
          >
            {checked
              ? t("deleteThreadDialog.worktreeForceDiscardWarning")
              : t("deleteThreadDialog.worktreeDirtyWarning")}
          </p>
        </div>
      )}
      {state.hasBlockers && (
        <div
          data-testid="delete-thread-worktree-blockers"
          className="flex flex-col gap-1 rounded-lg border border-border-subtle bg-surface px-2.5 py-2 text-xs text-muted-foreground"
        >
          <p className="font-medium text-foreground">
            {t("deleteThreadDialog.worktreeBlockedHeading")}
          </p>
          <ul className="list-disc space-y-0.5 pl-4">
            {exclusiveWorktree.blockers.map((blocker) => (
              <li key={blocker.kind}>
                {t(BLOCKER_TRANSLATION_KEYS[blocker.kind], {
                  count: blocker.count,
                })}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!exclusiveWorktree.existsOnDisk && (
        <p
          data-testid="delete-thread-worktree-missing"
          className="text-xs text-muted-foreground"
        >
          {t("deleteThreadDialog.worktreeMissingNote")}
        </p>
      )}
    </>
  );
}

// Renders the exclusive managed worktree coupled-removal section with dirty warning and blocker explanations.
function ExclusiveWorktreeDeleteSection({
  exclusiveWorktree,
  deleting,
  checked,
  onCheckedChange,
}: {
  exclusiveWorktree: ExclusiveWorktreeDeletePreview;
  deleting: boolean;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const checkboxId = useId();
  const state = deriveExclusiveWorktreeDeleteState(exclusiveWorktree);
  const warnTone = state.requiresForce && !state.disabled;

  return (
    <div
      data-testid="delete-thread-worktree-section"
      className={cn(
        "flex flex-col gap-2.5 rounded-xl border px-3 py-2.5",
        warnTone
          ? "border-warning/30 bg-warning-surface text-warning-surface-foreground"
          : "border-border-subtle bg-surface text-card-foreground",
      )}
    >
      <div className="flex items-start gap-2.5">
        <AppCheckbox
          id={checkboxId}
          data-testid="delete-thread-worktree-checkbox"
          checked={!state.disabled && checked}
          disabled={state.disabled || deleting}
          onCheckedChange={(next) => onCheckedChange(Boolean(next))}
          className="mt-0.5"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <label
            htmlFor={checkboxId}
            className={cn(
              "text-sm font-medium",
              state.disabled
                ? "cursor-not-allowed opacity-70"
                : "cursor-pointer",
            )}
          >
            {t("deleteThreadDialog.worktreeRemoveLabel")}
          </label>
          <ExclusiveWorktreeBadges
            exclusiveWorktree={exclusiveWorktree}
            state={state}
          />
          <p
            title={exclusiveWorktree.worktreePath}
            className="truncate font-mono text-xs text-muted-foreground"
          >
            {truncatePathMiddle(exclusiveWorktree.worktreePath, 60)}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("deleteThreadDialog.worktreePreservesBranch")}
          </p>
        </div>
      </div>

      <ExclusiveWorktreeNotices
        exclusiveWorktree={exclusiveWorktree}
        state={state}
        warnTone={warnTone}
        checked={checked}
      />
    </div>
  );
}

// Pure dialog body shared between ThreadDeleteDialog and static-markup unit tests.
export function ThreadDeleteDialogBody({
  thread,
  preview,
  loadingPreview,
  previewError,
  deleting,
  removeWorktreeChecked,
  onRemoveWorktreeChange,
}: ThreadDeleteDialogBodyProps) {
  const { t } = useTranslation();
  const providerLabel = providerDisplayLabel(thread.provider.provider);
  const sessionTitle =
    preview?.threadTitle ??
    thread.title ??
    t("sidebar.newThreadFallbackTitle", { provider: providerLabel });

  const hasLiveWork =
    preview !== null &&
    (preview.hasActiveTurn || preview.pendingInteractionCount > 0);
  const exclusiveWorktree = preview?.exclusiveWorktree ?? null;

  return (
    <div className="flex flex-col gap-3 py-1">
      <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate text-sm font-medium text-card-foreground">
            {sessionTitle}
          </span>
          <StatusBadge tone="neutral" className="shrink-0 font-normal">
            {providerLabel}
          </StatusBadge>
        </div>

        {loadingPreview ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <AppSpinner className="size-3.5" />
            <span>{t("deleteThreadDialog.loading")}</span>
          </div>
        ) : previewError ? (
          <p className="text-sm text-destructive-surface-foreground">
            {previewError}
          </p>
        ) : preview ? (
          <p className="text-sm text-muted-foreground">
            {preview.localTurnCount > 0
              ? t("deleteThreadDialog.localTurnsCount", {
                  count: preview.localTurnCount,
                })
              : t("deleteThreadDialog.localTurnsZero")}
          </p>
        ) : null}
      </div>

      {hasLiveWork && preview && (
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          title={t("deleteThreadDialog.activeTurnTitle")}
          description={t("deleteThreadDialog.activeTurnDescription")}
          className="rounded-xl"
        >
          {preview.pendingInteractionCount > 0 && (
            <span className="text-sm">
              {t("deleteThreadDialog.pendingInteractionsDescription", {
                count: preview.pendingInteractionCount,
              })}
            </span>
          )}
        </StatusAlert>
      )}

      {exclusiveWorktree && (
        <ExclusiveWorktreeDeleteSection
          exclusiveWorktree={exclusiveWorktree}
          deleting={deleting}
          checked={removeWorktreeChecked}
          onCheckedChange={onRemoveWorktreeChange}
        />
      )}

      <StatusAlert
        tone="neutral"
        icon={<Info />}
        title={t("deleteThreadDialog.nativeBoundaryTitle")}
        description={
          preview?.hasNativeSession
            ? t("deleteThreadDialog.nativePreservedDescription", {
                provider: providerLabel,
              })
            : t("deleteThreadDialog.localOnlyDescription")
        }
        className="rounded-xl"
      />
    </div>
  );
}

// Renders the impact confirmation modal before permanently deleting a local session.
export function ThreadDeleteDialog({
  thread,
  onInspectImpact,
  onConfirmDelete,
  onClose,
}: ThreadDeleteDialogProps) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<ThreadDeletePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [removeWorktreeChecked, setRemoveWorktreeChecked] = useState(false);

  useEffect(() => {
    if (!thread) {
      setPreview(null);
      setLoadingPreview(false);
      setPreviewError(null);
      setDeleting(false);
      setRemoveWorktreeChecked(false);
      return;
    }

    let cancelled = false;
    setLoadingPreview(true);
    setPreviewError(null);
    setPreview(null);
    setRemoveWorktreeChecked(false);

    void onInspectImpact(thread.id)
      .then((result) => {
        if (!cancelled) {
          setPreview(result);
          setRemoveWorktreeChecked(
            deriveExclusiveWorktreeDeleteState(result.exclusiveWorktree)
              .defaultChecked,
          );
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setPreviewError(
            extractErrorMessage(error) ?? t("errors.previewDeleteFailed"),
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingPreview(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [onInspectImpact, t, thread]);

  // Blocks closing the modal while hard deletion and subprocess reclamation are actively running.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !deleting) {
      onClose();
    }
  };

  // Executes confirmed deletion with coupled worktree options and closes the dialog once complete.
  const handleConfirm = async () => {
    if (!thread || deleting || loadingPreview) return;
    setDeleting(true);
    const options = buildDeleteThreadOptions(
      preview?.exclusiveWorktree,
      removeWorktreeChecked,
    );
    try {
      const ok = await onConfirmDelete(thread, options);
      if (ok) {
        onClose();
      }
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.deleteThreadFailed");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <ConfirmDialog
      open={thread !== null}
      onOpenChange={handleOpenChange}
      locked={deleting}
      tone="destructive"
      icon={<Trash2 />}
      contentClassName="sm:max-w-md"
      title={t("deleteThreadDialog.title")}
      description={t("deleteThreadDialog.description")}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={deleting}
            onClick={onClose}
          >
            {t("deleteThreadDialog.cancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={deleting || loadingPreview || previewError !== null}
            onClick={() => void handleConfirm()}
          >
            {deleting ? (
              <>
                <AppSpinner className="size-3.5" />
                <span>{t("deleteThreadDialog.deleting")}</span>
              </>
            ) : (
              <span>{t("deleteThreadDialog.confirm")}</span>
            )}
          </Button>
        </>
      }
    >
      {thread && (
        <ThreadDeleteDialogBody
          thread={thread}
          preview={preview}
          loadingPreview={loadingPreview}
          previewError={previewError}
          deleting={deleting}
          removeWorktreeChecked={removeWorktreeChecked}
          onRemoveWorktreeChange={setRemoveWorktreeChecked}
        />
      )}
    </ConfirmDialog>
  );
}
