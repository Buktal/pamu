/**
 * Modal dialog for read-only preview of staged or claimed PDF, DOCX, XLSX/XLS, and PPTX attachments.
 * Lazily hydrates base64 bytes through the bounded LRU attachment preview cache.
 */
import { WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES } from "@pamu/contracts";
import { AlertCircle, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { AppDialogContent, AppDialogTitle } from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { Dialog } from "@/components/ui/dialog";
import { formatByteSize } from "@/lib/format";
import { DocumentPreviewSurface } from "./DocumentPreviewSurface";
import {
  type DocumentPreviewKind,
  loadAttachmentDocumentDataUrl,
} from "./documentPreviewModel";

export interface AttachmentDocumentPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  threadId: string | null;
  attachmentId: string;
  fileName: string;
  documentKind: DocumentPreviewKind;
  sizeBytes?: number;
  targetScopeId?: string | null;
}

// Fetches an attachment document data URL on open and renders the matching viewer inside a wide dialog.
export function AttachmentDocumentPreviewDialog({
  open,
  onOpenChange,
  threadId,
  attachmentId,
  fileName,
  documentKind,
  sizeBytes,
  targetScopeId = null,
}: AttachmentDocumentPreviewDialogProps) {
  const { t } = useTranslation();
  const exceedsPreviewLimit =
    sizeBytes !== undefined && sizeBytes > WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES;
  const [state, setState] = useState<{
    loading: boolean;
    dataUrl: string | null;
    error: string | null;
  }>({ loading: false, dataUrl: null, error: null });

  useEffect(() => {
    if (!open || exceedsPreviewLimit) return;
    let active = true;
    setState({ loading: true, dataUrl: null, error: null });
    void loadAttachmentDocumentDataUrl({ threadId, attachmentId })
      .then((resolved) => {
        if (!active) return;
        if (!resolved) {
          setState({
            loading: false,
            dataUrl: null,
            error: t("documentPreview.attachmentUnavailable"),
          });
          return;
        }
        setState({ loading: false, dataUrl: resolved, error: null });
      })
      .catch((err: unknown) => {
        if (!active) return;
        setState({
          loading: false,
          dataUrl: null,
          error:
            err instanceof Error
              ? err.message
              : t("documentPreview.attachmentUnavailable"),
        });
      });
    return () => {
      active = false;
    };
  }, [attachmentId, exceedsPreviewLimit, open, t, threadId]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AppDialogContent
        showCloseButton={false}
        className="flex h-[min(88dvh,54rem)] max-w-[min(94vw,76rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(94vw,76rem)]"
      >
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-popover px-4">
          <AppDialogTitle className="truncate text-base font-medium">
            {fileName}
          </AppDialogTitle>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("documentPreview.close")}
            onClick={() => onOpenChange(false)}
          >
            <X className="size-4" />
          </Button>
        </header>

        {exceedsPreviewLimit ? (
          <EmptyState
            compact
            icon={
              <AlertCircle className="size-4 text-destructive-surface-foreground" />
            }
            title={t("documentPreview.loadErrorTitle")}
            description={t("files.tooLargeDocumentDescription", {
              size: formatByteSize(sizeBytes, { decimals: { M: 2 } }),
              limit: formatByteSize(WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES, {
                decimals: { M: 2 },
              }),
            })}
            className="min-h-0 flex-1"
          />
        ) : state.loading ? (
          <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
            <AppSpinner className="size-4" />
            <span>{t("documentPreview.loadingAttachment")}</span>
          </div>
        ) : state.error || !state.dataUrl ? (
          <EmptyState
            compact
            icon={
              <AlertCircle className="size-4 text-destructive-surface-foreground" />
            }
            title={t("documentPreview.loadErrorTitle")}
            description={
              state.error ?? t("documentPreview.attachmentUnavailable")
            }
            className="min-h-0 flex-1"
          />
        ) : (
          <DocumentPreviewSurface
            documentKind={documentKind}
            fileName={fileName}
            dataBase64={state.dataUrl}
            targetScopeId={targetScopeId ?? threadId}
          />
        )}
      </AppDialogContent>
    </Dialog>
  );
}
