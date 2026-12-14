/**
 * Confirmation modal presenting aggregated impact before permanently deleting a batch of archived threads.
 * Displays session counts, total local turn counts, and the Pamu local vs Provider native session boundary.
 */

import type { BatchThreadDeletePreview } from "@pamu/contracts";
import { Info, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { StatusAlert } from "@/components/StatusAlert";
import { Spinner } from "@/components/ui/spinner";
import { extractErrorMessage } from "@/i18n";
import { appToast, useModalScope } from "@/state";

export interface BatchDeleteTarget {
  title: string;
  threadIds: string[];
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
  useModalScope("batch-thread-delete-dialog", target !== null);
  const [preview, setPreview] = useState<BatchThreadDeletePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!target || target.threadIds.length === 0) {
      setPreview(null);
      setLoadingPreview(false);
      setPreviewError(null);
      setDeleting(false);
      return;
    }

    let cancelled = false;
    setLoadingPreview(true);
    setPreviewError(null);
    setPreview(null);

    void onInspectImpact(target.threadIds)
      .then((result) => {
        if (!cancelled) {
          setPreview(result);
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
  }, [onInspectImpact, t, target]);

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

  return (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={handleOpenChange}
      locked={deleting}
      tone="destructive"
      icon={<Trash2 />}
      contentClassName="sm:max-w-md"
      title={t("batchDeleteDialog.title")}
      description={t("batchDeleteDialog.description")}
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
                <Spinner className="size-3.5" />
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
          <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-card px-3 py-2.5">
            <span className="text-sm font-medium text-card-foreground">
              {target.title}
            </span>

            {loadingPreview ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>{t("deleteThreadDialog.loading")}</span>
              </div>
            ) : previewError ? (
              <p className="text-sm text-destructive">{previewError}</p>
            ) : preview ? (
              <div className="flex flex-col gap-0.5 text-sm text-muted-foreground">
                <span>
                  {t("batchDeleteDialog.summaryCounts", {
                    threads: sessionCount,
                    turns: preview.totalLocalTurnCount,
                  })}
                </span>
              </div>
            ) : null}
          </div>

          <StatusAlert
            tone="neutral"
            icon={<Info />}
            title={t("deleteThreadDialog.nativeBoundaryTitle")}
            description={t("deleteThreadDialog.localOnlyDescription")}
            className="rounded-xl"
          />
        </div>
      )}
    </ConfirmDialog>
  );
}
