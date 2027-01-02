/**
 * Confirmation modal presenting aggregated impact before permanently deleting a batch of archived threads.
 * Displays session counts, total local turn counts, and the Pamu local vs Provider native session boundary.
 */

import type { BatchThreadDeletePreview } from "@pamu/contracts";
import { AlertTriangle, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { AppSpinner } from "@/components/Spinner";
import { extractErrorMessage } from "@/i18n";
import { appToast } from "@/state";

export interface BatchDeleteTarget {
  title: string;
  threadIds: string[];
}

export type BatchDeleteScope = "archived" | "active";

export interface BatchThreadDeleteDialogBodyProps {
  target: BatchDeleteTarget;
  scope?: BatchDeleteScope;
  mode?: BatchDeleteScope;
  preview: BatchThreadDeletePreview | null;
  loadingPreview: boolean;
  previewError: string | null;
  sessionCount?: number;
  onRetryPreview?: () => void;
}

interface BatchThreadDeleteDialogProps {
  target: BatchDeleteTarget | null;
  scope?: BatchDeleteScope;
  mode?: BatchDeleteScope;
  onInspectImpact: (threadIds: string[]) => Promise<BatchThreadDeletePreview>;
  onConfirmDelete: (threadIds: string[]) => Promise<boolean>;
  onClose: () => void;
}

// Returns whether the batch delete confirmation CTA must stay disabled.
export function isBatchThreadDeleteConfirmDisabled(params: {
  deleting: boolean;
  loadingPreview: boolean;
  sessionCount: number;
}): boolean {
  return params.deleting || params.loadingPreview || params.sessionCount === 0;
}

// Pure dialog body shared between BatchThreadDeleteDialog and static-markup unit tests.
export function BatchThreadDeleteDialogBody({
  target,
  scope,
  mode,
  preview,
  loadingPreview,
  previewError,
  sessionCount,
  onRetryPreview,
}: BatchThreadDeleteDialogBodyProps) {
  const { t } = useTranslation();
  const resolvedScope = scope ?? mode ?? "archived";
  const resolvedSessionCount =
    sessionCount ?? preview?.threadCount ?? target.threadIds.length;
  const isActiveScope = resolvedScope === "active";
  const hasLiveWork =
    preview !== null &&
    (preview.activeTurnCount > 0 || preview.pendingInteractionCount > 0);

  return (
    <div className="flex flex-col gap-3 py-1">
      <div className="flex flex-col gap-1 rounded-lg bg-surface-recessed px-3.5 py-3">
        <span className="text-sm font-medium text-foreground">
          {target.title}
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
              data-testid="batch-delete-preview-fallback-note"
              className="text-xs text-muted-foreground"
            >
              {t("batchDeleteDialog.previewFallbackNotice")}
            </p>
          </div>
        ) : preview ? (
          <span className="text-sm text-muted-foreground">
            {isActiveScope
              ? t("batchDeleteDialog.activeChatsCount", {
                  count: resolvedSessionCount,
                })
              : t("batchDeleteDialog.archivedChatsCount", {
                  count: resolvedSessionCount,
                })}{" "}
            ·{" "}
            {t("batchDeleteDialog.summaryTurnsCount", {
              count: preview.totalLocalTurnCount,
            })}
          </span>
        ) : null}
        {hasLiveWork && preview && (
          <div
            data-testid="batch-delete-live-work-warning"
            className="mt-2 flex items-start gap-2 border-t border-border/50 pt-2 text-xs text-warning-surface-foreground"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <div className="flex min-w-0 flex-col gap-0.5">
              {preview.activeTurnCount > 0 && (
                <span>
                  {t("batchDeleteDialog.activeTurnsWarning", {
                    count: preview.activeTurnCount,
                  })}
                </span>
              )}
              {preview.pendingInteractionCount > 0 && (
                <span>
                  {t("batchDeleteDialog.pendingInteractionsWarning", {
                    count: preview.pendingInteractionCount,
                  })}
                </span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// Renders the aggregated impact confirmation dialog before permanently deleting multiple sessions.
export function BatchThreadDeleteDialog({
  target,
  scope,
  mode,
  onInspectImpact,
  onConfirmDelete,
  onClose,
}: BatchThreadDeleteDialogProps) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<BatchThreadDeletePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const requestIdRef = useRef(0);

  // Loads batch delete impact preview while discarding stale out-of-order responses.
  const loadPreview = useCallback(
    (activeTarget: BatchDeleteTarget | null) => {
      const requestId = ++requestIdRef.current;
      if (!activeTarget || activeTarget.threadIds.length === 0) {
        setPreview(null);
        setLoadingPreview(false);
        setPreviewError(null);
        setDeleting(false);
        return;
      }

      setLoadingPreview(true);
      setPreviewError(null);
      setPreview(null);

      void onInspectImpact(activeTarget.threadIds)
        .then((result) => {
          if (requestIdRef.current === requestId) {
            setPreview(result);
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
    loadPreview(target);
    return () => {
      requestIdRef.current += 1;
    };
  }, [loadPreview, target]);

  // Blocks closing the modal while batch hard deletion and space reclamation are running.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !deleting) {
      onClose();
    }
  };

  const sessionCount = preview?.threadCount ?? target?.threadIds.length ?? 0;

  // Executes confirmed batch deletion and closes the dialog once complete.
  const handleConfirm = async () => {
    if (
      !target ||
      isBatchThreadDeleteConfirmDisabled({
        deleting,
        loadingPreview,
        sessionCount,
      })
    ) {
      return;
    }
    setDeleting(true);
    try {
      const ok = await onConfirmDelete(target.threadIds);
      if (ok) {
        onClose();
      }
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.deleteThreadFailed");
    } finally {
      setDeleting(false);
    }
  };

  const resolvedScope = scope ?? mode ?? "archived";
  const isActiveScope = resolvedScope === "active";
  return (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={handleOpenChange}
      locked={deleting}
      tone="destructive"
      icon={<Trash2 />}
      contentClassName="max-w-md"
      title={
        isActiveScope
          ? t("batchDeleteDialog.activeTitle")
          : t("batchDeleteDialog.title")
      }
      description={
        isActiveScope
          ? t("batchDeleteDialog.activeDescription")
          : t("batchDeleteDialog.description")
      }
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
            disabled={isBatchThreadDeleteConfirmDisabled({
              deleting,
              loadingPreview,
              sessionCount,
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
                  ? t("batchDeleteDialog.confirmRecordOnly", {
                      count: sessionCount,
                    })
                  : t("batchDeleteDialog.confirm", { count: sessionCount })}
              </span>
            )}
          </Button>
        </>
      }
    >
      {target && (
        <BatchThreadDeleteDialogBody
          target={target}
          scope={resolvedScope}
          preview={preview}
          loadingPreview={loadingPreview}
          previewError={previewError}
          sessionCount={sessionCount}
          onRetryPreview={() => loadPreview(target)}
        />
      )}
    </ConfirmDialog>
  );
}
