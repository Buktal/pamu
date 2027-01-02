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
import { AlertTriangle, GitBranch, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { AppCheckbox } from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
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
  pending_interaction: "worktreeManage.blockers.pending_interaction",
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

// Returns whether the destructive delete confirmation CTA must stay disabled.
export function isThreadDeleteConfirmDisabled(params: {
  deleting: boolean;
  loadingPreview: boolean;
}): boolean {
  return params.deleting || params.loadingPreview;
}

// Resolves the delete IPC options, forcing record-only deletion whenever preview inspection failed.
export function resolveThreadDeleteConfirmOptions(params: {
  previewError: string | null;
  exclusiveWorktree: ExclusiveWorktreeDeletePreview | null | undefined;
  removeWorktreeChecked: boolean;
}): DeleteThreadOptions | undefined {
  if (params.previewError !== null) {
    return { removeWorktree: false, forceRemoveWorktree: false };
  }
  return buildDeleteThreadOptions(
    params.exclusiveWorktree,
    params.removeWorktreeChecked,
  );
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

// Renders branch and status metadata inline inside the exclusive worktree coupled-removal summary.
function ExclusiveWorktreeMeta({
  exclusiveWorktree,
  state,
  warnTone,
}: {
  exclusiveWorktree: ExclusiveWorktreeDeletePreview;
  state: ExclusiveWorktreeDeleteState;
  warnTone: boolean;
}) {
  const { t } = useTranslation();
  const dirty = exclusiveWorktree.dirty;
  const statusParts: string[] = [];
  if (state.isDirty && dirty) {
    statusParts.push(
      t("deleteThreadDialog.worktreeDirtyBadge", { count: dirty.totalCount }),
    );
  } else if (exclusiveWorktree.existsOnDisk && !state.requiresForce) {
    statusParts.push(t("deleteThreadDialog.worktreeCleanBadge"));
  }
  if (exclusiveWorktree.locked) {
    statusParts.push(t("deleteThreadDialog.worktreeLockedBadge"));
  }
  if (exclusiveWorktree.hasSubmodules) {
    statusParts.push(t("deleteThreadDialog.worktreeSubmodulesBadge"));
  }
  if (!exclusiveWorktree.branch && statusParts.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
      {exclusiveWorktree.branch && (
        <span className="inline-flex min-w-0 items-center gap-1 font-mono">
          <GitBranch className="size-3 shrink-0" />
          <span className="truncate">{exclusiveWorktree.branch}</span>
        </span>
      )}
      {exclusiveWorktree.branch && statusParts.length > 0 && (
        <span aria-hidden="true">·</span>
      )}
      {statusParts.length > 0 && (
        <span
          className={
            warnTone ? "font-medium text-warning-surface-foreground" : undefined
          }
        >
          {statusParts.join(" · ")}
        </span>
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
  const dirtyParts: string[] = [];
  if (dirty?.isDirty) {
    if (dirty.stagedCount > 0) {
      dirtyParts.push(
        t("deleteThreadDialog.worktreeDirtyStaged", {
          count: dirty.stagedCount,
        }),
      );
    }
    if (dirty.unstagedCount > 0) {
      dirtyParts.push(
        t("deleteThreadDialog.worktreeDirtyUnstaged", {
          count: dirty.unstagedCount,
        }),
      );
    }
    if (dirty.untrackedCount > 0) {
      dirtyParts.push(
        t("deleteThreadDialog.worktreeDirtyUntracked", {
          count: dirty.untrackedCount,
        }),
      );
    }
  }
  const riskReasons: string[] = [];
  if (dirty?.isDirty) riskReasons.push(t("deleteThreadDialog.riskDirty"));
  if (exclusiveWorktree.locked)
    riskReasons.push(t("deleteThreadDialog.riskLocked"));
  if (exclusiveWorktree.hasSubmodules)
    riskReasons.push(t("deleteThreadDialog.riskSubmodules"));
  return (
    <>
      {warnTone && (
        <div
          data-testid={
            checked
              ? "delete-thread-worktree-force-warning"
              : "delete-thread-worktree-dirty-warning"
          }
          className="flex flex-col gap-1 border-t border-warning/25 pt-2 text-xs text-foreground"
        >
          {dirtyParts.length > 0 && (
            <p className="font-mono tabular-nums">{dirtyParts.join(" · ")}</p>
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
              : t("deleteThreadDialog.worktreeDirtyWarningDynamic", {
                  reasons: riskReasons.join(" / "),
                })}
          </p>
        </div>
      )}
      {state.hasBlockers && (
        <div
          data-testid="delete-thread-worktree-blockers"
          className="flex flex-col gap-1 border-t border-border-subtle pt-2 text-xs text-muted-foreground"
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
        "flex flex-col gap-2.5 px-3.5 py-3",
        warnTone
          ? "rounded-lg border border-warning/30 bg-warning-surface text-warning-surface-foreground"
          : "text-foreground",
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
          <ExclusiveWorktreeMeta
            exclusiveWorktree={exclusiveWorktree}
            state={state}
            warnTone={warnTone}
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
          {(exclusiveWorktree.terminalCount ?? 0) > 0 && (
            <p
              data-testid="delete-thread-worktree-auto-close-terminals"
              className="text-xs text-muted-foreground"
            >
              {t("deleteThreadDialog.worktreeAutoCloseTerminals", {
                count: exclusiveWorktree.terminalCount,
              })}
            </p>
          )}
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
  onRetryPreview,
}: ThreadDeleteDialogBodyProps & { onRetryPreview?: () => void }) {
  const { t } = useTranslation();
  const providerLabel = providerDisplayLabel(thread.provider.provider);
  const rawTitle = (preview?.threadTitle ?? thread.title ?? "").trim();
  const sessionTitle = rawTitle || t("thread.untitled");

  const hasLiveWork =
    preview !== null &&
    (preview.hasActiveTurn || preview.pendingInteractionCount > 0);
  const exclusiveWorktree = preview?.exclusiveWorktree ?? null;
  const turnSummary = preview
    ? preview.localTurnCount > 0
      ? t("deleteThreadDialog.localTurnsCount", {
          count: preview.localTurnCount,
        })
      : t("deleteThreadDialog.localTurnsZero")
    : null;

  return (
    <div className="flex flex-col gap-3 py-1">
      <div className="flex flex-col gap-1 rounded-lg bg-surface-recessed px-3.5 py-3">
        <span className="min-w-0 truncate text-sm font-medium text-foreground">
          {sessionTitle}
        </span>

        {loadingPreview ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <AppSpinner className="size-3.5" />
            <span>{t("deleteThreadDialog.loading")}</span>
          </div>
        ) : previewError ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 flex-1 text-sm text-destructive-surface-foreground">
                {previewError}
              </p>
              {onRetryPreview && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={onRetryPreview}
                >
                  {t("common.retry")}
                </Button>
              )}
            </div>
            <p
              data-testid="delete-thread-preview-fallback-note"
              className="text-xs text-muted-foreground"
            >
              {t("deleteThreadDialog.previewFallbackNotice")}
            </p>
          </div>
        ) : turnSummary ? (
          <p className="text-sm text-muted-foreground">
            {providerLabel} · {turnSummary}
          </p>
        ) : null}

        {hasLiveWork && preview && (
          <div
            data-testid="delete-thread-live-work-warning"
            className="mt-2 flex items-start gap-2 border-t border-border/50 pt-2 text-xs text-warning-surface-foreground"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span>{t("deleteThreadDialog.activeTurnDescription")}</span>
              {preview.pendingInteractionCount > 0 && (
                <span>
                  {t("deleteThreadDialog.pendingInteractionsDescription", {
                    count: preview.pendingInteractionCount,
                  })}
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      {exclusiveWorktree && (
        <ExclusiveWorktreeDeleteSection
          exclusiveWorktree={exclusiveWorktree}
          deleting={deleting}
          checked={removeWorktreeChecked}
          onCheckedChange={onRemoveWorktreeChange}
        />
      )}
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
  const requestIdRef = useRef(0);

  // Loads delete impact preview while discarding stale out-of-order responses.
  const loadPreview = useCallback(
    (activeThread: Thread | null) => {
      const requestId = ++requestIdRef.current;
      if (!activeThread) {
        setPreview(null);
        setLoadingPreview(false);
        setPreviewError(null);
        setDeleting(false);
        setRemoveWorktreeChecked(false);
        return;
      }

      setLoadingPreview(true);
      setPreviewError(null);
      setPreview(null);
      setRemoveWorktreeChecked(false);

      void onInspectImpact(activeThread.id)
        .then((result) => {
          if (requestIdRef.current === requestId) {
            setPreview(result);
            setRemoveWorktreeChecked(
              deriveExclusiveWorktreeDeleteState(result.exclusiveWorktree)
                .defaultChecked,
            );
          }
        })
        .catch((error) => {
          if (requestIdRef.current === requestId) {
            setPreviewError(
              extractErrorMessage(error) ?? t("errors.previewDeleteFailed"),
            );
          }
        })
        .finally(() => {
          if (requestIdRef.current === requestId) {
            setLoadingPreview(false);
          }
        });
    },
    [onInspectImpact, t],
  );

  useEffect(() => {
    loadPreview(thread);
    return () => {
      requestIdRef.current += 1;
    };
  }, [loadPreview, thread]);

  // Blocks closing the modal while hard deletion and subprocess reclamation are actively running.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !deleting) {
      onClose();
    }
  };

  // Executes confirmed deletion with coupled worktree options and closes the dialog once complete.
  const handleConfirm = async () => {
    if (!thread || isThreadDeleteConfirmDisabled({ deleting, loadingPreview }))
      return;
    setDeleting(true);
    const options = resolveThreadDeleteConfirmOptions({
      previewError,
      exclusiveWorktree: preview?.exclusiveWorktree,
      removeWorktreeChecked,
    });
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
      contentClassName="max-w-md"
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
            disabled={isThreadDeleteConfirmDisabled({
              deleting,
              loadingPreview,
            })}
            onClick={() => void handleConfirm()}
          >
            {deleting ? (
              <>
                <AppSpinner className="size-3.5" />
                <span>{t("deleteThreadDialog.deleting")}</span>
              </>
            ) : (
              <span>
                {previewError !== null
                  ? t("deleteThreadDialog.confirmRecordOnly")
                  : t("deleteThreadDialog.confirm")}
              </span>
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
          onRetryPreview={() => loadPreview(thread)}
        />
      )}
    </ConfirmDialog>
  );
}
