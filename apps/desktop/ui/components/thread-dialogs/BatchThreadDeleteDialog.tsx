/**
 * Confirmation modal presenting aggregated impact before permanently deleting a batch of archived threads.
 * Displays session counts, total local turn counts, and the Pamu local vs Provider native session boundary.
 */

import type { BatchThreadDeletePreview } from "@pamu/contracts";
import { Trash2 } from "lucide-react";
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
  scope?: "archived" | "selected";
}

interface BatchThreadDeleteDialogProps {
  target: BatchDeleteTarget | null;
  onInspectImpact: (threadIds: string[]) => Promise<BatchThreadDeletePreview>;
  onConfirmDelete: (threadIds: string[]) => Promise<boolean>;
  onClose: () => void;
}

// Renders the aggregated impact confirmation dialog before permanently deleting multiple archived sessions.
export function BatchThreadDeleteDialog({
  target,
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

  // Executes confirmed batch deletion and closes the dialog once complete.
  const handleConfirm = async () => {
    if (!target || deleting || loadingPreview) return;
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

  const sessionCount = preview?.threadCount ?? target?.threadIds.length ?? 0;
  const isSelectedScope = target?.scope === "selected";
  const activeCount = preview?.activeTurnCount ?? 0;

  return (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={handleOpenChange}
      locked={deleting}
      tone="destructive"
      icon={<Trash2 />}
      contentClassName="max-w-md"
      title={t(
        isSelectedScope
          ? "batchDeleteDialog.selectedTitle"
          : "batchDeleteDialog.title",
      )}
      description={t(
        isSelectedScope
          ? "batchDeleteDialog.selectedDescription"
          : "batchDeleteDialog.description",
      )}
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
            disabled={
              deleting ||
              loadingPreview ||
              previewError !== null ||
              sessionCount === 0
            }
            onClick={() => void handleConfirm()}
          >
            {deleting ? (
              <>
                <AppSpinner className="size-3.5" />
                <span>{t("deleteThreadDialog.deleting")}</span>
              </>
            ) : (
              <span>
                {t("batchDeleteDialog.confirm", { count: sessionCount })}
              </span>
            )}
          </Button>
        </>
      }
    >
      {target && (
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
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 flex-1 text-sm text-destructive-surface-foreground">
                  {previewError}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => loadPreview(target)}
                >
                  {t("common.retry")}
                </Button>
              </div>
            ) : preview ? (
              <div className="flex flex-col gap-1">
                <span className="text-sm text-muted-foreground">
                  {t(
                    isSelectedScope
                      ? "batchDeleteDialog.selectedChatsCount"
                      : "batchDeleteDialog.archivedChatsCount",
                    {
                      count: sessionCount,
                    },
                  )}{" "}
                  ·{" "}
                  {t("batchDeleteDialog.summaryTurnsCount", {
                    count: preview.totalLocalTurnCount,
                  })}
                </span>
                {activeCount > 0 && (
                  <span
                    data-testid="batch-delete-active-turns-warning"
                    className="text-xs font-medium text-warning"
                  >
                    {t("batchDeleteDialog.activeTurnsWarning", {
                      count: activeCount,
                    })}
                  </span>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </ConfirmDialog>
  );
}
